package io.github.soldier_cv.deskalarm

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import kotlin.random.Random

/**
 * 常驻前台服务：原生层持有 WebSocket 与心跳，锁屏后 WebView 冻结仍能即时收到提醒。
 * 逾期复催节奏（强提醒 0/15m/1h/每2h、弱提醒 0/30m/每3h汇总）与上线 overdue 补发统一由服务端驱动。
 */
class DeskAlarmKeepAliveService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    private val main = Handler(Looper.getMainLooper())
    private val executor = Executors.newSingleThreadScheduledExecutor()
    private val nm by lazy { getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager }
    private var wakeLock: PowerManager.WakeLock? = null
    private var client: OkHttpClient? = null
    private var socket: WebSocket? = null
    private var pingTask: ScheduledFuture<*>? = null
    private var reconnectTask: ScheduledFuture<*>? = null

    @Volatile
    private var running = false
    @Volatile
    private var hibernating = false
    @Volatile
    private var quietStartMin = 23 * 60 + 30
    @Volatile
    private var quietEndMin = 7 * 60
    @Volatile
    private var sound = "system"
    @Volatile
    private var lastWeakDigestAt = 0L
    /** 刚被闹钟叫醒时还落在免打扰窗口里，留一点宽限，避免醒来又立刻睡回去。 */
    @Volatile
    private var quietGraceUntil = 0L
    private var reconnectDelayMs = RECONNECT_BASE_MS
    private val alarm by lazy { getSystemService(Context.ALARM_SERVICE) as AlarmManager }

    override fun onCreate() {
        super.onCreate()
        INSTANCE = this
        running = true
        val sp = getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        quietStartMin = sp.getInt(KEY_QUIET_START, quietStartMin)
        quietEndMin = sp.getInt(KEY_QUIET_END, quietEndMin)
        // 先用上次缓存的时段排好边界，服务端连不上也不会整夜醒着。
        scheduleBoundaries()
        createChannels()
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "deskalarm:push")
        ensureWakeLock()
        startForeground(NOTIFICATION_ID, buildRunningNotification())
        client = OkHttpClient.Builder().pingInterval(60, TimeUnit.SECONDS).build()
        connect()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        startForeground(NOTIFICATION_ID, buildRunningNotification())
        when (intent?.action) {
            ACTION_WAKE -> wakeUp()
            else -> maybeSleep()
        }
        return START_STICKY
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        super.onTimeout(startId, fgsType)
        stopSelf(startId)
    }

    override fun onDestroy() {
        running = false
        hibernating = false
        pingTask?.cancel(false)
        reconnectTask?.cancel(false)
        try { socket?.close(1000, "service stopped") } catch (_: Exception) {}
        cancelBoundaryAlarms()
        executor.shutdownNow()
        releaseWakeLock()
        if (INSTANCE === this) INSTANCE = null
        super.onDestroy()
    }

    fun applyConfig(baseUrl: String, token: String) {
        val sp = getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        sp.edit().putString(KEY_BASE, baseUrl).putString(KEY_TOKEN, token).apply()
        pingTask?.cancel(false)
        reconnectTask?.cancel(false)
        val old = socket
        if (old == null) connect() else old.close(1000, "reconnect with new config")
    }

    private fun connect() {
        if (!running || hibernating) return
        // 免打扰窗口 = 服务端一条都不发，连接此刻没有价值，直接等闹钟。
        if (inQuiet() && System.currentTimeMillis() >= quietGraceUntil) {
            enterQuietSleep()
            return
        }
        val sp = getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val base = sp.getString(KEY_BASE, null) ?: return
        val token = sp.getString(KEY_TOKEN, null) ?: return
        val wsUrl = base.replaceFirst("^http", "ws") + "/api/v1/stream?token=" +
            java.net.URLEncoder.encode(token, "UTF-8")
        val req = Request.Builder().url(wsUrl).build()
        socket = client?.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(ws: WebSocket, response: Response) {
                reconnectDelayMs = RECONNECT_BASE_MS
                pingTask?.cancel(false)
                pingTask = executor.scheduleAtFixedRate({
                    ws.send("{\"t\":\"ping\",\"at\":${System.currentTimeMillis()}}")
                }, 0, 60, TimeUnit.SECONDS)
            }

            override fun onMessage(ws: WebSocket, text: String) {
                try { handle(JSONObject(text)) } catch (_: Exception) {}
            }

            override fun onFailure(ws: WebSocket, t: Throwable, response: Response?) {
                scheduleReconnect()
            }

            override fun onClosed(ws: WebSocket, code: Int, reason: String) {
                scheduleReconnect()
            }
        })
    }

    private fun scheduleReconnect() {
        if (!running || hibernating) return
        pingTask?.cancel(false)
        val pending = reconnectTask
        if (pending != null && !pending.isDone && !pending.isCancelled) return
        val jitter = Random.nextLong(0, reconnectDelayMs / 4 + 1)
        val delay = reconnectDelayMs + jitter
        reconnectDelayMs = (reconnectDelayMs * 2).coerceAtMost(RECONNECT_MAX_MS)
        reconnectTask = executor.schedule(
            { connect() },
            delay,
            TimeUnit.MILLISECONDS,
        )
    }

    private fun handle(msg: JSONObject) {
        when (msg.optString("t")) {
            "welcome" -> {
                msg.optJSONObject("settings")?.let { applySettings(it) }
                scheduleBoundaries()
                maybeSleep()
                if (inQuiet()) return
                val overdue = msg.optJSONArray("overdue") ?: JSONArray()
                var strongCount = 0
                var firstStrongId = ""
                var firstStrongText = ""
                var weakCount = 0
                var oldestWeakDue = Long.MAX_VALUE
                var weakSample = ""
                for (i in 0 until overdue.length()) {
                    val p = overdue.optJSONObject(i) ?: continue
                    val strength = p.optString("strength", "weak")
                    if (strength == "strong") {
                        strongCount++
                        if (firstStrongId.isEmpty()) {
                            firstStrongId = p.optString("id")
                            firstStrongText = p.optString("text")
                        }
                    } else {
                        weakCount++
                        val due = p.optLong("dueAt", System.currentTimeMillis())
                        if (due < oldestWeakDue) {
                            oldestWeakDue = due
                            weakSample = p.optString("text")
                        }
                    }
                }
                if (strongCount > 0 && firstStrongId.isNotEmpty()) {
                    val title = if (strongCount == 1) firstStrongText else "有 $strongCount 条强提醒已逾期，需立即处理"
                    val body = if (strongCount == 1) "已逾期未处理，点开立即处理" else "首条：$firstStrongText"
                    post(firstStrongId, title, body, 4)
                }
                if (weakCount > 0) {
                    postWeakDigest(weakCount, oldestWeakDue, weakSample)
                } else if (strongCount == 0) {
                    val missed = msg.optJSONArray("missed") ?: JSONArray()
                    if (missed.length() > 0) postMissed(missed.length())
                }
            }
            "pursuit.nudge" -> {
                if (inQuiet()) return
                val pursuit = msg.optJSONObject("pursuit") ?: return
                val id = pursuit.optString("id")
                val text = pursuit.optString("text")
                if (id.isEmpty() || text.isEmpty()) return
                val level = msg.optInt("level", 2)
                if (level != 2 && level != 4) return
                val dueAt = pursuit.optLong("dueAt", 0L)
                if (level == 2 && dueAt > 0L &&
                    System.currentTimeMillis() - dueAt > 60_000L &&
                    System.currentTimeMillis() - lastWeakDigestAt < 60_000L) {
                    return
                }
                val reason = msg.optString("reason")
                post(id, text, reason, level)
            }
            "pursuit.overdue_digest" -> {
                if (inQuiet()) return
                val count = msg.optInt("count", 0)
                if (count <= 0) return
                val oldestDue = msg.optLong("oldestDueAt", System.currentTimeMillis())
                val sample = msg.optString("sample")
                postWeakDigest(count, oldestDue, sample)
            }
            "pursuit.weekly_plan" -> {
                if (inQuiet()) return
                val next7d = msg.optInt("next7d", 0)
                val undated = msg.optInt("undated", 0)
                if (next7d <= 0 && undated <= 0) return
                val body = "未来 7 天 $next7d 件" + if (undated > 0) " · $undated 条没定时间" else ""
                post("weekly-plan", "本周计划", body, 2)
            }
            "pursuit.followed" -> cancel(msg.optJSONObject("pursuit")?.optString("id") ?: "")
            "pursuit.deleted" -> cancel(msg.optString("pursuitId"))
            "settings.changed" -> {
                msg.optJSONObject("settings")?.let { applySettings(it) }
                scheduleBoundaries()
                maybeSleep()
            }
        }
    }

    private fun notifyId(pursuitId: String): Int =
        (pursuitId.hashCode() and 0x7fffffff).let { if (it == 0) 1 else it }

    private fun openIntent(): PendingIntent {
        val open = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP
        }
        return PendingIntent.getActivity(
            this, 0, open,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun overdueLabel(dueAtMs: Long): String {
        val min = ((System.currentTimeMillis() - dueAtMs).coerceAtLeast(0L)) / 60_000L
        if (min < 1L) return "片刻"
        if (min < 60L) return "${min} 分钟"
        val h = min / 60L
        if (h < 24L) return "${h} 小时"
        return "${h / 24L} 天"
    }

    private fun post(pursuitId: String, text: String, reason: String, level: Int) {
        val nid = notifyId(pursuitId)
        main.post {
            val channel = if (level == 4) CH_STRONG else CH_WEAK
            val n = NotificationCompat.Builder(this, channel)
                .setSmallIcon(R.drawable.ic_stat_notify)
                .setContentTitle(text)
                .setContentText(reason)
                .setContentIntent(openIntent())
                .setAutoCancel(level != 4)
                .setOngoing(level == 4)
                .build()
            try { nm.notify(nid, n) } catch (_: Exception) {}
        }
    }

    private fun postWeakDigest(count: Int, oldestDueAt: Long, sample: String) {
        lastWeakDigestAt = System.currentTimeMillis()
        val body = "最早一条已逾期 ${overdueLabel(oldestDueAt)}${if (sample.isNotEmpty()) " · $sample" else ""}"
        main.post {
            val n = NotificationCompat.Builder(this, CH_WEAK)
                .setSmallIcon(R.drawable.ic_stat_notify)
                .setContentTitle("有 $count 条提醒已逾期未处理")
                .setContentText(body)
                .setContentIntent(openIntent())
                .setAutoCancel(true)
                .build()
            try { nm.notify(DIGEST_NOTIFICATION_ID, n) } catch (_: Exception) {}
        }
    }

    private fun postMissed(count: Int) {
        main.post {
            val n = NotificationCompat.Builder(this, CH_STRONG)
                .setSmallIcon(R.drawable.ic_stat_notify)
                .setContentTitle("有 $count 条跟进等你处理")
                .setContentText("点开看看哪些到点了")
                .setContentIntent(openIntent())
                .setAutoCancel(true)
                .build()
            try { nm.notify(MISSED_NOTIFICATION_ID, n) } catch (_: Exception) {}
        }
    }

    private fun inQuiet(): Boolean {
        if (quietStartMin == quietEndMin) return false
        val cal = java.util.Calendar.getInstance()
        val m = cal.get(java.util.Calendar.HOUR_OF_DAY) * 60 + cal.get(java.util.Calendar.MINUTE)
        return if (quietStartMin < quietEndMin) m >= quietStartMin && m < quietEndMin
        else m >= quietStartMin || m < quietEndMin
    }

    /* ---------------------------------------------------------- 免打扰休眠 */

    private fun applySettings(obj: JSONObject) {
        quietStartMin = obj.optInt("quietStartMin", quietStartMin)
        quietEndMin = obj.optInt("quietEndMin", quietEndMin)
        getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putInt(KEY_QUIET_START, quietStartMin)
            .putInt(KEY_QUIET_END, quietEndMin)
            .apply()
        val next = obj.optString("sound", sound)
        if (next != sound) { sound = next; applySoundSetting() }
    }

    private fun maybeSleep() {
        if (!running || hibernating) return
        if (System.currentTimeMillis() < quietGraceUntil) return
        if (!inQuiet()) return
        enterQuietSleep()
    }

    /** 关连接、放掉唤醒锁，改由系统闹钟在免打扰结束时叫醒。 */
    private fun enterQuietSleep() {
        if (!running || hibernating) return
        hibernating = true
        pingTask?.cancel(false)
        pingTask = null
        reconnectTask?.cancel(false)
        reconnectTask = null
        val old = socket
        socket = null
        try { old?.close(1000, "quiet hours") } catch (_: Exception) {}
        releaseWakeLock()
        scheduleBoundaries()
        refreshRunningNotification()
    }

    private fun wakeUp() {
        quietGraceUntil = System.currentTimeMillis() + WAKE_GRACE_MS
        ensureWakeLock()
        if (!hibernating && socket != null) return
        hibernating = false
        refreshRunningNotification()
        connect()
    }

    private fun scheduleBoundaries() {
        cancelBoundaryAlarms()
        if (quietStartMin == quietEndMin) return
        val now = System.currentTimeMillis()
        setBoundary(nextBoundaryAt(quietStartMin, now), ACTION_CHECK, REQ_CHECK)
        val wakeAt = nextBoundaryAt(quietEndMin, now) - WAKE_LEAD_MS
        if (wakeAt > now + 60_000L) setBoundary(wakeAt, ACTION_WAKE, REQ_WAKE)
    }

    private fun setBoundary(at: Long, action: String, code: Int) {
        val pi = boundaryIntent(action, code)
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && !alarm.canScheduleExactAlarms()) {
                alarm.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi)
            } else {
                alarm.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi)
            }
        } catch (_: Exception) {
            try { alarm.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi) } catch (_: Exception) {}
        }
    }

    private fun cancelBoundaryAlarms() {
        listOf(ACTION_CHECK to REQ_CHECK, ACTION_WAKE to REQ_WAKE).forEach { (action, code) ->
            val pi = boundaryIntent(action, code)
            try { alarm.cancel(pi) } catch (_: Exception) {}
            pi.cancel()
        }
    }

    private fun boundaryIntent(action: String, code: Int): PendingIntent {
        val intent = Intent(this, DeskAlarmKeepAliveService::class.java).setAction(action)
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            PendingIntent.getForegroundService(this, code, intent, flags)
        } else {
            PendingIntent.getService(this, code, intent, flags)
        }
    }

    private fun nextBoundaryAt(minuteOfDay: Int, now: Long): Long {
        val cal = java.util.Calendar.getInstance()
        cal.timeInMillis = now
        cal.set(java.util.Calendar.HOUR_OF_DAY, minuteOfDay / 60)
        cal.set(java.util.Calendar.MINUTE, minuteOfDay % 60)
        cal.set(java.util.Calendar.SECOND, 0)
        cal.set(java.util.Calendar.MILLISECOND, 0)
        if (cal.timeInMillis <= now) cal.add(java.util.Calendar.DAY_OF_MONTH, 1)
        return cal.timeInMillis
    }

    private fun ensureWakeLock() {
        try {
            wakeLock?.let { if (!it.isHeld && running) it.acquire() }
        } catch (_: Exception) {}
    }

    private fun releaseWakeLock() {
        try { wakeLock?.let { if (it.isHeld) it.release() } } catch (_: Exception) {}
    }

    private fun refreshRunningNotification() {
        main.post {
            try { startForeground(NOTIFICATION_ID, buildRunningNotification()) } catch (_: Exception) {}
        }
    }

    private fun hhmm(minuteOfDay: Int): String =
        String.format(Locale.ROOT, "%02d:%02d", minuteOfDay / 60, minuteOfDay % 60)

    private fun cancel(pursuitId: String) {
        if (pursuitId.isEmpty()) return
        main.post {
            try { nm.cancel(notifyId(pursuitId)) } catch (_: Exception) {}
        }
    }

    private fun createChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        if (nm.getNotificationChannel(CH_RUNNING) == null) {
            val c = NotificationChannel(CH_RUNNING, "提醒保活", NotificationManager.IMPORTANCE_LOW)
            c.description = "保持提醒连接，关闭后锁屏可能收不到提醒"
            nm.createNotificationChannel(c)
        }
        if (nm.getNotificationChannel(CH_STRONG) == null) {
            val c = NotificationChannel(CH_STRONG, "强提醒", NotificationManager.IMPORTANCE_HIGH)
            c.description = "需要立即处理的提醒，响铃震动，锁屏可见"
            c.enableVibration(true)
            c.vibrationPattern = longArrayOf(0, 300, 200, 300)
            c.lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            nm.createNotificationChannel(c)
        }
        if (nm.getNotificationChannel(CH_WEAK) == null) {
            val c = NotificationChannel(CH_WEAK, "轻提醒", NotificationManager.IMPORTANCE_LOW)
            c.description = "轻提醒与逾期汇总，静音不打断"
            c.setSound(null, null)
            c.enableVibration(false)
            nm.createNotificationChannel(c)
        }
    }

    private fun applySoundSetting() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val c = nm.getNotificationChannel(CH_STRONG) ?: return
        if (sound == "none") {
            c.setSound(null, null)
            c.enableVibration(false)
        } else {
            val attr = android.media.AudioAttributes.Builder()
                .setUsage(android.media.AudioAttributes.USAGE_NOTIFICATION)
                .setContentType(android.media.AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build()
            c.setSound(android.provider.Settings.System.DEFAULT_NOTIFICATION_URI, attr)
            c.enableVibration(true)
        }
        nm.createNotificationChannel(c)
    }

    private fun buildRunningNotification(): Notification {
        val quiet = hibernating
        val title = if (quiet) "免打扰中，${hhmm(quietEndMin)} 恢复提醒" else "DeskAlarm 正在后台运行"
        val text = if (quiet) {
            "这段时间不连服务器、不持有唤醒锁，到点自动醒来补发"
        } else {
            "保持提醒连接，锁屏也能收到，点此返回应用"
        }
        return NotificationCompat.Builder(this, CH_RUNNING)
            .setSmallIcon(R.drawable.ic_stat_notify)
            .setContentTitle(title)
            .setContentText(text)
            .setContentIntent(openIntent())
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build()
    }

    companion object {
        const val PREFS = "deskalarm_push"
        const val KEY_BASE = "baseUrl"
        const val KEY_TOKEN = "token"
        private const val KEY_QUIET_START = "quietStartMin"
        private const val KEY_QUIET_END = "quietEndMin"
        private const val CH_RUNNING = "deskalarm_keepalive"
        private const val CH_STRONG = "deskalarm_strong"
        private const val CH_WEAK = "deskalarm_weak"
        private const val NOTIFICATION_ID = 10001
        private const val MISSED_NOTIFICATION_ID = 10002
        private const val DIGEST_NOTIFICATION_ID = 10003
        private const val ACTION_WAKE = "io.github.soldier_cv.deskalarm.WAKE"
        private const val ACTION_CHECK = "io.github.soldier_cv.deskalarm.QUIET_CHECK"
        private const val REQ_WAKE = 20001
        private const val REQ_CHECK = 20002
        /** 比免打扰结束早一点醒，留出重连和 welcome 的时间。 */
        private const val WAKE_LEAD_MS = 60_000L
        private const val WAKE_GRACE_MS = 10 * 60_000L
        private const val RECONNECT_BASE_MS = 3_000L
        private const val RECONNECT_MAX_MS = 5 * 60_000L
        @Volatile
        var INSTANCE: DeskAlarmKeepAliveService? = null
    }
}

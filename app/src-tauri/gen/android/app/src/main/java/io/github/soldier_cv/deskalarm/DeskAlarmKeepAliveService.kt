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

/** 常驻前台服务：按计划醒来同步，待机不保持连接、不持有唤醒锁；设计见 docs/wake-plan.md。 */
class DeskAlarmKeepAliveService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    private val main = Handler(Looper.getMainLooper())
    private val executor = Executors.newSingleThreadScheduledExecutor()
    private val nm by lazy { getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager }
    private val alarm by lazy { getSystemService(Context.ALARM_SERVICE) as AlarmManager }
    private var wakeLock: PowerManager.WakeLock? = null
    private var client: OkHttpClient? = null
    @Volatile
    private var socket: WebSocket? = null
    private var pingTask: ScheduledFuture<*>? = null
    private var reconnectTask: ScheduledFuture<*>? = null
    private var lingerTask: ScheduledFuture<*>? = null
    private var connectDeadline: ScheduledFuture<*>? = null

    @Volatile
    private var running = false

    /** 应用在前台：保持一条常连，恢复实时与「处理完就撤通知」。 */
    @Volatile
    private var appForeground = false

    /** 免打扰时段睡着了：没有连接、没有唤醒锁，只有一条结束时的闹钟。 */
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
    @Volatile
    private var lastMissedAt = 0L

    /** 刚被免打扰结束的闹钟叫醒时，窗内还算「静音」，留一点宽限避免醒来又睡回去。 */
    @Volatile
    private var quietGraceUntil = 0L

    @Volatile
    private var receivedWelcome = false

    /** 服务端给的接下来若干到点时刻（升序），只用来算下一次醒在什么时候。 */
    @Volatile
    private var dueTimes: List<Long> = emptyList()
    @Volatile
    private var nextDueAt: Long? = null
    @Volatile
    private var overdueStrong = 0

    private var reconnectDelayMs = RECONNECT_BASE_MS
    /** 醒来没连上的连续次数，用来把重试间隔拉开。 */
    private var connectFailures = 0

    /** 上次通知这条用的文案。服务端换档位时文案会变，据此去重，不必复刻复催阶梯。 */
    private val notifiedReason = mutableMapOf<String, String>()
    private val lastProgressedAt = mutableMapOf<String, Long>()

    override fun onCreate() {
        super.onCreate()
        INSTANCE = this
        running = true
        val sp = getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        // 删除旧版全局单槽，升级后不再持久化接管正文。
        sp.edit().remove("takeoverId").remove("takeoverText").apply()
        quietStartMin = sp.getInt(KEY_QUIET_START, quietStartMin)
        quietEndMin = sp.getInt(KEY_QUIET_END, quietEndMin)
        appForeground = APP_FOREGROUND
        createChannels()
        wakeLock = (getSystemService(Context.POWER_SERVICE) as PowerManager)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "deskalarm:push")
        startForeground(NOTIFICATION_ID, buildRunningNotification())
        client = OkHttpClient.Builder().pingInterval(60, TimeUnit.SECONDS).build()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        startForeground(NOTIFICATION_ID, buildRunningNotification())
        val prefs = getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        if (LocalAlarms.enabled(this) || !prefs.contains(KEY_TOKEN) || !prefs.contains(KEY_BASE)) {
            stopSelf()
            return START_NOT_STICKY
        }
        when (intent?.action) {
            ACTION_WAKE -> onPlanWake()
            ACTION_QUIET_START -> if (inQuiet()) enterQuiet()
            ACTION_QUIET_END -> {
                quietGraceUntil = System.currentTimeMillis() + WAKE_GRACE_MS
                hibernating = false
                onPlanWake()
            }
            else -> onDefaultStart()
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
        cancelAllTasks()
        val old = socket
        socket = null
        try { old?.close(1000, "service stopped") } catch (_: Exception) {}
        cancelBoundaryAlarms()
        cancelPlanAlarm()
        executor.shutdownNow()
        releaseWakeLock()
        if (INSTANCE === this) INSTANCE = null
        super.onDestroy()
    }

    /** 应用切到前台 / 退到后台。前台不省电，恢复实时；后台回到按计划醒来。 */
    fun setAppForeground(visible: Boolean) {
        if (visible == appForeground) return
        appForeground = visible
        if (visible) {
            startLive()
            return
        }
        if (hibernating || inQuiet()) {
            enterQuiet()
            return
        }
        // 回到后台：立刻用最新数据同步一次来排计划，然后睡
        dropSocket()
        onPlanWake()
    }

    fun applyConfig() {
        if (!running) return
        if (!appForeground && (hibernating || inQuiet())) return
        dropSocket()
        if (appForeground) startLive() else onPlanWake()
    }

    /* ------------------------------------------------------------- 前台常连 */

    private fun startLive() {
        if (!running) return
        hibernating = false
        cancelPlanAlarm()
        lingerTask?.cancel(false)
        lingerTask = null
        ensureWakeLock()
        updateNotification()
        if (socket == null) {
            if (!connect()) {
                releaseWakeLock()
                return
            }
        } else {
            socket?.let { startPing(it) }
        }
    }

    private fun startPing(ws: WebSocket) {
        if (pingTask != null) return
        pingTask = executor.scheduleAtFixedRate({
            try { ws.send("{\"t\":\"ping\",\"at\":${System.currentTimeMillis()}}") } catch (_: Exception) {}
        }, 0, 60, TimeUnit.SECONDS)
    }

    private fun scheduleReconnectLive() {
        if (!running || hibernating) return
        val pending = reconnectTask
        if (pending != null && !pending.isDone && !pending.isCancelled) return
        val jitter = Random.nextLong(0, reconnectDelayMs / 4 + 1)
        val delay = reconnectDelayMs + jitter
        reconnectDelayMs = (reconnectDelayMs * 2).coerceAtMost(RECONNECT_MAX_MS)
        reconnectTask = executor.schedule(
            { if (appForeground) startLive() else onPlanWake() },
            delay,
            TimeUnit.MILLISECONDS,
        )
    }

    /* --------------------------------------------------------- 按计划醒来 */

    private fun onDefaultStart() {
        if (appForeground) startLive()
        else if (inQuiet()) enterQuiet()
        else onPlanWake()
    }

    /** 一次唤醒：连上、收 welcome、该响的响、重排下一次，然后睡。 */
    private fun onPlanWake() {
        if (!running) return
        if (appForeground) {
            startLive()
            return
        }
        if (inQuiet() && System.currentTimeMillis() >= quietGraceUntil) {
            enterQuiet()
            return
        }
        if (socket != null) return
        hibernating = false
        ensureWakeLock()
        updateNotification()
        if (socket == null && !connect()) {
            // 没有服务端地址或 token（未登录）：不排唤醒，等登录后再启动
            releaseWakeLock()
            return
        }
        connectDeadline?.cancel(false)
        connectDeadline = executor.schedule(
            { if (!receivedWelcome) endSession() },
            CONNECT_TIMEOUT_MS,
            TimeUnit.MILLISECONDS,
        )
    }

    /** 到点前后连着别断：服务端在 dueAt 那一秒把 nudge 推过来，响完再睡。 */
    private fun holdUntil(ms: Long) {
        lingerTask?.cancel(false)
        lingerTask = executor.schedule(
            { endSession() },
            ms.coerceAtLeast(DUE_GRACE_MS),
            TimeUnit.MILLISECONDS,
        )
    }

    /** 收尾：断连、算下一次、放锁。计划模式下的唯一收尾入口。 */
    private fun endSession() {
        if (!running) return
        cancelAllTasks()
        val old = socket
        socket = null
        try { old?.close(1000, "standby") } catch (_: Exception) {}
        if (hibernating) {
            releaseWakeLock()
            return
        }
        if (appForeground) {
            ensureWakeLock()
            scheduleReconnectLive()
            return
        }
        if (receivedWelcome) {
            armPlanFrom(System.currentTimeMillis())
        } else {
            // 没连上：快点重试，但别把间隔憋死在几十秒
            connectFailures++
            val backoff = RETRY_MS * (1L shl (connectFailures - 1).coerceAtMost(5))
            armPlanAt(System.currentTimeMillis() + backoff.coerceAtMost(MAX_RETRY_MS))
        }
        releaseWakeLock()
        updateNotification()
    }

    private fun armPlanFrom(now: Long) {
        if (!running || appForeground) return
        val due = dueTimes.firstOrNull { it > now }
        nextDueAt = due
        if (inQuiet() && now >= quietGraceUntil) {
            cancelPlanAlarm()
            return
        }
        var at = now + if (overdueStrong > 0) OVERDUE_SYNC_MS else SYNC_MS
        if (due != null) {
            if (due - now <= DUE_WINDOW_MS + RETRY_MS) {
                at = now + RETRY_MS
            } else {
                val lead = due - WAKE_LEAD_MS
                if (lead > now + MIN_SLEEP_MS && lead < at) at = lead
            }
        }
        armPlanAt(at)
    }

    private fun armPlanAt(at: Long) {
        if (!running || appForeground) return
        setAlarm(at.coerceAtLeast(System.currentTimeMillis() + MIN_SLEEP_MS), ACTION_WAKE, REQ_PLAN)
    }

    /* ------------------------------------------------------------- 免打扰 */

    private fun enterQuiet() {
        if (!running || hibernating || appForeground) return
        hibernating = true
        cancelAllTasks()
        val old = socket
        socket = null
        try { old?.close(1000, "quiet hours") } catch (_: Exception) {}
        cancelPlanAlarm()
        releaseWakeLock()
        scheduleBoundaries()
        updateNotification()
    }

    /* ------------------------------------------------------------- 连接 */

    private fun connect(): Boolean {
        if (!running || LocalAlarms.enabled(this)) return false
        val sp = getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val base = sp.getString(KEY_BASE, null) ?: return false
        val token = sp.getString(KEY_TOKEN, null) ?: return false
        receivedWelcome = false
        val wsUrl = base.replaceFirst("^http", "ws") + "/api/v1/stream?token=" +
            java.net.URLEncoder.encode(token, "UTF-8")
        val req = Request.Builder().url(wsUrl).build()
        val ws = client?.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (socket !== webSocket) return
                reconnectDelayMs = RECONNECT_BASE_MS
                if (appForeground) startPing(webSocket)
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (socket !== webSocket) return
                try { handle(JSONObject(text)) } catch (_: Exception) {}
            }

            private fun unauthorized(webSocket: WebSocket) {
                main.post {
                    // 旧连接的延迟回调不能让新账号退出。
                    if (socket === webSocket && sp.getString(KEY_TOKEN, null) == token &&
                        sp.getString(KEY_BASE, null) == base) {
                        runCatching { clearSession(this@DeskAlarmKeepAliveService) }.onFailure {
                            android.util.Log.w("DeskAlarm", "清理失效的推送会话失败")
                        }
                    }
                }
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                if (code == 4401) unauthorized(webSocket)
                webSocket.close(1000, null)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (socket !== webSocket) return
                if (response?.code == 401) return unauthorized(webSocket)
                socket = null
                endSession()
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (socket !== webSocket) return
                if (code == 4401) return unauthorized(webSocket)
                socket = null
                endSession()
            }
        }) ?: return false
        socket = ws
        return true
    }

    private fun dropSocket() {
        cancelAllTasks()
        val old = socket
        socket = null
        try { old?.close(1000, "reconnect") } catch (_: Exception) {}
    }

    private fun cancelAllTasks() {
        pingTask?.cancel(false)
        pingTask = null
        reconnectTask?.cancel(false)
        reconnectTask = null
        lingerTask?.cancel(false)
        lingerTask = null
        connectDeadline?.cancel(false)
        connectDeadline = null
    }

    /* ------------------------------------------------------------- 消息 */

    private fun handle(msg: JSONObject) {
        when (msg.optString("t")) {
            "welcome" -> onWelcome(msg)
            "pursuit.nudge" -> onNudge(msg)
            "pursuit.overdue_digest" -> onOverdueDigest(msg)
            "pursuit.weekly_plan" -> onWeeklyPlan(msg)
            "pursuit.followed" -> cancel(msg.optJSONObject("pursuit")?.optString("id").orEmpty())
            "pursuit.stepped" -> {
                val p = msg.optJSONObject("pursuit") ?: return
                val id = p.optString("id")
                val progressed = p.optLong("progressedAt", 0L)
                if (id.isNotEmpty() && progressed > (lastProgressedAt[id] ?: 0L)) {
                    lastProgressedAt[id] = progressed
                    cancel(id)
                }
            }
            "pursuit.deleted" -> cancel(msg.optString("pursuitId"))
            "pursuit.updated" -> {
                // 改到未来或取消时间的，之前那条通知就该撤了
                val p = msg.optJSONObject("pursuit") ?: return
                if (p.isNull("dueAt") || p.optLong("dueAt", 0L) > System.currentTimeMillis() ||
                    p.optString("status") != "active" ||
                    (p.optString("strength") != "strong" && TakeoverRoute.has(this, p.optString("id")))) {
                    cancel(p.optString("id"))
                }
            }
            "settings.changed" -> {
                msg.optJSONObject("settings")?.let { applySettings(it) }
                scheduleBoundaries()
                onQuietCheck()
            }
        }
    }

    private fun onWelcome(msg: JSONObject) {
        receivedWelcome = true
        connectFailures = 0
        connectDeadline?.cancel(false)
        connectDeadline = null
        msg.optJSONObject("settings")?.let { applySettings(it) }
        scheduleBoundaries()

        val now = System.currentTimeMillis()
        val list = mutableListOf<Long>()
        msg.optJSONArray("due")?.let { arr ->
            for (i in 0 until arr.length()) {
                val item = arr.optJSONObject(i) ?: continue
                if (item.isNull("dueAt")) continue
                list.add(item.optLong("dueAt", 0L))
            }
        }
        dueTimes = list.sorted()
        nextDueAt = dueTimes.firstOrNull { it > now }
        overdueStrong = msg.optInt("overdueStrong", 0)

        notifyOverdue(msg.optJSONArray("overdue"))
        notifyMissed(msg.optJSONArray("missed"))

        // 前台优先：软件开着就保持常连，不因为免打扰去睡
        if (appForeground) {
            hibernating = false
            updateNotification()
            socket?.let { startPing(it) }
            return
        }
        if (inQuiet()) {
            // 还差一点才出免打扰：连住跨过 quietEnd，接住服务端一出点就推的补发
            val endAt = nextBoundaryAt(quietEndMin, now)
            if (endAt > now && endAt - now <= WAKE_GRACE_MS) {
                holdUntil(endAt - now + DUE_GRACE_MS)
                return
            }
            enterQuiet()
            return
        }

        val due = nextDueAt
        if (due != null && due - now <= DUE_WINDOW_MS) {
            holdUntil(due - now + DUE_GRACE_MS)
            updateNotification()
            return
        }
        endSession()
    }

    private fun onNudge(msg: JSONObject) {
        if (inQuiet()) return
        val pursuit = msg.optJSONObject("pursuit") ?: return
        val id = pursuit.optString("id")
        val text = pursuit.optString("text")
        if (id.isEmpty() || text.isEmpty()) return
        val progressed = pursuit.optLong("progressedAt", 0L)
        if (progressed > 0L) lastProgressedAt[id] = progressed
        val level = msg.optInt("level", 2)
        if (level != 2 && level != 4) return
        val reason = msg.optString("reason")
        if (!markReason(id, reason)) return
        val takeover = level == 4 && !appForeground
        post(id, text, reason, level, fullScreen = takeover)
    }

    /** 醒来补发服务端算好的逾期：强提醒逐条响，弱提醒 3 小时内只汇总一次。 */
    private fun notifyOverdue(arr: JSONArray?) {
        if (arr == null || arr.length() == 0) return
        val now = System.currentTimeMillis()
        var weakCount = 0
        var oldestWeak = Long.MAX_VALUE
        var weakSample = ""
        var launchedTakeover = false
        for (i in 0 until arr.length()) {
            val p = arr.optJSONObject(i) ?: continue
            val id = p.optString("id")
            val text = p.optString("text")
            val reason = p.optString("reason")
            if (id.isEmpty() || text.isEmpty() || reason.isEmpty()) continue
            if (p.optInt("level", 2) >= 4) {
                if (markReason(id, reason)) {
                    val triggerTakeover = !appForeground && !launchedTakeover
                    if (triggerTakeover) launchedTakeover = true
                    post(id, text, reason, 4, fullScreen = triggerTakeover)
                }
            } else {
                weakCount++
                val due = p.optLong("dueAt", now)
                if (due < oldestWeak) {
                    oldestWeak = due
                    weakSample = text
                }
            }
        }
        if (weakCount > 0 && now - lastWeakDigestAt >= WEAK_DIGEST_MS) {
            postWeakDigest(weakCount, oldestWeak, weakSample)
        }
    }

    private fun notifyMissed(arr: JSONArray?) {
        if (arr == null || arr.length() == 0) return
        val now = System.currentTimeMillis()
        if (now - lastMissedAt < WEAK_DIGEST_MS) return
        lastMissedAt = now
        postMissed(arr.length())
    }

    private fun onOverdueDigest(msg: JSONObject) {
        if (inQuiet()) return
        val count = msg.optInt("count", 0)
        if (count <= 0) return
        val now = System.currentTimeMillis()
        if (now - lastWeakDigestAt < WEAK_DIGEST_MS) return
        postWeakDigest(count, msg.optLong("oldestDueAt", now), msg.optString("sample"))
    }

    private fun onWeeklyPlan(msg: JSONObject) {
        if (inQuiet()) return
        val next7d = msg.optInt("next7d", 0)
        val undated = msg.optInt("undated", 0)
        if (next7d <= 0 && undated <= 0) return
        val body = "未来 7 天 $next7d 件" + if (undated > 0) " · $undated 条没定时间" else ""
        post("weekly-plan", "本周计划", body, 2)
    }

    private fun onQuietCheck() {
        if (!running) return
        if (!appForeground && inQuiet() && System.currentTimeMillis() >= quietGraceUntil) {
            enterQuiet()
            return
        }
        if (hibernating) {
            hibernating = false
            if (appForeground) startLive() else onPlanWake()
        }
    }

    /* ------------------------------------------------------------- 设置 */

    private fun applySettings(obj: JSONObject) {
        quietStartMin = obj.optInt("quietStartMin", quietStartMin)
        quietEndMin = obj.optInt("quietEndMin", quietEndMin)
        getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putInt(KEY_QUIET_START, quietStartMin)
            .putInt(KEY_QUIET_END, quietEndMin)
            .apply()
        val next = obj.optString("sound", sound)
        if (next != sound) {
            sound = next
            applySoundSetting()
        }
    }

    private fun inQuiet(): Boolean {
        if (quietStartMin == quietEndMin) return false
        val cal = java.util.Calendar.getInstance()
        val m = cal.get(java.util.Calendar.HOUR_OF_DAY) * 60 + cal.get(java.util.Calendar.MINUTE)
        return if (quietStartMin < quietEndMin) m >= quietStartMin && m < quietEndMin
        else m >= quietStartMin || m < quietEndMin
    }

    /* ------------------------------------------------------------- 闹钟 */

    private fun scheduleBoundaries() {
        cancelBoundaryAlarms()
        if (quietStartMin == quietEndMin) return
        val now = System.currentTimeMillis()
        setAlarm(nextBoundaryAt(quietStartMin, now), ACTION_QUIET_START, REQ_QUIET_START)
        val wakeAt = (nextBoundaryAt(quietEndMin, now) - WAKE_LEAD_MS)
            .coerceAtLeast(now + 5_000L)
        setAlarm(wakeAt, ACTION_QUIET_END, REQ_QUIET_END)
    }

    private fun setAlarm(at: Long, action: String, code: Int) {
        if (!running) return
        val pi = alarmIntent(action, code)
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
        cancelAlarm(ACTION_QUIET_START, REQ_QUIET_START)
        cancelAlarm(ACTION_QUIET_END, REQ_QUIET_END)
    }

    private fun cancelPlanAlarm() {
        cancelAlarm(ACTION_WAKE, REQ_PLAN)
    }

    private fun cancelAlarm(action: String, code: Int) {
        val pi = alarmIntent(action, code)
        try { alarm.cancel(pi) } catch (_: Exception) {}
        pi.cancel()
    }

    private fun alarmIntent(action: String, code: Int): PendingIntent {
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

    /* ------------------------------------------------------------- 通知 */

    private fun markReason(pursuitId: String, reason: String): Boolean {
        if (reason.isEmpty()) return true
        if (notifiedReason[pursuitId] == reason) return false
        notifiedReason[pursuitId] = reason
        return true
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

    private fun post(pursuitId: String, text: String, reason: String, level: Int, fullScreen: Boolean = false) {
        val nid = notifyId(pursuitId)
        main.post publish@{
            if (!running || LocalAlarms.enabled(this)) return@publish
            val launch = if (level == 4) TakeoverRoute.create(this, pursuitId) else null
            val content = if (launch == null) openIntent() else PendingIntent.getActivity(
                this, REQ_TAKEOVER, launch, PendingIntent.FLAG_IMMUTABLE,
            )
            val channel = if (level == 4) CH_STRONG else CH_WEAK
            val builder = NotificationCompat.Builder(this, channel)
                .setSmallIcon(R.drawable.ic_stat_notify)
                .setContentTitle(text)
                .setContentText(reason)
                .setContentIntent(content)
                .setAutoCancel(level != 4)
                .setOngoing(level == 4)
            if (level == 4) {
                val redacted = NotificationCompat.Builder(this, CH_STRONG)
                    .setSmallIcon(R.drawable.ic_stat_notify)
                    .setContentTitle("DeskAlarm · 强提醒")
                    .setContentText("解锁后查看")
                    .build()
                builder
                    .setCategory(NotificationCompat.CATEGORY_ALARM)
                    .setPriority(NotificationCompat.PRIORITY_HIGH)
                    .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                    .setPublicVersion(redacted)
                if (fullScreen) builder.setFullScreenIntent(content, true)
            }
            try { nm.notify(nid, builder.build()) } catch (_: Exception) {}
            // 后台弹出已放行的 ROM 可补拉；与全屏通知和点击复用同一条路由。
            if (launch != null && fullScreen && !appForeground) {
                try { startActivity(launch) } catch (_: Exception) {}
            }
        }
    }

    private fun postWeakDigest(count: Int, oldestDueAt: Long, sample: String) {
        lastWeakDigestAt = System.currentTimeMillis()
        val body = "最早一条已逾期 ${overdueLabel(oldestDueAt)}${if (sample.isNotEmpty()) " · $sample" else ""}"
        main.post {
            if (!running || LocalAlarms.enabled(this)) return@post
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
            if (!running || LocalAlarms.enabled(this)) return@post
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

    private fun cancel(pursuitId: String) {
        if (pursuitId.isEmpty()) return
        notifiedReason.remove(pursuitId)
        main.post {
            if (!running || LocalAlarms.enabled(this)) return@post
            TakeoverRoute.cancel(this, pursuitId)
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
        val strong = nm.getNotificationChannel(CH_STRONG)
        val description = "需要立即处理的提醒，锁屏内容按系统隐私设置显示"
        if (strong == null) {
            val c = NotificationChannel(CH_STRONG, "强提醒", NotificationManager.IMPORTANCE_HIGH)
            c.description = description
            c.enableVibration(true)
            c.vibrationPattern = longArrayOf(0, 300, 200, 300)
            c.lockscreenVisibility = Notification.VISIBILITY_PRIVATE
            nm.createNotificationChannel(c)
        } else if (strong.description != description) {
            // 不删除或重建旧渠道，以免丢失用户设置的提示音、静音及锁屏偏好。
            strong.description = description
            nm.createNotificationChannel(strong)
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
            "正在等待提醒，锁屏通知受系统设置影响"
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

    private fun updateNotification() {
        main.post {
            if (!running || LocalAlarms.enabled(this)) return@post
            try { startForeground(NOTIFICATION_ID, buildRunningNotification()) } catch (_: Exception) {}
        }
    }

    private fun hhmm(minuteOfDay: Int): String =
        String.format(Locale.ROOT, "%02d:%02d", minuteOfDay / 60, minuteOfDay % 60)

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
        private const val ACTION_QUIET_START = "io.github.soldier_cv.deskalarm.QUIET_START"
        private const val ACTION_QUIET_END = "io.github.soldier_cv.deskalarm.QUIET_END"
        private const val REQ_PLAN = 20001
        private const val REQ_QUIET_START = 20002
        private const val REQ_QUIET_END = 20003
        private const val REQ_TAKEOVER = 20010

        /** 到点前多久醒，留出连接和 welcome 的时间。 */
        private const val WAKE_LEAD_MS = 45_000L
        /** 到点还差这么多以内就别再睡，连住等服务端推送。 */
        private const val DUE_WINDOW_MS = 120_000L
        /** 响过之后再连一会儿，接住同一时刻的其它条目。 */
        private const val DUE_GRACE_MS = 60_000L
        /** 静默同步间隔：这也是「别处新建的提醒」最晚到手机的延迟。 */
        private const val SYNC_MS = 10 * 60_000L
        /** 有强提醒逾期未处理时更勤一点，接住 +15m 那一档复催。 */
        private const val OVERDUE_SYNC_MS = 5 * 60_000L
        private const val RETRY_MS = 30_000L
        private const val MAX_RETRY_MS = 10 * 60_000L
        private const val CONNECT_TIMEOUT_MS = 20_000L
        private const val WEAK_DIGEST_MS = 3 * 60 * 60_000L
        private const val MIN_SLEEP_MS = 15_000L
        private const val WAKE_GRACE_MS = 10 * 60_000L
        private const val RECONNECT_BASE_MS = 3_000L
        private const val RECONNECT_MAX_MS = 5 * 60_000L

        /** 应用是否在前台。MainActivity 在 onResume/onPause 里写，服务冷启动时据此决定连不连。 */
        @Volatile
        var APP_FOREGROUND = false

        @Volatile
        var INSTANCE: DeskAlarmKeepAliveService? = null

        fun clearSession(c: Context) {
            if (LocalAlarms.enabled(c)) return
            INSTANCE?.let {
                it.running = false
                it.dropSocket()
            }
            // 即使服务已被系统回收，也要撤掉旧唤醒任务和凭据，不能只 stopService。
            val saved = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                .remove(KEY_TOKEN).remove(KEY_BASE).remove(KEY_QUIET_START).remove(KEY_QUIET_END)
                .remove("takeoverId").remove("takeoverText").commit()
            TakeoverRoute.clear(c)
            cancelAllAlarms(c)
            c.stopService(Intent(c, DeskAlarmKeepAliveService::class.java))
            c.getSystemService(NotificationManager::class.java).cancelAll()
            check(saved) { "未能清除上次登录信息" }
        }

        /** 切入本地模式时无条件清理在线保活服务的残留闹钟（即使服务已被系统回收）。 */
        fun cancelAllAlarms(c: Context) {
            val am = c.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
            val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            val items = listOf(
                ACTION_WAKE to REQ_PLAN,
                ACTION_QUIET_START to REQ_QUIET_START,
                ACTION_QUIET_END to REQ_QUIET_END,
            )
            for ((action, code) in items) {
                val intent = Intent(c, DeskAlarmKeepAliveService::class.java).setAction(action)
                val pi = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    PendingIntent.getForegroundService(c, code, intent, flags)
                } else {
                    PendingIntent.getService(c, code, intent, flags)
                }
                try { am.cancel(pi) } catch (_: Exception) {}
                pi.cancel()
            }
        }
    }
}

package io.github.soldier_cv.deskalarm

import android.app.AlarmManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat
import org.json.JSONArray
import java.util.Calendar

class LocalAlarmReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        try {
            LocalAlarms.fire(context)
        } catch (_: Exception) {
            // 锁屏时 WebView 不可用；保留计划，回到前台重排后告知用户。
            LocalAlarms.recordFailure(context)
        }
    }
}

object LocalAlarms {
    private const val MODE = "localMode"
    private const val PLAN = "localPlan"
    private const val FAILED = "localAlarmFailed"
    fun recordFailure(c: Context) = prefs(c).edit().putBoolean(FAILED, true).apply()
    private const val SILENT = "localSilent"
    private const val NOTIFICATION = 31001
    private fun prefs(c: Context) = c.getSharedPreferences(DeskAlarmKeepAliveService.PREFS, Context.MODE_PRIVATE)
    fun enabled(c: Context) = prefs(c).getBoolean(MODE, false)
    private fun alarm(c: Context) = PendingIntent.getBroadcast(c, 31000, Intent(c, LocalAlarmReceiver::class.java),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)

    @Synchronized
    fun change(c: Context, local: Boolean) {
        val changed = enabled(c) != local
        val edit = prefs(c).edit().putBoolean(MODE, local)
        if (local) {
            edit.remove(DeskAlarmKeepAliveService.KEY_TOKEN)
                .remove(DeskAlarmKeepAliveService.KEY_BASE)
                .remove("takeoverId").remove("takeoverText")
        } else {
            edit.remove(PLAN).remove(FAILED)
        }
        // 先同步落盘模式开关，再停服务与清理残留闹钟，避免运行中的服务仍按旧模式重建闹钟
        check(edit.commit())
        if (local) {
            DeskAlarmKeepAliveService.cancelAllAlarms(c)
            c.stopService(Intent(c, DeskAlarmKeepAliveService::class.java))
        } else {
            c.getSystemService(AlarmManager::class.java).cancel(alarm(c))
        }
        if (changed) c.getSystemService(NotificationManager::class.java).cancelAll()
    }

    @Synchronized
    fun replace(c: Context, args: PlanArgs): Boolean {
        check(enabled(c))
        val plan = JSONArray(args.plan)
        val nm = c.getSystemService(NotificationManager::class.java)
        val active = (0 until plan.length()).map { plan.getJSONObject(it).getString("id") }.toSet()
        nm.activeNotifications.filter { it.id == NOTIFICATION && it.tag !in active }.forEach { nm.cancel(it.tag, it.id) }
        check(prefs(c).edit().putString(PLAN, args.plan).putBoolean(SILENT, args.silent)
            .putInt("localQuietStart", args.quietStart).putInt("localQuietEnd", args.quietEnd).commit())
        schedule(c, plan)
        val recovered = prefs(c).getBoolean(FAILED, false)
        if (recovered) prefs(c).edit().remove(FAILED).apply()
        return recovered
    }

    private fun schedule(c: Context, plan: JSONArray) {
        var next: Long? = null
        for (i in 0 until plan.length()) {
            val times = plan.getJSONObject(i).optJSONArray("times") ?: continue
            if (times.length() == 0) continue
            val t = times.getLong(0)
            if (next == null || t < next) next = t
        }
        if (next == null) {
            c.getSystemService(AlarmManager::class.java).cancel(alarm(c))
            return
        }
        wakeAt(c, next)
    }

    private fun wakeAt(c: Context, next: Long) {
        val am = c.getSystemService(AlarmManager::class.java)
        val op = alarm(c)
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && !am.canScheduleExactAlarms()) {
                am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, next, op)
            } else {
                am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, next, op)
            }
        } catch (_: Exception) {
            // 降级仍失败必须让插件拒绝请求，否则前台会错误地清除重试标记。
            am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, next, op)
        }
    }

    @Synchronized
    fun fire(c: Context) {
        if (!enabled(c)) return
        val now = System.currentTimeMillis()
        val sp = prefs(c)
        val plan = JSONArray(sp.getString(PLAN, "[]") ?: "[]")
        // 系统可能延迟投递到静音时段，保留未消费的计划，出静音再唤醒。
        val start = sp.getInt("localQuietStart", 0)
        val end = sp.getInt("localQuietEnd", 0)
        val cal = Calendar.getInstance()
        val m = cal.get(Calendar.HOUR_OF_DAY) * 60 + cal.get(Calendar.MINUTE)
        val quiet = if (start <= end) m in start until end else m >= start || m < end
        if (quiet && plan.length() > 0) {
            if (m >= end) cal.add(Calendar.DAY_OF_YEAR, 1)
            cal.set(Calendar.HOUR_OF_DAY, end / 60)
            cal.set(Calendar.MINUTE, end % 60)
            cal.set(Calendar.SECOND, 0)
            cal.set(Calendar.MILLISECOND, 0)
            wakeAt(c, cal.timeInMillis)
            return
        }
        for (i in plan.length() - 1 downTo 0) {
            val group = plan.getJSONObject(i)
            val times = group.optJSONArray("times")
            if (times == null || times.length() == 0) {
                plan.remove(i)
                continue
            }
            if (times.getLong(0) > now) continue
            // Doze 可能把多个档位合并到一次唤醒，只发最新的一条。
            while (times.length() > 0 && times.getLong(0) <= now) times.remove(0)
            if (times.length() == 0) plan.remove(i)
            if (!DeskAlarmKeepAliveService.APP_FOREGROUND) {
                notify(c, group.getString("id"), group.getString("title"), group.getBoolean("strong"), sp.getBoolean(SILENT, false))
            }
        }
        sp.edit().putString(PLAN, plan.toString()).commit()
        schedule(c, plan)
    }

    private fun notify(c: Context, id: String, title: String, strong: Boolean, silent: Boolean) {
        val nm = c.getSystemService(NotificationManager::class.java)
        val channel = if (strong) "local_strong" else "local_weak"
        if (Build.VERSION.SDK_INT >= 26) {
            nm.createNotificationChannel(NotificationChannel(channel, if (strong) "本地强提醒" else "本地轻提醒",
                if (strong) NotificationManager.IMPORTANCE_HIGH else NotificationManager.IMPORTANCE_DEFAULT))
        }
        val open = PendingIntent.getActivity(c, 31001, Intent(c, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val n = NotificationCompat.Builder(c, channel).setSmallIcon(R.drawable.ic_stat_notify)
            .setContentTitle(title).setContentText("打开 DeskAlarm 处理本地提醒").setContentIntent(open)
            .setPriority(if (strong) NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_DEFAULT)
            .setDefaults(NotificationCompat.DEFAULT_ALL).setSilent(silent).setAutoCancel(true).build()
        try { nm.notify(id, NOTIFICATION, n) } catch (_: SecurityException) { /* 前台恢复仍会补发 */ }
    }
}

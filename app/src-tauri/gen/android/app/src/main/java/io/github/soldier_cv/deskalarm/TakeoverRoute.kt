package io.github.soldier_cv.deskalarm

import android.content.Context
import android.content.Intent
import java.util.UUID

internal object TakeoverRoute {
    private const val EXTRA_ID = "io.github.soldier_cv.deskalarm.TAKEOVER_ID"
    private fun routes(c: Context) = c.getSharedPreferences("takeoverRoutes", Context.MODE_PRIVATE)

    fun create(c: Context, id: String): Intent {
        // PendingIntent 匹配时忽略 extras；随机 action 同时用于校验导出的 Activity 的启动来源。
        val key = "io.github.soldier_cv.deskalarm.TAKEOVER." + UUID.randomUUID()
        routes(c).edit().putString(id, key).apply()
        return Intent(c, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
            action = key
            putExtra(EXTRA_ID, id)
        }
    }

    fun resolve(c: Context, intent: Intent?): String? {
        val key = intent?.action ?: return null
        val id = intent.getStringExtra(EXTRA_ID)?.takeIf { it.isNotBlank() } ?: return null
        if (LocalAlarms.enabled(c) || intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return null
        return id.takeIf { routes(c).getString(id, null) == key }
    }

    fun has(c: Context, id: String) = routes(c).contains(id)
    fun cancel(c: Context, id: String) = routes(c).edit().remove(id).apply()
    fun clear(c: Context) = routes(c).edit().clear().apply()
}

package io.github.soldier_cv.deskalarm

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.activity.enableEdgeToEdge
import androidx.core.content.ContextCompat
import java.util.UUID

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)

    // 前台服务的常驻通知在 Android 13+ 要运行时授权；不给权限服务照样能起，
    // 只是通知不进抽屉，保活本身不受影响
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
        ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
      requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1001)
    }
    acceptTakeover(intent)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    acceptTakeover(intent)
  }

  internal var onTakeover: (() -> Unit)? = null
  private var session: String? = null
  private var pending: Intent? = null

  private fun acceptTakeover(intent: Intent?) {
    if (TakeoverRoute.resolve(this, intent) == null) {
      resetTakeover()
      return
    }
    val ticket = UUID.randomUUID().toString()
    session = ticket
    pending = intent
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
      setTurnScreenOn(true)
    }
    onTakeover?.invoke()
    // 不越过系统锁屏；即使桥接卡住也归还亮屏标志，保留尚未解锁时的点击目标。
    window.decorView.postDelayed({
      if (session == ticket) releaseScreen()
    }, 15000L)
  }

  internal fun takeTakeover(): Pair<String, String>? {
    val launch = pending ?: return null
    pending = null
    val id = TakeoverRoute.resolve(this, launch)
    if (id == null) {
      resetTakeover()
      return null
    }
    return id to checkNotNull(session)
  }

  internal fun finishTakeover(ticket: String) {
    if (session == ticket) resetTakeover()
  }

  internal fun resetTakeover() {
    session = null
    pending = null
    releaseScreen()
  }

  private fun releaseScreen() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
      setTurnScreenOn(false)
    }
  }

  // 应用可见时不省电：保持常连，界面实时、处理完能立刻撤掉通知。
  override fun onResume() {
    super.onResume()
    DeskAlarmKeepAliveService.APP_FOREGROUND = true
    DeskAlarmKeepAliveService.INSTANCE?.setAppForeground(true)
  }

  override fun onPause() {
    DeskAlarmKeepAliveService.APP_FOREGROUND = false
    DeskAlarmKeepAliveService.INSTANCE?.setAppForeground(false)
    super.onPause()
  }
}

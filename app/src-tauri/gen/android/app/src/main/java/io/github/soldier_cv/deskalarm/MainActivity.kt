package io.github.soldier_cv.deskalarm

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.activity.enableEdgeToEdge
import androidx.core.content.ContextCompat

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
    applyTakeoverFlags(intent)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    applyTakeoverFlags(intent)
  }

  // 只在强提醒拉起时越过锁屏并亮屏；处理完由 JS 调 plugin:push|finish_takeover 清掉
  private fun applyTakeoverFlags(intent: Intent?) {
    if (intent?.getBooleanExtra(DeskAlarmKeepAliveService.EXTRA_TAKEOVER, false) != true) return
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
      setShowWhenLocked(true)
      setTurnScreenOn(true)
    }
  }

  fun clearTakeoverFlags() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O_MR1) return
    runOnUiThread {
      setShowWhenLocked(false)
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

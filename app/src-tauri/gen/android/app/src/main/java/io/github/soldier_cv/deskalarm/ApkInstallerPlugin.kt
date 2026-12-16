package io.github.soldier_cv.deskalarm

import android.app.DownloadManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin
import java.io.File

@InvokeArg
class DownloadAndInstallArgs {
  lateinit var url: String
  var fileName: String? = null
}

/**
 * 安卓端应用内更新：用系统 DownloadManager 下载 APK，下载完成后调起系统安装器。
 * APK 本身用正式 keystore 签名，覆盖安装时系统会自动校验签名一致性。
 *
 * Android 13+ 动态注册广播必须声明导出标志；完成广播来自系统下载服务，
 * 要用 RECEIVER_EXPORTED，否则注册直接抛 IllegalArgumentException。
 */
@TauriPlugin
class ApkInstallerPlugin(private val activity: android.app.Activity) : Plugin(activity) {
  private var receiver: BroadcastReceiver? = null
  private var pendingInvoke: Invoke? = null
  private var timeoutRunnable: Runnable? = null
  private val mainHandler = Handler(Looper.getMainLooper())

  companion object {
    /** 与桌面端 DOWNLOAD_BUDGET 对齐，超时后释放监听，避免一直占着「上一次下载尚未完成」。 */
    private const val DOWNLOAD_TIMEOUT_MS = 600_000L
  }

  private fun stopListening() {
    timeoutRunnable?.let { mainHandler.removeCallbacks(it) }
    timeoutRunnable = null
    receiver?.let {
      try {
        activity.unregisterReceiver(it)
      } catch (_: Exception) {
        // onReceive / onDestroy / 超时可能已经卸过
      }
    }
    receiver = null
  }

  private fun failPending(message: String) {
    val inv = pendingInvoke
    pendingInvoke = null
    stopListening()
    inv?.reject(message)
  }

  override fun onDestroy(activity: AppCompatActivity) {
    // 不 resolve/reject 的话前端会一直停在「开始下载…」
    failPending("页面已关闭，下载已取消，请重新打开关于页再试")
  }

  @Command
  fun downloadAndInstall(invoke: Invoke) {
    activity.runOnUiThread { startDownload(invoke) }
  }

  private fun startDownload(invoke: Invoke) {
    if (receiver != null || pendingInvoke != null) {
      invoke.reject("上一次下载尚未完成")
      return
    }
    try {
      val args = invoke.parseArgs(DownloadAndInstallArgs::class.java)
      val url = args.url
      if (!url.startsWith("https://") && !url.startsWith("http://")) {
        invoke.reject("下载地址必须用 http/https")
        return
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !activity.packageManager.canRequestPackageInstalls()) {
        // 引导用户开启「安装未知应用」权限，开启后需重新点更新
        invoke.reject("NEED_INSTALL_PERMISSION")
        val intent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}"))
        activity.startActivity(intent)
        return
      }

      val downloadsDir = activity.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS)
      if (downloadsDir == null) {
        invoke.reject("无法访问下载目录，请检查存储空间后重试")
        return
      }
      val name = args.fileName?.takeIf { it.endsWith(".apk") } ?: "deskalarm-update.apk"
      val dest = File(downloadsDir, name)
      if (dest.exists()) dest.delete()

      val request = DownloadManager.Request(Uri.parse(url))
        .setTitle("DeskAlarm 更新")
        .setDescription("正在下载新版本…")
        .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
        .setDestinationUri(Uri.fromFile(dest))
        .setAllowedOverMetered(true)
        .setAllowedOverRoaming(true)

      val dm = activity.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
      var downloadId = -1L
      pendingInvoke = invoke
      val listener = object : BroadcastReceiver() {
        override fun onReceive(ctx: Context, intent: Intent) {
          if (receiver !== this || intent.action != DownloadManager.ACTION_DOWNLOAD_COMPLETE) return
          val id = intent.getLongExtra(DownloadManager.EXTRA_DOWNLOAD_ID, -1L)
          if (id < 0 || id != downloadId) return
          try {
            // 下载服务在应用外，其他应用也能发同名广播，必须向系统核实状态。
            val row = dm.query(DownloadManager.Query().setFilterById(id))?.use {
              if (!it.moveToFirst()) return@use null
              val status = it.getInt(it.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS))
              val localIdx = it.getColumnIndex(DownloadManager.COLUMN_LOCAL_URI)
              val local = if (localIdx >= 0) it.getString(localIdx) else null
              status to local
            }
            when (row?.first) {
              DownloadManager.STATUS_PENDING, DownloadManager.STATUS_RUNNING, DownloadManager.STATUS_PAUSED -> return
              DownloadManager.STATUS_SUCCESSFUL -> {
                val fromDm = row.second
                  ?.let { Uri.parse(it).path }
                  ?.let { File(it) }
                  ?.takeIf { it.isFile && it.length() > 0 }
                val file = fromDm
                  ?: dest.takeIf { it.isFile && it.length() > 0 }
                  ?: throw IllegalStateException("安装包不存在或为空，请重新下载")
                installApk(file)
                val inv = pendingInvoke
                pendingInvoke = null
                stopListening()
                inv?.resolve()
              }
              else -> failPending("下载失败，请重试或从发行页手动下载")
            }
          } catch (ex: Exception) {
            failPending(ex.message ?: "无法打开安装包")
          }
        }
      }
      // 完成广播来自系统 DownloadManager，必须 EXPORTED；NOT_EXPORTED 能注册但收不到。
      ContextCompat.registerReceiver(
        activity, listener, IntentFilter(DownloadManager.ACTION_DOWNLOAD_COMPLETE),
        ContextCompat.RECEIVER_EXPORTED
      )
      receiver = listener
      downloadId = dm.enqueue(request)
      val timeout = Runnable {
        if (pendingInvoke === invoke) {
          failPending("下载超时，请重试或从发行页手动下载")
        }
      }
      timeoutRunnable = timeout
      mainHandler.postDelayed(timeout, DOWNLOAD_TIMEOUT_MS)
    } catch (ex: Exception) {
      pendingInvoke = null
      stopListening()
      invoke.reject(ex.message ?: "下载失败")
    }
  }

  private fun installApk(file: File) {
    val uri = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
      FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file)
    } else {
      Uri.fromFile(file)
    }
    val intent = Intent(Intent.ACTION_INSTALL_PACKAGE).apply {
      setDataAndType(uri, "application/vnd.android.package-archive")
      addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }
    activity.startActivity(intent)
  }
}

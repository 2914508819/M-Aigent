package com.maigent.host

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.os.Build
import android.os.IBinder
import android.system.Os
import java.io.File
import kotlin.concurrent.thread
import kotlin.system.exitProcess

/**
 * Runs the on-device build (scripts/android-build.mjs from the pulled
 * source) with the embedded Node runtime, in its own :build process:
 * Node can start only once per process, and the main process must
 * stay alive to show progress. Output appends to the current boot
 * log; the exit code lands in the result file the UI polls.
 */
class BuildService : Service() {
    @Volatile private var started = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        startForeground(3, buildNotification())
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (!started) {
            started = true
            val script = intent?.getStringExtra(EXTRA_SCRIPT).orEmpty()
            val workDir = intent?.getStringExtra(EXTRA_WORK_DIR).orEmpty()
            thread(name = "maigent-build", isDaemon = false) {
                runBuild(script, workDir)
            }
        }
        return START_NOT_STICKY
    }

    private fun runBuild(script: String, workDir: String) {
        var code = 1
        try {
            BootLog.append(this, "构建：加载 Node 运行时，执行 scripts/android-build.mjs…")
            NodeRuntime.ensureLoaded(this)
            fun env(name: String, value: String) = Os.setenv(name, value, true)
            env("HOME", filesDir.absolutePath)
            env("TMPDIR", cacheDir.absolutePath)
            env("PATH", "/system/bin")
            // Node in the :build process has no cwd contract with the
            // script; pass the source root explicitly as argv[2].
            val log = Components.logFile(this).apply { parentFile?.mkdirs() }
            code = NodeRuntime.nativeStart(
                arrayOf("node", File(script).canonicalPath, File(workDir).canonicalPath),
                log.absolutePath,
            )
            BootLog.append(this, "构建进程退出，退出码 $code。")
        } catch (error: Throwable) {
            BootLog.append(this, "构建失败：${error.message}")
            BootLog.appendBlock(this, error.stackTraceToString())
        }
        try {
            resultFile(this).apply { parentFile?.mkdirs() }
                .writeText(code.toString())
        } catch (_: Exception) {
        }
        exitProcess(if (code == 0) 0 else code)
    }

    private fun buildNotification(): Notification {
        val channelId = "maigent_build"
        if (Build.VERSION.SDK_INT >= 26) {
            getSystemService(NotificationManager::class.java).createNotificationChannel(
                NotificationChannel(channelId, "M·Aigent 构建", NotificationManager.IMPORTANCE_LOW)
            )
        }
        val openIntent = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        return Notification.Builder(this, channelId)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle("M·Aigent")
            .setContentText("正在构建服务代码…")
            .setContentIntent(openIntent)
            .setOngoing(true)
            .build()
    }

    companion object {
        const val EXTRA_SCRIPT = "script"
        const val EXTRA_WORK_DIR = "work_dir"

        fun resultFile(context: android.content.Context) =
            File(context.filesDir, "build-result.txt")
    }
}

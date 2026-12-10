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
 * Runs the embedded Node.js M-Aigent server in its own process (:node).
 *
 * The APK actively builds/pulls up the service itself: unpack the server
 * bundle from assets, start Node via JNI, serve 127.0.0.1:4173. No
 * DSHA/Termux/external runtime involved. Node can only start once per
 * process, so when it returns this process exits and the watchdog in
 * HostService (main process) starts a fresh one.
 */
class NodeService : Service() {
    @Volatile private var started = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        startForeground(2, buildNotification())
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (!started) {
            started = true
            thread(name = "maigent-node", isDaemon = false) { runNode() }
        }
        return START_STICKY
    }

    private fun runNode() {
        var code = 1
        try {
            check(Components.requiredReady(this)) { "运行组件尚未下载" }
            NodeRuntime.ensureLoaded(this)
            val entry = Components.serverEntry(this)
            val data = Components.dataDir(this).apply { mkdirs() }
            val workspace = Components.workspaceDir(this).apply { mkdirs() }
            val log = Components.logFile(this).apply { parentFile?.mkdirs() }
            val magpie = Components.magpieFile(this)

            fun env(name: String, value: String) = Os.setenv(name, value, true)
            env("HOME", filesDir.absolutePath)
            env("TMPDIR", cacheDir.absolutePath)
            env("PATH", "/system/bin")
            env("MAIGENT_HOST", "127.0.0.1")
            env("MAIGENT_PORT", "4173")
            env("MAIGENT_ROOT", workspace.absolutePath)
            env("MAIGENT_DATA_DIR", data.absolutePath)
            env("MAIGENT_AUTO_START_EMBEDDED", if (magpie.isFile) "1" else "0")
            if (magpie.isFile) {
                env("MAIGENT_MAGPIE_BINARY", magpie.absolutePath)
                // Downloaded binaries cannot exec directly (Android W^X);
                // the server spawns them through the system linker.
                env("MAIGENT_MAGPIE_LINKER", "1")
            }
            env("MAIGENT_EMBEDDED_ANDROID", "1")

            code = NodeRuntime.nativeStart(
                arrayOf("node", entry.absolutePath),
                log.absolutePath,
            )
        } catch (error: Throwable) {
            try {
                Components.logFile(this).apply { parentFile?.mkdirs() }
                    .appendText("NodeService failed: ${error.stackTraceToString()}\n")
            } catch (_: Throwable) {
            }
        }
        // Fresh process for the next start; HostService watchdog restarts us.
        exitProcess(if (code == 0) 0 else code)
    }

    private fun buildNotification(): Notification {
        val channelId = "maigent_node"
        if (Build.VERSION.SDK_INT >= 26) {
            getSystemService(NotificationManager::class.java).createNotificationChannel(
                NotificationChannel(channelId, "M·Aigent 服务", NotificationManager.IMPORTANCE_LOW)
            )
        }
        val openIntent = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        return Notification.Builder(this, channelId)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle("M·Aigent")
            .setContentText("Node 服务运行中 · 127.0.0.1:4173")
            .setContentIntent(openIntent)
            .setOngoing(true)
            .build()
    }
}

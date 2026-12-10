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

    override fun onDestroy() {
        // Manual stop from the home page: Node cannot be interrupted
        // in-process, so end this :node process outright. The
        // watchdog will not restart it (serviceDesired is off).
        exitProcess(0)
    }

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
            // The watchdog may start us before the first download
            // finishes; wait for the components instead of failing
            // instantly and spamming the log with stale errors.
            BootLog.append(this, "NodeService 已拉起，检查运行组件…")
            var waitedMs = 0L
            while (!Components.requiredReady(this) && waitedMs < 180_000L) {
                Thread.sleep(2000)
                waitedMs += 2000
            }
            check(Components.requiredReady(this)) {
                "运行组件尚未下载（等待 ${waitedMs / 1000}s）\n" +
                    Components.diagnostics(this)
            }
            BootLog.append(this, "运行组件就绪，加载 Node 运行时…")
            NodeRuntime.ensureLoaded(this)
            BootLog.append(this, "Node 运行时已加载，准备启动服务…")
            // Canonicalize: filesDir is a symlink on Android
            // (/data/user/0/<pkg> -> /data/data/<pkg>) and Node
            // realpaths the module URL; passing the symlinked path
            // made the server's direct-entry check fail and Node
            // exited 0 silently without ever starting.
            val entry = Components.serverEntry(this).canonicalFile
            val data = Components.dataDir(this).apply { mkdirs() }
            val workspace = Components.workspaceDir(this).apply { mkdirs() }
            val log = Components.logFile(this).apply { parentFile?.mkdirs() }
            val magpie = Components.magpieFile(this).canonicalFile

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

            BootLog.append(
                this,
                "正在启动 M-Aigent 服务 → 127.0.0.1:4173" +
                    if (magpie.isFile) "（含 Magpie 模型管理）" else "（无 Magpie，模型管理降级）",
            )
            BootLog.append(this, "Node 入口：${entry.absolutePath}")
            BootLog.append(
                this,
                "Magpie：exists=${magpie.isFile} size=${if (magpie.isFile) magpie.length() else -1} " +
                    "path=${magpie.absolutePath} linker=${if (magpie.isFile) "1" else "0"} " +
                    "autoStart=${if (magpie.isFile) "1" else "0"} data=${data.absolutePath}",
            )
            code = NodeRuntime.nativeStart(
                arrayOf("node", entry.absolutePath),
                log.absolutePath,
            )
        } catch (error: Throwable) {
            BootLog.append(this, "NodeService 失败：${error.message}")
            BootLog.appendBlock(this, error.stackTraceToString())
        }
        if (code != 1) BootLog.append(this, "Node 进程退出，退出码 $code")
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

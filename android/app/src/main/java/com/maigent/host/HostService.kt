package com.maigent.host

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.os.Build
import android.os.IBinder
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Foreground keep-alive + watchdog: hosts the bridge server and keeps the
 * embedded Node service (NodeService, :node process) alive. If health
 * checks fail it (re)starts NodeService with backoff — the APK pulls the
 * service up itself, no DSHA/Termux/external runtime.
 */
class HostService : Service() {
    private var bridge: BridgeServer? = null
    private val scheduler = Executors.newSingleThreadScheduledExecutor()
    @Volatile private var serviceHealthy = false
    @Volatile private var unhealthyStreak = 0
    @Volatile private var lastNodeStartAt = 0L

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        startForeground(1, buildNotification("桥通道运行中 · 检测服务…"))
        bridge = BridgeServer(this).also { it.start() }
        startNodeService()
        scheduler.scheduleWithFixedDelay({ probe() }, 0, 5, TimeUnit.SECONDS)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int = START_STICKY

    override fun onDestroy() {
        scheduler.shutdownNow()
        bridge?.stop()
        super.onDestroy()
    }

    private fun startNodeService() {
        lastNodeStartAt = System.currentTimeMillis()
        val intent = Intent(this, NodeService::class.java)
        try {
            if (android.os.Build.VERSION.SDK_INT >= 26) startForegroundService(intent)
            else startService(intent)
        } catch (_: Exception) {
            // Background-start restrictions: MainActivity also starts it.
        }
    }

    private fun probe() {
        val healthy = ServiceProbe.isHealthy(Prefs.serviceUrl(this))
        if (healthy) {
            unhealthyStreak = 0
        } else {
            unhealthyStreak += 1
            // Give a fresh Node process time to unpack/boot before judging;
            // after that, restart it with capped backoff.
            val sinceStart = System.currentTimeMillis() - lastNodeStartAt
            val backoffMs = minOf(60_000L, 5_000L shl minOf(unhealthyStreak, 4))
            if (sinceStart > 20_000 && sinceStart > backoffMs) startNodeService()
        }
        if (healthy != serviceHealthy) {
            serviceHealthy = healthy
            val manager = getSystemService(NotificationManager::class.java)
            manager.notify(1, buildNotification(
                if (healthy) "桥通道运行中 · 内嵌 Node 服务正常"
                else "桥通道运行中 · 正在拉起内嵌 Node 服务…"
            ))
        }
    }

    private fun buildNotification(text: String): Notification {
        val channelId = "maigent_host"
        if (Build.VERSION.SDK_INT >= 26) {
            val manager = getSystemService(NotificationManager::class.java)
            manager.createNotificationChannel(
                NotificationChannel(channelId, "M·Aigent 宿主", NotificationManager.IMPORTANCE_LOW)
            )
        }
        val openIntent = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        return Notification.Builder(this, channelId)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle("M·Aigent")
            .setContentText(text)
            .setContentIntent(openIntent)
            .setOngoing(true)
            .build()
    }
}

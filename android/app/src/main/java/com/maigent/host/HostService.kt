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
 * Foreground keep-alive: hosts the bridge server and watches the local
 * M-Aigent service health. If the service is down it reports honestly in
 * the notification and retries probing; pulling the Node service up
 * needs the on-device runtime environment (Termux/container) — the app
 * surfaces that instead of pretending.
 */
class HostService : Service() {
    private var bridge: BridgeServer? = null
    private val scheduler = Executors.newSingleThreadScheduledExecutor()
    @Volatile private var serviceHealthy = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        startForeground(1, buildNotification("桥通道运行中 · 检测服务…"))
        bridge = BridgeServer(this).also { it.start() }
        scheduler.scheduleWithFixedDelay({ probe() }, 0, 15, TimeUnit.SECONDS)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int = START_STICKY

    override fun onDestroy() {
        scheduler.shutdownNow()
        bridge?.stop()
        super.onDestroy()
    }

    private fun probe() {
        val healthy = ServiceProbe.isHealthy(Prefs.serviceUrl(this))
        if (healthy != serviceHealthy) {
            serviceHealthy = healthy
            val manager = getSystemService(NotificationManager::class.java)
            manager.notify(1, buildNotification(
                if (healthy) "桥通道运行中 · M-Aigent 服务正常"
                else "桥通道运行中 · 服务未运行，请在运行环境里拉起服务"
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

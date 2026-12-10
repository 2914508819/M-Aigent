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
 * Foreground keep-alive + watchdog: hosts the bridge server. The Node
 * service is manual-start only (首页 button flips Prefs.serviceDesired);
 * opening the app never auto-starts it. Once the user has started it,
 * the watchdog keeps it alive: health checks fail -> (re)start
 * NodeService with backoff, until the user stops it on the home page.
 */
class HostService : Service() {
    private var bridge: BridgeServer? = null
    private val scheduler = Executors.newSingleThreadScheduledExecutor()
    @Volatile private var serviceHealthy = false
    @Volatile private var lastStateKey: Pair<Boolean, Boolean>? = null
    @Volatile private var unhealthyStreak = 0
    @Volatile private var lastNodeStartAt = 0L

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        startForeground(1, buildNotification("桥通道运行中 · 服务未启动"))
        bridge = BridgeServer(this).also { it.start() }
        if (Prefs.serviceDesired(this)) startNodeService()
        scheduler.scheduleWithFixedDelay({ probe() }, 0, 5, TimeUnit.SECONDS)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int = START_STICKY

    override fun onDestroy() {
        scheduler.shutdownNow()
        bridge?.stop()
        super.onDestroy()
    }

    private fun startNodeService() {
        if (!Prefs.serviceDesired(this)) return
        if (!Components.requiredReady(this)) return
        lastNodeStartAt = System.currentTimeMillis()
        BootLog.append(this, "看门狗拉起 NodeService…")
        val intent = Intent(this, NodeService::class.java)
        try {
            if (android.os.Build.VERSION.SDK_INT >= 26) startForegroundService(intent)
            else startService(intent)
        } catch (_: Exception) {
            // Background-start restrictions: MainActivity also starts it.
        }
    }

    private fun probe() {
        val desired = Prefs.serviceDesired(this)
        val healthy = desired && ServiceProbe.isHealthy(Prefs.serviceUrl(this))
        if (!desired) {
            unhealthyStreak = 0
        } else if (healthy) {
            unhealthyStreak = 0
        } else {
            unhealthyStreak += 1
            // Give a fresh Node process time to unpack/boot before judging;
            // after that, restart it with capped backoff.
            val sinceStart = System.currentTimeMillis() - lastNodeStartAt
            val backoffMs = minOf(60_000L, 5_000L shl minOf(unhealthyStreak, 4))
            if (sinceStart > 20_000 && sinceStart > backoffMs) startNodeService()
        }
        val stateKey = healthy to desired
        if (stateKey != lastStateKey) {
            // Log only real transitions. The first probe after this
            // process (re)starts just establishes the baseline —
            // logging it produced a stray "健康检查未通过" long after
            // a successful start whenever the app process revived.
            if (desired && lastStateKey != null) BootLog.append(
                this,
                if (healthy) "健康检查通过，服务已就绪 → ${Prefs.serviceUrl(this)}"
                else "健康检查未通过，等待服务起来…",
            )
            lastStateKey = stateKey
            serviceHealthy = healthy
            val manager = getSystemService(NotificationManager::class.java)
            manager.notify(1, buildNotification(
                when {
                    healthy -> "桥通道运行中 · 内嵌 Node 服务正常"
                    Prefs.serviceDesired(this) -> "桥通道运行中 · 正在拉起内嵌 Node 服务…"
                    else -> "桥通道运行中 · 服务未启动（首页手动启动）"
                }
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

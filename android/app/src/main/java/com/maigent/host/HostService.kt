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
 * service is manual-start only: opening the app starts nothing (the
 * 首页 button flips Prefs.serviceDesired and arms this watchdog via
 * [EXTRA_ARM_WATCHDOG]). Once armed, keep-alive works as before:
 * health checks fail -> (re)start NodeService with backoff, until the
 * user stops it on the home page. A sticky restart by the system
 * (intent == null) after the process was killed while desired also
 * re-arms, so a running service survives process death — but merely
 * reopening the app never resurrects a stopped/killed stack.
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
        // No Node start here: onCreate also runs when the user merely
        // opens the app after the process died, and that must not
        // auto-start the service. Arming happens in onStartCommand.
        scheduler.scheduleWithFixedDelay({ probe() }, 0, 5, TimeUnit.SECONDS)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when {
            // Explicit user action (启动/重启/拉取构建后拉起): arm the
            // watchdog. The caller starts NodeService itself, so give
            // it boot grace instead of double-starting from probe().
            intent?.getBooleanExtra(EXTRA_ARM_WATCHDOG, false) == true -> {
                watchdogArmed = true
                lastNodeStartAt = System.currentTimeMillis()
            }
            // Sticky restart: the system killed us while the service
            // was desired — keep-alive resumes and probe() relaunches
            // Node if it is down (lastNodeStartAt stays 0 = due now).
            intent == null && Prefs.serviceDesired(this) -> watchdogArmed = true
        }
        return START_STICKY
    }

    override fun onDestroy() {
        watchdogArmed = false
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
            // Manual stop disarms: a later app-open / sticky restart
            // must not bring the service back on its own.
            watchdogArmed = false
            unhealthyStreak = 0
        } else if (!watchdogArmed) {
            // Desired from a previous session but never armed in this
            // one (app reopened / process revived): show status only,
            // wait for the user to tap 启动.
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
        val stateKey = healthy to (desired && watchdogArmed)
        if (stateKey != lastStateKey) {
            // Log only real transitions. The first probe after this
            // process (re)starts just establishes the baseline —
            // logging it produced a stray "健康检查未通过" long after
            // a successful start whenever the app process revived.
            if (desired && watchdogArmed && lastStateKey != null) BootLog.append(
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
                    watchdogArmed && Prefs.serviceDesired(this) ->
                        "桥通道运行中 · 正在拉起内嵌 Node 服务…"
                    else -> "桥通道运行中 · 服务未启动（首页手动启动）"
                }
            ))
        }
    }

    companion object {
        const val EXTRA_ARM_WATCHDOG = "arm_watchdog"

        /**
         * Whether the watchdog may (re)start NodeService in this
         * process session. Set only by an explicit user start or a
         * sticky system restart while desired; read by MainActivity
         * (same process) for the 首页 status text.
         */
        @Volatile var watchdogArmed = false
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

package com.maigent.host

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
        ServiceNotification.cleanUpLegacy(this)
        startForeground(ServiceNotification.ID, ServiceNotification.build(this))
        bridge = BridgeServer(this).also { it.start() }
        // Root 拉活 (3.1.5): with a cached grant, bring the resident
        // su shell + accessibility back as soon as the host process
        // is up; no Shizuku / wireless-debugging trip.
        Privilege.reviveRootAsync(this)
        // No Node start here: onCreate also runs when the user merely
        // opens the app after the process died, and that must not
        // auto-start the service. Arming happens in onStartCommand.
        scheduler.scheduleWithFixedDelay({ probe() }, 0, 5, TimeUnit.SECONDS)
        // 后台任务悬浮条 (3.1.4): own 2s poll, gated inside on the
        // 设置 switch + overlay grant + backgrounded app.
        FloatingBar.start(this)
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
        FloatingBar.stop()
        bridge?.stop()
        super.onDestroy()
    }

    private fun startNodeService() {
        if (!Prefs.serviceDesired(this)) return
        if (!Components.requiredReady(this)) return
        lastNodeStartAt = System.currentTimeMillis()
        SourcePull.markPendingBootStarted(this)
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
        // Pending slot confirmation must see the new slot's own
        // process answering — version + boot nonce + not the
        // pre-start process (3.4.4) — not a still-running old one,
        // even at the same version.
        val health = if (desired) ServiceProbe.health(Prefs.serviceUrl(this)) else null
        val healthy = health != null && SourcePull.confirmMatches(this, health)
        if (!desired) {
            // Manual stop disarms: a later app-open / sticky restart
            // must not bring the service back on its own.
            watchdogArmed = false
            unhealthyStreak = 0
        } else if (!watchdogArmed) {
            // Desired from a previous session but never armed in this
            // one (app reopened / process revived): show status only,
            // wait for the user to tap 启动. Confirm-only exception
            // (3.5.4): a pending slot whose own process is already
            // answering healthy (confirmMatches passed) has proved
            // itself — clear pendingBoot instead of leaving it stuck
            // neither confirmed nor fallen back (优化需求 06). No
            // restart/fallback from here; that still needs arming.
            if (healthy) SourcePull.markBootSuccess(this, health)
            unhealthyStreak = 0
        } else if (healthy) {
            unhealthyStreak = 0
            // A/B slot proved itself (confirmMatches already passed).
            SourcePull.markBootSuccess(this, health)
        } else {
            unhealthyStreak += 1
            // Give a fresh Node process time to unpack/boot before judging;
            // after that, restart it with capped backoff.
            val sinceStart = System.currentTimeMillis() - lastNodeStartAt
            val backoffMs = minOf(60_000L, 5_000L shl minOf(unhealthyStreak, 4))
            // A/B: pending slot never came up within 2 minutes of
            // its first actual start -> flip back to last good and
            // boot that. The deadline runs from pendingSince, not
            // sinceStart: the backoff restart below resets
            // lastNodeStartAt every ~65s, so sinceStart could never
            // pass 120s and this fallback never fired (3.4.2).
            val pendingSince = SourcePull.pendingSince(this)
            if (pendingSince > 0L &&
                System.currentTimeMillis() - pendingSince > 120_000 &&
                SourcePull.fallbackSlot(this)
            ) {
                stopService(Intent(this, NodeService::class.java))
                lastNodeStartAt = 0L
                startNodeService()
            } else if (sinceStart > 20_000 && sinceStart > backoffMs) startNodeService()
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
        }
        // One shared notification for every foreground service; if the
        // :node / :build process exiting took it down, put it back.
        ServiceNotification.ensurePosted(this)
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

}

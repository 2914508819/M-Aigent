package com.maigent.host

import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.WindowManager
import android.widget.LinearLayout
import android.widget.TextView
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import kotlin.math.abs

/**
 * 后台任务悬浮条 (3.1.4) + 任务状态上岛的轮询宿主.
 *
 * The floating bar is ONE surface with ONE payload: background
 * task CONTENT (running tool + target, else reply tail, else
 * the task itself) over OTHER apps, hidden in our own
 * foreground. It never shows the virtual screen and never
 * mirrors the island (user, 2026-12-21: "我要的是灵动岛可以在
 * 前台显示，你给我搞成悬浮条；悬浮条显示虚拟屏干啥"). The
 * 3.2.3 in-app overlay capsule replica is deleted — foreground
 * status belongs on the real island (LiveIsland), which this
 * poll now updates foreground or background.
 *
 * Data source: poll the local Node service's lightweight
 * GET /api/background-tasks every 2s, plus probe the vscreen
 * daemon directly (host ground truth for the forced island,
 * never Node/model reporting). A failed poll hides the bar
 * instead of leaving a stale capsule up.
 *
 * Flicker discipline (3.2.4): while the virtual screen ran,
 * M-Aigent itself flashed the main screen and interrupted
 * typing — the churn was ours, not the display's: an overlay
 * window updated every poll, a frame bitmap swapped into it,
 * an infinite breathing animation redrawing the overlay
 * surface, and island re-notifies with a fresh BigPicture
 * every 4s. All removed or capped: no overlay in foreground,
 * no animator, window layout only on text change, island
 * frame re-notify at most every 8s and only when the frame
 * actually changed, island updates never auto-expand.
 *
 * Dragging moves the capsule (position persisted); a tap brings
 * MainActivity forward. All window operations run on the main
 * thread and are exception-guarded.
 */
object FloatingBar {
    private const val POLL_SECONDS = 2L
    private const val COMPLETED_FLASH_MS = 3_000L
    private const val FRAME_REFETCH_MS = 8_000L

    private val main = Handler(Looper.getMainLooper())
    private var scheduler: ScheduledExecutorService? = null
    @Volatile private var appContext: Context? = null

    // Window state, main thread only.
    private var windowManager: WindowManager? = null
    private var root: LinearLayout? = null
    private var dot: TextView? = null
    private var text: TextView? = null
    private var params: WindowManager.LayoutParams? = null
    private var shownText: String? = null
    private var shownCompleted = false
    @Volatile private var wasForeground = false

    // Poll-thread state.
    @Volatile private var wasRunning = false
    @Volatile private var completedUntil = 0L
    @Volatile private var lastContent: String? = null
    // Island 已回复 landing, separate from the bar flash so it
    // works even when the floating bar itself is switched off.
    @Volatile private var islandWasRunning = false
    @Volatile private var islandRepliedUntil = 0L
    // Expanded-island small window: cached virtual-screen frame,
    // refetched only when the daemon's frame timestamp moves and
    // at most every FRAME_REFETCH_MS, so a live screen does not
    // re-notify the island (flash) every poll.
    @Volatile private var vscreenFrame: Bitmap? = null
    @Volatile private var vscreenFrameKey: String? = null
    @Volatile private var vscreenFrameAt = 0L
    @Volatile private var vscreenFrameFetchedAt = 0L
    // Sticky forced-island state (3.2.5): one failed daemon
    // probe (busy encoding a frame, socket hiccup) used to
    // downgrade the forced vscreen island to an ordinary
    // status post — subtitle text, content intent, no frame —
    // so the island the user tapped jumped into the app with
    // nothing to expand. Keep the last known display state
    // briefly while the server still reports vscreen work.
    @Volatile private var lastVscreen: JSONObject? = null
    @Volatile private var lastVscreenAt = 0L

    /** Idempotent; called from HostService.onCreate. */
    @Synchronized
    fun start(context: Context) {
        appContext = context.applicationContext
        if (scheduler != null) return
        scheduler = Executors.newSingleThreadScheduledExecutor { runnable ->
            Thread(runnable, "maigent-floating-bar").apply { isDaemon = true }
        }.also {
            it.scheduleWithFixedDelay({ tick() }, 1, POLL_SECONDS, TimeUnit.SECONDS)
        }
    }

    /** HostService going away: stop polling and remove the window. */
    @Synchronized
    fun stop() {
        scheduler?.shutdownNow()
        scheduler = null
        wasRunning = false
        completedUntil = 0L
        islandWasRunning = false
        islandRepliedUntil = 0L
        appContext?.let { LiveIsland.cancel(it) }
        main.post { hide() }
    }

    /** Switch flipped off in 设置： hide right now, don't wait a poll. */
    fun hideNow() {
        wasRunning = false
        completedUntil = 0L
        main.post { hide() }
    }

    private fun tick() {
        val context = appContext ?: return
        try {
            // Virtual-screen visibility is probed straight from
            // the daemon every tick, before any switch check:
            // while the display exists the island is forced, so
            // neither the 上岛 switch nor Node being down can
            // hide the AI's second screen from the user.
            val foreground = TaskNotification.inForeground
            if (foreground != wasForeground) {
                // HyperOS drops the promoted island across
                // foreground transitions; force one re-post
                // instead of deduping a dead island.
                wasForeground = foreground
                LiveIsland.invalidate()
            }
            val probedVscreen = VScreenEngine.displayState(context)
            if (probedVscreen != null) {
                lastVscreen = probedVscreen
                lastVscreenAt = System.currentTimeMillis()
            }
            // The bar itself: other apps only, content only.
            val barEligible = Prefs.floatingBarEnabled(context) &&
                Settings.canDrawOverlays(context) &&
                Prefs.serviceDesired(context) &&
                !foreground
            // The island: foreground AND background (3.2.4).
            val islandWanted = Prefs.liveIslandEnabled(context) &&
                Prefs.serviceDesired(context)
            if (!barEligible) {
                wasRunning = false
                completedUntil = 0L
                main.post { hide() }
                if (!islandWanted && probedVscreen == null) {
                    islandWasRunning = false
                    islandRepliedUntil = 0L
                    LiveIsland.cancel(context)
                    return
                }
            }
            val summary = fetchSummary(context)
            if (summary == null && probedVscreen == null && lastVscreen == null) {
                wasRunning = false
                completedUntil = 0L
                islandWasRunning = false
                islandRepliedUntil = 0L
                LiveIsland.cancel(context)
                main.post { hide() }
                return
            }
            val total = summary?.first ?: 0
            val content = summary?.second
            val status = summary?.third
            val vscreen = probedVscreen ?: lastVscreen?.takeIf {
                System.currentTimeMillis() - lastVscreenAt < 20_000L &&
                    (status == "虚拟屏" || status == "看屏幕")
            }
            if (total == 0 && status != "虚拟屏" && status != "看屏幕") {
                lastVscreen = null
            }
            if (vscreen != null) {
                // Forced island. 提问 outranks; an active screen
                // look shows the eye; otherwise the phone-clone
                // glyph until close / idle exit. Tap expands to
                // the frame; nothing here touches the bar.
                islandWasRunning = false
                islandRepliedUntil = 0L
                val islandStatus = when (status) {
                    "提问" -> "提问"
                    "看屏幕" -> "看屏幕"
                    else -> "虚拟屏"
                }
                val frameAt = vscreen.optLong("frameAt", 0L)
                val nowMs = System.currentTimeMillis()
                if (vscreen.optBoolean("frameReady") && frameAt != vscreenFrameAt &&
                    (vscreenFrame == null ||
                        nowMs - vscreenFrameFetchedAt >= FRAME_REFETCH_MS)
                ) {
                    vscreenFrameFetchedAt = nowMs
                    VScreenEngine.latestFrame(context)?.let { (bitmap, key) ->
                        vscreenFrame = bitmap
                        vscreenFrameKey = key
                        vscreenFrameAt = frameAt
                    }
                }
                val pkg = vscreen.optString("lastLaunchedPackage")
                val detail = if (pkg.isNotEmpty()) "虚拟屏 · $pkg"
                    else "虚拟屏运行中，展开看画面"
                LiveIsland.update(
                    context, islandStatus, force = true,
                    frame = vscreenFrame, frameKey = vscreenFrameKey,
                    detail = detail,
                )
            } else {
                vscreenFrame = null
                vscreenFrameKey = null
                vscreenFrameAt = 0L
                vscreenFrameFetchedAt = 0L
                // Island: status word only, foreground included.
                // Work draining to zero lands on 已回复 briefly.
                if (total > 0) {
                    islandWasRunning = true
                    islandRepliedUntil = 0L
                    LiveIsland.update(context, status ?: "工作中")
                } else if (islandWasRunning) {
                    islandWasRunning = false
                    islandRepliedUntil =
                        System.currentTimeMillis() + COMPLETED_FLASH_MS + 2_000L
                    LiveIsland.update(context, "已回复", ongoing = false)
                } else if (System.currentTimeMillis() >= islandRepliedUntil) {
                    LiveIsland.cancel(context)
                }
            }
            if (!barEligible) return
            when {
                total > 0 && content != null -> {
                    wasRunning = true
                    completedUntil = 0L
                    lastContent = content
                    main.post { show(content, completed = false) }
                }
                wasRunning -> {
                    wasRunning = false
                    completedUntil = System.currentTimeMillis() + COMPLETED_FLASH_MS
                    val done = lastContent?.let { "✓ $it" } ?: "任务完成 ✓"
                    main.post { show(done, completed = true) }
                }
                System.currentTimeMillis() < completedUntil -> Unit // keep flashing
                else -> main.post { hide() }
            }
        } catch (_: Throwable) {
            // Never let the poll thread die or spam: next tick retries.
        }
    }

    /** (total, content, status) from the local service, or null when unreachable/invalid. */
    private fun fetchSummary(context: Context): Triple<Int, String?, String?>? = try {
        val conn = URL("${Prefs.serviceUrl(context)}/api/background-tasks")
            .openConnection() as HttpURLConnection
        conn.connectTimeout = 1200
        conn.readTimeout = 1200
        conn.requestMethod = "GET"
        val body = conn.inputStream.bufferedReader().readText()
        conn.disconnect()
        val json = JSONObject(body)
        val total = json.optInt("total", -1)
        if (total < 0) null
        else Triple(
            total,
            json.optString("content").takeIf { it.isNotEmpty() && it != "null" }
                ?: json.optString("label").takeIf { it.isNotEmpty() && it != "null" },
            json.optString("status").takeIf { it.isNotEmpty() && it != "null" },
        )
    } catch (_: Exception) {
        null
    }

    // ---------- window (main thread) ----------

    private fun dp(context: Context, v: Int) =
        (v * context.resources.displayMetrics.density).toInt()

    private fun show(label: String, completed: Boolean) {
        val context = appContext ?: return
        // Re-check on the main thread: permission may have been
        // revoked (or the app foregrounded) since the poll ran.
        // The bar never shows in our own foreground — that
        // surface is the island's (3.2.4).
        if (!Settings.canDrawOverlays(context) ||
            !Prefs.floatingBarEnabled(context) ||
            TaskNotification.inForeground
        ) {
            hide()
            return
        }
        // Nothing changed: touch no window at all (3.2.4 flicker).
        if (root?.parent != null && shownText == label &&
            shownCompleted == completed
        ) return
        try {
            if (root == null) buildWindow(context)
            val view = root ?: return
            text?.text = label
            shownText = label
            shownCompleted = completed
            dot?.setTextColor(
                if (completed) Color.parseColor("#3d9970")
                else Color.parseColor("#a18ae8"),
            )
            val wm = windowManager ?: return
            val layout = params ?: return
            if (view.parent == null) wm.addView(view, layout)
            else wm.updateViewLayout(view, layout)
        } catch (_: Throwable) {
            dropWindow()
        }
    }

    private fun hide() {
        shownText = null
        val view = root ?: return
        try {
            if (view.parent != null) windowManager?.removeView(view)
        } catch (_: Throwable) {
            // Already detached (permission revoked / service killed).
        }
    }

    private fun dropWindow() {
        hide()
        root = null
        dot = null
        text = null
        params = null
        windowManager = null
    }

    private fun buildWindow(context: Context) {
        val wm = context.getSystemService(WindowManager::class.java) ?: return
        windowManager = wm
        val metrics = context.resources.displayMetrics
        val savedX = Prefs.floatingBarX(context)
        val savedY = Prefs.floatingBarY(context)
        val startX = if (savedX >= 0) savedX else metrics.widthPixels - dp(context, 210)
        val startY = if (savedY >= 0) savedY else dp(context, 120)
        params = WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            x = startX.coerceIn(0, maxOf(0, metrics.widthPixels - dp(context, 80)))
            y = startY.coerceIn(0, maxOf(0, metrics.heightPixels - dp(context, 80)))
        }

        val dotView = TextView(context).apply {
            text = "●"
            textSize = 11f
            setTextColor(Color.parseColor("#a18ae8"))
        }
        val textView = TextView(context).apply {
            textSize = 13f
            setTextColor(Color.WHITE)
            maxLines = 1
            ellipsize = android.text.TextUtils.TruncateAt.END
            maxWidth = dp(context, 280)
            setPadding(dp(context, 6), 0, 0, 0)
        }
        val capsule = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            background = GradientDrawable().apply {
                cornerRadius = dp(context, 24).toFloat()
                setColor(Color.argb(235, 32, 33, 39))
                setStroke(dp(context, 1), Color.argb(90, 161, 138, 232))
            }
            setPadding(dp(context, 12), dp(context, 8), dp(context, 14), dp(context, 8))
            elevation = dp(context, 6).toFloat()
            addView(dotView)
            addView(textView)
        }
        dot = dotView
        text = textView
        root = capsule
        installTouch(context, capsule)
    }

    /** Drag to move (persisted); tap (no real movement) opens the app. */
    private fun installTouch(context: Context, view: View) {
        val slop = ViewConfiguration.get(context).scaledTouchSlop
        var downRawX = 0f
        var downRawY = 0f
        var startX = 0
        var startY = 0
        var dragged = false
        view.setOnTouchListener { _, event ->
            val layout = params ?: return@setOnTouchListener false
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    downRawX = event.rawX
                    downRawY = event.rawY
                    startX = layout.x
                    startY = layout.y
                    dragged = false
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = event.rawX - downRawX
                    val dy = event.rawY - downRawY
                    if (abs(dx) > slop || abs(dy) > slop) dragged = true
                    if (dragged) {
                        val metrics = context.resources.displayMetrics
                        layout.x = (startX + dx.toInt())
                            .coerceIn(0, maxOf(0, metrics.widthPixels - view.width))
                        layout.y = (startY + dy.toInt())
                            .coerceIn(0, maxOf(0, metrics.heightPixels - view.height))
                        try {
                            if (view.parent != null)
                                windowManager?.updateViewLayout(view, layout)
                        } catch (_: Throwable) {
                        }
                    }
                    true
                }
                MotionEvent.ACTION_UP -> {
                    if (dragged) {
                        Prefs.setFloatingBarPosition(context, layout.x, layout.y)
                    } else {
                        openApp(context)
                    }
                    true
                }
                MotionEvent.ACTION_CANCEL -> true
                else -> false
            }
        }
    }

    private fun openApp(context: Context) {
        hide()
        try {
            context.startActivity(
                Intent(context, MainActivity::class.java).addFlags(
                    Intent.FLAG_ACTIVITY_NEW_TASK or
                        Intent.FLAG_ACTIVITY_CLEAR_TOP or
                        Intent.FLAG_ACTIVITY_SINGLE_TOP,
                ),
            )
        } catch (_: Throwable) {
        }
    }
}

package com.maigent.host

import android.animation.ObjectAnimator
import android.animation.ValueAnimator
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
 * 后台任务悬浮条 (3.1.4, 目标清单第 4 条, first version).
 *
 * A small edge capsule shown over other apps while background work
 * runs. Data source: this host polls the local Node
 * service's lightweight GET /api/background-tasks every 2s — but
 * only while the bar could actually show (switch on, overlay
 * permission granted, service desired, app backgrounded), so an
 * idle/foreground app pays nothing. Polling beat a bridge push:
 * the bridge is request/response from Node and has no host-side
 * subscription channel, while the summary endpoint is a trivial
 * in-memory projection; a failed poll (Node down/restarting) just
 * hides the bar instead of leaving a stale capsule up.
 *
 * Show/hide contract:
 * - switch off or no SYSTEM_ALERT_WINDOW grant: never shows;
 * - app in foreground (TaskNotification.inForeground, the same
 *   resumed-activity count the task notifications use): hidden;
 * - backgrounded with running tasks: shows actual CONTENT from
 *   the server (running tool + target, else reply tail, else the
 *   task itself) — never a count/status (3.1.9; status words
 *   belong on the island);
 * - the poll that first sees zero after running flashes
 *   ✓ + last content for ~3s and lands the island on 已回复
 *   briefly, then both hide. The 3.1.0/3.0.4 system notifications are
 *   untouched; this is a quiet visual, no sound/vibration.
 *
 * Dragging moves the capsule (position persisted); a tap brings
 * MainActivity forward. All window operations run on the main
 * thread and are exception-guarded: a revoked permission or a
 * dying service removes the window cleanly, never a zombie.
 */
object FloatingBar {
    private const val POLL_SECONDS = 2L
    private const val COMPLETED_FLASH_MS = 3_000L

    private val main = Handler(Looper.getMainLooper())
    private var scheduler: ScheduledExecutorService? = null
    @Volatile private var appContext: Context? = null

    // Window state, main thread only.
    private var windowManager: WindowManager? = null
    private var root: LinearLayout? = null
    private var dot: TextView? = null
    private var text: TextView? = null
    private var params: WindowManager.LayoutParams? = null
    private var breathing: ObjectAnimator? = null
    private var shownText: String? = null

    // Poll-thread state.
    @Volatile private var wasRunning = false
    @Volatile private var completedUntil = 0L
    @Volatile private var lastContent: String? = null
    // Island 已回复 landing: separate from the capsule flash so it
    // works even when the floating bar itself is switched off.
    @Volatile private var islandWasRunning = false
    @Volatile private var islandRepliedUntil = 0L
    // Expanded-island small window (3.2.2): cached virtual-screen
    // frame, refetched only when the daemon's frame timestamp
    // moves, so a static screen costs no re-encode per poll.
    @Volatile private var vscreenFrame: Bitmap? = null
    @Volatile private var vscreenFrameKey: String? = null
    @Volatile private var vscreenFrameAt = 0L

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
            // Virtual-screen visibility (3.2.2) is probed straight
            // from the daemon every tick, before any switch or
            // foreground check: while the display exists the
            // island is forced, so neither the 上岛 switch, nor
            // being inside the app, nor Node being down can hide
            // the AI's second screen from the user.
            val vscreen = VScreenEngine.displayState(context)
            val eligible = Prefs.floatingBarEnabled(context) &&
                Settings.canDrawOverlays(context) &&
                Prefs.serviceDesired(context) &&
                !TaskNotification.inForeground
            // 任务进度上岛 (3.1.8) rides this same poll but needs
            // no overlay grant; either consumer keeps the poll alive.
            val islandWanted = Prefs.liveIslandEnabled(context) &&
                Prefs.serviceDesired(context) &&
                !TaskNotification.inForeground
            if (!eligible) {
                // Foreground / switch off / permission revoked /
                // service stopped: hide and forget the running
                // state, so returning to background starts clean
                // (no phantom 任务完成 flash for work that ended
                // while the user was watching the app).
                wasRunning = false
                completedUntil = 0L
                main.post { hide() }
                if (!islandWanted && vscreen == null) {
                    islandWasRunning = false
                    islandRepliedUntil = 0L
                    LiveIsland.cancel(context)
                    return
                }
            }
            val summary = fetchSummary(context)
            if (summary == null && vscreen == null) {
                // Node unreachable and no virtual screen: hide
                // quietly, retry next poll.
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
            if (vscreen != null) {
                // Forced island. 提问 still outranks (the user is
                // being asked something); an active screen look
                // shows the eye; otherwise the phone-clone glyph
                // for as long as the display exists — including
                // between tool calls and after the task ends,
                // until host_vscreen_close / idle exit.
                islandWasRunning = false
                islandRepliedUntil = 0L
                val islandStatus = when (status) {
                    "提问" -> "提问"
                    "看屏幕" -> "看屏幕"
                    else -> "虚拟屏"
                }
                val frameAt = vscreen.optLong("frameAt", 0L)
                if (!TaskNotification.inForeground &&
                    vscreen.optBoolean("frameReady") && frameAt != vscreenFrameAt
                ) {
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
                // Island: status word only. Work draining to zero
                // lands on 已回复 for a few seconds, then down.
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
            if (!eligible) return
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
        if (!Prefs.floatingBarEnabled(context) ||
            !Settings.canDrawOverlays(context) ||
            TaskNotification.inForeground
        ) {
            hide()
            return
        }
        try {
            if (root == null) buildWindow(context)
            val view = root ?: return
            if (shownText != label) {
                text?.text = label
                shownText = label
            }
            dot?.setTextColor(
                if (completed) Color.parseColor("#3d9970")
                else Color.parseColor("#a18ae8"),
            )
            if (completed) {
                breathing?.cancel()
                dot?.alpha = 1f
            } else if (breathing?.isRunning != true) {
                breathing = ObjectAnimator.ofFloat(dot, View.ALPHA, 1f, 0.3f).apply {
                    duration = 700
                    repeatMode = ValueAnimator.REVERSE
                    repeatCount = ValueAnimator.INFINITE
                    start()
                }
            }
            val wm = windowManager ?: return
            val layout = params ?: return
            if (view.parent == null) wm.addView(view, layout)
            else wm.updateViewLayout(view, layout)
        } catch (_: Throwable) {
            // addView can throw when the grant was just revoked;
            // drop all window state so the next poll rebuilds clean.
            dropWindow()
        }
    }

    private fun hide() {
        breathing?.cancel()
        breathing = null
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
        // Default spot: right edge, a bit below the top — out of the
        // way of most app content, easy to spot.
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
                cornerRadius = dp(context, 999).toFloat()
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
        // Hide first so the capsule never sits over our own UI while
        // the activity comes forward; the next poll also hides it
        // via inForeground, this just avoids the flicker.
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

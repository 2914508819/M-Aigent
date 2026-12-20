package com.maigent.host

import android.app.Activity
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import java.util.concurrent.Executors

/**
 * 虚拟屏小窗 (3.2.6 退步兼容): the expandable small window onto
 * the virtual screen, as its own page.
 *
 * Why not the island itself: on the user's HyperOS the promoted/
 * focus island renders the status capsule but pull-down expand
 * never opened the frame window (3.2.2–3.2.5, device-verified),
 * and re-posting the notification with a fresh frame bitmap
 * every few seconds flashed the main screen and interrupted
 * typing. So the island now carries STATUS only （眼睛/分身，
 * forced while the display exists) and tapping it — or its
 * 「看虚拟屏」 action — opens this page, which is a channel that
 * really expands. The frame is fetched only while this page is
 * resumed (probe semantics: looking must not keep the display
 * alive), at most ~1 frame per 1.2s, and the bitmap is swapped
 * only when the frame actually changed.
 */
class VScreenPreviewActivity : Activity() {
    private val handler = Handler(Looper.getMainLooper())
    private val executor = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "maigent-vscreen-preview").apply { isDaemon = true }
    }
    private lateinit var statusText: TextView
    private lateinit var frameView: ImageView
    @Volatile private var resumed = false
    @Volatile private var shownKey: String? = null

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.rgb(16, 16, 20))
            setPadding(dp(16), dp(20), dp(16), dp(16))
        }
        val head = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        head.addView(TextView(this).apply {
            text = "虚拟屏画面"
            textSize = 18f
            setTextColor(Color.WHITE)
            layoutParams = LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f,
            )
        })
        head.addView(TextView(this).apply {
            text = "关闭"
            textSize = 14f
            setTextColor(Color.WHITE)
            gravity = Gravity.CENTER
            background = GradientDrawable().apply {
                cornerRadius = dp(16).toFloat()
                setColor(Color.argb(60, 255, 255, 255))
            }
            setPadding(dp(16), dp(7), dp(16), dp(7))
            setOnClickListener { finish() }
        })
        root.addView(head)
        statusText = TextView(this).apply {
            text = "正在读取虚拟屏…"
            textSize = 13f
            setTextColor(Color.argb(200, 255, 255, 255))
            setPadding(0, dp(8), 0, dp(12))
        }
        root.addView(statusText)
        frameView = ImageView(this).apply {
            scaleType = ImageView.ScaleType.FIT_CENTER
            adjustViewBounds = true
            background = GradientDrawable().apply {
                cornerRadius = dp(18).toFloat()
                setColor(Color.rgb(28, 28, 34))
            }
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f,
            )
        }
        root.addView(frameView)
        setContentView(root)
    }

    override fun onResume() {
        super.onResume()
        resumed = true
        refresh()
    }

    override fun onPause() {
        resumed = false
        handler.removeCallbacksAndMessages(null)
        super.onPause()
    }

    override fun onDestroy() {
        executor.shutdownNow()
        super.onDestroy()
    }

    private fun refresh() {
        if (!resumed) return
        executor.execute {
            val state = VScreenEngine.displayState(this)
            val frame = if (state != null) VScreenEngine.latestFrame(this) else null
            handler.post {
                if (!resumed) return@post
                if (state == null) {
                    statusText.text = "虚拟屏未运行（AI 创建虚拟屏后，点岛就能在这里看画面）"
                    if (shownKey != null) {
                        frameView.setImageBitmap(null)
                        shownKey = null
                    }
                } else {
                    val pkg = state.optString("lastLaunchedPackage")
                    statusText.text = buildString {
                        append("虚拟屏运行中")
                        if (pkg.isNotEmpty()) append(" · ").append(pkg)
                        append(" · 画面自动刷新，关掉本页不影响虚拟屏")
                    }
                    if (frame != null && frame.second != shownKey) {
                        shownKey = frame.second
                        frameView.setImageBitmap(frame.first)
                    }
                }
                handler.postDelayed({ refresh() }, 1_200L)
            }
        }
    }
}

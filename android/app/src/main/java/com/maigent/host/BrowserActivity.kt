package com.maigent.host

import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.ViewGroup
import android.view.inputmethod.EditorInfo
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast

/**
 * Visible 内建浏览器：shows the same shared WebView the agent drives
 * via host.browser.*, so the user can watch, take over (login,
 * captcha), or browse manually. Closing returns the WebView to the
 * offscreen engine; the page/session survives.
 */
class BrowserActivity : Activity() {
    companion object {
        const val EXTRA_PUSH_MESSAGE = "push_message"
    }

    private val handler = Handler(Looper.getMainLooper())
    private lateinit var address: EditText
    private lateinit var titleText: TextView
    private var editing = false

    private val ticker = object : Runnable {
        override fun run() {
            if (!editing) {
                val url = BrowserEngine.currentUrl
                if (url.isNotEmpty() && address.text.toString() != url) {
                    address.setText(url)
                }
            }
            val title = BrowserEngine.currentTitle
            titleText.text = when {
                BrowserEngine.loading -> "加载中…"
                title.isNotEmpty() -> title
                else -> "内建浏览器"
            }
            handler.postDelayed(this, 600)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val density = resources.displayMetrics.density
        fun dp(v: Int) = (v * density).toInt()
        val dark = (resources.configuration.uiMode and
            android.content.res.Configuration.UI_MODE_NIGHT_MASK) ==
            android.content.res.Configuration.UI_MODE_NIGHT_YES
        val bg = if (dark) Color.rgb(24, 23, 32) else Color.rgb(247, 246, 252)
        val surface = if (dark) Color.rgb(38, 36, 50) else Color.WHITE
        val textColor = if (dark) Color.rgb(238, 236, 248) else Color.rgb(45, 44, 54)
        val secondary = if (dark) Color.rgb(168, 164, 188) else Color.rgb(110, 108, 128)
        val purple = Color.rgb(124, 108, 224)

        val root = LinearLayout(this)
        root.orientation = LinearLayout.VERTICAL
        root.setBackgroundColor(bg)

        titleText = TextView(this).apply {
            text = "内建浏览器"
            textSize = 13f
            setTextColor(secondary)
            maxLines = 1
            ellipsize = android.text.TextUtils.TruncateAt.END
            setPadding(dp(14), dp(10), dp(14), 0)
        }
        root.addView(titleText)

        val bar = LinearLayout(this)
        bar.orientation = LinearLayout.HORIZONTAL
        bar.gravity = Gravity.CENTER_VERTICAL
        bar.setPadding(dp(8), dp(8), dp(8), dp(8))

        fun navButton(label: String, action: () -> Unit) = TextView(this).apply {
            text = label
            textSize = 17f
            gravity = Gravity.CENTER
            setTextColor(purple)
            setPadding(dp(10), dp(8), dp(10), dp(8))
            setOnClickListener { action() }
        }
        bar.addView(navButton("‹") { if (!BrowserEngine.goBack()) finish() })
        bar.addView(navButton("›") { BrowserEngine.goForward() })
        bar.addView(navButton("↻") { BrowserEngine.reload() })

        address = EditText(this).apply {
            hint = "输入网址"
            textSize = 14f
            setTextColor(textColor)
            setHintTextColor(secondary)
            maxLines = 1
            inputType = android.text.InputType.TYPE_CLASS_TEXT or
                android.text.InputType.TYPE_TEXT_VARIATION_URI
            imeOptions = EditorInfo.IME_ACTION_GO
            background = GradientDrawable().apply {
                cornerRadius = dp(12).toFloat()
                setColor(surface)
            }
            setPadding(dp(12), dp(9), dp(12), dp(9))
            setOnFocusChangeListener { _, hasFocus -> editing = hasFocus }
            setOnEditorActionListener { _, actionId, _ ->
                if (actionId == EditorInfo.IME_ACTION_GO) {
                    go()
                    true
                } else false
            }
        }
        bar.addView(
            address,
            LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f),
        )
        bar.addView(navButton("前往") { go() })
        bar.addView(navButton("关闭") { finish() })
        root.addView(bar)

        val holder = FrameLayout(this)
        root.addView(
            holder,
            LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f,
            ),
        )
        setContentView(root)
        BrowserEngine.attachTo(holder, this)
        showPushMessage(intent)
        if (BrowserEngine.currentUrl.isEmpty()) {
            address.requestFocus()
        } else {
            address.setText(BrowserEngine.currentUrl)
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        showPushMessage(intent)
    }

    private fun showPushMessage(intent: Intent?) {
        val message = intent?.getStringExtra(EXTRA_PUSH_MESSAGE)?.trim().orEmpty()
        if (message.isNotEmpty()) {
            Toast.makeText(this, message, Toast.LENGTH_LONG).show()
        }
    }

    private fun go() {
        val raw = address.text.toString()
        if (raw.isBlank()) return
        editing = false
        address.clearFocus()
        if (!BrowserEngine.navigate(this, raw)) {
            Toast.makeText(
                this, "只打开公开 http/https 网页", Toast.LENGTH_SHORT,
            ).show()
        }
    }

    override fun onResume() {
        super.onResume()
        handler.post(ticker)
    }

    override fun onPause() {
        handler.removeCallbacks(ticker)
        super.onPause()
    }

    override fun onDestroy() {
        BrowserEngine.detach()
        super.onDestroy()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (!BrowserEngine.goBack()) finish()
    }
}

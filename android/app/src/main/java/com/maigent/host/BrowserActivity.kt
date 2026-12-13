package com.maigent.host

import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.graphics.Color
import android.graphics.Outline
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.ViewOutlineProvider
import android.view.inputmethod.EditorInfo
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast

/**
 * Visible 内建浏览器 (2.7.16): status head (应用内浏览器 +
 * 已完成/加载中 · 域名， × 关闭、… 菜单）, the shared WebView as a
 * rounded page card, and a floating takeover bar. 接管 is semantic,
 * not decorative: while the user holds control, BrowserEngine
 * refuses agent browser_* calls; 交还 (or closing the page) hands
 * the browser back to the agent.
 */
class BrowserActivity : Activity() {
    companion object {
        const val EXTRA_PUSH_MESSAGE = "push_message"
    }

    private val handler = Handler(Looper.getMainLooper())
    private lateinit var address: EditText
    private lateinit var addressRow: LinearLayout
    private lateinit var statusText: TextView
    private lateinit var takeoverLabel: TextView
    private lateinit var takeoverButton: TextView
    private var editing = false

    private val ticker = object : Runnable {
        override fun run() {
            if (!editing) {
                val url = BrowserEngine.currentUrl
                if (url.isNotEmpty() && address.text.toString() != url) {
                    address.setText(url)
                }
            }
            val host = try {
                android.net.Uri.parse(BrowserEngine.currentUrl).host ?: ""
            } catch (_: Exception) { "" }
            statusText.text = when {
                BrowserEngine.loading ->
                    if (host.isNotEmpty()) "加载中 · $host" else "加载中…"
                host.isNotEmpty() -> "已完成 · $host"
                else -> "内建浏览器"
            }
            val control = BrowserEngine.userControl
            takeoverLabel.text =
                if (control) "你正在操作" else "宝宝正在使用浏览器"
            takeoverButton.text = if (control) "交还" else "接管"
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
        val bg = if (dark) Color.rgb(16, 15, 22) else Color.rgb(24, 23, 32)
        val surface = if (dark) Color.rgb(38, 36, 50) else Color.WHITE
        val secondary = Color.rgb(168, 164, 188)
        val purple = Color.rgb(124, 108, 224)

        val root = FrameLayout(this)
        root.setBackgroundColor(bg)
        val column = LinearLayout(this)
        column.orientation = LinearLayout.VERTICAL
        root.addView(
            column,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            ),
        )

        // Status head: × | 应用内浏览器 / 状态·域名 | …
        val head = LinearLayout(this)
        head.orientation = LinearLayout.HORIZONTAL
        head.gravity = Gravity.CENTER_VERTICAL
        head.setPadding(dp(8), dp(10), dp(8), dp(6))
        fun headButton(label: String, action: () -> Unit) = TextView(this).apply {
            text = label
            textSize = 20f
            gravity = Gravity.CENTER
            setTextColor(Color.WHITE)
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(Color.rgb(52, 50, 66))
            }
            layoutParams = LinearLayout.LayoutParams(dp(42), dp(42))
            setOnClickListener { action() }
        }
        head.addView(headButton("×") { finish() })
        val titles = LinearLayout(this)
        titles.orientation = LinearLayout.VERTICAL
        titles.gravity = Gravity.CENTER
        titles.addView(TextView(this).apply {
            text = "应用内浏览器"
            textSize = 17f
            gravity = Gravity.CENTER
            setTextColor(Color.WHITE)
            setTypeface(typeface, android.graphics.Typeface.BOLD)
        })
        statusText = TextView(this).apply {
            text = "内建浏览器"
            textSize = 12f
            gravity = Gravity.CENTER
            setTextColor(secondary)
            maxLines = 1
            ellipsize = android.text.TextUtils.TruncateAt.END
        }
        titles.addView(statusText)
        head.addView(
            titles,
            LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f),
        )
        head.addView(headButton("…") { showMenu() })
        column.addView(head)

        // Address row: secondary, revealed from the … menu (or when
        // no page is open yet), never occupying the head.
        addressRow = LinearLayout(this)
        addressRow.orientation = LinearLayout.HORIZONTAL
        addressRow.gravity = Gravity.CENTER_VERTICAL
        addressRow.setPadding(dp(12), dp(4), dp(12), dp(8))
        addressRow.visibility = View.GONE
        address = EditText(this).apply {
            hint = "输入网址"
            textSize = 14f
            setTextColor(Color.rgb(45, 44, 54))
            setHintTextColor(Color.rgb(110, 108, 128))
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
        addressRow.addView(
            address,
            LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f),
        )
        addressRow.addView(TextView(this).apply {
            text = "前往"
            textSize = 15f
            gravity = Gravity.CENTER
            setTextColor(Color.rgb(168, 150, 255))
            setPadding(dp(12), dp(8), dp(4), dp(8))
            setOnClickListener { go() }
        })
        column.addView(addressRow)

        // Page card: shared WebView, rounded, inset from the head.
        val holder = FrameLayout(this)
        holder.background = GradientDrawable().apply {
            cornerRadius = dp(20).toFloat()
            setColor(Color.WHITE)
        }
        holder.clipToOutline = true
        holder.outlineProvider = object : ViewOutlineProvider() {
            override fun getOutline(view: View, outline: Outline) {
                outline.setRoundRect(0, 0, view.width, view.height, dp(20).toFloat())
            }
        }
        val holderParams = LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f,
        )
        holderParams.setMargins(dp(10), dp(4), dp(10), dp(10))
        column.addView(holder, holderParams)

        // Floating takeover bar.
        val bar = LinearLayout(this)
        bar.orientation = LinearLayout.HORIZONTAL
        bar.gravity = Gravity.CENTER_VERTICAL
        bar.background = GradientDrawable().apply {
            cornerRadius = dp(28).toFloat()
            setColor(Color.rgb(44, 42, 56))
        }
        bar.setPadding(dp(18), dp(10), dp(10), dp(10))
        takeoverLabel = TextView(this).apply {
            text = "宝宝正在使用浏览器"
            textSize = 15f
            setTextColor(Color.WHITE)
        }
        bar.addView(
            takeoverLabel,
            LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f),
        )
        takeoverButton = TextView(this).apply {
            text = "接管"
            textSize = 15f
            gravity = Gravity.CENTER
            setTextColor(Color.WHITE)
            background = GradientDrawable().apply {
                cornerRadius = dp(22).toFloat()
                setColor(purple)
            }
            setPadding(dp(22), dp(10), dp(22), dp(10))
            setOnClickListener {
                BrowserEngine.setUserControl(!BrowserEngine.userControl)
                handler.removeCallbacks(ticker)
                handler.post(ticker)
            }
        }
        bar.addView(takeoverButton)
        val barParams = FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT,
            Gravity.BOTTOM,
        )
        barParams.setMargins(dp(14), 0, dp(14), dp(18))
        root.addView(bar, barParams)

        setContentView(root)
        BrowserEngine.attachTo(holder, this)
        showPushMessage(intent)
        if (BrowserEngine.currentUrl.isEmpty()) {
            addressRow.visibility = View.VISIBLE
            address.requestFocus()
        } else {
            address.setText(BrowserEngine.currentUrl)
        }
    }

    private fun showMenu() {
        val items = arrayOf("输入网址", "刷新", "后退", "前进")
        AlertDialog.Builder(this)
            .setItems(items) { _, which ->
                when (which) {
                    0 -> {
                        addressRow.visibility =
                            if (addressRow.visibility == View.VISIBLE)
                                View.GONE else View.VISIBLE
                        if (addressRow.visibility == View.VISIBLE) {
                            address.setText(BrowserEngine.currentUrl)
                            address.requestFocus()
                        }
                    }
                    1 -> BrowserEngine.reload()
                    2 -> if (!BrowserEngine.goBack()) finish()
                    3 -> BrowserEngine.goForward()
                }
            }
            .show()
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
        // Closing the page hands the browser back: a takeover left
        // on with no visible page would block the agent forever.
        BrowserEngine.setUserControl(false)
        BrowserEngine.detach()
        super.onDestroy()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (!BrowserEngine.goBack()) finish()
    }
}

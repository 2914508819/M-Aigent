package com.maigent.host

import android.app.Activity
import android.app.Dialog
import android.content.Intent
import android.graphics.Color
import android.graphics.Outline
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.ViewOutlineProvider
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast

/**
 * Visible 内建浏览器 (2.7.18): status head (应用内浏览器 +
 * 已完成/加载中 · 域名， × 关闭、交还 pill top-right when the user
 * holds control, a round magnifier button that expands into the
 * address/search box, … 菜单 with 使用外部浏览器）, the shared WebView
 * as a rounded page card, and a floating takeover bar that stays
 * hidden until the user taps/swipes the page, then auto-hides.
 * 接管 is semantic: BrowserEngine refuses agent browser_* calls
 * while the user holds control, and both 接管 and 交还 notify the
 * agent through the Node service (handover wakes a turn when idle).
 * Closing the page hands control back silently.
 */
class BrowserActivity : Activity() {
    companion object {
        const val EXTRA_PUSH_MESSAGE = "push_message"
    }

    private val handler = Handler(Looper.getMainLooper())
    private lateinit var address: EditText
    private lateinit var addressBox: LinearLayout
    private lateinit var titles: LinearLayout
    private lateinit var searchButton: TextView
    private var searchExpanded = false
    private val purpleButtonColor = Color.rgb(124, 108, 224)
    private lateinit var statusText: TextView
    private lateinit var takeoverLabel: TextView
    private lateinit var takeoverButton: TextView
    private lateinit var handoverButton: TextView
    private lateinit var bar: LinearLayout
    private lateinit var shield: View
    private var editing = false

    private val hideBar = Runnable {
        bar.animate().alpha(0f).translationY(24f).setDuration(220)
            .withEndAction { bar.visibility = View.GONE }
            .start()
    }

    /** Page tap/swipe reveals the takeover bar; it fades out idle. */
    private fun showBar() {
        handler.removeCallbacks(hideBar)
        if (bar.visibility != View.VISIBLE) {
            bar.visibility = View.VISIBLE
            bar.alpha = 0f
            bar.translationY = 24f
            bar.animate().alpha(1f).translationY(0f).setDuration(180).start()
        } else {
            bar.animate().cancel()
            bar.alpha = 1f
            bar.translationY = 0f
        }
        handler.postDelayed(hideBar, 3_500)
    }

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
            // 交还 lives top-right in the head (user-circled spot),
            // always visible while in control; the bottom bar only
            // offers 接管.
            takeoverButton.visibility = if (control) View.GONE else View.VISIBLE
            handoverButton.visibility = if (control) View.VISIBLE else View.GONE
            if (::shield.isInitialized)
                shield.visibility = if (control) View.GONE else View.VISIBLE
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
        titles = LinearLayout(this)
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
        handoverButton = TextView(this).apply {
            text = "交还"
            textSize = 15f
            gravity = Gravity.CENTER
            setTextColor(Color.WHITE)
            background = GradientDrawable().apply {
                cornerRadius = dp(21).toFloat()
                setColor(purple)
            }
            setPadding(dp(18), dp(9), dp(18), dp(9))
            visibility = View.GONE
            setOnClickListener {
                BrowserEngine.setUserControl(false, this@BrowserActivity)
                if (::shield.isInitialized) shield.visibility = View.VISIBLE
                handler.removeCallbacks(ticker)
                handler.post(ticker)
                handler.removeCallbacks(hideBar)
                handler.post(hideBar)
            }
        }
        val handoverParams = LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            ViewGroup.LayoutParams.WRAP_CONTENT,
        )
        handoverParams.setMargins(0, 0, dp(8), 0)
        head.addView(handoverButton, handoverParams)
        // Address/search box (2.7.18): collapsed into a round
        // magnifier button in the head; tapping it grows the box
        // across the head (titles hide), tapping again / 前往 /
        // back collapses it. The head is always dark, so the field
        // is a dark pill with white text — the old row used a dark
        // surface in night mode with dark text, unreadable.
        addressBox = LinearLayout(this)
        addressBox.orientation = LinearLayout.HORIZONTAL
        addressBox.gravity = Gravity.CENTER_VERTICAL
        addressBox.visibility = View.GONE
        addressBox.background = GradientDrawable().apply {
            cornerRadius = dp(21).toFloat()
            setColor(Color.rgb(52, 50, 66))
        }
        addressBox.setPadding(dp(14), 0, dp(6), 0)
        address = EditText(this).apply {
            hint = "输入网址"
            textSize = 14f
            setTextColor(Color.WHITE)
            setHintTextColor(secondary)
            maxLines = 1
            setSingleLine(true)
            setSelectAllOnFocus(true)
            background = null
            inputType = android.text.InputType.TYPE_CLASS_TEXT or
                android.text.InputType.TYPE_TEXT_VARIATION_URI
            imeOptions = EditorInfo.IME_ACTION_GO
            setPadding(0, dp(9), dp(6), dp(9))
            setOnFocusChangeListener { _, hasFocus -> editing = hasFocus }
            setOnEditorActionListener { _, actionId, _ ->
                if (actionId == EditorInfo.IME_ACTION_GO) {
                    go()
                    true
                } else false
            }
        }
        addressBox.addView(
            address,
            LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f),
        )
        addressBox.addView(TextView(this).apply {
            text = "前往"
            textSize = 14f
            gravity = Gravity.CENTER
            setTextColor(Color.rgb(168, 150, 255))
            setPadding(dp(8), dp(8), dp(8), dp(8))
            setOnClickListener { go() }
        })
        val addressParams = LinearLayout.LayoutParams(
            0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f,
        )
        addressParams.setMargins(0, 0, dp(8), 0)
        head.addView(addressBox, addressParams)
        searchButton = headButton("⌕") {
            if (searchExpanded) collapseSearch() else expandSearch()
        }
        searchButton.textSize = 22f
        val searchParams = LinearLayout.LayoutParams(dp(42), dp(42))
        searchParams.setMargins(0, 0, dp(8), 0)
        searchButton.layoutParams = searchParams
        head.addView(searchButton)
        head.addView(headButton("…") { showMenu() })
        column.addView(head)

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

        // Floating takeover bar: hidden until the page is touched.
        bar = LinearLayout(this)
        bar.visibility = View.GONE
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
                BrowserEngine.setUserControl(true, this@BrowserActivity)
                if (::shield.isInitialized) shield.visibility = View.GONE
                handler.removeCallbacks(ticker)
                handler.post(ticker)
                showBar()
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
        val page = BrowserEngine.attachTo(holder, this)
        page.setOnTouchListener { _, event ->
            if (event.actionMasked == MotionEvent.ACTION_DOWN ||
                event.actionMasked == MotionEvent.ACTION_MOVE
            ) showBar()
            false
        }
        // Touch shield (2.7.19): before 接管 the page is watch-only.
        // Taps/swipes used to fall straight through to the WebView,
        // so the user could click and type without ever taking
        // control — fighting the agent and skipping the takeover
        // notification entirely. The shield eats page touches (and
        // reveals the takeover bar) until control is taken; then it
        // lifts and the page is fully interactive.
        shield = View(this).apply {
            setBackgroundColor(Color.TRANSPARENT)
            isClickable = true
            visibility =
                if (BrowserEngine.userControl) View.GONE else View.VISIBLE
            setOnTouchListener { _, event ->
                if (event.actionMasked == MotionEvent.ACTION_DOWN ||
                    event.actionMasked == MotionEvent.ACTION_MOVE
                ) showBar()
                true
            }
        }
        holder.addView(
            shield,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            ),
        )
        showPushMessage(intent)
        if (BrowserEngine.currentUrl.isEmpty()) {
            expandSearch()
        } else {
            address.setText(BrowserEngine.currentUrl)
        }
    }

    private fun showMenu() {
        // Menu styled to match the dark status head (the stock
        // AlertDialog list clashed with it), anchored top-right
        // under the … button.
        val density = resources.displayMetrics.density
        fun dp(v: Int) = (v * density).toInt()
        val dialog = Dialog(this)
        val panel = LinearLayout(this)
        panel.orientation = LinearLayout.VERTICAL
        panel.background = GradientDrawable().apply {
            cornerRadius = dp(18).toFloat()
            setColor(Color.rgb(44, 42, 56))
        }
        panel.setPadding(dp(6), dp(6), dp(6), dp(6))
        fun item(label: String, action: () -> Unit) {
            panel.addView(TextView(this).apply {
                text = label
                textSize = 16f
                setTextColor(Color.WHITE)
                setPadding(dp(16), dp(13), dp(28), dp(13))
                background = GradientDrawable().apply {
                    cornerRadius = dp(12).toFloat()
                    setColor(Color.TRANSPARENT)
                }
                setOnClickListener {
                    dialog.dismiss()
                    action()
                }
            })
        }
        fun divider() {
            val line = View(this)
            line.setBackgroundColor(Color.rgb(66, 63, 82))
            val params = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(1),
            )
            params.setMargins(dp(14), dp(4), dp(14), dp(4))
            panel.addView(line, params)
        }
        item("输入网址") { expandSearch() }
        item("刷新") { BrowserEngine.reload() }
        item("后退") { if (!BrowserEngine.goBack()) finish() }
        item("前进") { BrowserEngine.goForward() }
        divider()
        item("使用外部浏览器") {
            if (!BrowserEngine.externalCurrent(this)) {
                Toast.makeText(
                    this, "没有可用的外部浏览器", Toast.LENGTH_SHORT,
                ).show()
            }
        }
        dialog.setContentView(panel)
        dialog.window?.apply {
            setBackgroundDrawableResource(android.R.color.transparent)
            setGravity(Gravity.TOP or Gravity.END)
            attributes = attributes.apply {
                x = dp(10)
                y = dp(64)
            }
        }
        dialog.show()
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

    private fun expandSearch() {
        if (searchExpanded) return
        searchExpanded = true
        address.setText(BrowserEngine.currentUrl)
        titles.visibility = View.GONE
        addressBox.visibility = View.VISIBLE
        addressBox.alpha = 0f
        addressBox.scaleX = 0.25f
        addressBox.post {
            addressBox.pivotX = addressBox.width.toFloat()
            addressBox.animate().alpha(1f).scaleX(1f).setDuration(200).start()
        }
        searchButton.background = GradientDrawable().apply {
            shape = GradientDrawable.OVAL
            setColor(purpleButtonColor)
        }
        address.requestFocus()
        val imm = getSystemService(INPUT_METHOD_SERVICE) as? InputMethodManager
        imm?.showSoftInput(address, InputMethodManager.SHOW_IMPLICIT)
    }

    private fun collapseSearch() {
        if (!searchExpanded) return
        searchExpanded = false
        editing = false
        address.clearFocus()
        val imm = getSystemService(INPUT_METHOD_SERVICE) as? InputMethodManager
        imm?.hideSoftInputFromWindow(address.windowToken, 0)
        addressBox.animate().alpha(0f).scaleX(0.25f).setDuration(160)
            .withEndAction {
                addressBox.visibility = View.GONE
                titles.visibility = View.VISIBLE
            }
            .start()
        searchButton.background = GradientDrawable().apply {
            shape = GradientDrawable.OVAL
            setColor(Color.rgb(52, 50, 66))
        }
    }

    private fun go() {
        val raw = address.text.toString()
        if (raw.isBlank()) return
        if (!BrowserEngine.navigate(this, raw)) {
            Toast.makeText(
                this, "只打开公开 http/https 网页", Toast.LENGTH_SHORT,
            ).show()
            return
        }
        collapseSearch()
    }

    override fun onResume() {
        super.onResume()
        TaskNotification.activityResumed()
        handler.post(ticker)
    }

    override fun onPause() {
        handler.removeCallbacks(ticker)
        handler.removeCallbacks(hideBar)
        TaskNotification.activityPaused()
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
        if (searchExpanded) {
            collapseSearch()
            return
        }
        if (!BrowserEngine.goBack()) finish()
    }
}

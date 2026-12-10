package com.maigent.host

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import java.util.concurrent.Executors

/**
 * Full-screen WebView shell: the web UI is the UI. Native chrome is only
 * the not-connected page, styled like the web app (same palette, radius,
 * type) so it does not feel like a different product.
 */
class MainActivity : Activity() {
    private lateinit var webView: WebView
    private lateinit var statusPage: LinearLayout
    private lateinit var statusText: TextView
    private lateinit var urlInput: EditText
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private val io = Executors.newSingleThreadExecutor()
    @Volatile private var pageLoaded = false

    private val dark: Boolean
        get() = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
            Configuration.UI_MODE_NIGHT_YES
    private val bg get() = if (dark) Color.parseColor("#19191f") else Color.parseColor("#f8f9fc")
    private val surface get() = if (dark) Color.parseColor("#202127") else Color.WHITE
    private val textColor get() = if (dark) Color.parseColor("#e9e7ef") else Color.parseColor("#2d2c36")
    private val secondary get() = if (dark) Color.parseColor("#aaa7b8") else Color.parseColor("#737380")
    private val purple get() = if (dark) Color.parseColor("#a18ae8") else Color.parseColor("#7b67cf")

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor = bg
        window.navigationBarColor = bg

        val root = FrameLayout(this)
        root.setBackgroundColor(bg)

        webView = WebView(this)
        webView.setBackgroundColor(bg)
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = true
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            userAgentString = "$userAgentString M-Aigent-Host/0.2.3.0"
        }
        webView.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView?, url: String?) {
                pageLoaded = true
                statusPage.visibility = View.GONE
                webView.visibility = View.VISIBLE
            }

            override fun onReceivedError(
                view: WebView?, request: WebResourceRequest?, error: WebResourceError?,
            ) {
                if (request?.isForMainFrame == true) showStatus("服务未连接。确认 M-Aigent 服务已在本机运行，再点重试。")
            }
        }
        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                view: WebView?, callback: ValueCallback<Array<Uri>>?,
                params: FileChooserParams?,
            ): Boolean {
                fileCallback?.onReceiveValue(null)
                fileCallback = callback
                val intent = params?.createIntent() ?: Intent(Intent.ACTION_GET_CONTENT)
                    .setType("*/*").addCategory(Intent.CATEGORY_OPENABLE)
                return try {
                    @Suppress("DEPRECATION")
                    startActivityForResult(intent, 42)
                    true
                } catch (_: Exception) {
                    fileCallback = null
                    false
                }
            }
        }
        root.addView(webView, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))

        statusPage = buildStatusPage()
        root.addView(statusPage, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        setContentView(root)

        startHostService()
        connect()
    }

    private fun buildStatusPage(): LinearLayout {
        val density = resources.displayMetrics.density
        fun dp(v: Int) = (v * density).toInt()
        val page = LinearLayout(this)
        page.orientation = LinearLayout.VERTICAL
        page.gravity = Gravity.CENTER
        page.setBackgroundColor(bg)
        page.setPadding(dp(24), dp(24), dp(24), dp(24))

        val card = LinearLayout(this)
        card.orientation = LinearLayout.VERTICAL
        val cardBg = android.graphics.drawable.GradientDrawable()
        cardBg.cornerRadius = dp(16).toFloat()
        cardBg.setColor(surface)
        card.background = cardBg
        card.setPadding(dp(24), dp(24), dp(24), dp(24))
        card.elevation = dp(2).toFloat()

        val title = TextView(this)
        title.text = "M·Aigent"
        title.textSize = 22f
        title.setTextColor(textColor)
        title.typeface = android.graphics.Typeface.DEFAULT_BOLD
        card.addView(title)

        statusText = TextView(this)
        statusText.text = "正在连接本机服务…"
        statusText.textSize = 14f
        statusText.setTextColor(secondary)
        val statusParams = LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        statusParams.topMargin = dp(8)
        card.addView(statusText, statusParams)

        urlInput = EditText(this)
        urlInput.setText(Prefs.serviceUrl(this))
        urlInput.hint = "http://127.0.0.1:4173"
        urlInput.textSize = 14f
        urlInput.setTextColor(textColor)
        urlInput.setHintTextColor(secondary)
        val inputBg = android.graphics.drawable.GradientDrawable()
        inputBg.cornerRadius = dp(12).toFloat()
        inputBg.setColor(if (dark) Color.parseColor("#282830") else Color.parseColor("#f5f5f9"))
        urlInput.background = inputBg
        urlInput.setPadding(dp(14), dp(12), dp(14), dp(12))
        val inputParams = LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        inputParams.topMargin = dp(16)
        card.addView(urlInput, inputParams)

        val retry = Button(this)
        retry.text = "重试连接"
        retry.textSize = 15f
        retry.setTextColor(Color.WHITE)
        retry.isAllCaps = false
        val btnBg = android.graphics.drawable.GradientDrawable()
        btnBg.cornerRadius = dp(12).toFloat()
        btnBg.setColor(purple)
        retry.background = btnBg
        val btnParams = LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, dp(48))
        btnParams.topMargin = dp(12)
        retry.setOnClickListener {
            Prefs.setServiceUrl(this, urlInput.text.toString())
            connect()
        }
        card.addView(retry, btnParams)

        page.addView(card, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        return page
    }

    private fun showStatus(message: String) {
        runOnUiThread {
            pageLoaded = false
            statusText.text = message
            statusPage.visibility = View.VISIBLE
            webView.visibility = View.INVISIBLE
        }
    }

    private fun connect() {
        val url = Prefs.serviceUrl(this)
        showStatus("正在连接本机服务…")
        io.execute {
            val healthy = ServiceProbe.isHealthy(url)
            runOnUiThread {
                if (healthy) {
                    webView.loadUrl(url)
                } else {
                    showStatus("服务未运行（$url）。请先在运行环境里拉起 M-Aigent 服务，桥通道已在后台守护，服务起来后点重试。")
                }
            }
        }
    }

    private fun startHostService() {
        val intent = Intent(this, HostService::class.java)
        if (Build.VERSION.SDK_INT >= 26) startForegroundService(intent) else startService(intent)
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) !=
            android.content.pm.PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), 7)
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == 42) {
            val uris = if (resultCode == RESULT_OK && data != null) {
                val clip = data.clipData
                if (clip != null) Array(clip.itemCount) { clip.getItemAt(it).uri }
                else data.data?.let { arrayOf(it) }
            } else null
            fileCallback?.onReceiveValue(uris)
            fileCallback = null
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        // Web history first: preview layers push history state, so back
        // closes the preview instead of leaving the app.
        if (pageLoaded && webView.canGoBack()) webView.goBack()
        else super.onBackPressed()
    }

    override fun onDestroy() {
        webView.destroy()
        io.shutdownNow()
        super.onDestroy()
    }
}

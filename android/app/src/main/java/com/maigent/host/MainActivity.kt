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
import android.widget.ProgressBar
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
    private lateinit var componentText: TextView
    private lateinit var downloadButton: Button
    private lateinit var progressBar: ProgressBar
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
            userAgentString = "$userAgentString M-Aigent-Host/0.2.4.1"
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
                if (request?.isForMainFrame == true) connect()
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

        componentText = TextView(this)
        componentText.textSize = 13f
        componentText.setTextColor(secondary)
        val compParams = LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        compParams.topMargin = dp(16)
        card.addView(componentText, compParams)

        progressBar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal)
        progressBar.max = 100
        progressBar.visibility = View.GONE
        val progParams = LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        progParams.topMargin = dp(8)
        card.addView(progressBar, progParams)

        downloadButton = Button(this)
        downloadButton.text = "下载运行组件"
        downloadButton.textSize = 15f
        downloadButton.setTextColor(Color.WHITE)
        downloadButton.isAllCaps = false
        val dlBg = android.graphics.drawable.GradientDrawable()
        dlBg.cornerRadius = dp(12).toFloat()
        dlBg.setColor(purple)
        downloadButton.background = dlBg
        val dlParams = LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, dp(48))
        dlParams.topMargin = dp(12)
        downloadButton.setOnClickListener { downloadComponents() }
        card.addView(downloadButton, dlParams)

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

    @Volatile private var connecting = false

    private fun refreshComponentText() {
        val lines = Components.specs.map { spec ->
            val state = if (spec.check(this)) "已下载" else "未下载"
            "· ${spec.title}（${spec.approxSize}${if (spec.required) "" else "，可选"}）$state"
        }
        componentText.text = "首次使用需下载运行组件到 App 私有目录：\n" +
            lines.joinToString("\n") +
            "\n下载源：${Components.baseUrl(this)}"
        downloadButton.visibility =
            if (Components.specs.all { it.check(this) }) View.GONE else View.VISIBLE
    }

    @Volatile private var downloading = false

    private fun downloadComponents() {
        if (downloading) return
        downloading = true
        downloadButton.isEnabled = false
        progressBar.visibility = View.VISIBLE
        progressBar.progress = 0
        io.execute {
            try {
                val base = Components.baseUrl(this)
                val manifest = Components.fetchManifest(base)
                for (spec in Components.specs) {
                    if (spec.check(this)) continue
                    try {
                        Components.download(this, spec, base, manifest) { done, total ->
                            runOnUiThread {
                                statusText.text = "正在下载 ${spec.title}：" +
                                    "${done / 1048576} MB" +
                                    if (total > 0) " / ${total / 1048576} MB" else ""
                                if (total > 0) {
                                    progressBar.progress = (done * 100 / total).toInt()
                                }
                            }
                        }
                    } catch (error: Exception) {
                        if (spec.required) throw error
                        runOnUiThread {
                            statusText.text = "${spec.title} 下载失败（可选，已跳过）：${error.message}"
                        }
                    }
                }
                runOnUiThread {
                    downloading = false
                    downloadButton.isEnabled = true
                    progressBar.visibility = View.GONE
                    refreshComponentText()
                    statusText.text = "组件下载完成，正在拉起服务…"
                    connect()
                }
            } catch (error: Exception) {
                runOnUiThread {
                    downloading = false
                    downloadButton.isEnabled = true
                    downloadButton.text = "重试下载"
                    progressBar.visibility = View.GONE
                    refreshComponentText()
                    statusText.text = "下载失败：${error.message}。检查网络后点重试下载。"
                }
            }
        }
    }

    private fun connect() {
        if (connecting) return
        if (!Components.requiredReady(this)) {
            showStatus("先下载运行组件，下载完自动拉起服务。")
            refreshComponentText()
            return
        }
        connecting = true
        val url = Prefs.serviceUrl(this)
        showStatus("正在拉起 Node 服务…")
        startNodeService()
        io.execute {
            // Poll until the embedded server answers; watchdog keeps
            // restarting it meanwhile. First unpack can take a while.
            var healthy = false
            for (attempt in 0 until 120) {
                if (ServiceProbe.isHealthy(url)) { healthy = true; break }
                Thread.sleep(1000)
            }
            connecting = false
            runOnUiThread {
                if (healthy) {
                    webView.loadUrl(url)
                } else {
                    showStatus("服务还没起来（$url）。看 files/logs/node-server.log 排查，或点重试连接。")
                }
            }
        }
    }

    private fun startNodeService() {
        val intent = Intent(this, NodeService::class.java)
        try {
            if (Build.VERSION.SDK_INT >= 26) startForegroundService(intent) else startService(intent)
        } catch (_: Exception) {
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

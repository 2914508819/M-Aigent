package com.maigent.host

import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.content.ClipData
import android.content.ContentValues
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Environment
import android.os.PowerManager
import android.os.SystemClock
import android.provider.MediaStore
import android.provider.Settings
import android.view.Gravity
import android.view.View
import android.view.WindowInsets
import android.view.WindowInsetsController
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
import android.widget.ScrollView
import android.widget.SeekBar
import android.widget.Switch
import android.widget.TextView
import android.widget.Toast
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.URL
import java.net.URLDecoder
import java.net.NetworkInterface
import java.util.Locale
import java.util.concurrent.Executors

/**
 * Four-page host shell （首页 / 能力 / 设置 / 终端；能力页顶栏 tab 分
 * 设备 / 工具）. 首页 layout — top title bar, run card
 * （启动/重启/停止）, port + environment cards, shortcuts, access
 * address card, black live boot-log card — in M-Aigent purple.
 * The Node service is manual-start from 首页； opening the
 * app never auto-starts it. Once healthy the main button becomes 进入工作台 and opens the
 * full-screen WebView (the web UI).
 */
class MainActivity : Activity() {
    private lateinit var shell: LinearLayout
    private lateinit var webContainer: LinearLayout
    private lateinit var webView: WebView
    private val pages = mutableListOf<View>()
    private val navItems = mutableListOf<TextView>()
    private var currentPage = 0
    // Set by openWeb(): each entry into the workbench loads the root
    // page afresh, which would stack another history entry under the
    // current one; clear the back stack once that load finishes so
    // back at a root page returns to the host shell in one press.
    // Overlay layers push their own entries after load and are
    // unaffected.
    private var clearWebHistoryOnLoad = false
    // Workbench page state: once loaded, back -> host shell -> 进入工作台
    // must restore the same page (scroll, conversation, live stream),
    // not reload the root. Reloading also severed the SSE stream,
    // which used to cancel generation server-side. Only a failed
    // main-frame load (or a service restart changing the URL) reloads.
    private var webLoadedUrl: String? = null
    private var webLoadFailed = false
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private var captureUri: Uri? = null
    private val io = Executors.newCachedThreadPool()
    private val handler = Handler(Looper.getMainLooper())
    @Volatile private var healthy = false
    @Volatile private var downloading = false
    @Volatile private var pulling = false
    @Volatile private var busy = false

    // 首页 widgets
    private lateinit var statusDot: TextView
    private lateinit var statusText: TextView
    private lateinit var statusSubText: TextView
    private lateinit var logScroll: ScrollView
    private lateinit var logFollowText: TextView
    private var logFollow = true
    private var logProgrammaticScroll = false
    private var lastLogText = ""
    private var cachedLanAddress: String? = null
    private lateinit var compCard: LinearLayout
    private lateinit var componentText: TextView
    private lateinit var settingsComponentText: TextView
    private lateinit var settingsDownloadButton: Button
    // Loading phase shown on the run card subtitle with a live timer;
    // null when idle. Title stays M-Aigent 未运行/运行中 only.
    @Volatile private var loadingPhase: String? = null
    @Volatile private var loadingStartedAt = 0L
    @Volatile private var lastStartSeconds: Double? = null
    @Volatile private var statusNote: String? = null
    @Volatile private var cloudVersion: String? = null
    @Volatile private var cloudCheckedAt = 0L
    @Volatile private var cloudFetching = false
    @Volatile private var cloudFetchFailed = false
    private lateinit var logText: TextView
    private lateinit var startButton: Button
    private lateinit var stopButton: Button
    private lateinit var restartButton: Button
    private lateinit var downloadButton: Button
    private lateinit var sourceText: TextView
    private lateinit var rescueText: TextView
    private lateinit var pullButton: Button
    private lateinit var progressBar: ProgressBar

    // 设置 widgets refreshed on resume
    private val permissionStates = mutableListOf<Pair<TextView, () -> Boolean>>()
    // 能力页权限阶梯 refreshed alongside permission states
    private val privilegeRefreshers = mutableListOf<() -> Unit>()
    private lateinit var serviceUrlInput: EditText
    private lateinit var downloadUrlInput: EditText
    private lateinit var pullTypeGit: Button
    private lateinit var pullTypeServer: Button
    private lateinit var pullGitUrlInput: EditText
    private lateinit var pullGitRefInput: EditText
    private lateinit var pullServerUrlInput: EditText
    private var pullTypeSelection = "git"
    private lateinit var bridgeTokenInput: EditText
    // 后台任务悬浮条 switch (3.1.4): refreshed with permission states
    // on resume; pending = user flipped it on and is in the system
    // overlay-grant page right now.
    private lateinit var floatingBarSwitch: Switch
    private var floatingBarPendingEnable = false
    private var floatingBarSwitchSyncing = false

    private val dark: Boolean
        get() = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
            Configuration.UI_MODE_NIGHT_YES
    private val bg get() = if (dark) Color.parseColor("#19191f") else Color.parseColor("#f8f9fc")
    private val surface get() = if (dark) Color.parseColor("#202127") else Color.WHITE
    private val inset get() = if (dark) Color.parseColor("#282830") else Color.parseColor("#f5f5f9")
    private val textColor get() = if (dark) Color.parseColor("#e9e7ef") else Color.parseColor("#2d2c36")
    private val secondary get() = if (dark) Color.parseColor("#aaa7b8") else Color.parseColor("#737380")
    private val purple get() = if (dark) Color.parseColor("#a18ae8") else Color.parseColor("#7b67cf")
    private val green get() = Color.parseColor("#3d9970")
    private val red get() = Color.parseColor("#d9534f")
    private val amber get() = Color.parseColor("#e0a800")

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    private fun rounded(color: Int, radiusDp: Int = 16): GradientDrawable =
        GradientDrawable().apply {
            cornerRadius = dp(radiusDp).toFloat()
            setColor(color)
        }

    private fun label(text: String, size: Float = 14f, color: Int = textColor,
                      bold: Boolean = false): TextView = TextView(this).apply {
        this.text = text
        textSize = size
        setTextColor(color)
        if (bold) typeface = Typeface.DEFAULT_BOLD
    }

    private fun card(): LinearLayout = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        background = rounded(surface)
        setPadding(dp(20), dp(18), dp(20), dp(18))
        elevation = dp(2).toFloat()
    }

    private fun cardParams(top: Int = 14) = LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
    ).apply { topMargin = dp(top) }

    private fun primaryButton(text: String, onClick: () -> Unit): Button =
        Button(this).apply {
            this.text = text
            textSize = 15f
            setTextColor(Color.WHITE)
            isAllCaps = false
            background = rounded(purple, 12)
            setOnClickListener { onClick() }
        }

    private fun ghostButton(text: String, onClick: () -> Unit): Button =
        Button(this).apply {
            this.text = text
            textSize = 15f
            setTextColor(purple)
            isAllCaps = false
            background = rounded(inset, 12)
            setOnClickListener { onClick() }
        }

    private fun buttonParams(top: Int = 12, weight: Float = 0f) =
        LinearLayout.LayoutParams(
            if (weight > 0) 0 else ViewGroup.LayoutParams.MATCH_PARENT, dp(48), weight,
        ).apply { topMargin = dp(top) }

    private fun input(hint: String, value: String, password: Boolean = false): EditText =
        EditText(this).apply {
            this.hint = hint
            setText(value)
            textSize = 14f
            setTextColor(textColor)
            setHintTextColor(secondary)
            background = rounded(inset, 12)
            setPadding(dp(14), dp(12), dp(14), dp(12))
            isSingleLine = true
            if (password) {
                inputType = android.text.InputType.TYPE_CLASS_TEXT or
                    android.text.InputType.TYPE_TEXT_VARIATION_PASSWORD
            }
        }

    private fun pageScroll(content: LinearLayout): ScrollView = ScrollView(this).apply {
        setBackgroundColor(bg)
        isFillViewport = true
        addView(content, ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
    }

    private fun pageContent(title: String): LinearLayout = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(dp(20), dp(20), dp(20), dp(24))
        addView(label(title, 24f, textColor, bold = true))
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        try {
            window.statusBarColor = bg
            window.navigationBarColor = bg

            val root = FrameLayout(this)
            root.setBackgroundColor(bg)

            shell = buildShell()
            root.addView(shell, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))

            webContainer = buildWebContainer()
            webContainer.visibility = View.GONE
            root.addView(webContainer, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))

            setContentView(root)
            // Immersive only after content is attached; calling
            // insetsController before setContentView can crash on
            // some OEM builds (0.2.4.6 打开闪退).
            applyImmersive()
            // Manual start only: opening the app just shows status
            // (health/log polling below is read-only). HostService +
            // NodeService are started from the 首页 start button —
            // previously startHostService() here revived the whole
            // stack on open whenever service_desired was still set,
            // so the log rolled before the user tapped 启动.
            showPage(0)
            refreshHome()
            handleTaskIntent(intent)
            handler.post(pollRunnable)
            handler.post(logPollRunnable)
            handler.post(loadingTimerRunnable)
        } catch (t: Throwable) {
            // Never flash-crash on open: log the stack and show it.
            try {
                BootLog.append(this, "启动失败：${t.javaClass.name}: ${t.message}")
                BootLog.append(this, t.stackTraceToString().take(4000))
            } catch (_: Throwable) {
            }
            val fallback = label(
                "M-Aigent 启动失败，已记录日志。\n\n${t.javaClass.simpleName}: ${t.message}",
                15f, textColor,
            )
            fallback.setPadding(dp(24), dp(48), dp(24), dp(24))
            try {
                setContentView(fallback)
            } catch (_: Throwable) {
            }
        }
    }

    private fun buildShell(): LinearLayout {
        val shell = LinearLayout(this)
        shell.orientation = LinearLayout.VERTICAL
        shell.setBackgroundColor(bg)

        // Top title bar: icon tile + name + info.
        val titleBar = LinearLayout(this)
        titleBar.orientation = LinearLayout.HORIZONTAL
        titleBar.gravity = Gravity.CENTER_VERTICAL
        titleBar.setBackgroundColor(surface)
        titleBar.elevation = dp(2).toFloat()
        titleBar.setPadding(dp(16), dp(10), dp(12), dp(10))
        val tile = label("M", 17f, purple, bold = true)
        tile.gravity = Gravity.CENTER
        tile.background = rounded(inset, 12)
        titleBar.addView(tile, LinearLayout.LayoutParams(dp(42), dp(42)))
        val title = label("M·Aigent", 19f, textColor, bold = true)
        title.setPadding(dp(12), 0, 0, 0)
        titleBar.addView(title, LinearLayout.LayoutParams(
            0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        val info = label("ⓘ", 20f, secondary)
        info.setPadding(dp(12), dp(6), dp(8), dp(6))
        info.setOnClickListener {
            toast("宿主 ${Components.APP_VERSION} · 组件 ${Components.VERSION}")
        }
        titleBar.addView(info)
        shell.addView(titleBar, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))

        val content = FrameLayout(this)
        pages.clear()
        pages += pageScroll(buildHomePage())
        pages += pageScroll(buildCapabilityPage())
        pages += pageScroll(buildSettingsPage())
        pages += pageScroll(buildTerminalPage())
        for (page in pages) {
            page.visibility = View.GONE
            content.addView(page, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        }
        shell.addView(content, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))

        val nav = LinearLayout(this)
        nav.orientation = LinearLayout.HORIZONTAL
        nav.setBackgroundColor(surface)
        nav.elevation = dp(8).toFloat()
        nav.setPadding(dp(8), dp(6), dp(8), dp(10))
        navItems.clear()
        val navLabels = listOf("▶\n首页", "✥\n能力", "⚙\n设置", ">_\n终端")
        for ((index, title) in navLabels.withIndex()) {
            val item = TextView(this)
            item.text = title
            item.textSize = 13f
            item.setLineSpacing(0f, 1.15f)
            item.gravity = Gravity.CENTER
            item.setPadding(0, dp(10), 0, dp(10))
            item.setOnClickListener { showPage(index) }
            navItems += item
            nav.addView(item, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        }
        shell.addView(nav, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        return shell
    }

    private fun showPage(index: Int) {
        currentPage = index
        pages.forEachIndexed { i, page ->
            page.visibility = if (i == index) View.VISIBLE else View.GONE
        }
        navItems.forEachIndexed { i, item ->
            item.setTextColor(if (i == index) purple else secondary)
            item.typeface = if (i == index) Typeface.DEFAULT_BOLD else Typeface.DEFAULT
            item.background = if (i == index) rounded(inset, 12) else null
        }
        if (index == 0) refreshHome()
        if (index == 2) { refreshPermissionStates(); refreshHome() }
    }

    // ---------- 首页：运行页 ----------
    private fun buildHomePage(): LinearLayout {
        val page = LinearLayout(this)
        page.orientation = LinearLayout.VERTICAL
        page.setPadding(dp(16), dp(16), dp(16), dp(24))

        // 运行卡片：状态点 + 大启动按钮 + 重启/停止并排
        val statusCard = card()
        val statusRow = LinearLayout(this)
        statusRow.orientation = LinearLayout.HORIZONTAL
        statusRow.gravity = Gravity.CENTER_VERTICAL
        statusDot = label("●", 15f, secondary)
        statusDot.gravity = Gravity.CENTER
        statusDot.background = GradientDrawable().apply {
            shape = GradientDrawable.OVAL
            setColor(inset)
        }
        statusRow.addView(statusDot, LinearLayout.LayoutParams(dp(52), dp(52)))
        val statusTexts = LinearLayout(this)
        statusTexts.orientation = LinearLayout.VERTICAL
        statusTexts.setPadding(dp(14), 0, 0, 0)
        statusText = label("M-Aigent 未运行", 19f, textColor, bold = true)
        statusTexts.addView(statusText)
        statusSubText = label("随时开始你的下一项任务。", 13f, secondary)
        statusSubText.setPadding(0, dp(3), 0, 0)
        statusTexts.addView(statusSubText)
        statusRow.addView(statusTexts, LinearLayout.LayoutParams(
            0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        statusCard.addView(statusRow)

        startButton = primaryButton("▶  启动 M-Aigent") {
            // Desired-but-cache-stale must not re-run start (which
            // looked like 进入工作台 doing nothing): openWeb re-probes.
            if (healthy || Prefs.serviceDesired(this)) openWeb()
            else startServiceManually()
        }
        startButton.textSize = 16f
        statusCard.addView(startButton, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, dp(56),
        ).apply { topMargin = dp(18) })
        val row = LinearLayout(this)
        row.orientation = LinearLayout.HORIZONTAL
        restartButton = ghostButton("↻  重启") { restartServiceManually() }
        stopButton = ghostButton("■  停止") { stopServiceManually() }
        row.addView(restartButton, buttonParams(12, 1f).apply { rightMargin = dp(6) })
        row.addView(stopButton, buttonParams(12, 1f))
        statusCard.addView(row)
        page.addView(statusCard, cardParams(0))

        // 访问地址：单独一个按钮，夹在运行卡与版本卡之间
        val addressButton = ghostButton("访问地址") { showAddressDialog() }
        page.addView(addressButton, buttonParams(14))

        // 运行组件（下载）：全部下载后首页隐藏，设置页可拉取更新
        compCard = card()
        compCard.addView(label("运行组件", 16f, textColor, bold = true))
        componentText = label("", 13f, secondary)
        componentText.setPadding(0, dp(8), 0, 0)
        compCard.addView(componentText)
        progressBar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal)
        progressBar.max = 100
        progressBar.visibility = View.GONE
        compCard.addView(progressBar, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply { topMargin = dp(8) })
        downloadButton = ghostButton("下载运行组件") { downloadComponents(force = false) }
        compCard.addView(downloadButton, buttonParams(12))
        page.addView(compCard, cardParams())

        // M-Aigent版本：当前版本 vs Git云版本，持平按钮变刷新
        val sourceCard = card()
        sourceCard.addView(label("M-Aigent版本", 16f, textColor, bold = true))
        sourceText = label("", 13f, secondary)
        sourceText.setPadding(0, dp(8), 0, 0)
        sourceCard.addView(sourceText)
        pullButton = ghostButton("拉取构建") { onPullButton() }
        sourceCard.addView(pullButton, buttonParams(12))
        page.addView(sourceCard, cardParams())

        // 版本救援 (3.4.0): native snapshot/rollback, works even
        // when Node will not start. Update auto-snapshots first.
        val rescueCard = card()
        rescueCard.addView(label("版本救援", 16f, textColor, bold = true))
        // 3.4.1: keep a handle and refresh in refreshHome — the
        // summary was baked at page build, so after a pull flipped
        // slots the card still showed the pre-pull slot/version
        // while the log already booted the new slot.
        rescueText = label("", 13f, secondary)
        rescueText.setPadding(0, dp(8), 0, 0)
        rescueCard.addView(rescueText)
        val rescueRow = LinearLayout(this)
        rescueRow.orientation = LinearLayout.HORIZONTAL
        rescueRow.addView(
            ghostButton("创建快照") { createSnapshotManual() },
            buttonParams(12, 1f).apply { rightMargin = dp(6) },
        )
        rescueRow.addView(
            ghostButton("快照回滚") { showSnapshotDialog() },
            buttonParams(12, 1f),
        )
        rescueCard.addView(rescueRow)
        val rescueRow2 = LinearLayout(this)
        rescueRow2.orientation = LinearLayout.HORIZONTAL
        rescueRow2.addView(
            ghostButton("对比上一版") { showDiffDialog() },
            buttonParams(12, 1f).apply { rightMargin = dp(6) },
        )
        rescueRow2.addView(
            ghostButton("切换槽位") { showSlotDialog() },
            buttonParams(12, 1f),
        )
        rescueCard.addView(rescueRow2)
        rescueCard.addView(
            ghostButton("开发分支") { showBranchDialog() },
            buttonParams(12),
        )
        // Local update package (3.4.5): pick .tar.gz/.tgz/.zip,
        // inspect dialog (version/diff/sha256), confirm to install
        // into the inactive slot; manual start afterwards.
        rescueCard.addView(
            ghostButton("本地更新包") { pickLocalUpdate() },
            buttonParams(12),
        )
        page.addView(rescueCard, cardParams())

        // 启动日志卡片：黑底等宽、实时滚动、时间戳行
        val logHead = LinearLayout(this)
        logHead.orientation = LinearLayout.HORIZONTAL
        logHead.gravity = Gravity.CENTER_VERTICAL
        logHead.setPadding(dp(4), dp(18), dp(4), 0)
        logHead.addView(label("启动日志", 13f, secondary),
            LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        logFollowText = label("", 13f, purple, bold = true)
        logFollowText.setPadding(dp(8), dp(4), dp(8), dp(4))
        logFollowText.setOnClickListener {
            logFollow = true
            scrollLogToBottom()
            updateLogFollowLabel()
        }
        logHead.addView(logFollowText)
        val downloadLog = label("下载日志", 13f, purple, bold = true)
        downloadLog.setPadding(dp(8), dp(4), dp(4), dp(4))
        downloadLog.setOnClickListener { exportLog() }
        logHead.addView(downloadLog)
        page.addView(logHead)

        val logCard = LinearLayout(this)
        logCard.orientation = LinearLayout.VERTICAL
        logCard.background = rounded(Color.parseColor("#0d0d12"), 16)
        logCard.setPadding(dp(14), dp(12), dp(14), dp(12))
        logScroll = ScrollView(this)
        logScroll.isFillViewport = true
        logScroll.isNestedScrollingEnabled = true
        // Nested inside the page scroller: claim the gesture for the
        // log on touch-down so dragging on the log scrolls the log,
        // not the whole page; release on up/cancel.
        logScroll.setOnTouchListener { view, event ->
            when (event.actionMasked) {
                android.view.MotionEvent.ACTION_DOWN,
                android.view.MotionEvent.ACTION_MOVE ->
                    view.parent?.requestDisallowInterceptTouchEvent(true)
                android.view.MotionEvent.ACTION_UP,
                android.view.MotionEvent.ACTION_CANCEL ->
                    view.parent?.requestDisallowInterceptTouchEvent(false)
            }
            false
        }
        // User scrolling up pauses auto-follow; back at the bottom resumes.
        logScroll.setOnScrollChangeListener { _, _, scrollY, _, _ ->
            if (!logProgrammaticScroll) {
                val child = logScroll.getChildAt(0)
                val maxScroll = (child?.height ?: 0) - logScroll.height
                logFollow = maxScroll <= 0 || scrollY >= maxScroll - dp(24)
                updateLogFollowLabel()
            }
        }
        logText = label("", 11f, Color.parseColor("#d8d5e8"))
        logText.typeface = Typeface.MONOSPACE
        // NOT selectable: a selectable TextView consumes drags for
        // text selection, which made the log unscrollable by hand.
        // Copy/export goes through the 下载日志 button instead.
        logText.setTextIsSelectable(false)
        logText.isLongClickable = false
        logText.setLineSpacing(0f, 1.25f)
        logScroll.addView(logText, ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        logCard.addView(logScroll, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, dp(280)))
        page.addView(logCard, cardParams(10))
        return page
    }

    private fun lanAddress(): String? {
        cachedLanAddress?.let { return it }
        val found = try {
            NetworkInterface.getNetworkInterfaces().toList()
                .filter { it.isUp && !it.isLoopback }
                .flatMap { it.inetAddresses.toList() }
                .filterIsInstance<Inet4Address>()
                .firstOrNull { it.isSiteLocalAddress }
                ?.hostAddress
        } catch (_: Exception) {
            null
        }
        cachedLanAddress = found
        return found
    }

    private fun addressLines(): String {
        val local = Prefs.serviceUrl(this)
        val port = local.substringAfterLast(':').substringBefore('/')
        val lan = lanAddress()?.let { "http://$it:$port" } ?: "（未检测到局域网地址）"
        return "本机  $local\n局域网  $lan\n自有桥  http://127.0.0.1:3190"
    }

    private fun showAddressDialog() {
        AlertDialog.Builder(this)
            .setTitle("访问地址")
            .setMessage(
                addressLines() +
                    "\n\n局域网地址需服务监听 0.0.0.0 才可达，默认仅本机。",
            )
            .setPositiveButton("复制本机地址") { _, _ ->
                copyToClipboard("M-Aigent 本机地址", Prefs.serviceUrl(this))
                toast("本机地址已复制")
            }
            .setNegativeButton("关闭", null)
            .show()
    }

    private fun beginLoading(phase: String) {
        loadingStartedAt = SystemClock.elapsedRealtime()
        loadingPhase = phase
        statusNote = null
        runOnUiThread { if (::statusSubText.isInitialized) statusSubText.text = phaseLine() }
    }

    /** Update phase text without resetting the timer. */
    private fun setPhase(phase: String) {
        if (loadingPhase == phase) return
        if (loadingPhase == null) loadingStartedAt = SystemClock.elapsedRealtime()
        loadingPhase = phase
        runOnUiThread { if (::statusSubText.isInitialized) statusSubText.text = phaseLine() }
    }

    private fun endLoading() {
        loadingPhase = null
    }

    private fun loadingSeconds(): Double =
        (SystemClock.elapsedRealtime() - loadingStartedAt) / 1000.0

    private fun phaseLine(): String =
        "${loadingPhase ?: ""} · ${String.format(Locale.US, "%.1f", loadingSeconds())}s"

    private val loadingTimerRunnable = object : Runnable {
        override fun run() {
            if (loadingPhase != null && currentPage == 0 &&
                ::webContainer.isInitialized &&
                webContainer.visibility != View.VISIBLE &&
                ::statusSubText.isInitialized
            ) {
                statusSubText.text = phaseLine()
            }
            handler.postDelayed(this, 100)
        }
    }

    private fun copyToClipboard(label: String, text: String) {
        val manager = getSystemService(ClipboardManager::class.java)
        manager.setPrimaryClip(ClipData.newPlainText(label, text))
    }

    private fun exportLog() {
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT)
            .setType("text/plain")
            .addCategory(Intent.CATEGORY_OPENABLE)
            .putExtra(Intent.EXTRA_TITLE, "maigent-boot-log.txt")
        try {
            @Suppress("DEPRECATION")
            startActivityForResult(intent, 44)
        } catch (_: Exception) {
            copyToClipboard("M-Aigent 启动日志", Components.logTail(this, 60000))
            toast("打不开保存页，日志已复制到剪贴板")
        }
    }

    private fun updateLogFollowLabel() {
        if (::logFollowText.isInitialized) {
            logFollowText.text = if (logFollow) "" else "已暂停跟随 · 回到底部"
        }
    }

    private fun scrollLogToBottom() {
        if (!::logScroll.isInitialized) return
        logProgrammaticScroll = true
        logScroll.post {
            // Scroll only the log container itself. fullScroll() also
            // asks ancestors to reveal it, which yanked the whole
            // page down to the log card on start.
            val child = logScroll.getChildAt(0)
            if (child != null) logScroll.scrollTo(0, child.height)
            logProgrammaticScroll = false
        }
    }

    private val pollRunnable = object : Runnable {
        override fun run() {
            if (currentPage == 0 && ::webContainer.isInitialized && webContainer.visibility != View.VISIBLE) {
                io.execute {
                    val now = ServiceProbe.isHealthy(Prefs.serviceUrl(this@MainActivity))
                    if (now != healthy) {
                        healthy = now
                        runOnUiThread { refreshHome() }
                    }
                }
            }
            handler.postDelayed(this, 3000)
        }
    }

    /** Live boot log: refresh the tail every second, auto-follow bottom. */
    private val logPollRunnable = object : Runnable {
        override fun run() {
            if (currentPage == 0 && ::webContainer.isInitialized && webContainer.visibility != View.VISIBLE) {
                refreshLogTail()
            }
            handler.postDelayed(this, 1000)
        }
    }

    private fun compareVersions(a: String, b: String): Int {
        val pa = a.split('.').map { it.toIntOrNull() ?: 0 }
        val pb = b.split('.').map { it.toIntOrNull() ?: 0 }
        for (i in 0 until maxOf(pa.size, pb.size)) {
            val diff = (pa.getOrElse(i) { 0 }) - (pb.getOrElse(i) { 0 })
            if (diff != 0) return diff
        }
        return 0
    }

    /** Cloud version at/older than current: button refreshes instead of pulling.
     * But when the APK itself is newer than the pulled source
     * (APK 274, source still 273), always offer 拉取构建 — a stale
     * cloud-version cache must not strand the source behind. */
    private fun cloudUpToDate(): Boolean {
        val cloud = cloudVersion ?: return false
        val current = SourcePull.pulledVersion(this) ?: return false
        if (compareVersions(Components.APP_VERSION, current) > 0) return false
        return compareVersions(cloud, current) <= 0
    }

    private fun onPullButton() {
        if (cloudUpToDate()) fetchCloudVersion(force = true) else pullAndBuild()
    }

    /**
     * Auto-fetch the git cloud version (raw package.json). Mainland
     * git reachability is hit-or-miss: failure just shows 获取失败
     * and the pull button stays available.
     */
    private fun fetchCloudVersion(force: Boolean = false) {
        if (cloudFetching) return
        if (Prefs.pullSourceType(this) == "server") return
        // Cloud older than this APK (3.2.5: APK 3.2.4 vs cloud
        // 3.2.3) is usually raw-CDN lag right after a push —
        // recheck in 15s instead of sitting on the stale value
        // for a minute, and the version card labels it below.
        val cloudStale = cloudVersion != null &&
            compareVersions(cloudVersion!!, Components.APP_VERSION) < 0
        if (!force && cloudCheckedAt > 0 &&
            SystemClock.elapsedRealtime() - cloudCheckedAt <
            (if (cloudFetchFailed || cloudStale) 15_000L else 60_000L)
        ) return
        cloudFetching = true
        if (::sourceText.isInitialized) refreshHome()
        io.execute {
            val version = SourcePull.fetchCloudVersion(this)
            cloudVersion = version
            cloudFetchFailed = version == null
            cloudCheckedAt = SystemClock.elapsedRealtime()
            cloudFetching = false
            runOnUiThread { refreshHome() }
        }
    }

    private fun refreshHome() {
        if (!::statusText.isInitialized) return
        val desired = Prefs.serviceDesired(this)
        val ready = Components.requiredReady(this)
        // Title is only 未运行/运行中; the subtitle carries the
        // loading phase + timer, then 加载成功 + start duration.
        statusText.text = if (healthy) "M-Aigent 运行中" else "M-Aigent 未运行"
        statusDot.setTextColor(
            when {
                healthy -> green
                loadingPhase != null || busy || pulling || downloading -> amber
                else -> secondary
            },
        )
        statusSubText.text = when {
            loadingPhase != null -> phaseLine()
            healthy && lastStartSeconds != null ->
                "加载成功 · 本次启动耗时 " +
                    "${String.format(Locale.US, "%.1f", lastStartSeconds)}s"
            healthy -> "服务已就绪"
            statusNote != null -> statusNote!!
            !Components.runtimeReady(this) -> "先下载运行组件"
            !SourcePull.sourceReady(this) -> "先拉取构建服务代码"
            desired && HostService.watchdogArmed -> "等待服务拉起…"
            else -> "点「启动 M-Aigent」开始"
        }
        // One main button: 启动 before the service is up,
        // 进入工作台 once healthy (no separate 进入对话 button).
        startButton.isEnabled = !busy && !downloading && !pulling
        startButton.text = if (healthy) "▶  进入工作台" else "▶  启动 M-Aigent"
        startButton.alpha = if (startButton.isEnabled) 1f else 0.55f
        stopButton.isEnabled = !busy && (desired || healthy)
        restartButton.isEnabled = !busy && ready && !downloading && !pulling

        val lines = Components.specs.map { spec ->
            val state = if (spec.check(this)) "已下载" else "未下载"
            "· ${spec.title}（${spec.approxSize}${if (spec.required) "" else "，可选"}）$state"
        }
        componentText.text = lines.joinToString("\n")
        // Downloaded: home card hides; 设置页「拉取组件」 updates.
        compCard.visibility =
            if (Components.specs.all { it.check(this) }) View.GONE else View.VISIBLE
        downloadButton.visibility =
            if (Components.specs.all { it.check(this) }) View.GONE else View.VISIBLE
        if (::settingsComponentText.isInitialized) {
            settingsComponentText.text = lines.joinToString("\n") +
                "\n组件版本：${Components.VERSION}" +
                "\n下载源：${Components.baseUrl(this)}"
            settingsDownloadButton.isEnabled = !downloading
            settingsDownloadButton.text = if (downloading) "拉取中…" else "拉取组件"
        }
        val pulled = SourcePull.pulledVersion(this)
        sourceText.text = buildString {
            append(
                "当前版本：" + when {
                    pulled != null -> pulled
                    SourcePull.isLegacyActive(this@MainActivity) -> "旧版服务包"
                    else -> "未拉取"
                },
            )
            append("\nGit云版本：")
            append(
                when {
                    Prefs.pullSourceType(this@MainActivity) == "server" -> "—（自有服务器源）"
                    cloudVersion != null -> cloudVersion!! +
                        if (compareVersions(cloudVersion!!, Components.APP_VERSION) < 0)
                            "（较 APK ${Components.APP_VERSION} 旧，云端缓存延迟，稍后自动刷新；拉取构建可直接点）"
                        else ""
                    cloudFetching -> "获取中…"
                    cloudFetchFailed -> "获取失败"
                    else -> "获取中…"
                },
            )
            if (pulled != null) {
                // Direction matters (2.9.4): APK newer than source
                // means pull source; APK older means the APK itself
                // is stale — saying 源码待拉取 then was backwards.
                val apkVsSource = compareVersions(Components.APP_VERSION, pulled)
                if (apkVsSource > 0) {
                    append("\nAPK版本：${Components.APP_VERSION}（源码待拉取更新）")
                } else if (apkVsSource < 0) {
                    append("\nAPK版本：${Components.APP_VERSION}（较源码旧，建议覆盖安装新版 APK）")
                }
            }
        }
        if (::rescueText.isInitialized) {
            rescueText.text =
                "AB 槽位：更新写另一个槽，启动失败自动退回旧版。\n" +
                    SourcePull.slotSummary(this)
        }
        pullButton.isEnabled = !pulling && !downloading && !busy
        pullButton.text = when {
            pulling -> "拉取构建中…"
            cloudUpToDate() -> "刷新"
            else -> "拉取构建"
        }
        fetchCloudVersion()
        refreshLogTail()
    }

    private fun refreshLogTail() {
        if (!::logText.isInitialized) return
        val tail = Components.logTail(this, 60000)
        if (tail == lastLogText) return
        lastLogText = tail
        // Replacing the text resets the scroll offset; when the user
        // has scrolled up to read history, restore their position
        // (shifted by however much the content grew above them is
        // unknowable cheaply — same offset is close enough since new
        // lines append at the bottom).
        val keepY = if (logFollow) -1 else logScroll.scrollY
        logText.text = if (tail.isBlank() || tail == "(暂无日志)") "还没有日志。点「启动 M-Aigent」后这里实时滚动。" else tail
        if (logFollow) scrollLogToBottom()
        else if (keepY > 0) logScroll.post {
            logProgrammaticScroll = true
            logScroll.scrollTo(0, keepY)
            logProgrammaticScroll = false
        }
    }

    private fun toast(message: String) =
        Toast.makeText(this, message, Toast.LENGTH_SHORT).show()

    private fun startServiceManually() {
        if (!Components.requiredReady(this)) {
            toast(if (!Components.runtimeReady(this)) "先下载运行组件" else "先拉取并构建服务代码")
            return
        }
        busy = true
        beginLoading("正在启动")
        refreshHome()
        logFollow = true
        io.execute {
            Components.markLogSession(this)
            setPhase("检查运行组件与服务代码")
            BootLog.append(this, "手动启动：检查运行组件与服务代码…")
            BootLog.append(this, "就绪（Node + 服务代码 ${SourcePull.pulledVersion(this) ?: ""}${if (Components.magpieFile(this).isFile) " + Magpie" else ""}），拉起宿主与 Node 服务…")
            Prefs.setServiceDesired(this, true)
            setPhase("拉起服务")
            startHostService()
            startNodeService()
            setPhase("等待健康检查")
            BootLog.append(this, "等待健康检查通过（${Prefs.serviceUrl(this)}/api/health）…")
            waitHealthy()
            BootLog.append(this, if (healthy) "启动完成，服务已就绪。" else "等待超时，服务还没起来，看上方日志定位。")
            if (healthy) lastStartSeconds = loadingSeconds()
            else statusNote = "启动未完成，看下方日志"
            endLoading()
            busy = false
            runOnUiThread {
                refreshHome()
                if (!healthy) toast("服务还没起来，看下方启动日志")
            }
        }
    }

    /**
     * stopService is async: the old :node process may still be alive
     * (holding 4173 and the Magpie data lock) when a fixed sleep
     * ends, and the fresh service then waits on MAGPIE_DATA_BUSY
     * forever. Poll until the health endpoint stops answering
     * (old process really gone), capped at ~15s.
     */
    private fun waitServiceStopped() {
        val url = Prefs.serviceUrl(this)
        val deadline = System.currentTimeMillis() + 15_000
        while (System.currentTimeMillis() < deadline) {
            if (!ServiceProbe.isHealthy(url)) return
            Thread.sleep(300)
        }
        BootLog.append(this, "旧服务 15 秒内未退出，继续（新服务会回收其 Magpie 锁）。")
    }

    private fun stopServiceManually() {
        busy = true
        beginLoading("正在停止")
        refreshHome()
        io.execute {
            BootLog.append(this, "手动停止服务…")
            Prefs.setServiceDesired(this, false)
            stopService(Intent(this, NodeService::class.java))
            healthy = false
            waitServiceStopped()
            BootLog.append(this, "服务已停止，看门狗不再拉起。")
            lastStartSeconds = null
            endLoading()
            busy = false
            runOnUiThread { refreshHome() }
        }
    }

    private fun restartServiceManually() {
        if (!Components.requiredReady(this)) {
            toast(if (!Components.runtimeReady(this)) "先下载运行组件" else "先拉取并构建服务代码")
            return
        }
        busy = true
        beginLoading("正在重启")
        refreshHome()
        logFollow = true
        io.execute {
            setPhase("停止旧服务")
            BootLog.append(this, "手动重启：先停止旧服务…")
            Prefs.setServiceDesired(this, false)
            stopService(Intent(this, NodeService::class.java))
            healthy = false
            waitServiceStopped()
            Components.markLogSession(this)
            BootLog.append(this, "重启：拉起宿主与 Node 服务…")
            Prefs.setServiceDesired(this, true)
            setPhase("拉起服务")
            startHostService()
            startNodeService()
            setPhase("等待健康检查")
            BootLog.append(this, "等待健康检查通过…")
            waitHealthy()
            BootLog.append(this, if (healthy) "重启完成，服务已就绪。" else "重启等待超时，看上方日志定位。")
            if (healthy) lastStartSeconds = loadingSeconds()
            else statusNote = "重启未完成，看下方日志"
            endLoading()
            busy = false
            runOnUiThread {
                refreshHome()
                if (!healthy) toast("服务还没起来，看下方启动日志")
            }
        }
    }

    /** Poll until healthy or ~90s; updates `healthy`. IO thread only. */
    private fun waitHealthy() {
        val url = Prefs.serviceUrl(this)
        // Confirming a pending slot requires its own process
        // answering — version + boot nonce + not the pre-start
        // process (3.4.4) — not a still-running old one, even at
        // the same version.
        fun probe(): ServiceProbe.Health? {
            val health = ServiceProbe.health(url) ?: return null
            return if (SourcePull.confirmMatches(this, health)) health else null
        }
        for (attempt in 0 until 90) {
            val health = probe()
            if (health != null) {
                healthy = true
                SourcePull.markBootSuccess(this, health)
                runOnUiThread { refreshHome() }
                return
            }
            if (!Prefs.serviceDesired(this)) return
            Thread.sleep(1000)
        }
        val finalHealth = probe()
        healthy = finalHealth != null
        if (healthy) {
            SourcePull.markBootSuccess(this, finalHealth)
            return
        }
        // A/B: new slot failed first boot -> flip back, boot old.
        if (Prefs.serviceDesired(this) && SourcePull.fallbackSlot(this)) {
            BootLog.append(this, "新槽位启动失败，已退回旧槽位，重新拉起…")
            stopService(Intent(this, NodeService::class.java))
            waitServiceStopped()
            startHostService()
            startNodeService()
            for (attempt in 0 until 90) {
                if (ServiceProbe.isHealthy(url)) {
                    healthy = true
                    runOnUiThread { refreshHome() }
                    return
                }
                if (!Prefs.serviceDesired(this)) return
                Thread.sleep(1000)
            }
            healthy = ServiceProbe.isHealthy(url)
        }
    }

    /**
     * Update = re-pull + rebuild only. Pull/build happen in
     * staging; the live tree is only swapped after a successful
     * build, with the service stopped. Never auto-start after a
     * build (2.7.4, user direction): desired is cleared so the
     * watchdog stays out, and the user taps 启动 themselves.
     */
    private fun createSnapshotManual() {
        io.execute {
            val snap = try {
                SourcePull.createSnapshot(this, "手动")
            } catch (e: Exception) {
                runOnUiThread { toast("快照失败：${e.message}") }
                null
            }
            runOnUiThread {
                if (snap != null) toast("快照已创建（${snap.version}）")
                else toast("还没有可快照的源码，先拉取构建")
            }
        }
    }

    private fun showSnapshotDialog() {
        val snaps = SourcePull.listSnapshots(this)
        if (snaps.isEmpty()) {
            toast("还没有快照，更新前会自动创建")
            return
        }
        val fmt = java.text.SimpleDateFormat("MM-dd HH:mm", Locale.getDefault())
        val items = snaps.map {
            "${it.label} · ${it.version} · ${fmt.format(java.util.Date(it.createdAt))}"
        }.toTypedArray()
        AlertDialog.Builder(this)
            .setTitle("回滚到哪个快照？")
            .setItems(items) { _, which ->
                val snap = snaps[which]
                AlertDialog.Builder(this)
                    .setTitle("确认回滚")
                    .setMessage("回滚到 ${snap.label}（${snap.version}）？当前版本会先自动快照，可再滚回来。服务将停止，回滚后手动启动。")
                    .setPositiveButton("回滚") { _, _ -> rollbackToSnapshot(snap) }
                    .setNegativeButton("取消", null)
                    .show()
            }
            .setNegativeButton("取消", null)
            .show()
    }

    private fun rollbackToSnapshot(snap: SourcePull.Snapshot) {
        io.execute {
            try {
                Prefs.setServiceDesired(this, false)
                stopService(Intent(this, NodeService::class.java))
                healthy = false
                waitServiceStopped()
                SourcePull.rollbackTo(this, snap)
                BootLog.append(this, "回滚完成，点「启动 M-Aigent」。")
                runOnUiThread {
                    refreshHome()
                    toast("已回滚到 ${snap.version}，点启动")
                }
            } catch (e: Exception) {
                BootLog.append(this, "回滚失败：${e.message}")
                runOnUiThread { toast("回滚失败：${e.message}") }
            }
        }
    }

    private fun showDiffDialog() {
        io.execute {
            val prev = SourcePull.prevDir(this)
            val text = if (!prev.isDirectory) "没有上一版可对比。"
            else SourcePull.diffSummary(prev, SourcePull.currentDir(this))
            runOnUiThread {
                AlertDialog.Builder(this)
                    .setTitle("当前版 vs 上一版")
                    .setMessage(text)
                    .setPositiveButton("好", null)
                    .show()
            }
        }
    }

    private fun showSlotDialog() {
        val active = SourcePull.activeSlot(this)
        val other = SourcePull.otherSlot(active)
        if (!SourcePull.slotReady(this, other)) {
            toast("槽位 ${other.uppercase()} 是空的，先拉取构建一次")
            return
        }
        AlertDialog.Builder(this)
            .setTitle("手动切换启动槽位")
            .setMessage(
                SourcePull.slotSummary(this) +
                    "\n\n切到槽位 ${other.uppercase()}（${SourcePull.slotVersion(this, other)}）？服务将停止，切换后手动启动；启动失败会自动退回。该槽位会被手动保留，之后的更新不会覆盖它。",
            )
            .setPositiveButton("切换") { _, _ ->
                io.execute {
                    Prefs.setServiceDesired(this, false)
                    stopService(Intent(this, NodeService::class.java))
                    healthy = false
                    waitServiceStopped()
                    SourcePull.setActiveSlot(this, other, manual = true)
                    runOnUiThread {
                        refreshHome()
                        toast("已切到槽位 ${other.uppercase()}，点启动")
                    }
                }
            }
            .setNegativeButton("取消", null)
            .show()
    }

    private fun showBranchDialog() {
        val current = Prefs.pullGitRef(this).ifBlank { SourcePull.DEFAULT_GIT_REF }
        AlertDialog.Builder(this)
            .setTitle("拉取分支（当前 $current）")
            .setMessage("开发分支 dev 与稳定 main 分开拉取，切换前自动快照。切完点「拉取构建」生效。")
            .setPositiveButton("切 dev") {
                _, _ ->
                io.execute { SourcePull.createSnapshot(this, "切分支前自动") }
                Prefs.setPullGitRef(this, "dev")
                toast("已切 dev，点拉取构建")
                refreshHome()
            }
            .setNeutralButton("切 main") {
                _, _ ->
                io.execute { SourcePull.createSnapshot(this, "切分支前自动") }
                Prefs.setPullGitRef(this, "main")
                toast("已切 main，点拉取构建")
                refreshHome()
            }
            .setNegativeButton("取消", null)
            .show()
    }


    private fun pickLocalUpdate() {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT)
            .setType("*/*")
            .addCategory(Intent.CATEGORY_OPENABLE)
        try {
            @Suppress("DEPRECATION")
            startActivityForResult(intent, 45)
        } catch (_: Exception) {
            toast("打不开文件选择")
        }
    }

    private fun inspectLocalUpdate(uri: android.net.Uri) {
        io.execute {
            try {
                val name = uri.lastPathSegment?.substringAfterLast('/') ?: "update.tar.gz"
                val safeName = name.replace(Regex("[^A-Za-z0-9._-]"), "_")
                val dir = java.io.File(filesDir, "local-update").apply { mkdirs() }
                val file = java.io.File(dir, safeName)
                contentResolver.openInputStream(uri)?.use { input ->
                    file.outputStream().use { input.copyTo(it) }
                } ?: error("读不到所选文件")
                val info = LocalUpdate.inspect(this, file.absolutePath)
                runOnUiThread {
                    android.app.AlertDialog.Builder(this)
                        .setTitle("本地更新包")
                        .setMessage(
                            "当前 ${info.optString("currentVersion")} → 目标 ${info.optString("targetVersion")}\n" +
                                "SHA-256 ${info.optString("sha256").take(16)}…\n" +
                                info.optString("diffSummary"),
                        )
                        .setPositiveButton("安装到备用槽") { _, _ ->
                            installLocalUpdate(file.absolutePath, info.optString("sha256"))
                        }
                        .setNegativeButton("取消", null)
                        .show()
                }
            } catch (error: Exception) {
                runOnUiThread { toast("更新包检查失败：${error.message}") }
            }
        }
    }

    private fun installLocalUpdate(path: String, sha256: String) {
        if (pulling || downloading) return
        pulling = true
        beginLoading("正在安装本地更新包")
        refreshHome()
        io.execute {
            try {
                LocalUpdate.install(this, path, sha256, restart = false)
                Prefs.setServiceDesired(this, false)
                healthy = false
                endLoading()
                runOnUiThread {
                    pulling = false
                    refreshHome()
                    toast("本地更新已装入备用槽，点「启动 M-Aigent」确认")
                }
            } catch (error: Exception) {
                endLoading()
                runOnUiThread {
                    pulling = false
                    refreshHome()
                    toast("本地更新失败：${error.message}")
                }
            }
        }
    }

    private fun pullAndBuild() {
        if (pulling || downloading) return
        try {
            SourcePull.checkPromoteTargetWritable(this)
        } catch (e: Exception) {
            toast(e.message ?: "新槽位尚未确认健康")
            BootLog.append(this, "拉取构建被拦：${e.message}")
            return
        }
        if (!Components.runtimeReady(this)) {
            toast("先下载运行组件（Node 运行时）")
            return
        }
        pulling = true
        beginLoading("正在拉取源码")
        logFollow = true
        refreshHome()
        io.execute {
            val wasDesired = Prefs.serviceDesired(this)
            try {
                Components.markLogSession(this, "拉取构建")
                BootLog.append(this, "开始拉取服务代码…")
                val staging = SourcePull.pullToStaging(this) { done, total ->
                    setPhase(
                        "正在拉取源码 ${done / 1048576} MB" +
                            if (total > 0) " / ${total / 1048576} MB" else "",
                    )
                }
                if (SourcePull.needsBuild(staging)) {
                    setPhase("正在构建")
                    BootLog.append(this, "拉取包未含 dist/运行依赖，内嵌 Node 构建（装依赖 + vite build）…")
                    runBuildAndWait(staging)
                } else {
                    BootLog.append(this, "拉取包已含 dist 与运行依赖，跳过构建。")
                }
                check(SourcePull.needsBuild(staging).not()) {
                    "构建后仍缺 dist 或运行依赖，看上方日志"
                }
                if (wasDesired || healthy) {
                    setPhase("停止旧服务")
                    BootLog.append(this, "切换新源码前先停止旧服务…")
                    Prefs.setServiceDesired(this, false)
                    stopService(Intent(this, NodeService::class.java))
                    healthy = false
                    waitServiceStopped()
                }
                setPhase("切换源码")
                SourcePull.promote(this)
                // Manual start only: do not relaunch here even if
                // the service was running before the update.
                Prefs.setServiceDesired(this, false)
                healthy = false
                lastStartSeconds = null
                BootLog.append(this, "拉取构建完成，点「启动 M-Aigent」。")
                statusNote = "拉取构建完成，点「启动 M-Aigent」"
                endLoading()
                runOnUiThread {
                    pulling = false
                    refreshHome()
                    toast("拉取构建完成，点「启动 M-Aigent」")
                }
            } catch (error: Exception) {
                endLoading()
                statusNote = "拉取构建失败，看下方日志"
                BootLog.append(this, "拉取构建失败：${error.message}（旧源码未动）")
                if (wasDesired && !healthy) {
                    // Service was stopped for the swap and the swap
                    // failed: stay stopped, manual start only.
                    Prefs.setServiceDesired(this, false)
                    BootLog.append(this, "服务保持停止，点「启动 M-Aigent」手动拉起。")
                }
                runOnUiThread {
                    pulling = false
                    refreshHome()
                    toast("拉取构建失败：${error.message}")
                }
            }
        }
    }

    /** Start :build process running android-build.mjs; poll result. IO thread. */
    private fun runBuildAndWait(staging: java.io.File) {
        val script = java.io.File(staging, "scripts/android-build.mjs")
        check(script.isFile) {
            "拉取的源码里没有 scripts/android-build.mjs（版本太旧），无法在设备上构建"
        }
        val result = BuildService.resultFile(this)
        result.delete()
        val intent = Intent(this, BuildService::class.java)
            .putExtra(BuildService.EXTRA_SCRIPT, script.absolutePath)
            .putExtra(BuildService.EXTRA_WORK_DIR, staging.absolutePath)
        if (android.os.Build.VERSION.SDK_INT >= 26) startForegroundService(intent)
        else startService(intent)
        val deadline = System.currentTimeMillis() + 20 * 60 * 1000L
        while (System.currentTimeMillis() < deadline) {
            if (result.isFile) {
                val code = result.readText().trim().toIntOrNull() ?: 1
                check(code == 0) { "构建失败（退出码 $code），看上方日志" }
                return
            }
            Thread.sleep(1000)
        }
        error("构建超时（20 分钟），看上方日志")
    }

    private fun downloadComponents(force: Boolean) {
        if (downloading) return
        if (force && (healthy || Prefs.serviceDesired(this))) {
            toast("先停止服务再拉取组件")
            return
        }
        downloading = true
        beginLoading("正在下载组件")
        downloadButton.isEnabled = false
        progressBar.visibility = View.VISIBLE
        progressBar.progress = 0
        refreshHome()
        io.execute {
            try {
                BootLog.append(this, "开始下载运行组件…")
                val base = Components.baseUrl(this)
                BootLog.append(this, "下载源：$base")
                val manifest = Components.fetchManifest(base)
                for (spec in Components.specs) {
                    if (!force && spec.check(this)) continue
                    try {
                        Components.download(this, spec, base, manifest) { done, total ->
                            setPhase(
                                "正在下载 ${spec.title} ${done / 1048576} MB" +
                                    if (total > 0) " / ${total / 1048576} MB" else "",
                            )
                            if (total > 0) {
                                runOnUiThread {
                                    progressBar.progress = (done * 100 / total).toInt()
                                }
                            }
                        }
                    } catch (error: Exception) {
                        if (spec.required) throw error
                        runOnUiThread {
                            toast("${spec.title} 下载失败（可选，已跳过）")
                        }
                    }
                }
                BootLog.append(this, "运行组件下载完成，点「启动 M-Aigent」。")
                endLoading()
                if (!healthy) statusNote = "组件下载完成"
                runOnUiThread {
                    downloading = false
                    downloadButton.isEnabled = true
                    progressBar.visibility = View.GONE
                    refreshHome()
                    toast(if (force) "组件已更新" else "组件下载完成，点「启动 M-Aigent」")
                }
            } catch (error: Exception) {
                endLoading()
                statusNote = "组件下载失败，看下方日志"
                BootLog.append(this, "组件下载失败：${error.message}")
                runOnUiThread {
                    downloading = false
                    downloadButton.isEnabled = true
                    downloadButton.text = "重试下载"
                    progressBar.visibility = View.GONE
                    refreshHome()
                    toast("下载失败：${error.message}")
                }
            }
        }
    }

    // ---------- 能力：顶栏 tab 分 设备 / 工具 ----------
    private fun buildCapabilityPage(): LinearLayout {
        val page = pageContent("能力")

        val tabBar = LinearLayout(this)
        tabBar.orientation = LinearLayout.HORIZONTAL
        tabBar.background = rounded(inset, 14)
        tabBar.setPadding(dp(4), dp(4), dp(4), dp(4))
        val deviceSection = buildDeviceSection()
        val toolsSection = buildToolsSection()
        toolsSection.visibility = View.GONE
        val tabs = listOf("设备", "工具").map { title ->
            label(title, 15f, secondary, bold = true).apply {
                gravity = Gravity.CENTER
                setPadding(0, dp(10), 0, dp(10))
            }
        }
        fun selectTab(index: Int) {
            deviceSection.visibility = if (index == 0) View.VISIBLE else View.GONE
            toolsSection.visibility = if (index == 1) View.VISIBLE else View.GONE
            tabs.forEachIndexed { i, tab ->
                tab.setTextColor(if (i == index) purple else secondary)
                tab.background = if (i == index) rounded(surface, 11) else null
            }
        }
        tabs.forEachIndexed { index, tab ->
            tab.setOnClickListener { selectTab(index) }
            tabBar.addView(tab, LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        }
        page.addView(tabBar, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply { topMargin = dp(16) })
        page.addView(deviceSection)
        page.addView(toolsSection)
        selectTab(0)
        return page
    }

    // ---------- 能力·设备：设备互联（占位） ----------
    private fun buildDeviceSection(): LinearLayout {
        val page = LinearLayout(this)
        page.orientation = LinearLayout.VERTICAL

        val local = card()
        local.addView(label("本机", 16f, textColor, bold = true))
        local.addView(label(
            "${Build.MANUFACTURER} ${Build.MODEL}\n" +
                "Android ${Build.VERSION.RELEASE}（SDK ${Build.VERSION.SDK_INT}）\n" +
                "宿主版本 ${Components.APP_VERSION} · 组件 ${Components.VERSION}\n" +
                "服务地址 ${Prefs.serviceUrl(this)}\n" +
                "自有桥 http://127.0.0.1:3190",
            13f, secondary,
        ).apply { setPadding(0, dp(8), 0, 0) })
        page.addView(local, cardParams(18))

        val link = card()
        link.addView(label("设备互联", 16f, textColor, bold = true))
        link.addView(label(
            "暂未接入。后续在这里添加电脑 / 服务器等设备，M-Aigent 主体驻留本机，" +
                "其他设备作为工具端互联。",
            13f, secondary,
        ).apply { setPadding(0, dp(8), 0, 0) })
        val add = ghostButton("添加设备（待接入）") { toast("设备互联后续版本接入") }
        add.isEnabled = false
        add.alpha = 0.45f
        link.addView(add, buttonParams(12))
        page.addView(link, cardParams())
        return page
    }

    // ---------- 能力·工具：权限阶梯 + 自有桥能力开关 ----------
    // Ladder escalates in order: 无障碍 -> ADB (Shizuku/无线调试) -> Root.
    private fun buildPrivilegeCard(): LinearLayout {
        val card = card()
        card.addView(label("权限阶梯", 16f, textColor, bold = true))
        val tierText = label("", 13f, purple, bold = true)
            .apply { setPadding(0, dp(6), 0, 0) }
        card.addView(tierText)
        val vscreenText = label("", 12f, secondary).apply { setPadding(0, dp(6), 0, 0) }
        card.addView(vscreenText)
        val rungViews = mutableMapOf<Privilege.Tier, TextView>()
        for (rung in Privilege.rungs(this)) {
            val row = LinearLayout(this)
            row.orientation = LinearLayout.HORIZONTAL
            row.gravity = Gravity.CENTER_VERTICAL
            row.setPadding(0, dp(14), 0, 0)
            val texts = LinearLayout(this)
            texts.orientation = LinearLayout.VERTICAL
            texts.addView(label(rung.tier.title, 15f, textColor, bold = true))
            val status = label("", 12f, secondary).apply { setPadding(0, dp(2), 0, 0) }
            texts.addView(status)
            rungViews[rung.tier] = status
            row.addView(texts, LinearLayout.LayoutParams(0,
                ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
            val action = when (rung.tier) {
                Privilege.Tier.ACCESSIBILITY -> ghostButton("去开启") {
                    openSettings(Privilege.accessibilitySettingsIntent())
                }
                Privilege.Tier.ADB -> ghostButton("Shizuku") {
                    val intent = Privilege.shizukuIntent(this)
                    if (intent != null) openSettings(intent)
                    else openSettings(Privilege.shizukuStoreIntent())
                }
                Privilege.Tier.ROOT -> ghostButton("请求 Root") {
                    toast("正在请求 Root，留意授权弹窗")
                    io.execute {
                        val result = Privilege.requestRoot(this)
                        runOnUiThread {
                            toast(result)
                            refreshPermissionStates()
                        }
                    }
                }
                Privilege.Tier.NONE -> ghostButton("") {}
            }
            row.addView(action, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, dp(42),
            ).apply { leftMargin = dp(12) })
            card.addView(row)
            if (rung.tier == Privilege.Tier.ADB) {
                val dev = ghostButton("开发者选项（无线调试）") {
                    openSettings(Privilege.developerSettingsIntent())
                }
                card.addView(dev, buttonParams(8))
            }
        }
        var reviveKicked = false
        fun refresh() {
            // Root granted but privileged side dead: revive root
            // channel + accessibility in the background once per
            // card, then repaint (2.9.7, 3.1.5). The repaint must
            // not kick another revive in a loop.
            if (!reviveKicked && Privilege.rootGranted(this) &&
                (!HostAccessibilityService.connected || !Privilege.rootShellAlive())
            ) {
                reviveKicked = true
                io.execute {
                    Privilege.reviveRoot(this, waitA11yMs = 3_000)
                    runOnUiThread { refreshPermissionStates() }
                }
            }
            val tier = Privilege.currentTier(this)
            tierText.text = "当前档位：${tier.title}" +
                if (tier == Privilege.Tier.NONE) "（先开无障碍，host.ui.* 才能用）" else ""
            io.execute {
                val line = VScreenEngine.statusLine(this)
                runOnUiThread { vscreenText.text = line }
            }
            for (rung in Privilege.rungs(this)) {
                rungViews[rung.tier]?.apply {
                    text = (if (rung.granted) "已授权 · " else "") + rung.status
                    setTextColor(if (rung.granted) green else secondary)
                }
            }
        }
        privilegeRefreshers += { refresh() }
        refresh()
        return card
    }

    private fun buildToolsSection(): LinearLayout {
        val page = LinearLayout(this)
        page.orientation = LinearLayout.VERTICAL
        // No browser entry card here: browser_* are normal capability
        // switches in the list below; the AI pushes the page to the
        // foreground with browser_push when the user should see it.
        page.addView(buildPrivilegeCard(), cardParams(16))
        page.addView(label(
            "自有桥能力开关，关闭后桥 health 不再声明、invoke 直接拒绝。",
            13f, secondary,
        ).apply { setPadding(0, dp(14), 0, 0) })

        val listCard = card()
        for ((index, spec) in Capabilities.all.withIndex()) {
            if (index > 0) {
                val divider = View(this)
                divider.setBackgroundColor(inset)
                listCard.addView(divider, LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, dp(1),
                ).apply { topMargin = dp(12); bottomMargin = dp(12) })
            }
            val row = LinearLayout(this)
            row.orientation = LinearLayout.HORIZONTAL
            row.gravity = Gravity.CENTER_VERTICAL
            val texts = LinearLayout(this)
            texts.orientation = LinearLayout.VERTICAL
            texts.addView(label(
                spec.title + when {
                    spec.pending -> "（待接入）"
                    spec.needsAccessibility -> "（无障碍）"
                    spec.needsRoot -> "（Root）"
                    else -> ""
                },
                15f, textColor, bold = true,
            ))
            texts.addView(label("${spec.id}\n${spec.description}", 12f, secondary)
                .apply { setPadding(0, dp(2), 0, 0) })
            row.addView(texts, LinearLayout.LayoutParams(0,
                ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
            val toggle = Switch(this)
            toggle.isChecked = Prefs.capabilityEnabled(this, spec.id)
            toggle.setOnCheckedChangeListener { _, checked ->
                Prefs.setCapabilityEnabled(this, spec.id, checked)
            }
            row.addView(toggle)
            listCard.addView(row)
        }
        page.addView(listCard, cardParams(16))
        return page
    }

    // ---------- 设置：权限与 App 设置 ----------
    private fun permissionRow(
        parent: LinearLayout,
        title: String,
        description: String,
        granted: () -> Boolean,
        actionLabel: String,
        action: () -> Unit,
        first: Boolean = false,
    ) {
        if (!first) {
            val divider = View(this)
            divider.setBackgroundColor(inset)
            parent.addView(divider, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(1),
            ).apply { topMargin = dp(12); bottomMargin = dp(12) })
        }
        val row = LinearLayout(this)
        row.orientation = LinearLayout.HORIZONTAL
        row.gravity = Gravity.CENTER_VERTICAL
        val texts = LinearLayout(this)
        texts.orientation = LinearLayout.VERTICAL
        texts.addView(label(title, 15f, textColor, bold = true))
        texts.addView(label(description, 12f, secondary)
            .apply { setPadding(0, dp(2), 0, 0) })
        val state = label("", 12f, secondary, bold = true)
        state.setPadding(0, dp(4), 0, 0)
        texts.addView(state)
        permissionStates += state to granted
        row.addView(texts, LinearLayout.LayoutParams(0,
            ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        val button = ghostButton(actionLabel) { action() }
        row.addView(button, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, dp(42),
        ).apply { leftMargin = dp(12) })
        parent.addView(row)
    }

    /**
     * 悬浮条 switch state = pref on AND overlay granted. Returning
     * from the system grant page (onResume / focus regain, same
     * refresh path as every permission row) settles a pending
     * enable: granted -> pref on, still denied -> pref stays off
     * and the switch falls back, never a lying "on".
     */
    private fun refreshFloatingBarSwitch() {
        if (!::floatingBarSwitch.isInitialized) return
        if (floatingBarPendingEnable) {
            floatingBarPendingEnable = false
            if (Settings.canDrawOverlays(this)) {
                Prefs.setFloatingBarEnabled(this, true)
                toast("悬浮条已开启，切到其他应用时显示后台进度")
            } else {
                Prefs.setFloatingBarEnabled(this, false)
            }
        }
        floatingBarSwitchSyncing = true
        floatingBarSwitch.isChecked =
            Prefs.floatingBarEnabled(this) && Settings.canDrawOverlays(this)
        floatingBarSwitchSyncing = false
    }

    private fun refreshPermissionStates() {
        try { refreshFloatingBarSwitch() } catch (_: Throwable) {}
        for (refresh in privilegeRefreshers) try { refresh() } catch (_: Throwable) {}
        for ((view, granted) in permissionStates) {
            val ok = try { granted() } catch (_: Exception) { false }
            view.text = if (ok) "已授权" else "未授权"
            view.setTextColor(if (ok) green else amber)
        }
    }

    private fun openSettings(intent: Intent) {
        try {
            startActivity(intent)
        } catch (_: Exception) {
            toast("打不开系统设置页")
        }
    }

    // ---------- 终端：调试 shell（不替代服务路线，只看输出） ----------
    private fun buildTerminalPage(): LinearLayout {
        val page = pageContent("终端")
        page.addView(label(
            "在本机 App 私有目录执行 shell 命令看输出，排查服务/Magpie 用。" +
                "不是完整终端（无交互式程序），每条命令独立运行，60 秒超时。",
            13f, secondary,
        ).apply { setPadding(0, dp(8), 0, 0) })

        val output = label("", 12f, Color.parseColor("#d8d5e8")).apply {
            typeface = Typeface.MONOSPACE
            setTextIsSelectable(true)
            setPadding(dp(14), dp(12), dp(14), dp(12))
        }
        val outputScroll = ScrollView(this).apply {
            background = rounded(Color.parseColor("#141318"), 14)
            addView(output, ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        }
        page.addView(outputScroll, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, dp(340)).apply { topMargin = dp(14) })

        val command = input("输入命令，如 ls -la", "")
        page.addView(command, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply { topMargin = dp(12) })

        fun appendOutput(text: String) {
            runOnUiThread {
                output.text = (output.text.toString() + text).takeLast(60000)
                outputScroll.post { outputScroll.fullScroll(View.FOCUS_DOWN) }
            }
        }
        fun runCommand(cmd: String) {
            if (cmd.isBlank()) return
            appendOutput("\n$ $cmd\n")
            io.execute {
                try {
                    val process = ProcessBuilder("/system/bin/sh", "-c", cmd)
                        .directory(filesDir)
                        .redirectErrorStream(true)
                        .apply {
                            environment()["HOME"] = filesDir.absolutePath
                            environment()["TMPDIR"] = cacheDir.absolutePath
                            environment()["PATH"] = "/system/bin"
                        }
                        .start()
                    val reader = Thread {
                        process.inputStream.bufferedReader().forEachLine { appendOutput(it + "\n") }
                    }
                    reader.start()
                    if (!process.waitFor(60, java.util.concurrent.TimeUnit.SECONDS)) {
                        process.destroyForcibly()
                        appendOutput("[超时 60s 已终止]\n")
                    } else {
                        appendOutput("[退出码 ${process.exitValue()}]\n")
                    }
                    reader.join(2000)
                } catch (error: Exception) {
                    appendOutput("[执行失败：${error.message}]\n")
                }
            }
        }

        val run = primaryButton("执行") { runCommand(command.text.toString()) }
        page.addView(run, buttonParams(12))
        val quick = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        val diag = ghostButton("诊断 Magpie") {
            // One tap: binary, linker trial run with exit code, orphan
            // processes, runtime lock, and the boot log's magpie lines.
            runCommand(
                "echo '== 组件 =='; ls -l components/magpie/ 2>&1; " +
                    "echo '== linker64 试跑 --help =='; " +
                    "HOME=\$HOME/data/magpie XDG_CONFIG_HOME=\$HOME/data/magpie/config " +
                    "timeout 8 /system/bin/linker64 \$HOME/components/magpie/magpie --help 2>&1 | head -20; " +
                    "echo 试跑退出码=\u0024?; " +
                    "echo '== magpie 进程 =='; ps -A 2>/dev/null | grep -i magpie | grep -v grep; " +
                    "echo '== 数据目录/锁 =='; ls -la data/magpie/ 2>&1 | head -20; " +
                    "cat data/magpie/.magpie-runtime.lock 2>&1; echo; " +
                    "echo '== 启动日志 magpie 行 =='; " +
                    "grep -i magpie \u0024(ls -t logs/session-*.log 2>/dev/null | head -1) 2>&1 | tail -20",
            )
        }
        val clear = ghostButton("清空") { output.text = "" }
        quick.addView(diag, buttonParams(12, 1f))
        quick.addView(clear, buttonParams(12, 1f).apply { leftMargin = dp(10) })
        page.addView(quick, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        return page
    }

    private fun selectPullType(type: String) {
        pullTypeSelection = type
        refreshPullTypeButtons()
    }

    private fun refreshPullTypeButtons() {
        if (!::pullTypeGit.isInitialized) return
        val gitSelected = pullTypeSelection != "server"
        pullTypeGit.background = rounded(if (gitSelected) purple else inset, 12)
        pullTypeGit.setTextColor(if (gitSelected) Color.WHITE else purple)
        pullTypeServer.background = rounded(if (gitSelected) inset else purple, 12)
        pullTypeServer.setTextColor(if (gitSelected) purple else Color.WHITE)
    }

    private fun buildSettingsPage(): LinearLayout {
        val page = pageContent("设置")

        val permCard = card()
        permCard.addView(label("系统权限", 16f, textColor, bold = true))
        permissionRow(
            permCard, "通知", "前台服务保活与 host.notify 通知",
            granted = {
                Build.VERSION.SDK_INT < 33 ||
                    checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) ==
                    PackageManager.PERMISSION_GRANTED
            },
            actionLabel = "去授权",
            action = {
                if (Build.VERSION.SDK_INT >= 33 &&
                    checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) !=
                    PackageManager.PERMISSION_GRANTED
                ) {
                    requestPermissions(
                        arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), 7)
                } else {
                    openSettings(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                        .putExtra(Settings.EXTRA_APP_PACKAGE, packageName))
                }
            },
            first = true,
        )
        permissionRow(
            permCard, "无障碍", "界面结构 / 点击 / 输入 / 截屏等 host.ui 能力（权限阶梯第一档）",
            granted = {
                Privilege.accessibilityEnabled(this) && HostAccessibilityService.connected
            },
            actionLabel = "去开启",
            action = { openSettings(Privilege.accessibilitySettingsIntent()) },
        )
        permissionRow(
            permCard, "悬浮窗", "后台任务悬浮条与悬浮显示（开关在下方 App 设置）",
            granted = { Settings.canDrawOverlays(this) },
            actionLabel = "去开启",
            action = {
                openSettings(Intent(
                    Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                    Uri.parse("package:$packageName"),
                ))
            },
        )
        permissionRow(
            permCard, "忽略电池优化", "防止系统杀掉服务进程",
            granted = {
                getSystemService(PowerManager::class.java)
                    .isIgnoringBatteryOptimizations(packageName)
            },
            actionLabel = "去开启",
            action = {
                openSettings(Intent(
                    Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                    Uri.parse("package:$packageName"),
                ))
            },
        )
        permissionRow(
            permCard, "应用详情", "系统应用信息与全部权限",
            granted = { true },
            actionLabel = "打开",
            action = {
                openSettings(Intent(
                    Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:$packageName"),
                ))
            },
        )
        permissionRow(
            permCard, "应用列表",
            "列出/启动本机应用（host.app.list）所需的包可见性权限，安装时授予",
            granted = {
                checkSelfPermission(
                    android.Manifest.permission.QUERY_ALL_PACKAGES) ==
                    PackageManager.PERMISSION_GRANTED
            },
            actionLabel = "查看",
            action = {
                openSettings(Intent(
                    Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:$packageName"),
                ))
            },
        )
        page.addView(permCard, cardParams(18))

        val appCard = card()
        appCard.addView(label("App 设置", 16f, textColor, bold = true))
        // 后台任务悬浮条 (3.1.4): default off; flipping on without
        // the overlay grant jumps to the system grant page and the
        // switch settles on return (refreshFloatingBarSwitch).
        val floatingBarRow = LinearLayout(this)
        floatingBarRow.orientation = LinearLayout.HORIZONTAL
        floatingBarRow.gravity = Gravity.CENTER_VERTICAL
        floatingBarRow.setPadding(0, dp(12), 0, 0)
        val floatingBarTexts = LinearLayout(this)
        floatingBarTexts.orientation = LinearLayout.VERTICAL
        floatingBarTexts.addView(label("后台任务悬浮条", 15f, textColor, bold = true))
        floatingBarTexts.addView(label(
            "切到其他应用时，在屏幕边缘显示子代理/回复进度小条，" +
                "可拖动，点小条回 App（需悬浮窗权限）",
            12f, secondary,
        ).apply { setPadding(0, dp(2), 0, 0) })
        floatingBarRow.addView(floatingBarTexts, LinearLayout.LayoutParams(0,
            ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        floatingBarSwitch = Switch(this)
        floatingBarSwitch.setOnCheckedChangeListener { _, checked ->
            if (floatingBarSwitchSyncing) return@setOnCheckedChangeListener
            when {
                !checked -> {
                    Prefs.setFloatingBarEnabled(this, false)
                    FloatingBar.hideNow()
                }
                Settings.canDrawOverlays(this) -> {
                    Prefs.setFloatingBarEnabled(this, true)
                    toast("悬浮条已开启，切到其他应用时显示后台进度")
                }
                else -> {
                    // No grant yet: don't pretend it's on — go get
                    // the grant, settle the switch on return.
                    floatingBarPendingEnable = true
                    floatingBarSwitchSyncing = true
                    floatingBarSwitch.isChecked = false
                    floatingBarSwitchSyncing = false
                    openSettings(Intent(
                        Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                        Uri.parse("package:$packageName"),
                    ))
                }
            }
        }
        floatingBarRow.addView(floatingBarSwitch, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply { leftMargin = dp(12) })
        appCard.addView(floatingBarRow)
        refreshFloatingBarSwitch()
        // 任务进度上岛 (3.1.8): Android 16 Live Updates standard
        // channel (HyperOS maps it to 超级岛); default on, no
        // overlay grant needed, quiet ongoing notification where
        // the system does not promote.
        val liveIslandRow = LinearLayout(this)
        liveIslandRow.orientation = LinearLayout.HORIZONTAL
        liveIslandRow.gravity = Gravity.CENTER_VERTICAL
        liveIslandRow.setPadding(0, dp(12), 0, 0)
        val liveIslandTexts = LinearLayout(this)
        liveIslandTexts.orientation = LinearLayout.VERTICAL
        liveIslandTexts.addView(label("任务进度上岛", 15f, textColor, bold = true))
        liveIslandTexts.addView(label(
            "任务进行中时上超级岛显示状态，前台后台都显示；点岛展开。" +
                "任务结束自动下岛。虚拟屏运行期间强制上岛（分身图标，展开看画面），" +
                "此开关关不掉",
            12f, secondary,
        ).apply { setPadding(0, dp(2), 0, 0) })
        liveIslandRow.addView(liveIslandTexts, LinearLayout.LayoutParams(0,
            ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        val liveIslandSwitch = Switch(this)
        liveIslandSwitch.isChecked = Prefs.liveIslandEnabled(this)
        liveIslandSwitch.setOnCheckedChangeListener { _, checked ->
            Prefs.setLiveIslandEnabled(this, checked)
            if (!checked) {
                // Virtual-screen island is forced (3.2.2): only
                // cancel when no display is alive; the poll
                // re-posts it within 2s otherwise anyway.
                Thread {
                    if (VScreenEngine.displayState(this) == null)
                        LiveIsland.cancel(this)
                }.start()
            }
            else toast("上岛已开启，前台后台都显示任务状态")
        }
        liveIslandRow.addView(liveIslandSwitch, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply { leftMargin = dp(12) })
        appCard.addView(liveIslandRow)
        // 允许操作手机 (3.5.5): master gate, default OFF. While
        // off the bridge refuses every phone-operation tool
        // (tap/swipe/input/key/launch/root/vscreen actions);
        // read-only looking still works. Only the user flips it.
        val phoneControlRow = LinearLayout(this)
        phoneControlRow.orientation = LinearLayout.HORIZONTAL
        phoneControlRow.gravity = Gravity.CENTER_VERTICAL
        phoneControlRow.setPadding(0, dp(12), 0, 0)
        val phoneControlTexts = LinearLayout(this)
        phoneControlTexts.orientation = LinearLayout.VERTICAL
        phoneControlTexts.addView(label("允许操作手机", 15f, textColor, bold = true))
        phoneControlTexts.addView(label(
            "总闸，默认关。关时 AI 的点按/滑动/输入/按键/启动应用/Root/虚拟屏操作" +
                "全部被宿主拒绝，AI 不能自己打开或绕过；只读看屏幕（控件树/截屏/OCR）不受影响。" +
                "打开后仍走现有审批/完全权限语义，操作活动岛上强制可见。",
            12f, secondary,
        ).apply { setPadding(0, dp(2), 0, 0) })
        phoneControlRow.addView(phoneControlTexts, LinearLayout.LayoutParams(0,
            ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        val phoneControlSwitch = Switch(this)
        phoneControlSwitch.isChecked = Prefs.phoneControlEnabled(this)
        phoneControlSwitch.setOnCheckedChangeListener { _, checked ->
            Prefs.setPhoneControlEnabled(this, checked)
            toast(if (checked) "已允许 AI 操作手机（仍走审批）" else "已禁止 AI 操作手机")
        }
        phoneControlRow.addView(phoneControlSwitch, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply { leftMargin = dp(12) })
        appCard.addView(phoneControlRow)
        // 定位模式三档滑动开关 (3.5.5): 控件树 | 自动 | OCR识别,
        // default 自动. Only the user switches; AI cannot.
        val locateTexts = LinearLayout(this)
        locateTexts.orientation = LinearLayout.VERTICAL
        locateTexts.setPadding(0, dp(12), 0, 0)
        locateTexts.addView(label("定位模式", 15f, textColor, bold = true))
        val locateDesc = label("", 12f, secondary)
            .apply { setPadding(0, dp(2), 0, 0) }
        locateTexts.addView(locateDesc)
        appCard.addView(locateTexts)
        val locateLabels = listOf("控件树", "自动", "OCR识别")
        val locateDescs = listOf(
            "控件树：只用无障碍节点坐标定位，不跑 OCR。准、快，但游戏/自绘界面找不到。",
            "自动（默认）：先控件树匹配，找不到自动用 ML Kit OCR 文字框兜底（OCR 为下载组件，未下载时如实报错）。",
            "OCR识别：只用 ML Kit OCR 文字框定位，不查控件树。适合控件树读不到的界面（需先拉取 OCR 组件）。",
        )
        val locateLabelRow = LinearLayout(this)
        locateLabelRow.orientation = LinearLayout.HORIZONTAL
        val locateLabelViews = locateLabels.map { name ->
            label(name, 13f, secondary, bold = true).apply {
                gravity = Gravity.CENTER
            }.also {
                locateLabelRow.addView(it, LinearLayout.LayoutParams(0,
                    ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
            }
        }
        fun refreshLocate(mode: Int) {
            locateDesc.text = locateDescs[mode]
            locateLabelViews.forEachIndexed { index, view ->
                view.setTextColor(if (index == mode) textColor else secondary)
            }
        }
        val locateSlider = SeekBar(this).apply {
            max = 2
            progress = Prefs.locateMode(this@MainActivity)
            setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
                override fun onProgressChanged(bar: SeekBar?, value: Int, fromUser: Boolean) {
                    if (fromUser) {
                        Prefs.setLocateMode(this@MainActivity, value)
                        refreshLocate(value)
                    }
                }
                override fun onStartTrackingTouch(bar: SeekBar?) {}
                override fun onStopTrackingTouch(bar: SeekBar?) {
                    toast("定位模式：${locateLabels[Prefs.locateMode(this@MainActivity)]}")
                }
            })
        }
        appCard.addView(locateSlider, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply { topMargin = dp(4) })
        appCard.addView(locateLabelRow)
        refreshLocate(Prefs.locateMode(this))
        appCard.addView(label("服务地址", 13f, secondary)
            .apply { setPadding(0, dp(12), 0, dp(6)) })
        serviceUrlInput = input("http://127.0.0.1:4173", Prefs.serviceUrl(this))
        appCard.addView(serviceUrlInput)
        appCard.addView(label("服务代码拉取源", 13f, secondary)
            .apply { setPadding(0, dp(16), 0, dp(6)) })
        pullTypeSelection = Prefs.pullSourceType(this)
        val pullTypeRow = LinearLayout(this)
        pullTypeRow.orientation = LinearLayout.HORIZONTAL
        pullTypeGit = ghostButton("git 仓库") { selectPullType("git") }
        pullTypeServer = ghostButton("自有服务器") { selectPullType("server") }
        pullTypeRow.addView(pullTypeGit, buttonParams(0, 1f).apply { rightMargin = dp(6) })
        pullTypeRow.addView(pullTypeServer, buttonParams(0, 1f).apply { leftMargin = dp(6) })
        appCard.addView(pullTypeRow)
        appCard.addView(label("git 仓库地址（留空用默认仓库；也可直接填归档 URL）", 13f, secondary)
            .apply { setPadding(0, dp(12), 0, dp(6)) })
        pullGitUrlInput = input(SourcePull.DEFAULT_GIT_URL, Prefs.pullGitUrl(this))
        appCard.addView(pullGitUrlInput)
        appCard.addView(label("git 分支/引用", 13f, secondary)
            .apply { setPadding(0, dp(12), 0, dp(6)) })
        pullGitRefInput = input(SourcePull.DEFAULT_GIT_REF, Prefs.pullGitRef(this))
        appCard.addView(pullGitRefInput)
        appCard.addView(label("自有服务器地址（归档 URL，或基址 + /${SourcePull.SERVER_ARCHIVE_NAME}）", 13f, secondary)
            .apply { setPadding(0, dp(12), 0, dp(6)) })
        pullServerUrlInput = input("https://example.com/maigent/", Prefs.pullServerUrl(this))
        appCard.addView(pullServerUrlInput)
        refreshPullTypeButtons()
        appCard.addView(label("组件下载源（Node/Magpie，留空用默认 Release）", 13f, secondary)
            .apply { setPadding(0, dp(12), 0, dp(6)) })
        downloadUrlInput = input(Components.DEFAULT_BASE_URL, Prefs.downloadBaseUrl(this))
        appCard.addView(downloadUrlInput)
        appCard.addView(label("自有桥 token（留空不校验）", 13f, secondary)
            .apply { setPadding(0, dp(12), 0, dp(6)) })
        bridgeTokenInput = input("桥 token", Prefs.bridgeToken(this), password = true)
        appCard.addView(bridgeTokenInput)
        val save = primaryButton("保存设置") {
            Prefs.setServiceUrl(this, serviceUrlInput.text.toString())
            Prefs.setPullSourceType(this, pullTypeSelection)
            Prefs.setPullGitUrl(this, pullGitUrlInput.text.toString())
            Prefs.setPullGitRef(this, pullGitRefInput.text.toString())
            Prefs.setPullServerUrl(this, pullServerUrlInput.text.toString())
            Prefs.setDownloadBaseUrl(this, downloadUrlInput.text.toString())
            Prefs.setBridgeToken(this, bridgeTokenInput.text.toString())
            healthy = false
            cloudVersion = null
            cloudCheckedAt = 0L
            cloudFetchFailed = false
            toast("已保存")
            refreshHome()
        }
        appCard.addView(save, buttonParams(16))
        page.addView(appCard, cardParams())

        // 运行组件：首页下载后隐藏，这里拉取更新（需先停服务）
        val compSettingsCard = card()
        compSettingsCard.addView(label("运行组件", 16f, textColor, bold = true))
        settingsComponentText = label("", 13f, secondary)
        settingsComponentText.setPadding(0, dp(8), 0, 0)
        compSettingsCard.addView(settingsComponentText)
        settingsDownloadButton = ghostButton("拉取组件") { downloadComponents(force = true) }
        compSettingsCard.addView(settingsDownloadButton, buttonParams(12))
        page.addView(compSettingsCard, cardParams())

        val about = card()
        about.addView(label("关于", 16f, textColor, bold = true))
        about.addView(label(
            "M·Aigent 宿主 ${Components.APP_VERSION}\n" +
                "运行组件 ${Components.VERSION}（Node/Magpie，默认 GitHub Release）\n" +
                "服务代码拉取构建（git / 自有服务器，设置页可切）\n" +
                "对话页无宿主顶栏，按系统返回键回宿主。",
            13f, secondary,
        ).apply { setPadding(0, dp(8), 0, 0) })
        page.addView(about, cardParams())
        return page
    }

    // ---------- 对话 WebView ----------
    @SuppressLint("SetJavaScriptEnabled")
    private fun buildWebContainer(): LinearLayout {
        val container = LinearLayout(this)
        container.orientation = LinearLayout.VERTICAL
        container.setBackgroundColor(bg)

        // No host top bar over the conversation (user circled it for
        // removal): the web UI owns the full screen, system back
        // returns to the host shell.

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
            userAgentString = "$userAgentString M-Aigent-Host/${Components.APP_VERSION}"
        }
        webView.webViewClient = object : WebViewClient() {
            // External links must never navigate the workbench WebView
            // itself (tapping a chat link used to load the page over
            // the conversation and end in 对话页加载失败）. Links open
            // the 内建浏览器 by default (2.7.17; 外部浏览器 is in its
            // top-right menu); this is the safety net for pages the
            // web UI does not intercept.
            override fun shouldOverrideUrlLoading(
                view: WebView?, request: WebResourceRequest?,
            ): Boolean {
                val uri = request?.url ?: return true
                val scheme = uri.scheme?.lowercase()
                val host = uri.host?.lowercase()
                if (scheme == "about" || scheme == "data" || scheme == "blob") return false
                if ((scheme == "http" || scheme == "https") &&
                    (host == "127.0.0.1" || host == "localhost" || host == "::1")
                ) return false
                if (scheme == "http" || scheme == "https") {
                    val url = uri.toString()
                    if (BrowserEngine.navigate(this@MainActivity, url)) {
                        startActivity(
                            Intent(this@MainActivity, BrowserActivity::class.java),
                        )
                    } else toast("这个链接内建浏览器打不开")
                    return true
                }
                // tel:/mailto: etc. go to the system; anything else
                // (intent://, file:, javascript:) is refused in place.
                if (scheme in setOf("tel", "mailto", "sms", "geo")) {
                    try {
                        startActivity(Intent(Intent.ACTION_VIEW, uri))
                    } catch (_: Exception) {
                        toast("没有应用能打开这个链接")
                    }
                }
                return true
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                if (url != null) {
                    webLoadedUrl = url
                    webLoadFailed = false
                }
                if (clearWebHistoryOnLoad) {
                    clearWebHistoryOnLoad = false
                    view?.clearHistory()
                }
            }

            override fun onReceivedError(
                view: WebView?, request: WebResourceRequest?, error: WebResourceError?,
            ) {
                if (request?.isForMainFrame == true) {
                    healthy = false
                    webLoadFailed = true
                    closeWeb()
                    toast("对话页加载失败，服务可能已停止")
                }
            }
        }
        // Android WebView has no built-in download handling: without a
        // listener, tapping 下载 in a file preview does nothing at all.
        // Fetch the (loopback service) URL natively and save it into
        // the system Downloads collection.
        webView.setDownloadListener { url, _, contentDisposition, mimeType, _ ->
            downloadToDownloads(url, contentDisposition, mimeType)
        }
        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                view: WebView?, callback: ValueCallback<Array<Uri>>?,
                params: FileChooserParams?,
            ): Boolean {
                fileCallback?.onReceiveValue(null)
                fileCallback = callback
                // capture="environment" （相机）: shoot straight into
                // MediaStore and hand the photo back as the picked
                // file; createIntent() alone would open a picker.
                if (params?.isCaptureEnabled == true) {
                    val values = ContentValues().apply {
                        put(
                            MediaStore.Images.Media.DISPLAY_NAME,
                            "maigent-${System.currentTimeMillis()}.jpg",
                        )
                        put(MediaStore.Images.Media.MIME_TYPE, "image/jpeg")
                        if (Build.VERSION.SDK_INT >= 29) {
                            put(
                                MediaStore.Images.Media.RELATIVE_PATH,
                                "Pictures/M-Aigent",
                            )
                        }
                    }
                    val uri = try {
                        contentResolver.insert(
                            MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values,
                        )
                    } catch (_: Exception) {
                        null
                    }
                    if (uri != null) {
                        captureUri = uri
                        val camera = Intent(MediaStore.ACTION_IMAGE_CAPTURE)
                            .putExtra(MediaStore.EXTRA_OUTPUT, uri)
                            .addFlags(
                                Intent.FLAG_GRANT_WRITE_URI_PERMISSION or
                                    Intent.FLAG_GRANT_READ_URI_PERMISSION,
                            )
                        return try {
                            @Suppress("DEPRECATION")
                            startActivityForResult(camera, 42)
                            true
                        } catch (_: Exception) {
                            captureUri = null
                            fileCallback = null
                            false
                        }
                    }
                }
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
        container.addView(webView, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        return container
    }


    private fun downloadToDownloads(url: String?, contentDisposition: String?, mimeType: String?) {
        if (url.isNullOrBlank() || !(url.startsWith("http://") || url.startsWith("https://"))) {
            toast("这个链接没法下载")
            return
        }
        toast("开始下载…")
        io.execute {
            try {
                val connection = URL(url).openConnection() as HttpURLConnection
                connection.connectTimeout = 15_000
                connection.readTimeout = 120_000
                connection.connect()
                if (connection.responseCode !in 200..299) {
                    throw IllegalStateException("HTTP ${connection.responseCode}")
                }
                val name = downloadFileName(url, contentDisposition)
                val type = mimeType?.takeIf { it.isNotBlank() }
                    ?: connection.contentType?.substringBefore(';')?.trim()
                    ?: "application/octet-stream"
                connection.inputStream.use { input ->
                    saveDownload(name, type, input.readBytes())
                }
                runOnUiThread { toast("已保存到下载目录：$name") }
            } catch (error: Exception) {
                runOnUiThread { toast("下载失败：${error.message ?: "未知错误"}") }
            }
        }
    }

    private fun downloadFileName(url: String, contentDisposition: String?): String {
        val disposition = contentDisposition.orEmpty()
        val utf8 = Regex("filename\\*=UTF-8''([^;]+)", RegexOption.IGNORE_CASE)
            .find(disposition)?.groupValues?.get(1)
        val plain = Regex("filename=\"?([^\";]+)\"?", RegexOption.IGNORE_CASE)
            .find(disposition)?.groupValues?.get(1)
        val fromPath = try {
            val query = URL(url).query.orEmpty()
            query.split('&').firstOrNull { it.startsWith("path=") }
                ?.removePrefix("path=")
                ?.let { URLDecoder.decode(it, "UTF-8") }
                ?.substringAfterLast('/')
        } catch (_: Exception) {
            null
        }
        val raw = utf8?.let {
            try { URLDecoder.decode(it, "UTF-8") } catch (_: Exception) { it }
        } ?: plain ?: fromPath ?: "download"
        val cleaned = raw.substringAfterLast('/').substringAfterLast('\\')
            .replace(Regex("[\\u0000-\\u001f\\u007f]"), "").trim()
        return cleaned.ifBlank { "download" }
    }

    private fun saveDownload(name: String, mimeType: String, bytes: ByteArray) {
        if (Build.VERSION.SDK_INT >= 29) {
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, name)
                put(MediaStore.Downloads.MIME_TYPE, mimeType)
                put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: throw IllegalStateException("无法创建下载文件")
            try {
                contentResolver.openOutputStream(uri)?.use { it.write(bytes) }
                    ?: throw IllegalStateException("无法写入下载文件")
                values.clear()
                values.put(MediaStore.Downloads.IS_PENDING, 0)
                contentResolver.update(uri, values, null, null)
            } catch (error: Exception) {
                contentResolver.delete(uri, null, null)
                throw error
            }
        } else {
            @Suppress("DEPRECATION")
            val dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS)
                ?: throw IllegalStateException("下载目录不可用")
            dir.mkdirs()
            FileOutputStream(File(dir, name)).use { it.write(bytes) }
        }
    }

    /**
     * Task-end notification tap (3.0.4): foreground the workbench
     * and deep-link to the parent conversation the handoff went to.
     * Service not healthy: just show the shell honestly instead of
     * pretending to locate the conversation.
     */
    private fun handleTaskIntent(intent: Intent?) {
        val conversationId = intent
            ?.getStringExtra(TaskNotification.EXTRA_CONVERSATION_ID)
            ?.takeIf { it.isNotEmpty() && it.all { c -> c.isLetterOrDigit() || c == '-' || c == '_' } }
            ?: return
        intent.removeExtra(TaskNotification.EXTRA_CONVERSATION_ID)
        if (healthy) {
            showWeb(conversationId)
            return
        }
        io.execute {
            val now = ServiceProbe.isHealthy(Prefs.serviceUrl(this))
            healthy = now
            runOnUiThread {
                refreshHome()
                if (now) showWeb(conversationId)
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleTaskIntent(intent)
    }

    private fun openWeb() {
        if (!healthy) {
            // `healthy` is a 3s poll cache and can be stale right after
            // returning to the shell (acceptance: tap 进入工作台 did
            // nothing). Re-probe once before refusing.
            io.execute {
                val now = ServiceProbe.isHealthy(Prefs.serviceUrl(this))
                healthy = now
                runOnUiThread {
                    refreshHome()
                    if (now) showWeb() else startServiceManually()
                }
            }
            return
        }
        showWeb()
    }

    private fun showWeb(conversationId: String? = null) {
        shell.visibility = View.GONE
        webContainer.visibility = View.VISIBLE
        val url = Prefs.serviceUrl(this)
        val loaded = webLoadedUrl
        // Restore, don't reload: same service URL and a page that
        // finished loading means the workbench is still alive under
        // the shell. Only first entry / failed load / URL change
        // (service restarted on another port) loads afresh.
        fun originOf(value: String?): String? = try {
            val uri = Uri.parse(value)
            if (uri.scheme == null || uri.host == null) null
            else "${uri.scheme}://${uri.host}:${uri.port}"
        } catch (_: Exception) {
            null
        }
        val sameOrigin = originOf(loaded) != null && originOf(loaded) == originOf(url)
        if (webLoadFailed || loaded == null || !sameOrigin) {
            clearWebHistoryOnLoad = true
            // Deep link rides the initial load as #chat/<id>; the web
            // UI selects that conversation once the workspace loads.
            webView.loadUrl(
                if (conversationId != null) "$url#chat/${Uri.encode(conversationId)}" else url,
            )
        } else {
            webView.onResume()
            if (conversationId != null) {
                // Workbench already alive: hash change is the jump,
                // no reload (a reload would sever live streams).
                // conversationId is charset-checked in handleTaskIntent.
                webView.evaluateJavascript(
                    "location.hash = 'chat/$conversationId'", null,
                )
            }
        }
    }

    private fun closeWeb() {
        webContainer.visibility = View.GONE
        shell.visibility = View.VISIBLE
        refreshHome()
    }

    private fun startNodeService() {
        SourcePull.markPendingBootStarted(this)
        val intent = Intent(this, NodeService::class.java)
        try {
            if (Build.VERSION.SDK_INT >= 26) startForegroundService(intent)
            else startService(intent)
        } catch (_: Exception) {
        }
    }

    private fun startHostService() {
        // Bridge + watchdog, armed: every caller is an explicit user
        // action (启动/重启/拉取构建后拉起), never app-open. Node
        // itself is started alongside by the caller.
        val intent = Intent(this, HostService::class.java)
            .putExtra(HostService.EXTRA_ARM_WATCHDOG, true)
        try {
            if (Build.VERSION.SDK_INT >= 26) startForegroundService(intent)
            else startService(intent)
        } catch (_: Exception) {
        }
    }

    /**
     * Full-screen immersive: hide the system status bar and
     * navigation bar in both the host shell and the WebView;
     * an edge swipe reveals them transiently over the content.
     */
    private fun applyImmersive() {
        // Best-effort only: immersive must never crash the app.
        // Deferred to decorView.post so the window is attached.
        try {
            window.decorView.post {
                try {
                    if (Build.VERSION.SDK_INT >= 28) {
                        val attrs = window.attributes
                        attrs.layoutInDisplayCutoutMode =
                            android.view.WindowManager.LayoutParams
                                .LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
                        window.attributes = attrs
                    }
                    if (Build.VERSION.SDK_INT >= 30) {
                        window.setDecorFitsSystemWindows(false)
                        window.insetsController?.let { controller ->
                            controller.hide(
                                WindowInsets.Type.statusBars() or
                                    WindowInsets.Type.navigationBars())
                            controller.systemBarsBehavior =
                                WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                        }
                    } else {
                        @Suppress("DEPRECATION")
                        window.decorView.systemUiVisibility =
                            View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY or
                            View.SYSTEM_UI_FLAG_FULLSCREEN or
                            View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or
                            View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN or
                            View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION or
                            View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                    }
                } catch (t: Throwable) {
                    try {
                        BootLog.append(this, "沉浸模式失败（已忽略）：${t.message}")
                    } catch (_: Throwable) {
                    }
                }
            }
        } catch (_: Throwable) {
        }
    }

    override fun onResume() {
        super.onResume()
        TaskNotification.activityResumed()
        applyImmersive()
        // Returning from system settings / permission dialogs:
        // re-read every permission state so 设置 reflects grants
        // immediately, whichever page is showing.
        try { refreshPermissionStates() } catch (_: Throwable) {}
        if (currentPage == 0) try { refreshHome() } catch (_: Throwable) {}
    }

    override fun onPause() {
        TaskNotification.activityPaused()
        super.onPause()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        // Some OEM permission pages return via a translucent overlay
        // without a full pause/resume cycle; focus regain covers it.
        if (hasFocus) {
            // Returning from dialogs/settings can restore the bars.
            applyImmersive()
            try { refreshPermissionStates() } catch (_: Throwable) {}
        }
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        refreshPermissionStates()
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        when (requestCode) {
            42 -> {
                val uris = when {
                    resultCode != RESULT_OK -> null
                    // Camera: photo went to the MediaStore uri we
                    // prepared; the result intent carries no data.
                    captureUri != null -> arrayOf(captureUri!!)
                    data != null -> {
                        val clip = data.clipData
                        if (clip != null) Array(clip.itemCount) { clip.getItemAt(it).uri }
                        else data.data?.let { arrayOf(it) }
                    }
                    else -> null
                }
                if (resultCode != RESULT_OK) {
                    captureUri?.let {
                        try {
                            contentResolver.delete(it, null, null)
                        } catch (_: Exception) {
                        }
                    }
                }
                captureUri = null
                fileCallback?.onReceiveValue(uris)
                fileCallback = null
            }
            44 -> {
                val uri = if (resultCode == RESULT_OK) data?.data else null
                if (uri != null) {
                    io.execute {
                        val ok = try {
                            contentResolver.openOutputStream(uri)?.use { out ->
                                out.write(Components.logTail(this, 200000)
                                    .toByteArray(Charsets.UTF_8))
                            }
                            true
                        } catch (_: Exception) {
                            false
                        }
                        runOnUiThread { toast(if (ok) "日志已保存" else "日志保存失败") }
                    }
                }
            }
            45 -> {
                val uri = if (resultCode == RESULT_OK) data?.data else null
                if (uri != null) inspectLocalUpdate(uri)
            }
            43 -> toast(
                if (resultCode == RESULT_OK) "录屏已授权（本次）" else "录屏未授权",
            )
        }
        refreshPermissionStates()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        // Web history first: preview layers push history state, so back
        // closes the preview instead of leaving the app.
        when {
            ::webContainer.isInitialized && ::webView.isInitialized &&
                webContainer.visibility == View.VISIBLE && webView.canGoBack() ->
                webView.goBack()
            ::webContainer.isInitialized &&
                webContainer.visibility == View.VISIBLE -> closeWeb()
            currentPage != 0 -> showPage(0)
            else -> super.onBackPressed()
        }
    }

    override fun onDestroy() {
        handler.removeCallbacks(pollRunnable)
        handler.removeCallbacks(logPollRunnable)
        handler.removeCallbacks(loadingTimerRunnable)
        if (::webView.isInitialized) try { webView.destroy() } catch (_: Throwable) {}
        io.shutdownNow()
        super.onDestroy()
    }
}

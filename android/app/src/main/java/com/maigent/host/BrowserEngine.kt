package com.maigent.host

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.view.View
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/**
 * 内建浏览器 engine: one shared WebView the agent drives through the
 * own bridge (host.browser.*) and the user can watch/control in
 * BrowserActivity. The WebView lives offscreen (measured/laid out at
 * 1080x1920) when no activity shows it, so open/read/click/type/
 * screenshot work while the user stays in the chat. Operations are
 * serialized; page JS does element indexing so click/type address
 * elements by the index browser_read handed out.
 *
 * Only http/https public pages: loopback/private literal hosts are
 * refused so the agent cannot reach the local service/bridge or the
 * LAN through the browser (same stance as compute-tool SSRF guard;
 * literal check only, no DNS-rebinding defense).
 */
object BrowserEngine {
    private val main = Handler(Looper.getMainLooper())
    private val lock = ReentrantLock()

    @Volatile private var webView: WebView? = null
    @Volatile var currentUrl: String = ""
        private set
    @Volatile var currentTitle: String = ""
        private set
    @Volatile var loading: Boolean = false
        private set
    @Volatile private var loadError: String? = null
    // Main-frame navigation counter (2.9.1): bumped in onPageStarted
    // so click/type can tell "a navigation actually started" apart
    // from the page merely still loading from before the action, and
    // same-URL reloads/submits still count as navigated.
    @Volatile private var navSeq: Int = 0
    // 真接管 (2.7.16): while the user holds control from
    // BrowserActivity's takeover bar, agent browser_* calls are
    // refused instead of fighting the user for the shared WebView.
    // User-initiated paths stay open: external browser, and the
    // foreground push that opens this page from a chat card.
    @Volatile var userControl: Boolean = false
        private set

    /**
     * Flip takeover state. With a context, a real transition also
     * notifies the Node service (POST /api/browser/control-event) so
     * the agent is told the user is operating the page / has handed
     * it back after assisting (2.7.17); handover wakes a turn when
     * idle. Closing the page calls this without a context: control
     * returns silently, no wake. Fire-and-forget on a thread: the
     * UI must never wait on the service to flip state.
     */
    fun setUserControl(on: Boolean, context: Context? = null) {
        if (userControl == on) return
        userControl = on
        if (context == null) return
        val event = if (on) "takeover" else "handover"
        val url = currentUrl
        val title = currentTitle
        val base = Prefs.serviceUrl(context)
        Thread {
            try {
                val body = JSONObject()
                    .put("event", event)
                    .put("url", url)
                    .put("title", title)
                    .put("eventId", java.util.UUID.randomUUID().toString())
                    .toString()
                val conn = java.net.URL("$base/api/browser/control-event")
                    .openConnection() as java.net.HttpURLConnection
                conn.requestMethod = "POST"
                conn.connectTimeout = 3_000
                conn.readTimeout = 3_000
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/json")
                conn.setRequestProperty("X-M-Aigent", "1")
                conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
                conn.inputStream.use { it.readBytes() }
                conn.disconnect()
            } catch (_: Exception) {
                // Service stopped/unreachable: takeover still applies
                // locally (agent tools stay refused); the agent just
                // does not get the message this time.
            }
        }.start()
    }
    @Volatile private var pageLatch: CountDownLatch? = null

    const val OFFSCREEN_WIDTH = 1080
    const val OFFSCREEN_HEIGHT = 1920

    /** Create the WebView on the main thread if needed; blocking. */
    fun ensure(context: Context): WebView {
        webView?.let { return it }
        val app = context.applicationContext
        if (Looper.myLooper() == Looper.getMainLooper()) return create(app)
        val latch = CountDownLatch(1)
        var created: WebView? = null
        main.post {
            created = try { create(app) } catch (_: Throwable) { null }
            latch.countDown()
        }
        latch.await(10, TimeUnit.SECONDS)
        return created ?: webView ?: throw IllegalStateException("浏览器 WebView 创建失败")
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun create(context: Context): WebView {
        webView?.let { return it }
        val view = WebView(context)
        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            mediaPlaybackRequiresUserGesture = true
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            loadWithOverviewMode = true
            useWideViewPort = true
            setSupportMultipleWindows(false)
            userAgentString = "$userAgentString M-Aigent-Browser/${Components.APP_VERSION}"
        }
        CookieManager.getInstance().setAcceptCookie(true)
        view.webChromeClient = object : WebChromeClient() {
            override fun onReceivedTitle(v: WebView?, title: String?) {
                if (title != null) currentTitle = title
            }
        }
        view.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(
                v: WebView?, request: WebResourceRequest?,
            ): Boolean {
                val url = request?.url?.toString() ?: return true
                // Keep navigation inside the built-in browser; refuse
                // non-web schemes (intent://, market://, tel:...) and
                // private/loopback targets the agent must not reach.
                return normalizeUrl(url) == null
            }

            override fun onPageStarted(v: WebView?, url: String?, favicon: Bitmap?) {
                loading = true
                loadError = null
                navSeq++
                if (url != null) currentUrl = url
            }

            override fun doUpdateVisitedHistory(
                v: WebView?, url: String?, isReload: Boolean,
            ) {
                // SPA pushState / hash navigation never fires
                // onPageStarted; keep currentUrl honest so click/type
                // sampling after such a jump reports the new address
                // instead of the pre-action one (2.9.1).
                if (url != null) currentUrl = url
            }

            override fun onPageFinished(v: WebView?, url: String?) {
                loading = false
                if (url != null) currentUrl = url
                currentTitle = v?.title ?: currentTitle
                pageLatch?.countDown()
            }

            override fun onReceivedError(
                v: WebView?, request: WebResourceRequest?, error: WebResourceError?,
            ) {
                if (request?.isForMainFrame == true) {
                    loading = false
                    loadError = error?.description?.toString() ?: "页面加载失败"
                    pageLatch?.countDown()
                }
            }
        }
        layoutOffscreen(view)
        webView = view
        return view
    }

    /** Give the offscreen WebView a real size so layout/draw work. */
    fun layoutOffscreen(view: WebView) {
        if (view.parent != null) return
        view.measure(
            View.MeasureSpec.makeMeasureSpec(OFFSCREEN_WIDTH, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(OFFSCREEN_HEIGHT, View.MeasureSpec.EXACTLY),
        )
        view.layout(0, 0, OFFSCREEN_WIDTH, OFFSCREEN_HEIGHT)
    }

    /**
     * Normalize a user/agent supplied address to a public http(s) URL,
     * or null when refused (non-web scheme, loopback/private literal).
     */
    fun normalizeUrl(raw: String): String? {
        var text = raw.trim()
        if (text.isEmpty()) return null
        if (!text.contains("://")) {
            // Bare host/path gets https; anything scheme-like without
            // slashes (javascript:, data:, file:) is refused below.
            if (Regex("^[a-zA-Z][a-zA-Z0-9+.-]*:").containsMatchIn(text)) return null
            text = "https://$text"
        }
        val uri = try { Uri.parse(text) } catch (_: Exception) { return null }
        val scheme = uri.scheme?.lowercase()
        if (scheme != "http" && scheme != "https") return null
        val host = uri.host?.lowercase()?.trim('[', ']') ?: return null
        if (host.isEmpty() || host == "localhost" || host.endsWith(".local")) return null
        if (isPrivateLiteral(host)) return null
        return text
    }

    private fun isPrivateLiteral(host: String): Boolean {
        if (host.contains(':')) {
            // IPv6 literal: loopback / link-local / unique-local.
            return host == "::1" || host.startsWith("fe80:") ||
                host.startsWith("fc") || host.startsWith("fd")
        }
        val parts = host.split('.')
        if (parts.size != 4) return false
        val nums = parts.map { it.toIntOrNull() ?: return false }
        if (nums.any { it !in 0..255 }) return false
        val (a, b) = nums
        return a == 10 || a == 127 || a == 0 ||
            (a == 172 && b in 16..31) ||
            (a == 192 && b == 168) ||
            (a == 169 && b == 254) ||
            (a == 100 && b in 64..127)
    }

    private fun ok(output: String, value: Any? = null): JSONObject {
        val obj = JSONObject().put("ok", true).put("state", "succeeded")
            .put("code", "OK").put("output", output)
        if (value != null) obj.put("value", value)
        return obj
    }

    private fun fail(code: String, output: String): JSONObject =
        JSONObject().put("ok", false).put("state", "failed")
            .put("code", code).put("output", output)

    /** Bridge entry: host.browser.* dispatch. Runs on a bridge thread. */
    fun invoke(context: Context, capability: String, args: JSONObject): JSONObject {
        // Live card preview (2.7.19): a small window into what the
        // browser is doing right now. It must not queue behind the
        // operation lock (a long open/type would freeze the window
        // exactly while there is something to watch) and must keep
        // working during user takeover (watching the user operate
        // is the point). Capture itself runs on the main thread.
        if (capability == "host.browser.preview") {
            return try {
                preview(context)
            } catch (e: Exception) {
                fail("BROWSER_FAILED", "实时预览失败：${e.message ?: e.javaClass.simpleName}")
            }
        }
        return lock.withLock {
            if (userControl && capability != "host.browser.external" &&
                !(capability == "host.browser.push" &&
                    args.optBoolean("foreground", false))
            ) {
                return@withLock fail(
                    "USER_TAKEOVER",
                    "用户正在接管内建浏览器，浏览器工具暂停；等用户点「交还」后再继续，不要重试。",
                )
            }
            try {
                when (capability) {
                    "host.browser.open" -> open(context, args)
                    "host.browser.read" -> read(context, args)
                    "host.browser.click" -> click(context, args)
                    "host.browser.type" -> type(context, args)
                    "host.browser.eval" -> evalExpression(context, args)
                    "host.browser.screenshot" -> screenshot(context)
                    "host.browser.push" -> push(context, args)
                    "host.browser.external" -> external(context, args)
                    else -> fail("CAPABILITY_NOT_FOUND", "宿主未声明能力 $capability。")
                }
            } catch (e: Exception) {
                fail("BROWSER_FAILED", "内建浏览器执行失败：${e.message ?: e.javaClass.simpleName}")
            }
        }
    }

    /** One live-preview frame: current page, small and cheap. */
    private fun preview(context: Context): JSONObject {
        if (currentUrl.isEmpty())
            return fail("NO_PAGE", "内建浏览器还没有打开页面。")
        val shot = captureJpeg(context, 540, 55, timeoutMs = 5_000)
            ?: return fail("PREVIEW_FAILED", "实时预览帧捕获失败。")
        return ok(
            "实时预览帧",
            JSONObject()
                .put("url", currentUrl)
                .put("title", currentTitle)
                .put("loading", loading)
                .put("userControl", userControl)
                .put("width", shot.optInt("width"))
                .put("height", shot.optInt("height"))
                .put("image", shot.optString("image")),
        )
    }

    private fun onMain(context: Context, block: (WebView) -> Unit) {
        val view = ensure(context)
        if (Looper.myLooper() == Looper.getMainLooper()) {
            block(view)
            return
        }
        val latch = CountDownLatch(1)
        main.post {
            try { block(view) } finally { latch.countDown() }
        }
        latch.await(15, TimeUnit.SECONDS)
    }

    private fun waitPage(timeoutMs: Long, settleMs: Long = 600) {
        val latch = pageLatch ?: return
        latch.await(timeoutMs, TimeUnit.MILLISECONDS)
        // SPA settle: let late JS paint before read/screenshot.
        if (settleMs > 0) Thread.sleep(settleMs)
    }

    /**
     * After a click/submit, wait for the navigation it may trigger
     * to actually finish before sampling url/title (2.9.1). The old
     * "if loading wait, else sleep 800ms" sampled too early whenever
     * navigation had not started yet at the check: the tool then
     * reported ok with the pre-action url while loading=true, and
     * the model concluded the click had not jumped and repeated it.
     *
     * Phase 1 (grace): poll for navigation to start — a new
     * onPageStarted (navSeq moved, covers same-URL reload/submit)
     * or the url changing under us (SPA pushState/hash). Nothing
     * within the grace window means the action genuinely did not
     * navigate (pure-JS button): return false.
     * Phase 2: navigation started; poll until loading clears, with
     * a short settle re-check so a redirect chain that restarts
     * loading right after onPageFinished is still waited out, and
     * the title has landed. Bounded by totalMs (bridge timeout for
     * click/type is 25s); if still loading at the bound the caller
     * reports navigated=true with loading=true instead of a stale
     * "current page" claim.
     */
    private fun awaitNavigation(
        beforeUrl: String,
        beforeSeq: Int,
        graceMs: Long = 2_500,
        totalMs: Long = 15_000,
    ): Boolean {
        val start = System.currentTimeMillis()
        fun elapsed() = System.currentTimeMillis() - start
        fun started() = navSeq != beforeSeq || currentUrl != beforeUrl
        while (!started()) {
            if (elapsed() >= graceMs) {
                // navigated=false while loading=true read as three
                // conflicting signals (2.9.4): the page was usually
                // still loading from BEFORE the action. Wait that
                // load out (bounded) and re-check, so a false
                // return normally pairs with loading=false; if it
                // is still loading at the bound the caller words
                // it as 未检测到跳转、页面仍在加载.
                while (!started() && loading && elapsed() < totalMs) {
                    Thread.sleep(100)
                }
                if (!started()) return false
                break
            }
            Thread.sleep(100)
        }
        while (elapsed() < totalMs) {
            if (!loading) {
                Thread.sleep(300)
                if (!loading) break
            } else {
                Thread.sleep(100)
            }
        }
        return true
    }

    /** Same page ignoring a trailing slash (example.com vs example.com/). */
    private fun samePage(a: String, b: String): Boolean =
        a.trimEnd('/') == b.trimEnd('/')

    private fun open(context: Context, args: JSONObject): JSONObject {
        val raw = args.optString("url")
        if (raw.isBlank()) return fail("INVALID_ARGUMENT", "browser_open 需要 url。")
        val url = normalizeUrl(raw)
            ?: return fail(
                "URL_REFUSED",
                "只打开公开 http/https 网页，本机/局域网地址和非网页链接不打开：$raw",
            )
        val waitMs = args.optLong("waitMs", 20_000).coerceIn(1_000, 40_000)
        pageLatch = CountDownLatch(1)
        loadError = null
        onMain(context) { it.loadUrl(url) }
        waitPage(waitMs)
        val error = loadError
        val value = JSONObject()
            .put("url", currentUrl.ifEmpty { url })
            .put("title", currentTitle)
            .put("loading", loading)
        return if (error != null && currentUrl.isEmpty()) {
            fail("PAGE_LOAD_FAILED", "打开 $url 失败：$error")
        } else {
            ok(
                "已打开 ${currentTitle.ifEmpty { url }}（${currentUrl.ifEmpty { url }}）" +
                    if (loading) "，页面仍在加载" else "",
                value,
            )
        }
    }

    /** Evaluate JS and return its JSON-decoded result (or null). */
    private fun eval(context: Context, script: String, timeoutMs: Long = 10_000): Any? {
        val view = ensure(context)
        val latch = CountDownLatch(1)
        var raw: String? = null
        main.post {
            view.evaluateJavascript(script) { result ->
                raw = result
                latch.countDown()
            }
        }
        if (!latch.await(timeoutMs, TimeUnit.MILLISECONDS)) return null
        val text = raw ?: return null
        if (text == "null") return null
        return try {
            org.json.JSONTokener(text).nextValue()
        } catch (_: Exception) {
            text
        }
    }

    private fun requirePage(): JSONObject? =
        if (currentUrl.isEmpty())
            fail("NO_PAGE", "内建浏览器还没有打开页面，先用 browser_open 打开网址。")
        else null

    private fun read(context: Context, args: JSONObject): JSONObject {
        requirePage()?.let { return it }
        val maxChars = args.optInt("maxChars", 12_000).coerceIn(500, 60_000)
        val script = """
            (() => {
              const visible = (el) => {
                const r = el.getBoundingClientRect();
                const s = getComputedStyle(el);
                return r.width > 0 && r.height > 0 &&
                  s.visibility !== 'hidden' && s.display !== 'none';
              };
              const label = (el) => (
                el.innerText || el.value || el.placeholder ||
                el.getAttribute('aria-label') || el.title || el.alt || ''
              ).replace(/\s+/g, ' ').trim().slice(0, 120);
              const els = Array.from(document.querySelectorAll(
                'a[href], button, input, textarea, select, [role="button"], [onclick]'
              )).filter(visible).slice(0, 200);
              const elements = els.map((el, i) => {
                el.setAttribute('data-maigent-idx', String(i));
                const item = { index: i, tag: el.tagName.toLowerCase(),
                  type: el.type || '', text: label(el) };
                if (el.href) item.href = el.href;
                if (el.placeholder) item.placeholder = el.placeholder;
                if ((el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') &&
                    el.type !== 'password') item.value = (el.value || '').slice(0, 200);
                return item;
              });
              const text = (document.body ? document.body.innerText : '')
                .replace(/\n{3,}/g, '\n\n').slice(0, $maxChars);
              return JSON.stringify({ url: location.href, title: document.title,
                text, elements });
            })()
        """.trimIndent()
        val result = eval(context, script) as? String
            ?: return fail("READ_FAILED", "读不到页面内容（页面可能还在加载，稍后再 browser_read）。")
        val page = try { JSONObject(result) } catch (_: Exception) {
            return fail("READ_FAILED", "页面内容解析失败。")
        }
        currentUrl = page.optString("url", currentUrl)
        currentTitle = page.optString("title", currentTitle)
        val elements = page.optJSONArray("elements") ?: JSONArray()
        return ok(
            "已读取《${currentTitle}》：正文 ${page.optString("text").length} 字，" +
                "${elements.length()} 个可操作元素（用 index 点击/输入）",
            page,
        )
    }

    private fun targetScript(args: JSONObject, action: String, textLocator: Boolean = true): String? {
        val index = if (args.has("index")) args.optInt("index", -1) else -1
        val text = if (textLocator) args.optString("text") else ""
        val selector = args.optString("selector")
        val find = when {
            index >= 0 ->
                "document.querySelector('[data-maigent-idx=\"' + $index + '\"]')"
            selector.isNotBlank() ->
                "document.querySelector(${JSONObject.quote(selector)})"
            text.isNotBlank() -> """
                Array.from(document.querySelectorAll(
                  'a, button, input, [role="button"], [onclick]'))
                  .find((el) => ((el.innerText || el.value ||
                    el.getAttribute('aria-label') || '')
                    .replace(/\s+/g, ' ').trim())
                    .includes(${JSONObject.quote(text)}))
            """.trimIndent()
            else -> return null
        }
        return """
            (() => {
              const el = $find;
              if (!el) return JSON.stringify({ ok: false, error: 'not-found' });
              el.scrollIntoView({ block: 'center' });
              $action
            })()
        """.trimIndent()
    }

    private fun click(context: Context, args: JSONObject): JSONObject {
        requirePage()?.let { return it }
        val script = targetScript(
            args,
            """
            el.click();
            return JSON.stringify({ ok: true,
              text: (el.innerText || el.value || '').replace(/\s+/g, ' ').trim().slice(0, 80) });
            """.trimIndent(),
        ) ?: return fail("INVALID_ARGUMENT", "browser_click 需要 index（来自 browser_read）、text 或 selector。")
        pageLatch = CountDownLatch(1)
        val beforeUrl = currentUrl
        val beforeSeq = navSeq
        val result = eval(context, script) as? String
            ?: return fail("CLICK_FAILED", "点击执行失败（页面可能已变化，先 browser_read 重新观察）。")
        val parsed = try { JSONObject(result) } catch (_: Exception) { JSONObject() }
        if (!parsed.optBoolean("ok")) {
            return fail(
                "ELEMENT_NOT_FOUND",
                "找不到要点的元素，先 browser_read 拿最新 index 再点。",
            )
        }
        // Wait for any navigation to finish before sampling, and say
        // plainly whether it navigated (2.9.1): never report the
        // pre-action url as "current page" mid-jump.
        val navigated = awaitNavigation(beforeUrl, beforeSeq)
        val label = parsed.optString("text")
        val clicked = "已点击${if (label.isNotEmpty()) "「$label」" else "元素"}"
        return ok(
            when {
                navigated && loading ->
                    "$clicked，已开始跳转（$currentUrl），页面仍在加载，" +
                        "先 browser_read 核对，不要重复点击"
                navigated ->
                    "$clicked，已跳转到《$currentTitle》（$currentUrl）"
                loading ->
                    "$clicked，未检测到跳转，页面仍在加载（$currentUrl），" +
                        "先 browser_read 核对，不要重复点击"
                else ->
                    "$clicked，未发生导航，当前页面 $currentUrl"
            },
            JSONObject().put("url", currentUrl).put("title", currentTitle)
                .put("loading", loading).put("navigated", navigated),
        )
    }

    private fun type(context: Context, args: JSONObject): JSONObject {
        requirePage()?.let { return it }
        val text = args.optString("text")
        if (!args.has("text")) return fail("INVALID_ARGUMENT", "browser_type 需要 text。")
        val submit = args.optBoolean("submit", false)
        val script = targetScript(
            args,
            """
            el.focus();
            if (el.isContentEditable) {
              document.execCommand('selectAll', false, null);
              document.execCommand('insertText', false, ${JSONObject.quote(text)});
            } else {
              const proto = el.tagName === 'TEXTAREA'
                ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
              const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
              setter.call(el, ${JSONObject.quote(text)});
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
            }
            let submitted = false;
            if ($submit) {
              const form = el.form || el.closest('form');
              if (form) { form.requestSubmit ? form.requestSubmit() : form.submit(); submitted = true; }
              else {
                for (const type of ['keydown', 'keypress', 'keyup']) {
                  el.dispatchEvent(new KeyboardEvent(type,
                    { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
                }
                submitted = true;
              }
            }
            return JSON.stringify({ ok: true, submitted });
            """.trimIndent(),
            textLocator = false,
        ) ?: return fail("INVALID_ARGUMENT", "browser_type 需要 index（来自 browser_read）或 selector 定位，并带 text 内容。")
        pageLatch = CountDownLatch(1)
        val beforeUrl = currentUrl
        val beforeSeq = navSeq
        val result = eval(context, script) as? String
            ?: return fail("TYPE_FAILED", "输入执行失败（页面可能已变化，先 browser_read 重新观察）。")
        val parsed = try { JSONObject(result) } catch (_: Exception) { JSONObject() }
        if (!parsed.optBoolean("ok")) {
            return fail("ELEMENT_NOT_FOUND", "找不到输入框，先 browser_read 拿最新 index 再输入。")
        }
        // Submit gets the same wait-for-navigation sampling as click
        // (2.9.1); plain typing does not wait, it just reports
        // whether anything had already moved by sample time.
        val navigated = if (submit) {
            awaitNavigation(beforeUrl, beforeSeq)
        } else {
            navSeq != beforeSeq || currentUrl != beforeUrl
        }
        return ok(
            when {
                submit && navigated && loading ->
                    "已输入文本并提交，已开始跳转（$currentUrl），页面仍在加载，" +
                        "先 browser_read 核对，不要重复提交"
                submit && navigated ->
                    "已输入文本并提交，已跳转到《$currentTitle》（$currentUrl）"
                submit && loading ->
                    "已输入文本并提交，未检测到跳转，页面仍在加载（$currentUrl），" +
                        "先 browser_read 核对，不要重复提交"
                submit ->
                    "已输入文本并提交，但未发生导航，当前页面 $currentUrl" +
                        "（可能需要再点提交按钮，或用 browser_open 直接打开目标网址）"
                else -> "已输入文本，当前页面 $currentUrl"
            },
            JSONObject().put("url", currentUrl).put("title", currentTitle)
                .put("loading", loading).put("navigated", navigated)
                .put("submitted", submit && parsed.optBoolean("submitted")),
        )
    }

    /**
     * browser_eval (2.9.4): run a JS expression in the current page
     * and return its JSON value. Promise results are awaited via a
     * page-side slot polled for up to 10s. This runs in page
     * context — it can mutate the page and fire requests, so the
     * tool is approval-gated write risk, not a read sandbox.
     * Output is truncated so a huge DOM dump cannot flood context.
     */
    private fun evalExpression(context: Context, args: JSONObject): JSONObject {
        requirePage()?.let { return it }
        val expression = args.optString("expression")
        if (expression.isBlank())
            return fail("INVALID_ARGUMENT", "browser_eval 需要 expression。")
        if (expression.length > 8_000)
            return fail("INVALID_ARGUMENT", "browser_eval expression 最长 8000 字。")
        val script = """
            (function () {
              window.__maigentEval = { done: false };
              try {
                var r = (${expression});
                Promise.resolve(r).then(function (v) {
                  var s;
                  try { s = JSON.stringify(v === undefined ? null : v); }
                  catch (e) { s = JSON.stringify(String(v)); }
                  window.__maigentEval = { done: true, value: s };
                }).catch(function (e) {
                  window.__maigentEval = { done: true,
                    error: String((e && e.message) || e) };
                });
              } catch (e) {
                window.__maigentEval = { done: true,
                  error: String((e && e.message) || e) };
              }
              return 'started';
            })()
        """.trimIndent()
        eval(context, script) ?: return fail(
            "EVAL_FAILED", "脚本执行失败（页面可能已变化，先 browser_read 重新观察）。")
        val deadline = System.currentTimeMillis() + 10_000
        while (System.currentTimeMillis() < deadline) {
            val raw = eval(
                context,
                "JSON.stringify(window.__maigentEval || null)",
                timeoutMs = 3_000,
            ) as? String
            val slot = try { JSONObject(raw ?: "{}") } catch (_: Exception) { JSONObject() }
            if (slot.optBoolean("done")) {
                val error = slot.optString("error")
                if (error.isNotEmpty())
                    return fail("EVAL_FAILED", "脚本报错：$error")
                var value = slot.optString("value", "null")
                val truncated = value.length > 20_000
                if (truncated) value = value.substring(0, 20_000)
                return ok(
                    "脚本结果：$value" + if (truncated) "（已截断）" else "",
                    JSONObject().put("url", currentUrl).put("title", currentTitle)
                        .put("loading", loading).put("result", value)
                        .put("truncated", truncated),
                )
            }
            Thread.sleep(200)
        }
        return fail("EVAL_TIMEOUT", "脚本 10 秒内没有返回结果（Promise 未完成或页面卡住）。")
    }

    /**
     * Draw the shared WebView to a JPEG (base64). Blocking; runs the
     * draw on the main thread. Null when capture fails/times out.
     */
    private fun captureJpeg(
        context: Context, maxWidth: Int, quality: Int, timeoutMs: Long = 20_000,
    ): JSONObject? {
        val view = ensure(context)
        val latch = CountDownLatch(1)
        var payload: JSONObject? = null
        main.post {
            try {
                layoutOffscreen(view)
                val width = view.width.takeIf { it > 0 } ?: OFFSCREEN_WIDTH
                val height = view.height.takeIf { it > 0 } ?: OFFSCREEN_HEIGHT
                val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
                val canvas = Canvas(bitmap)
                canvas.drawColor(android.graphics.Color.WHITE)
                view.draw(canvas)
                val scaled = if (width > maxWidth) {
                    Bitmap.createScaledBitmap(
                        bitmap, maxWidth,
                        (height * maxWidth / width).coerceAtLeast(1), true,
                    )
                } else bitmap
                val bytes = ByteArrayOutputStream()
                scaled.compress(Bitmap.CompressFormat.JPEG, quality, bytes)
                payload = JSONObject()
                    .put("format", "jpeg")
                    .put("encoding", "base64")
                    .put("width", scaled.width)
                    .put("height", scaled.height)
                    .put("url", currentUrl)
                    .put("title", currentTitle)
                    .put("image", Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP))
            } catch (_: Exception) {
                payload = null
            } finally {
                latch.countDown()
            }
        }
        latch.await(timeoutMs, TimeUnit.MILLISECONDS)
        return payload
    }

    private fun screenshot(context: Context): JSONObject {
        requirePage()?.let { return it }
        val shot = captureJpeg(context, 1080, 70)
            ?: return fail("SCREENSHOT_FAILED", "网页截图失败：超时或绘制失败")
        return ok(
            "网页截图 ${shot.optInt("width")}x${shot.optInt("height")}（JPEG base64 在 value.image）",
            shot,
        )
    }

    /**
     * Push the browser page to the user as a card in the conversation
     * (browser_push tool): the page is loaded/kept in the background
     * engine and only card data (url/title/message) returns over the
     * bridge — no activity is started, so the bridge reply cannot be
     * lost to a foreground switch (the old startActivity push showed
     * the page fullscreen yet reported EXECUTION_UNKNOWN). The user
     * taps the card, which opens the built-in browser by default
     * (foreground=true comes back here and only then is
     * BrowserActivity raised over the chat); 外部浏览器 lives in
     * that page's top-right menu.
     */
    private fun push(context: Context, args: JSONObject): JSONObject {
        val raw = args.optString("url")
        val url = if (raw.isBlank()) null else normalizeUrl(raw)
            ?: return fail(
                "URL_REFUSED",
                "只推送公开 http/https 网页，本机/局域网地址和非网页链接不推送：$raw",
            )
        if (url == null && currentUrl.isEmpty()) {
            return fail(
                "NO_PAGE",
                "内建浏览器还没有打开页面：先 browser_open，或给 browser_push 带 url。",
            )
        }
        ensure(context)
        // Webpage-card tap (2.9.0): the card is a window into this
        // browser, not a link. keepCurrent foregrounds the page as
        // it stands — the agent may have navigated on, or the user
        // may have typed into it; reloading the card's stale url
        // would throw that away ("借手机用，用完还回"). Only a
        // browser with no page yet falls back to loading the url.
        val keepCurrent = args.optBoolean("keepCurrent", false) &&
            args.optBoolean("foreground", false) && currentUrl.isNotEmpty()
        // Reloading the page that is already open (often just a
        // trailing-slash difference in the url the model passes)
        // made card pushes wait on a fresh load and, with the old
        // 15s bridge timeout, lose the reply as EXECUTION_UNKNOWN
        // while open/read/screenshot stayed fine. Same page: no
        // reload, answer at once. New page: load in background and
        // wait only briefly for the title — the card must return
        // fast; the page keeps loading in the engine either way.
        val reloading = url != null && !keepCurrent && !samePage(url, currentUrl)
        if (reloading) {
            pageLatch = CountDownLatch(1)
            loadError = null
            currentTitle = ""
            onMain(context) { it.loadUrl(url) }
            if (!args.optBoolean("foreground", false)) waitPage(2_500, settleMs = 0)
        }
        val message = args.optString("message").trim().take(200)
        val shownUrl = if (keepCurrent) currentUrl
            else if (reloading) (url ?: currentUrl)
            else currentUrl.ifEmpty { url ?: "" }
        if (!args.optBoolean("foreground", false)) {
            // Card preview (2.7.16): a downscaled real screenshot of
            // the page as it stands (720 wide, JPEG q60, tens of KB)
            // rides along so the chat card shows the page, not just
            // an icon. A page still loading at push time (2.7.19:
            // browser_open timed out its wait, then push found
            // loading=true and shipped a placeholder card) gets a
            // bounded extra wait for the paint, then is captured as
            // it stands; an oversized capture retries smaller
            // instead of dropping the preview entirely.
            if (loading) waitPage(6_000, settleMs = 400)
            val thumbnail = listOf(720 to 60, 480 to 50, 360 to 45)
                .firstNotNullOfOrNull { (width, quality) ->
                    captureJpeg(context, width, quality)?.optString("image")
                        ?.takeIf { it.isNotEmpty() && it.length <= 262_144 }
                }
            val value = JSONObject()
                .put("pushed", true)
                .put("card", true)
                .put("url", shownUrl)
                .put("title", currentTitle)
                .put("message", message)
            if (thumbnail != null) value.put("thumbnail", thumbnail)
            return ok(
                "网页卡片已推送到对话，用户点卡片默认用内建浏览器打开，不要重复推送。",
                value,
            )
        }
        val intent = Intent(context, BrowserActivity::class.java).apply {
            addFlags(
                Intent.FLAG_ACTIVITY_NEW_TASK or
                    Intent.FLAG_ACTIVITY_CLEAR_TOP or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP,
            )
            if (message.isNotEmpty()) putExtra(BrowserActivity.EXTRA_PUSH_MESSAGE, message)
        }
        return try {
            context.startActivity(intent)
            ok(
                "已在内建浏览器打开：${currentTitle.ifEmpty { shownUrl }}（$shownUrl）",
                JSONObject()
                    .put("pushed", true)
                    .put("foreground", true)
                    .put("url", shownUrl)
                    .put("title", currentTitle),
            )
        } catch (e: Exception) {
            fail("PUSH_FAILED", "内建浏览器打开失败：${e.message ?: e.javaClass.simpleName}")
        }
    }

    /** Open a public web page in the system (external) browser. */
    private fun external(context: Context, args: JSONObject): JSONObject {
        val raw = args.optString("url")
        val url = normalizeUrl(raw)
            ?: return fail(
                "URL_REFUSED",
                "只用外部浏览器打开公开 http/https 网页：$raw",
            )
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        return try {
            context.startActivity(intent)
            ok(
                "已用外部浏览器打开 $url",
                JSONObject().put("external", true).put("url", url),
            )
        } catch (e: Exception) {
            fail("EXTERNAL_FAILED", "外部浏览器打开失败：${e.message ?: e.javaClass.simpleName}")
        }
    }

    /** Visible-browser helpers for BrowserActivity. */
    fun attachTo(parent: android.view.ViewGroup, context: Context): WebView {
        val view = ensure(context)
        (view.parent as? android.view.ViewGroup)?.removeView(view)
        parent.addView(
            view,
            android.view.ViewGroup.LayoutParams(
                android.view.ViewGroup.LayoutParams.MATCH_PARENT,
                android.view.ViewGroup.LayoutParams.MATCH_PARENT,
            ),
        )
        view.onResume()
        return view
    }

    fun detach() {
        val view = webView ?: return
        view.setOnTouchListener(null)
        (view.parent as? android.view.ViewGroup)?.removeView(view)
        layoutOffscreen(view)
    }

    /** 使用外部浏览器 (browser menu): current page in system browser. */
    fun externalCurrent(context: Context): Boolean {
        val url = normalizeUrl(currentUrl) ?: return false
        return try {
            context.startActivity(
                Intent(Intent.ACTION_VIEW, Uri.parse(url))
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            )
            true
        } catch (_: Exception) {
            false
        }
    }

    fun navigate(context: Context, raw: String): Boolean {
        val url = normalizeUrl(raw) ?: return false
        pageLatch = CountDownLatch(1)
        onMain(context) { it.loadUrl(url) }
        return true
    }

    fun goBack(): Boolean {
        val view = webView ?: return false
        if (!view.canGoBack()) return false
        main.post { view.goBack() }
        return true
    }

    fun goForward() {
        val view = webView ?: return
        main.post { if (view.canGoForward()) view.goForward() }
    }

    fun reload() {
        val view = webView ?: return
        main.post { view.reload() }
    }
}

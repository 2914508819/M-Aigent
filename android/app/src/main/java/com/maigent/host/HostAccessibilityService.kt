package com.maigent.host

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.graphics.Bitmap
import android.graphics.Path
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.util.Base64
import android.view.Display
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Accessibility body behind the own-bridge host.ui.* capabilities:
 * screenshot (API 30+ takeScreenshot, no MediaProjection prompt),
 * tap / swipe gestures, text input into the focused field, global
 * keys, and a bounded node-tree dump. The bridge server runs on
 * worker threads; every call here blocks its caller until the
 * system answers or the timeout hits, and reports honestly.
 */
class HostAccessibilityService : AccessibilityService() {

    override fun onServiceConnected() {
        instance = this
    }

    override fun onUnbind(intent: android.content.Intent?): Boolean {
        if (instance === this) instance = null
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        if (instance === this) instance = null
        super.onDestroy()
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        // Observation is pull-based (dump/screenshot on demand); the
        // event stream is intentionally not recorded.
    }

    override fun onInterrupt() {}

    // ---------- screenshot ----------

    sealed class Shot {
        data class Ok(
            val jpegBase64: String,
            val width: Int,
            val height: Int,
            val originalWidth: Int,
            val originalHeight: Int,
            val screenWidth: Int,
            val screenHeight: Int,
        ) : Shot()
        data class Err(val code: String, val message: String) : Shot()
    }

    sealed class Capture {
        data class Ok(val bitmap: Bitmap) : Capture()
        data class Err(val code: String, val message: String) : Capture()
    }

    /**
     * Full-resolution screenshot bitmap for OCR (3.5.5): OCR boxes
     * must map 1:1 onto screen coordinates, so no downscale here
     * (unlike the model-facing screenshot below). Caller recycles.
     */
    fun captureBitmap(): Capture {
        if (Build.VERSION.SDK_INT < 30) {
            return Capture.Err(
                "UNSUPPORTED",
                "无障碍截屏需要 Android 11（API 30）以上，当前 API ${Build.VERSION.SDK_INT}。",
            )
        }
        val latch = CountDownLatch(1)
        var result: Capture = Capture.Err("SCREENSHOT_FAILED", "截屏无响应。")
        try {
            takeScreenshot(
                Display.DEFAULT_DISPLAY,
                mainExecutor,
                object : TakeScreenshotCallback {
                    override fun onSuccess(screenshot: ScreenshotResult) {
                        try {
                            val buffer = screenshot.hardwareBuffer
                            val bitmap = Bitmap.wrapHardwareBuffer(buffer, screenshot.colorSpace)
                            buffer.close()
                            result = if (bitmap == null) {
                                Capture.Err("SCREENSHOT_FAILED", "截屏位图为空。")
                            } else {
                                val software = bitmap.copy(Bitmap.Config.ARGB_8888, false)
                                bitmap.recycle()
                                Capture.Ok(software)
                            }
                        } catch (e: Exception) {
                            result = Capture.Err("SCREENSHOT_FAILED", "截屏处理失败：${e.message}")
                        } finally {
                            latch.countDown()
                        }
                    }

                    override fun onFailure(errorCode: Int) {
                        result = Capture.Err(
                            "SCREENSHOT_FAILED",
                            "系统截屏失败（errorCode=$errorCode）；" +
                                "锁屏或安全窗口（FLAG_SECURE）时截不到。",
                        )
                        latch.countDown()
                    }
                },
            )
        } catch (e: Exception) {
            return Capture.Err("SCREENSHOT_FAILED", "截屏调用失败：${e.message}")
        }
        if (!latch.await(10, TimeUnit.SECONDS)) {
            return Capture.Err("SCREENSHOT_TIMEOUT", "截屏超时（10 秒）。")
        }
        return result
    }

    fun screenshot(maxWidth: Int = 1080): Shot {
        if (Build.VERSION.SDK_INT < 30) {
            return Shot.Err(
                "UNSUPPORTED",
                "无障碍截屏需要 Android 11（API 30）以上，当前 API ${Build.VERSION.SDK_INT}。",
            )
        }
        val latch = CountDownLatch(1)
        var result: Shot = Shot.Err("SCREENSHOT_FAILED", "截屏无响应。")
        try {
            takeScreenshot(
                Display.DEFAULT_DISPLAY,
                mainExecutor,
                object : TakeScreenshotCallback {
                    override fun onSuccess(screenshot: ScreenshotResult) {
                        try {
                            val buffer = screenshot.hardwareBuffer
                            val bitmap = Bitmap.wrapHardwareBuffer(buffer, screenshot.colorSpace)
                            buffer.close()
                            if (bitmap == null) {
                                result = Shot.Err("SCREENSHOT_FAILED", "截屏位图为空。")
                            } else {
                                val software = bitmap.copy(Bitmap.Config.ARGB_8888, false)
                                bitmap.recycle()
                                val originalWidth = software.width
                                val originalHeight = software.height
                                val scaled = if (software.width > maxWidth) {
                                    val h = software.height * maxWidth / software.width
                                    Bitmap.createScaledBitmap(software, maxWidth, h, true)
                                        .also { software.recycle() }
                                } else software
                                val out = ByteArrayOutputStream()
                                scaled.compress(Bitmap.CompressFormat.JPEG, 70, out)
                                val metrics = resources.displayMetrics
                                result = Shot.Ok(
                                    Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP),
                                    scaled.width, scaled.height,
                                    originalWidth, originalHeight,
                                    metrics.widthPixels, metrics.heightPixels,
                                )
                                scaled.recycle()
                            }
                        } catch (e: Exception) {
                            result = Shot.Err("SCREENSHOT_FAILED", "截屏处理失败：${e.message}")
                        } finally {
                            latch.countDown()
                        }
                    }

                    override fun onFailure(errorCode: Int) {
                        result = Shot.Err(
                            "SCREENSHOT_FAILED",
                            "系统截屏失败（errorCode=$errorCode）；" +
                                "锁屏或安全窗口（FLAG_SECURE）时截不到。",
                        )
                        latch.countDown()
                    }
                },
            )
        } catch (e: Exception) {
            return Shot.Err("SCREENSHOT_FAILED", "截屏调用失败：${e.message}")
        }
        if (!latch.await(10, TimeUnit.SECONDS)) {
            return Shot.Err("SCREENSHOT_TIMEOUT", "截屏超时（10 秒）。")
        }
        return result
    }

    // ---------- gestures ----------

    private fun gesture(path: Path, durationMs: Long): String? {
        val latch = CountDownLatch(1)
        var error: String? = "手势无响应。"
        val description = GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0, durationMs.coerceAtLeast(1)))
            .build()
        val dispatched = dispatchGesture(description, object : GestureResultCallback() {
            override fun onCompleted(gestureDescription: GestureDescription?) {
                error = null
                latch.countDown()
            }

            override fun onCancelled(gestureDescription: GestureDescription?) {
                error = "手势被系统取消（可能有更高优先级手势或界面切换）。"
                latch.countDown()
            }
        }, null)
        if (!dispatched) return "手势派发失败（dispatchGesture 返回 false）。"
        if (!latch.await(10, TimeUnit.SECONDS)) return "手势超时（10 秒）。"
        return error
    }

    fun tap(x: Float, y: Float, durationMs: Long = 60): String? {
        val path = Path().apply { moveTo(x, y) }
        return gesture(path, durationMs)
    }

    fun swipe(x1: Float, y1: Float, x2: Float, y2: Float, durationMs: Long): String? {
        val path = Path().apply {
            moveTo(x1, y1)
            lineTo(x2, y2)
        }
        return gesture(path, durationMs)
    }

    /**
     * Tap the first node whose text/description contains [text].
     * Prefer ACTION_CLICK on the node (or its nearest clickable
     * ancestor): a gesture only proves delivery, and 0.2.6.9
     * acceptance saw text taps report success while the page never
     * changed. Gesture at bounds centre stays as fallback.
     */
    fun tapByText(text: String): String? {
        val root = rootInActiveWindow ?: return "读不到当前窗口（无障碍未连接或窗口不可见）。"
        val candidates = findByText(root, text)
        if (candidates.isEmpty()) return "当前界面找不到包含「$text」的控件，先 host_ui_dump 观察。"
        for (node in candidates) {
            var current: AccessibilityNodeInfo? = node
            var hops = 0
            while (current != null && hops < 8) {
                if (current.isClickable &&
                    current.actionList.any {
                        it.id == AccessibilityNodeInfo.ACTION_CLICK
                    } &&
                    current.performAction(AccessibilityNodeInfo.ACTION_CLICK)
                ) return null
                current = current.parent
                hops++
            }
        }
        for (node in candidates) {
            val bounds = Rect()
            node.getBoundsInScreen(bounds)
            if (!bounds.isEmpty) return tap(bounds.exactCenterX(), bounds.exactCenterY())
        }
        return "控件「$text」没有可见区域，且 ACTION_CLICK 不可用。"
    }

    // ---------- locate chain (3.5.5) ----------

    /**
     * Locate outcome. source = "tree" | "ocr"; coordinates are
     * screen pixels, directly tappable. Err is honest: no fake
     * coordinates when nothing matched.
     */
    sealed class Locate {
        data class Ok(
            val source: String,
            val matchedText: String,
            val bounds: Rect,
        ) : Locate() {
            val centerX: Float get() = bounds.exactCenterX()
            val centerY: Float get() = bounds.exactCenterY()
        }
        data class Err(val code: String, val message: String) : Locate()
    }

    /**
     * 定位链路 by 定位模式档位 (Prefs.locateMode):
     * - 控件树： accessibility node bounds only, never OCR.
     * - 自动 (default): tree first, ML Kit OCR fallback on miss.
     * - OCR识别： ML Kit text boxes only, never the tree.
     */
    fun locateByText(text: String, mode: Int): Locate {
        if (mode != Prefs.LOCATE_OCR) {
            val root = rootInActiveWindow
            if (root != null) {
                for (node in findByText(root, text)) {
                    val bounds = Rect()
                    node.getBoundsInScreen(bounds)
                    if (node.isVisibleToUser && !bounds.isEmpty) {
                        val label = listOfNotNull(
                            node.text?.toString(),
                            node.contentDescription?.toString(),
                        ).joinToString(" ").trim()
                        return Locate.Ok("tree", label.ifEmpty { text }, bounds)
                    }
                }
            } else if (mode == Prefs.LOCATE_TREE) {
                return Locate.Err(
                    "LOCATE_FAILED",
                    "读不到当前窗口（无障碍未连接或窗口不可见），控件树档不跑 OCR。",
                )
            }
            if (mode == Prefs.LOCATE_TREE) {
                return Locate.Err(
                    "LOCATE_NOT_FOUND",
                    "控件树里找不到包含「$text」的可见控件（当前档位：控件树，不跑 OCR）；" +
                        "先 host_ui_dump 观察，或请用户在宿主设置把定位模式切到「自动」/「OCR识别」。",
                )
            }
        }
        // 自动 fallback or OCR识别档.
        return when (val capture = captureBitmap()) {
            is Capture.Err -> Locate.Err(capture.code, capture.message)
            is Capture.Ok -> {
                val result = OcrEngine.recognize(this, capture.bitmap)
                capture.bitmap.recycle()
                when (result) {
                    is OcrEngine.Result.Err -> Locate.Err(result.code, result.message)
                    is OcrEngine.Result.Ok -> {
                        val box = OcrEngine.match(result.boxes, text)
                        if (box == null) Locate.Err(
                            "LOCATE_NOT_FOUND",
                            "OCR 在当前屏幕找不到「$text」（共识别 ${result.boxes.size} 行文字）；" +
                                "不要猜坐标，先 host_ocr 看识别结果或 host_screenshot 看图确认。",
                        ) else Locate.Ok("ocr", box.text, box.bounds)
                    }
                }
            }
        }
    }

    /**
     * Tap by target text through the locate chain. Tree hits keep
     * the ACTION_CLICK preference of tapByText (a gesture only
     * proves delivery); OCR hits tap the text-box centre.
     * Returns error string, or null + fills [sourceOut] with
     * "tree"/"ocr" so the caller can report how it located.
     */
    fun tapByTextLocate(text: String, mode: Int, sourceOut: Array<String?>): String? {
        if (mode != Prefs.LOCATE_OCR) {
            val error = tapByText(text)
            if (error == null) {
                sourceOut[0] = "tree"
                return null
            }
            if (mode == Prefs.LOCATE_TREE) return error +
                "（当前档位：控件树，不跑 OCR；可请用户在宿主设置切到「自动」/「OCR识别」）"
        }
        return when (val located = locateByText(text, Prefs.LOCATE_OCR)) {
            is Locate.Err -> located.message
            is Locate.Ok -> {
                sourceOut[0] = "ocr"
                tap(located.centerX, located.centerY)
            }
        }
    }

    private fun findByText(
        node: AccessibilityNodeInfo,
        text: String,
    ): List<AccessibilityNodeInfo> {
        // WebView trees carry zero-area duplicates of real controls;
        // rank visible-with-area first, then clickable, then rest.
        val found = mutableListOf<Pair<Int, AccessibilityNodeInfo>>()
        fun walk(current: AccessibilityNodeInfo) {
            val label = listOfNotNull(
                current.text?.toString(), current.contentDescription?.toString(),
            ).joinToString(" ")
            if (label.contains(text)) {
                val bounds = Rect()
                current.getBoundsInScreen(bounds)
                val rank = when {
                    current.isVisibleToUser && !bounds.isEmpty && current.isClickable -> 0
                    current.isVisibleToUser && !bounds.isEmpty -> 1
                    current.isClickable -> 2
                    else -> 3
                }
                found += rank to current
            }
            for (i in 0 until current.childCount) {
                current.getChild(i)?.let { walk(it) }
            }
        }
        walk(node)
        return found.sortedBy { it.first }.map { it.second }
    }

    // ---------- text input ----------

    fun inputText(text: String, append: Boolean): String? {
        val root = rootInActiveWindow ?: return "读不到当前窗口（无障碍未连接或窗口不可见）。"
        val target = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)?.takeIf { it.isEditable }
            ?: findEditable(root)
            ?: return "当前界面没有可编辑输入框；先点进输入框再输入。"
        if (!target.isFocused) target.performAction(AccessibilityNodeInfo.ACTION_FOCUS)
        val next = if (append) (target.text?.toString() ?: "") + text else text
        val args = Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, next)
        }
        if (target.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)) return null
        // Some fields reject SET_TEXT; fall back to clipboard + paste.
        return try {
            val clipboard = getSystemService(android.content.ClipboardManager::class.java)
            clipboard.setPrimaryClip(android.content.ClipData.newPlainText("M-Aigent", next))
            if (target.performAction(AccessibilityNodeInfo.ACTION_PASTE)) null
            else "输入失败：控件拒绝 SET_TEXT 与粘贴。"
        } catch (e: Exception) {
            "输入失败：${e.message}"
        }
    }

    private fun findEditable(node: AccessibilityNodeInfo): AccessibilityNodeInfo? {
        if (node.isEditable && node.isVisibleToUser) return node
        for (i in 0 until node.childCount) {
            val child = node.getChild(i) ?: continue
            findEditable(child)?.let { return it }
        }
        return null
    }

    // ---------- keys ----------

    fun key(name: String): String? {
        val action = when (name.lowercase()) {
            "back" -> GLOBAL_ACTION_BACK
            "home" -> GLOBAL_ACTION_HOME
            "recents", "recent", "overview" -> GLOBAL_ACTION_RECENTS
            "notifications", "notification" -> GLOBAL_ACTION_NOTIFICATIONS
            "quick_settings", "quicksettings" -> GLOBAL_ACTION_QUICK_SETTINGS
            "power", "power_dialog" -> GLOBAL_ACTION_POWER_DIALOG
            "lock", "lock_screen" -> {
                if (Build.VERSION.SDK_INT < 28) return "锁屏按键需要 Android 9 以上。"
                GLOBAL_ACTION_LOCK_SCREEN
            }
            "enter" -> {
                // No global enter; click the focused editable's IME action
                // by dispatching a tap is unreliable, so report honestly.
                return "enter 不是全局按键：请点键盘上的确认/发送，或用 host_click 点目标按钮。"
            }
            else -> return "不支持的按键「$name」；可用 back/home/recents/notifications/quick_settings/power/lock。"
        }
        return if (performGlobalAction(action)) null else "全局按键 $name 执行失败。"
    }

    // ---------- node tree dump ----------

    /**
     * Node-tree dump that survives WebView pages: a chat page carries
     * hundreds of zero-area / off-screen nodes, and counting them
     * against the output cap used to truncate the tree before the
     * real controls (input box, sidebar) ever appeared (0.2.6.8
     * acceptance: 400 nodes, 378 zero-area, 0 editable).
     *
     * Rules now:
     * - Traverse everything (bounded by depth + a hard traversal cap);
     *   traversal and output are counted separately.
     * - Only useful nodes consume the output cap: visible, on-screen
     *   with real area. Zero-area nodes are never output, labelled or
     *   not (0.2.6.9 retest: labelled zero-area nodes still filled
     *   380/400 slots); traversal still descends into them so useful
     *   descendants are promoted. A useless ancestor is
     *   skipped and its useful descendants are promoted to the nearest
     *   useful ancestor, so parent context survives without the junk.
     * - Children are visited interactive-first (editable > focused >
     *   clickable > labelled > rest), so if the cap still bites, what
     *   survives is what an agent can act on.
     * - [query] filters to nodes whose text/desc/id/class contains it
     *   (plus their useful ancestors as context), for targeted lookup
     *   instead of re-pulling the whole tree.
     */
    /** Dump outcome; Err distinguishes *why* there is no tree. */
    sealed class Dump {
        data class Ok(val json: JSONObject) : Dump()
        data class Err(val code: String, val message: String) : Dump()
    }

    /**
     * Node tree for the main display (displayId < 0, active window)
     * or for a virtual display (3.2.3 host_vscreen_dump). Bounds
     * then are virtual-screen pixels, directly tappable via
     * host_vscreen_tap.
     *
     * 3.3.2 root-cause fix (device-measured): getWindows() only
     * returns the *default* display's windows, so filtering it by
     * a virtual displayId was always empty. Cross-display windows
     * come from getWindowsOnAllDisplays() (API 30+, SparseArray
     * keyed by displayId). Failures are distinguished: no window
     * on that display at all vs windows present but none is an
     * application window vs application window present but its
     * root is null — the caller reports each honestly + see.
     */
    fun dump(
        maxNodes: Int = 400,
        maxDepth: Int = 32,
        query: String? = null,
        displayId: Int = -1,
        screenWidth: Int = 0,
        screenHeight: Int = 0,
    ): Dump {
        val root = if (displayId < 0) {
            rootInActiveWindow ?: return Dump.Err(
                "DUMP_ROOT_NULL",
                "主屏活动窗口的 root 为 null（锁屏、窗口切换中或内容不可见）；" +
                    "稍后重试，或退回截图看图。",
            )
        } else {
            if (Build.VERSION.SDK_INT < 30) return Dump.Err(
                "UNSUPPORTED",
                "虚拟屏控件树需要 Android 11（API 30）以上的 " +
                    "getWindowsOnAllDisplays，当前 API ${Build.VERSION.SDK_INT}；" +
                    "退回 host_vscreen_see 看图取点。",
            )
            val candidates = try {
                windowsOnAllDisplays.get(displayId) ?: emptyList()
            } catch (e: Exception) {
                return Dump.Err(
                    "DUMP_FAILED",
                    "getWindowsOnAllDisplays 读取失败（displayId=$displayId）：" +
                        "${e.message}；退回 host_vscreen_see 看图取点。",
                )
            }
            if (candidates.isEmpty()) return Dump.Err(
                "DUMP_NO_WINDOW",
                "无障碍在虚拟屏（displayId=$displayId）上看不到任何窗口：" +
                    "应用可能还没启动到该屏，或窗口尚未就绪；" +
                    "先 host_vscreen_launch 并等画面出现，再读控件树，" +
                    "或退回 host_vscreen_see 看图取点。",
            )
            // Application window first (3.2.4): focused-first
            // picked the IME window on the vscreen, so dump
            // returned the keyboard instead of the app. IME and
            // system windows are never the dump target.
            val appWindows = candidates
                .filter {
                    it.type ==
                        android.view.accessibility.AccessibilityWindowInfo.TYPE_APPLICATION
                }
                .sortedWith(
                    compareByDescending<android.view.accessibility.AccessibilityWindowInfo> { it.isFocused }
                        .thenByDescending { it.isActive },
                )
            if (appWindows.isEmpty()) return Dump.Err(
                "DUMP_NO_APP_WINDOW",
                "虚拟屏（displayId=$displayId）上有 ${candidates.size} 个窗口，" +
                    "但没有应用窗口（只有输入法/系统窗口）；" +
                    "先在虚拟屏启动应用再读控件树，或退回 host_vscreen_see。",
            )
            appWindows.firstNotNullOfOrNull { it.root } ?: return Dump.Err(
                "DUMP_ROOT_NULL",
                "虚拟屏（displayId=$displayId）应用窗口在，但 root 为 null" +
                    "（窗口切换中或内容暂不可见）；稍后重试一次，" +
                    "仍不行退回 host_vscreen_see 看图取点。",
            )
        }
        val cap = maxNodes.coerceIn(1, 2000)
        val rootBounds = Rect()
        root.getBoundsInScreen(rootBounds)
        val metrics = resources.displayMetrics
        val screen = if (displayId >= 0 && screenWidth > 0 && screenHeight > 0) {
            Rect(0, 0, screenWidth, screenHeight)
        } else {
            Rect(0, 0, metrics.widthPixels, metrics.heightPixels)
        }
        var traversed = 0
        var output = 0
        var droppedZeroArea = 0
        var droppedInvisible = 0
        var truncated = false
        val needle = query?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }

        fun boundsOf(node: AccessibilityNodeInfo): Rect {
            val bounds = Rect()
            node.getBoundsInScreen(bounds)
            return bounds
        }
        fun labelOf(node: AccessibilityNodeInfo): String = listOfNotNull(
            node.text?.toString(),
            node.contentDescription?.toString(),
            node.viewIdResourceName,
            node.className?.toString(),
        ).joinToString(" ")
        fun useful(node: AccessibilityNodeInfo, bounds: Rect): Boolean =
            node.isVisibleToUser && bounds.width() > 0 &&
                bounds.height() > 0 && Rect.intersects(bounds, screen)
        fun priority(node: AccessibilityNodeInfo): Int = when {
            node.isEditable -> 0
            node.isFocused -> 1
            node.isClickable -> 2
            !node.text.isNullOrEmpty() || !node.contentDescription.isNullOrEmpty() -> 3
            else -> 4
        }
        fun matches(node: AccessibilityNodeInfo): Boolean =
            needle == null || labelOf(node).lowercase().contains(needle)

        // Returns the JSON for this node (with promoted descendants),
        // or null when neither it nor any descendant is worth output.
        fun nodeJson(node: AccessibilityNodeInfo, depth: Int, isRoot: Boolean): JSONObject? {
            traversed++
            if (traversed > 20000) {
                truncated = true
                return null
            }
            val bounds = boundsOf(node)
            val zeroArea = bounds.width() <= 0 || bounds.height() <= 0
            val isUseful = isRoot || useful(node, bounds)
            if (!isUseful) {
                if (zeroArea) droppedZeroArea++ else droppedInvisible++
            }
            val selfMatches = matches(node)
            // Query mode: a non-matching useful node is only context
            // for matching descendants, never output on its own.
            val emitSelf = isUseful && (needle == null || selfMatches || isRoot)
            var self: JSONObject? = null
            if (emitSelf) {
                if (output >= cap) {
                    truncated = true
                    return null
                }
                output++
                self = JSONObject()
                    .put("class", node.className?.toString()?.substringAfterLast('.') ?: "")
                    .put("package", node.packageName?.toString() ?: "")
                    .put(
                        "bounds",
                        JSONArray(listOf(bounds.left, bounds.top, bounds.right, bounds.bottom)),
                    )
                    .put("clickable", node.isClickable)
                    .put("editable", node.isEditable)
                    .put("focused", node.isFocused)
                    .put("enabled", node.isEnabled)
                    .put("visible", node.isVisibleToUser)
                node.text?.toString()?.takeIf { it.isNotEmpty() }
                    ?.let { self.put("text", it.take(300)) }
                node.contentDescription?.toString()?.takeIf { it.isNotEmpty() }
                    ?.let { self.put("desc", it.take(300)) }
                node.viewIdResourceName?.let { self.put("id", it) }
            }
            val children = JSONArray()
            if (depth < maxDepth && node.childCount > 0) {
                val kids = (0 until node.childCount)
                    .mapNotNull { node.getChild(it) }
                    .sortedBy { priority(it) }
                for (child in kids) {
                    if (output >= cap) {
                        truncated = true
                        break
                    }
                    nodeJson(child, depth + 1, false)?.let { promoted ->
                        if (promoted.optString("class") == "promoted") {
                            val inner = promoted.optJSONArray("children")
                            if (inner != null) for (i in 0 until inner.length())
                                children.put(inner.getJSONObject(i))
                        } else children.put(promoted)
                    }
                }
            } else if (node.childCount > 0) {
                truncated = true
            }
            if (self == null) {
                // Promote: one child replaces this node, several are
                // wrapped only if a parent slot exists; the caller
                // collects arrays via the synthetic wrapper below.
                return when {
                    children.length() == 0 -> null
                    children.length() == 1 -> children.getJSONObject(0)
                    else -> JSONObject()
                        .put("class", "promoted")
                        .put("children", children)
                }
            }
            if (children.length() > 0) self.put("children", children)
            return self
        }

        val tree = nodeJson(root, 0, true) ?: JSONObject()
        return Dump.Ok(JSONObject()
            .put("package", root.packageName?.toString() ?: "")
            .put("displayId", displayId)
            .put(
                "source",
                if (displayId >= 0) "accessibility-all-displays" else "accessibility",
            )
            .put("nodeCount", output)
            .put("outputNodes", output)
            .put("traversedNodes", traversed)
            .put("droppedZeroArea", droppedZeroArea)
            .put("droppedInvisible", droppedInvisible)
            .put("maxNodes", cap)
            .put("truncated", truncated)
            .put(
                "screen",
                JSONObject()
                    .put("width", screen.width())
                    .put("height", screen.height())
                    .put(
                        "coordinateSpace",
                        if (displayId >= 0) {
                            "bounds 为虚拟屏像素坐标，可直接 host_vscreen_tap 点中心；" +
                                "与 host_vscreen_see 缩放图坐标不同，勿混用。"
                        } else {
                            "bounds 与 host_click/host_swipe 同为屏幕像素坐标；" +
                                "截图可能被缩放，勿直接用截图像素取点。"
                        },
                    ),
            )
            .apply { if (needle != null) put("query", query) }
            .put("tree", tree))
    }

    companion object {
        @Volatile var instance: HostAccessibilityService? = null
            private set

        val connected: Boolean get() = instance != null
    }
}

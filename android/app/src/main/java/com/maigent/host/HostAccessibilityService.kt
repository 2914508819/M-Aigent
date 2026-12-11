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
        data class Ok(val jpegBase64: String, val width: Int, val height: Int) : Shot()
        data class Err(val code: String, val message: String) : Shot()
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
                                val scaled = if (software.width > maxWidth) {
                                    val h = software.height * maxWidth / software.width
                                    Bitmap.createScaledBitmap(software, maxWidth, h, true)
                                        .also { software.recycle() }
                                } else software
                                val out = ByteArrayOutputStream()
                                scaled.compress(Bitmap.CompressFormat.JPEG, 70, out)
                                result = Shot.Ok(
                                    Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP),
                                    scaled.width, scaled.height,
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

    /** Tap the first node whose text/description contains [text]. */
    fun tapByText(text: String): String? {
        val root = rootInActiveWindow ?: return "读不到当前窗口（无障碍未连接或窗口不可见）。"
        val node = findByText(root, text) ?: return "当前界面找不到包含「$text」的控件，先 host_ui_dump 观察。"
        val bounds = Rect()
        node.getBoundsInScreen(bounds)
        if (bounds.isEmpty) return "控件「$text」没有可见区域。"
        return tap(bounds.exactCenterX(), bounds.exactCenterY())
    }

    private fun findByText(node: AccessibilityNodeInfo, text: String): AccessibilityNodeInfo? {
        val label = listOfNotNull(node.text?.toString(), node.contentDescription?.toString())
            .joinToString(" ")
        if (label.contains(text)) return node
        for (i in 0 until node.childCount) {
            val child = node.getChild(i) ?: continue
            findByText(child, text)?.let { return it }
        }
        return null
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

    fun dump(maxNodes: Int = 400, maxDepth: Int = 24): JSONObject? {
        val root = rootInActiveWindow ?: return null
        var count = 0
        fun nodeJson(node: AccessibilityNodeInfo, depth: Int): JSONObject {
            count++
            val bounds = Rect()
            node.getBoundsInScreen(bounds)
            val obj = JSONObject()
                .put("class", node.className?.toString()?.substringAfterLast('.') ?: "")
                .put("package", node.packageName?.toString() ?: "")
                .put("bounds", JSONArray(listOf(bounds.left, bounds.top, bounds.right, bounds.bottom)))
                .put("clickable", node.isClickable)
                .put("editable", node.isEditable)
                .put("focused", node.isFocused)
                .put("enabled", node.isEnabled)
                .put("visible", node.isVisibleToUser)
            node.text?.toString()?.takeIf { it.isNotEmpty() }?.let { obj.put("text", it.take(300)) }
            node.contentDescription?.toString()?.takeIf { it.isNotEmpty() }
                ?.let { obj.put("desc", it.take(300)) }
            node.viewIdResourceName?.let { obj.put("id", it) }
            if (depth < maxDepth && count < maxNodes && node.childCount > 0) {
                val children = JSONArray()
                for (i in 0 until node.childCount) {
                    if (count >= maxNodes) break
                    val child = node.getChild(i) ?: continue
                    children.put(nodeJson(child, depth + 1))
                }
                if (children.length() > 0) obj.put("children", children)
            }
            return obj
        }
        val tree = nodeJson(root, 0)
        return JSONObject()
            .put("package", root.packageName?.toString() ?: "")
            .put("nodeCount", count)
            .put("truncated", count >= maxNodes)
            .put("tree", tree)
    }

    companion object {
        @Volatile var instance: HostAccessibilityService? = null
            private set

        val connected: Boolean get() = instance != null
    }
}

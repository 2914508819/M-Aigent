package com.maigent.host

import android.app.ActivityOptions
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.Image
import android.media.ImageReader
import android.net.LocalServerSocket
import android.net.LocalSocket
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.util.Base64
import android.os.SystemClock
import android.view.InputDevice
import android.view.KeyCharacterMap
import android.view.KeyEvent
import android.view.MotionEvent
import org.json.JSONObject
import java.io.BufferedReader
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStreamReader
import java.util.concurrent.TimeUnit
import kotlin.system.exitProcess

/**
 * Virtual-screen daemon (3.2.0): runs as a root process launched by
 * the host through the resident su channel:
 *   CLASSPATH=<host apk> app_process /system/bin \
 *       com.maigent.host.VScreenDaemon <token-file>
 *
 * Why a root process at all: a normal app's createVirtualDisplay
 * can only host its own content — launching third-party apps onto
 * it is refused and input cannot be injected. As uid=0 this
 * process can create a public virtual display, launch apps onto
 * it, read frames from an ImageReader surface and inject input
 * (`input -d <displayId>`). The host app stays a thin client
 * (VScreenEngine) over an abstract-namespace local socket guarded
 * by a token only the host knows; nothing listens on the network.
 *
 * The ADB/Shizuku rung cannot substitute: in this codebase it is
 * detection-only (Privilege.rungs reports granted=false always,
 * no Shizuku API library is linked), and even bound, shell uid
 * would still need a privileged process exactly like this one —
 * root already supersedes it (3.1.5).
 */
object VScreenDaemon {
    const val SOCKET_NAME = "maigent.vscreen"
    private const val IDLE_EXIT_MS = 30 * 60 * 1000L

    // DisplayManager VIRTUAL_DISPLAY_FLAG_* values. Several are
    // hidden constants, so resolve each by reflection from
    // DisplayManager and fall back to the known literal when the
    // field is absent on this Android version (3.3.1, aligning
    // with the DSHA virtual-display handbook's flag set — idea
    // only, own implementation). Tried richest first, falling
    // back to the device-proven 2369 tier and then plain PUBLIC;
    // the flags that actually worked, plus why richer tiers were
    // refused, are reported in status so a HyperOS refusal is
    // diagnosable from the tool result alone.
    private fun flagConstant(name: String, fallback: Int): Int = try {
        DisplayManager::class.java.getField(name).getInt(null)
    } catch (_: Exception) {
        fallback
    }

    private val FLAG_PUBLIC by lazy {
        flagConstant("VIRTUAL_DISPLAY_FLAG_PUBLIC", 1 shl 0)
    }
    private val FLAG_OWN_CONTENT_ONLY by lazy {
        flagConstant("VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY", 1 shl 3)
    }
    private val FLAG_SUPPORTS_TOUCH by lazy {
        flagConstant("VIRTUAL_DISPLAY_FLAG_SUPPORTS_TOUCH", 1 shl 6)
    }
    private val FLAG_DESTROY_CONTENT_ON_REMOVAL by lazy {
        flagConstant("VIRTUAL_DISPLAY_FLAG_DESTROY_CONTENT_ON_REMOVAL", 1 shl 8)
    }
    private val FLAG_SHOULD_SHOW_SYSTEM_DECORATIONS by lazy {
        flagConstant("VIRTUAL_DISPLAY_FLAG_SHOULD_SHOW_SYSTEM_DECORATIONS", 1 shl 9)
    }
    private val FLAG_TRUSTED by lazy {
        flagConstant("VIRTUAL_DISPLAY_FLAG_TRUSTED", 1 shl 10)
    }
    private val FLAG_OWN_DISPLAY_GROUP by lazy {
        flagConstant("VIRTUAL_DISPLAY_FLAG_OWN_DISPLAY_GROUP", 1 shl 11)
    }
    private val FLAG_ALWAYS_UNLOCKED by lazy {
        flagConstant("VIRTUAL_DISPLAY_FLAG_ALWAYS_UNLOCKED", 1 shl 12)
    }
    // Android 14+ focus isolation (3.3.0): OWN_FOCUS gives the
    // vscreen its own focus, STEAL_TOP_FOCUS_DISABLED stops it
    // clearing the main display's focused window. Without the
    // pair, tapping the vscreen stole the single system IME
    // connection from the main screen mid-typing (evidence
    // 2026-12-23: HIDE_SOFT_INPUT from display 17, typed text
    // landing in the vscreen calculator).
    private val FLAG_OWN_FOCUS by lazy {
        flagConstant("VIRTUAL_DISPLAY_FLAG_OWN_FOCUS", 1 shl 14)
    }
    private val FLAG_STEAL_TOP_FOCUS_DISABLED by lazy {
        flagConstant("VIRTUAL_DISPLAY_FLAG_STEAL_TOP_FOCUS_DISABLED", 1 shl 16)
    }

    // Ladder (3.3.1): handbook-aligned set first — PUBLIC |
    // OWN_CONTENT_ONLY | DECORATIONS | TRUSTED | OWN_FOCUS |
    // STEAL_TOP_FOCUS_DISABLED | ALWAYS_UNLOCKED |
    // OWN_DISPLAY_GROUP — without the SECURE /
    // CAN_SHOW_WITH_INSECURE_KEYGUARD extras the 3.3.0 richest
    // tier carried (suspects in that tier's on-device refusal:
    // flags landed on 2369). Then drop one isolation feature at
    // a time; the 2369 tier (PUBLIC | OWN_DISPLAY_GROUP |
    // SUPPORTS_TOUCH | DESTROY_CONTENT_ON_REMOVAL) is the
    // known-good floor from the real device.
    private val FLAG_ATTEMPTS: List<Int> by lazy {
        val handbook = FLAG_PUBLIC or FLAG_OWN_CONTENT_ONLY or
            FLAG_SHOULD_SHOW_SYSTEM_DECORATIONS or FLAG_TRUSTED or
            FLAG_OWN_FOCUS or FLAG_STEAL_TOP_FOCUS_DISABLED or
            FLAG_ALWAYS_UNLOCKED or FLAG_OWN_DISPLAY_GROUP
        listOf(
            handbook,
            handbook and FLAG_STEAL_TOP_FOCUS_DISABLED.inv(),
            handbook and FLAG_OWN_FOCUS.inv() and
                FLAG_STEAL_TOP_FOCUS_DISABLED.inv(),
            FLAG_PUBLIC or FLAG_OWN_CONTENT_ONLY or
                FLAG_SHOULD_SHOW_SYSTEM_DECORATIONS or FLAG_TRUSTED or
                FLAG_OWN_FOCUS or FLAG_STEAL_TOP_FOCUS_DISABLED,
            FLAG_PUBLIC or FLAG_OWN_CONTENT_ONLY or FLAG_TRUSTED or
                FLAG_OWN_DISPLAY_GROUP or FLAG_ALWAYS_UNLOCKED,
            FLAG_PUBLIC or FLAG_OWN_DISPLAY_GROUP or FLAG_SUPPORTS_TOUCH or
                FLAG_DESTROY_CONTENT_ON_REMOVAL,
            FLAG_PUBLIC or FLAG_SUPPORTS_TOUCH,
            FLAG_PUBLIC,
        ).distinct()
    }

    private lateinit var token: String
    private lateinit var context: Context
    private val lock = Any()
    @Volatile private var lastActivityAt = System.currentTimeMillis()

    private var display: VirtualDisplay? = null
    private var reader: ImageReader? = null
    private var displayId = -1
    private var width = 0
    private var height = 0
    private var dpi = 0
    private var flagsUsed = 0
    @Volatile private var flagErrors = ""
    private var lastLaunchedPackage = ""
    @Volatile private var imePolicy = "unset"
    @Volatile private var lastInputRoute = ""
    @Volatile private var latestFrame: Bitmap? = null
    @Volatile private var frameAt = 0L

    @JvmStatic
    fun main(args: Array<String>) {
        val tokenFile = args.getOrNull(0)
        token = try {
            File(tokenFile ?: "").readText().trim()
        } catch (e: Exception) {
            System.err.println("vscreen daemon: cannot read token file: ${e.message}")
            exitProcess(2)
        }
        if (token.isEmpty()) {
            System.err.println("vscreen daemon: empty token")
            exitProcess(2)
        }
        Looper.prepareMainLooper()
        context = systemContext() ?: run {
            System.err.println("vscreen daemon: no system context")
            exitProcess(3)
        }
        val server = try {
            LocalServerSocket(SOCKET_NAME)
        } catch (e: Exception) {
            // Abstract socket already bound: another daemon instance
            // owns it (single-instance rule); exit quietly.
            System.err.println("vscreen daemon: socket bind failed: ${e.message}")
            exitProcess(4)
        }
        Thread({ serve(server) }, "vscreen-server").apply { isDaemon = true }.start()
        Thread({
            while (true) {
                Thread.sleep(60_000)
                if (System.currentTimeMillis() - lastActivityAt > IDLE_EXIT_MS) {
                    synchronized(lock) { releaseLocked() }
                    exitProcess(0)
                }
            }
        }, "vscreen-idle").apply { isDaemon = true }.start()
        println("vscreen daemon ready pid=${Process.myPid()} uid=${Process.myUid()}")
        Looper.loop()
    }

    private fun systemContext(): Context? = try {
        val activityThread = Class.forName("android.app.ActivityThread")
        val thread = activityThread.getMethod("systemMain").invoke(null)
        activityThread.getMethod("getSystemContext").invoke(thread) as Context
    } catch (e: Exception) {
        System.err.println("vscreen daemon: systemMain failed: $e")
        null
    }

    private fun serve(server: LocalServerSocket) {
        while (true) {
            val client = try {
                server.accept()
            } catch (_: Exception) {
                return
            }
            Thread { handle(client) }.apply { isDaemon = true }.start()
        }
    }

    private fun handle(client: LocalSocket) {
        client.use { sock ->
            try {
                sock.soTimeout = 30_000
                val reader = BufferedReader(InputStreamReader(sock.inputStream, Charsets.UTF_8))
                val line = reader.readLine() ?: return
                val request = JSONObject(line)
                val response = if (request.optString("token") != token) {
                    fail("UNAUTHORIZED", "虚拟屏 daemon token 不匹配。")
                } else {
                    // Host island probes (3.2.2) must not count as
                    // activity: the 2s visibility poll would keep
                    // the display alive forever and defeat the
                    // idle exit. Only real tool commands refresh.
                    if (request.optJSONObject("args")?.optBoolean("probe", false) != true) {
                        lastActivityAt = System.currentTimeMillis()
                    }
                    dispatch(
                        request.optString("cmd"),
                        request.optJSONObject("args") ?: JSONObject(),
                    )
                }
                val out = sock.outputStream
                out.write((response.toString() + "\n").toByteArray(Charsets.UTF_8))
                out.flush()
                if (request.optString("cmd") == "close" && response.optBoolean("ok")) {
                    Thread {
                        Thread.sleep(200)
                        exitProcess(0)
                    }.apply { isDaemon = true }.start()
                }
            } catch (e: Exception) {
                System.err.println("vscreen daemon: handle failed: $e")
            }
        }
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

    private fun dispatch(cmd: String, args: JSONObject): JSONObject = try {
        when (cmd) {
            "status" -> ok(statusText(), statusValue())
            "create" -> create(args)
            "launch" -> launch(args)
            "see" -> see()
            "tap" -> tap(args)
            "swipe" -> swipe(args)
            "type" -> type(args)
            "key" -> key(args)
            "close" -> {
                synchronized(lock) { releaseLocked() }
                ok("虚拟屏已关闭，daemon 退出", statusValue())
            }
            else -> fail("INVALID_ARGUMENT", "未知虚拟屏命令 $cmd。")
        }
    } catch (e: Exception) {
        fail("VSCREEN_FAILED", "虚拟屏命令 $cmd 失败：${e.javaClass.simpleName}: ${e.message}")
    }

    private fun statusValue(): JSONObject = synchronized(lock) {
        JSONObject()
            .put("daemonRunning", true)
            .put("pid", Process.myPid())
            .put("uid", Process.myUid())
            .put("displayCreated", display != null)
            .put("displayId", displayId)
            .put("width", width)
            .put("height", height)
            .put("dpi", dpi)
            .put("flags", flagsUsed)
            .put("flagErrors", flagErrors)
            .put("lastLaunchedPackage", lastLaunchedPackage)
            .put("imePolicy", imePolicy)
            .put("lastInputRoute", lastInputRoute)
            .put("frameReady", latestFrame != null)
            .put("frameAt", frameAt)
    }

    private fun statusText(): String = synchronized(lock) {
        if (display == null) "虚拟屏 daemon 运行中，虚拟屏未创建"
        else "虚拟屏运行中：displayId=$displayId ${width}x$height@$dpi" +
            if (lastLaunchedPackage.isNotEmpty()) "，最近启动 $lastLaunchedPackage" else ""
    }

    private fun releaseLocked() {
        try { display?.release() } catch (_: Exception) {}
        try { reader?.close() } catch (_: Exception) {}
        display = null
        reader = null
        displayId = -1
        width = 0
        height = 0
        dpi = 0
        flagsUsed = 0
        flagErrors = ""
        lastLaunchedPackage = ""
        imePolicy = "unset"
        latestFrame?.recycle()
        latestFrame = null
        frameAt = 0
    }

    /**
     * Default geometry follows the physical screen (3.3.1):
     * `wm size` Physical size, and `wm density` with Override
     * density preferred over Physical — when the user changed
     * display scaling, the physical density makes vscreen UI
     * scale wrong and taps land offset. Explicit args win;
     * probe failure falls back to 1080x1920@420.
     */
    private fun probeGeometry(): Triple<Int, Int, Int> {
        var w = 1080
        var h = 1920
        var dpi = 420
        val size = runShell(listOf("wm", "size"), 5_000).output
        Regex("""Physical size:\s*(\d+)x(\d+)""").find(size)?.let {
            w = it.groupValues[1].toInt()
            h = it.groupValues[2].toInt()
        }
        val density = runShell(listOf("wm", "density"), 5_000).output
        val override = Regex("""Override density:\s*(\d+)""").find(density)
        val physical = Regex("""Physical density:\s*(\d+)""").find(density)
        (override ?: physical)?.let { dpi = it.groupValues[1].toInt() }
        return Triple(w, h, dpi)
    }

    private fun create(args: JSONObject): JSONObject {
        val probed = if (!args.has("width") || !args.has("height") ||
            !args.has("dpi")
        ) probeGeometry() else null
        val wantWidth = args.optInt("width", probed?.first ?: 1080)
            .coerceIn(320, 2160)
        val wantHeight = args.optInt("height", probed?.second ?: 1920)
            .coerceIn(320, 3840)
        val wantDpi = args.optInt("dpi", probed?.third ?: 420)
            .coerceIn(120, 640)
        synchronized(lock) {
            if (display != null && width == wantWidth && height == wantHeight && dpi == wantDpi) {
                return ok("虚拟屏已存在：displayId=$displayId ${width}x$height@$dpi", statusValue())
            }
            releaseLocked()
            val manager = context.getSystemService(DisplayManager::class.java)
                ?: return fail("VSCREEN_FAILED", "拿不到 DisplayManager。")
            val errors = mutableListOf<String>()
            for (flags in FLAG_ATTEMPTS) {
                val imageReader = ImageReader.newInstance(
                    wantWidth, wantHeight, PixelFormat.RGBA_8888, 2,
                )
                imageReader.setOnImageAvailableListener(
                    { r -> onFrame(r) }, Handler(Looper.getMainLooper()),
                )
                try {
                    val created = manager.createVirtualDisplay(
                        "M-Aigent 虚拟屏", wantWidth, wantHeight, wantDpi,
                        imageReader.surface, flags,
                        object : VirtualDisplay.Callback() {},
                        Handler(Looper.getMainLooper()),
                    ) ?: throw IllegalStateException("createVirtualDisplay 返回 null")
                    display = created
                    reader = imageReader
                    displayId = created.display.displayId
                    width = wantWidth
                    height = wantHeight
                    dpi = wantDpi
                    flagsUsed = flags
                    flagErrors = errors.joinToString("；")
                    applyImePolicyLocked()
                    return ok(
                        "虚拟屏已创建：displayId=$displayId ${width}x$height@$dpi（flags=$flags）",
                        statusValue(),
                    )
                } catch (e: Exception) {
                    errors += "flags=$flags: ${e.javaClass.simpleName}: ${e.message}"
                    try { imageReader.close() } catch (_: Exception) {}
                }
            }
            return fail(
                "VSCREEN_CREATE_FAILED",
                "创建虚拟屏失败（uid=${Process.myUid()}），各档 flags 均被拒：" +
                    errors.joinToString("；"),
            )
        }
    }

    @Volatile private var lastFrameCopyAt = 0L

    // ImageReader drain (confirmed 3.3.1): every delivered
    // frame is acquired and closed on all paths below —
    // including the throttle drop — so the 2-image buffer never
    // starves and the vscreen picture cannot freeze.
    private fun onFrame(imageReader: ImageReader) {
        val image: Image = try {
            imageReader.acquireLatestImage() ?: return
        } catch (_: Exception) {
            return
        }
        // Throttle the full-frame bitmap copy (3.2.3): during
        // vscreen animation this ran per frame on the daemon main
        // thread and could jank/flash the main screen while the
        // user typed. Drain and drop frames inside 350ms; see /
        // island only ever need the latest still.
        val nowMs = System.currentTimeMillis()
        if (nowMs - lastFrameCopyAt < 350) {
            image.close()
            return
        }
        lastFrameCopyAt = nowMs
        try {
            val plane = image.planes[0]
            val buffer = plane.buffer
            val pixelStride = plane.pixelStride
            val rowStride = plane.rowStride
            val paddedWidth = rowStride / pixelStride
            val bitmap = Bitmap.createBitmap(paddedWidth, image.height, Bitmap.Config.ARGB_8888)
            buffer.rewind()
            bitmap.copyPixelsFromBuffer(buffer)
            val cropped = if (paddedWidth == image.width) bitmap
            else Bitmap.createBitmap(bitmap, 0, 0, image.width, image.height)
                .also { bitmap.recycle() }
            val old = latestFrame
            latestFrame = cropped
            frameAt = System.currentTimeMillis()
            if (old !== cropped) old?.recycle()
        } catch (_: Exception) {
        } finally {
            image.close()
        }
    }


    /**
     * Display IME policy (3.3.1). Without one, tapping the
     * vscreen moved input focus there and the user's main-screen
     * IME committed its composing text into the vscreen app
     * (calculator polluted with fragments) while interrupting
     * main-screen typing (device evidence 2026-12-23).
     *
     * LOCAL (0) vs HIDE (2) trade-off: LOCAL keeps the IME
     * window on the vscreen itself — right when the display has
     * OWN_FOCUS + its own display group, so its focus/IME target
     * is independent and the main screen is untouched (the DSHA
     * handbook's proven combination on this device class), and
     * vscreen apps can still raise a keyboard. HIDE forbids an
     * IME connection for the display at all — the platform
     * equivalent of a dummy IME (the system runs a single IME,
     * so a literal fake IME would take the main keyboard too) —
     * stronger main-screen protection, but no vscreen keyboard.
     * Agent text goes through injection/clipboard either way.
     * So: OWN_FOCUS tier -> LOCAL; degraded flags without
     * OWN_FOCUS -> HIDE, because there focus is shared and
     * protecting main-screen typing wins.
     *
     * Route: WindowManagerGlobal.getWindowManagerService()
     * first (handbook route), then IWindowManager via
     * ServiceManager, then the WindowManager service, then the
     * shell cmd. setDisplayImePolicy lives on IWindowManager —
     * reflecting it on InputMethodManager guaranteed
     * NoSuchMethodException (device, 2026-12-23). Invoke through
     * the interface class, not the proxy's class. Verify by
     * readback where possible; report in status, never assume.
     */
    private fun applyImePolicyLocked() {
        if (displayId < 0) return
        val ownFocus = flagsUsed and FLAG_OWN_FOCUS != 0
        val policy = if (ownFocus) 0 else 2
        val label = if (ownFocus) "local" else "hide"
        val errors = mutableListOf<String>()

        fun tryWindowManager(name: String, wm: Any): Boolean {
            val iface = Class.forName("android.view.IWindowManager")
            iface.getMethod(
                "setDisplayImePolicy",
                Int::class.javaPrimitiveType, Int::class.javaPrimitiveType,
            ).invoke(wm, displayId, policy)
            val readback = iface.getMethod(
                "getDisplayImePolicy", Int::class.javaPrimitiveType,
            ).invoke(wm, displayId) as? Int
            if (readback == policy) {
                imePolicy = "$label($name)"
                return true
            }
            errors += "$name:readback=$readback"
            return false
        }

        // 1. WindowManagerGlobal.getWindowManagerService().
        try {
            val global = Class.forName("android.view.WindowManagerGlobal")
            val wm = global.getMethod("getWindowManagerService").invoke(null)
            if (wm != null && tryWindowManager("windowmanagerglobal", wm)) return
            if (wm == null) errors += "windowmanagerglobal:null"
        } catch (e: Exception) {
            errors += "windowmanagerglobal:${rootCauseName(e)}"
        }

        // 2. IWindowManager binder straight from ServiceManager.
        try {
            val sm = Class.forName("android.os.ServiceManager")
            val binder = sm.getMethod("getService", String::class.java)
                .invoke(null, "window")
            val stub = Class.forName("android.view.IWindowManager\$Stub")
            val wm = stub.getMethod("asInterface", android.os.IBinder::class.java)
                .invoke(null, binder)
            if (wm != null && tryWindowManager("iwindowmanager", wm)) return
            if (wm == null) errors += "iwindowmanager:null"
        } catch (e: Exception) {
            errors += "iwindowmanager:${rootCauseName(e)}"
        }

        // 3. WindowManager system service reflection.
        try {
            val wm = context.getSystemService(Context.WINDOW_SERVICE)
            wm.javaClass.getMethod(
                "setDisplayImePolicy",
                Int::class.javaPrimitiveType, Int::class.javaPrimitiveType,
            ).invoke(wm, displayId, policy)
            val readback = wm.javaClass.getMethod(
                "getDisplayImePolicy", Int::class.javaPrimitiveType,
            ).invoke(wm, displayId) as? Int
            if (readback == policy) {
                imePolicy = "$label(windowmanager)"
                return
            }
            errors += "windowmanager:readback=$readback"
        } catch (e: Exception) {
            errors += "windowmanager:${rootCauseName(e)}"
        }

        // 4. Shell cmd (no readback available; label unverified).
        val shell = runShell(
            listOf("cmd", "input_method", "set-display-ime-policy",
                displayId.toString(), policy.toString()),
            5_000,
        )
        if (shell.exitCode == 0 && !shell.output.contains("Unknown", true) &&
            !shell.output.contains("Exception", true)
        ) {
            imePolicy = "$label(shell,unverified)"
            return
        }
        errors += "shell:exit=${shell.exitCode}"
        imePolicy = "failed:" + errors.joinToString(",")
    }

    private fun rootCauseName(e: Exception): String {
        var cause: Throwable = e
        while (cause.cause != null && cause.cause !== cause) {
            cause = cause.cause!!
        }
        return cause.javaClass.simpleName
    }

    /**
     * Inject an input event straight through InputManager with
     * the vscreen displayId (3.2.4), instead of spawning the
     * shell `input` process per tap — fewer moving parts, no
     * shell focus side effects. Hidden API from a root system
     * context; any refusal falls back to `input -d` in callers.
     */
    private fun injectEvent(event: android.view.InputEvent): Boolean = try {
        val cls = Class.forName("android.hardware.input.InputManager")
        val manager = cls.getMethod("getInstance").invoke(null)
        val ok = cls.getMethod(
            "injectInputEvent",
            android.view.InputEvent::class.java,
            Int::class.javaPrimitiveType,
        ).invoke(manager, event, 0) as? Boolean // INJECT_INPUT_EVENT_MODE_ASYNC
        ok == true
    } catch (_: Exception) {
        false
    }

    private fun setEventDisplay(event: android.view.InputEvent, id: Int) {
        try {
            event.javaClass.getMethod(
                "setDisplayId", Int::class.javaPrimitiveType,
            ).invoke(event, id)
        } catch (_: Exception) { /* shell fallback covers refusal */ }
    }

    private fun injectTap(x: Int, y: Int): Boolean {
        val id = synchronized(lock) { displayId }
        val now = SystemClock.uptimeMillis()
        val down = MotionEvent.obtain(now, now, MotionEvent.ACTION_DOWN,
            x.toFloat(), y.toFloat(), 0)
        val up = MotionEvent.obtain(now, now + 60, MotionEvent.ACTION_UP,
            x.toFloat(), y.toFloat(), 0)
        return try {
            for (event in listOf(down, up)) {
                event.source = InputDevice.SOURCE_TOUCHSCREEN
                setEventDisplay(event, id)
            }
            injectEvent(down) && injectEvent(up)
        } finally {
            down.recycle(); up.recycle()
        }
    }

    private fun injectSwipe(x1: Int, y1: Int, x2: Int, y2: Int, ms: Long): Boolean {
        val id = synchronized(lock) { displayId }
        val steps = 12
        val start = SystemClock.uptimeMillis()
        var okAll = true
        for (i in 0..steps) {
            val t = i.toFloat() / steps
            val action = when (i) {
                0 -> MotionEvent.ACTION_DOWN
                steps -> MotionEvent.ACTION_UP
                else -> MotionEvent.ACTION_MOVE
            }
            val event = MotionEvent.obtain(
                start, start + (ms * t).toLong(), action,
                x1 + (x2 - x1) * t, y1 + (y2 - y1) * t, 0,
            )
            try {
                event.source = InputDevice.SOURCE_TOUCHSCREEN
                setEventDisplay(event, id)
                if (!injectEvent(event)) okAll = false
            } finally {
                event.recycle()
            }
            if (i in 1 until steps) Thread.sleep((ms / steps).coerceAtLeast(1))
        }
        return okAll
    }

    private fun injectKey(code: Int, metaState: Int = 0): Boolean {
        val id = synchronized(lock) { displayId }
        val now = SystemClock.uptimeMillis()
        var okAll = true
        for (action in listOf(KeyEvent.ACTION_DOWN, KeyEvent.ACTION_UP)) {
            val event = KeyEvent(now, now, action, code, 0, metaState)
            event.source = InputDevice.SOURCE_KEYBOARD
            setEventDisplay(event, id)
            if (!injectEvent(event)) okAll = false
        }
        return okAll
    }

    private fun requireDisplay(): String? = synchronized(lock) {
        if (display == null) "虚拟屏未创建：先 host_vscreen_create。" else null
    }

    private fun launch(args: JSONObject): JSONObject {
        requireDisplay()?.let { return fail("VSCREEN_NOT_CREATED", it) }
        val pkg = args.optString("package")
        if (pkg.isEmpty()) return fail("INVALID_ARGUMENT", "launch 需要 package。")
        val activity = args.optString("activity")
        val component: ComponentName = if (activity.isNotEmpty()) {
            ComponentName(pkg, if (activity.startsWith(".")) pkg + activity else activity)
        } else {
            val intent = context.packageManager.getLaunchIntentForPackage(pkg)
                ?: return fail("APP_NOT_FOUND", "找不到可启动的应用 $pkg，先 host_apps 核对包名。")
            intent.component
                ?: return fail("APP_NOT_FOUND", "应用 $pkg 没有启动 Activity。")
        }
        val id = synchronized(lock) { displayId }
        // Primary: `am start --display` as root — the same route
        // shell tooling uses, no hidden-API surface.
        val am = runShell(
            listOf("am", "start", "--display", id.toString(), "-n", component.flattenToString()),
            15_000,
        )
        val amFailed = am.exitCode != 0 || am.output.contains("Error") ||
            am.output.contains("Exception")
        if (!amFailed) {
            synchronized(lock) { lastLaunchedPackage = pkg; applyImePolicyLocked() }
            return ok("已在虚拟屏启动 $pkg（displayId=$id）", statusValue())
        }
        // Fallback: system-context startActivity with launch display.
        return try {
            val intent = Intent(Intent.ACTION_MAIN)
                .setComponent(component)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            val options = ActivityOptions.makeBasic().setLaunchDisplayId(id)
            context.startActivity(intent, options.toBundle())
            synchronized(lock) { lastLaunchedPackage = pkg; applyImePolicyLocked() }
            ok("已在虚拟屏启动 $pkg（displayId=$id，am 失败后走 startActivity）", statusValue())
        } catch (e: Exception) {
            fail(
                "LAUNCH_FAILED",
                "虚拟屏启动 $pkg 失败：am: ${am.output.take(200)}；" +
                    "startActivity: ${e.javaClass.simpleName}: ${e.message}",
            )
        }
    }

    private fun see(): JSONObject {
        requireDisplay()?.let { return fail("VSCREEN_NOT_CREATED", it) }
        val deadline = System.currentTimeMillis() + 3_000
        while (latestFrame == null && System.currentTimeMillis() < deadline) {
            Thread.sleep(100)
        }
        val frame = latestFrame ?: return fail(
            "VSCREEN_NO_FRAME",
            "虚拟屏还没有帧（刚创建或应用未绘制）：稍等再 host_vscreen_see，" +
                "或先 host_vscreen_launch 启动应用。",
        )
        val (w, h, dpiNow, id) = synchronized(lock) { listOf(width, height, dpi, displayId) }
        val bytes = ByteArrayOutputStream()
        // Copy under no lock: onFrame may recycle the previous
        // bitmap, so encode a private copy.
        val copy = try {
            frame.copy(Bitmap.Config.ARGB_8888, false)
        } catch (_: Exception) {
            null
        } ?: return fail("VSCREEN_NO_FRAME", "虚拟屏帧已失效，重试 host_vscreen_see。")
        // Scale to <=720 wide and step quality down to a byte budget:
        // a full 1080x1920 JPEG base64 blew past the tool-output cap
        // and the model never saw the frame (3.2.1). The server now
        // injects value.image as a real vision input; keep it small
        // enough to stay cheap. Coordinates scale back via
        // imageToScreenScaleX/Y.
        val maxWidth = 720
        val scaled = if (copy.width > maxWidth) {
            Bitmap.createScaledBitmap(
                copy, maxWidth,
                (copy.height * maxWidth / copy.width).coerceAtLeast(1), true,
            )
        } else copy
        var quality = 70
        while (true) {
            bytes.reset()
            scaled.compress(Bitmap.CompressFormat.JPEG, quality, bytes)
            if (bytes.size() <= 220 * 1024 || quality <= 35) break
            quality -= 12
        }
        val frameWidth = scaled.width
        val frameHeight = scaled.height
        if (scaled !== copy) scaled.recycle()
        copy.recycle()
        return ok(
            "虚拟屏画面 ${frameWidth}x$frameHeight（原屏 ${w}x$h，截图已作为图片附给模型）；" +
                "图上坐标乘 imageToScreenScaleX/Y 换算为虚拟屏像素再 tap/swipe",
            JSONObject()
                .put("format", "jpeg")
                .put("encoding", "base64")
                .put("width", frameWidth)
                .put("height", frameHeight)
                .put("originalWidth", w)
                .put("originalHeight", h)
                .put("dpi", dpiNow)
                .put("displayId", id)
                .put(
                    "imageToScreenScaleX",
                    if (frameWidth > 0) w.toDouble() / frameWidth else 1.0,
                )
                .put(
                    "imageToScreenScaleY",
                    if (frameHeight > 0) h.toDouble() / frameHeight else 1.0,
                )
                .put("frameAgeMs", System.currentTimeMillis() - frameAt)
                .put("image", Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP)),
        )
    }

    private data class ShellResult(val exitCode: Int, val output: String)

    private fun runShell(command: List<String>, timeoutMs: Long): ShellResult = try {
        val process = ProcessBuilder(command).redirectErrorStream(true).start()
        val output = StringBuilder()
        val readerThread = Thread {
            try {
                process.inputStream.bufferedReader().forEachLine { line ->
                    if (output.length < 8192) output.append(line).append('\n')
                }
            } catch (_: Exception) {
            }
        }.apply { isDaemon = true; start() }
        if (!process.waitFor(timeoutMs, TimeUnit.MILLISECONDS)) {
            process.destroyForcibly()
            ShellResult(-1, "命令超时：${command.joinToString(" ")}")
        } else {
            readerThread.join(1_000)
            ShellResult(process.exitValue(), output.toString().trim())
        }
    } catch (e: Exception) {
        ShellResult(-1, "${e.javaClass.simpleName}: ${e.message}")
    }

    private fun input(args: List<String>, what: String): JSONObject {
        val id = synchronized(lock) { displayId }
        val result = runShell(listOf("input", "-d", id.toString()) + args, 15_000)
        return if (result.exitCode == 0) {
            ok("虚拟屏已$what（displayId=$id）", statusValue())
        } else {
            fail(
                "VSCREEN_INPUT_FAILED",
                "虚拟屏$what 失败（input -d $id 退出码 ${result.exitCode}）：${result.output.take(300)}",
            )
        }
    }

    private fun tap(args: JSONObject): JSONObject {
        requireDisplay()?.let { return fail("VSCREEN_NOT_CREATED", it) }
        if (!args.has("x") || !args.has("y"))
            return fail("INVALID_ARGUMENT", "tap 需要 x+y 坐标（来自最近一次 host_vscreen_see）。")
        val x = args.optInt("x")
        val y = args.optInt("y")
        if (injectTap(x, y)) {
            lastInputRoute = "inject"
            return ok("虚拟屏已点击 ($x,$y)", statusValue())
        }
        lastInputRoute = "shell-input"
        return input(listOf("tap", x.toString(), y.toString()), "点击 ($x,$y)")
    }

    private fun swipe(args: JSONObject): JSONObject {
        requireDisplay()?.let { return fail("VSCREEN_NOT_CREATED", it) }
        if (!args.has("x1") || !args.has("y1") || !args.has("x2") || !args.has("y2"))
            return fail("INVALID_ARGUMENT", "swipe 需要 x1/y1/x2/y2。")
        val ms = args.optLong("ms", 300).coerceIn(50, 3_000)
        if (injectSwipe(args.optInt("x1"), args.optInt("y1"),
                args.optInt("x2"), args.optInt("y2"), ms)) {
            lastInputRoute = "inject"
            return ok("虚拟屏已滑动", statusValue())
        }
        lastInputRoute = "shell-input"
        return input(
            listOf(
                "swipe",
                args.optInt("x1").toString(), args.optInt("y1").toString(),
                args.optInt("x2").toString(), args.optInt("y2").toString(),
                ms.toString(),
            ),
            "滑动",
        )
    }

    private fun type(args: JSONObject): JSONObject {
        requireDisplay()?.let { return fail("VSCREEN_NOT_CREATED", it) }
        val text = args.optString("text")
        if (text.isEmpty()) return fail("INVALID_ARGUMENT", "type 需要 text。")
        val id = synchronized(lock) { displayId }
        // KeyCharacterMap covers ASCII; anything else (Chinese
        // etc.) goes through the clipboard + paste key, which
        // overwrites the user's clipboard — say so in the result.
        val events = try {
            KeyCharacterMap.load(KeyCharacterMap.VIRTUAL_KEYBOARD)
                .getEvents(text.toCharArray())
        } catch (_: Exception) {
            null
        }
        if (events != null && events.isNotEmpty()) {
            for (event in events) {
                if (event.action != KeyEvent.ACTION_DOWN) continue
                // Inject with metaState so shifted symbols land
                // right; shell keyevent drops shift.
                if (injectKey(event.keyCode, event.metaState)) {
                    lastInputRoute = "inject"
                    continue
                }
                lastInputRoute = "shell-input"
                val result = runShell(
                    listOf("input", "-d", id.toString(), "keyevent", event.keyCode.toString()),
                    10_000,
                )
                if (result.exitCode != 0) {
                    return fail(
                        "VSCREEN_INPUT_FAILED",
                        "虚拟屏输入失败（keycode=${event.keyCode}）：${result.output.take(200)}",
                    )
                }
            }
            return ok("虚拟屏已输入文本（${text.length} 字）", statusValue())
        }
        return try {
            val clipboard = context.getSystemService(ClipboardManager::class.java)
                ?: return fail("VSCREEN_INPUT_FAILED", "拿不到剪贴板服务。")
            // Save and restore the user's clipboard (3.2.4):
            // leaving our text behind let later pastes/commits
            // carry fragments into whatever field had focus.
            val previous = try { clipboard.primaryClip } catch (_: Exception) { null }
            clipboard.setPrimaryClip(ClipData.newPlainText("M-Aigent 虚拟屏", text))
            val pasted = injectKey(KeyEvent.KEYCODE_PASTE) ||
                runShell(
                    listOf("input", "-d", id.toString(), "keyevent",
                        KeyEvent.KEYCODE_PASTE.toString()),
                    10_000,
                ).exitCode == 0
            Thread.sleep(300)
            try {
                if (previous != null) clipboard.setPrimaryClip(previous)
                else clipboard.setPrimaryClip(ClipData.newPlainText("", ""))
            } catch (_: Exception) { /* restore is best-effort */ }
            if (pasted) {
                ok("虚拟屏已粘贴输入文本（${text.length} 字，剪贴板已恢复）", statusValue())
            } else {
                fail("VSCREEN_INPUT_FAILED", "虚拟屏粘贴失败")
            }
        } catch (e: Exception) {
            fail("VSCREEN_INPUT_FAILED", "虚拟屏输入失败：${e.javaClass.simpleName}: ${e.message}")
        }
    }

    private fun key(args: JSONObject): JSONObject {
        requireDisplay()?.let { return fail("VSCREEN_NOT_CREATED", it) }
        val name = args.optString("name").lowercase()
        val code = when (name) {
            "back" -> KeyEvent.KEYCODE_BACK
            "home" -> KeyEvent.KEYCODE_HOME
            "recents", "app_switch" -> KeyEvent.KEYCODE_APP_SWITCH
            "enter" -> KeyEvent.KEYCODE_ENTER
            "delete", "backspace" -> KeyEvent.KEYCODE_DEL
            "tab" -> KeyEvent.KEYCODE_TAB
            "escape", "esc" -> KeyEvent.KEYCODE_ESCAPE
            "space" -> KeyEvent.KEYCODE_SPACE
            "menu" -> KeyEvent.KEYCODE_MENU
            "search" -> KeyEvent.KEYCODE_SEARCH
            else -> return fail(
                "INVALID_ARGUMENT",
                "key name 不支持「$name」：back/home/recents/enter/delete/tab/escape/space/menu/search。",
            )
        }
        if (injectKey(code)) {
            lastInputRoute = "inject"
            return ok("虚拟屏已按 $name 键", statusValue())
        }
        lastInputRoute = "shell-input"
        return input(listOf("keyevent", code.toString()), "按 $name 键")
    }
}

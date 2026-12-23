package com.maigent.host

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.LocalSocket
import android.util.Base64
import android.net.LocalSocketAddress
import org.json.JSONObject
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.util.UUID

/**
 * Host-side virtual-screen client (3.2.0). The screen itself lives
 * in VScreenDaemon, a root process launched on demand through the
 * resident su channel (Privilege.rootExec, 3.1.5) — no Shizuku,
 * no wireless debugging, no KernelSU module. This object probes
 * the daemon over its abstract local socket, revives it when dead
 * (same 拉活 pattern as the root shell), and forwards commands.
 * Failures are reported honestly with the daemon log tail so a
 * HyperOS/SELinux refusal is visible in the tool result.
 */
object VScreenEngine {
    private const val LOG_PATH = "/data/local/tmp/maigent-vscreen.log"
    private val COMMANDS = mapOf(
        "host.vscreen.status" to "status",
        "host.vscreen.create" to "create",
        "host.vscreen.launch" to "launch",
        "host.vscreen.see" to "see",
        "host.vscreen.tap" to "tap",
        "host.vscreen.swipe" to "swipe",
        "host.vscreen.type" to "type",
        "host.vscreen.key" to "key",
        "host.vscreen.close" to "close",
    )

    // Watchdog (3.3.3): the daemon used to stay dead after a
    // crash (SIGABRT -> stopped forever) until the next tool
    // call happened to revive it, and the crash log never
    // reached status. Now: while a display is expected alive, a
    // probe thread watches the daemon; an unexpected death
    // inside the activity window revives the daemon (the display
    // itself is gone — that is reported, not faked), records
    // the crash log tail, and status carries both. Idle exit
    // (30 min without real commands) is respected: past the
    // window the watchdog stands down instead of fighting it.
    @Volatile private var expectedDisplay = false
    @Volatile private var lastRealCommandAt = 0L
    @Volatile private var watchdogRunning = false
    @Volatile private var restartCount = 0
    @Volatile private var lastCrashAt = 0L
    @Volatile private var lastCrashLog = ""
    private const val WATCHDOG_WINDOW_MS = 25 * 60 * 1000L

    private fun watchdogValue(): JSONObject = JSONObject()
        .put("restartCount", restartCount)
        .put("lastCrashAt", lastCrashAt)
        .put("lastCrashLog", lastCrashLog)

    private fun noteStatus(status: JSONObject?) {
        val value = status?.optJSONObject("value") ?: return
        if (value.has("displayCreated"))
            expectedDisplay = value.optBoolean("displayCreated")
    }

    private fun startWatchdog(context: Context) {
        if (watchdogRunning) return
        watchdogRunning = true
        val appContext = context.applicationContext
        Thread({
            try {
                while (expectedDisplay) {
                    Thread.sleep(5_000)
                    if (!expectedDisplay) break
                    if (System.currentTimeMillis() - lastRealCommandAt > WATCHDOG_WINDOW_MS)
                        break // idle exit territory: stand down
                    if (daemonStatus(appContext) != null) continue
                    // Unexpected death while a display was alive.
                    lastCrashAt = System.currentTimeMillis()
                    lastCrashLog = daemonLogTail(appContext)
                    expectedDisplay = false
                    var revived = false
                    repeat(3) {
                        if (!revived && ensureDaemon(appContext) != null) revived = true
                        if (!revived) Thread.sleep(2_000)
                    }
                    if (revived) restartCount += 1
                    break
                }
            } catch (_: Exception) {
            } finally {
                watchdogRunning = false
            }
        }, "vscreen-watchdog").apply { isDaemon = true }.start()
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

    /** Persistent per-install token; the daemon reads it from a file. */
    private fun tokenFile(context: Context): File {
        val prefs = context.getSharedPreferences("maigent_host", Context.MODE_PRIVATE)
        var token = prefs.getString("vscreen_token", "") ?: ""
        if (token.isEmpty()) {
            token = UUID.randomUUID().toString()
            prefs.edit().putString("vscreen_token", token).apply()
        }
        val file = File(context.filesDir, "vscreen.token")
        if (!file.exists() || file.readText().trim() != token) {
            file.writeText(token)
        }
        return file
    }

    /** One request/response round trip; null when daemon unreachable. */
    private fun send(
        context: Context,
        cmd: String,
        args: JSONObject,
        timeoutMs: Int = 30_000,
    ): JSONObject? {
        val token = tokenFile(context).readText().trim()
        return try {
            LocalSocket().use { sock ->
                sock.connect(
                    LocalSocketAddress(
                        VScreenDaemon.SOCKET_NAME, LocalSocketAddress.Namespace.ABSTRACT,
                    ),
                )
                sock.soTimeout = timeoutMs
                val request = JSONObject()
                    .put("token", token)
                    .put("cmd", cmd)
                    .put("args", args)
                val out = sock.outputStream
                out.write((request.toString() + "\n").toByteArray(Charsets.UTF_8))
                out.flush()
                val line = BufferedReader(
                    InputStreamReader(sock.inputStream, Charsets.UTF_8),
                ).readLine() ?: return null
                JSONObject(line)
            }
        } catch (_: Exception) {
            null
        }
    }

    fun daemonStatus(context: Context): JSONObject? =
        send(context, "status", JSONObject())

    /**
     * Island probe (3.2.2): the display state straight from the
     * daemon, or null when no virtual display exists. This is the
     * host's own ground truth for the forced island — it never
     * passes through Node or the model, so nothing upstream can
     * hide a live virtual screen. `probe` tells the daemon not to
     * count this as activity: polling must not keep the display
     * (or the daemon) alive past its idle exit.
     */
    fun displayState(context: Context): JSONObject? {
        val value = send(
            context, "status", JSONObject().put("probe", true), timeoutMs = 1_500,
        )?.optJSONObject("value") ?: return null
        return if (value.optBoolean("displayCreated")) value else null
    }

    /**
     * Latest virtual-screen frame for the expanded island's small
     * window, with a key that changes when the frame does. Null
     * when the daemon has no frame yet. Probe semantics as above.
     */
    fun latestFrame(context: Context): Pair<Bitmap, String>? {
        val value = send(
            context, "see", JSONObject().put("probe", true), timeoutMs = 4_000,
        )?.optJSONObject("value") ?: return null
        val encoded = value.optString("image")
        if (encoded.isEmpty()) return null
        return try {
            val bytes = Base64.decode(encoded, Base64.NO_WRAP)
            val bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
                ?: return null
            bitmap to "${bytes.size}:${bytes.contentHashCode()}"
        } catch (_: Exception) {
            null
        }
    }

    /** 能力页 status line; blocking socket probe, call off main thread. */
    fun statusLine(context: Context): String {
        if (!Privilege.rootGranted(context))
            return "虚拟屏：需 Root 授权（能力页请求 Root 后，AI 用 host_vscreen_create 创建）"
        val status = daemonStatus(context)
            ?: return "虚拟屏：未创建（daemon 未运行，AI 调用时自动拉活）"
        val value = status.optJSONObject("value")
        return if (value?.optBoolean("displayCreated") == true) {
            "虚拟屏：运行中 displayId=${value.optInt("displayId")} " +
                "${value.optInt("width")}x${value.optInt("height")}" +
                value.optString("lastLaunchedPackage")
                    .takeIf { it.isNotEmpty() }?.let { " · $it" }.orEmpty()
        } else {
            "虚拟屏：daemon 运行中，屏未创建"
        }
    }

    private fun shellQuote(path: String): String? =
        if (path.contains('\'')) null else "'$path'"

    /** Probe, and revive the daemon via root when it is dead. */
    private fun ensureDaemon(context: Context): JSONObject? {
        daemonStatus(context)?.let { return it }
        if (!Privilege.rootGranted(context)) return null
        val apk = shellQuote(context.applicationInfo.sourceDir) ?: return null
        val tokenPath = shellQuote(tokenFile(context).absolutePath) ?: return null
        val command = "CLASSPATH=$apk nohup app_process /system/bin " +
            "com.maigent.host.VScreenDaemon $tokenPath >$LOG_PATH 2>&1 & echo started"
        Privilege.rootExec(context, command, 15_000)
        val deadline = System.currentTimeMillis() + 10_000
        while (System.currentTimeMillis() < deadline) {
            daemonStatus(context)?.let { return it }
            Thread.sleep(250)
        }
        return null
    }

    private fun daemonLogTail(context: Context): String {
        if (!Privilege.rootGranted(context)) return ""
        val result = Privilege.rootExec(context, "tail -n 20 $LOG_PATH 2>/dev/null", 10_000)
        return result.output.trim().take(600)
    }

    /**
     * Virtual-screen control tree (3.2.3): until now the vscreen
     * had screenshot vision only, no node recognition. Bounds are
     * vscreen pixels for host_vscreen_tap. Honest, distinguished
     * failure when accessibility is off or the tree cannot be
     * read — the model falls back to host_vscreen_see.
     *
     * 3.3.2: the tree comes from getWindowsOnAllDisplays (see
     * HostAccessibilityService.dump). The old root
     * `uiautomator dump --display` fallback is deleted: the
     * device's uiautomator 1.x does not know --display and dumped
     * the *main* screen while claiming to be the vscreen
     * (device-measured) — a fake tree is worse than no tree.
     */
    private fun dumpTree(context: Context, args: JSONObject): JSONObject {
        val state = displayState(context) ?: return fail(
            "VSCREEN_NOT_CREATED",
            "虚拟屏未创建：先 host_vscreen_create 并 launch 应用，再读控件树。",
        )
        if (HostAccessibilityService.instance == null)
            Privilege.reviveAccessibility(context, waitMs = 4_000)
        val service = HostAccessibilityService.instance ?: return fail(
            "AUTHORIZATION_PENDING",
            "虚拟屏控件树需要无障碍授权，当前未开启或未连接（已尝试 Root 拉活）；" +
                "请用户在宿主「能力」页开启无障碍，或退回 host_vscreen_see 看图。",
        )
        val displayId = state.optInt("displayId", -1)
        return when (val result = service.dump(
            maxNodes = args.optInt("maxNodes", 400),
            query = args.optString("query").takeIf { it.isNotBlank() },
            displayId = displayId,
            screenWidth = state.optInt("width"),
            screenHeight = state.optInt("height"),
        )) {
            is HostAccessibilityService.Dump.Ok -> ok(
                "虚拟屏控件树：${result.json.optString("package")}，" +
                    "${result.json.optInt("nodeCount")} 个节点" +
                    if (result.json.optBoolean("truncated")) "（已截断）" else "",
                result.json,
            )
            is HostAccessibilityService.Dump.Err ->
                fail(result.code, result.message)
        }
    }

    fun invoke(context: Context, capability: String, args: JSONObject): JSONObject {
        if (capability == "host.vscreen.dump") {
            if (!Privilege.rootGranted(context)) return fail(
                "AUTHORIZATION_PENDING",
                "虚拟屏需要 Root：先请用户在宿主「能力」页权限阶梯里点「请求 Root」。",
            )
            return dumpTree(context, args)
        }
        val cmd = COMMANDS[capability]
            ?: return fail("CAPABILITY_NOT_FOUND", "宿主未声明能力 $capability。")
        if (!Privilege.rootGranted(context)) return fail(
            "AUTHORIZATION_PENDING",
            "虚拟屏需要 Root：先请用户在宿主「能力」页权限阶梯里点「请求 Root」；" +
                "不要重试，也不要改走 Shizuku/无线调试。",
        )
        // status/close never launch the daemon just to answer.
        if (cmd == "status") {
            val status = daemonStatus(context)
            if (status != null) {
                status.optJSONObject("value")?.put("watchdog", watchdogValue())
                return status
            }
            return ok(
                "虚拟屏 daemon 未运行，虚拟屏未创建（host_vscreen_create 会自动拉活）" +
                    if (lastCrashLog.isNotEmpty()) "。上次崩溃日志：$lastCrashLog" else "",
                JSONObject().put("daemonRunning", false).put("displayCreated", false)
                    .put("watchdog", watchdogValue()),
            )
        }
        if (cmd == "close" && daemonStatus(context) == null) {
            return ok(
                "虚拟屏本来就没开（daemon 未运行）",
                JSONObject().put("daemonRunning", false).put("displayCreated", false),
            )
        }
        if (ensureDaemon(context) == null) {
            val log = daemonLogTail(context)
            return fail(
                "VSCREEN_DAEMON_FAILED",
                "虚拟屏 daemon 拉活失败（app_process root 进程未起来，可能是系统/SELinux 拦截）" +
                    if (log.isNotEmpty()) "。daemon 日志：$log" else "，且无日志输出。",
            )
        }
        lastRealCommandAt = System.currentTimeMillis()
        var result = send(context, cmd, args)
        if (result == null && cmd != "close") {
            // Crashed mid-call: record the crash, revive once,
            // retry the command once instead of failing the tool.
            lastCrashAt = System.currentTimeMillis()
            lastCrashLog = daemonLogTail(context)
            if (ensureDaemon(context) != null) {
                restartCount += 1
                result = send(context, cmd, args)
            }
        }
        if (result == null) {
            expectedDisplay = false
            return fail(
                "VSCREEN_DAEMON_FAILED",
                "虚拟屏 daemon 调用中断（已自动拉活重试仍失败）" +
                    if (lastCrashLog.isNotEmpty()) "。崩溃日志：$lastCrashLog"
                    else "，日志在 $LOG_PATH。",
            )
        }
        if (cmd == "close") expectedDisplay = false else noteStatus(result)
        if (expectedDisplay) startWatchdog(context)
        result.optJSONObject("value")?.put("watchdog", watchdogValue())
        return result
    }
}

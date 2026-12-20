package com.maigent.host

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.LocalSocket
import android.util.Base64
import android.net.LocalSocketAddress
import org.json.JSONArray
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
     * had screenshot vision only, no node recognition. The host
     * accessibility service's interactive-windows list spans
     * displays, so dump that display's window; bounds are
     * vscreen pixels for host_vscreen_tap. Honest failure when
     * accessibility is off or the window is not visible to it —
     * the model falls back to host_vscreen_see.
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
        // Accessibility windows do not span to this root-owned
        // virtual display on HyperOS (device: displayId=9 dump
        // failed twice while see/tap worked) — the window simply
        // is not in getWindows(). Fall back to root
        // `uiautomator dump --display`, which reads that
        // display's hierarchy directly (3.2.5).
        val dump = service.dump(
            maxNodes = args.optInt("maxNodes", 400),
            query = args.optString("query").takeIf { it.isNotBlank() },
            displayId = displayId,
            screenWidth = state.optInt("width"),
            screenHeight = state.optInt("height"),
        ) ?: uiautomatorDump(context, displayId, state, args) ?: return fail(
            "VSCREEN_DUMP_FAILED",
            "读不到虚拟屏（displayId=$displayId）控件树：无障碍窗口列表不含该虚拟屏，" +
                "root uiautomator dump 也未读到；退回 host_vscreen_see 看图取点。",
        )
        return ok(
            "虚拟屏控件树：${dump.optString("package")}，${dump.optInt("nodeCount")} 个节点" +
                if (dump.optBoolean("truncated")) "（已截断）" else "",
            dump,
        )
    }


    /**
     * Root uiautomator fallback for the vscreen control tree
     * (3.2.5). Parses the hierarchy XML into the same node shape
     * the accessibility dump returns (bounds = vscreen pixels,
     * directly tappable). Null when uiautomator itself fails —
     * caller reports honestly, never fabricates a tree.
     */
    private fun uiautomatorDump(
        context: Context,
        displayId: Int,
        state: JSONObject,
        args: JSONObject,
    ): JSONObject? {
        if (displayId < 0) return null
        val path = "/data/local/tmp/maigent-vscreen-dump.xml"
        val result = Privilege.rootExec(
            context,
            "uiautomator dump --display $displayId $path >/dev/null 2>&1; cat $path",
            20_000,
        )
        val xml = result.output
        if (!xml.contains("<node")) return null
        val cap = args.optInt("maxNodes", 400).coerceIn(1, 2000)
        val query = args.optString("query").takeIf { it.isNotBlank() }?.lowercase()
        val nodes = JSONArray()
        var pkg = ""
        var truncated = false
        val nodeRe = Regex("<node\\s+([^>]*?)/?>")
        val attrRe = Regex("(\\w[\\w-]*)\\s*=\\s*\"([^\"]*)\"")
        val boundsRe = Regex("\\[(\\d+),(\\d+)\\]\\[(\\d+),(\\d+)\\]")
        for (match in nodeRe.findAll(xml)) {
            val attrs = attrRe.findAll(match.groupValues[1])
                .associate { it.groupValues[1] to it.groupValues[2] }
            val bounds = boundsRe.find(attrs["bounds"] ?: "") ?: continue
            val (l, top, r, b) = bounds.destructured
            if (r.toInt() <= l.toInt() || b.toInt() <= top.toInt()) continue
            val text = attrs["text"]?.takeIf { it.isNotEmpty() }
            val desc = attrs["content-desc"]?.takeIf { it.isNotEmpty() }
            val id = attrs["resource-id"]?.takeIf { it.isNotEmpty() }
            if (pkg.isEmpty()) pkg = attrs["package"] ?: ""
            if (query != null &&
                listOfNotNull(text, desc, id, attrs["class"])
                    .none { it.lowercase().contains(query) }
            ) continue
            if (nodes.length() >= cap) { truncated = true; break }
            val node = JSONObject()
                .put("class", (attrs["class"] ?: "").substringAfterLast('.'))
                .put("package", attrs["package"] ?: "")
                .put(
                    "bounds",
                    JSONArray(listOf(l.toInt(), top.toInt(), r.toInt(), b.toInt())),
                )
                .put("clickable", attrs["clickable"] == "true")
                .put("editable", attrs["class"]?.contains("EditText") == true)
                .put("focused", attrs["focused"] == "true")
                .put("enabled", attrs["enabled"] != "false")
                .put("visible", true)
            text?.let { node.put("text", it.take(300)) }
            desc?.let { node.put("desc", it.take(300)) }
            id?.let { node.put("id", it) }
            nodes.put(node)
        }
        if (nodes.length() == 0) return null
        return JSONObject()
            .put("package", pkg)
            .put("displayId", displayId)
            .put("nodeCount", nodes.length())
            .put("outputNodes", nodes.length())
            .put("maxNodes", cap)
            .put("truncated", truncated)
            .put("source", "uiautomator-root")
            .put(
                "screen",
                JSONObject()
                    .put("width", state.optInt("width"))
                    .put("height", state.optInt("height"))
                    .put(
                        "coordinateSpace",
                        "bounds 为虚拟屏像素坐标，可直接 host_vscreen_tap 点中心；" +
                            "与 host_vscreen_see 缩放图坐标不同，勿混用。",
                    ),
            )
            .apply { if (query != null) put("query", args.optString("query")) }
            .put("tree", JSONObject().put("class", "uiautomator")
                .put("children", nodes))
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
            return daemonStatus(context) ?: ok(
                "虚拟屏 daemon 未运行，虚拟屏未创建（host_vscreen_create 会自动拉活）",
                JSONObject().put("daemonRunning", false).put("displayCreated", false),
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
        return send(context, cmd, args) ?: fail(
            "VSCREEN_DAEMON_FAILED",
            "虚拟屏 daemon 调用中断（可能刚崩溃）：重试一次会自动重新拉活；" +
                "日志在 $LOG_PATH。",
        )
    }
}

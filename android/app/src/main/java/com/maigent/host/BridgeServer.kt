package com.maigent.host

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.Executors
import java.io.File
import java.util.UUID

/**
 * Own-bridge host channel server: loopback-only HTTP on 127.0.0.1:3190.
 * Protocol v1 (see apps/core/own-bridge.mjs):
 *   GET  /bridge/v1/health -> { protocol, host, capabilities }
 *   POST /bridge/v1/invoke -> { ok, state, code, output, value? }
 * Token travels only in the X-M-Aigent-Bridge-Token header. When a token
 * is configured in the app, requests without a matching header get 401.
 * host.ui.* run on HostAccessibilityService and are only declared in
 * health while it is connected; otherwise invoke returns
 * AUTHORIZATION_PENDING honestly. host.ask / host.location are still
 * unimplemented pending capabilities.
 */
class BridgeServer(private val context: Context) {
    @Volatile private var running = false
    private var socket: ServerSocket? = null
    private val pool = Executors.newCachedThreadPool()
    // Shared across BridgeServer recreation in this host process.
    private companion object {
        val nodeExecLock = Any()
        var nodeExecBusy = false
        var nodeExecIdentityUnknown = false
    }

    val implemented = Capabilities.implemented
    val pendingAuthorization = Capabilities.pendingAuthorization

    /** Capabilities the user left switched on in the 工具 page. */
    private fun enabled(capability: String) =
        Prefs.capabilityEnabled(context, capability)

    fun start() {
        if (running) return
        running = true
        pool.execute {
            try {
                val server = ServerSocket(3190, 50, InetAddress.getByName("127.0.0.1"))
                socket = server
                while (running) {
                    val client = try { server.accept() } catch (_: Exception) { break }
                    pool.execute { handle(client) }
                }
            } catch (_: Exception) {
                running = false
            }
        }
    }

    fun stop() {
        running = false
        try { socket?.close() } catch (_: Exception) {}
        socket = null
    }

    private fun handle(client: Socket) {
        client.use { sock ->
            try {
                // Byte-accurate request read (2.7.19): Content-Length
                // counts BYTES, but the old code read that many CHARS
                // through a UTF-8 reader. Any invoke whose JSON held
                // Chinese (browser_push message, browser_type text)
                // therefore blocked waiting for characters that would
                // never arrive, until Node timed out and closed —
                // only then did the invoke run, against a dead socket:
                // card fallback with no thumbnail, EXECUTION_UNKNOWN
                // for typing that had actually happened. Read the
                // header block and body as raw bytes, decode after.
                sock.soTimeout = 60_000
                val input = BufferedInputStream(sock.getInputStream())
                val headBytes = ByteArrayOutputStream()
                var matched = 0
                while (headBytes.size() < 65_536) {
                    val b = input.read()
                    if (b < 0) break
                    headBytes.write(b)
                    matched = when {
                        matched == 0 && b == '\r'.code -> 1
                        matched == 1 && b == '\n'.code -> 2
                        matched == 2 && b == '\r'.code -> 3
                        matched == 3 && b == '\n'.code -> 4
                        b == '\r'.code -> 1
                        else -> 0
                    }
                    if (matched == 4) break
                }
                val headLines = headBytes.toString(Charsets.UTF_8.name())
                    .split("\r\n")
                val parts = (headLines.firstOrNull() ?: "").split(" ")
                val method = parts.getOrNull(0) ?: ""
                val path = parts.getOrNull(1) ?: ""
                val headers = mutableMapOf<String, String>()
                for (line in headLines.drop(1)) {
                    if (line.isEmpty()) break
                    val idx = line.indexOf(':')
                    if (idx > 0) headers[line.substring(0, idx).trim().lowercase()] =
                        line.substring(idx + 1).trim()
                }
                val length = (headers["content-length"]?.toIntOrNull() ?: 0)
                    .coerceIn(0, 1_048_576)
                val bodyBytes = ByteArray(length)
                var read = 0
                while (read < length) {
                    val n = input.read(bodyBytes, read, length - read)
                    if (n < 0) break
                    read += n
                }
                val body = String(bodyBytes, 0, read, Charsets.UTF_8)
                sock.soTimeout = 0

                val expectedToken = Prefs.bridgeToken(context)
                if (expectedToken.isNotEmpty() &&
                    headers["x-m-aigent-bridge-token"] != expectedToken
                ) {
                    respond(sock, 401, JSONObject().put("ok", false)
                        .put("code", "UNAUTHORIZED")
                        .put("output", "桥 token 不匹配。"))
                    return
                }

                when {
                    method == "GET" && path == "/bridge/v1/health" -> respond(sock, 200, health())
                    method == "POST" && path == "/bridge/v1/invoke" ->
                        respond(sock, 200, invoke(body))
                    else -> respond(sock, 404, JSONObject().put("ok", false)
                        .put("code", "NOT_FOUND").put("output", "未知桥路径。"))
                }
            } catch (_: Exception) {
                // Client went away mid-request; nothing to report.
            }
        }
    }

    private fun health(): JSONObject {
        // Root revive (2.9.7, widened 3.1.5): ui.* tools are only
        // declared while accessibility is connected and root.* only
        // with a cached grant, so a dead privileged side would hide
        // them from the model entirely. With root granted, kick a
        // throttled revive (resident su shell + accessibility)
        // here; the next health poll declares them once up.
        Privilege.reviveRootAsync(context)
        val a11y = HostAccessibilityService.connected
        val root = Privilege.rootGranted(context)
        val available = implemented.filter {
            enabled(it) &&
                (a11y || it !in Capabilities.accessibility) &&
                (root || it !in Capabilities.root)
        }
        val enabledPending = (pendingAuthorization +
            (if (a11y) emptyList() else Capabilities.accessibility) +
            (if (root) emptyList() else Capabilities.root))
            .filter { enabled(it) }
        val disabled = (implemented + pendingAuthorization).filter { !enabled(it) }
        val tier = Privilege.currentTier(context)
        val host = JSONObject()
            .put("name", "M-Aigent Android 宿主")
            .put("platform", "android")
            .put("version", Components.APP_VERSION)
            .put("pendingAuthorization", JSONArray(enabledPending))
            .put("disabled", JSONArray(disabled))
            .put("accessibilityConnected", a11y)
            // 3.5.5 switches, host-probed truth for the model:
            // phoneControl is the 允许操作手机 master gate
            // (default off); locateMode is the 定位模式档位
            // (0=控件树 1=自动 2=OCR识别， default 自动）.
            .put("phoneControlEnabled", Prefs.phoneControlEnabled(context))
            .put("locateMode", Prefs.locateMode(context))
            // OCR is a downloadable component (3.5.6); host-probed truth.
            .put("ocrComponentReady", OcrEngine.componentReady(context))
            .put("rootGranted", root)
            .put("rootShellAlive", Privilege.rootShellAlive())
            .put("privilegeTier", tier.id)
            .put("privilege", JSONArray(Privilege.rungs(context).map { rung ->
                JSONObject()
                    .put("tier", rung.tier.id)
                    .put("title", rung.tier.title)
                    .put("granted", rung.granted)
                    .put("status", rung.status)
            }))
        return JSONObject()
            .put("protocol", 1)
            .put("host", host)
            .put("capabilities", JSONArray(available + enabledPending))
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

    private fun invoke(body: String): JSONObject {
        val request = try { JSONObject(body) } catch (_: Exception) {
            return fail("INVALID_REQUEST", "请求不是合法 JSON。")
        }
        val capability = request.optString("capability")
        val args = request.optJSONObject("arguments") ?: JSONObject()
        if (capability in implemented + pendingAuthorization && !enabled(capability)) {
            return fail(
                "CAPABILITY_DISABLED",
                "能力 $capability 已在宿主 App「工具」页关闭；不要重试，先请用户打开开关。",
            )
        }
        // 允许操作手机 master gate (3.5.5): default OFF, enforced
        // here in the host so no model-side path can open or
        // bypass it. Every phone-operation capability is refused
        // outright while off; read-only looking still works.
        if (capability in Capabilities.phoneOps &&
            !Prefs.phoneControlEnabled(context)
        ) {
            return fail(
                "PHONE_CONTROL_DISABLED",
                "「允许操作手机」总闸关着，$capability 被拒绝：不要重试、不要改走其他工具绕过，" +
                    "先请用户在宿主 App「设置」页打开「允许操作手机」开关。" +
                    "只读观察（host_ui_dump/host_screenshot/host_ocr/host_locate）不受影响。",
            )
        }
        return when (capability) {
            "host.device.describe" -> ok("设备信息", JSONObject()
                .put("manufacturer", Build.MANUFACTURER)
                .put("model", Build.MODEL)
                .put("androidVersion", Build.VERSION.RELEASE)
                .put("sdkInt", Build.VERSION.SDK_INT)
                .put("hostVersion", Components.APP_VERSION))
            "host.notify" -> notify(args)
            "host.task.notify" -> taskNotify(args)
            "host.app.list" -> appList()
            "host.clipboard.read" -> clipboardRead()
            "host.clipboard.write" -> clipboardWrite(args)
            "host.app.launch" -> appLaunch(args)
            "host.root.exec" -> rootExec(args)
            "host.node.exec" -> nodeExec(args)
            "host.local_update.inspect" -> localUpdateInspect(args)
            "host.local_update.install" -> localUpdateInstall(args)
            "host.local_update.status" -> ok("本地更新状态", LocalUpdate.status(context))
            in Capabilities.vscreen -> VScreenEngine.invoke(context, capability, args)
            in Capabilities.browser -> BrowserEngine.invoke(context, capability, args)
            in Capabilities.accessibility -> ui(capability, args)
            in pendingAuthorization -> fail(
                "AUTHORIZATION_PENDING",
                "能力 $capability 宿主尚未实现（待接入）；不要重试，告诉用户等后续版本。",
            )
            else -> fail("CAPABILITY_NOT_FOUND", "宿主未声明能力 $capability。")
        }
    }


    /**
     * host.node.exec (3.4.5, resident supervisor 3.6.7): one
     * `node ...` command run by the resident :nodeexec supervisor
     * as a plain shim child process. Serialized — parallel test
     * runs would fight over ports / files; a second caller gets an
     * honest busy error. The supervisor process stays alive across
     * jobs (per-job AMS process death is what got :nodeexec marked
     * "process is bad" on device); completion proof is the
     * supervisor's waitpid status plus identity checks, and the
     * gate still locks if the supervisor itself dies mid-job.
     */
    private fun nodeExec(args: JSONObject): JSONObject {
        val argv = args.optJSONArray("argv") ?: return fail("INVALID_ARGUMENT", "node.exec 需要 argv 数组。")
        if (argv.length() > 64) return fail("INVALID_ARGUMENT", "argv 太长。")
        val cwdRaw = args.optString("cwd")
        val cwd = try {
            File(cwdRaw).canonicalFile
        } catch (_: Exception) {
            return fail("INVALID_ARGUMENT", "cwd 无效。")
        }
        val base = context.filesDir.canonicalFile
        if (cwd.path != base.path && !cwd.path.startsWith(base.path + File.separator)) {
            return fail("PATH_OUTSIDE_PROJECT", "cwd 必须在 App 数据目录内。")
        }
        if (!Components.runtimeReady(context)) {
            return fail("RUNTIME_MISSING", "Node 运行时未下载，先在宿主首页下载运行组件。")
        }
        // 3.6.7 review: ApplicationExitInfo needs API 30 to verify a
        // supervisor death. Below that we refuse BEFORE launch
        // (explicit capability refusal), never silently degrade.
        if (Build.VERSION.SDK_INT < 30) {
            return fail("NODE_EXEC_UNSUPPORTED", "此 Android 版本（API ${Build.VERSION.SDK_INT}）无法核实独立 Node 进程原生退出，已拒绝启动。")
        }
        val timeoutMs = args.optLong("timeoutMs", 60_000).coerceIn(1_000, 900_000) // 3.6.3: full-suite test gate on phone needs >5min
        synchronized(nodeExecLock) {
            if (nodeExecIdentityUnknown) return fail("NODE_EXEC_EXIT_UNVERIFIED", "上一任务退出未核实，已停止后续启动；需人工诊断。")
            if (nodeExecBusy) return fail("NODE_EXEC_BUSY", "已有独立 Node 任务在跑，等它结束再试。")
            nodeExecBusy = true
        }
        val jobId = UUID.randomUUID().toString().take(12)
        val dir = NodeExecService.jobDir(context, jobId)
        var supervisor: NodeExecCompletion.Worker? = null
        var launchAttempted = false
        var launchRefused = false
        var exitUnverified = false
        var completed = false
        var resultSupervisorPid = -1
        try {
            dir.mkdirs()
            val intent = android.content.Intent(context, NodeExecService::class.java)
                .putExtra(NodeExecService.EXTRA_ARGV, argv.toString())
                .putExtra(NodeExecService.EXTRA_CWD, cwd.absolutePath)
                .putExtra(NodeExecService.EXTRA_JOB, jobId)
                .putExtra(NodeExecService.EXTRA_TIMEOUT_MS, timeoutMs)
            launchAttempted = true
            val component = try {
                if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent)
                else context.startService(intent)
            } catch (error: Exception) {
                // A synchronous throw from startForegroundService means
                // AMS refused the launch and the job never ran (e.g.
                // "process is bad" after historical crashes). That is
                // a known-not-started outcome: report it honestly, do
                // not brick the gate, and never retry in a loop. The
                // system bad state clears on explicit user launch of
                // the app; we do not clear it ourselves.
                launchRefused = true
                val msg = error.message.orEmpty()
                return if (msg.contains("process is bad")) {
                    fail("NODE_EXEC_PROCESS_BAD", "系统拒绝启动独立 Node 执行进程（process is bad，历史崩溃标记未清）；任务未运行。请手动打开一次 M-Aigent 后再试，不要连续重试。")
                } else {
                    fail("NODE_EXEC_FAILED", "独立 Node 执行服务启动被系统拒绝，任务未运行：$msg")
                }
            }
            if (component == null) {
                launchRefused = true
                return fail("NODE_EXEC_FAILED", "系统未接受执行服务启动，任务未运行。")
            }
            val launchAt = android.os.SystemClock.elapsedRealtime()
            // Supervisor enforces the job timeout and reaps the child;
            // allow grace for kill + result publish past the deadline.
            val deadline = launchAt + timeoutMs + 30_000
            var timedOut = false
            var exitCode: Int? = null
            var spawnError: String? = null
            while (true) {
                // 3.6.9: identity/result files are published by rename,
                // but the supervisor's fallback write is not atomic —
                // a transient partial read must retry until deadline,
                // not throw into the generic catch and lock the gate
                // forever over a torn read.
                if (supervisor == null) {
                    supervisor = try { NodeExecCompletion.read(dir) } catch (_: Exception) { null }
                }
                val result = File(dir, "result.json")
                if (result.isFile) {
                    val parsed = try {
                        JSONObject(result.readText())
                    } catch (_: Exception) {
                        if (android.os.SystemClock.elapsedRealtime() >= deadline) {
                            exitUnverified = true
                            return fail("NODE_EXEC_EXIT_UNVERIFIED", "执行结果文件损坏，退出未核实。")
                        }
                        Thread.sleep(50)
                        continue
                    }
                    val child = try { NodeExecCompletion.readChild(dir) } catch (_: Exception) { null }
                    if (child != null && NodeExecCompletion.alive(child)) {
                        // Supervisor published after waitFor, so a live
                        // child identity here means pid reuse or a
                        // lingering grandchild took the pid; only trust
                        // the result once the child identity is gone.
                        if (android.os.SystemClock.elapsedRealtime() >= deadline) {
                            exitUnverified = true
                            return fail("NODE_EXEC_EXIT_UNVERIFIED", "子进程身份仍存活，结果未核实。")
                        }
                        Thread.sleep(50)
                        continue
                    }
                    timedOut = parsed.optBoolean("timedOut", false)
                    exitCode = if (parsed.isNull("exitCode")) null else parsed.optInt("exitCode", -1).takeIf { it >= 0 }
                    spawnError = parsed.optString("spawnError").ifEmpty { null }
                    resultSupervisorPid = parsed.optInt("supervisorPid", -1)
                    // 3.6.9: reaped=false means the supervisor could
                    // not confirm the child is gone — unverified,
                    // gate locks with evidence. A missing reaped field
                    // (older supervisor) falls back to the child-gone
                    // identity check above. A null exitCode without
                    // timeout is never a completed job.
                    if (parsed.has("reaped") && !parsed.optBoolean("reaped", false)) {
                        exitUnverified = true
                        return fail("NODE_EXEC_EXIT_UNVERIFIED", "子进程未能确认回收，退出未核实。")
                    }
                    if (exitCode == null && !timedOut) {
                        exitUnverified = true
                        return fail("NODE_EXEC_EXIT_UNVERIFIED", "执行结果缺少退出码，退出未核实。")
                    }
                    completed = true
                    break
                }
                val current = supervisor
                if (current != null && !NodeExecCompletion.alive(current)) {
                    // Supervisor died mid-job without publishing a
                    // result: unverified, gate locks (3.6.7 semantics).
                    exitUnverified = true
                    return fail("NODE_EXEC_DIED", "Node 执行监督进程退出但没有结果，未判为成功。")
                }
                if (current == null) {
                    val waited = android.os.SystemClock.elapsedRealtime() - launchAt
                    if (waited > 20_000) {
                        exitUnverified = true
                        return fail("NODE_EXEC_START_UNVERIFIED", "独立 Node 执行监督进程未发布身份（系统可能已拒绝启动），未判为成功；需人工诊断。")
                    }
                }
                if (android.os.SystemClock.elapsedRealtime() >= deadline) {
                    exitUnverified = true
                    return fail("NODE_EXEC_TIMEOUT_UNVERIFIED", "Node 命令超时且监督进程未发布结果，退出未核实。")
                }
                Thread.sleep(50)
            }
            fun tail(name: String): Pair<String, Boolean> {
                val file = File(dir, name)
                if (!file.isFile) return "" to false
                val bytes = file.readBytes()
                val capped = bytes.size > 64 * 1024
                val slice = if (capped) bytes.copyOfRange(bytes.size - 64 * 1024, bytes.size) else bytes
                return String(slice, Charsets.UTF_8) to capped
            }
            val (stdout, outTrunc) = tail("stdout.txt")
            val (stderr, errTrunc) = tail("stderr.txt")
            val value = JSONObject()
                .put("exitCode", exitCode ?: JSONObject.NULL)
                .put("signal", JSONObject.NULL)
                .put("stdout", stdout)
                .put("stderr", stderr)
                .put("truncated", outTrunc || errTrunc)
                .put("timedOut", timedOut)
                .put("nodeVersion", "26")
            // 3.6.9: spawn failure is part of the result, not buried
            // in stderr — callers (connector gate, shell_exec) must
            // see why exitCode is 127.
            if (spawnError != null) value.put("spawnError", spawnError)
            return ok(
                when {
                    timedOut -> "Node 命令超时，子进程已被监督进程终止并回收"
                    spawnError != null -> "Node 子进程启动失败（退出码 $exitCode）：$spawnError"
                    else -> "Node 命令退出码 $exitCode"
                },
                value,
            )
        } catch (error: Exception) {
            if (launchAttempted && !launchRefused && !completed) exitUnverified = true
            return fail("NODE_EXEC_FAILED", "独立 Node 执行失败：${error.message}")
        } finally {
            // 3.6.7: never stopService here — the supervisor is
            // resident across jobs; stopping it per job recreates
            // the process-death cycle that got :nodeexec marked bad.
            if (supervisor == null && launchAttempted && !launchRefused) {
                try { supervisor = NodeExecCompletion.read(dir) } catch (_: Exception) { }
            }
            val deleteEvidence = synchronized(nodeExecLock) {
                // 3.6.9: a completed job whose result carries the
                // supervisor pid is identity-verified even if the
                // worker.json read raced and stayed null — do not
                // lock the gate over a fast clean job.
                nodeExecIdentityUnknown = exitUnverified ||
                    (launchAttempted && !launchRefused && supervisor == null &&
                        !(completed && resultSupervisorPid > 0))
                nodeExecBusy = false
                completed && !nodeExecIdentityUnknown
            }
            if (deleteEvidence) dir.deleteRecursively()
        }
    }

    private fun localUpdateInspect(args: JSONObject): JSONObject = try {
        ok("更新包检查完成", LocalUpdate.inspect(context, args.optString("path")))
    } catch (error: Exception) {
        fail("LOCAL_UPDATE_INSPECT_FAILED", error.message ?: "检查失败")
    }

    private fun localUpdateInstall(args: JSONObject): JSONObject = try {
        val meta = JSONObject()
            .put("conversationId", args.optString("conversationId"))
            .put("projectId", args.optString("projectId"))
            .put("taskNote", args.optString("taskNote"))
        ok(
            "本地更新已装入备用槽，服务重启确认中",
            LocalUpdate.install(
                context,
                args.optString("path"),
                args.optString("sha256"),
                restart = true,
                meta = meta,
            ),
        )
    } catch (error: Exception) {
        fail("LOCAL_UPDATE_INSTALL_FAILED", error.message ?: "安装失败")
    }

    /** host.root.exec (3.1.5): resident su shell, revived on use. */
    private fun rootExec(args: JSONObject): JSONObject {
        val command = args.optString("command")
        if (command.isEmpty()) return fail("INVALID_ARGUMENT", "root.exec 需要 command。")
        if (!Privilege.rootGranted(context)) return fail(
            "AUTHORIZATION_PENDING",
            "Root 未授权：先请用户在宿主「能力」页权限阶梯里点「请求 Root」；不要重试，也不要改走 Shizuku/无线调试。",
        )
        val timeoutMs = args.optLong("timeoutMs", 30_000).coerceIn(1_000, 120_000)
        val result = Privilege.rootExec(context, command, timeoutMs)
        val value = JSONObject()
            .put("exitCode", result.exitCode)
            .put("output", result.output)
            .put("timedOut", result.timedOut)
        return if (result.exitCode == 0) {
            ok(result.output.ifEmpty { "Root 命令执行成功（无输出）" }, value)
        } else {
            // Non-zero exit is a real result, not a transport
            // failure: carry output + exitCode so the model can
            // read the error instead of guessing.
            fail(
                if (result.timedOut) "ROOT_TIMEOUT" else "ROOT_COMMAND_FAILED",
                "Root 命令退出码 ${result.exitCode}：${result.output}",
            ).put("value", value)
        }
    }

    private fun appLaunch(args: JSONObject): JSONObject {
        val pkg = args.optString("package")
        if (pkg.isEmpty()) return fail("INVALID_ARGUMENT", "app.launch 需要 package。")
        val intent = context.packageManager.getLaunchIntentForPackage(pkg)
            ?: return fail("APP_NOT_FOUND", "找不到可启动的应用 $pkg，先 host_apps 核对包名。")
        intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
        return try {
            context.startActivity(intent)
            ok("已启动 $pkg")
        } catch (e: Exception) {
            fail("LAUNCH_FAILED", "启动 $pkg 失败：${e.message}")
        }
    }

    /** host.ui.* via the accessibility service; honest pending state. */
    private fun ui(capability: String, args: JSONObject): JSONObject {
        // Needed right now and root is granted: revive and wait for
        // the bind instead of failing the call (2.9.7).
        if (HostAccessibilityService.instance == null)
            Privilege.reviveAccessibility(context, waitMs = 4_000)
        val service = HostAccessibilityService.instance ?: return fail(
            "AUTHORIZATION_PENDING",
            "能力 $capability 需要无障碍授权，当前未开启或未连接" +
                (if (Privilege.rootGranted(context)) "（已尝试 Root 拉活仍未连接）" else "") +
                "；不要重试，先请用户在宿主 App「能力」页权限阶梯里开启无障碍。",
        )
        return when (capability) {
            "host.ui.dump" -> when (val result = service.dump(
                maxNodes = args.optInt("maxNodes", 400),
                query = args.optString("query").takeIf { it.isNotBlank() },
            )) {
                is HostAccessibilityService.Dump.Ok -> ok(
                    "界面结构：${result.json.optString("package")}，" +
                        "${result.json.optInt("nodeCount")} 个节点" +
                        if (result.json.optBoolean("truncated")) "（已截断）" else "",
                    result.json,
                )
                is HostAccessibilityService.Dump.Err ->
                    fail(result.code, result.message)
            }
            "host.ui.screenshot" -> when (val shot = service.screenshot()) {
                is HostAccessibilityService.Shot.Ok -> ok(
                    "截屏 ${shot.width}x${shot.height}（截图已作为图片附给模型）；" +
                        "原图 ${shot.originalWidth}x${shot.originalHeight}，" +
                        "截图坐标乘 imageToScreenScaleX/Y 换算为屏幕/bounds 坐标",
                    JSONObject()
                        .put("format", "jpeg")
                        .put("encoding", "base64")
                        .put("width", shot.width)
                        .put("height", shot.height)
                        .put("originalWidth", shot.originalWidth)
                        .put("originalHeight", shot.originalHeight)
                        .put("screenWidth", shot.screenWidth)
                        .put("screenHeight", shot.screenHeight)
                        .put(
                            "downscaleRatio",
                            if (shot.originalWidth > 0)
                                shot.width.toDouble() / shot.originalWidth else 1.0,
                        )
                        .put(
                            "imageToScreenScaleX",
                            if (shot.width > 0)
                                shot.originalWidth.toDouble() / shot.width else 1.0,
                        )
                        .put(
                            "imageToScreenScaleY",
                            if (shot.height > 0)
                                shot.originalHeight.toDouble() / shot.height else 1.0,
                        )
                        .put(
                            "coordinateSpace",
                            "image 像素为缩放后截图坐标；屏幕/bounds 坐标 = " +
                                "image 坐标 × imageToScreenScaleX/Y。" +
                                "originalWidth/Height 为截屏原图（全屏）尺寸，" +
                                "screenWidth/Height 为可用显示区域，可能不含系统栏。",
                        )
                        .put("image", shot.jpegBase64),
                )
                is HostAccessibilityService.Shot.Err -> fail(shot.code, shot.message)
            }
            "host.ui.ocr" -> when (val capture = service.captureBitmap()) {
                is HostAccessibilityService.Capture.Err ->
                    fail(capture.code, capture.message)
                is HostAccessibilityService.Capture.Ok -> {
                    val result = OcrEngine.recognize(context, capture.bitmap)
                    capture.bitmap.recycle()
                    when (result) {
                        is OcrEngine.Result.Err -> fail(result.code, result.message)
                        is OcrEngine.Result.Ok -> ok(
                            "OCR 识别 ${result.boxes.size} 行文字（ML Kit 中文，坐标为屏幕像素）",
                            JSONObject()
                                .put("engine", "mlkit-text-recognition-chinese")
                                .put("width", result.width)
                                .put("height", result.height)
                                .put(
                                    "coordinateSpace",
                                    "bounds/center 为屏幕像素坐标，可直接 host_click 点 center。",
                                )
                                .put(
                                    "lines",
                                    JSONArray(result.boxes.map { it.toJson() }),
                                ),
                        )
                    }
                }
            }
            "host.ui.locate" -> {
                val text = args.optString("text")
                if (text.isEmpty()) return fail(
                    "INVALID_ARGUMENT", "locate 需要 text（目标文字）。",
                )
                val mode = Prefs.locateMode(context)
                when (val located = service.locateByText(text, mode)) {
                    is HostAccessibilityService.Locate.Err ->
                        fail(located.code, located.message)
                    is HostAccessibilityService.Locate.Ok -> ok(
                        "已定位「${located.matchedText}」（来源：" +
                            (if (located.source == "tree") "控件树" else "ML Kit OCR") +
                            "），中心 ${located.centerX.toInt()},${located.centerY.toInt()}",
                        JSONObject()
                            .put("source", located.source)
                            .put("matchedText", located.matchedText)
                            .put("locateMode", mode)
                            .put(
                                "bounds",
                                JSONArray(
                                    listOf(
                                        located.bounds.left, located.bounds.top,
                                        located.bounds.right, located.bounds.bottom,
                                    ),
                                ),
                            )
                            .put(
                                "center",
                                JSONArray(
                                    listOf(
                                        located.centerX.toInt(),
                                        located.centerY.toInt(),
                                    ),
                                ),
                            ),
                    )
                }
            }
            "host.ui.tap" -> {
                val text = args.optString("text")
                val source = arrayOfNulls<String>(1)
                val error = when {
                    text.isNotEmpty() -> service.tapByTextLocate(
                        text, Prefs.locateMode(context), source,
                    )
                    args.has("x") && args.has("y") -> service.tap(
                        args.optDouble("x").toFloat(), args.optDouble("y").toFloat(),
                    )
                    else -> return fail(
                        "INVALID_ARGUMENT",
                        "tap 需要 text（走定位链路）或 x+y 坐标（来自最近一次 dump/locate）。",
                    )
                }
                if (error == null) ok(
                    "已点击${if (text.isNotEmpty()) "「$text」" else "坐标"}" +
                        when (source[0]) {
                            "tree" -> "（控件树定位）"
                            "ocr" -> "（ML Kit OCR 定位）"
                            else -> ""
                        },
                    JSONObject().put("locateSource", source[0] ?: "coords"),
                )
                else fail("TAP_FAILED", error)
            }
            "host.ui.swipe" -> {
                if (!args.has("x1") || !args.has("y1") || !args.has("x2") || !args.has("y2"))
                    return fail("INVALID_ARGUMENT", "swipe 需要 x1/y1/x2/y2。")
                val error = service.swipe(
                    args.optDouble("x1").toFloat(), args.optDouble("y1").toFloat(),
                    args.optDouble("x2").toFloat(), args.optDouble("y2").toFloat(),
                    args.optLong("ms", 300),
                )
                if (error == null) ok("已滑动") else fail("SWIPE_FAILED", error)
            }
            "host.ui.input" -> {
                val text = args.optString("text")
                if (text.isEmpty()) return fail("INVALID_ARGUMENT", "input 需要 text。")
                val error = service.inputText(text, args.optBoolean("append", false))
                if (error == null) ok("已输入文本") else fail("INPUT_FAILED", error)
            }
            "host.ui.key" -> {
                val name = args.optString("name")
                if (name.isEmpty()) return fail("INVALID_ARGUMENT", "key 需要 name。")
                val error = service.key(name)
                if (error == null) ok("已按 $name") else fail("KEY_FAILED", error)
            }
            else -> fail("CAPABILITY_NOT_FOUND", "宿主未声明能力 $capability。")
        }
    }

    private fun notify(args: JSONObject): JSONObject {
        // Reply-done notifications (3.1.0) are posted by Node itself
        // on every completed reply; while the app is foreground the
        // user is already looking at it, so skip instead of pinging.
        // A skip is still ok=true, never a failure for the service.
        if (args.optBoolean("onlyWhenBackground", false) && TaskNotification.inForeground) {
            return ok(
                "通知未发送（foreground）",
                JSONObject().put("posted", false).put("reason", "foreground"),
            )
        }
        val title = args.optString("title", "M·Aigent").take(120)
        val text = args.optString("text").take(2000)
        if (text.isEmpty()) return fail("INVALID_ARGUMENT", "notify 需要 text。")
        if (Build.VERSION.SDK_INT >= 33 &&
            context.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) return fail(
            "AUTHORIZATION_PENDING",
            "通知权限未授予，先请用户在系统设置里允许 M·Aigent 发送通知。",
        )
        val conversationId = args.optString("conversationId").take(256)
        val manager = context.getSystemService(NotificationManager::class.java)
        // 3.0.9: heads-up needs IMPORTANCE_HIGH; channel importance
        // is immutable after creation, so v2 replaces the old
        // DEFAULT channel (deleted below) instead of editing it.
        val channelId = "maigent_host_notify_v2"
        if (Build.VERSION.SDK_INT >= 26) {
            manager.createNotificationChannel(
                NotificationChannel(
                    channelId, "M·Aigent 通知", NotificationManager.IMPORTANCE_HIGH,
                ).apply { description = "AI 发送的系统通知，可直接回复" },
            )
            manager.deleteNotificationChannel("maigent_host_notify")
        }
        // Optional stable id: same id updates/replaces the entry
        // instead of stacking a new one every time.
        val stableId = args.optString("id").take(128)
        val notificationId = if (stableId.isNotEmpty())
            200_000 + (stableId.hashCode() and 0x3fff_ffff) % 900_000
        else (System.currentTimeMillis() % Int.MAX_VALUE).toInt()
        val builder = android.app.Notification.Builder(context, channelId)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(android.app.Notification.BigTextStyle().bigText(text))
            // Tap opens the app (and the bound conversation);
            // without a content intent the tap did nothing.
            .setContentIntent(NotifyReply.openIntent(context, conversationId, notificationId))
            .setAutoCancel(true)
        if (conversationId.isNotEmpty()) {
            builder.addAction(
                NotifyReply.action(context, conversationId, notificationId, channelId, title),
            )
        }
        manager.notify(notificationId, builder.build())
        return ok("通知已发送：$title", JSONObject().put("posted", true))
    }

    /**
     * host.task.notify (3.0.4): server-initiated task-end entry,
     * posted only while the app is not in the foreground. A skip
     * (foreground / no notification permission) is still ok=true —
     * the service must never treat it as a task failure.
     */
    private fun taskNotify(args: JSONObject): JSONObject {
        val title = args.optString("title", "后台任务").take(120)
        val text = args.optString("text").take(300)
        if (text.isEmpty()) return fail("INVALID_ARGUMENT", "task.notify 需要 text。")
        val skipped = TaskNotification.post(
            context,
            title = title,
            text = text,
            conversationId = args.optString("conversationId").take(256),
            groupKey = args.optString("groupKey").take(256),
            notificationKey = args.optString("notificationKey").take(256),
        )
        return if (skipped == null) {
            ok("任务结束通知已发送：$title", JSONObject().put("posted", true))
        } else {
            ok(
                "任务结束通知未发送（$skipped）",
                JSONObject().put("posted", false).put("reason", skipped),
            )
        }
    }

    private fun appList(): JSONObject {
        val pm = context.packageManager
        val apps = pm.getInstalledApplications(PackageManager.GET_META_DATA)
            .filter { pm.getLaunchIntentForPackage(it.packageName) != null }
            .map { JSONObject().put("package", it.packageName)
                .put("label", pm.getApplicationLabel(it).toString()) }
        // Degraded visibility must not read as "the phone has one
        // app": say so when the list is implausibly short.
        val hint = if (apps.size <= 1)
            "，可能未授予应用列表权限（宿主「设置」页可查看）" else ""
        return ok("共 ${apps.size} 个可启动应用$hint", JSONArray(apps))
    }

    private fun clipboardRead(): JSONObject {
        val clipboard = context.getSystemService(android.content.ClipboardManager::class.java)
        val text = clipboard.primaryClip?.takeIf { it.itemCount > 0 }
            ?.getItemAt(0)?.coerceToText(context)?.toString() ?: ""
        return ok(if (text.isEmpty()) "剪贴板为空" else text, text)
    }

    private fun clipboardWrite(args: JSONObject): JSONObject {
        val text = args.optString("text")
        if (text.isEmpty()) return fail("INVALID_ARGUMENT", "clipboard.write 需要 text。")
        val clipboard = context.getSystemService(android.content.ClipboardManager::class.java)
        clipboard.setPrimaryClip(android.content.ClipData.newPlainText("M-Aigent", text))
        return ok("已写入剪贴板")
    }

    private fun respond(sock: Socket, status: Int, json: JSONObject) {
        val payload = json.toString().toByteArray(Charsets.UTF_8)
        val head = "HTTP/1.1 $status OK\r\nContent-Type: application/json; charset=utf-8\r\n" +
            "Content-Length: ${payload.size}\r\nConnection: close\r\n\r\n"
        val out = sock.getOutputStream()
        out.write(head.toByteArray(Charsets.UTF_8))
        out.write(payload)
        out.flush()
    }
}

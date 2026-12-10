package com.maigent.host

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.Executors

/**
 * Own-bridge host channel server: loopback-only HTTP on 127.0.0.1:3190.
 * Protocol v1 (see apps/core/own-bridge.mjs):
 *   GET  /bridge/v1/health -> { protocol, host, capabilities }
 *   POST /bridge/v1/invoke -> { ok, state, code, output, value? }
 * Token travels only in the X-M-Aigent-Bridge-Token header. When a token
 * is configured in the app, requests without a matching header get 401.
 * Capabilities needing accessibility / screen-capture grants are declared
 * as pending: invoke returns AUTHORIZATION_PENDING honestly.
 */
class BridgeServer(private val context: Context) {
    @Volatile private var running = false
    private var socket: ServerSocket? = null
    private val pool = Executors.newCachedThreadPool()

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
                val reader = BufferedReader(InputStreamReader(sock.getInputStream(), Charsets.UTF_8))
                val requestLine = reader.readLine() ?: return
                val parts = requestLine.split(" ")
                val method = parts.getOrNull(0) ?: ""
                val path = parts.getOrNull(1) ?: ""
                val headers = mutableMapOf<String, String>()
                while (true) {
                    val line = reader.readLine() ?: break
                    if (line.isEmpty()) break
                    val idx = line.indexOf(':')
                    if (idx > 0) headers[line.substring(0, idx).trim().lowercase()] =
                        line.substring(idx + 1).trim()
                }
                val length = headers["content-length"]?.toIntOrNull() ?: 0
                val bodyChars = CharArray(length.coerceIn(0, 1_048_576))
                var read = 0
                while (read < bodyChars.size) {
                    val n = reader.read(bodyChars, read, bodyChars.size - read)
                    if (n < 0) break
                    read += n
                }
                val body = String(bodyChars, 0, read)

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
        val enabledPending = pendingAuthorization.filter { enabled(it) }
        val disabled = (implemented + pendingAuthorization).filter { !enabled(it) }
        val host = JSONObject()
            .put("name", "M-Aigent Android 宿主")
            .put("platform", "android")
            .put("version", Components.APP_VERSION)
            .put("pendingAuthorization", JSONArray(enabledPending))
            .put("disabled", JSONArray(disabled))
        return JSONObject()
            .put("protocol", 1)
            .put("host", host)
            .put(
                "capabilities",
                JSONArray(implemented.filter { enabled(it) } + enabledPending),
            )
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
        return when (capability) {
            "host.device.describe" -> ok("设备信息", JSONObject()
                .put("manufacturer", Build.MANUFACTURER)
                .put("model", Build.MODEL)
                .put("androidVersion", Build.VERSION.RELEASE)
                .put("sdkInt", Build.VERSION.SDK_INT)
                .put("hostVersion", Components.APP_VERSION))
            "host.notify" -> notify(args)
            "host.app.list" -> appList()
            "host.clipboard.read" -> clipboardRead()
            "host.clipboard.write" -> clipboardWrite(args)
            in pendingAuthorization -> fail(
                "AUTHORIZATION_PENDING",
                "能力 $capability 需要无障碍/录屏等系统授权，宿主尚未获得授权；不要重试，先请用户在宿主 App 里开启对应授权。",
            )
            else -> fail("CAPABILITY_NOT_FOUND", "宿主未声明能力 $capability。")
        }
    }

    private fun notify(args: JSONObject): JSONObject {
        val title = args.optString("title", "M·Aigent")
        val text = args.optString("text")
        if (text.isEmpty()) return fail("INVALID_ARGUMENT", "notify 需要 text。")
        val manager = context.getSystemService(NotificationManager::class.java)
        val channelId = "maigent_host_notify"
        if (Build.VERSION.SDK_INT >= 26) {
            manager.createNotificationChannel(
                NotificationChannel(channelId, "M·Aigent 通知", NotificationManager.IMPORTANCE_DEFAULT)
            )
        }
        val notification = android.app.Notification.Builder(context, channelId)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle(title)
            .setContentText(text)
            .setAutoCancel(true)
            .build()
        manager.notify((System.currentTimeMillis() % Int.MAX_VALUE).toInt(), notification)
        return ok("通知已发送：$title")
    }

    private fun appList(): JSONObject {
        val pm = context.packageManager
        val apps = pm.getInstalledApplications(PackageManager.GET_META_DATA)
            .filter { pm.getLaunchIntentForPackage(it.packageName) != null }
            .map { JSONObject().put("package", it.packageName)
                .put("label", pm.getApplicationLabel(it).toString()) }
        return ok("共 ${apps.size} 个可启动应用", JSONArray(apps))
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

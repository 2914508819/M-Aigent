package com.maigent.host

import android.content.Context
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.zip.ZipInputStream

/**
 * Downloadable runtime components: only the Node runtime and Magpie
 * (first-launch download from a configurable base URL, default the
 * GitHub Release of this repo). The service code itself is pulled
 * and built by SourcePull since 0.2.5.0, not shipped as a bundle.
 * An optional components.json at the base URL provides exact
 * sizes + SHA-256 for verification.
 */
object Components {
    // Component bundle version, decoupled from the app version: bumping
    // the APK must not orphan already-downloaded components (serverDir
    // is versioned by this) or point downloads at a nonexistent Release.
    const val VERSION = "0.2.5.6" // 3.6.4: log-thread static-destructor terminate on JS process.exit; stamp forces node redownload
    const val APP_VERSION = "3.6.8"
    const val DEFAULT_BASE_URL =
        "https://github.com/2914508819/M-Aigent/releases/download/v$VERSION/"

    data class Spec(
        val id: String,
        val title: String,
        val file: String,
        val approxSize: String,
        val required: Boolean,
        val check: (Context) -> Boolean,
    )

    val specs = listOf(
        Spec("node", "Node 运行时 (arm64)", "node-runtime-arm64.zip", "约 23 MB", true) {
            // Version stamp (3.6.3): an older downloaded runtime
            // (pre node_bridge fixes) must not silently keep
            // serving; missing/stale stamp = not ready, the UI
            // offers the redownload. Magpie/OCR are unaffected.
            nodeDir(it).resolve("libc++_shared.so").isFile &&
                nodeDir(it).resolve("libnode.so").isFile &&
                nodeDir(it).resolve("libnodebridge.so").isFile &&
                nodeDir(it).resolve(".component-version").let { stamp ->
                    stamp.isFile && stamp.readText().trim() == VERSION
                }
        },
        Spec("magpie", "Magpie 模型管理 (arm64)", "magpie-arm64.zip", "约 40 MB", false) {
            magpieFile(it).isFile
        },
        // ML Kit 中文 OCR (3.5.6): same download channel as Node/
        // Magpie, optional — only the 自动/OCR识别 locate modes
        // need it. Payload zip (dex + model assets) + native lib,
        // dynamically loaded by OcrEngine; never bundled in the APK.
        Spec("ocr", "ML Kit 中文 OCR (arm64)", "mlkit-ocr-arm64.zip", "约 7 MB", false) {
            ocrPayload(it).isFile && ocrNativeLib(it).isFile
        },
    )

    fun baseDir(context: Context) = File(context.filesDir, "components")
    fun nodeDir(context: Context) = File(baseDir(context), "node")
    /** Pulled source tree (or legacy bundle until first pull). */
    fun serverDir(context: Context) = SourcePull.activeDir(context)
    fun serverEntry(context: Context) = File(serverDir(context), "apps/server/server.mjs")
    fun magpieFile(context: Context) = File(baseDir(context), "magpie/magpie")
    fun ocrDir(context: Context) = File(baseDir(context), "ocr")
    /** Dex + ML Kit model assets; loaded read-only (Android 14 W^X). */
    fun ocrPayload(context: Context) = File(ocrDir(context), "payload.zip")
    fun ocrNativeLibDir(context: Context) = File(ocrDir(context), "lib/arm64-v8a")
    fun ocrNativeLib(context: Context) =
        File(ocrNativeLibDir(context), "libmlkit_google_ocr_pipeline.so")
    fun dataDir(context: Context) = File(context.filesDir, "data")
    fun workspaceDir(context: Context) = File(context.filesDir, "workspace")
    fun logFile(context: Context) = BootLog.currentFile(context)

    /**
     * Startable = Node runtime downloaded + service source pulled
     * and built (or legacy bundle). Magpie stays optional.
     */
    fun requiredReady(context: Context) =
        specs.filter { it.required }.all { it.check(context) } &&
            SourcePull.sourceReady(context)

    fun runtimeReady(context: Context) =
        specs.filter { it.required }.all { it.check(context) }

    /** Absolute paths + existence of every required file, for logs/UI. */
    fun diagnostics(context: Context): String {
        val files = listOf(
            nodeDir(context).resolve("libnode.so"),
            nodeDir(context).resolve("libnodebridge.so"),
            nodeDir(context).resolve("libc++_shared.so"),
            serverEntry(context),
            magpieFile(context),
            ocrPayload(context),
            ocrNativeLib(context),
        )
        return files.joinToString("\n") { file ->
            "${file.absolutePath} exists=${file.isFile} size=${if (file.isFile) file.length() else -1}"
        }
    }

    /**
     * Start a fresh log session: brand-new empty log file, old
     * session files deleted, stale processes' late lines dropped
     * (see BootLog). Called on manual start/restart, before
     * NodeService (re)launches.
     */
    fun markLogSession(context: Context, label: String = "本次启动") =
        BootLog.begin(context, label)

    fun logTail(context: Context, maxChars: Int = 16000): String = try {
        val file = logFile(context)
        if (!file.isFile) "(暂无日志)" else {
            // Read only the tail bytes; the log can grow unbounded.
            val keep = maxChars * 3L
            java.io.RandomAccessFile(file, "r").use { raf ->
                val start = maxOf(0L, raf.length() - keep)
                raf.seek(start)
                val bytes = ByteArray((raf.length() - start).toInt())
                raf.readFully(bytes)
                val text = String(bytes, Charsets.UTF_8)
                if (text.length <= maxChars) text else "…" + text.takeLast(maxChars)
            }
        }
    } catch (error: Exception) {
        "(日志读取失败：${error.message})"
    }

    fun baseUrl(context: Context): String =
        Prefs.downloadBaseUrl(context).ifBlank { DEFAULT_BASE_URL }
            .let { if (it.endsWith("/")) it else "$it/" }

    /** Optional manifest: {file: {size, sha256}}. Empty when unavailable. */
    fun fetchManifest(base: String): Map<String, Pair<Long, String>> = try {
        val conn = open("$base" + "components.json")
        if (conn.responseCode != 200) emptyMap() else {
            val json = JSONObject(conn.inputStream.bufferedReader().readText())
            json.keys().asSequence().associateWith { name ->
                val item = json.getJSONObject(name)
                item.optLong("size", -1L) to item.optString("sha256", "")
            }
        }
    } catch (_: Exception) {
        emptyMap()
    }

    private fun open(url: String): HttpURLConnection {
        var current = url
        repeat(5) {
            val conn = URL(current).openConnection() as HttpURLConnection
            conn.instanceFollowRedirects = false
            conn.connectTimeout = 15000
            conn.readTimeout = 60000
            conn.setRequestProperty("User-Agent", "M-Aigent-Host/$VERSION")
            val code = conn.responseCode
            if (code in 301..308) {
                current = conn.getHeaderField("Location") ?: error("重定向无地址")
                conn.disconnect()
            } else return conn
        }
        error("重定向过多")
    }

    /**
     * Downloads + verifies + unpacks one component. Progress is
     * (downloadedBytes, totalBytes or -1). Throws with a readable message.
     */
    fun download(
        context: Context,
        spec: Spec,
        base: String,
        manifest: Map<String, Pair<Long, String>>,
        onProgress: (Long, Long) -> Unit,
    ) {
        val conn = open(base + spec.file)
        check(conn.responseCode == 200) { "下载失败 HTTP ${conn.responseCode}：${spec.file}" }
        val total = conn.contentLengthLong
        val tmp = File(context.cacheDir, spec.file + ".part")
        tmp.parentFile?.mkdirs()
        val digest = MessageDigest.getInstance("SHA-256")
        var done = 0L
        conn.inputStream.use { input ->
            tmp.outputStream().use { output ->
                val buffer = ByteArray(64 * 1024)
                while (true) {
                    val read = input.read(buffer)
                    if (read < 0) break
                    output.write(buffer, 0, read)
                    digest.update(buffer, 0, read)
                    done += read
                    onProgress(done, total)
                }
            }
        }
        val expected = manifest[spec.file]
        if (expected != null) {
            if (expected.first > 0) check(done == expected.first) {
                "大小不符：${spec.file} 期望 ${expected.first}，实际 $done"
            }
            if (expected.second.isNotBlank()) {
                val actual = digest.digest().joinToString("") { "%02x".format(it) }
                check(actual.equals(expected.second, ignoreCase = true)) {
                    "SHA-256 校验失败：${spec.file}"
                }
            }
        }
        val target = when (spec.id) {
            "node" -> nodeDir(context)
            "ocr" -> ocrDir(context)
            else -> File(baseDir(context), "magpie")
        }
        unpack(tmp, target) { staging ->
            // Validate and seal before publication, not after the version stamp.
            if (spec.id == "node") NodeLibraries.prepare(staging)
        }
        tmp.delete()
        if (spec.id == "node") {
            File(target, ".component-version").writeText(VERSION)
        }
        if (spec.id == "magpie") magpieFile(context).setExecutable(true, false)
        // Android 14+ (targetSdk 34) refuses writable dex: the OCR
        // payload must be read-only before DexClassLoader touches it.
        if (spec.id == "ocr") ocrPayload(context).setReadOnly()
        check(spec.check(context)) { "解包后缺文件：${spec.title}" }
    }

    private fun unpack(zipFile: File, target: File, beforePublish: (File) -> Unit = {}) {
        val staging = File(target.parentFile, target.name + ".staging")
        staging.deleteRecursively(); staging.mkdirs()
        ZipInputStream(zipFile.inputStream().buffered()).use { zip ->
            while (true) {
                val item = zip.nextEntry ?: break
                val out = File(staging, item.name)
                require(out.canonicalPath.startsWith(staging.canonicalPath + File.separator)) {
                    "压缩包条目越界：${item.name}"
                }
                if (item.isDirectory) out.mkdirs() else {
                    out.parentFile?.mkdirs()
                    out.outputStream().use { zip.copyTo(it) }
                }
                zip.closeEntry()
            }
        }
        beforePublish(staging)
        target.deleteRecursively()
        check(staging.renameTo(target)) { "无法移动解包目录" }
    }
}

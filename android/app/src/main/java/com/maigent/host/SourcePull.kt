package com.maigent.host

import android.content.Context
import org.json.JSONObject
import java.io.File
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.zip.GZIPInputStream
import java.util.zip.ZipInputStream

/**
 * Pull-based service code management (0.2.5.0 direction change).
 *
 * The service code no longer ships as a Release component bundle.
 * The APK pulls a source archive from a configurable source, builds
 * it on-device with the embedded Node runtime, and manages
 * start/stop/update. Two source kinds:
 *
 * - git: a repository URL. There is no git binary on the phone, so
 *   the pull downloads the host's archive tarball for a ref
 *   (GitHub/Gitea style `/archive/refs/heads/<ref>.tar.gz`) and
 *   unpacks it. Trade-off vs real git: no history, no incremental
 *   fetch, no local commits — the pulled tree is a clean snapshot,
 *   which is exactly what a managed deployment wants. An archive
 *   URL pasted directly (.zip/.tar.gz/.tgz) is used as-is.
 * - server: the user's own server (git may be unreachable from
 *   mainland networks). Either a full archive URL, or a base URL
 *   under which `maigent-source.tar.gz` lives. Same archive format;
 *   a bundle that already contains apps/web/dist + node_modules
 *   skips the on-device build.
 *
 * Layout under filesDir:
 *   source/current   live tree the Node service runs from
 *   source/next      staging tree being pulled/built
 *   source/prev      previous tree, kept for rollback
 *   source/.deps-cache  downloaded dependency tarballs (build script)
 * A failed pull/build never touches `current`.
 */
object SourcePull {
    const val DEFAULT_GIT_URL = "https://github.com/2914508819/M-Aigent"
    const val DEFAULT_GIT_REF = "main"
    const val SERVER_ARCHIVE_NAME = "maigent-source.tar.gz"

    fun sourceRoot(context: Context) = File(context.filesDir, "source")
    fun currentDir(context: Context) = File(sourceRoot(context), "current")
    fun nextDir(context: Context) = File(sourceRoot(context), "next")
    fun prevDir(context: Context) = File(sourceRoot(context), "prev")

    /** Legacy Release-bundle tree (pre-0.2.5.0), used until first pull. */
    fun legacyDir(context: Context) =
        File(Components.baseDir(context), "server/${Components.VERSION}")

    /**
     * The tree the service should run from: pulled `current` when it
     * has an entry, else the legacy downloaded bundle so upgrading
     * the APK never strands a working install.
     */
    fun activeDir(context: Context): File {
        val current = currentDir(context)
        if (File(current, "apps/server/server.mjs").isFile) return current
        val legacy = legacyDir(context)
        if (File(legacy, "apps/server/server.mjs").isFile) return legacy
        return current
    }

    fun isLegacyActive(context: Context) = activeDir(context) == legacyDir(context)

    /** Entry + built frontend present: the service can start. */
    fun sourceReady(context: Context): Boolean {
        val dir = activeDir(context)
        return File(dir, "apps/server/server.mjs").isFile &&
            File(dir, "apps/web/dist/index.html").isFile
    }

    fun pulledVersion(context: Context): String? = try {
        val pkg = File(activeDir(context), "package.json")
        if (!pkg.isFile) null
        else JSONObject(pkg.readText()).optString("version").ifBlank { null }
    } catch (_: Exception) {
        null
    }

    private fun isArchiveUrl(url: String): Boolean {
        val path = url.substringBefore('?').lowercase()
        return path.endsWith(".zip") || path.endsWith(".tar.gz") ||
            path.endsWith(".tgz")
    }

    /** The concrete archive URL for the configured source. */
    fun archiveUrl(context: Context): String {
        return if (Prefs.pullSourceType(context) == "server") {
            val raw = Prefs.pullServerUrl(context).trim()
            check(raw.isNotBlank()) { "自有服务器地址未填写（设置页）" }
            if (isArchiveUrl(raw)) raw
            else raw.trimEnd('/') + "/" + SERVER_ARCHIVE_NAME
        } else {
            val raw = Prefs.pullGitUrl(context).trim()
                .ifBlank { DEFAULT_GIT_URL }
            if (isArchiveUrl(raw)) raw
            else {
                val repo = raw.removeSuffix("/").removeSuffix(".git")
                val ref = Prefs.pullGitRef(context).trim()
                    .ifBlank { DEFAULT_GIT_REF }
                "$repo/archive/refs/heads/$ref.tar.gz"
            }
        }
    }

    fun sourceDescription(context: Context): String =
        if (Prefs.pullSourceType(context) == "server") {
            "自有服务器 ${Prefs.pullServerUrl(context).ifBlank { "（未填写）" }}"
        } else {
            "git ${Prefs.pullGitUrl(context).ifBlank { DEFAULT_GIT_URL }}" +
                " @ ${Prefs.pullGitRef(context).ifBlank { DEFAULT_GIT_REF }}"
        }

    private fun open(
        url: String,
        connectTimeoutMs: Int = 15000,
        readTimeoutMs: Int = 120000,
    ): HttpURLConnection {
        var current = url
        repeat(6) {
            val conn = URL(current).openConnection() as HttpURLConnection
            conn.instanceFollowRedirects = false
            conn.connectTimeout = connectTimeoutMs
            conn.readTimeout = readTimeoutMs
            conn.setRequestProperty("User-Agent", "M-Aigent-Host/${Components.APP_VERSION}")
            // Version checks and source archives must never come
            // from a stale CDN/proxy cache (273 served after 274
            // was pushed).
            conn.setRequestProperty("Cache-Control", "no-cache")
            conn.setRequestProperty("Pragma", "no-cache")
            conn.useCaches = false
            val code = conn.responseCode
            if (code in 301..308) {
                val location = conn.getHeaderField("Location")
                    ?: error("重定向无地址")
                current = URL(URL(current), location).toString()
                conn.disconnect()
            } else return conn
        }
        error("重定向过多")
    }

    /**
     * Official version at the git source: package.json `version` on
     * the configured ref, read raw (GitHub raw / Gitea raw path).
     * Null when unreachable or not a repo URL — mainland git access
     * is hit-or-miss, so this never blocks or throws.
     */
    fun fetchCloudVersion(context: Context): String? = try {
        if (Prefs.pullSourceType(context) == "server") {
            null
        } else {
            val raw = Prefs.pullGitUrl(context).trim().ifBlank { DEFAULT_GIT_URL }
            if (isArchiveUrl(raw)) {
                null
            } else {
                val repo = raw.removeSuffix("/").removeSuffix(".git")
                val ref = Prefs.pullGitRef(context).trim().ifBlank { DEFAULT_GIT_REF }
                val url = if (repo.contains("://github.com/")) {
                    "https://raw.githubusercontent.com/" +
                        repo.substringAfter("://github.com/") + "/$ref/package.json"
                } else {
                    "$repo/raw/branch/$ref/package.json"
                }
                val conn = open(
                    "$url?maigent_ts=${System.currentTimeMillis()}",
                    connectTimeoutMs = 8000, readTimeoutMs = 8000,
                )
                if (conn.responseCode != 200) {
                    null
                } else {
                    val text = conn.inputStream.bufferedReader().use { reader ->
                        val buffer = CharArray(65536)
                        val read = reader.read(buffer)
                        if (read < 0) "" else String(buffer, 0, read)
                    }
                    JSONObject(text).optString("version").ifBlank { null }
                }
            }
        }
    } catch (_: Exception) {
        null
    }

    /**
     * Download + unpack the archive into `source/next` (staging).
     * Returns the staged tree. Throws with a readable message;
     * `current` is untouched on failure.
     */
    fun pullToStaging(
        context: Context,
        onProgress: (Long, Long) -> Unit,
    ): File {
        val base = archiveUrl(context)
        val url = base + (if (base.contains('?')) "&" else "?") +
            "maigent_ts=${System.currentTimeMillis()}"
        BootLog.append(context, "拉取源：${sourceDescription(context)}")
        BootLog.append(context, "归档地址：$url")
        val conn = open(url)
        check(conn.responseCode == 200) {
            "拉取失败 HTTP ${conn.responseCode}（源不可达时可在设置页切自有服务器）"
        }
        val total = conn.contentLengthLong
        val tmp = File(context.cacheDir, "maigent-source.archive.part")
        tmp.parentFile?.mkdirs()
        var done = 0L
        conn.inputStream.use { input ->
            tmp.outputStream().use { output ->
                val buffer = ByteArray(64 * 1024)
                while (true) {
                    val read = input.read(buffer)
                    if (read < 0) break
                    output.write(buffer, 0, read)
                    done += read
                    onProgress(done, total)
                }
            }
        }
        BootLog.append(context, "归档下载完成 ${done / 1048576} MB，解包…")

        val staging = nextDir(context)
        staging.deleteRecursively()
        staging.mkdirs()
        try {
            unpackArchive(tmp, staging)
        } finally {
            tmp.delete()
        }
        // GitHub archives wrap everything in <repo>-<ref>/; a bundle
        // from the user's server may or may not. Normalize both.
        val root = findSourceRoot(staging)
            ?: error("归档里找不到 package.json + apps/server/server.mjs，不是 M-Aigent 源码包")
        if (root != staging) {
            val flattened = File(sourceRoot(context), "next-flat")
            flattened.deleteRecursively()
            check(root.renameTo(flattened)) { "无法整理解包目录" }
            staging.deleteRecursively()
            check(flattened.renameTo(staging)) { "无法整理解包目录" }
        }
        val version = try {
            JSONObject(File(staging, "package.json").readText())
                .optString("version")
        } catch (_: Exception) {
            ""
        }
        BootLog.append(context, "解包完成，源码版本 ${version.ifBlank { "未知" }}。")
        return staging
    }

    private fun findSourceRoot(dir: File): File? {
        fun isRoot(candidate: File) =
            File(candidate, "package.json").isFile &&
                File(candidate, "apps/server/server.mjs").isFile
        if (isRoot(dir)) return dir
        val children = dir.listFiles()?.filter { it.isDirectory } ?: return null
        return children.singleOrNull()?.takeIf { isRoot(it) }
    }

    /** True when the staged tree still needs the on-device build. */
    fun needsBuild(staging: File): Boolean {
        val dist = File(staging, "apps/web/dist/index.html").isFile
        val deps = listOf(
            "@modelcontextprotocol/client", "ajv", "ajv-formats", "yaml",
        ).all { File(staging, "node_modules/$it/package.json").isFile }
        return !(dist && deps)
    }

    /**
     * Atomically promote staging to current, keeping the old tree
     * as prev for rollback. Call only after a successful build and
     * with the Node service stopped.
     */
    fun promote(context: Context) {
        val staging = nextDir(context)
        check(File(staging, "apps/server/server.mjs").isFile) { "暂存源码不完整" }
        val current = currentDir(context)
        val prev = prevDir(context)
        prev.deleteRecursively()
        if (current.exists()) {
            check(current.renameTo(prev)) { "无法保留旧版本目录" }
        }
        check(staging.renameTo(current)) { "无法切换到新源码目录" }
        BootLog.append(
            context,
            "源码已切换到新版本 ${pulledVersion(context) ?: ""}（旧版保留在 source/prev）。",
        )
    }

    // ---------- archive unpacking (zip + tar.gz, zip-slip safe) ----------

    private fun unpackArchive(archive: File, target: File) {
        val magic = archive.inputStream().use { input ->
            val head = ByteArray(4)
            val read = input.read(head)
            head.copyOf(maxOf(read, 0))
        }
        val isZip = magic.size >= 2 && magic[0] == 'P'.code.toByte() &&
            magic[1] == 'K'.code.toByte()
        val isGzip = magic.size >= 2 && magic[0] == 0x1f.toByte() &&
            magic[1] == 0x8b.toByte()
        when {
            isZip -> unpackZip(archive, target)
            isGzip -> unpackTarGz(archive, target)
            else -> error("归档格式不认识（只支持 .zip / .tar.gz）")
        }
    }

    private fun safeOut(target: File, name: String): File? {
        val out = File(target, name)
        val canonicalTarget = target.canonicalPath
        return if (out.canonicalPath == canonicalTarget ||
            out.canonicalPath.startsWith(canonicalTarget + File.separator)
        ) out else null
    }

    private fun unpackZip(archive: File, target: File) {
        ZipInputStream(archive.inputStream().buffered()).use { zip ->
            while (true) {
                val item = zip.nextEntry ?: break
                val out = safeOut(target, item.name)
                if (out != null) {
                    if (item.isDirectory) out.mkdirs() else {
                        out.parentFile?.mkdirs()
                        out.outputStream().use { zip.copyTo(it) }
                    }
                }
                zip.closeEntry()
            }
        }
    }

    private fun unpackTarGz(archive: File, target: File) {
        GZIPInputStream(archive.inputStream().buffered()).use { input ->
            unpackTar(input, target)
        }
    }

    /** Minimal ustar reader: regular files/dirs, GNU longname, pax path. */
    private fun unpackTar(input: InputStream, target: File) {
        val header = ByteArray(512)
        var longName: String? = null
        var paxPath: String? = null
        fun readFully(buffer: ByteArray, length: Int): Boolean {
            var offset = 0
            while (offset < length) {
                val read = input.read(buffer, offset, length - offset)
                if (read < 0) return false
                offset += read
            }
            return true
        }
        fun field(start: Int, length: Int): String {
            var end = start
            while (end < start + length && header[end] != 0.toByte()) end++
            return String(header, start, end - start, Charsets.UTF_8)
        }
        while (readFully(header, 512)) {
            if (header.all { it == 0.toByte() }) break
            var name = field(0, 100)
            val prefix = field(345, 155)
            if (prefix.isNotBlank()) name = "$prefix/$name"
            val size = field(124, 12).trim().toLongOrNull(8) ?: 0L
            val type = header[156].toInt().toChar()
            val blocks = ((size + 511) / 512) * 512
            when (type) {
                'L', 'x', 'g' -> {
                    val data = ByteArray(blocks.toInt())
                    if (!readFully(data, data.size)) break
                    val text = String(data, 0, size.toInt(), Charsets.UTF_8)
                    if (type == 'L') longName = text.trimEnd('\u0000')
                    if (type == 'x') {
                        Regex(" path=([^\n]+)").find(text)?.let {
                            paxPath = it.groupValues[1]
                        }
                    }
                }
                '5' -> {
                    val dirName = paxPath ?: longName ?: name
                    longName = null; paxPath = null
                    safeOut(target, dirName)?.mkdirs()
                    skipFully(input, blocks)
                }
                '0', '\u0000', '7' -> {
                    val fileName = paxPath ?: longName ?: name
                    longName = null; paxPath = null
                    val out = safeOut(target, fileName)
                    if (out == null) {
                        skipFully(input, blocks)
                    } else {
                        out.parentFile?.mkdirs()
                        out.outputStream().use { output ->
                            var remaining = size
                            val buffer = ByteArray(64 * 1024)
                            while (remaining > 0) {
                                val read = input.read(
                                    buffer, 0,
                                    minOf(buffer.size.toLong(), remaining).toInt(),
                                )
                                if (read < 0) break
                                output.write(buffer, 0, read)
                                remaining -= read
                            }
                        }
                        skipFully(input, blocks - size)
                    }
                }
                else -> {
                    longName = null; paxPath = null
                    skipFully(input, blocks)
                }
            }
        }
    }

    private fun skipFully(input: InputStream, bytes: Long) {
        var remaining = bytes
        val buffer = ByteArray(64 * 1024)
        while (remaining > 0) {
            val read = input.read(
                buffer, 0, minOf(buffer.size.toLong(), remaining).toInt(),
            )
            if (read < 0) return
            remaining -= read
        }
    }
}

package com.maigent.host

import android.content.Context
import org.json.JSONObject
import java.io.File
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID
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

    // Retired paths pruned from every staged tree (3.7.1). The
    // remote repo still carries these deleted-locally files
    // (snapshot pushes cannot delete), so every pull archive
    // re-imports them: the stale dsha test then fails the device
    // full suite against the current settings contract. Prune
    // at staging so slots never contain them again.
    private val RETIRED_PATHS = listOf(
        "apps/core/dsha-bridge.mjs",
        "tests/dsha-bridge.test.mjs",
    )

    private fun pruneRetired(staging: File) {
        for (rel in RETIRED_PATHS) {
            val file = File(staging, rel)
            if (file.exists()) file.deleteRecursively()
        }
    }

    fun sourceRoot(context: Context) = File(context.filesDir, "source")
    fun nextDir(context: Context) = File(sourceRoot(context), "next")

    // ---------- A/B slots (3.4.0, like phone OTA) ----------
    // source/slot-a, source/slot-b, source/slot-state.json.
    // Update writes the inactive slot, then flips active; the old
    // slot stays untouched as the fallback. A slot that has not
    // passed a health check yet is "pending boot": if it never
    // comes up, the watchdog flips back to the last good slot.
    // Manual switch is the same flip, driven from the host UI.

    fun slotDir(context: Context, slot: String) =
        File(sourceRoot(context), "slot-$slot")

    private fun slotStateFile(context: Context) =
        File(sourceRoot(context), "slot-state.json")

    private fun readSlotState(context: Context): JSONObject = try {
        JSONObject(slotStateFile(context).readText())
    } catch (_: Exception) {
        JSONObject()
    }

    private fun writeSlotState(context: Context, state: JSONObject) {
        sourceRoot(context).mkdirs()
        slotStateFile(context).writeText(state.toString())
    }

    /** One-time migration: current -> slot-a, prev -> slot-b. */
    @Synchronized
    fun ensureSlots(context: Context) {
        val a = slotDir(context, "a")
        val b = slotDir(context, "b")
        val legacyCurrent = File(sourceRoot(context), "current")
        val legacyPrev = File(sourceRoot(context), "prev")
        if (!a.exists() && legacyCurrent.exists()) legacyCurrent.renameTo(a)
        if (!b.exists() && legacyPrev.exists()) legacyPrev.renameTo(b)
        if (!slotStateFile(context).isFile) {
            writeSlotState(
                context,
                JSONObject().put("active", "a").put("lastGood", "a")
                    .put("pendingBoot", false).put("bootAttempts", 0),
            )
        }
    }

    fun activeSlot(context: Context): String {
        ensureSlots(context)
        return readSlotState(context).optString("active", "a")
            .takeIf { it == "a" || it == "b" } ?: "a"
    }

    fun otherSlot(slot: String) = if (slot == "a") "b" else "a"

    fun slotVersion(context: Context, slot: String): String? =
        versionOf(slotDir(context, slot)).ifBlank { null }

    // ---------- build identity (3.4.5) ----------
    // Every promote stamps a unique buildId into the slot root;
    // health must echo version AND buildId to confirm, so a
    // same-version rebuild cannot pass as the pending slot.
    fun slotBuildId(context: Context, slot: String): String? = try {
        JSONObject(File(slotDir(context, slot), ".maigent-build.json").readText())
            .optString("buildId").ifBlank { null }
    } catch (_: Exception) { null }

    fun stampBuildId(dir: File): String {
        val buildId = "b" + System.currentTimeMillis().toString(36) + "-" +
            UUID.randomUUID().toString().take(8)
        try {
            File(dir, ".maigent-build.json").writeText(
                JSONObject().put("buildId", buildId)
                    .put("version", versionOf(dir))
                    .put("stampedAt", System.currentTimeMillis()).toString(),
            )
        } catch (_: Exception) {
        }
        return buildId
    }

    fun slotReady(context: Context, slot: String): Boolean {
        val dir = slotDir(context, slot)
        return File(dir, "apps/server/server.mjs").isFile &&
            File(dir, "apps/web/dist/index.html").isFile
    }

    fun pendingBoot(context: Context): Boolean =
        readSlotState(context).optBoolean("pendingBoot", false)

    /**
     * When the pending slot was first actually started (epoch ms),
     * 0 when no slot is pending or it has not been started yet.
     * The watchdog's boot-failure deadline runs from this stamp:
     * NOT from the last Node (re)start (backoff restarts reset that
     * clock every ~65s, so a 120s deadline based on it could never
     * fire, 3.4.2) and NOT from when the slot was flipped in
     * (update now, start 3 minutes later, and the slot was judged
     * failed ~5s after its first start, 3.4.3). Only
     * [markPendingBootStarted] stamps it, once, at first start.
     * A pending state written before pendingStarted existed counts
     * as not started yet: the clock restarts at its next start,
     * which can only delay a fallback, never cause a false one.
     */
    fun pendingSince(context: Context): Long {
        val state = readSlotState(context)
        if (!state.optBoolean("pendingBoot", false)) return 0L
        if (!state.optBoolean("pendingStarted", false)) return 0L
        return state.optLong("pendingSince", 0L)
    }

    /**
     * First actual start of the pending slot: stamp the fallback
     * deadline clock. Called from every Node start path; only the
     * first call after a flip stamps, retries keep the original
     * stamp so the 120s deadline still fires.
     *
     * Also records the bootId of whatever process is answering
     * health right now, before the new slot's Node is launched
     * (3.4.4): that process cannot be the new slot's, so its
     * bootId is excluded from confirmation. This covers pending
     * slots whose code predates the boot nonce (manual switch /
     * snapshot rollback to an old slot), where version alone
     * cannot tell a same-version old process apart. Callers run
     * on IO/scheduler threads; a failed probe just records
     * nothing and the nonce check still guards >= 3.4.4 slots.
     */
    @Synchronized
    fun markPendingBootStarted(context: Context) {
        val state = readSlotState(context)
        if (!state.optBoolean("pendingBoot", false)) return
        if (state.optBoolean("pendingStarted", false)) return
        state.put("pendingStarted", true)
        state.put("pendingSince", System.currentTimeMillis())
        // Pending state written by a pre-3.4.4 host has no nonce;
        // mint one now so the first start under this host carries it.
        if (state.optString("pendingNonce").isBlank()) {
            state.put("pendingNonce", UUID.randomUUID().toString())
        }
        val staleBootId = ServiceProbe.health(Prefs.serviceUrl(context))?.bootId
        if (!staleBootId.isNullOrBlank()) state.put("staleBootId", staleBootId)
        writeSlotState(context, state)
    }

    /** Version the running service must report to confirm the pending slot. */
    fun expectedBootVersion(context: Context): String? =
        if (pendingBoot(context)) slotVersion(context, activeSlot(context)) else null

    private fun versionAtLeast(version: String?, want: List<Int>): Boolean {
        val parts = version?.split('.')?.map { it.toIntOrNull() ?: return false }
            ?: return false
        for (i in want.indices) {
            val part = parts.getOrElse(i) { 0 }
            if (part != want[i]) return part > want[i]
        }
        return true
    }

    /** True when [version] is >= 3.4.4, i.e. its server echoes the boot nonce. */
    private fun supportsBootNonce(version: String?): Boolean =
        versionAtLeast(version, listOf(3, 4, 4))

    /**
     * True when [version] is >= 3.4.5, i.e. its server echoes the
     * buildId stamp in /api/health. Older trees promoted by a
     * >= 3.4.5 host carry a stamp their server cannot echo
     * (3.4.7): requiring it made a manually switched / rolled
     * back old slot unconfirmable, so the watchdog flipped back
     * to the newest slot and the next update overwrote the old
     * one — slots always ended up as the latest two versions.
     */
    private fun supportsBuildId(version: String?): Boolean =
        versionAtLeast(version, listOf(3, 4, 5))

    /**
     * Boot-instance nonce the pending slot's process must echo in
     * /api/health to confirm (3.4.4), or null when no nonce check
     * applies: no slot pending, or the pending slot's code predates
     * the nonce (manual switch / rollback to a < 3.4.4 slot — those
     * confirm by version + stale-bootId exclusion instead, so
     * rescue to an old slot keeps working). A nonce-capable slot
     * with no nonce minted yet (pending state from a pre-3.4.4
     * host, not yet started under this one) returns "" — a value
     * no process can echo — so an old process cannot confirm the
     * slot in the window before its first start mints one.
     */
    fun expectedBootNonce(context: Context): String? {
        val state = readSlotState(context)
        if (!state.optBoolean("pendingBoot", false)) return null
        if (!supportsBootNonce(slotVersion(context, state.optString("active", "a")))) {
            return null
        }
        return state.optString("pendingNonce")
    }

    /**
     * Nonce NodeService hands the next Node start via
     * MAIGENT_BOOT_NONCE: the pending slot's nonce, or null on a
     * normal start (the server then reports bootNonce null).
     */
    fun pendingBootNonce(context: Context): String? {
        val state = readSlotState(context)
        if (!state.optBoolean("pendingBoot", false)) return null
        return state.optString("pendingNonce").ifBlank { null }
    }

    /**
     * Whether [health] proves the pending slot's own process is
     * the one answering: version must match the slot (3.4.3), the
     * boot nonce must match this flip's nonce when the slot
     * supports it (3.4.4 — a same-version old process carries a
     * different or no nonce), and the answering bootId must not
     * be the process that was already answering before the new
     * slot's first start. True when no slot is pending.
     */
    fun confirmMatches(context: Context, health: ServiceProbe.Health): Boolean {
        val state = readSlotState(context)
        if (!state.optBoolean("pendingBoot", false)) return true
        val expectedVersion = slotVersion(context, state.optString("active", "a"))
        if (expectedVersion != null && health.version != expectedVersion) return false
        val expectedNonce = expectedBootNonce(context)
        if (expectedNonce != null && health.bootNonce != expectedNonce) return false
        // buildId (3.4.5): when the pending slot carries a stamp
        // AND its server can echo it (>= 3.4.5), the answering
        // process must echo it, so same-version rebuilds are told
        // apart. An older tree stamped by a newer host cannot
        // echo it (3.4.7): version + stale-bootId exclusion guard
        // those, like the boot nonce above — otherwise a manual
        // switch to an old slot could never confirm and always
        // fell back to the newest slot.
        val expectedBuildId = if (supportsBuildId(expectedVersion)) {
            slotBuildId(context, state.optString("active", "a"))
        } else {
            null
        }
        if (expectedBuildId != null && health.buildId != expectedBuildId) return false
        val staleBootId = state.optString("staleBootId")
        if (staleBootId.isNotBlank() && health.bootId == staleBootId) return false
        return true
    }

    /**
     * Guard for writes into the inactive slot (update promote,
     * snapshot rollback): while the active slot is still pending
     * boot confirmation, the inactive slot holds the last good
     * version — overwriting it would destroy the only fallback,
     * so a second failed update could strand the install (3.4.3).
     * No guard when there is no ready fallback to protect.
     */
    fun checkInactiveSlotWritable(context: Context) {
        val state = readSlotState(context)
        if (!state.optBoolean("pendingBoot", false)) return
        val active = state.optString("active", "a")
        val lastGood = state.optString("lastGood", otherSlot(active))
        if (lastGood == active || !slotReady(context, lastGood)) return
        error(
            "槽位 ${active.uppercase()}（${slotVersion(context, active) ?: ""}）尚未确认健康，" +
                "不能覆盖保底槽位 ${lastGood.uppercase()}（${slotVersion(context, lastGood) ?: ""}）。" +
                "先启动确认新槽位，或切回旧槽位，再更新。",
        )
    }

    /**
     * Slot the user manually switched to (3.4.7): an update must
     * never overwrite it. Without this, A/B rotation alone meant
     * two updates after a manual switch replaced the chosen slot,
     * so the slots always locked onto the latest two versions.
     * The pin moves when the user manually switches again.
     */
    fun pinnedSlot(context: Context): String? =
        readSlotState(context).optString("pinnedSlot")
            .takeIf { it == "a" || it == "b" }

    /**
     * Guard for update writes (pull promote, local update): the
     * inactive-slot guard above, plus the manually pinned slot
     * is never the overwrite target. Snapshot rollback is an
     * explicit manual rescue and stays exempt.
     */
    fun checkPromoteTargetWritable(context: Context) {
        checkInactiveSlotWritable(context)
        val target = otherSlot(activeSlot(context))
        if (pinnedSlot(context) == target) {
            error(
                "槽位 ${target.uppercase()}（${slotVersion(context, target) ?: ""}）是手动切换保留的，" +
                    "更新不能覆盖它。先手动切回该槽位再更新（新版写另一槽），" +
                    "或手动切到另一槽位解除保留。",
            )
        }
    }

    /** Flip active slot. New slot must prove itself via health. */
    @Synchronized
    fun setActiveSlot(
        context: Context,
        slot: String,
        pending: Boolean = true,
        manual: Boolean = false,
    ) {
        ensureSlots(context)
        val state = readSlotState(context)
        state.put("active", slot)
        // Manual switch pins the chosen slot (3.4.7): updates
        // write the other slot and must not replace this one.
        if (manual) state.put("pinnedSlot", slot)
        state.put("pendingBoot", pending)
        state.put("bootAttempts", 0)
        // Deadline clock starts at first actual start, not at flip.
        state.put("pendingStarted", false)
        state.put("pendingSince", 0L)
        // Fresh boot-instance nonce per flip (3.4.4): only a process
        // started for this pending slot carries it, so a still-running
        // old process — even a same-version rebuild — cannot confirm.
        state.put("pendingNonce", if (pending) UUID.randomUUID().toString() else "")
        state.put("staleBootId", "")
        writeSlotState(context, state)
        BootLog.append(
            context,
            "启动槽位切换到 ${slot.uppercase()}（${slotVersion(context, slot) ?: "空"}）" +
                if (pending) "，待健康检查确认。" else "。",
        )
    }

    /**
     * Health check passed: active slot becomes the last good one.
     * [health] must prove the pending slot's own process is
     * answering (see [confirmMatches]): version match (3.4.3),
     * boot-nonce match (3.4.4), and not the pre-start process.
     * A still-running old process answering /api/health — even at
     * the same version — must not confirm the new slot.
     * Returns true when the slot was confirmed.
     */
    @Synchronized
    fun markBootSuccess(context: Context, health: ServiceProbe.Health?): Boolean {
        val state = readSlotState(context)
        if (!state.optBoolean("pendingBoot", false)) return false
        if (health == null || !confirmMatches(context, health)) {
            BootLog.append(
                context,
                "健康检查与待确认槽位不一致（运行版本 ${health?.version}，槽位版本 " +
                    "${slotVersion(context, state.optString("active", "a"))}，启动标识未对上），" +
                    "不确认（可能还是旧进程）。",
            )
            return false
        }
        state.put("pendingBoot", false)
        state.put("pendingStarted", false)
        state.put("pendingSince", 0L)
        state.put("pendingNonce", "")
        state.put("staleBootId", "")
        state.put("lastGood", state.optString("active", "a"))
        state.put("bootAttempts", 0)
        writeSlotState(context, state)
        BootLog.append(context, "槽位 ${state.optString("active").uppercase()} 健康检查通过，确认为可用版本。")
        return true
    }

    /**
     * Pending slot failed to boot: flip back to last good.
     * Returns true when a fallback happened.
     */
    @Synchronized
    fun fallbackSlot(context: Context): Boolean {
        val state = readSlotState(context)
        if (!state.optBoolean("pendingBoot", false)) return false
        val active = state.optString("active", "a")
        val lastGood = state.optString("lastGood", otherSlot(active))
        if (lastGood == active || !slotReady(context, lastGood)) return false
        state.put("active", lastGood)
        state.put("pendingBoot", false)
        state.put("pendingStarted", false)
        state.put("pendingSince", 0L)
        state.put("pendingNonce", "")
        state.put("staleBootId", "")
        state.put("bootAttempts", 0)
        writeSlotState(context, state)
        BootLog.append(
            context,
            "槽位 ${active.uppercase()} 启动失败，自动退回 ${lastGood.uppercase()}（${slotVersion(context, lastGood) ?: ""}）。",
        )
        return true
    }

    fun currentDir(context: Context) = slotDir(context, activeSlot(context))
    fun prevDir(context: Context) = slotDir(context, otherSlot(activeSlot(context)))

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

    fun slotSummary(context: Context): String {
        val active = activeSlot(context)
        val pinned = pinnedSlot(context)
        fun line(slot: String) =
            "槽位 ${slot.uppercase()}：${slotVersion(context, slot) ?: "空"}" +
                (slotBuildId(context, slot)?.let { " · $it" } ?: "") +
                (if (slot == active) "（当前启动${if (pendingBoot(context)) "，待确认" else ""}）" else "") +
                if (slot == pinned) "（手动保留）" else ""
        return line("a") + "\n" + line("b")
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
        pruneRetired(staging)
        val version = try {
            JSONObject(File(staging, "package.json").readText())
                .optString("version")
        } catch (_: Exception) {
            ""
        }
        BootLog.append(context, "解包完成，源码版本 ${version.ifBlank { "未知" }}。")
        return staging
    }

    /**
     * Stage a local update archive (3.4.5) into source/next with
     * the same unpack + root normalization as a pulled archive.
     * Zip-slip safe via unpackArchive/safeOut. Returns staging.
     */
    fun stageLocalArchive(context: Context, archive: File): File {
        val staging = nextDir(context)
        staging.deleteRecursively()
        staging.mkdirs()
        unpackArchive(archive, staging)
        val root = findSourceRoot(staging)
            ?: error("归档里找不到 package.json + apps/server/server.mjs，不是 M-Aigent 源码包")
        if (root != staging) {
            val flattened = File(sourceRoot(context), "next-flat")
            flattened.deleteRecursively()
            check(root.renameTo(flattened)) { "无法整理解包目录" }
            staging.deleteRecursively()
            check(flattened.renameTo(staging)) { "无法整理解包目录" }
        }
        pruneRetired(staging)
        return staging
    }

    fun findSourceRoot(dir: File): File? {
        fun isRoot(candidate: File) =
            File(candidate, "package.json").isFile &&
                File(candidate, "apps/server/server.mjs").isFile
        if (isRoot(dir)) return dir
        val children = dir.listFiles()?.filter { it.isDirectory } ?: return null
        return children.singleOrNull()?.takeIf { isRoot(it) }
    }

    /**
     * True when the staged tree still needs the on-device build.
     * Dist must also carry a version stamp matching package.json
     * (3.5.4): a bumped version with a stale dist made the web
     * 新版本 banner un-clearable by refresh.
     */
    fun needsBuild(staging: File): Boolean {
        val dist = File(staging, "apps/web/dist/index.html").isFile
        val stamp = try {
            JSONObject(File(staging, "apps/web/dist/version.json").readText())
                .optString("version")
        } catch (_: Exception) { "" }
        val distCurrent = dist && stamp.isNotBlank() && stamp == versionOf(staging)
        val deps = listOf(
            "@modelcontextprotocol/client", "ajv", "ajv-formats", "yaml",
        ).all { File(staging, "node_modules/$it/package.json").isFile }
        return !(distCurrent && deps)
    }

    /**
     * Atomically promote staging to current, keeping the old tree
     * as prev for rollback. Call only after a successful build and
     * with the Node service stopped.
     */
    // ---------- snapshots / rescue (3.4.0) ----------
    // No git binary on the phone: a snapshot is a hardlink-copy of
    // the live tree under source/snapshots/<id> with a manifest.
    // The host UI drives create/list/diff/rollback natively, so
    // rescue works even when Node will not start at all.

    fun snapshotsDir(context: Context) = File(sourceRoot(context), "snapshots")

    data class Snapshot(
        val id: String, val label: String, val version: String,
        val createdAt: Long, val dir: File,
    )

    fun versionOf(dir: File): String = try {
        JSONObject(File(dir, "package.json").readText()).optString("version")
    } catch (_: Exception) { "" }

    private fun linkOrCopy(src: File, dst: File) {
        dst.parentFile?.mkdirs()
        try {
            android.system.Os.link(src.absolutePath, dst.absolutePath)
        } catch (_: Exception) {
            src.copyTo(dst, overwrite = true)
        }
    }

    private fun copyTree(src: File, dst: File) {
        src.walkTopDown().forEach { file ->
            val rel = file.relativeTo(src).path
            if (rel.isEmpty()) return@forEach
            val top = rel.substringBefore(File.separator)
            if (top == ".cache" || top == ".data") return@forEach
            val out = File(dst, rel)
            if (file.isDirectory) out.mkdirs()
            else if (file.isFile) linkOrCopy(file, out)
        }
    }

    /** Snapshot the live tree; keeps at most [keep] newest. */
    fun createSnapshot(context: Context, label: String, keep: Int = 3): Snapshot? {
        val current = currentDir(context)
        if (!File(current, "apps/server/server.mjs").isFile) return null
        val now = System.currentTimeMillis()
        val id = "snap-$now"
        val dir = File(snapshotsDir(context), id)
        dir.mkdirs()
        copyTree(current, dir)
        val manifest = JSONObject()
            .put("id", id).put("label", label)
            .put("version", versionOf(current)).put("createdAt", now)
        File(dir, ".maigent-snapshot.json").writeText(manifest.toString())
        BootLog.append(context, "已创建快照 $label（${versionOf(current)}）。")
        listSnapshots(context).drop(keep).forEach { it.dir.deleteRecursively() }
        return Snapshot(id, label, versionOf(current), now, dir)
    }

    fun listSnapshots(context: Context): List<Snapshot> {
        val root = snapshotsDir(context)
        val dirs = root.listFiles()?.filter { it.isDirectory } ?: return emptyList()
        return dirs.mapNotNull { dir ->
            try {
                val m = JSONObject(File(dir, ".maigent-snapshot.json").readText())
                Snapshot(
                    m.optString("id", dir.name), m.optString("label", "快照"),
                    m.optString("version"), m.optLong("createdAt"), dir,
                )
            } catch (_: Exception) { null }
        }.sortedByDescending { it.createdAt }
    }

    /**
     * Roll back current to a snapshot. Auto-snapshots the broken
     * tree first so rollback itself is reversible. Caller stops
     * the Node service first; rescue never depends on Node.
     */
    fun rollbackTo(context: Context, snapshot: Snapshot) {
        check(File(snapshot.dir, "apps/server/server.mjs").isFile) { "快照不完整" }
        checkInactiveSlotWritable(context)
        createSnapshot(context, "回滚前自动", keep = 4)
        // Restore into the inactive slot, then flip: the broken
        // slot stays intact until the restored one proves itself.
        val target = otherSlot(activeSlot(context))
        val dir = slotDir(context, target)
        dir.deleteRecursively()
        dir.mkdirs()
        copyTree(snapshot.dir, dir)
        File(dir, ".maigent-snapshot.json").delete()
        stampBuildId(dir)
        setActiveSlot(context, target)
        BootLog.append(context, "已回滚到快照 ${snapshot.label}（${snapshot.version}），写入槽位 ${target.uppercase()}。")
    }

    /** File-level diff summary between two trees (node_modules skipped). */
    fun diffSummary(a: File, b: File): String {
        fun hashes(root: File): Map<String, String> {
            if (!root.isDirectory) return emptyMap()
            val out = mutableMapOf<String, String>()
            root.walkTopDown().forEach { file ->
                if (!file.isFile) return@forEach
                val rel = file.relativeTo(root).path
                val top = rel.substringBefore(File.separator)
                if (top == "node_modules" || top == ".cache" || top == ".data") return@forEach
                if (rel == ".maigent-snapshot.json") return@forEach
                val digest = java.security.MessageDigest.getInstance("SHA-256")
                file.inputStream().use { input ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val read = input.read(buf)
                        if (read < 0) break
                        digest.update(buf, 0, read)
                    }
                }
                out[rel] = digest.digest().joinToString("") { "%02x".format(it) }
            }
            return out
        }
        val left = hashes(a)
        val right = hashes(b)
        val added = right.keys - left.keys
        val removed = left.keys - right.keys
        val changed = left.keys.intersect(right.keys).filter { left[it] != right[it] }
        val lines = mutableListOf(
            "新增 ${added.size} · 删除 ${removed.size} · 修改 ${changed.size}",
        )
        (changed.map { "~ $it" } + added.map { "+ $it" } + removed.map { "- $it" })
            .take(60).forEach { lines.add(it) }
        return lines.joinToString("\n")
    }

    fun promote(context: Context) {
        val staging = nextDir(context)
        check(File(staging, "apps/server/server.mjs").isFile) { "暂存源码不完整" }
        checkPromoteTargetWritable(context)
        // 3.4.0 A/B: auto snapshot, write inactive slot, flip.
        // The running slot is never overwritten; if the new slot
        // fails its first health check, watchdog flips back.
        createSnapshot(context, "更新前自动")
        val target = otherSlot(activeSlot(context))
        val dir = slotDir(context, target)
        dir.deleteRecursively()
        check(staging.renameTo(dir)) { "无法写入槽位 ${target.uppercase()}" }
        val buildId = stampBuildId(dir)
        setActiveSlot(context, target)
        BootLog.append(context, "构建标识 buildId=$buildId。")
        BootLog.append(
            context,
            "新版本 ${pulledVersion(context) ?: ""} 已写入槽位 ${target.uppercase()}，旧槽位保留可退回。",
        )
    }

    // ---------- archive unpacking (zip + tar.gz, zip-slip safe) ----------

    fun unpackArchive(archive: File, target: File) {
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

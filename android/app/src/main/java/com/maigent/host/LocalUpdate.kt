package com.maigent.host

import android.content.Context
import android.content.Intent
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest

/**
 * Local update packages (3.4.5): install a .tar.gz/.tgz/.zip from
 * the project directory (or a user-picked file) through the same
 * unpack -> build -> snapshot -> A/B flip -> health-confirm path
 * as a pulled update, without GitHub or any server. SHA-256 is
 * verified against the inspected value before anything is staged;
 * the inactive-slot guard (3.4.3) still applies, so an unconfirmed
 * slot can never overwrite the last good one. The update record
 * persists in filesDir so status survives the restart/fallback.
 */
object LocalUpdate {
    private fun recordFile(context: Context) =
        File(context.filesDir, "local-update-record.json")

    fun sha256(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buf = ByteArray(64 * 1024)
            while (true) {
                val read = input.read(buf)
                if (read < 0) break
                digest.update(buf, 0, read)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    /** Archive must live under filesDir (project/workspace) — never arbitrary paths. */
    fun resolveArchive(context: Context, rawPath: String): File {
        val file = File(rawPath).canonicalFile
        val base = context.filesDir.canonicalFile
        check(file.path == base.path || file.path.startsWith(base.path + File.separator)) {
            "更新包必须在 App 数据目录（项目目录）内"
        }
        check(file.isFile) { "更新包不存在：${file.name}" }
        val name = file.name.lowercase()
        check(name.endsWith(".tar.gz") || name.endsWith(".tgz") || name.endsWith(".zip")) {
            "只支持 .tar.gz / .tgz / .zip 更新包"
        }
        return file
    }

    /**
     * Inspect without installing: stage to a scratch dir, read the
     * target version, diff against the active slot. Staging scratch
     * is removed afterwards; the running slot is never touched.
     */
    fun inspect(context: Context, rawPath: String): JSONObject {
        val archive = resolveArchive(context, rawPath)
        val hash = sha256(archive)
        val scratch = File(context.cacheDir, "local-update-inspect")
        scratch.deleteRecursively()
        scratch.mkdirs()
        try {
            SourcePull.unpackArchive(archive, scratch)
            val root = SourcePull.findSourceRoot(scratch)
                ?: error("归档里找不到 package.json + apps/server/server.mjs，不是 M-Aigent 源码包")
            val targetVersion = SourcePull.versionOf(root)
            check(targetVersion.isNotBlank()) { "更新包 package.json 没有 version" }
            val active = SourcePull.activeSlot(context)
            return JSONObject()
                .put("path", archive.absolutePath)
                .put("sha256", hash)
                .put("sizeBytes", archive.length())
                .put("currentVersion", SourcePull.slotVersion(context, active) ?: "")
                .put("currentBuildId", SourcePull.slotBuildId(context, active) ?: "")
                .put("targetVersion", targetVersion)
                .put("needsBuild", SourcePull.needsBuild(root))
                .put("pendingBoot", SourcePull.pendingBoot(context))
                .put(
                    "diffSummary",
                    SourcePull.diffSummary(SourcePull.currentDir(context), root),
                )
        } finally {
            scratch.deleteRecursively()
        }
    }

    /**
     * Install: verify sha256, stage, build if needed (BuildService
     * :build process), stop Node, promote into the inactive slot,
     * then restart the service so health confirmation / watchdog
     * fallback run unattended. [restart] false = host-UI install,
     * manual start afterwards like pull-build. Blocking; call on
     * an IO thread. Throws with a readable message; on failure the
     * running slot is untouched and the record says why.
     */
    @Synchronized
    fun install(
        context: Context,
        rawPath: String,
        expectedSha256: String,
        restart: Boolean,
        meta: JSONObject = JSONObject(),
    ): JSONObject {
        val archive = resolveArchive(context, rawPath)
        val hash = sha256(archive)
        check(hash.equals(expectedSha256.trim(), ignoreCase = true)) {
            "SHA-256 不一致（包可能被换过），先重新 inspect"
        }
        SourcePull.checkPromoteTargetWritable(context)
        val record = JSONObject()
            .put("state", "installing")
            .put("archive", archive.absolutePath)
            .put("sha256", hash)
            .put("startedAt", System.currentTimeMillis())
            .put("meta", meta)
        writeRecord(context, record)
        try {
            BootLog.append(context, "本地更新包：${archive.name} sha256 已核，解包…")
            val staging = SourcePull.stageLocalArchive(context, archive)
            val targetVersion = SourcePull.versionOf(staging)
            check(targetVersion.isNotBlank()) { "更新包 package.json 没有 version" }
            if (SourcePull.needsBuild(staging)) {
                BootLog.append(context, "本地包未含 dist/运行依赖，内嵌 Node 构建…")
                runBuildAndWait(context, staging)
            }
            check(!SourcePull.needsBuild(staging)) { "构建后仍缺 dist 或运行依赖，看日志" }
            // Stop the running service before the flip; the old
            // slot stays intact as fallback either way.
            val wasDesired = Prefs.serviceDesired(context)
            if (wasDesired || ServiceProbe.health(Prefs.serviceUrl(context)) != null) {
                Prefs.setServiceDesired(context, false)
                context.stopService(Intent(context, NodeService::class.java))
                waitServiceStopped(context)
            }
            SourcePull.promote(context)
            val active = SourcePull.activeSlot(context)
            val buildId = SourcePull.slotBuildId(context, active) ?: ""
            record.put("state", "installed-pending-boot")
                .put("targetVersion", targetVersion)
                .put("buildId", buildId)
                .put("slot", active)
                .put("finishedAt", System.currentTimeMillis())
            writeRecord(context, record)
            BootLog.append(
                context,
                "本地更新已装入槽位 ${active.uppercase()}（$targetVersion · $buildId），" +
                    if (restart) "重启服务确认健康…" else "点「启动 M-Aigent」确认。",
            )
            if (restart) {
                Prefs.setServiceDesired(context, true)
                SourcePull.markPendingBootStarted(context)
                // Arm the watchdog (3.5.4, 优化需求 06): stopping the
                // old service above set desired=false, and HostService
                // probe() disarms on that — restarting Node alone left
                // pendingBoot neither confirmed nor fallen back until
                // a manual arm. Mirror MainActivity.startHostService.
                val hostIntent = Intent(context, HostService::class.java)
                    .putExtra(HostService.EXTRA_ARM_WATCHDOG, true)
                try {
                    if (android.os.Build.VERSION.SDK_INT >= 26) {
                        context.startForegroundService(hostIntent)
                    } else {
                        context.startService(hostIntent)
                    }
                } catch (_: Exception) {
                    // Background-start restriction: probe()'s
                    // confirm-only path still clears pendingBoot.
                }
                val intent = Intent(context, NodeService::class.java)
                if (android.os.Build.VERSION.SDK_INT >= 26) {
                    context.startForegroundService(intent)
                } else {
                    context.startService(intent)
                }
            }
            return JSONObject()
                .put("state", "installed-pending-boot")
                .put("targetVersion", targetVersion)
                .put("buildId", buildId)
                .put("slot", active)
                .put("sha256", hash)
        } catch (error: Exception) {
            record.put("state", "failed")
                .put("error", error.message ?: "未知错误")
                .put("finishedAt", System.currentTimeMillis())
            writeRecord(context, record)
            BootLog.append(context, "本地更新失败：${error.message}（运行槽位未动）")
            throw error
        }
    }

    fun status(context: Context): JSONObject {
        val active = SourcePull.activeSlot(context)
        val other = SourcePull.otherSlot(active)
        val record = try {
            JSONObject(recordFile(context).readText())
        } catch (_: Exception) {
            JSONObject()
        }
        // Reconcile: pending cleared + active is the record slot =
        // confirmed; pending cleared + active flipped back = fallback.
        val state = record.optString("state")
        if (state == "installed-pending-boot" && !SourcePull.pendingBoot(context)) {
            val confirmed = record.optString("slot") == active
            record.put("state", if (confirmed) "confirmed" else "fell-back")
            writeRecord(context, record)
        }
        return JSONObject()
            .put("activeSlot", active)
            .put("activeVersion", SourcePull.slotVersion(context, active) ?: "")
            .put("activeBuildId", SourcePull.slotBuildId(context, active) ?: "")
            .put("otherSlot", other)
            .put("otherVersion", SourcePull.slotVersion(context, other) ?: "")
            .put("otherBuildId", SourcePull.slotBuildId(context, other) ?: "")
            .put("pendingBoot", SourcePull.pendingBoot(context))
            .put("lastUpdate", record)
    }

    private fun writeRecord(context: Context, record: JSONObject) {
        try {
            recordFile(context).writeText(record.toString())
        } catch (_: Exception) {
        }
    }

    private fun waitServiceStopped(context: Context) {
        val deadline = System.currentTimeMillis() + 15_000
        while (System.currentTimeMillis() < deadline) {
            if (ServiceProbe.health(Prefs.serviceUrl(context)) == null) return
            Thread.sleep(500)
        }
    }

    private fun runBuildAndWait(context: Context, staging: File) {
        val script = File(staging, "scripts/android-build.mjs")
        check(script.isFile) { "更新包里没有 scripts/android-build.mjs，无法在设备上构建" }
        val result = BuildService.resultFile(context)
        result.delete()
        val intent = Intent(context, BuildService::class.java)
            .putExtra(BuildService.EXTRA_SCRIPT, script.absolutePath)
            .putExtra(BuildService.EXTRA_WORK_DIR, staging.absolutePath)
        if (android.os.Build.VERSION.SDK_INT >= 26) {
            context.startForegroundService(intent)
        } else {
            context.startService(intent)
        }
        val deadline = System.currentTimeMillis() + 20 * 60 * 1000L
        while (System.currentTimeMillis() < deadline) {
            if (result.isFile) {
                val code = result.readText().trim().toIntOrNull() ?: 1
                check(code == 0) { "构建失败（退出码 $code），看日志" }
                return
            }
            Thread.sleep(1000)
        }
        error("构建超时（20 分钟），看日志")
    }
}

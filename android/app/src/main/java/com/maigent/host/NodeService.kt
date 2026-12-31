package com.maigent.host

import android.app.Service
import android.content.Intent
import android.os.Build
import android.os.IBinder
import android.os.Process
import android.system.Os
import android.system.OsConstants
import org.json.JSONObject
import java.io.File
import kotlin.concurrent.thread
import kotlin.system.exitProcess

/**
 * Runs the embedded Node.js M-Aigent server in its own process (:node).
 *
 * The APK actively builds/pulls up the service itself: unpack the server
 * bundle from assets, start Node via JNI, serve 127.0.0.1:4173. No
 * external runtime involved. Node can only start once per
 * process, so when it returns this process exits and the watchdog in
 * HostService (main process) starts a fresh one.
 */
class NodeService : Service() {
    @Volatile private var started = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        // Manual stop from the home page: Node cannot be interrupted
        // in-process, so end this :node process outright. The
        // watchdog will not restart it (serviceDesired is off).
        // Kill the Magpie child first: exitProcess alone orphans it,
        // and the orphan (or its zombie) then pins the data
        // directory lock for the next start (MAGPIE_DATA_BUSY).
        killMagpieChild()
        exitProcess(0)
    }

    private fun killMagpieChild() {
        try {
            val lock = File(Components.dataDir(this), "magpie/.magpie-runtime.lock")
            if (!lock.isFile) return
            val record = JSONObject(lock.readText())
            // 3.7.4: only our own lock. A late onDestroy from the old
            // :node process must not kill the fresh service's Magpie
            // child or delete its lock (double instance / DATA_BUSY).
            if (record.optInt("pid", -1) != Process.myPid()) return
            val token = record.optString("token", "")
            val childPid = record.optInt("childPid", -1)
            if (childPid <= 1) return
            val cmdline = try {
                File("/proc/$childPid/cmdline").readText()
            } catch (_: Throwable) {
                ""
            }
            val childStartTicks = record.optLong("childStartTicks", -1L)
            val ticksMatch = childStartTicks > 0 &&
                procStartTicks(childPid) == childStartTicks
            // Never signal a reused pid.
            if (!cmdline.contains("/magpie") && !cmdline.contains("linker64") && !ticksMatch) return
            Os.kill(childPid, OsConstants.SIGTERM)
            if (!waitChildDead(childPid, 1500)) {
                try {
                    Os.kill(childPid, OsConstants.SIGKILL)
                } catch (_: Throwable) {
                }
                waitChildDead(childPid, 1000)
            }
            // Delete the lock only once the child is verified dead
            // and the record is still ours. Otherwise leave it: the
            // next start sees a dead owner and reclaims the lock and
            // the orphan child itself. Deleting it while the child
            // lives lets a second Magpie onto the same data dir.
            if (isChildDead(childPid)) {
                val current = try {
                    JSONObject(lock.readText())
                } catch (_: Throwable) {
                    null
                }
                if (current != null &&
                    current.optInt("pid", -1) == Process.myPid() &&
                    current.optString("token", "") == token
                ) {
                    lock.delete()
                }
            }
        } catch (_: Throwable) {
        }
    }

    private fun procStartTicks(pid: Int): Long {
        return try {
            val stat = File("/proc/$pid/stat").readText()
            // Field 22 overall; after the parenthesised comm the
            // remaining fields start at field 3, so index 19.
            stat.substring(stat.lastIndexOf(") ") + 2)
                .split(" ").getOrNull(19)?.toLongOrNull() ?: -1L
        } catch (_: Throwable) {
            -1L
        }
    }

    private fun isChildDead(pid: Int): Boolean {
        return try {
            val stat = File("/proc/$pid/stat").readText()
            val state = stat.substring(stat.lastIndexOf(") ") + 2)
                .split(" ").firstOrNull()
            state == "Z" || state == "X" || state == "x"
        } catch (_: Throwable) {
            true
        }
    }

    private fun waitChildDead(pid: Int, budgetMs: Long): Boolean {
        val deadline = System.currentTimeMillis() + budgetMs
        while (System.currentTimeMillis() < deadline) {
            if (isChildDead(pid)) return true
            Thread.sleep(100)
        }
        return isChildDead(pid)
    }

    override fun onCreate() {
        super.onCreate()
        startForeground(ServiceNotification.ID, ServiceNotification.build(this))
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (!started) {
            started = true
            thread(name = "maigent-node", isDaemon = false) { runNode() }
        }
        return START_STICKY
    }

    private fun runNode() {
        var code = 1
        try {
            // The watchdog may start us before the first download
            // finishes; wait for the components instead of failing
            // instantly and spamming the log with stale errors.
            BootLog.append(this, "NodeService 已拉起，检查运行组件…")
            var waitedMs = 0L
            while (!Components.requiredReady(this) && waitedMs < 180_000L) {
                Thread.sleep(2000)
                waitedMs += 2000
            }
            check(Components.requiredReady(this)) {
                "运行组件尚未下载（等待 ${waitedMs / 1000}s）\n" +
                    Components.diagnostics(this)
            }
            BootLog.append(this, "运行组件就绪，加载 Node 运行时…")
            NodeRuntime.ensureLoaded(this)
            BootLog.append(this, "Node 运行时已加载，准备启动服务…")
            // Canonicalize: filesDir is a symlink on Android
            // (/data/user/0/<pkg> -> /data/data/<pkg>) and Node
            // realpaths the module URL; passing the symlinked path
            // made the server's direct-entry check fail and Node
            // exited 0 silently without ever starting.
            val entry = Components.serverEntry(this).canonicalFile
            val data = Components.dataDir(this).apply { mkdirs() }
            val workspace = Components.workspaceDir(this).apply { mkdirs() }
            val log = Components.logFile(this).apply { parentFile?.mkdirs() }
            val magpie = Components.magpieFile(this).canonicalFile

            fun env(name: String, value: String) = Os.setenv(name, value, true)
            env("HOME", filesDir.absolutePath)
            env("TMPDIR", cacheDir.absolutePath)
            env("PATH", "/system/bin")
            env("MAIGENT_HOST", "127.0.0.1")
            env("MAIGENT_PORT", "4173")
            env("MAIGENT_ROOT", workspace.absolutePath)
            env("MAIGENT_DATA_DIR", data.absolutePath)
            env("MAIGENT_AUTO_START_EMBEDDED", if (magpie.isFile) "1" else "0")
            if (magpie.isFile) {
                env("MAIGENT_MAGPIE_BINARY", magpie.absolutePath)
                // Downloaded binaries cannot exec directly (Android W^X);
                // the server spawns them through the system linker.
                env("MAIGENT_MAGPIE_LINKER", "1")
                // Same W^X wall hits Magpie's downloaded plugin Bun
                // (bun add -> permission denied). libbunwrap.so is a
                // tiny PIE executable extracted to nativeLibraryDir
                // (the one exec-able place); the server points
                // Magpie's $MAGPIE_BUN at it and it re-execs the real
                // Bun through linker64.
                val bunWrapper = File(applicationInfo.nativeLibraryDir, "libbunwrap.so")
                if (bunWrapper.isFile) env("MAIGENT_BUN_WRAPPER", bunWrapper.absolutePath)
            }
            env("MAIGENT_EMBEDDED_ANDROID", "1")
            // Node child-process shim (3.6.5): spawn(process.execPath)
            // inside embedded Node must land on libnodeshim.so, not
            // bare app_process64 (native SIGABRT). Paths propagate
            // through spawn env to grandchildren.
            val nodeShim = File(applicationInfo.nativeLibraryDir, "libnodeshim.so")
            if (nodeShim.isFile) env("MAIGENT_NODE_SHIM", nodeShim.absolutePath)
            env("MAIGENT_APK_PATH", applicationInfo.sourceDir)
            env("MAIGENT_FILES_DIR", filesDir.absolutePath)
            env("MAIGENT_NODE_DIR", Components.nodeDir(this).absolutePath)
            // Own bridge lives in this APK (BridgeServer :3190); without
            // this the server treats bridge tools (host_*/browser_*) as
            // unconfigured and never hands them to the model.
            env("MAIGENT_BRIDGE_URL", "http://127.0.0.1:3190")
            // Pending-slot boot-instance nonce (3.4.4): the server
            // echoes it in /api/health and the host only confirms
            // the new slot when it matches this flip's nonce, so a
            // same-version old process cannot confirm it. Empty on
            // a normal start (health then reports bootNonce null).
            env("MAIGENT_BOOT_NONCE", SourcePull.pendingBootNonce(this) ?: "")
            // Build identity (3.4.5): health echoes it; host
            // confirms version + buildId for the pending slot.
            env(
                "MAIGENT_BUILD_ID",
                SourcePull.slotBuildId(this, SourcePull.activeSlot(this)) ?: "",
            )

            BootLog.append(
                this,
                "正在启动 M-Aigent 服务 → 127.0.0.1:4173" +
                    if (magpie.isFile) "（含 Magpie 模型管理）" else "（无 Magpie，模型管理降级）",
            )
            BootLog.append(this, "Node 入口：${entry.absolutePath}")
            BootLog.append(
                this,
                "Magpie：exists=${magpie.isFile} size=${if (magpie.isFile) magpie.length() else -1} " +
                    "path=${magpie.absolutePath} linker=${if (magpie.isFile) "1" else "0"} " +
                    "autoStart=${if (magpie.isFile) "1" else "0"} data=${data.absolutePath}",
            )
            code = NodeRuntime.nativeStart(
                arrayOf("node", entry.absolutePath),
                log.absolutePath,
            )
        } catch (error: Throwable) {
            BootLog.append(this, "NodeService 失败：${error.message}")
            BootLog.appendBlock(this, error.stackTraceToString())
        }
        if (code != 1) BootLog.append(this, "Node 进程退出，退出码 $code")
        // Fresh process for the next start; HostService watchdog restarts us.
        exitProcess(if (code == 0) 0 else code)
    }

}

package com.maigent.host

import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.IBinder
import android.system.Os
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread
import kotlin.system.exitProcess

/**
 * Independent Node execution (3.4.5, stability pass 3.6.2): runs
 * one `node ...` command with the embedded Node 26 in its own
 * :nodeexec process, so tests / builds / scripts never touch the
 * service process. Node starts once per process; this process
 * exits when the command returns. Result (exit code) lands in a
 * JSON file the bridge polls; stdout/stderr are separate files.
 * Timeout is enforced by the bridge stopping this service
 * (onDestroy exits the process) — but only while a job is still
 * running: once finished, onDestroy must not exitProcess(124)
 * over the real result. No auto-restart, no host killing.
 */
class NodeExecService : Service() {
    private val started = AtomicBoolean(false)
    private val finished = AtomicBoolean(false)

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        startForeground(ServiceNotification.ID, ServiceNotification.build(this))
    }

    override fun onDestroy() {
        // Bridge timeout path: kill the still-running job process.
        // If the job already finished (result.json written), this
        // destroy is just cleanup — exiting 124 here would race /
        // mask the real exit code, so do nothing.
        if (!finished.get()) exitProcess(124)
        super.onDestroy()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // One job per process: a duplicate start (bridge retry,
        // system redelivery) must not run Node twice in-process.
        if (started.compareAndSet(false, true)) {
            val argvJson = intent?.getStringExtra(EXTRA_ARGV).orEmpty()
            val cwd = intent?.getStringExtra(EXTRA_CWD).orEmpty()
            val jobId = intent?.getStringExtra(EXTRA_JOB).orEmpty()
            thread(name = "maigent-nodeexec", isDaemon = false) {
                runExec(argvJson, cwd, jobId)
            }
        }
        return START_NOT_STICKY
    }

    private fun runExec(argvJson: String, cwd: String, jobId: String) {
        var code = 1
        var dir: File? = null
        try {
            val jobDir = jobDir(this, jobId).apply { mkdirs() }
            dir = jobDir
            NodeExecCompletion.publish(jobDir)
            NodeRuntime.ensureLoaded(this)
            fun env(name: String, value: String) = Os.setenv(name, value, true)
            env("HOME", filesDir.absolutePath)
            env("TMPDIR", cacheDir.absolutePath)
            env("PATH", "/system/bin")
            env("MAIGENT_NODE_EXEC", "1")
            // Same shim paths as NodeService (3.6.5): tests run in
            // this process and spawn process.execPath children.
            val nodeShim = File(applicationInfo.nativeLibraryDir, "libnodeshim.so")
            if (nodeShim.isFile) env("MAIGENT_NODE_SHIM", nodeShim.absolutePath)
            env("MAIGENT_APK_PATH", applicationInfo.sourceDir)
            env("MAIGENT_FILES_DIR", filesDir.absolutePath)
            env("MAIGENT_NODE_DIR", Components.nodeDir(this).absolutePath)
            val parsed = JSONArray(argvJson)
            // Bootstrap ships embedded in the APK (the active slot
            // may predate it); it splits stdout/stderr and gives
            // script/--test/-e real Node semantics in-process.
            val bootstrap = File(jobDir, "bootstrap.mjs")
            bootstrap.writeText(NodeExecBootstrap.SOURCE)
            val args = Array(parsed.length() + 5) { i ->
                when (i) {
                    0 -> "node"
                    1 -> bootstrap.canonicalPath
                    2 -> jobDir.canonicalPath
                    3 -> cwd
                    4 -> "--"
                    else -> parsed.optString(i - 5)
                }
            }
            code = NodeRuntime.nativeStart(
                args,
                File(jobDir, "stdout.txt").absolutePath,
            )
        } catch (error: Throwable) {
            code = 1
            try {
                dir?.let {
                    File(it, "stderr.txt").appendText(
                        "node-exec 失败：${error.javaClass.simpleName} ${error.message}\n",
                    )
                }
            } catch (_: Exception) {
            }
        }
        // Always write result.json — including on exception — so
        // the bridge never polls until timeout for a dead job.
        // Atomic publish: temp file + rename, so a poller can
        // never read a half-written JSON.
        try {
            val jobDir = dir ?: jobDir(this, jobId).apply { mkdirs() }
            val tmp = File(jobDir, "result.json.tmp")
            tmp.writeText(JSONObject().put("exitCode", code).toString())
            if (!tmp.renameTo(File(jobDir, "result.json"))) {
                // Rename can fail across filesystems; same-dir here,
                // but fall back to a direct write rather than lose it.
                File(jobDir, "result.json").writeText(tmp.readText())
                tmp.delete()
            }
        } catch (_: Exception) {
        }
        finished.set(true)
        stopSelf()
        exitProcess(if (code == 0) 0 else code)
    }

    companion object {
        const val EXTRA_ARGV = "argv"
        const val EXTRA_CWD = "cwd"
        const val EXTRA_JOB = "job"

        fun jobDir(context: Context, jobId: String) =
            File(context.filesDir, "node-exec/$jobId")
    }
}

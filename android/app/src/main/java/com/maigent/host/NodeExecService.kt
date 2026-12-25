package com.maigent.host

import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.IBinder
import android.system.Os
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import kotlin.concurrent.thread
import kotlin.system.exitProcess

/**
 * Independent Node execution (3.4.5): runs one `node ...` command
 * with the embedded Node 26 in its own :nodeexec process, so tests
 * / builds / scripts never touch the service process. Node starts
 * once per process; this process exits when the command returns.
 * Result (exit code) lands in a JSON file the bridge polls;
 * stdout/stderr are separate files. Timeout is enforced by the
 * bridge stopping this service (onDestroy exits the process).
 */
class NodeExecService : Service() {
    @Volatile private var started = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        startForeground(ServiceNotification.ID, ServiceNotification.build(this))
    }

    override fun onDestroy() {
        exitProcess(124)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (!started) {
            started = true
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
        val dir = jobDir(this, jobId).apply { mkdirs() }
        try {
            NodeRuntime.ensureLoaded(this)
            fun env(name: String, value: String) = Os.setenv(name, value, true)
            env("HOME", filesDir.absolutePath)
            env("TMPDIR", cacheDir.absolutePath)
            env("PATH", "/system/bin")
            env("MAIGENT_NODE_EXEC", "1")
            val parsed = JSONArray(argvJson)
            // Bootstrap ships embedded in the APK (the active slot
            // may predate it); it splits stdout/stderr and gives
            // script/--test/-e real Node semantics in-process.
            val bootstrap = File(dir, "bootstrap.mjs")
            bootstrap.writeText(NodeExecBootstrap.SOURCE)
            val args = Array(parsed.length() + 5) { i ->
                when (i) {
                    0 -> "node"
                    1 -> bootstrap.canonicalPath
                    2 -> dir.canonicalPath
                    3 -> cwd
                    4 -> "--"
                    else -> parsed.optString(i - 5)
                }
            }
            code = NodeRuntime.nativeStart(
                args,
                File(dir, "stdout.txt").absolutePath,
            )
        } catch (error: Throwable) {
            try {
                File(dir, "stderr.txt").appendText("node-exec 失败：${error.message}\n")
            } catch (_: Exception) {
            }
        }
        try {
            File(dir, "result.json").writeText(
                JSONObject().put("exitCode", code).toString(),
            )
        } catch (_: Exception) {
        }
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

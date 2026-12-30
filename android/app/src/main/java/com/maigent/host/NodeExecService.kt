package com.maigent.host

import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.system.Os
import android.system.OsConstants
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * Resident Node execution supervisor (3.6.7).
 *
 * Why resident: the previous one-job-per-process design created and
 * destroyed the AMS-managed :nodeexec process for every job. On the
 * device (HyperOS / Android 17) two clean EXIT_SELF exits in quick
 * succession were enough for the next startForegroundService to be
 * refused with "process is bad" (3.6.5/3.6.7 device reports: probes
 * exit 0, no new crash record, third request refused before the
 * runner even started). AOSP marks a process bad after two crashes
 * within MIN_CRASH_INTERVAL and then refuses background launches;
 * whatever the exact HyperOS accounting, repeatedly dying as an
 * AMS-managed foreground-service process is the trigger we control.
 *
 * So this process now stays alive across jobs and never exits itself
 * per job. Each job runs as a plain child process via libnodeshim.so
 * (app_process + NodeExecMain, the same entry tests already spawn),
 * which AMS does not manage and cannot mark bad. Completion proof is
 * stronger than before: the supervisor writes result.json only after
 * Process.waitFor() reaps the child, so the exit code is a real
 * waitpid status, not a dying process's self-report. The bridge still
 * verifies supervisor + child identity (pid + startTicks) and locks
 * the gate if the supervisor itself dies mid-job.
 *
 * Idle: after IDLE_STOP_MS with no job the service stops itself and
 * drops foreground state; the process is left cached (no self-exit),
 * so the next start reuses or recreates it without a crash-like death.
 */
class NodeExecService : Service() {
    private val executor = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "maigent-nodeexec").apply { isDaemon = false }
    }
    private val pending = AtomicInteger(0)
    private val currentChild = AtomicReference<Process?>(null)
    private val mainHandler = Handler(Looper.getMainLooper())
    private val idleStop = Runnable {
        if (pending.get() == 0) {
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        startForeground(ServiceNotification.ID, ServiceNotification.build(this))
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // Re-assert foreground on every job: after an idle stop the
        // service may be recreated, and startForegroundService()
        // requires prompt startForeground() each time.
        startForeground(ServiceNotification.ID, ServiceNotification.build(this))
        mainHandler.removeCallbacks(idleStop)
        val argvJson = intent?.getStringExtra(EXTRA_ARGV).orEmpty()
        val cwd = intent?.getStringExtra(EXTRA_CWD).orEmpty()
        val jobId = intent?.getStringExtra(EXTRA_JOB).orEmpty()
        val timeoutMs = intent?.getLongExtra(EXTRA_TIMEOUT_MS, 60_000L) ?: 60_000L
        if (jobId.isNotEmpty()) {
            pending.incrementAndGet()
            executor.execute {
                try {
                    runJob(argvJson, cwd, jobId, timeoutMs)
                } finally {
                    if (pending.decrementAndGet() == 0) {
                        mainHandler.postDelayed(idleStop, IDLE_STOP_MS)
                    }
                }
            }
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        // Supervisor is going away (idle stop after jobs, or system
        // teardown). A still-running child must not outlive us
        // unsupervised; the bridge treats supervisor death mid-job
        // as unverified and locks the gate.
        currentChild.get()?.let { killTree(it) }
        executor.shutdownNow()
        super.onDestroy()
    }

    private fun runJob(argvJson: String, cwd: String, jobId: String, timeoutMs: Long) {
        val jobDir = jobDir(this, jobId).apply { mkdirs() }
        var exitCode: Int? = null
        var timedOut = false
        var childPid = -1
        var spawnError: String? = null
        // 3.6.9: reaped is explicit completion evidence. A result is
        // only trustworthy when waitFor actually reaped the child
        // (or no child ever spawned); interrupt/timeout paths that
        // could not reap must say so instead of publishing a bare
        // 127/null the bridge might read as a finished job.
        var reaped = false
        var child: Process? = null
        try {
            // Supervisor identity first, before any child exists, so
            // the bridge can distinguish "supervisor never ran" from
            // "job still running".
            NodeExecCompletion.publish(jobDir)
            val shim = File(applicationInfo.nativeLibraryDir, "libnodeshim.so")
            check(shim.isFile) { "libnodeshim.so 缺失，无法启动独立 Node 子进程" }
            val parsed = JSONArray(argvJson)
            val command = ArrayList<String>(parsed.length() + 1)
            command.add(shim.absolutePath)
            for (i in 0 until parsed.length()) command.add(parsed.optString(i))
            val builder = ProcessBuilder(command)
                .directory(File(cwd))
                .redirectOutput(File(jobDir, "stdout.txt"))
                .redirectError(File(jobDir, "stderr.txt"))
            val env = builder.environment()
            env["HOME"] = filesDir.absolutePath
            env["TMPDIR"] = cacheDir.absolutePath
            env["PATH"] = "/system/bin"
            env["MAIGENT_NODE_EXEC"] = "1"
            env["MAIGENT_NODE_SHIM"] = shim.absolutePath
            env["MAIGENT_APK_PATH"] = applicationInfo.sourceDir
            env["MAIGENT_FILES_DIR"] = filesDir.absolutePath
            env["MAIGENT_NODE_DIR"] = Components.nodeDir(this).absolutePath
            val proc = builder.start()
            child = proc
            currentChild.set(proc)
            childPid = pidOf(proc)
            try {
                NodeExecCompletion.publishChild(jobDir, childPid)
            } catch (_: Exception) {
                // Identity publish is evidence, not execution; the
                // waitFor status below remains the completion proof.
            }
            val finished = proc.waitFor(timeoutMs.coerceAtLeast(1_000L), TimeUnit.MILLISECONDS)
            if (finished) {
                exitCode = proc.exitValue()
                reaped = true
            } else {
                timedOut = true
                killTree(proc)
                // Reap after kill so no zombie / lingering child is
                // left for the next job; bounded so a stuck child
                // cannot hang the supervisor forever. 3.6.9: a
                // successful reap reports the real killed status
                // (e.g. 137) with timedOut=true, not a bare null.
                if (proc.waitFor(5, TimeUnit.SECONDS)) {
                    exitCode = proc.exitValue()
                    reaped = true
                } else {
                    try {
                        File(jobDir, "stderr.txt").appendText(
                            "node-exec 超时后子进程未能在 5 秒内退出。\n",
                        )
                    } catch (_: Exception) {
                    }
                }
            }
        } catch (error: Throwable) {
            spawnError = "${error.javaClass.simpleName} ${error.message}"
            try {
                File(jobDir, "stderr.txt").appendText("node-exec 失败：$spawnError\n")
            } catch (_: Exception) {
            }
            val proc = child
            if (proc == null) {
                // Spawn never happened (missing shim, bad cwd, exec
                // refused): known-not-started, 127 is honest and the
                // gate may release.
                if (exitCode == null && !timedOut) exitCode = 127
                reaped = true
            } else if (!reaped) {
                // 3.6.9: waitFor was interrupted (supervisor teardown)
                // or another error hit mid-job. The child may still
                // be alive — kill and reap before publishing, never
                // publish 127 over a live child (the bridge would
                // wait on its identity until deadline and lock).
                killTree(proc)
                try {
                    if (proc.waitFor(5, TimeUnit.SECONDS)) {
                        exitCode = proc.exitValue()
                        reaped = true
                    }
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                }
                if (!reaped) exitCode = null
            }
        } finally {
            currentChild.set(null)
        }
        // Result is published by the supervisor AFTER waitFor reaped
        // the child (or after spawn failure): a real waitpid status,
        // never the child's self-report. Atomic temp + rename.
        try {
            val result = JSONObject()
                .put("exitCode", exitCode ?: JSONObject.NULL)
                .put("timedOut", timedOut)
                .put("reaped", reaped)
                .put("childPid", childPid)
                .put("supervisorPid", android.os.Process.myPid())
            if (spawnError != null) result.put("spawnError", spawnError)
            val tmp = File(jobDir, "result.json.tmp")
            tmp.writeText(result.toString())
            if (!tmp.renameTo(File(jobDir, "result.json"))) {
                File(jobDir, "result.json").writeText(tmp.readText())
                tmp.delete()
            }
        } catch (_: Exception) {
        }
    }

    private fun pidOf(child: Process): Int {
        // java.lang.Process.pid() is not in the Android SDK stub;
        // the runtime class carries a pid field (ProcessImpl).
        return try {
            val field = child.javaClass.getDeclaredField("pid")
            field.isAccessible = true
            field.getInt(child)
        } catch (_: Throwable) {
            -1
        }
    }

    private fun killTree(child: Process) {
        // The shim setsid()s before exec, so the child is a session /
        // process-group leader and grandchildren (test fixtures, MCP
        // servers) share its group unless they setsid themselves.
        // Kill the group first, then the child directly as fallback.
        val pid = pidOf(child)
        try {
            Os.kill(-pid, OsConstants.SIGKILL)
        } catch (_: Exception) {
        }
        try {
            child.destroyForcibly()
        } catch (_: Exception) {
        }
    }

    companion object {
        const val EXTRA_ARGV = "argv"
        const val EXTRA_CWD = "cwd"
        const val EXTRA_JOB = "job"
        const val EXTRA_TIMEOUT_MS = "timeoutMs"

        // Long enough that back-to-back jobs (probe -> full suite,
        // connector gate) reuse one supervisor process; short enough
        // to stay well under dataSync FGS time limits.
        const val IDLE_STOP_MS = 10 * 60 * 1000L

        fun jobDir(context: Context, jobId: String) =
            File(context.filesDir, "node-exec/$jobId")
    }
}

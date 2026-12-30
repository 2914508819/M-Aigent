package com.maigent.host

import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.content.Context
import android.os.Build
import android.os.SystemClock
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import org.json.JSONObject
import java.io.File

/** Identity + exit verification for the resident supervisor (3.6.7):
 * result.json is published by the supervisor after waitFor reaps the
 * child; identity files prove which supervisor/child a result belongs to. */
internal object NodeExecCompletion {
    data class Worker(val pid: Int, val startTicks: String, val startedAt: Long)
    data class Exit(val code: Int?, val error: String?)

    // /proc/<pid>/stat: comm may contain spaces and ')'. Field 22 is starttime.
    private fun stat(pid: Int): Pair<String, String>? {
        return try {
            val text = File("/proc/$pid/stat").readText()
            val fields = text.substring(text.lastIndexOf(')') + 2).trim().split(Regex("\\s+"))
            fields[0] to fields[19]
        } catch (_: Exception) { null }
    }

    fun publish(dir: File) {
        val pid = android.os.Process.myPid()
        val ticks = checkNotNull(stat(pid)) { "无法读取执行进程身份" }.second
        val tmp = File(dir, "worker.json.tmp")
        tmp.writeText(JSONObject().put("pid", pid).put("startTicks", ticks)
            .put("startedAt", System.currentTimeMillis()).toString())
        check(tmp.renameTo(File(dir, "worker.json"))) { "无法发布执行进程身份" }
    }

    /** Child identity (3.6.7): supervisor publishes the shim child's
     * pid + startTicks so the bridge can confirm that exact child is
     * gone before trusting the supervisor's waitpid result. */
    fun publishChild(dir: File, pid: Int) {
        val ticks = checkNotNull(stat(pid)) { "无法读取子进程身份" }.second
        val tmp = File(dir, "child.json.tmp")
        tmp.writeText(JSONObject().put("pid", pid).put("startTicks", ticks)
            .put("startedAt", System.currentTimeMillis()).toString())
        check(tmp.renameTo(File(dir, "child.json"))) { "无法发布子进程身份" }
    }

    fun readChild(dir: File): Worker? {
        val file = File(dir, "child.json")
        if (!file.isFile) return null
        val data = JSONObject(file.readText())
        val pid = data.getInt("pid")
        require(pid > 0 && pid != android.os.Process.myPid()) { "无效子进程身份" }
        return Worker(pid, data.getString("startTicks"), data.getLong("startedAt"))
    }

    fun read(dir: File): Worker? {
        val file = File(dir, "worker.json")
        if (!file.isFile) return null
        val data = JSONObject(file.readText())
        val pid = data.getInt("pid")
        require(pid > 0 && pid != android.os.Process.myPid()) { "无效执行进程身份" }
        return Worker(pid, data.getString("startTicks"), data.getLong("startedAt"))
    }

    fun alive(worker: Worker): Boolean {
        // /proc may be denied or transiently unreadable: that is NOT death.
        // kill(pid, 0) probes existence only; it does not send a signal.
        try { Os.kill(worker.pid, 0) }
        catch (error: ErrnoException) {
            if (error.errno == OsConstants.ESRCH) return false
            return true // EPERM / unknown: keep the gate closed
        } catch (_: Exception) { return true }
        val state = stat(worker.pid) ?: return true
        return state.second == worker.startTicks && state.first != "Z" && state.first != "X"
    }

    /** Query only this application's own exit history. No DUMP permission or root. */
    fun verify(context: Context, worker: Worker, expectedCode: Int): Exit {
        if (Build.VERSION.SDK_INT < 30) return Exit(null, "此 Android 版本无法核实原生退出状态")
        val manager = context.getSystemService(ActivityManager::class.java)
            ?: return Exit(null, "无法取得本应用进程退出记录服务")
        val deadline = SystemClock.elapsedRealtime() + 5_000 // ROM exit records can lag
        do {
            val record = try {
                manager.getHistoricalProcessExitReasons(context.packageName, worker.pid, 8)
                    .firstOrNull {
                        it.pid == worker.pid && it.processName == context.packageName + ":nodeexec" &&
                            it.timestamp >= worker.startedAt
                    }
            } catch (_: Exception) { null }
            if (record != null) {
                if (record.reason != ApplicationExitInfo.REASON_EXIT_SELF) {
                    return Exit(null, "执行进程异常终止 reason=${record.reason} status=${record.status}")
                }
                if (record.status != expectedCode) {
                    return Exit(null, "JS/原生退出码不一致 js=$expectedCode native=${record.status}")
                }
                return Exit(record.status, null)
            }
            Thread.sleep(50)
        } while (SystemClock.elapsedRealtime() < deadline)
        return Exit(null, "执行进程已消失，但未取得匹配的系统退出记录")
    }
}

package com.maigent.host

import android.content.Context
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.UUID

/**
 * Per-start boot log: every manual start/restart gets a brand-new
 * log file, and only that session's lines may land in it.
 *
 * How stale lines used to mix in: the old design rotated one shared
 * file, but processes from the previous run (the :node process, the
 * watchdog) could still append afterwards — e.g. a health-check
 * failure logged 18 minutes into a session, or an old Node process
 * reporting its exit into the fresh log. Now:
 *
 * - [begin] creates `logs/session-<id>.log`, points
 *   `logs/current-session.txt` at it, and deletes every older
 *   session/legacy log file.
 * - Each process binds to the session id on its first [append]
 *   (MainActivity/HostService share a process, and [begin] rebinds
 *   that process to the new session). Later appends whose bound id
 *   no longer matches the pointer are dropped — that is exactly a
 *   stale process from the previous run talking late.
 * - Node's stdout/stderr are redirected by JNI to the session file
 *   path captured at launch, so an old Node process writes into its
 *   own (deleted) file, never the new one.
 *
 * Lines carry the real wall-clock time `[HH:mm:ss]`; the old
 * relative `[x.xs]` prefix kept its zero point in a file and showed
 * nonsense like `[1127.4s]` after the app process revived.
 */
object BootLog {
    @Volatile private var boundSession: String? = null

    private fun logDir(context: Context) = File(context.filesDir, "logs")
    private fun pointerFile(context: Context) =
        File(logDir(context), "current-session.txt")

    private fun currentSession(context: Context): String? = try {
        pointerFile(context).readText().trim().ifBlank { null }
    } catch (_: Exception) {
        null
    }

    private fun sessionFile(context: Context, session: String) =
        File(logDir(context), "session-$session.log")

    /** The current session's log file (legacy name before first start). */
    fun currentFile(context: Context): File {
        val session = currentSession(context)
        return if (session != null) sessionFile(context, session)
        else File(logDir(context), "node-server.log")
    }

    private fun prefix(): String =
        "[" + SimpleDateFormat("HH:mm:ss", Locale.US).format(Date()) + "]"

    /**
     * Start a fresh log session: new empty file, pointer switched,
     * old session files deleted. Called on manual start/restart,
     * before NodeService (re)launches.
     */
    @Synchronized
    fun begin(context: Context, label: String = "本次启动") {
        try {
            val dir = logDir(context).apply { mkdirs() }
            val session = SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US)
                .format(Date()) + "-" + UUID.randomUUID().toString().take(8)
            val log = sessionFile(context, session)
            val stamp = SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US)
                .format(Date())
            log.writeText("${prefix()} —— $label $stamp ——\n")
            // Switch the pointer only after the new file exists, then
            // remove every older log so nothing stale can be read.
            val tmp = File(dir, "current-session.tmp")
            tmp.writeText(session)
            if (!tmp.renameTo(pointerFile(context))) {
                pointerFile(context).writeText(session)
                tmp.delete()
            }
            boundSession = session
            dir.listFiles()?.forEach { file ->
                if (file != log && file != pointerFile(context) &&
                    (file.name.startsWith("session-") ||
                        file.name.startsWith("node-server") ||
                        file.name == "boot-start.txt")
                ) file.delete()
            }
        } catch (_: Exception) {
        }
    }

    /**
     * Resolve the file this process may write to, or null when this
     * process belongs to a previous session (drop the line).
     */
    @Synchronized
    private fun writableFile(context: Context): File? {
        val session = currentSession(context) ?: return currentFile(context)
        val bound = boundSession
        if (bound == null) {
            boundSession = session
            return sessionFile(context, session)
        }
        return if (bound == session) sessionFile(context, session) else null
    }

    /** Append one timestamped stage line. Safe from any process/thread. */
    @Synchronized
    fun append(context: Context, message: String) {
        try {
            val log = writableFile(context) ?: return
            log.parentFile?.mkdirs()
            log.appendText("${prefix()} $message\n")
        } catch (_: Exception) {
        }
    }

    /** Append a raw block (stack traces) under the same session guard. */
    @Synchronized
    fun appendBlock(context: Context, text: String) {
        try {
            val log = writableFile(context) ?: return
            log.parentFile?.mkdirs()
            log.appendText(text.trimEnd() + "\n")
        } catch (_: Exception) {
        }
    }
}

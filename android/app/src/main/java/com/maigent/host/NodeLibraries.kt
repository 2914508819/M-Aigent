package com.maigent.host

import android.system.Os
import android.system.OsConstants
import java.io.File

/** Shared by the Context runtime, app_process CLI and component installer.
 * app_process can enforce a stricter writable-code policy than the host VM.
 * Never depend on the host having loaded the same writable library earlier.
 */
internal object NodeLibraries {
    val names = listOf("libc++_shared.so", "libnode.so", "libnodebridge.so")
    private const val WRITE_BITS = 0x92 // 0222 (owner, group, other)
    private const val OWNER_READ = 0x100 // 0400; no executable bit needed by dlopen

    /** No load occurs until the entire dependency set has passed validation.
     * Also migrates existing 0600 components in place, without redownload.
     * These are app-private, app-owned files; this is not an integrity signature
     * or a defence against another compromised process with the same UID.
     */
    fun prepare(directory: File): List<File> {
        val libraries = names.map { File(directory, it) }
        for (library in libraries) {
            val stat = Os.lstat(library.absolutePath)
            check(OsConstants.S_ISREG(stat.st_mode) && stat.st_size > 0) {
                "运行库不是非空普通文件：${library.absolutePath}"
            }
        }
        for (library in libraries) {
            // chmod is idempotent, checked, and removes ALL write bits.
            // File.canWrite() alone is not a reliable mode-bit assertion.
            Os.chmod(library.absolutePath, OWNER_READ)
            val stat = Os.lstat(library.absolutePath)
            check(OsConstants.S_ISREG(stat.st_mode) &&
                (stat.st_mode and WRITE_BITS) == 0 &&
                (stat.st_mode and OWNER_READ) != 0) {
                "运行库必须只读：${library.absolutePath}"
            }
        }
        return libraries
    }

    fun load(directory: File, loader: (String) -> Unit = { System.load(it) }) {
        for (library in prepare(directory)) loader(library.absolutePath)
    }
}

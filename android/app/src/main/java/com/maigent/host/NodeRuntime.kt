package com.maigent.host

import android.content.Context
import java.io.File

/** JNI entry into the downloaded Node.js runtime (libnode.so, arm64). */
object NodeRuntime {
    @Volatile private var loaded = false

    @Synchronized
    fun ensureLoaded(context: Context) {
        if (loaded) return
        val dir = Components.nodeDir(context)
        // Dependencies first so the bridge finds them already loaded.
        for (name in listOf("libc++_shared.so", "libnode.so", "libnodebridge.so")) {
            val lib = File(dir, name)
            check(lib.isFile) { "缺少运行库 ${lib.absolutePath}" }
            System.load(lib.absolutePath)
        }
        loaded = true
    }

    /** Blocks until the Node process exits; call on a dedicated thread. */
    external fun nativeStart(args: Array<String>, logPath: String?): Int
}

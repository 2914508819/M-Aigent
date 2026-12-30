package com.maigent.host

import android.content.Context

/** JNI entry into the downloaded Node.js runtime (libnode.so, arm64). */
object NodeRuntime {
    @Volatile private var loaded = false

    @Synchronized
    fun ensureLoaded(context: Context) {
        if (loaded) return
        val dir = Components.nodeDir(context)
        NodeLibraries.load(dir)
        loaded = true
    }

    /** Blocks until the Node process exits; call on a dedicated thread. */
    external fun nativeStart(args: Array<String>, logPath: String?): Int
}

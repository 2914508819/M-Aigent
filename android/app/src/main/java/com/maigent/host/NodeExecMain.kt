package com.maigent.host

import android.system.Os
import java.io.File
import kotlin.system.exitProcess

/**
 * CLI entry for `node ...` child processes (3.6.5), entered via
 * libnodeshim.so -> app_process64 with this APK on CLASSPATH.
 * No Android Context exists here; host paths arrive via env
 * (MAIGENT_FILES_DIR / MAIGENT_NODE_DIR, set by the services and
 * propagated through spawn). Runs the same embedded bootstrap as
 * NodeExecService but in CLI mode: stdio stays the inherited
 * pipes so parents (tests, MCP stdio, fixture servers) see real
 * Node child semantics. Exit code is the process exit code.
 */
object NodeExecMain {
    @JvmStatic
    fun main(args: Array<String>) {
        val filesDir = System.getenv("MAIGENT_FILES_DIR").orEmpty()
        val nodeDir = System.getenv("MAIGENT_NODE_DIR").orEmpty()
        if (filesDir.isEmpty() || nodeDir.isEmpty()) {
            System.err.println("NodeExecMain: MAIGENT_FILES_DIR/MAIGENT_NODE_DIR 未设置。")
            exitProcess(127)
        }
        var code = 1
        try {
            NodeLibraries.load(File(nodeDir))
            Os.setenv("HOME", filesDir, true)
            if (System.getenv("TMPDIR").isNullOrEmpty()) {
                Os.setenv("TMPDIR", File(filesDir, "cache").apply { mkdirs() }.absolutePath, true)
            }
            Os.setenv("MAIGENT_NODE_CLI", "1", true)
            // Shim (3.7.0) hands us its job dir so it can verify
            // result.json landed (silent app_process no-run guard);
            // fall back to our own pid dir when launched directly.
            val shimJobDir = System.getenv("MAIGENT_NODE_JOBDIR").orEmpty()
            val jobDir = if (shimJobDir.isNotEmpty()) File(shimJobDir).apply { mkdirs() }
                else File(filesDir, "node-exec-cli/${Os.getpid()}").apply { mkdirs() }
            val bootstrap = File(jobDir, "bootstrap.mjs")
            bootstrap.writeText(NodeExecBootstrap.SOURCE)
            val cwd = System.getProperty("user.dir") ?: filesDir
            val nodeArgs = Array(args.size + 5) { i ->
                when (i) {
                    0 -> "node"
                    1 -> bootstrap.canonicalPath
                    2 -> jobDir.canonicalPath
                    3 -> cwd
                    4 -> "--"
                    else -> args[i - 5]
                }
            }
            // Null log path: no stdout/stderr redirect, inherited pipes.
            code = NodeRuntime.nativeStart(nodeArgs, null)
        } catch (error: Throwable) {
            System.err.println("NodeExecMain 失败：${error.javaClass.simpleName} ${error.message}")
            code = 1
        }
        exitProcess(if (code == 0) 0 else code)
    }
}

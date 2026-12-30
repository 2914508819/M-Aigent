package com.maigent.host

import android.app.Activity
import android.app.Instrumentation
import android.os.Bundle
import android.system.Os
import java.io.File

/** Framework-only on-device regression runner; no downloaded test framework.
 * Uses disposable app-cache fixtures, never the installed component directory.
 * Exercises production Kotlin prepare/load with an injected loader, NOT dlopen.
 */
class NodeLibrariesInstrumentation : Instrumentation() {
    override fun onCreate(arguments: Bundle?) {
        super.onCreate(arguments)
        start()
    }

    override fun onStart() {
        var passed = 0
        val failures = mutableListOf<String>()
        val root = File(targetContext.cacheDir, "node-libraries-test-${Os.getpid()}-${System.nanoTime()}")
        check(root.mkdirs())
        fun fixture(name: String): File = File(root, name).apply {
            check(mkdirs())
            NodeLibraries.names.forEach { File(this, it).writeText("fixture-not-an-ELF") }
        }
        fun run(name: String, body: () -> Unit) {
            try { body(); passed++ } catch (error: Throwable) {
                failures += "$name: ${error.javaClass.simpleName}: ${error.message}"
            }
        }
        fun rejectsBeforeLoad(dir: File) {
            val calls = mutableListOf<String>()
            val error = runCatching { NodeLibraries.load(dir) { calls += it } }.exceptionOrNull()
            check(error != null) { "invalid dependency set accepted" }
            check(calls.isEmpty()) { "partially loaded dependency set" }
        }
        try {
            run("0600 migration and ordered load after ALL files are sealed") {
                val dir = fixture("legacy")
                NodeLibraries.names.forEach { Os.chmod(File(dir, it).path, 0x180) }
                val calls = mutableListOf<String>()
                NodeLibraries.load(dir) { path ->
                    NodeLibraries.names.forEach {
                        check(Os.lstat(File(dir, it).path).st_mode and 0x1ff == 0x100)
                    }
                    calls += File(path).name
                }
                check(calls == NodeLibraries.names)
            }
            run("all write bits removed; repeated preparation is idempotent") {
                val dir = fixture("write-bits")
                NodeLibraries.names.forEach { Os.chmod(File(dir, it).path, 0x1b6) }
                repeat(2) { NodeLibraries.prepare(dir) }
                NodeLibraries.names.forEach {
                    val file = File(dir, it)
                    check(Os.lstat(file.path).st_mode and 0x1ff == 0x100)
                    check(file.readText() == "fixture-not-an-ELF")
                }
            }
            run("missing final dependency prevents any load") {
                val dir = fixture("missing")
                check(File(dir, NodeLibraries.names.last()).delete())
                rejectsBeforeLoad(dir)
            }
            run("empty dependency prevents any load") {
                val dir = fixture("empty")
                File(dir, NodeLibraries.names.last()).writeText("")
                rejectsBeforeLoad(dir)
            }
            run("symlink rejected without chmod of target") {
                val dir = fixture("symlink")
                val outside = File(root, "outside").apply { writeText("outside") }
                Os.chmod(outside.path, 0x180)
                val link = File(dir, NodeLibraries.names.first())
                check(link.delete())
                Os.symlink(outside.path, link.path)
                rejectsBeforeLoad(dir)
                check(Os.lstat(outside.path).st_mode and 0x1ff == 0x180)
            }
            run("directory rejected before any load") {
                val dir = fixture("directory")
                val file = File(dir, NodeLibraries.names.last())
                check(file.delete()); check(file.mkdir())
                rejectsBeforeLoad(dir)
            }
            run("loader failure propagates without loading later dependencies") {
                val dir = fixture("loader-error")
                var calls = 0
                val error = runCatching {
                    NodeLibraries.load(dir) { calls++; throw UnsatisfiedLinkError("fixture") }
                }.exceptionOrNull()
                check(error is UnsatisfiedLinkError && calls == 1)
            }
        } finally {
            root.deleteRecursively()
        }
        val result = Bundle().apply {
            putInt("passed", passed)
            putInt("failed", failures.size)
            putString("stream", "NodeLibraries: $passed passed, ${failures.size} failed\n" + failures.joinToString("\n"))
        }
        finish(if (failures.isEmpty()) Activity.RESULT_OK else Activity.RESULT_CANCELED, result)
    }
}

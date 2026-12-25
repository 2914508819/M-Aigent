package com.maigent.host

import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/** Health-checks the local M-Aigent service; never guesses or kills processes. */
object ServiceProbe {
    /**
     * Parsed /api/health. [bootId] is the answering process's own
     * random id (reported since long before A/B slots); [bootNonce]
     * is the pending-slot boot-instance nonce the host handed the
     * new slot at start (3.4.4), echoed back by >= 3.4.4 servers
     * and null otherwise.
     */
    data class Health(
        val version: String?,
        val bootId: String? = null,
        val bootNonce: String? = null,
        val buildId: String? = null,
    )

    /** Parsed /api/health, or null when unreachable / not M-Aigent. */
    fun health(serviceUrl: String): Health? = try {
        val conn = URL("$serviceUrl/api/health").openConnection() as HttpURLConnection
        conn.connectTimeout = 1500
        conn.readTimeout = 1500
        conn.requestMethod = "GET"
        // Bounded read: health is a tiny JSON, never slurp a whole body.
        val body = conn.inputStream.bufferedReader().use { reader ->
            val buffer = CharArray(65536)
            val read = reader.read(buffer)
            if (read < 0) "" else String(buffer, 0, read)
        }
        conn.disconnect()
        val json = JSONObject(body)
        if (json.optString("service") != "m-aigent") null
        else Health(
            json.optString("version").ifBlank { null },
            json.optString("bootId").ifBlank { null },
            json.optString("bootNonce").ifBlank { null },
            json.optString("buildId").ifBlank { null },
        )
    } catch (_: Exception) {
        null
    }

    /**
     * Healthy = M-Aigent answering, and when expectations are given
     * the running process must match them: [expectedVersion] (3.4.3)
     * and [expectedBootNonce] (3.4.4) — confirming a pending A/B
     * slot requires the new slot's own process, not a still-running
     * old one that merely shares the service name or even the
     * version (same-version rebuild / self-repair). Slot
     * confirmation itself goes through SourcePull.confirmMatches,
     * which also excludes the pre-start process by bootId.
     */
    fun isHealthy(
        serviceUrl: String,
        expectedVersion: String? = null,
        expectedBootNonce: String? = null,
    ): Boolean {
        val health = health(serviceUrl) ?: return false
        if (expectedVersion != null && health.version != expectedVersion) return false
        if (expectedBootNonce != null && health.bootNonce != expectedBootNonce) return false
        return true
    }
}

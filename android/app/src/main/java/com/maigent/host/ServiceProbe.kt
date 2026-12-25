package com.maigent.host

import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/** Health-checks the local M-Aigent service; never guesses or kills processes. */
object ServiceProbe {
    data class Health(val version: String?)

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
        else Health(json.optString("version").ifBlank { null })
    } catch (_: Exception) {
        null
    }

    /**
     * Healthy = M-Aigent answering, and when [expectedVersion] is
     * given the running version must match it (3.4.3): confirming a
     * pending A/B slot requires the new slot's own process, not a
     * still-running old one that merely shares the service name.
     */
    fun isHealthy(serviceUrl: String, expectedVersion: String? = null): Boolean {
        val health = health(serviceUrl) ?: return false
        return expectedVersion == null || health.version == expectedVersion
    }
}

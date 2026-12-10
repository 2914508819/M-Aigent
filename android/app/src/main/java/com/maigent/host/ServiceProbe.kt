package com.maigent.host

import java.net.HttpURLConnection
import java.net.URL

/** Health-checks the local M-Aigent service; never guesses or kills processes. */
object ServiceProbe {
    fun isHealthy(serviceUrl: String): Boolean = try {
        val conn = URL("$serviceUrl/api/health").openConnection() as HttpURLConnection
        conn.connectTimeout = 1500
        conn.readTimeout = 1500
        conn.requestMethod = "GET"
        val body = conn.inputStream.bufferedReader().readText()
        conn.disconnect()
        body.contains("\"service\"") && body.contains("m-aigent")
    } catch (_: Exception) {
        false
    }
}

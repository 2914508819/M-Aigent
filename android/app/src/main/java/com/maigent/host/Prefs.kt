package com.maigent.host

import android.content.Context

object Prefs {
    private const val NAME = "maigent_host"
    fun serviceUrl(context: Context): String =
        context.getSharedPreferences(NAME, Context.MODE_PRIVATE)
            .getString("service_url", "http://127.0.0.1:4173") ?: "http://127.0.0.1:4173"

    fun setServiceUrl(context: Context, url: String) {
        context.getSharedPreferences(NAME, Context.MODE_PRIVATE).edit()
            .putString("service_url", url.trim().trimEnd('/')).apply()
    }

    fun downloadBaseUrl(context: Context): String =
        context.getSharedPreferences(NAME, Context.MODE_PRIVATE)
            .getString("download_base_url", "") ?: ""

    fun setDownloadBaseUrl(context: Context, url: String) {
        context.getSharedPreferences(NAME, Context.MODE_PRIVATE).edit()
            .putString("download_base_url", url.trim()).apply()
    }

    fun bridgeToken(context: Context): String =
        context.getSharedPreferences(NAME, Context.MODE_PRIVATE)
            .getString("bridge_token", "") ?: ""

    fun setBridgeToken(context: Context, token: String) {
        context.getSharedPreferences(NAME, Context.MODE_PRIVATE).edit()
            .putString("bridge_token", token.trim()).apply()
    }
}

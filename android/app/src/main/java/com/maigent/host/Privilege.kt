package com.maigent.host

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import java.io.File
import java.util.concurrent.TimeUnit

/**
 * Permission ladder, escalated in order: accessibility -> adb
 * (Shizuku / wireless debugging) -> root (su). Each rung reports
 * its real state; nothing here pretends a grant exists.
 *
 * - Accessibility: service enabled in system settings AND connected.
 * - ADB: Shizuku app installed (its server still has to be started
 *   by the user via wireless debugging / adb; without the Shizuku
 *   API library we cannot bind its binder, so "installed" is the
 *   honest ceiling until the API is linked). Wireless-debugging
 *   toggle state is read from Settings.Global when readable.
 * - Root: su binary presence is passive detection; an actual grant
 *   is only claimed after `su -c id` returns uid=0, which the user
 *   triggers explicitly from the 能力 page (Magisk prompt).
 */
object Privilege {

    enum class Tier(val id: String, val title: String) {
        NONE("none", "未授权"),
        ACCESSIBILITY("accessibility", "无障碍"),
        ADB("adb", "ADB（Shizuku）"),
        ROOT("root", "Root"),
    }

    data class Rung(
        val tier: Tier,
        val granted: Boolean,
        val status: String,
    )

    private const val SHIZUKU_PACKAGE = "moe.shizuku.privileged.api"
    private val SU_PATHS = listOf(
        "/system/bin/su", "/system/xbin/su", "/sbin/su", "/su/bin/su",
        "/data/adb/magisk/su", "/debug_ramdisk/su",
    )

    fun accessibilityEnabled(context: Context): Boolean {
        val enabled = Settings.Secure.getString(
            context.contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES,
        ) ?: return false
        val component = "${context.packageName}/" +
            "${context.packageName}.HostAccessibilityService"
        return enabled.split(':').any { it.equals(component, ignoreCase = true) }
    }

    fun shizukuInstalled(context: Context): Boolean = try {
        context.packageManager.getPackageInfo(SHIZUKU_PACKAGE, 0)
        true
    } catch (_: PackageManager.NameNotFoundException) {
        false
    }

    fun wirelessDebuggingOn(context: Context): Boolean? = try {
        Settings.Global.getInt(context.contentResolver, "adb_wifi_enabled", 0) == 1
    } catch (_: Exception) {
        null
    }

    fun suBinary(): String? = SU_PATHS.firstOrNull { File(it).exists() }

    fun rootGranted(context: Context): Boolean =
        context.getSharedPreferences("maigent_host", Context.MODE_PRIVATE)
            .getBoolean("root_granted", false)

    private fun setRootGranted(context: Context, granted: Boolean) {
        context.getSharedPreferences("maigent_host", Context.MODE_PRIVATE)
            .edit().putBoolean("root_granted", granted).apply()
    }

    /**
     * Explicit root request: runs `su -c id` (Magisk/KernelSU prompt
     * appears). Blocking; call off the main thread. Returns a
     * human-readable result and caches the grant only on uid=0.
     */
    fun requestRoot(context: Context): String {
        val su = suBinary() ?: "su"
        return try {
            val process = ProcessBuilder(su, "-c", "id")
                .redirectErrorStream(true)
                .start()
            val output = process.inputStream.bufferedReader().readText().trim()
            if (!process.waitFor(30, TimeUnit.SECONDS)) {
                process.destroyForcibly()
                setRootGranted(context, false)
                "su 请求超时（30 秒），可能在等授权弹窗确认。"
            } else if (process.exitValue() == 0 && output.contains("uid=0")) {
                setRootGranted(context, true)
                "Root 已授权：$output"
            } else {
                setRootGranted(context, false)
                "Root 未授权（退出码 ${process.exitValue()}）：${output.take(200)}"
            }
        } catch (e: Exception) {
            setRootGranted(context, false)
            "su 执行失败：${e.message}（设备可能未 Root）"
        }
    }

    fun rungs(context: Context): List<Rung> {
        val a11yEnabled = accessibilityEnabled(context)
        val a11yConnected = HostAccessibilityService.connected
        val shizuku = shizukuInstalled(context)
        val wifiAdb = wirelessDebuggingOn(context)
        val su = suBinary()
        val root = rootGranted(context)
        return listOf(
            Rung(
                Tier.ACCESSIBILITY,
                granted = a11yEnabled && a11yConnected,
                status = when {
                    a11yEnabled && a11yConnected -> "已开启并连接，host.ui.* 可用"
                    a11yEnabled -> "已开启，服务连接中…"
                    else -> "未开启：点「去开启」在系统无障碍里打开 M·Aigent"
                },
            ),
            Rung(
                Tier.ADB,
                // Installed Shizuku alone is not a grant; its server
                // must be started and the API linked. Report honestly.
                granted = false,
                status = when {
                    shizuku && wifiAdb == true ->
                        "Shizuku 已安装、无线调试已开：在 Shizuku 里启动服务后接入（API 绑定待下一版）"
                    shizuku ->
                        "Shizuku 已安装：开无线调试并在 Shizuku 里启动服务"
                    wifiAdb == true ->
                        "无线调试已开，未装 Shizuku：装 Shizuku 后可走 ADB 档"
                    else -> "未接入：装 Shizuku + 开无线调试（开发者选项）"
                },
            ),
            Rung(
                Tier.ROOT,
                granted = root,
                status = when {
                    root -> "已授权（su uid=0 验证过）"
                    su != null -> "检测到 su（$su），点「请求 Root」弹授权确认"
                    else -> "未检测到 su，设备可能未 Root"
                },
            ),
        )
    }

    /** Highest rung actually granted right now. */
    fun currentTier(context: Context): Tier =
        rungs(context).lastOrNull { it.granted }?.tier ?: Tier.NONE

    // ---------- upgrade entry intents ----------

    fun accessibilitySettingsIntent(): Intent =
        Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)

    fun shizukuIntent(context: Context): Intent? =
        context.packageManager.getLaunchIntentForPackage(SHIZUKU_PACKAGE)

    fun shizukuStoreIntent(): Intent = Intent(
        Intent.ACTION_VIEW,
        Uri.parse("https://shizuku.rikka.app/download/"),
    )

    fun developerSettingsIntent(): Intent =
        Intent(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS)
}

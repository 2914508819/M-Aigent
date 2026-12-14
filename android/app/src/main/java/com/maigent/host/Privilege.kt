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

    fun accessibilityComponent(context: Context): String =
        "${context.packageName}/${context.packageName}.HostAccessibilityService"

    fun accessibilityEnabled(context: Context): Boolean {
        val enabled = Settings.Secure.getString(
            context.contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES,
        ) ?: return false
        val component = accessibilityComponent(context)
        val short = "${context.packageName}/.HostAccessibilityService"
        return enabled.split(':').any {
            it.equals(component, ignoreCase = true) || it.equals(short, ignoreCase = true)
        }
    }

    // ---------- root revive accessibility (2.9.7) ----------
    // With root already granted, accessibility no longer needs a
    // trip through system settings: su writes the secure settings
    // directly (merging into the existing enabled list, never
    // clobbering other services), and an enabled-but-disconnected
    // service is toggled off/on so the system rebinds it. Only
    // fires when a previous su grant is cached — auto-revive must
    // never pop a surprise Magisk prompt. Throttled so health
    // polls cannot spam su.
    @Volatile private var lastReviveAt = 0L
    private val reviveLock = Any()

    fun reviveAccessibilityAsync(context: Context) {
        if (HostAccessibilityService.connected || !rootGranted(context)) return
        Thread { reviveAccessibility(context) }.start()
    }

    /**
     * Blocking revive attempt; call off the main thread. Returns a
     * human-readable outcome. waitMs > 0 also waits for the service
     * to actually connect (ui() call path).
     */
    fun reviveAccessibility(context: Context, waitMs: Long = 0): String {
        if (HostAccessibilityService.connected) return "无障碍已连接"
        if (!rootGranted(context)) return "未 Root 授权，不自动拉活无障碍"
        synchronized(reviveLock) {
            if (HostAccessibilityService.connected) return "无障碍已连接"
            val now = System.currentTimeMillis()
            if (now - lastReviveAt < 20_000) {
                waitConnected(waitMs)
                return if (HostAccessibilityService.connected) "无障碍已连接"
                else "刚用 Root 拉活过无障碍，仍未连接（系统可能拦截）"
            }
            lastReviveAt = now
            val component = accessibilityComponent(context)
            val short = "${context.packageName}/.HostAccessibilityService"
            val current = Settings.Secure.getString(
                context.contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES,
            ) ?: ""
            val entries = current.split(':').filter { it.isNotBlank() }
            // Only merge well-formed component names into a shell
            // command; anything odd aborts instead of quoting games.
            if (entries.any { !it.matches(Regex("[A-Za-z0-9._]+/[A-Za-z0-9._]+")) })
                return "已开启的无障碍列表格式异常，未自动拉活"
            val others = entries.filter {
                !it.equals(component, ignoreCase = true) &&
                    !it.equals(short, ignoreCase = true)
            }
            val wasEnabled = others.size != entries.size
            val withOurs = (others + component).joinToString(":")
            val script = buildString {
                if (wasEnabled) {
                    // Enabled but disconnected (killed / crashed):
                    // toggle off first so the system rebinds on re-add.
                    append("settings put secure enabled_accessibility_services '")
                    append(others.joinToString(":").ifEmpty { "null" })
                    append("'; sleep 1; ")
                }
                append("settings put secure enabled_accessibility_services '")
                append(withOurs)
                append("'; settings put secure accessibility_enabled 1")
            }
            val su = suBinary() ?: "su"
            val outcome = try {
                val process = ProcessBuilder(su, "-c", script)
                    .redirectErrorStream(true)
                    .start()
                val output = process.inputStream.bufferedReader().readText().trim()
                if (!process.waitFor(15, TimeUnit.SECONDS)) {
                    process.destroyForcibly()
                    "Root 拉活无障碍超时"
                } else if (process.exitValue() == 0) {
                    "已用 Root 拉活无障碍"
                } else {
                    // Grant may have been revoked since it was cached.
                    setRootGranted(context, false)
                    "Root 拉活无障碍失败（退出码 ${process.exitValue()}）：${output.take(160)}"
                }
            } catch (e: Exception) {
                "Root 拉活无障碍失败：${e.message}"
            }
            waitConnected(waitMs)
            return if (HostAccessibilityService.connected) "无障碍已连接" else outcome
        }
    }

    private fun waitConnected(waitMs: Long) {
        val deadline = System.currentTimeMillis() + waitMs
        while (!HostAccessibilityService.connected &&
            System.currentTimeMillis() < deadline
        ) {
            try {
                Thread.sleep(150)
            } catch (_: InterruptedException) {
                return
            }
        }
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
                // Root in hand: revive accessibility right away so
                // host.ui.* works without a settings trip (2.9.7).
                val revive = reviveAccessibility(context, waitMs = 3_000)
                "Root 已授权：$output（$revive）"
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
                    a11yEnabled && root -> "已开启未连接：已 Root，需要时自动拉活"
                    a11yEnabled -> "已开启，服务连接中…"
                    root -> "未开启：已 Root，需要 host.ui.* 时自动拉活（也可点「去开启」手动开）"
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

package com.maigent.host

import android.content.Context
import java.io.File

object Prefs {
    private const val NAME = "maigent_host"
    private fun prefs(context: Context) =
        context.getSharedPreferences(NAME, Context.MODE_PRIVATE)

    fun serviceUrl(context: Context): String =
        prefs(context).getString("service_url", "http://127.0.0.1:4173")
            ?: "http://127.0.0.1:4173"

    fun setServiceUrl(context: Context, url: String) {
        prefs(context).edit()
            .putString("service_url", url.trim().trimEnd('/')).apply()
    }

    fun downloadBaseUrl(context: Context): String =
        prefs(context).getString("download_base_url", "") ?: ""

    fun setDownloadBaseUrl(context: Context, url: String) {
        prefs(context).edit().putString("download_base_url", url.trim()).apply()
    }

    /** Service-code pull source: "git" (default) or "server" (own server). */
    fun pullSourceType(context: Context): String =
        prefs(context).getString("pull_source_type", "git") ?: "git"

    fun setPullSourceType(context: Context, type: String) {
        prefs(context).edit()
            .putString("pull_source_type", if (type == "server") "server" else "git")
            .apply()
    }

    fun pullGitUrl(context: Context): String =
        prefs(context).getString("pull_git_url", "") ?: ""

    fun setPullGitUrl(context: Context, url: String) {
        prefs(context).edit().putString("pull_git_url", url.trim()).apply()
    }

    fun pullGitRef(context: Context): String =
        prefs(context).getString("pull_git_ref", "") ?: ""

    fun setPullGitRef(context: Context, ref: String) {
        prefs(context).edit().putString("pull_git_ref", ref.trim()).apply()
    }

    fun pullServerUrl(context: Context): String =
        prefs(context).getString("pull_server_url", "") ?: ""

    fun setPullServerUrl(context: Context, url: String) {
        prefs(context).edit().putString("pull_server_url", url.trim()).apply()
    }

    fun bridgeToken(context: Context): String =
        prefs(context).getString("bridge_token", "") ?: ""

    fun setBridgeToken(context: Context, token: String) {
        prefs(context).edit().putString("bridge_token", token.trim()).apply()
    }

    /**
     * Whether the user has asked for the Node service to run. Manual
     * start only: opening the app never flips this on. Stored as a
     * file (not SharedPreferences) so the :node process and the
     * watchdog always see the same value without multi-process prefs.
     */
    private fun desiredFile(context: Context) =
        File(context.filesDir, "service_desired")

    fun serviceDesired(context: Context): Boolean = desiredFile(context).isFile

    fun setServiceDesired(context: Context, desired: Boolean) {
        val file = desiredFile(context)
        if (desired) {
            file.parentFile?.mkdirs()
            if (!file.isFile) file.createNewFile()
        } else {
            file.delete()
        }
    }

    /**
     * 后台任务悬浮条 (3.1.4): default off. The switch only takes
     * effect together with the SYSTEM_ALERT_WINDOW grant; either
     * one missing means the bar never appears.
     */
    fun floatingBarEnabled(context: Context): Boolean =
        prefs(context).getBoolean("floating_bar_enabled", false)

    fun setFloatingBarEnabled(context: Context, enabled: Boolean) {
        prefs(context).edit().putBoolean("floating_bar_enabled", enabled).apply()
    }

    /**
     * 任务进度上岛 (3.1.8): Android 16 Live Updates promoted
     * notification. Default on — it is a standard notification,
     * systems without promotion just show it quietly; the switch
     * in App 设置 turns it off entirely.
     */
    fun liveIslandEnabled(context: Context): Boolean =
        prefs(context).getBoolean("live_island_enabled", true)

    fun setLiveIslandEnabled(context: Context, enabled: Boolean) {
        prefs(context).edit().putBoolean("live_island_enabled", enabled).apply()
    }

    /** Last dragged capsule position (px, TOP|START gravity); -1 = default spot. */
    fun floatingBarX(context: Context): Int =
        prefs(context).getInt("floating_bar_x", -1)

    fun floatingBarY(context: Context): Int =
        prefs(context).getInt("floating_bar_y", -1)

    fun setFloatingBarPosition(context: Context, x: Int, y: Int) {
        prefs(context).edit()
            .putInt("floating_bar_x", x)
            .putInt("floating_bar_y", y)
            .apply()
    }

    /**
     * 允许操作手机 (3.5.5): master gate for every phone-operation
     * tool (tap/swipe/input/key/launch/root/vscreen actions...).
     * Default OFF. Only the user flips it in 设置; the bridge
     * enforces it host-side so the AI cannot open or bypass it.
     * Read-only looking (dump/screenshot/OCR/locate) stays allowed.
     */
    fun phoneControlEnabled(context: Context): Boolean =
        prefs(context).getBoolean("phone_control_enabled", false)

    fun setPhoneControlEnabled(context: Context, enabled: Boolean) {
        prefs(context).edit().putBoolean("phone_control_enabled", enabled).apply()
    }

    /**
     * 定位模式三档滑动开关 (3.5.5): 0=控件树 (accessibility node
     * bounds only, no OCR), 1=自动 (default; tree first, ML Kit
     * OCR fallback on miss), 2=OCR识别 (ML Kit text boxes only,
     * no tree lookup). Only the user switches it in 设置; the AI
     * cannot change the档位.
     */
    const val LOCATE_TREE = 0
    const val LOCATE_AUTO = 1
    const val LOCATE_OCR = 2

    fun locateMode(context: Context): Int =
        prefs(context).getInt("locate_mode", LOCATE_AUTO).coerceIn(0, 2)

    fun setLocateMode(context: Context, mode: Int) {
        prefs(context).edit().putInt("locate_mode", mode.coerceIn(0, 2)).apply()
    }

    /** Per-capability tool switches (工具 page), default on. */
    fun capabilityEnabled(context: Context, capability: String): Boolean =
        prefs(context).getBoolean("cap_$capability", true)

    fun setCapabilityEnabled(context: Context, capability: String, enabled: Boolean) {
        prefs(context).edit().putBoolean("cap_$capability", enabled).apply()
    }
}

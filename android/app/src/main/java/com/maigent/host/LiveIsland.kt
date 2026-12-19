package com.maigent.host

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.BitmapFactory
import android.graphics.Color
import android.os.Build
import android.os.Bundle

/**
 * 任务状态上岛 (3.1.8 Live Updates 通道, 3.1.9 状态样式).
 *
 * The island shows STATUS only — 工作中 / 已回复 / 看屏幕 / 提问 /
 * 虚拟屏 — never task content or counts (user, 2026-12-19: content
 * belongs on the floating bar). Style follows the collapsed-icon-
 * capsule + expanded icon-and-text shape: our own sparkle glyph as
 * the small icon, the app icon as the large icon, the status word
 * as title and as the status-bar/island chip text, one short
 * status line under it. Transport stays the Android 16 Live
 * Updates promoted-ongoing standard channel HyperOS maps onto
 * 超级岛 — no vendor-private protocol, no whitelist bypass;
 * systems without promotion show a quiet ongoing notification.
 *
 * Fed by FloatingBar's /api/background-tasks poll (2s); shown only
 * while backgrounded. 已回复 is posted briefly by the poll when
 * work drains to zero, then cancelled. Compiled against API 34,
 * so API 36 surface goes through reflection / the documented
 * extra key.
 */
object LiveIsland {
    private const val CHANNEL_ID = "maigent_live_island"
    private const val NOTIFICATION_ID = 99_001
    private const val EXTRA_REQUEST_PROMOTED_ONGOING = "android.requestPromotedOngoing"

    @Volatile private var shownSignature: String? = null

    private fun subtitle(status: String): String = when (status) {
        "提问" -> "等你回答，点开处理"
        "看屏幕" -> "正在看屏幕"
        "虚拟屏" -> "虚拟屏操作中"
        "已回复" -> "回复好了，点开看"
        else -> "正在干活，点开看内容"
    }

    /** Whether the system will promote us; null below API 36. */
    fun promotionAllowed(context: Context): Boolean? {
        if (Build.VERSION.SDK_INT < 36) return null
        return try {
            val manager = context.getSystemService(NotificationManager::class.java)
            manager.javaClass.getMethod("canPostPromotedNotifications")
                .invoke(manager) as? Boolean
        } catch (_: Exception) {
            null
        }
    }

    /**
     * Show [status] on the island. [ongoing] false = the brief
     * 已回复 landing state (not promoted, auto-cancels on tap).
     * Null status cancels.
     */
    fun update(context: Context, status: String?, ongoing: Boolean = true) {
        if (status.isNullOrEmpty() ||
            !Prefs.liveIslandEnabled(context) || TaskNotification.inForeground
        ) {
            cancel(context)
            return
        }
        if (Build.VERSION.SDK_INT >= 33 &&
            context.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) return
        val signature = "$status|$ongoing"
        if (signature == shownSignature) return
        try {
            val manager = context.getSystemService(NotificationManager::class.java)
            if (Build.VERSION.SDK_INT >= 26) {
                manager.createNotificationChannel(
                    NotificationChannel(
                        CHANNEL_ID,
                        "任务状态上岛",
                        NotificationManager.IMPORTANCE_DEFAULT,
                    ).apply { description = "后台任务状态在超级岛/状态栏显示" },
                )
            }
            val open = PendingIntent.getActivity(
                context, NOTIFICATION_ID,
                Intent(context, MainActivity::class.java).addFlags(
                    Intent.FLAG_ACTIVITY_NEW_TASK or
                        Intent.FLAG_ACTIVITY_CLEAR_TOP or
                        Intent.FLAG_ACTIVITY_SINGLE_TOP,
                ),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
            val text = subtitle(status)
            val builder = Notification.Builder(context, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_island_status)
                .setColor(Color.parseColor("#a18ae8"))
                .setContentTitle(status)
                .setContentText(text)
                .setStyle(Notification.BigTextStyle().bigText(text))
                .setContentIntent(open)
                .setOngoing(ongoing)
                .setAutoCancel(!ongoing)
                .setOnlyAlertOnce(true)
                .setCategory(
                    if (status == "提问") Notification.CATEGORY_MESSAGE
                    else Notification.CATEGORY_PROGRESS,
                )
            try {
                BitmapFactory.decodeResource(context.resources, R.mipmap.ic_launcher)
                    ?.let { builder.setLargeIcon(it) }
            } catch (_: Exception) { /* glyph alone still reads fine */ }
            if (ongoing && status != "提问") builder.setProgress(0, 0, true)
            if (ongoing) {
                builder.addExtras(Bundle().apply {
                    putBoolean(EXTRA_REQUEST_PROMOTED_ONGOING, true)
                })
                try {
                    builder.javaClass
                        .getMethod("setShortCriticalText", String::class.java)
                        .invoke(builder, status)
                } catch (_: Exception) { /* pre-36: extra above still rides */ }
                try {
                    builder.javaClass
                        .getMethod(
                            "setRequestPromotedOngoing",
                            Boolean::class.javaPrimitiveType,
                        )
                        .invoke(builder, true)
                } catch (_: Exception) { /* 36.0: extra key is the request */ }
            }
            manager.notify(NOTIFICATION_ID, builder.build())
            shownSignature = signature
        } catch (_: Exception) {
            // Never break the poll loop over an island update.
        }
    }

    fun cancel(context: Context) {
        if (shownSignature == null) return
        shownSignature = null
        try {
            context.getSystemService(NotificationManager::class.java)
                .cancel(NOTIFICATION_ID)
        } catch (_: Exception) { /* already gone */ }
    }
}

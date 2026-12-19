package com.maigent.host

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle

/**
 * 任务进度上岛 (3.1.8): Android 16 Live Updates (promoted ongoing
 * notification) — the standard channel HyperOS maps onto the
 * 超级岛 surface. No Xiaomi-private API, no vendor bypass: manifest
 * POST_PROMOTED_NOTIFICATIONS + ongoing + request-promotion extra +
 * a qualifying style (BigText). Systems without promotion (older
 * Android, promotion denied by user/OEM) just show a quiet ongoing
 * progress notification, updated in place under one stable id and
 * cancelled the moment nothing runs — the 3.0.4 task-end and 3.1.0
 * reply-done notifications remain the completion signal.
 *
 * Fed by FloatingBar's existing /api/background-tasks poll (2s);
 * shown only while the app is backgrounded, like the capsule.
 * Compiled against API 34, so API 36 surface (setShortCriticalText,
 * setRequestPromotedOngoing, canPostPromotedNotifications) goes
 * through reflection / the documented extra key.
 */
object LiveIsland {
    private const val CHANNEL_ID = "maigent_live_island"
    private const val NOTIFICATION_ID = 99_001
    // Notification.EXTRA_REQUEST_PROMOTED_ONGOING (API 36.1); the
    // string key is the documented pre-36.1 way to request it.
    private const val EXTRA_REQUEST_PROMOTED_ONGOING = "android.requestPromotedOngoing"

    @Volatile private var shownLabel: String? = null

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

    fun update(context: Context, total: Int, label: String?, detail: String?) {
        if (total <= 0 || label.isNullOrEmpty() ||
            !Prefs.liveIslandEnabled(context) || TaskNotification.inForeground
        ) {
            cancel(context)
            return
        }
        if (Build.VERSION.SDK_INT >= 33 &&
            context.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) return
        // Same text as last poll: leave the island untouched instead
        // of re-notifying every 2 seconds.
        val signature = "$label|${detail.orEmpty()}"
        if (signature == shownLabel) return
        try {
            val manager = context.getSystemService(NotificationManager::class.java)
            if (Build.VERSION.SDK_INT >= 26) {
                manager.createNotificationChannel(
                    NotificationChannel(
                        CHANNEL_ID,
                        "任务进度上岛",
                        NotificationManager.IMPORTANCE_DEFAULT,
                    ).apply { description = "后台任务进行中时在超级岛/状态栏显示进度" },
                )
            }
            val text = detail?.takeIf { it.isNotEmpty() }
                ?.let { "正在跑：$it" } ?: "点开回 M-Aigent 看进度"
            val open = PendingIntent.getActivity(
                context, NOTIFICATION_ID,
                Intent(context, MainActivity::class.java).addFlags(
                    Intent.FLAG_ACTIVITY_NEW_TASK or
                        Intent.FLAG_ACTIVITY_CLEAR_TOP or
                        Intent.FLAG_ACTIVITY_SINGLE_TOP,
                ),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
            val builder = Notification.Builder(context, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.ic_dialog_info)
                .setContentTitle(label)
                .setContentText(text)
                .setStyle(Notification.BigTextStyle().bigText(text))
                .setContentIntent(open)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setCategory(Notification.CATEGORY_PROGRESS)
                .setProgress(0, 0, true)
                .addExtras(Bundle().apply {
                    putBoolean(EXTRA_REQUEST_PROMOTED_ONGOING, true)
                })
            // API 36+: status-bar/island chip text + explicit
            // promotion request, when the platform has them.
            try {
                builder.javaClass
                    .getMethod("setShortCriticalText", String::class.java)
                    .invoke(builder, "${total}个")
            } catch (_: Exception) { /* pre-36: extra above still rides */ }
            try {
                builder.javaClass
                    .getMethod("setRequestPromotedOngoing", Boolean::class.javaPrimitiveType)
                    .invoke(builder, true)
            } catch (_: Exception) { /* 36.0: extra key is the request */ }
            manager.notify(NOTIFICATION_ID, builder.build())
            shownLabel = signature
        } catch (_: Exception) {
            // Never break the poll loop over an island update.
        }
    }

    fun cancel(context: Context) {
        if (shownLabel == null) return
        shownLabel = null
        try {
            context.getSystemService(NotificationManager::class.java)
                .cancel(NOTIFICATION_ID)
        } catch (_: Exception) { /* already gone */ }
    }
}

package com.maigent.host

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build

/**
 * The single foreground-service notification (0.2.6.8).
 *
 * HostService (main process), NodeService (:node) and BuildService
 * (:build) each must call startForeground, and each used to post its
 * own notification (ids 1/2/3, three channels), so the shade showed
 * two or three M·Aigent entries at once. They now all share one id,
 * one channel and one text, so only a single entry ever shows:
 * 「Node.js 服务正在后台运行中」.
 *
 * When the :node / :build process exits, the system may drop the
 * shared notification even though HostService is still foreground;
 * HostService's probe calls [ensurePosted] to put it back.
 */
object ServiceNotification {
    const val ID = 1
    private const val CHANNEL_ID = "maigent_service"
    const val TEXT = "Node.js 服务正在后台运行中"

    fun build(context: Context): Notification {
        if (Build.VERSION.SDK_INT >= 26) {
            context.getSystemService(NotificationManager::class.java)
                .createNotificationChannel(
                    NotificationChannel(
                        CHANNEL_ID,
                        "M·Aigent 服务",
                        NotificationManager.IMPORTANCE_LOW,
                    )
                )
        }
        val openIntent = PendingIntent.getActivity(
            context, 0, Intent(context, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        return Notification.Builder(context, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle("M·Aigent")
            .setContentText(TEXT)
            .setContentIntent(openIntent)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .build()
    }

    /** Re-post the shared notification if a sibling process took it down. */
    fun ensurePosted(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java)
        val present = try {
            manager.activeNotifications.any { it.id == ID }
        } catch (_: Exception) {
            true
        }
        if (!present) manager.notify(ID, build(context))
    }

    /** Drop the pre-0.2.6.8 per-service notifications and channels. */
    fun cleanUpLegacy(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.cancel(2)
        manager.cancel(3)
        if (Build.VERSION.SDK_INT >= 26) {
            manager.deleteNotificationChannel("maigent_host")
            manager.deleteNotificationChannel("maigent_node")
            manager.deleteNotificationChannel("maigent_build")
        }
    }
}

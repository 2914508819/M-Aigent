package com.maigent.host

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import java.util.concurrent.atomic.AtomicInteger

/**
 * Task-end system notifications (3.0.4, 目标清单第 5 条).
 *
 * The Node service asks over the own bridge (host.task.notify) when
 * a background subagent reaches a terminal state; this object posts
 * the shade entry — but only while no activity is resumed, so the
 * user watching the app is never interrupted by a notification
 * about what is already on screen. Approval requests are NOT this:
 * they stay in-app under the top bar, unchanged.
 *
 * Children ending under the same parent conversation share a
 * notification group with a summary entry, so several finishing at
 * once bundle instead of flooding the shade. Tapping an entry
 * opens MainActivity with the parent conversation id; MainActivity
 * foregrounds the workbench and deep-links to that conversation.
 */
object TaskNotification {
    const val EXTRA_CONVERSATION_ID = "maigent.task.conversationId"
    private const val CHANNEL_ID = "maigent_task_end"
    // Foreground-service notification owns id 1 (ServiceNotification);
    // task entries live far away from it and from host.notify's
    // timestamp ids.
    private const val ID_BASE = 100_000

    /** Resumed-activity count, fed by MainActivity/BrowserActivity. */
    private val resumed = AtomicInteger(0)

    fun activityResumed() {
        resumed.incrementAndGet()
    }

    fun activityPaused() {
        resumed.updateAndGet { if (it > 0) it - 1 else 0 }
    }

    val inForeground: Boolean get() = resumed.get() > 0

    /** Stable positive id from a string key (group / notification). */
    private fun idFor(key: String): Int =
        ID_BASE + (key.hashCode() and 0x3fff_ffff) % 900_000

    private fun openIntent(context: Context, conversationId: String, requestCode: Int): PendingIntent {
        val intent = Intent(context, MainActivity::class.java)
            .addFlags(
                Intent.FLAG_ACTIVITY_NEW_TASK or
                    Intent.FLAG_ACTIVITY_CLEAR_TOP or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP,
            )
            .putExtra(EXTRA_CONVERSATION_ID, conversationId)
        return PendingIntent.getActivity(
            context, requestCode, intent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
    }

    /**
     * Post one task-end entry. Returns a short machine reason when
     * skipped ("foreground" / "permission") so the bridge reply can
     * say so honestly; null means posted. Never throws into the
     * bridge handler.
     */
    fun post(
        context: Context,
        title: String,
        text: String,
        conversationId: String,
        groupKey: String,
        notificationKey: String,
    ): String? {
        if (inForeground) return "foreground"
        if (Build.VERSION.SDK_INT >= 33 &&
            context.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) return "permission"
        return try {
            val manager = context.getSystemService(NotificationManager::class.java)
            if (Build.VERSION.SDK_INT >= 26) {
                manager.createNotificationChannel(
                    NotificationChannel(
                        CHANNEL_ID,
                        "任务完成",
                        NotificationManager.IMPORTANCE_DEFAULT,
                    ).apply { description = "后台子代理任务完成或失败时通知" },
                )
            }
            val group = "maigent_task_${groupKey.ifEmpty { "root" }}"
            val entryId = idFor("entry:$notificationKey")
            val entryBuilder = Notification.Builder(context, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.ic_dialog_info)
                .setContentTitle(title)
                .setContentText(text)
                .setStyle(Notification.BigTextStyle().bigText(text))
                .setContentIntent(openIntent(context, conversationId, entryId))
                .setAutoCancel(true)
                .setGroup(group)
            // Inline reply (3.0.9): answer without opening the app;
            // the reply lands in the parent conversation.
            if (conversationId.isNotEmpty()) {
                entryBuilder.addAction(
                    NotifyReply.action(context, conversationId, entryId, CHANNEL_ID, title),
                )
            }
            val entry = entryBuilder.build()
            manager.notify(entryId, entry)
            // Group summary: one bundled entry per parent
            // conversation, updated in place as more children end.
            val summaryId = idFor("summary:$group")
            val summary = Notification.Builder(context, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.ic_dialog_info)
                .setContentTitle("后台任务")
                .setContentText(title)
                .setContentIntent(openIntent(context, conversationId, summaryId))
                .setAutoCancel(true)
                .setGroup(group)
                .setGroupSummary(true)
                .build()
            manager.notify(summaryId, summary)
            null
        } catch (_: Exception) {
            "failed"
        }
    }
}

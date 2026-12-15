package com.maigent.host

import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.RemoteInput
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.util.UUID
import kotlin.concurrent.thread

/**
 * Inline reply on heads-up / shade notifications (3.0.9).
 *
 * host.notify and task-end notifications carry a 「回复」 action:
 * tapping it opens the system RemoteInput box (input + send)
 * right in the notification; the reply is posted to the local
 * Node service as a normal user message in the notification's
 * conversation, which also triggers the model reply server-side
 * (client disconnect does not cancel generation). Tapping the
 * notification body still opens the conversation in the app.
 */
object NotifyReply {
    const val ACTION_REPLY = "com.maigent.host.NOTIFY_REPLY"
    const val KEY_TEXT = "maigent.reply.text"
    const val EXTRA_CONVERSATION_ID = "maigent.reply.conversationId"
    const val EXTRA_NOTIFICATION_ID = "maigent.reply.notificationId"
    const val EXTRA_CHANNEL_ID = "maigent.reply.channelId"
    const val EXTRA_TITLE = "maigent.reply.title"

    /** 「回复」 action for a notification bound to a conversation. */
    fun action(
        context: Context,
        conversationId: String,
        notificationId: Int,
        channelId: String,
        title: String,
    ): Notification.Action {
        val intent = Intent(context, NotifyReplyReceiver::class.java)
            .setAction(ACTION_REPLY)
            .putExtra(EXTRA_CONVERSATION_ID, conversationId)
            .putExtra(EXTRA_NOTIFICATION_ID, notificationId)
            .putExtra(EXTRA_CHANNEL_ID, channelId)
            .putExtra(EXTRA_TITLE, title)
        // RemoteInput fill-in needs a mutable PendingIntent.
        val pending = PendingIntent.getBroadcast(
            context, notificationId, intent,
            PendingIntent.FLAG_MUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val input = RemoteInput.Builder(KEY_TEXT)
            .setLabel("回复…")
            .build()
        return Notification.Action.Builder(
            android.R.drawable.ic_menu_send, "回复", pending,
        ).addRemoteInput(input).build()
    }

    /** Open-conversation intent shared by notify paths. */
    fun openIntent(context: Context, conversationId: String, requestCode: Int): PendingIntent {
        val intent = Intent(context, MainActivity::class.java)
            .addFlags(
                Intent.FLAG_ACTIVITY_NEW_TASK or
                    Intent.FLAG_ACTIVITY_CLEAR_TOP or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP,
            )
        if (conversationId.isNotEmpty())
            intent.putExtra(TaskNotification.EXTRA_CONVERSATION_ID, conversationId)
        return PendingIntent.getActivity(
            context, requestCode, intent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
    }
}

class NotifyReplyReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != NotifyReply.ACTION_REPLY) return
        val text = RemoteInput.getResultsFromIntent(intent)
            ?.getCharSequence(NotifyReply.KEY_TEXT)?.toString()?.trim().orEmpty()
        val conversationId = intent.getStringExtra(NotifyReply.EXTRA_CONVERSATION_ID).orEmpty()
        val notificationId = intent.getIntExtra(NotifyReply.EXTRA_NOTIFICATION_ID, 0)
        val channelId = intent.getStringExtra(NotifyReply.EXTRA_CHANNEL_ID).orEmpty()
        val title = intent.getStringExtra(NotifyReply.EXTRA_TITLE).orEmpty()
        if (text.isEmpty() || conversationId.isEmpty()) return
        val pending = goAsync()
        thread {
            val sent = try {
                postReply(context, conversationId, text)
            } catch (_: Exception) {
                false
            }
            // RemoteInput requires the notification to be updated,
            // otherwise the system keeps showing a spinner.
            updateNotification(context, notificationId, channelId, title, conversationId, text, sent)
            pending.finish()
        }
    }

    /**
     * POST the reply as a user message and let generation run
     * server-side. Reads only until the stream's first bytes
     * (the `saved` event) confirm acceptance, then disconnects;
     * disconnect is not a stop signal in the service.
     */
    private fun postReply(context: Context, conversationId: String, text: String): Boolean {
        val base = Prefs.serviceUrl(context).trimEnd('/')
        val encoded = URLEncoder.encode(conversationId, "UTF-8").replace("+", "%20")
        val connection = URL("$base/api/conversations/$encoded/messages/stream")
            .openConnection() as HttpURLConnection
        connection.requestMethod = "POST"
        connection.connectTimeout = 5_000
        connection.readTimeout = 15_000
        connection.doOutput = true
        connection.setRequestProperty("Content-Type", "application/json; charset=utf-8")
        connection.setRequestProperty("X-M-Aigent", "1")
        val body = JSONObject()
            .put("id", UUID.randomUUID().toString())
            .put("text", text)
            .toString()
        connection.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
        val code = connection.responseCode
        if (code !in 200..299) {
            connection.disconnect()
            return false
        }
        // Wait for the first chunk (saved event) before letting go.
        try {
            connection.inputStream.use { stream ->
                val buffer = ByteArray(1024)
                stream.read(buffer)
            }
        } catch (_: Exception) {
            // Headers already said accepted; generation continues.
        }
        connection.disconnect()
        return true
    }

    private fun updateNotification(
        context: Context,
        notificationId: Int,
        channelId: String,
        title: String,
        conversationId: String,
        text: String,
        sent: Boolean,
    ) {
        if (notificationId == 0 || channelId.isEmpty()) return
        val manager = context.getSystemService(NotificationManager::class.java)
        val shownTitle = title.ifEmpty { "M·Aigent" }
        val builder = Notification.Builder(context, channelId)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle(shownTitle)
            .setContentText(if (sent) "已回复：$text" else "回复发送失败，点开会话重试")
            .setContentIntent(NotifyReply.openIntent(context, conversationId, notificationId))
            .setAutoCancel(true)
        if (!sent) {
            // Keep the reply box available for another try.
            builder.addAction(
                NotifyReply.action(context, conversationId, notificationId, channelId, shownTitle),
            )
        }
        manager.notify(notificationId, builder.build())
    }
}

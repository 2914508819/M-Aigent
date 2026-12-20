package com.maigent.host

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.drawable.Icon
import android.os.Build
import android.os.Bundle
import org.json.JSONObject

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
 * 超级岛; systems without promotion show a quiet ongoing
 * notification. (3.2.4 adds the focus protocol, see below.)
 *
 * Fed by FloatingBar's /api/background-tasks poll (2s). 已回复 is
 * posted briefly by the poll when work drains to zero, then
 * cancelled. Compiled against API 34, so API 36 surface goes
 * through reflection / the documented extra key.
 *
 * 3.2.4 — the island must show in the FOREGROUND too (user:
 * "我要的是灵动岛可以在前台显示，你给我搞成悬浮条"). The 3.2.3
 * in-app overlay capsule replica is deleted; the floating bar
 * never shows the virtual screen. Instead the notification now
 * also carries Xiaomi's focus-notification protocol
 * (miui.focus.param param_v2 + miui.focus.pics, the documented
 * local-creation shape) alongside Live Updates, and nothing in
 * our code suppresses it while foregrounded — HyperOS renders
 * the real 超级岛, tap expands it, and the expanded state drops
 * down to the virtual-screen frame (BigPicture). Updates never
 * auto-expand (enableFloat/islandFirstFloat false): a re-post
 * must not flash over the user or interrupt typing. Honest
 * limit: focus-notification rendering is gated by HyperOS
 * permission/whitelist on some builds; without it the same
 * notification still rides Live Updates as before.
 *
 * 3.2.5 — why the island still did not expand / show in the
 * foreground (user device, 3.2.4): two faults were OURS.
 * (1) BigPictureStyle is not a promotable Live Updates style
 * (Standard/BigText/Call/Progress/Metric only), so attaching
 * the vscreen frame as BigPicture silently demoted the whole
 * notification; HyperOS then rendered its own promoted
 * template (progress bar, no frame) and a tap fired the
 * content intent into the app. The frame now rides only the
 * focus payload (miui.focus.pics + baseInfo picInfo, the
 * pull-down small window), the notification style stays
 * BigText, and ongoing island states carry NO content intent
 * at all — tap/pull-down expands, never jumps into M-Aigent.
 * (2) One failed daemon probe downgraded the forced vscreen
 * island to an ordinary status post (subtitle text, content
 * intent, no frame); FloatingBar now keeps the forced state
 * sticky across transient probe failures. The remaining
 * foreground limit is the SYSTEM's: HyperOS does not render
 * the promoted/focus island while the publishing app itself
 * is foreground (same publisher-foreground suppression other
 * OEM capsules document), and focus rendering is whitelist
 * gated — without a hook/whitelist no notification payload
 * can force the real island over our own foreground. That is
 * stated, not papered over with an overlay replica.
 *
 * 3.2.2 — virtual-screen visibility is a security surface, not a
 * preference (user: an upstream model injected through a relay
 * must not get a hidden second screen). While the virtual
 * display exists the island is FORCED: it ignores the 上岛
 * switch and the foreground suppression, carries the phone-clone
 * glyph, and its expanded state is a small window onto the
 * virtual screen itself (BigPictureStyle with the latest frame,
 * refreshed by the poll). 看屏幕 carries an eye glyph. The
 * state comes from the host probing the vscreen daemon directly,
 * never from anything the model can report or suppress.
 */
object LiveIsland {
    private const val CHANNEL_ID = "maigent_live_island"
    private const val NOTIFICATION_ID = 99_001
    private const val EXTRA_REQUEST_PROMOTED_ONGOING = "android.requestPromotedOngoing"

    @Volatile private var shownSignature: String? = null
    @Volatile private var sequence = 0L

    private fun iconFor(status: String): Int = when (status) {
        "看屏幕" -> R.drawable.ic_island_eye
        "虚拟屏" -> R.drawable.ic_island_vscreen
        else -> R.drawable.ic_island_status
    }

    private fun colorFor(status: String): Int = Color.parseColor(
        when (status) {
            "看屏幕" -> "#ffb84d"
            "虚拟屏" -> "#ff7a59"
            else -> "#a18ae8"
        },
    )

    private fun subtitle(status: String): String = when (status) {
        "提问" -> "等你回答，点开处理"
        "看屏幕" -> "正在看屏幕"
        "虚拟屏" -> "虚拟屏操作中"
        "已回复" -> "回复好了，点开看"
        else -> "正在干活，点开看内容"
    }

    /**
     * Xiaomi focus-notification / 超级岛 payload (param_v2), the
     * documented local-creation shape: summary island = status
     * glyph + status word, expanded = baseInfo title/content.
     * islandFirstFloat/enableFloat stay false so posting or
     * updating never auto-expands over the user (3.2.4 flicker).
     */
    private fun focusParam(status: String, text: String, hasFrame: Boolean): String {
        val picInfo = JSONObject().put("type", 1).put("pic", "miui.focus.pic_status")
        val island = JSONObject()
            .put("islandProperty", 1)
            .put("highlightColor", "#A18AE8")
            .put(
                "bigIslandArea",
                JSONObject()
                    .put(
                        "imageTextInfoLeft",
                        JSONObject().put("type", 1).put("picInfo", picInfo)
                            .put(
                                "textInfo",
                                JSONObject().put("title", status)
                                    .put("content", text)
                                    .put("useHighLight", false),
                            ),
                    )
                    .put("picInfo", picInfo),
            )
            .put("smallIslandArea", JSONObject().put("picInfo", picInfo))
        return JSONObject().put(
            "param_v2",
            JSONObject()
                .put("protocol", 1)
                .put("business", "agent_task")
                .put("enableFloat", false)
                .put("islandFirstFloat", false)
                .put("updatable", true)
                .put("orderId", "maigent-island")
                .put("sequence", ++sequence)
                .put("ticker", status)
                .put("tickerPic", "miui.focus.pic_status")
                .put("aodTitle", status)
                .put("aodPic", "miui.focus.pic_status")
                .put("param_island", island)
                .put("picInfo", picInfo)
                .put("islandTimeout", 720)
                .put(
                    "baseInfo",
                    JSONObject().put("type", 2).put("title", status)
                        .put("content", text)
                        .put("subContent", "下拉展开看虚拟屏画面")
                        .put("showDivider", true)
                        .put(
                            "picInfo",
                            JSONObject().put("type", 1).put(
                                "pic",
                                if (hasFrame) "miui.focus.pic_vscreen"
                                else "miui.focus.pic_status",
                            ),
                        ),
                ),
        ).toString()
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
     *
     * [force] (virtual display alive): the 上岛 switch does not
     * apply — the user must always see that the AI has a second
     * screen. Foreground never suppresses the island (3.2.4).
     * [frame] is the latest
     * virtual-screen frame; expanding the island shows it as a
     * small window. [frameKey] changes when the frame does, so an
     * unchanged frame does not re-notify every poll. [detail]
     * overrides the subtitle (e.g. the app on the virtual screen).
     */
    fun update(
        context: Context,
        status: String?,
        ongoing: Boolean = true,
        force: Boolean = false,
        frame: Bitmap? = null,
        frameKey: String? = null,
        detail: String? = null,
    ) {
        if (status.isNullOrEmpty() ||
            (!force && !Prefs.liveIslandEnabled(context))
        ) {
            cancel(context)
            return
        }
        if (Build.VERSION.SDK_INT >= 33 &&
            context.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) return
        val signature = "$status|$ongoing|$force|${detail.orEmpty()}|${frameKey.orEmpty()}"
        if (signature == shownSignature) return
        try {
            val manager = context.getSystemService(NotificationManager::class.java)
            if (Build.VERSION.SDK_INT >= 26) {
                manager.createNotificationChannel(
                    NotificationChannel(
                        CHANNEL_ID,
                        "任务状态上岛",
                        NotificationManager.IMPORTANCE_DEFAULT,
                    ).apply { description = "任务状态在超级岛/状态栏显示，前台后台都显示" },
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
            val text = detail ?: subtitle(status)
            val builder = Notification.Builder(context, CHANNEL_ID)
                .setSmallIcon(iconFor(status))
                .setColor(colorFor(status))
                .setContentTitle(status)
                .setContentText(text)
                // BigText only (3.2.5): BigPictureStyle is not
                // promotable, attaching the frame that way
                // demoted the island to a system template with
                // no frame. The frame rides the focus payload
                // below; expanded/pull-down shows it there.
                .setStyle(Notification.BigTextStyle().bigText(text))
                // No content intent while ongoing (3.2.5, was
                // force-only in 3.2.3): tap/pull-down must
                // EXPAND the island to the vscreen small
                // window, never jump into M-Aigent. One
                // downgraded ordinary post reintroduced the
                // intent and the tap jumped (user, 3.2.4).
                // Only the brief 已回复 landing opens the app.
                .apply { if (!ongoing) setContentIntent(open) }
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
            // Xiaomi 超级岛 local-creation protocol (3.2.4): the
            // focus param + status glyph ride the same
            // notification as Live Updates, so HyperOS can render
            // the real island in the foreground too; tap expands,
            // expanded drops to the BigPicture vscreen frame.
            try {
                val pics = Bundle().apply {
                    putParcelable(
                        "miui.focus.pic_status",
                        Icon.createWithResource(context, iconFor(status)),
                    )
                    if (frame != null) putParcelable(
                        "miui.focus.pic_vscreen",
                        Icon.createWithBitmap(frame),
                    )
                }
                builder.addExtras(Bundle().apply {
                    putBundle("miui.focus.pics", pics)
                    // Actions ride both the bundle and extras
                    // top level (reference protocol shape); the
                    // expand action is a no-op broadcast target
                    // so pull-down stays a system expand, not
                    // an app launch.
                    putBundle("miui.focus.actions", Bundle())
                })
                val notification = builder.build()
                notification.extras.putString(
                    "miui.focus.param", focusParam(status, text, frame != null),
                )
                manager.notify(NOTIFICATION_ID, notification)
            } catch (_: Exception) {
                manager.notify(NOTIFICATION_ID, builder.build())
            }
            shownSignature = signature
        } catch (_: Exception) {
            // Never break the poll loop over an island update.
        }
    }

    /**
     * Forget the shown signature so the next update re-posts even
     * when nothing changed. HyperOS drops/hides the promoted
     * island on foreground transitions and tap-expand; without
     * this the dedupe above kept a dead island dead (3.2.3).
     */
    fun invalidate() {
        shownSignature = null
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

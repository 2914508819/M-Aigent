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
 * 3.2.6 — 退步兼容 (user: "后台显示的灵动岛展不开也点不了，
 * 实在不行准备退步兼容"; foreground island no longer pursued).
 * The island is now STATUS-ONLY for real: no frame bitmap rides
 * the notification at all (the 8s frame re-posts were part of
 * the main-screen flicker), re-posts are throttled and silent,
 * and tap/action opens VScreenPreviewActivity — a small-window
 * page that really expands — instead of relying on HyperOS
 * pull-down, which never opened the frame on device.
 *
 * 3.2.7 — 跳转方式复盘 (user: "灵动岛说白了就是实时通知，
 * 归根结底就是通知，通知本身就有下拉打开小窗的功能。思考
 * 跳转方式是否错误"). Yes, ours was wrong in three ways, and
 * each one alone breaks the system expand gesture:
 * (1) We set a contentIntent on the ongoing island, so a tap
 *     fired our jump (preview page / app) instead of the
 *     system expanding the notification — the exact "点进去就
 *     跳转" seen on device. Ongoing states now carry NO
 *     contentIntent: tap/pull-down is the system's expand.
 *     Only 提问/已回复 (states that need the user inside the
 *     app) keep a jump; the 看虚拟屏 action stays as fallback.
 * (2) The expanded card had nothing to expand TO: 3.2.6 took
 *     the frame out of the notification entirely. The frame is
 *     back, but only in the focus payload (miui.focus.pic_frame
 *     + baseInfo picInfo, the pull-down small window), never
 *     BigPictureStyle (not promotable, 3.2.5). Frame-only
 *     re-posts are capped at 8s so this does not re-add the
 *     flicker churn 3.2.6 removed.
 * (3) The payload diverged from Xiaomi's documented template:
 *     channel was IMPORTANCE_DEFAULT (template: HIGH — a
 *     default channel never floats/expands as an island),
 *     islandFirstFloat was false (template default true: first
 *     appearance is the expanded state), timeout used the
 *     wrong key (islandTimeout), and miui.focus.actions was an
 *     empty bundle. All aligned; enableFloat stays false so
 *     UPDATES never auto-expand over the user's typing.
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
    private const val CHANNEL_ID = "maigent_live_island_v2"
    private const val OLD_CHANNEL_ID = "maigent_live_island"
    private const val NOTIFICATION_ID = 99_001
    private const val EXTRA_REQUEST_PROMOTED_ONGOING = "android.requestPromotedOngoing"

    @Volatile private var shownSignature: String? = null
    @Volatile private var sequence = 0L
    @Volatile private var lastPostedAt = 0L
    @Volatile private var lastForce = false

    // Flicker cap (3.2.6): status flip-flops （看屏幕<->虚拟屏
    // around each see) re-posted the island every few seconds
    // over the main screen. Non-urgent re-posts wait at least
    // this long; the 2s poll retries, so a state that settles
    // still lands, just without the strobe.
    private const val MIN_REPOST_MS = 5_000L
    // Frame-only re-posts (3.2.7): the expanded card's picture
    // refreshes at most this often; status changes keep the
    // 5s cap above and urgent states post immediately.
    private const val MIN_FRAME_REPOST_MS = 8_000L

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
        "虚拟屏" -> "虚拟屏操作中，下拉看画面"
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
    private fun focusParam(
        status: String,
        text: String,
        hasFrame: Boolean,
        vscreenActive: Boolean,
    ): String {
        val picInfo = JSONObject().put("type", 1).put("pic", "miui.focus.pic_status")
        // Expanded card picture (3.2.7): the vscreen frame when
        // we have one, else the status glyph. This is what the
        // pull-down small window shows.
        val cardPic = JSONObject().put("type", 1).put(
            "pic", if (hasFrame) "miui.focus.pic_frame" else "miui.focus.pic_status",
        )
        val textInfo = JSONObject().put("title", status)
            .put("content", text)
            .put("useHighLight", false)
        val island = JSONObject()
            .put("islandProperty", 1)
            .put("highlightColor", "#A18AE8")
            .put(
                "bigIslandArea",
                JSONObject()
                    .put(
                        "imageTextInfoLeft",
                        JSONObject().put("type", 1).put("picInfo", picInfo)
                            .put("textInfo", textInfo)
                            // Template docs render this key both
                            // ways; carry both, harmless either way.
                            .put("miui.focus.paramtextInfo", textInfo),
                    )
                    .put("picInfo", picInfo),
            )
            .put("smallIslandArea", JSONObject().put("picInfo", picInfo))
        return JSONObject().put(
            "param_v2",
            JSONObject()
                .put("protocol", 1)
                .put("business", "agent_task")
                // Template defaults (3.2.7): first appearance
                // floats expanded, updates do not re-expand.
                .put("enableFloat", false)
                .put("islandFirstFloat", true)
                .put("updatable", true)
                .put("reopen", "reopen")
                .put("orderId", "maigent-island")
                .put("sequence", ++sequence)
                .put("ticker", status)
                .put("tickerPic", "miui.focus.pic_status")
                .put("aodTitle", status)
                .put("aodPic", "miui.focus.pic_status")
                .put("param_island", island)
                .put("timeout", 720)
                .put(
                    "baseInfo",
                    JSONObject().put("type", 2).put("title", status)
                        .put("content", text)
                        // 虚拟屏入口只在虚拟屏真活动时出现
                        // (3.6.6): the template used to carry
                        // 下拉看虚拟屏画面 + 看虚拟屏 on EVERY
                        // status, so a plain 已回复 lock-screen
                        // card advertised a virtual screen that
                        // was never called. Status-only states
                        // get no subContent, no hint, no action.
                        .apply {
                            if (vscreenActive) {
                                put("subContent", "下拉看虚拟屏画面")
                                put("showDivider", true)
                            }
                        }
                        .put("picInfo", cardPic),
                )
                .apply {
                    if (vscreenActive) put(
                        "hintInfo",
                        JSONObject().put("type", 1).put("title", "看虚拟屏")
                            .put(
                                "actionInfo",
                                JSONObject()
                                    .put("action", "miui.focus.action_preview"),
                            ),
                    )
                },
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
     * screen. Tap/pull-down expands the notification itself
     * (3.2.7: no contentIntent on ongoing states — a jump
     * intent is what broke the system expand gesture); the
     * 看虚拟屏 action opens VScreenPreviewActivity as fallback.
     * [detail] overrides the subtitle (e.g. the app on the
     * virtual screen). [frame]/[frameKey]: latest vscreen frame
     * for the expanded card, focus payload only.
     */
    fun update(
        context: Context,
        status: String?,
        ongoing: Boolean = true,
        force: Boolean = false,
        detail: String? = null,
        frame: Bitmap? = null,
        frameKey: String? = null,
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
        // Throttle non-urgent re-posts (3.2.6 flicker cap).
        // Urgent = first post, forced-state change, 提问/已回复.
        val urgent = shownSignature == null || force != lastForce ||
            status == "提问" || status == "已回复" || !ongoing
        val sincePost = System.currentTimeMillis() - lastPostedAt
        if (!urgent && sincePost < MIN_REPOST_MS) return
        // Frame-only change: same status/detail, new picture.
        val frameOnly = !urgent && shownSignature != null &&
            shownSignature!!.substringBeforeLast('|') ==
            signature.substringBeforeLast('|')
        if (frameOnly && sincePost < MIN_FRAME_REPOST_MS) return
        try {
            val manager = context.getSystemService(NotificationManager::class.java)
            if (Build.VERSION.SDK_INT >= 26) {
                // HIGH (3.2.7, template shape): the old DEFAULT
                // channel never floats/expands as an island.
                // Importance is immutable per channel, hence v2;
                // drop the old one so settings show one entry.
                manager.deleteNotificationChannel(OLD_CHANNEL_ID)
                manager.createNotificationChannel(
                    NotificationChannel(
                        CHANNEL_ID,
                        "任务状态上岛",
                        NotificationManager.IMPORTANCE_HIGH,
                    ).apply {
                        description = "任务状态在超级岛/状态栏显示，下拉展开看内容"
                        setSound(null, null)
                        enableVibration(false)
                    },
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
            // 退步展开通道 (3.2.6): tap/action opens the
            // virtual-screen small-window page.
            val preview = PendingIntent.getActivity(
                context, NOTIFICATION_ID + 1,
                Intent(context, VScreenPreviewActivity::class.java).addFlags(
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
                // promotable, attaching a frame that way
                // demoted the island to a system template.
                // 3.2.7: frame rides the focus payload only
                // (expanded card), never the style.
                .setStyle(Notification.BigTextStyle().bigText(text))
                // No jump intent on ongoing states (3.2.7):
                // the island IS a notification — tap/pull-down
                // must expand it (small window), and a
                // contentIntent is exactly what hijacked that
                // gesture into an app jump on device. Only
                // 提问/已回复, which need the user in the app,
                // keep the jump; 看虚拟屏 action is the
                // explicit fallback into the preview page.
                .apply {
                    if (!ongoing || status == "提问") setContentIntent(open)
                }
                .apply {
                    if (force) addAction(
                        Notification.Action.Builder(
                            Icon.createWithResource(
                                context, R.drawable.ic_island_vscreen,
                            ),
                            "看虚拟屏",
                            preview,
                        ).build(),
                    )
                }
                .setOngoing(ongoing)
                .setAutoCancel(!ongoing)
                .setOnlyAlertOnce(true)
                // Silent updates (3.2.6): a status flip must
                // never peek/float over the main screen and
                // interrupt typing.
                .apply {
                    if (ongoing) try {
                        javaClass.getMethod(
                            "setSilent", Boolean::class.javaPrimitiveType,
                        ).invoke(this, true)
                    } catch (_: Exception) { /* older framework */ }
                }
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
            // notification as Live Updates. Status only;
            // tap opens the preview page (3.2.6).
            try {
                val pics = Bundle().apply {
                    putParcelable(
                        "miui.focus.pic_status",
                        Icon.createWithResource(context, iconFor(status)),
                    )
                    if (frame != null) putParcelable(
                        "miui.focus.pic_frame",
                        Icon.createWithBitmap(frame),
                    )
                }
                // Preview action only while the virtual
                // display is actually alive (force, host-probed
                // in FloatingBar) — same gate as the Android
                // action above and the focus hint (3.6.6).
                val actions = Bundle().apply {
                    if (force) putParcelable(
                        "miui.focus.action_preview",
                        Notification.Action.Builder(
                            Icon.createWithResource(
                                context, R.drawable.ic_island_vscreen,
                            ),
                            "看虚拟屏",
                            preview,
                        ).build(),
                    )
                }
                builder.addExtras(Bundle().apply {
                    putBundle("miui.focus.pics", pics)
                    putBundle("miui.focus.actions", actions)
                })
                val notification = builder.build()
                notification.extras.putString(
                    "miui.focus.param",
                    focusParam(status, text, frame != null, force),
                )
                manager.notify(NOTIFICATION_ID, notification)
            } catch (_: Exception) {
                manager.notify(NOTIFICATION_ID, builder.build())
            }
            shownSignature = signature
            lastPostedAt = System.currentTimeMillis()
            lastForce = force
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
        lastForce = false
        try {
            context.getSystemService(NotificationManager::class.java)
                .cancel(NOTIFICATION_ID)
        } catch (_: Exception) { /* already gone */ }
    }
}

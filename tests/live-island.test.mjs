import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

test('3.1.9: 任务进度上岛走 Android 16 Live Updates 标准通道', async () => {
  const manifest = await read('android/app/src/main/AndroidManifest.xml');
  assert.match(manifest, /android\.permission\.POST_PROMOTED_NOTIFICATIONS/);
  const island = await read('android/app/src/main/java/com/maigent/host/LiveIsland.kt');
  assert.match(island, /android\.requestPromotedOngoing/);
  assert.match(island, /setOngoing\(ongoing\)/);
  assert.match(island, /BigTextStyle/);
  // 3.2.2: eye glyph for 看屏幕, phone-clone for 虚拟屏.
  // (3.2.5: frame moved off BigPicture, see below.)
  assert.match(island, /ic_island_eye/);
  assert.match(island, /ic_island_vscreen/);
  const eye = await read('android/app/src/main/res/drawable/ic_island_eye.xml');
  const clone = await read('android/app/src/main/res/drawable/ic_island_vscreen.xml');
  assert.match(eye, /<vector/);
  assert.match(clone, /<vector/);
  // Forced while the display exists: switch + foreground checks
  // are bypassed only under force, and the state is probed from
  // the daemon host-side, never via Node/model reporting.
  assert.match(island, /!force && !Prefs\.liveIslandEnabled/);
  const engine = await read('android/app/src/main/java/com/maigent/host/VScreenEngine.kt');
  assert.match(engine, /fun displayState/);
  assert.match(engine, /fun latestFrame/);
  assert.match(engine, /"probe", true/);
  const daemon = await read('android/app/src/main/java/com/maigent/host/VScreenDaemon.kt');
  assert.match(daemon, /optBoolean\("probe", false\) != true/);
  assert.match(island, /setShortCriticalText/);
  const prefs = await read('android/app/src/main/java/com/maigent/host/Prefs.kt');
  assert.match(prefs, /live_island_enabled", true/);
  const bar = await read('android/app/src/main/java/com/maigent/host/FloatingBar.kt');
  assert.match(bar, /LiveIsland\.update\(context, status \?: "工作中"\)/);
  assert.match(bar, /VScreenEngine\.displayState\(context\)/);
  assert.match(bar, /force = true/);
  // 3.1.9: island status only （工作中/已回复/看屏幕/提问/虚拟屏）,
  // no counts, no task content; bar shows content.
  for (const word of ['工作中', '已回复', '看屏幕', '提问', '虚拟屏'])
    assert.ok(island.includes(word) || bar.includes(word), word);
  assert.doesNotMatch(island, /\$\{total\}个|正在跑/);
  assert.match(island, /ic_island_status/);
  assert.match(bar, /optString\("content"\)/);
  assert.match(bar, /show\(content, completed = false\)/);
  const main = await read('android/app/src/main/java/com/maigent/host/MainActivity.kt');
  assert.match(main, /任务进度上岛/);
});

test('3.2.3: 展开不结束、虚拟屏控件树、工步默认折叠', async () => {
  const island = await read('android/app/src/main/java/com/maigent/host/LiveIsland.kt');
  // 3.2.7 supersedes: ongoing island has no jump intent.
  assert.match(island, /if \(!ongoing \|\| status == "提问"\) setContentIntent\(open\)/);
  assert.match(island, /fun invalidate\(\)/);
  const bar = await read('android/app/src/main/java/com/maigent/host/FloatingBar.kt');
  assert.match(bar, /LiveIsland\.invalidate\(\)/);
  const daemon = await read('android/app/src/main/java/com/maigent/host/VScreenDaemon.kt');
  assert.match(daemon, /lastFrameCopyAt < 350/);
  // Virtual-screen control tree via accessibility windows.
  const a11y = await read(
    'android/app/src/main/java/com/maigent/host/HostAccessibilityService.kt',
  );
  assert.match(a11y, /windowsOnAllDisplays\.get\(displayId\)/); // 3.3.2 supersedes getWindows filter
  const engine = await read('android/app/src/main/java/com/maigent/host/VScreenEngine.kt');
  assert.match(engine, /host\.vscreen\.dump/);
  assert.match(engine, /Dump\.Err/); // 3.3.2 distinguished codes
  const caps = await read('android/app/src/main/java/com/maigent/host/Capabilities.kt');
  assert.match(caps, /host\.vscreen\.dump/);
  const chat = await read('apps/web/src/pages/Chat.tsx');
  assert.doesNotMatch(chat, /useState\(live\)/);
});

test('3.2.4: 岛前台显示不靠悬浮条、悬浮条不显示虚拟屏、屏闪 churn 掐掉', async () => {
  const bar = await read('android/app/src/main/java/com/maigent/host/FloatingBar.kt');
  // No in-app capsule replica, no vscreen frame in the bar, no
  // infinite breathing animation redrawing the overlay surface.
  assert.doesNotMatch(bar, /capsuleWanted|showCapsule|frameExpanded|ObjectAnimator|ImageView/);
  // Bar: other apps only. Island: foreground included.
  assert.match(bar, /!foreground/);
  assert.doesNotMatch(bar, /islandWanted =[^;]*!foreground/);
  // 3.2.7: frame fetched for the expanded card, re-post capped.
  assert.match(bar, /VScreenEngine\.latestFrame\(context\)/);
  const island = await read('android/app/src/main/java/com/maigent/host/LiveIsland.kt');
  // Foreground never suppresses the island in our code.
  assert.doesNotMatch(island, /TaskNotification\.inForeground/);
  // Xiaomi focus protocol rides the same notification; updates
  // never auto-expand over the user.
  assert.match(island, /miui\.focus\.param/);
  assert.match(island, /miui\.focus\.pics/);
  assert.match(island, /"enableFloat", false/);
  // 3.2.7 template default: first appearance floats expanded.
  assert.match(island, /"islandFirstFloat", true/);
  assert.match(island, /miui\.focus\.pic_frame/);
});

test('3.2.4: 虚拟屏禁 IME 防组字污染、注入优先、剪贴板恢复、dump 取应用窗口', async () => {
  const daemon = await read('android/app/src/main/java/com/maigent/host/VScreenDaemon.kt');
  assert.match(daemon, /set-display-ime-policy/);
  assert.match(daemon, /setDisplayImePolicy/);
  assert.match(daemon, /applyImePolicyLocked\(\)/);
  assert.match(daemon, /injectInputEvent/);
  assert.match(daemon, /剪贴板已恢复/);
  const a11y = await read(
    'android/app/src/main/java/com/maigent/host/HostAccessibilityService.kt',
  );
  assert.match(a11y, /TYPE_APPLICATION/);
  assert.doesNotMatch(a11y, /compareByDescending<android\.view\.accessibility\.AccessibilityWindowInfo> \{ it\.isFocused \}\s*\.thenByDescending \{ it\.isActive \}\s*\.thenByDescending/);
});

test('3.2.5: 岛展开不跳 App、BigPicture 不降级、强制态粘性、dump root 兜底、版本对齐', async () => {
  const island = await read('android/app/src/main/java/com/maigent/host/LiveIsland.kt');
  // BigPictureStyle is not promotable: frame must not use it.
  assert.doesNotMatch(island, /Notification\.BigPictureStyle/);
  assert.match(island, /BigTextStyle/);
  // 3.2.6退步 supersedes no-intent: tap opens preview/app.
  assert.match(island, /VScreenPreviewActivity/);
  assert.doesNotMatch(island, /setProgress\(0, 0, true\)/);
  assert.match(island, /miui\.focus\.actions/);
  assert.match(island, /hasFrame/); // 3.2.7 frame back in payload
  const bar = await read('android/app/src/main/java/com/maigent/host/FloatingBar.kt');
  // Transient probe failure must not downgrade the forced island.
  assert.match(bar, /lastVscreen/);
  assert.match(bar, /20_000L/);
  const engine = await read('android/app/src/main/java/com/maigent/host/VScreenEngine.kt');
  // 3.3.2 supersedes: fake uiautomator fallback deleted.
  assert.doesNotMatch(engine, /uiautomatorDump|uiautomator-root/);
  const main = await read('android/app/src/main/java/com/maigent/host/MainActivity.kt');
  assert.match(main, /cloudStale/);
  assert.match(main, /云端缓存延迟/);
  const pkg = JSON.parse(await read('package.json'));
  assert.equal(pkg.version, '3.7.7');
  const comps = await read('android/app/src/main/java/com/maigent/host/Components.kt');
  assert.match(comps, /APP_VERSION = "3.7.7"/);
});

test('3.2.6: 岛退步兼容——状态可见、点开预览小窗、闪屏掐源头', async () => {
  const island = await read('android/app/src/main/java/com/maigent/host/LiveIsland.kt');
  assert.match(island, /ic_island_eye/);
  assert.match(island, /ic_island_vscreen/);
  // 3.2.7: frame in focus payload, capped re-posts.
  assert.match(island, /miui\.focus\.pic_frame/);
  assert.match(island, /MIN_FRAME_REPOST_MS = 8_000L/);
  assert.match(island, /if \(!ongoing \|\| status == "提问"\) setContentIntent\(open\)/);
  assert.match(island, /"看虚拟屏"/);
  // Re-post throttle + silent updates: status flips must not
  // strobe/peek over the main screen.
  assert.match(island, /MIN_REPOST_MS = 5_000L/);
  assert.match(island, /"setSilent"/);
  const preview = await read(
    'android/app/src/main/java/com/maigent/host/VScreenPreviewActivity.kt',
  );
  assert.match(preview, /class VScreenPreviewActivity/);
  assert.match(preview, /VScreenEngine\.latestFrame/);
  assert.match(preview, /onPause/);
  const manifest = await read('android/app/src/main/AndroidManifest.xml');
  assert.match(manifest, /VScreenPreviewActivity/);
  assert.match(manifest, /android:versionCode=\"377\"/);
  const bar = await read('android/app/src/main/java/com/maigent/host/FloatingBar.kt');
  assert.doesNotMatch(bar, /updateViewLayout\(view, layout\)\s*\n\s*else/);
  assert.match(bar, /BAR_UPDATE_MS = 4_000L/);
  assert.match(bar, /minOf\(dp\(context, 300\)/);
  const bg = await read('apps/server/background-tasks.mjs');
  assert.match(bg, /ISLAND_LATCH_MS = 12_000/);
});

test('3.2.7: 岛是通知——下拉展开小窗，不跳 App，模板对齐', async () => {
  const island = await read('android/app/src/main/java/com/maigent/host/LiveIsland.kt');
  // No jump intent hijacking tap/pull-down expand on ongoing.
  assert.doesNotMatch(island, /setContentIntent\(if \(force\)/);
  assert.match(island, /if \(!ongoing \|\| status == "提问"\) setContentIntent\(open\)/);
  // Template shape: HIGH channel v2, first-float, timeout key,
  // real actions bundle, frame in expanded card payload only.
  assert.match(island, /maigent_live_island_v2/);
  assert.match(island, /IMPORTANCE_HIGH/);
  assert.match(island, /"islandFirstFloat", true/);
  assert.match(island, /"timeout", 720/);
  assert.doesNotMatch(island, /"islandTimeout"/);
  assert.match(island, /miui\.focus\.action_preview/);
  assert.match(island, /miui\.focus\.pic_frame/);
  assert.doesNotMatch(island, /Notification\.BigPictureStyle/);
  const bar = await read('android/app/src/main/java/com/maigent/host/FloatingBar.kt');
  assert.match(bar, /frame = frame\?\.first, frameKey = frame\?\.second/);
});

test('3.3.2: 虚拟屏控件树跨屏 API、删假 uiautomator 兜底、root=null 区分报错', async () => {
  const a11y = await read(
    'android/app/src/main/java/com/maigent/host/HostAccessibilityService.kt',
  );
  // getWindows() is default-display only; cross-display is this.
  assert.match(a11y, /windowsOnAllDisplays\.get\(displayId\)/);
  assert.doesNotMatch(a11y, /windows\.filter \{ it\.displayId/);
  assert.match(a11y, /SDK_INT < 30/);
  for (const code of ['DUMP_NO_WINDOW', 'DUMP_NO_APP_WINDOW', 'DUMP_ROOT_NULL'])
    assert.match(a11y, new RegExp(code));
  assert.match(a11y, /accessibility-all-displays/);
  const engine = await read('android/app/src/main/java/com/maigent/host/VScreenEngine.kt');
  assert.doesNotMatch(engine, /uiautomatorDump|uiautomator-root|rootExec\([^)]*uiautomator/);
  assert.match(engine, /Dump\.Err/);
  const bridge = await read('android/app/src/main/java/com/maigent/host/BridgeServer.kt');
  assert.match(bridge, /Dump\.Err/);
});

test('3.6.8: 虚拟屏入口只在虚拟屏真活动时出现，已回复不带', async () => {
  const island = await read('android/app/src/main/java/com/maigent/host/LiveIsland.kt');
  // focusParam takes the host-probed vscreen-alive gate (force).
  assert.match(island, /vscreenActive: Boolean/);
  assert.match(island, /focusParam\(status, text, frame != null, force\)/);
  // subContent + hint only inside the gate, never unconditional.
  assert.match(island, /if \(vscreenActive\) \{\s*\n\s*put\("subContent", "下拉看虚拟屏画面"\)/);
  assert.match(island, /if \(vscreenActive\) put\(\s*\n\s*"hintInfo"/);
  assert.doesNotMatch(island, /\.put\("subContent", "下拉看虚拟屏画面"\)\s*\n\s*\.put\("showDivider"/);
  // Focus actions bundle gated the same way as the Android action.
  assert.match(island, /if \(force\) putParcelable\(\s*\n\s*"miui\.focus\.action_preview"/);
  // 已回复 subtitle stays status-only.
  assert.match(island, /"已回复" -> "回复好了，点开看"/);
});

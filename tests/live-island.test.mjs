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
  // 3.2.6退步: tap opens preview page (forced) or app, never dead.
  assert.match(island, /setContentIntent\(if \(force\) preview else open\)/);
  assert.match(island, /fun invalidate\(\)/);
  const bar = await read('android/app/src/main/java/com/maigent/host/FloatingBar.kt');
  assert.match(bar, /LiveIsland\.invalidate\(\)/);
  const daemon = await read('android/app/src/main/java/com/maigent/host/VScreenDaemon.kt');
  assert.match(daemon, /lastFrameCopyAt < 350/);
  // Virtual-screen control tree via accessibility windows.
  const a11y = await read(
    'android/app/src/main/java/com/maigent/host/HostAccessibilityService.kt',
  );
  assert.match(a11y, /windows\.filter \{ it\.displayId == displayId \}/);
  const engine = await read('android/app/src/main/java/com/maigent/host/VScreenEngine.kt');
  assert.match(engine, /host\.vscreen\.dump/);
  assert.match(engine, /VSCREEN_DUMP_FAILED/);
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
  // 3.2.6: no frame fetched for the island at all.
  assert.doesNotMatch(bar, /latestFrame|FRAME_REFETCH/);
  const island = await read('android/app/src/main/java/com/maigent/host/LiveIsland.kt');
  // Foreground never suppresses the island in our code.
  assert.doesNotMatch(island, /TaskNotification\.inForeground/);
  // Xiaomi focus protocol rides the same notification; updates
  // never auto-expand over the user.
  assert.match(island, /miui\.focus\.param/);
  assert.match(island, /miui\.focus\.pics/);
  assert.match(island, /"enableFloat", false/);
  assert.match(island, /"islandFirstFloat", false/);
  // 3.2.6: no frame in the notification, status only.
  assert.doesNotMatch(island, /pic_vscreen/);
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
  assert.doesNotMatch(island, /hasFrame/);
  const bar = await read('android/app/src/main/java/com/maigent/host/FloatingBar.kt');
  // Transient probe failure must not downgrade the forced island.
  assert.match(bar, /lastVscreen/);
  assert.match(bar, /20_000L/);
  const engine = await read('android/app/src/main/java/com/maigent/host/VScreenEngine.kt');
  assert.match(engine, /uiautomator dump --display/);
  assert.match(engine, /uiautomator-root/);
  const main = await read('android/app/src/main/java/com/maigent/host/MainActivity.kt');
  assert.match(main, /cloudStale/);
  assert.match(main, /云端缓存延迟/);
  const pkg = JSON.parse(await read('package.json'));
  assert.equal(pkg.version, '3.2.6');
  const comps = await read('android/app/src/main/java/com/maigent/host/Components.kt');
  assert.match(comps, /APP_VERSION = "3\.2\.6"/);
});

test('3.2.6: 岛退步兼容——状态可见、点开预览小窗、闪屏掐源头', async () => {
  const island = await read('android/app/src/main/java/com/maigent/host/LiveIsland.kt');
  // Status-only island: eye/clone glyphs, no frame bitmap, no
  // frameKey in the signature (frame changes never re-notify).
  assert.match(island, /ic_island_eye/);
  assert.match(island, /ic_island_vscreen/);
  assert.doesNotMatch(island, /pic_vscreen|frameKey|Icon\.createWithBitmap/);
  // Tap/action opens the preview small-window page when forced.
  assert.match(island, /setContentIntent\(if \(force\) preview else open\)/);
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
  assert.match(manifest, /android:versionCode="326"/);
  const bar = await read('android/app/src/main/java/com/maigent/host/FloatingBar.kt');
  // Bar: no frame fetch, fixed width (no overlay relayout on
  // text change), content swaps capped.
  assert.doesNotMatch(bar, /latestFrame|updateViewLayout\(view, layout\)\s*\n\s*else/);
  assert.match(bar, /BAR_UPDATE_MS = 4_000L/);
  assert.match(bar, /minOf\(dp\(context, 300\)/);
  const bg = await read('apps/server/background-tasks.mjs');
  assert.match(bg, /ISLAND_LATCH_MS = 12_000/);
});

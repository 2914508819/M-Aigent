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
  // 3.2.2: eye glyph for 看屏幕, phone-clone for 虚拟屏,
  // expanded island = BigPicture small window onto the vscreen.
  assert.match(island, /ic_island_eye/);
  assert.match(island, /ic_island_vscreen/);
  assert.match(island, /BigPictureStyle/);
  const eye = await read('android/app/src/main/res/drawable/ic_island_eye.xml');
  const clone = await read('android/app/src/main/res/drawable/ic_island_vscreen.xml');
  assert.match(eye, /<vector/);
  assert.match(clone, /<vector/);
  // Forced while the display exists: switch + foreground checks
  // are bypassed only under force, and the state is probed from
  // the daemon host-side, never via Node/model reporting.
  assert.match(island, /!force && \(!Prefs\.liveIslandEnabled/);
  const engine = await read('android/app/src/main/java/com/maigent/host/VScreenEngine.kt');
  assert.match(engine, /fun displayState/);
  assert.match(engine, /fun latestFrame/);
  assert.match(engine, /"probe", true/);
  const daemon = await read('android/app/src/main/java/com/maigent/host/VScreenDaemon.kt');
  assert.match(daemon, /optBoolean\("probe", false\) != true/);
  assert.match(island, /setShortCriticalText/);
  assert.doesNotMatch(island, /miui\.focus|XMSF|RemoteViews/);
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

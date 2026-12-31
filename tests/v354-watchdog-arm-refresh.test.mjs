// 3.5.5: (1) local-update restart re-arms the watchdog so
// pendingBoot confirms/falls back unattended (优化需求 06);
// (2) 新版本 banner refresh cache-busts and stale dist is detected
// via version stamp instead of looping refresh forever.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (p) => readFile(new URL(`../${p}`, import.meta.url), 'utf8');
const host = (name) => read(`android/app/src/main/java/com/maigent/host/${name}`);

test('本地更新重启武装看门狗', async () => {
  const local = await host('LocalUpdate.kt');
  const restart = local.slice(local.indexOf('if (restart)'));
  assert.match(restart, /HostService::class\.java/);
  assert.match(restart, /EXTRA_ARM_WATCHDOG, true/);
  // Armed before Node starts, mirroring MainActivity.startHostService.
  assert.ok(restart.indexOf('EXTRA_ARM_WATCHDOG') < restart.indexOf('NodeService::class.java'));
});

test('未武装但 pending 槽已健康时只确认不卡死', async () => {
  const service = await host('HostService.kt');
  const unarmed = service.slice(
    service.indexOf('} else if (!watchdogArmed) {'),
    service.indexOf('} else if (healthy) {'),
  );
  assert.match(unarmed, /if \(healthy\) SourcePull\.markBootSuccess/);
  assert.doesNotMatch(unarmed, /startNodeService|fallbackSlot/);
});

test('dist 版本戳：vite 与 android-build 都写，needsBuild 核对', async () => {
  const vite = await read('apps/web/vite.config.ts');
  assert.match(vite, /version\.json/);
  assert.match(vite, /versionStamp/);
  const build = await read('scripts/android-build.mjs');
  assert.match(build, /dist\/version\.json/);
  assert.match(build, /stampVersion === pkg\.version/);
  assert.match(build, /writeFileSync\(distStamp/);
  const pull = await host('SourcePull.kt');
  const needs = pull.slice(pull.indexOf('fun needsBuild'));
  assert.match(needs, /dist\/version\.json/);
  assert.match(needs, /stamp == versionOf\(staging\)/);
});

test('顶栏刷新缓存击穿，刷过仍旧明说 dist 未重建', async () => {
  const app = await read('apps/web/src/App.tsx');
  assert.match(app, /reload-for-version/);
  assert.match(app, /searchParams\.set\('_v', serverVersion\)/);
  assert.match(app, /dist 未随版本重建/);
  assert.doesNotMatch(app, /onClick=\{\(\) => location\.reload\(\)\}/);
});

test('版本钉 3.5.5 / 355（3.5.5 叠版更新）', async () => {
  const pkg = JSON.parse(await read('package.json'));
  assert.equal(pkg.version, '3.7.6');
  assert.match(await read('android/app/build.gradle.kts'), /versionCode = 376/);
  assert.match(await read('android/app/build.gradle.kts'), /versionName = "3.7.6"/);
  assert.match(await read('android/app/src/main/AndroidManifest.xml'), /android:versionCode=\"376\"/);
  assert.match(await host('Components.kt'), /APP_VERSION = "3.7.6"/);
});

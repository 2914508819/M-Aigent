// 3.4.3: A/B slot holes found by on-device review of 3.4.2 —
// (1) fallback deadline ran from slot flip, so update-then-wait
//     3min-then-start false-fell-back ~5s after first start;
// (2) a second update while the new slot was still unconfirmed
//     overwrote the last-good backup slot;
// (3) health confirmation only checked the service name, so a
//     still-running old process could confirm the new slot.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const read = (rel) => readFile(new URL(`../${rel}`, import.meta.url), 'utf8');
const host = (name) => read(`android/app/src/main/java/com/maigent/host/${name}`);

test('回退倒计时从首次实际启动盖戳，翻槽不盖戳', async () => {
  const pull = await host('SourcePull.kt');
  // Flip clears the clock instead of stamping it.
  assert.match(pull, /state\.put\("pendingStarted", false\)\n\s+state\.put\("pendingSince", 0L\)/);
  assert.doesNotMatch(pull, /pendingSince", if \(pending\) System\.currentTimeMillis/);
  // Only first actual start stamps, retries keep the stamp.
  assert.match(pull, /fun markPendingBootStarted\(context: Context\)/);
  assert.match(pull, /if \(state\.optBoolean\("pendingStarted", false\)\) return/);
  // Not-yet-started pending slot has no deadline (pendingSince 0),
  // including legacy state without pendingStarted.
  assert.match(pull, /if \(!state\.optBoolean\("pendingStarted", false\)\) return 0L/);
  // Both Node start paths stamp.
  assert.match(await host('MainActivity.kt'), /private fun startNodeService\(\) \{\n\s+SourcePull\.markPendingBootStarted\(this\)/);
  assert.match(await host('HostService.kt'), /SourcePull\.markPendingBootStarted\(this\)\n\s+BootLog\.append\(this, "看门狗拉起/);
  // Watchdog deadline still measured from pendingSince (3.4.2).
  assert.match(await host('HostService.kt'), /System\.currentTimeMillis\(\) - pendingSince > 120_000/);
});

test('新槽未确认健康前禁止更新/回滚覆盖保底槽', async () => {
  const pull = await host('SourcePull.kt');
  assert.match(pull, /fun checkInactiveSlotWritable\(context: Context\)/);
  assert.match(pull, /尚未确认健康/);
  // Guard only when a ready last-good fallback exists to protect.
  assert.match(pull, /if \(lastGood == active \|\| !slotReady\(context, lastGood\)\) return/);
  // Both inactive-slot writers are guarded.
  const promote = pull.slice(pull.indexOf('fun promote('));
  // 3.4.9: promote guard = inactive guard + manual-pin guard.
  assert.match(promote, /checkPromoteTargetWritable\(context\)/);
  assert.match(pull, /fun checkPromoteTargetWritable[\s\S]*?checkInactiveSlotWritable\(context\)/);
  const rollback = pull.slice(pull.indexOf('fun rollbackTo('), pull.indexOf('fun diffSummary('));
  assert.match(rollback, /checkInactiveSlotWritable\(context\)/);
  // UI refuses before wasting a download.
  const main = await host('MainActivity.kt');
  const pullBuild = main.slice(main.indexOf('private fun pullAndBuild()'));
  assert.match(pullBuild, /SourcePull\.checkPromoteTargetWritable\(this\)/);
});

test('健康确认核对运行版本，不只服务名', async () => {
  const probe = await host('ServiceProbe.kt');
  assert.match(probe, /fun health\(serviceUrl: String\): Health\?/);
  assert.match(probe, /json\.optString\("service"\) != "m-aigent"/);
  assert.match(probe, /health\.version != expectedVersion/);
  const pull = await host('SourcePull.kt');
  assert.match(pull, /fun expectedBootVersion\(context: Context\): String\?/);
  assert.match(pull, /fun markBootSuccess\(context: Context, health: ServiceProbe\.Health\?\): Boolean/);
  assert.match(pull, /health\.version != expectedVersion/);
  // Both confirmation paths pass the running version.
  assert.match(await host('HostService.kt'), /markBootSuccess\(this, health\)/);
  assert.match(await host('MainActivity.kt'), /markBootSuccess\(this, health\)/);
  // Server health really reports its version.
  assert.match(await read('apps/server/app.mjs'), /service: 'm-aigent',\n\s+bootId,\n\s+rootDirectory: adapter\.rootDirectory,\n\s+version: APP_VERSION,/);
});

test('版本钉 3.6.8 / 365', async () => {
  const pkg = JSON.parse(await read('package.json'));
  assert.equal(pkg.version, '3.7.5');
  assert.match(await read('android/app/build.gradle.kts'), /versionCode = 375/);
  assert.match(await read('android/app/build.gradle.kts'), /versionName = "3.7.5"/);
  assert.match(await read('android/app/src/main/AndroidManifest.xml'), /android:versionCode=\"375\"/);
  assert.match(await host('Components.kt'), /APP_VERSION = "3.7.5"/);
});

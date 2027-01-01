// 3.4.9 slot auto-replace fix: a manually switched old slot must
// confirm and stay. Root cause: trees older than 3.4.5 promoted by
// a newer host carry a buildId stamp their server cannot echo, so
// confirmMatches never passed, the watchdog fell back to the
// newest slot, and the next update overwrote the old one — slots
// always locked onto the latest two versions. Plus: manual switch
// pins the slot, updates must not overwrite the pinned slot.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (p) => readFile(new URL(`../${p}`, import.meta.url), 'utf8');
const host = (name) =>
  read(`android/app/src/main/java/com/maigent/host/${name}`);

test('buildId confirm only required when the slot server can echo it', async () => {
  const source = await host('SourcePull.kt');
  assert.match(source, /fun supportsBuildId\(version: String\?\): Boolean =\s*\n\s*versionAtLeast\(version, listOf\(3, 4, 5\)\)/);
  assert.match(source, /val expectedBuildId = if \(supportsBuildId\(expectedVersion\)\)/);
  // >= 3.4.5 slots still must echo the stamp (same-version rebuilds).
  assert.match(source, /health\.buildId != expectedBuildId/);
  // Boot nonce gate unchanged for < 3.4.4 slots.
  assert.match(source, /versionAtLeast\(version, listOf\(3, 4, 4\)\)/);
});

test('manual switch pins the slot; promote must not overwrite it', async () => {
  const source = await host('SourcePull.kt');
  assert.match(source, /fun pinnedSlot\(context: Context\): String\?/);
  assert.match(source, /if \(manual\) state\.put\("pinnedSlot", slot\)/);
  assert.match(source, /fun checkPromoteTargetWritable\(context: Context\)/);
  assert.match(source, /pinnedSlot\(context\) == target/);
  assert.match(source, /手动切换保留的/);
  // promote goes through the pin guard; snapshot rollback (manual
  // rescue) keeps only the inactive-slot guard.
  const promote = source.slice(source.indexOf('fun promote(context: Context)'));
  assert.match(promote, /checkPromoteTargetWritable\(context\)/);
  const rollback = source.slice(
    source.indexOf('fun rollbackTo(context: Context'),
    source.indexOf('fun diffSummary'),
  );
  assert.match(rollback, /checkInactiveSlotWritable\(context\)/);
  assert.doesNotMatch(rollback, /checkPromoteTargetWritable/);
  // Summary shows the pin so the user can see why an update blocks.
  assert.match(source, /手动保留/);
});

test('host UI: manual switch pins, pull pre-checks the pin', async () => {
  const main = await host('MainActivity.kt');
  assert.match(main, /setActiveSlot\(this, other, manual = true\)/);
  assert.match(main, /checkPromoteTargetWritable\(this\)/);
  const local = await host('LocalUpdate.kt');
  assert.match(local, /checkPromoteTargetWritable\(context\)/);
});

test('版本钉 3.6.8 / 365', async () => {
  const pkg = JSON.parse(await read('package.json'));
  assert.equal(pkg.version, '3.7.8');
  assert.match(await read('android/app/build.gradle.kts'), /versionCode = 378/);
  assert.match(await read('android/app/build.gradle.kts'), /versionName = "3.7.8"/);
  assert.match(
    await read('android/app/src/main/AndroidManifest.xml'),
    /android:versionCode=\"378\"/,
  );
  assert.match(await host('Components.kt'), /APP_VERSION = "3.7.8"/);
});

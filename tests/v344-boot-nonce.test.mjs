// 3.4.4: A/B slot confirmation used to identify the new slot's
// process by version alone, so a still-running old process of the
// SAME version (self-repair rebuilt without a version bump) could
// confirm the new slot. Now each slot flip mints a boot-instance
// nonce; NodeService hands it to the new slot via
// MAIGENT_BOOT_NONCE, the server echoes it in /api/health, and
// confirmation requires version + nonce + not-the-pre-start
// process (bootId exclusion covers pending slots whose code
// predates the nonce, e.g. rollback to a < 3.4.4 slot).
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../apps/server/server.mjs';
import { idleGateway } from './fixtures/idle-gateway.mjs';

const read = (rel) => readFile(new URL(`../${rel}`, import.meta.url), 'utf8');
const host = (name) => read(`android/app/src/main/java/com/maigent/host/${name}`);

test('翻槽生成 nonce，Node 启动携带，health 回报', async () => {
  const pull = await host('SourcePull.kt');
  // Fresh nonce per flip, cleared when not pending / confirmed / fallen back.
  assert.match(pull, /state\.put\("pendingNonce", if \(pending\) UUID\.randomUUID\(\)\.toString\(\) else ""\)/);
  assert.match(pull, /fun pendingBootNonce\(context: Context\): String\?/);
  // NodeService passes it to the server process, empty on normal start.
  assert.match(
    await host('NodeService.kt'),
    /env\("MAIGENT_BOOT_NONCE", SourcePull\.pendingBootNonce\(this\) \?: ""\)/,
  );
  // Server echoes it in health, null when absent/malformed.
  const app = await read('apps/server/app.mjs');
  assert.match(app, /process\.env\.MAIGENT_BOOT_NONCE/);
  assert.match(app, /version: APP_VERSION,\n\s+buildId: BUILD_ID,\n\s+bootNonce,/);
  // Probe parses bootId + bootNonce, not just version.
  const probe = await host('ServiceProbe.kt');
  assert.match(probe, /json\.optString\("bootId"\)/);
  assert.match(probe, /json\.optString\("bootNonce"\)/);
  assert.match(probe, /health\.bootNonce != expectedBootNonce/);
});

test('确认核对 nonce 与旧进程 bootId，不只版本号', async () => {
  const pull = await host('SourcePull.kt');
  // Central predicate: version + nonce + stale-bootId exclusion.
  assert.match(pull, /fun confirmMatches\(context: Context, health: ServiceProbe\.Health\): Boolean/);
  assert.match(pull, /if \(expectedVersion != null && health\.version != expectedVersion\) return false/);
  assert.match(pull, /if \(expectedNonce != null && health\.bootNonce != expectedNonce\) return false/);
  assert.match(pull, /if \(staleBootId\.isNotBlank\(\) && health\.bootId == staleBootId\) return false/);
  // markBootSuccess refuses anything confirmMatches rejects.
  assert.match(pull, /if \(health == null \|\| !confirmMatches\(context, health\)\)/);
  // Both confirmation paths go through the predicate.
  assert.match(await host('HostService.kt'), /SourcePull\.confirmMatches\(this, health\)/);
  assert.match(await host('MainActivity.kt'), /SourcePull\.confirmMatches\(this, health\)/);
  // Pre-start process recorded at first actual start, before launch.
  assert.match(pull, /ServiceProbe\.health\(Prefs\.serviceUrl\(context\)\)\?\.bootId/);
  assert.match(pull, /state\.put\("staleBootId", staleBootId\)/);
  // Nonce check only for slots whose code echoes it (>= 3.4.4), so
  // manual switch / rollback to an old slot can still confirm;
  // a nonce-capable slot with none minted yet matches nothing.
  assert.match(pull, /private fun supportsBootNonce\(version: String\?\): Boolean/);
  assert.match(pull, /versionAtLeast\(version, listOf\(3, 4, 4\)\)/);
  assert.match(pull, /return state\.optString\("pendingNonce"\)/);
});

async function bootWithNonce(t, nonce) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-nonce-'));
  const rootDirectory = path.join(temporary, 'root');
  const dataDirectory = path.join(temporary, 'data');
  const staticDirectory = path.join(temporary, 'dist');
  await Promise.all([
    mkdir(rootDirectory),
    mkdir(dataDirectory),
    mkdir(path.join(staticDirectory, 'assets'), { recursive: true }),
  ]);
  await writeFile(path.join(staticDirectory, 'index.html'), '<!doctype html><title>t</title>');
  const previous = process.env.MAIGENT_BOOT_NONCE;
  if (nonce === null) delete process.env.MAIGENT_BOOT_NONCE;
  else process.env.MAIGENT_BOOT_NONCE = nonce;
  let app;
  try {
    app = await createApp({
      rootDirectory,
      dataDirectory,
      staticDirectory,
      modelGateway: idleGateway(),
    });
  } finally {
    if (previous === undefined) delete process.env.MAIGENT_BOOT_NONCE;
    else process.env.MAIGENT_BOOT_NONCE = previous;
  }
  await new Promise((resolve, reject) => {
    app.once('error', reject);
    app.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    await app.shutdown();
    await rm(temporary, { recursive: true, force: true });
  });
  const response = await fetch(`http://127.0.0.1:${app.address().port}/api/health`);
  return response.json();
}

// Mirror of SourcePull.confirmMatches for a pending >= 3.4.4 slot,
// fed with real /api/health payloads from real server instances.
function confirmMatches(health, { expectedVersion, expectedNonce, staleBootId }) {
  if (expectedVersion !== null && health.version !== expectedVersion) return false;
  if (expectedNonce !== null && health.bootNonce !== expectedNonce) return false;
  if (staleBootId && health.bootId === staleBootId) return false;
  return true;
}

test('同版本号、标识不符的旧进程不能确认新槽；标识相符正常确认', async (t) => {
  const expectedNonce = '11111111-2222-3333-4444-555555555555';
  // Old process: same version, started for an earlier flip (other
  // nonce) — or with no nonce at all (normal start / old code).
  const oldWithOtherNonce = await bootWithNonce(t, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
  const oldWithoutNonce = await bootWithNonce(t, null);
  // New slot's own process: carries this flip's nonce.
  const fresh = await bootWithNonce(t, expectedNonce);

  for (const health of [oldWithOtherNonce, oldWithoutNonce, fresh]) {
    assert.equal(health.service, 'm-aigent');
    assert.equal(health.version, '3.7.9');
  }
  assert.equal(oldWithoutNonce.bootNonce, null);
  assert.equal(fresh.bootNonce, expectedNonce);

  const expectation = {
    expectedVersion: '3.7.9',
    expectedNonce,
    staleBootId: oldWithOtherNonce.bootId,
  };
  // Same version is not enough anymore.
  assert.equal(confirmMatches(oldWithOtherNonce, expectation), false);
  assert.equal(confirmMatches(oldWithoutNonce, expectation), false);
  // The new slot's own process confirms.
  assert.equal(confirmMatches(fresh, expectation), true);
  // Legacy pending slot (no nonce check): the pre-start process is
  // still excluded by bootId, a fresh process confirms by version.
  const legacy = { expectedVersion: '3.7.9', expectedNonce: null, staleBootId: oldWithoutNonce.bootId };
  assert.equal(confirmMatches(oldWithoutNonce, legacy), false);
  assert.equal(confirmMatches(fresh, legacy), true);
});

test('版本钉 3.6.8 / 365', async () => {
  const pkg = JSON.parse(await read('package.json'));
  assert.equal(pkg.version, '3.7.9');
  assert.match(await read('android/app/build.gradle.kts'), /versionCode = 379/);
  assert.match(await read('android/app/build.gradle.kts'), /versionName = "3.7.9"/);
  assert.match(await read('android/app/src/main/AndroidManifest.xml'), /android:versionCode=\"379\"/);
  assert.match(await host('Components.kt'), /APP_VERSION = "3.7.9"/);
});

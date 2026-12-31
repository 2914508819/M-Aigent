// 3.6.8: phone full-suite blockers from the 3.6.4 device run —
// indirect TS/TSX imports under esbuild-wasm, missing MCP server
// test dep, spawn(process.execPath) native crashes, dangling
// symlink wording, connector gate entry at a project root without
// scripts/run-tests.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { existingTarget } from '../apps/core/workspace-tools.mjs';
import { defaultRunTests } from '../apps/core/connectors.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.promises.readFile(path.join(root, rel), 'utf8');

function runRunner(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(root, 'scripts/run-tests.mjs'), ...args], {
      cwd: root,
      env: { ...process.env, ...env },
    });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.once('close', (code) => resolve({ code, output }));
  });
}

test('esbuild-wasm loader covers indirect TS/TSX imports from .mjs tests', async () => {
  const { code, output } = await runRunner(
    ['tests/ai-status.test.mjs', 'tests/domain.test.mjs'],
    { MAIGENT_TEST_TRANSFORM: 'esbuild-wasm' },
  );
  assert.equal(code, 0, output.slice(-2000));
  assert.match(output, /转换=esbuild-wasm/);
  assert.match(output, /fail=0/);
});

test('android-build dependency closure includes MCP server test dep', async () => {
  const source = await read('scripts/android-build.mjs');
  assert.match(source, /'@modelcontextprotocol\/server'/);
});

test('dangling symlink reports symlink refusal, not plain not-found', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-v365-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await symlink(path.join(dir, 'missing-target'), path.join(dir, 'link.txt'));
  await assert.rejects(existingTarget(dir, 'link.txt'), /符号链接/);
});

test('connector gate runs from a project root without scripts/run-tests.mjs', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-v365-gate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'tests'), { recursive: true });
  await writeFile(
    path.join(dir, 'tests', 'smoke.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n" +
      "test('smoke', () => assert.equal(1, 1));\n",
  );
  const result = await defaultRunTests(dir, { timeoutMs: 120_000 });
  assert.equal(result.ok, true, result.output.slice(-2000));
  assert.match(result.output, /pass=1/);
});

test('node shim + NodeExecMain + env wiring are in place', async () => {
  const shim = await read('android/app/src/main/cpp/node_shim.c');
  assert.match(shim, /app_process64/);
  assert.match(shim, /NodeExecMain/);
  assert.match(shim, /ANDROID_DATA/);
  const cmake = await read('android/app/src/main/cpp/CMakeLists.txt');
  assert.match(cmake, /libnodeshim/);
  const main = await read('android/app/src/main/java/com/maigent/host/NodeExecMain.kt');
  assert.match(main, /MAIGENT_NODE_CLI/);
  for (const service of ['NodeService.kt', 'NodeExecService.kt']) {
    const source = await read(`android/app/src/main/java/com/maigent/host/${service}`);
    assert.match(source, /MAIGENT_NODE_SHIM/, service);
    assert.match(source, /MAIGENT_APK_PATH/, service);
  }
  const bootstrap = await read('scripts/node-exec-bootstrap.mjs');
  assert.match(bootstrap, /MAIGENT_NODE_CLI/);
  const embedded = await read('android/app/src/main/java/com/maigent/host/NodeExecBootstrap.kt');
  assert.ok(embedded.includes(bootstrap), 'embedded bootstrap in sync');
  // Prebuilt shim ships in the APK, not the pulled source tree
  // (binaries don't ride the snapshot push): on-device assert the
  // extracted shim the host points at, on desktop the jniLibs copy
  // the manual APK build packs.
  const shimPath =
    process.platform === 'android'
      ? process.env.MAIGENT_NODE_SHIM
      : path.join(root, 'android/app/src/main/jniLibs/arm64-v8a/libnodeshim.so');
  assert.ok(shimPath && fs.existsSync(shimPath), 'prebuilt shim present for manual APK build');
});

test('版本单一源 3.6.8 / 365，组件不升版 0.2.5.6', async () => {
  const pkg = JSON.parse(await read('package.json'));
  assert.equal(pkg.version, '3.7.6');
  const gradle = await read('android/app/build.gradle.kts');
  assert.match(gradle, /versionCode = 376/);
  assert.match(gradle, /versionName = "3\.7\.6"/);
  const manifest = await read('android/app/src/main/AndroidManifest.xml');
  assert.match(manifest, /android:versionCode=\"376\"/);
  const comps = await read('android/app/src/main/java/com/maigent/host/Components.kt');
  assert.match(comps, /APP_VERSION = "3\.7\.6"/);
  assert.match(comps, /VERSION = "0\.2\.5\.6"/);
});

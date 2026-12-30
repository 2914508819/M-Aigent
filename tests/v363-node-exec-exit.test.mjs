// 3.6.4: node-exec process exit / restart stability. Controlled
// modes finish promptly despite leftover handles, process.exit
// from user code still produces result.json, crashes exit 1 with
// a result, connector gate routes via host.node.exec on Android,
// component stamp forces the fixed node runtime redownload.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => readFile(new URL(`../${relative}`, import.meta.url), 'utf8');
const bootstrap = path.join(root, 'scripts/node-exec-bootstrap.mjs');

async function runBootstrap(argv, { timeoutMs = 20_000 } = {}) {
  const jobDir = await mkdtemp(path.join(tmpdir(), 'maigent-v363-job-'));
  const started = Date.now();
  const { code, signal } = await new Promise((resolve) => {
    const child = spawn(process.execPath, [bootstrap, jobDir, root, '--', ...argv], {
      cwd: root,
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
  const readOr = async (name) => {
    const file = path.join(jobDir, name);
    return existsSync(file) ? readFile(file, 'utf8') : '';
  };
  return {
    code,
    signal,
    elapsedMs: Date.now() - started,
    stdout: await readOr('stdout.txt'),
    stderr: await readOr('stderr.txt'),
    result: JSON.parse((await readOr('result.json')) || 'null'),
  };
}

async function tempFile(name, body) {
  const dir = await mkdtemp(path.join(tmpdir(), 'maigent-v363-'));
  const file = path.join(dir, name);
  await writeFile(file, body);
  return file;
}

test('bootstrap --test: leftover timer handle does not hang exit', async () => {
  const file = await tempFile(
    'leaky.test.mjs',
    `import test from 'node:test';
     test('leaves interval behind', () => { setInterval(() => {}, 1000); });
     test('second ok', () => {});\n`,
  );
  const run = await runBootstrap(['--test', file]);
  assert.equal(run.signal, null, 'must exit itself, not be killed');
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(run.result, { exitCode: 0 });
  assert.match(run.stdout, /pass=2 fail=0/);
  assert.ok(run.elapsedMs < 15_000, `exit promptly, took ${run.elapsedMs}ms`);
});

test('bootstrap script: process.exit(3) still writes result.json', async () => {
  const file = await tempFile(
    'exit3.mjs',
    `console.log('before exit'); setInterval(() => {}, 1000); process.exit(3);\n`,
  );
  const run = await runBootstrap([file]);
  assert.equal(run.code, 3);
  assert.deepEqual(run.result, { exitCode: 3 });
  assert.match(run.stdout, /before exit/);
});

test('bootstrap script: natural drain exits 0 with result', async () => {
  const file = await tempFile('natural.mjs', `console.log('done');\n`);
  const run = await runBootstrap([file]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(run.result, { exitCode: 0 });
});

test('bootstrap script: uncaught exception exits 1 with result, no hang', async () => {
  const file = await tempFile(
    'crash.mjs',
    `setInterval(() => {}, 1000); throw new Error('boom-v363');\n`,
  );
  const run = await runBootstrap([file]);
  assert.equal(run.signal, null);
  assert.equal(run.code, 1);
  assert.deepEqual(run.result, { exitCode: 1 });
  assert.match(run.stderr, /boom-v363/);
});

test('bootstrap -e: async eval awaited, leftover handle cut', async () => {
  const run = await runBootstrap([
    '-e',
    `await new Promise((r) => setTimeout(r, 50)); console.log('eval-done'); setInterval(() => {}, 1000);`,
  ]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(run.result, { exitCode: 0 });
  assert.match(run.stdout, /eval-done/);
});

test('bootstrap consecutive runs: 10 sequential jobs all exit clean', async () => {
  for (let i = 0; i < 10; i += 1) {
    const run = await runBootstrap(['-e', `console.log('run-${i}')`]);
    assert.equal(run.code, 0, `run ${i}: ${run.stderr}`);
    assert.deepEqual(run.result, { exitCode: 0 });
  }
});

test('run-tests subset: leftover handle, summary flushed, exit 0', async () => {
  const file = await tempFile(
    'leaky2.test.mjs',
    `import test from 'node:test';
     test('leaks server-ish timer', () => { setInterval(() => {}, 500); });\n`,
  );
  const { code, output } = await new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(root, 'scripts/run-tests.mjs'), file], {
      cwd: root,
    });
    let output = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
  assert.equal(code, 0, output);
  assert.match(output, /结果 .*pass=1 fail=0/);
});

test('connector gate: Android routes via host.node.exec, timeouts raised', async () => {
  const capability = await read('apps/core/capability-service.mjs');
  assert.match(capability, /MAIGENT_EMBEDDED_ANDROID === '1'/);
  assert.match(capability, /host\.node\.exec/);
  assert.match(capability, /argv: \['scripts\/run-tests\.mjs'\]/);
  const bridge = await read('android/app/src/main/java/com/maigent/host/BridgeServer.kt');
  assert.match(bridge, /coerceIn\(1_000, 900_000\)/);
  const ownBridge = await read('apps/core/own-bridge.mjs');
  assert.match(ownBridge, /timeoutMs: 930_000/);
});

test('embedded bootstrap in sync + component stamp forces redownload', async () => {
  const slot = await read('scripts/node-exec-bootstrap.mjs');
  const embedded = await read('android/app/src/main/java/com/maigent/host/NodeExecBootstrap.kt');
  for (const marker of ['function finish(code)', 'process.exit = (code) => finish(code)', 'beforeExit']) {
    assert.ok(slot.includes(marker), `slot bootstrap missing ${marker}`);
    assert.ok(embedded.includes(marker), `embedded bootstrap missing ${marker}`);
  }
  const components = await read('android/app/src/main/java/com/maigent/host/Components.kt');
  assert.match(components, /VERSION = "0\.2\.5\.6"/);
  assert.match(components, /\.component-version/);
  assert.match(components, /APP_VERSION = "3\.6\.4"/);
});

test('版本单一源 3.6.4 / 364', async () => {
  const pkg = JSON.parse(await read('package.json'));
  assert.equal(pkg.version, '3.6.4');
  const gradle = await read('android/app/build.gradle.kts');
  assert.match(gradle, /versionCode = 364/);
  assert.match(gradle, /versionName = "3\.6\.4"/);
  const manifest = await read('android/app/src/main/AndroidManifest.xml');
  assert.match(manifest, /android:versionCode="364"/);
  assert.match(manifest, /android:versionName="3\.6\.4"/);
});

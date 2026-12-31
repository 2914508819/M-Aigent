// 3.7.0: abnormal-exit handling. Device 3.6.8: continuous 10x
// node-exec passed, but the full-suite driver's init exception was
// misreported — script-mode uncaughtException/unhandledRejection
// drained the loop before the unref'd 100ms crash timer fired and
// beforeExit finished with exitCode 0. Abnormal exit must report
// non-zero, result.json must agree with the waitpid byte, and the
// supervisor/bridge must only release the gate on reaped evidence.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = new URL('../', import.meta.url);
const read = (p) => fs.readFileSync(new URL(p, root), 'utf8');
const bootstrap = new URL('scripts/node-exec-bootstrap.mjs', root).pathname;
const service = read('android/app/src/main/java/com/maigent/host/NodeExecService.kt');
const bridge = read('android/app/src/main/java/com/maigent/host/BridgeServer.kt');
const embedded = read('android/app/src/main/java/com/maigent/host/NodeExecBootstrap.kt');
const pkg = JSON.parse(read('package.json'));

function runBootstrap(args, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v369-'));
  const jobDir = path.join(dir, 'job');
  fs.mkdirSync(jobDir);
  for (const [name, body] of Object.entries(files))
    fs.writeFileSync(path.join(dir, name), body);
  const run = spawnSync(
    process.execPath,
    [bootstrap, jobDir, dir, '--', ...args.map((a) => a.replaceAll('{dir}', dir))],
    { encoding: 'utf8', timeout: 20_000, env: { ...process.env, MAIGENT_NODE_CLI: '1' } },
  );
  const result = JSON.parse(fs.readFileSync(path.join(jobDir, 'result.json'), 'utf8'));
  fs.rmSync(dir, { recursive: true, force: true });
  return { status: run.status, result, stderr: run.stderr };
}

test('script init exception exits 1, never 0', () => {
  const { status, result } = runBootstrap(['{dir}/boom.mjs'], {
    'boom.mjs': 'throw new Error("init boom");\n',
  });
  assert.equal(status, 1);
  assert.equal(result.exitCode, 1);
});

test('unhandled rejection exits 1', () => {
  const { status, result } = runBootstrap(['{dir}/rej.mjs'], {
    'rej.mjs': 'Promise.reject(new Error("rej"));\n',
  });
  assert.equal(status, 1);
  assert.equal(result.exitCode, 1);
});

test('late uncaught exception exits 1', () => {
  const { status, result } = runBootstrap(['{dir}/late.mjs'], {
    'late.mjs': 'setTimeout(() => { throw new Error("late"); }, 10);\n',
  });
  assert.equal(status, 1);
  assert.equal(result.exitCode, 1);
});

test('crash with lingering handles still finishes 1 promptly', () => {
  const { status, result } = runBootstrap(['{dir}/linger.mjs'], {
    'linger.mjs': 'setInterval(() => {}, 1000); throw new Error("linger");\n',
  });
  assert.equal(status, 1);
  assert.equal(result.exitCode, 1);
});

test('normal script still exits 0, explicit codes preserved', () => {
  const ok = runBootstrap(['{dir}/ok.mjs'], { 'ok.mjs': 'console.log("ok");\n' });
  assert.equal(ok.status, 0);
  assert.equal(ok.result.exitCode, 0);
  const three = runBootstrap(['-e', 'process.exit(3)']);
  assert.equal(three.status, 3);
  assert.equal(three.result.exitCode, 3);
});

test('exit code normalized to waitpid byte in result.json', () => {
  const wrapped = runBootstrap(['-e', 'process.exit(300)']);
  assert.equal(wrapped.status, 44);
  assert.equal(wrapped.result.exitCode, 44);
  const negative = runBootstrap(['-e', 'process.exit(-1)']);
  assert.equal(negative.status, 255);
  assert.equal(negative.result.exitCode, 255);
});

test('invalid exit argument reports 1, not stale success', () => {
  const { status, result } = runBootstrap(['-e', 'process.exit(1.5)']);
  assert.equal(status, 1);
  assert.equal(result.exitCode, 1);
});

test('embedded bootstrap copy stays in sync with scripts copy', () => {
  const script = read('scripts/node-exec-bootstrap.mjs');
  assert.ok(embedded.includes(script.trim()), 'NodeExecBootstrap.kt SOURCE must embed scripts/node-exec-bootstrap.mjs verbatim');
});

test('supervisor publishes reaped evidence and real killed status', () => {
  assert.match(service, /put\("reaped", reaped\)/);
  assert.match(service, /exitCode = proc\.exitValue\(\)\n\s+reaped = true/);
  // Interrupt mid-job kills and reaps instead of publishing 127
  // over a live child.
  assert.match(service, /killTree\(proc\)[\s\S]*proc\.waitFor\(5, TimeUnit\.SECONDS\)/);
  assert.match(service, /if \(!reaped\) exitCode = null/);
});

test('bridge locks gate on unreaped or codeless result, surfaces spawnError', () => {
  assert.match(bridge, /parsed\.has\("reaped"\) && !parsed\.optBoolean\("reaped", false\)/);
  assert.match(bridge, /exitCode == null && !timedOut/);
  assert.match(bridge, /value\.put\("spawnError", spawnError\)/);
  // Torn result.json read retries instead of locking the gate.
  assert.match(bridge, /执行结果文件损坏，退出未核实/);
  // Fast clean job with supervisor pid in result does not lock.
  assert.match(bridge, /completed && resultSupervisorPid > 0/);
});

test('version single source 3.7.0 / 370', () => {
  assert.equal(pkg.version, '3.7.6');
  assert.match(read('android/app/build.gradle.kts'), /versionCode = 376/);
  assert.match(read('android/app/build.gradle.kts'), /versionName = "3\.7\.6"/);
  assert.match(read('android/app/src/main/AndroidManifest.xml'), /android:versionCode=\"376\"/);
  assert.match(read('android/app/src/main/AndroidManifest.xml'), /android:versionName="3\.7\.6"/);
  assert.match(read('android/app/src/main/java/com/maigent/host/Components.kt'), /APP_VERSION = "3\.7\.6"/);
});

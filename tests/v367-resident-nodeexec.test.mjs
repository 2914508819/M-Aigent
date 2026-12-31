// 3.6.8: resident NodeExec supervisor. Device evidence (3.6.5/3.6.6):
// two clean EXIT_SELF one-shot :nodeexec exits, third start refused
// "process is bad" before the runner started, no new crash record.
// Fix: supervisor process stays alive across jobs, each job is a plain
// shim child reaped via waitFor; bridge never stopService per job.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const root = new URL('../', import.meta.url);
const read = (p) => fs.readFileSync(new URL(p, root), 'utf8');
const service = read('android/app/src/main/java/com/maigent/host/NodeExecService.kt');
const bridge = read('android/app/src/main/java/com/maigent/host/BridgeServer.kt');
const shim = read('android/app/src/main/cpp/node_shim.c');
const manifest = read('android/app/src/main/AndroidManifest.xml');
const gradle = read('android/app/build.gradle.kts');
const pkg = JSON.parse(read('package.json'));

test('supervisor is resident: no per-job exitProcess, idle stop only', () => {
  assert.equal(service.includes('exitProcess('), false);
  assert.match(service, /IDLE_STOP_MS = 10 \* 60 \* 1000L/);
  assert.match(service, /stopForeground\(STOP_FOREGROUND_REMOVE\)/);
});

test('each job is a shim child reaped via waitFor', () => {
  assert.match(service, /libnodeshim\.so/);
  assert.match(service, /ProcessBuilder\(command\)/);
  assert.match(service, /proc\.waitFor\(timeoutMs/);
  assert.match(service, /publishChild\(jobDir, childPid\)/);
});

test('bridge does not stop the supervisor per job', () => {
  assert.equal(bridge.includes('stopService(android.content.Intent(context, NodeExecService::class.java))'), false);
  assert.match(bridge, /EXTRA_TIMEOUT_MS, timeoutMs/);
});

test('process is bad refusal surfaces honestly without bricking gate', () => {
  assert.match(bridge, /NODE_EXEC_PROCESS_BAD/);
  assert.match(bridge, /launchRefused = true/);
  assert.match(bridge, /不要连续重试/);
});

test('shim setsid so timeout can kill the whole child group', () => {
  assert.match(shim, /setsid\(\);/);
  assert.match(service, /Os\.kill\(-pid, OsConstants\.SIGKILL\)/);
});

test('version single source 3.6.8 / 367', () => {
  assert.equal(pkg.version, '3.7.7');
  assert.match(gradle, /versionCode = 377/);
  assert.match(gradle, /versionName = "3\.7\.7"/);
  assert.match(manifest, /android:versionCode=\"377\"/);
  assert.match(manifest, /android:versionName="3\.7\.7"/);
});

// 3.6.4: native exit path. JS process.exit() (bootstrap finish())
// calls libc exit() without returning through node::Start; a plain
// global std::thread still joinable at static-destruction time
// called std::terminate -> SIGABRT after exitCode 0 was already
// reported, then Android refused the next :nodeexec start
// ("process is bad"). Device-verified failure on 3.6.3/component
// 0.2.5.5; desktop repro: joinable global thread + exit() aborts
// after successful output. These static checks pin the fix shape;
// the real proof is on-device: consecutive node-exec starts with
// no SIGABRT in the crash buffer and no process-is-bad refusal —
// exitCode 0 alone is NOT acceptance.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (relative) =>
  readFile(new URL(`../${relative}`, import.meta.url), 'utf8');

test('node_bridge 无全局 std::thread 静态析构雷', async () => {
  const cpp = await read('android/app/src/main/cpp/node_bridge.cpp');
  assert.doesNotMatch(cpp, /^std::thread\s+g_/m);
  assert.match(cpp, /struct LogFilter/);
  assert.match(cpp, /new LogFilter\(\)/); // intentionally leaked
  assert.match(cpp, /LogFilter\* g_log = nullptr/);
});

test('atexit 排空日志线程且有界等待', async () => {
  const cpp = await read('android/app/src/main/cpp/node_bridge.cpp');
  assert.match(cpp, /std::atexit\(finishLogFilter\)/);
  assert.match(cpp, /wait_for\(lock, std::chrono::seconds\(2\)/);
  assert.match(cpp, /log->th\.detach\(\)/);
  assert.match(cpp, /\/dev\/null/); // pipe EOF without closing fds 1/2
  // nativeStart normal return uses the same idempotent finish.
  assert.match(cpp, /if \(g_log\) finishLogFilter\(\)/);
});

test('版本单一源 3.6.8 / 365，组件 0.2.5.6', async () => {
  const pkg = JSON.parse(await read('package.json'));
  assert.equal(pkg.version, '3.7.6');
  const gradle = await read('android/app/build.gradle.kts');
  assert.match(gradle, /versionCode = 376/);
  assert.match(gradle, /versionName = "3\.7\.6"/);
  const manifest = await read('android/app/src/main/AndroidManifest.xml');
  assert.match(manifest, /android:versionCode=\"376\"/);
  const components = await read(
    'android/app/src/main/java/com/maigent/host/Components.kt',
  );
  assert.match(components, /APP_VERSION = "3\.7\.6"/);
  assert.match(components, /VERSION = "0\.2\.5\.6"/);
});

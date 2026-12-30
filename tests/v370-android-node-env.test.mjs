// 3.7.0: slim-env Node children on Android silently never ran.
//
// Device probe (3.7.0): spawn(process.execPath, [script]) with only
// the four MAIGENT_* shim paths + PATH/HOME/TMPDIR exited 0 with no
// output and the script body never executed; full inherited env ran
// normally. app_process needs the Android runtime environment
// (BOOTCLASSPATH etc.) that slim-env spawn sites were filtering out.
// Fixes pinned here: shared allowlist helper used by every slim-env
// spawn site, and the shim fork/wait + result.json verification so
// a silent no-run can never again masquerade as success.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ANDROID_NODE_ENV_NAMES, androidNodeEnv } from '../apps/core/android-node-env.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFile(path.join(root, rel), 'utf8');

test('androidNodeEnv: allowlist carries shim paths + Android runtime env, nothing else', () => {
  for (const name of [
    'MAIGENT_NODE_SHIM',
    'MAIGENT_APK_PATH',
    'MAIGENT_FILES_DIR',
    'MAIGENT_NODE_DIR',
    'BOOTCLASSPATH',
    'DEX2OATBOOTCLASSPATH',
    'SYSTEMSERVERCLASSPATH',
    'ANDROID_ROOT',
    'ANDROID_DATA',
    'ANDROID_ART_ROOT',
    'ANDROID_I18N_ROOT',
    'ANDROID_TZDATA_ROOT',
  ])
    assert.ok(ANDROID_NODE_ENV_NAMES.includes(name), name);

  const source = {
    MAIGENT_NODE_SHIM: '/native/libnodeshim.so',
    BOOTCLASSPATH: '/system/framework/core.jar',
    ANDROID_ART_ROOT: '/apex/com.android.art',
    SOME_API_KEY: 'must-not-leak',
    EMPTY: '',
  };
  assert.deepEqual(androidNodeEnv(source, 'android'), {
    MAIGENT_NODE_SHIM: '/native/libnodeshim.so',
    BOOTCLASSPATH: '/system/framework/core.jar',
    ANDROID_ART_ROOT: '/apex/com.android.art',
  });
  // Non-Android: real node binary needs none of this.
  assert.deepEqual(androidNodeEnv(source, 'linux'), {});
});

test('slim-env spawn sites pass androidNodeEnv through', async () => {
  for (const rel of [
    'apps/core/mcp-client.mjs',
    'apps/server/magpie-runtime.mjs',
    'apps/core/service-supervisor.mjs',
  ]) {
    const source = await read(rel);
    assert.match(source, /androidNodeEnv\(\)/, rel);
    assert.match(source, /from '.*android-node-env\.mjs'/, rel);
    // The old four-name-only allowlist must not come back.
    assert.doesNotMatch(
      source,
      /\['MAIGENT_NODE_SHIM', 'MAIGENT_APK_PATH', 'MAIGENT_FILES_DIR', 'MAIGENT_NODE_DIR'\]/,
      rel,
    );
  }
});

test('shim verifies result.json: exit 0 without it is honest 127, signals re-raised', async () => {
  const shim = await read('android/app/src/main/cpp/node_shim.c');
  assert.match(shim, /fork\(\)/);
  assert.match(shim, /waitpid\(pid, &status, 0\)/);
  assert.match(shim, /MAIGENT_NODE_JOBDIR/);
  assert.match(shim, /access\(result_path, F_OK\) != 0/);
  assert.match(shim, /return 127;/);
  assert.match(shim, /WIFSIGNALED\(status\)/);
  assert.match(shim, /raise\(sig\)/);
  assert.match(shim, /forward_signal/);
  // Stale result from a recycled pid must be cleared before fork.
  assert.match(shim, /unlink\(result_path\)/);
});

test('NodeExecMain honors shim job dir so bootstrap result lands where shim checks', async () => {
  const main = await read('android/app/src/main/java/com/maigent/host/NodeExecMain.kt');
  assert.match(main, /MAIGENT_NODE_JOBDIR/);
  assert.match(main, /node-exec-cli\/\$\{Os\.getpid\(\)\}/);
});

test('version pins 3.7.0 / 370', async () => {
  const pkg = JSON.parse(await read('package.json'));
  assert.equal(pkg.version, '3.7.0');
  assert.match(await read('android/app/build.gradle.kts'), /versionCode = 370/);
  assert.match(await read('android/app/build.gradle.kts'), /versionName = "3\.7\.0"/);
  assert.match(
    await read('android/app/src/main/java/com/maigent/host/Components.kt'),
    /APP_VERSION = "3\.7\.0"/,
  );
});

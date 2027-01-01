// 3.6.4: platform-aware formal test entry (no npm, isolation
// 'none', TSX via tsx/esbuild-wasm), push gate spawns it with
// process.execPath, embedded bootstrap matches, version pin.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ConnectorStore,
  defaultRunTests,
  githubToolDefinitions,
} from '../apps/core/connectors.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => readFile(new URL(`../${relative}`, import.meta.url), 'utf8');

function runEntry(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, 'scripts/run-tests.mjs'), ...args], {
      cwd: root,
      env: { ...process.env, ...env },
    });
    let output = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

async function tempTestFile(name, body) {
  const dir = await mkdtemp(path.join(tmpdir(), 'maigent-v362-'));
  const file = path.join(dir, name);
  await writeFile(file, body);
  return file;
}

test('run-tests subset: discovery count, pass/skip counts, exit 0', async () => {
  const file = await tempTestFile(
    'sample.test.mjs',
    `import test from 'node:test';
     test('ok one', () => {});
     test('ok two', () => {});
     test('skipped one', { skip: 'n/a' }, () => {});\n`,
  );
  const { code, output } = await runEntry([file]);
  assert.equal(code, 0, output);
  assert.match(output, /发现文件=\d+ 执行文件=1/);
  assert.match(output, /pass=2 fail=0 skip=1/);
  const discovered = Number(output.match(/发现=(\d+)/)?.[1]);
  assert.ok(discovered >= 60, `全量发现应覆盖 mjs+tsx，实际 ${discovered}`);
});

test('run-tests failing case: non-zero exit, fail counted', async () => {
  const file = await tempTestFile(
    'failing.test.mjs',
    `import test from 'node:test';
     import assert from 'node:assert/strict';
     test('deliberate failure', () => assert.equal(1, 2));\n`,
  );
  const { code, output } = await runEntry([file]);
  assert.notEqual(code, 0, output);
  assert.match(output, /pass=0 fail=1/);
});

test('run-tests missing subset file: explicit non-zero, no fake pass', async () => {
  const { code, output } = await runEntry(['tests/does-not-exist.test.mjs']);
  assert.notEqual(code, 0);
  assert.match(output, /不存在/);
});

test('run-tests TSX via esbuild-wasm fallback really executes', async () => {
  const { code, output } = await runEntry(['tests/routing.test.tsx'], {
    MAIGENT_TEST_TRANSFORM: 'esbuild-wasm',
  });
  assert.equal(code, 0, output.slice(-2000));
  assert.match(output, /转换=esbuild-wasm/);
  assert.match(output, /fail=0/);
});

test('run-tests source: isolation none, full discovery, no silent skip', async () => {
  const source = await read('scripts/run-tests.mjs');
  assert.match(source, /isolation: 'none'/);
  assert.match(source, /\.test\\\.\(mjs\|tsx\)/);
  assert.match(source, /esbuild-wasm/);
  assert.match(source, /tsx\/esm\/api/);
  assert.match(source, /拒绝跳过 TSX/);
  assert.ok(!source.includes("spawn('npm'"), '不依赖 npm');
});

test('defaultRunTests spawns process.execPath run-tests, gate holds', async () => {
  const source = await read('apps/core/connectors.mjs');
  assert.ok(!source.includes("spawn('npm'"), '推送门槛不再 spawn npm');
  assert.match(source, /spawn\(\s*process\.execPath,\s*\[script, '--root', testRoot/);
  assert.match(source, /scripts', 'run-tests\.mjs'/);

  // Behaviour: a project whose test entry fails blocks, passes pass.
  const dir = await mkdtemp(path.join(tmpdir(), 'maigent-v362-gate-'));
  await mkdir(path.join(dir, 'scripts'), { recursive: true });
  await writeFile(
    path.join(dir, 'scripts/run-tests.mjs'),
    "console.log('stub tests failing'); process.exit(1);\n",
  );
  const failed = await defaultRunTests(dir);
  assert.equal(failed.ok, false);
  assert.match(failed.output, /stub tests failing/);
  await writeFile(path.join(dir, 'scripts/run-tests.mjs'), "console.log('stub tests ok');\n");
  assert.equal((await defaultRunTests(dir)).ok, true);
  // Missing entry also blocks (non-zero), never fake success.
  const empty = await mkdtemp(path.join(tmpdir(), 'maigent-v362-empty-'));
  assert.equal((await defaultRunTests(empty)).ok, false);
});

test('github_push blocked by failing test entry before any fetch', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'maigent-v362-push-'));
  await mkdir(path.join(dir, 'scripts'), { recursive: true });
  await writeFile(
    path.join(dir, 'scripts/run-tests.mjs'),
    "console.error('deliberate red suite'); process.exit(1);\n",
  );
  const store = new ConnectorStore(await mkdtemp(path.join(tmpdir(), 'maigent-v362-store-')));
  await store.update('github', {
    enabled: true,
    credentials: { token: 'placeholder-value-not-a-secret' },
    config: { repo: 'owner/repo' },
  });
  let fetchCalls = 0;
  const definitions = githubToolDefinitions({
    store,
    resolveProjectDirectory: async () => dir,
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new Error('must not be called');
    },
    // default runTests on purpose: the real gate, no mock bypass.
  });
  const push = definitions.find((tool) => tool.name === 'github_push');
  await assert.rejects(
    () =>
      push.execute(
        { message: 'x', files: [{ path: 'a.txt', content: 'hi' }] },
        { projectId: 'root' },
      ),
    /测试未通过/,
  );
  assert.equal(fetchCalls, 0, '测试门拦在任何远端写入之前');
});

test('embedded bootstrap + slot script: isolation none, counts, exitCode', async () => {
  for (const file of [
    'scripts/node-exec-bootstrap.mjs',
    'android/app/src/main/java/com/maigent/host/NodeExecBootstrap.kt',
  ]) {
    const source = await read(file);
    assert.match(source, /isolation: 'none'/, file);
    assert.match(source, /counts\.skip/, file);
    assert.match(source, /counts\.fail/, file);
    assert.match(source, /process\.exitCode = 1/, file);
  }
});

test('NodeExecService: resident supervisor, serial queue, atomic result (3.6.8)', async () => {
  const source = await read('android/app/src/main/java/com/maigent/host/NodeExecService.kt');
  assert.match(source, /Executors\.newSingleThreadExecutor/);
  assert.equal(source.includes('exitProcess('), false);
  assert.match(source, /proc\.waitFor\(timeoutMs/);
  assert.match(source, /result\.json\.tmp/);
  assert.match(source, /renameTo\(File\(jobDir, "result\.json"\)\)/);
});

test('版本单一源 3.6.8 / 365', async () => {
  const pkg = JSON.parse(await read('package.json'));
  assert.equal(pkg.version, '3.7.9');
  assert.equal(pkg.scripts.test, 'node scripts/run-tests.mjs');
  const lock = JSON.parse(await read('package-lock.json'));
  assert.equal(lock.version, '3.7.9');
  assert.equal(lock.packages[''].version, '3.7.9');
  const gradle = await read('android/app/build.gradle.kts');
  assert.match(gradle, /versionCode = 379/);
  assert.match(gradle, /versionName = "3\.7\.9"/);
  const manifest = await read('android/app/src/main/AndroidManifest.xml');
  assert.match(manifest, /android:versionCode=\"379\"/);
  assert.match(manifest, /android:versionName="3\.7\.9"/);
  assert.match(
    await read('android/app/src/main/java/com/maigent/host/Components.kt'),
    /APP_VERSION = "3\.7\.9"/,
  );
  assert.match(
    await read('android/scripts/build-apk-manual.sh'),
    /M-Aigent-host-3\.7\.9-debug\.apk/,
  );
});

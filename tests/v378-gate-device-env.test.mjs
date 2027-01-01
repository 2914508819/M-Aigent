// 3.7.8: device gate (3.7.7, slot-b) failed exit 1 with a
// truncated tail. Two visible failures, both test-environment
// assumptions the phone breaks:
//   1. MCP stdio cwd: os.tmpdir() is /data/user/0/<pkg>/cache
//      while the child's getcwd() resolves the alias symlink to
//      /data/data/<pkg>/cache — same dir, string compare failed.
//   2. 状态页/API asserted the unconfigured desktop bridge, but
//      the gate inherits MAIGENT_EMBEDDED_ANDROID=1, making the
//      bridge configured-by-construction (enabled 34 !== 0).
// Plus the gate output was truncated at every layer (bridge 64K,
// gate 8K, persisted 4K, message 2K), so the full failure list
// was undiagnosable. Runner now tees the complete log to
// --log-file and prints the failed-case list at the very end so
// it always lands in the returned tail.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('MCP cwd compare canonicalizes the Android cache alias', () => {
  const mcp = read('tests/mcp.test.mjs');
  assert.match(mcp, /realpath\(result\.structuredContent\.cwd\)/);
  assert.match(mcp, /realpath\(temporary\)/);
  assert.doesNotMatch(mcp, /assert\.equal\(result\.structuredContent\.cwd, temporary\)/);
});

test('状态页/API case isolates the embedded-Android bridge env', () => {
  const own = read('tests/own-bridge.test.mjs');
  const start = own.indexOf("test('状态页/API");
  const body = own.slice(start, own.indexOf('\n});', start));
  for (const key of [
    'MAIGENT_EMBEDDED_ANDROID',
    'MAIGENT_BRIDGE_URL',
    'MAIGENT_BRIDGE_TOKEN',
    'MAIGENT_BRIDGE_TOKEN_FILE',
  ])
    assert.ok(body.includes(key), `isolates ${key}`);
  assert.match(body, /delete process\.env\[key\]/);
});

test('runner --log-file keeps the complete output and ends with the failure list', async (t) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'v378-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const tree = path.join(temporary, 'tree');
  await mkdir(path.join(tree, 'tests'), { recursive: true });
  await writeFile(path.join(tree, 'package.json'), '{"name":"v378-fixture","private":true}\n');
  await writeFile(
    path.join(tree, 'tests', 'fixture.test.mjs'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "test('v378 passing case', () => assert.equal(1, 1));",
      "test('v378 failing case', () => assert.equal(1, 2));",
      '',
    ].join('\n'),
  );
  const logFile = path.join(temporary, 'logs', 'gate.log');
  const { code, output } = await new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [path.join(root, 'scripts', 'run-tests.mjs'), '--root', tree, '--log-file', logFile],
      { cwd: tree },
    );
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('close', (code) => resolve({ code, output }));
  });
  assert.equal(code, 1);
  // Failure list is in the tail, after the per-case noise.
  assert.match(output, /\[run-tests\] 失败用例 1：\n\[run-tests\] 失败 v378 failing case/);
  assert.match(output, new RegExp(`完整日志 ${logFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  const log = await readFile(logFile, 'utf8');
  assert.match(log, /日志开始/);
  assert.match(log, /发现文件=1/);
  assert.match(log, /✖ v378 failing case/);
  assert.match(log, /失败用例 1：/);
  assert.match(log, /结果 .*pass=1 fail=1/);
});

test('gate wiring passes --log-file and reports the log path', () => {
  const connectors = read('apps/core/connectors.mjs');
  assert.match(connectors, /gateLogDirectory/);
  assert.match(connectors, /'--log-file', logFile/);
  assert.match(connectors, /完整测试日志：/);
  const capability = read('apps/core/capability-service.mjs');
  assert.match(capability, /test-gate-logs/);
  assert.match(capability, /'--log-file', logFile/);
});

test('version pin 3.7.8', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.version, '3.7.8');
  assert.match(read('android/app/build.gradle.kts'), /versionName = "3\.7\.8"/);
  assert.match(read('android/app/build.gradle.kts'), /versionCode = 378/);
  assert.match(
    read('android/app/src/main/java/com/maigent/host/Components.kt'),
    /APP_VERSION = "3\.7\.8"/,
  );
  assert.equal(JSON.parse(read('apps/web/dist/version.json')).version, '3.7.8');
  assert.match(read('android/scripts/build-apk-manual.sh'), /M-Aigent-host-3\.7\.8-debug\.apk/);
  assert.match(read('android/scripts/build-apk-manual.sh'), /manual-build-378/);
});

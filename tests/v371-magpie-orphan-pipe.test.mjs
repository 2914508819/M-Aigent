import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EmbeddedMagpieRuntime } from '../apps/server/magpie-runtime.mjs';

// 3.7.2: device full suite hung ~540s at the Magpie fixture.
// Direct child killed while its own child (orphan) inherits
// stdout/stderr pipes => child 'close' never fires => dispose /
// restart / t.after close hung unbounded. Exit+drain grace must
// finish disposal and restart regardless of orphan-held pipes.

const fixtureScript = `#!/usr/bin/env node
import http from 'node:http';
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
// Grandchild inherits stdio pipes and outlives us when killed.
const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
try { appendFileSync(process.env.HOME + '/../grandchild.pid', String(grandchild.pid) + '\\n'); } catch {}
const web = process.argv.find((arg) => arg.startsWith('--web='))?.slice(6);
const gateway = process.env.MAGPIE_ADDR;
const response = (res, body) => { res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify(body)); };
const gw = http.createServer((req,res) => response(res, {name:'magpie',version:'fixture-orphan'}));
const ui = http.createServer((req,res) => {
  if (req.url.startsWith('/?k=')) {
    const k = new URL(req.url,'http://x').searchParams.get('k');
    res.writeHead(302, {'set-cookie':['magpie_web_'+ui.address().port+'='+k+'; Path=/; HttpOnly']});
    return res.end('{}');
  }
  return response(res, {ok:true});
});
gw.listen(Number(gateway.split(':').pop()), '127.0.0.1');
ui.listen(Number(web.split(':').pop()), '127.0.0.1');
process.on('SIGTERM', () => process.exit(0));
`;

test('3.7.2: killed child with orphan-held pipes does not hang dispose/restart', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'magpie-orphan-'));
  const binary = path.join(root, 'fixture-node');
  const pidFile = path.join(root, 'grandchild.pid');
  await writeFile(binary, fixtureScript, { mode: 0o755 });
  await chmod(binary, 0o755);
  const runtime = new EmbeddedMagpieRuntime({
    binaryPath: binary,
    dataDirectory: path.join(root, 'data'),
    startupTimeoutMs: 5000,
    stopTimeoutMs: 500,
    timeoutMs: 1000,
    restartBaseDelayMs: 50,
    maxRestarts: 5,
  });
  t.after(async () => {
    await runtime.close().catch(() => {});
    try {
      for (const line of (await readFile(pidFile, 'utf8')).split('\n')) {
        const pid = Number(line);
        if (pid > 1) try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    } catch {}
    await rm(root, { recursive: true, force: true });
  });
  await runtime.start();
  const oldPid = runtime.status().pid;
  assert.ok(oldPid > 1);
  process.kill(oldPid, 'SIGKILL');
  const deadline = Date.now() + 15000;
  while (
    Date.now() < deadline &&
    !(runtime.status().state === 'running' && runtime.status().pid !== oldPid)
  )
    await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(runtime.status().state, 'running', 'restart after orphan-pipe kill');
  assert.notEqual(runtime.status().pid, oldPid);
  // Close must also be bounded even with orphans holding pipes.
  const closed = await Promise.race([
    runtime.close().then(() => 'closed'),
    new Promise((resolve) => setTimeout(() => resolve('hung'), 10000)),
  ]);
  assert.equal(closed, 'closed');
});

test('3.7.2: runner stall watchdog + progress location contract', async () => {
  const runner = await readFile(
    new URL('../scripts/run-tests.mjs', import.meta.url),
    'utf8',
  );
  assert.match(runner, /MAIGENT_TEST_STALL_MS/);
  assert.match(runner, /当前文件=/);
  assert.match(runner, /当前用例=/);
  assert.match(runner, /process\.exit\(124\)/);
});

test('3.7.2: pull staging prunes retired dsha files', async () => {
  const sourcePull = await readFile(
    new URL(
      '../android/app/src/main/java/com/maigent/host/SourcePull.kt',
      import.meta.url,
    ),
    'utf8',
  );
  assert.match(sourcePull, /apps\/core\/dsha-bridge\.mjs/);
  assert.match(sourcePull, /tests\/dsha-bridge\.test\.mjs/);
  assert.equal((sourcePull.match(/pruneRetired\(staging\)/g) ?? []).length, 2);
});

test('version pins 3.7.7 / 375', async () => {
  const read = (rel) => readFile(new URL(`../${rel}`, import.meta.url), 'utf8');
  const pkg = JSON.parse(await read('package.json'));
  assert.equal(pkg.version, '3.7.7');
  assert.match(await read('android/app/build.gradle.kts'), /versionCode = 377/);
  assert.match(await read('android/app/build.gradle.kts'), /versionName = "3\.7\.7"/);
  assert.match(
    await read('android/app/src/main/java/com/maigent/host/Components.kt'),
    /APP_VERSION = "3\.7\.7"/,
  );
});

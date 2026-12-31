// 3.7.7: Magpie data lock — dead holder reclaimed automatically,
// live holder named in MAGPIE_DATA_BUSY (pid/start/command), live
// lock never stolen by a second instance, orphan child handling
// never signals a reused pid and never double-starts unverified.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EmbeddedMagpieRuntime, magpieWaitingPage } from '../apps/server/magpie-runtime.mjs';
import { CLIENT_USER_AGENT } from '../apps/core/version.mjs';

const fixtureScript = `#!/usr/bin/env node
import http from 'node:http';
const web = process.argv.find((arg) => arg.startsWith('--web='))?.slice(6);
const gateway = process.env.MAGPIE_ADDR;
const gw = http.createServer((req,res) => {
  res.writeHead(200, {'content-type':'application/json'});
  res.end(JSON.stringify(req.url === '/' ? {name:'magpie',version:'fixture-1'} : {ok:true}));
});
const ui = http.createServer((req,res) => {
  if (req.url.startsWith('/?k=')) {
    const k = new URL(req.url,'http://x').searchParams.get('k');
    res.writeHead(302, {'set-cookie':['magpie_web_'+ui.address().port+'='+k+'; Path=/; HttpOnly']});
    return res.end('{}');
  }
  res.writeHead(200, {'content-type':'application/json'}); res.end('{"ok":true}');
});
gw.listen(Number(gateway.split(':').pop()), '127.0.0.1');
ui.listen(Number(web.split(':').pop()), '127.0.0.1');
process.on('SIGTERM', () => process.exit(0));
`;

async function fixture(t, extra = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'v374-magpie-lock-'));
  const binary = path.join(root, 'fixture-node');
  const data = path.join(root, 'data');
  await writeFile(binary, fixtureScript, { mode: 0o755 });
  await chmod(binary, 0o755);
  await mkdir(data, { recursive: true });
  const runtime = new EmbeddedMagpieRuntime({
    binaryPath: binary,
    dataDirectory: data,
    startupTimeoutMs: 2000,
    stopTimeoutMs: 500,
    timeoutMs: 300,
    restartBaseDelayMs: 30,
    ...extra,
  });
  t.after(async () => {
    await runtime.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  return { runtime, root, binary, data, lock: path.join(data, '.magpie-runtime.lock') };
}

async function startTicks(pid) {
  const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
  return Number(stat.slice(stat.lastIndexOf(') ') + 2).split(' ')[19]);
}

function sleeper(t, root, name) {
  return writeFile(path.join(root, name), 'setInterval(() => {}, 1000);\n').then(() => {
    const child = spawn(process.execPath, [path.join(root, name)], { stdio: 'ignore' });
    t.after(() => child.kill('SIGKILL'));
    return child;
  });
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('3.7.7: live holder is named with pid/start/command and never stolen', async (t) => {
  const { runtime, root, lock } = await fixture(t);
  const holder = await sleeper(t, root, 'server.mjs');
  const ticks = await startTicks(holder.pid);
  const startedAt = new Date().toISOString();
  await writeFile(
    lock,
    JSON.stringify({
      pid: holder.pid,
      token: 'live-holder',
      startTicks: ticks,
      startedAt,
      command: 'com.maigent.host:node',
      childPid: null,
      childStartTicks: null,
    }),
  );
  await assert.rejects(runtime.start(), (error) => {
    assert.equal(error.code, 'MAGPIE_DATA_BUSY');
    assert.match(error.message, new RegExp(`pid=${holder.pid}`));
    assert.match(error.message, /启动于/);
    assert.equal(error.details.ownerPid, holder.pid);
    assert.equal(error.details.ownerStartedAt, startedAt);
    assert.match(error.details.ownerCommand, /server\.mjs/);
    return true;
  });
  // Status carries the same holder details; holder untouched.
  assert.equal(runtime.status().error.code, 'MAGPIE_DATA_BUSY');
  assert.equal(runtime.status().error.details.ownerPid, holder.pid);
  assert.equal(alive(holder.pid), true);
  assert.equal(JSON.parse(await readFile(lock, 'utf8')).token, 'live-holder');
  // Waiting page names the holder too (HTML-escaped).
  assert.match(magpieWaitingPage('MAGPIE_DATA_BUSY', `pid=${holder.pid} <x>`), /pid=\d+ &lt;x&gt;/);
  await runtime.stop();
});

test('3.7.7: dead holder reclaimed automatically; new record carries startedAt/command', async (t) => {
  const { runtime, lock } = await fixture(t);
  const deadPid = await new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    child.once('exit', () => resolve(child.pid));
  });
  await writeFile(
    lock,
    JSON.stringify({ pid: deadPid, token: 'dead', startTicks: 1, childPid: deadPid }),
  );
  await runtime.start();
  assert.equal(runtime.status().state, 'running');
  const record = JSON.parse(await readFile(lock, 'utf8'));
  assert.equal(record.pid, process.pid);
  assert.ok(Number.isFinite(Date.parse(record.startedAt)));
  assert.equal(typeof record.command, 'string');
  assert.equal(record.childPid, runtime.status().pid);
  await runtime.stop();
});

test('3.7.7: reused owner pid (ticks mismatch, live unrelated process) reclaimed, not signalled', async (t) => {
  const { runtime, root, lock } = await fixture(t);
  const unrelated = await sleeper(t, root, 'worker.mjs');
  await writeFile(
    lock,
    JSON.stringify({
      pid: unrelated.pid,
      token: 'reused',
      startTicks: (await startTicks(unrelated.pid)) + 9999,
      childPid: null,
    }),
  );
  await runtime.start();
  assert.equal(runtime.status().state, 'running');
  assert.equal(alive(unrelated.pid), true);
  await runtime.stop();
});

test('3.7.7: orphan Magpie child of dead owner is killed before start', async (t) => {
  const { runtime, root, lock } = await fixture(t);
  const orphan = await sleeper(t, root, 'magpie-orphan.mjs');
  const deadPid = await new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    child.once('exit', () => resolve(child.pid));
  });
  await writeFile(
    lock,
    JSON.stringify({
      pid: deadPid,
      token: 'dead-owner',
      childPid: orphan.pid,
      childStartTicks: await startTicks(orphan.pid),
    }),
  );
  await runtime.start();
  assert.equal(runtime.status().state, 'running');
  assert.equal(alive(orphan.pid), false);
  await runtime.stop();
});

test('3.7.7: reused child pid is never signalled and does not block start', async (t) => {
  const { runtime, root, lock } = await fixture(t);
  const unrelated = await sleeper(t, root, 'worker.mjs');
  const deadPid = await new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    child.once('exit', () => resolve(child.pid));
  });
  await writeFile(
    lock,
    JSON.stringify({ pid: deadPid, token: 'dead-owner', childPid: unrelated.pid }),
  );
  await runtime.start();
  assert.equal(runtime.status().state, 'running');
  assert.equal(alive(unrelated.pid), true);
  await runtime.stop();
});

test('3.7.7: fresh corrupt lock that becomes a live holder is not stolen', async (t) => {
  const { runtime, root, lock } = await fixture(t);
  const holder = await sleeper(t, root, 'server.mjs');
  await writeFile(lock, '{"pid":');
  // Creator finishing its record write inside the grace window.
  setTimeout(() => {
    void startTicks(holder.pid).then((ticks) =>
      writeFile(
        lock,
        JSON.stringify({ pid: holder.pid, token: 'creator', startTicks: ticks, childPid: null }),
      ),
    );
  }, 300);
  await assert.rejects(runtime.start(), (error) => {
    assert.equal(error.code, 'MAGPIE_DATA_BUSY');
    assert.equal(error.details.ownerPid, holder.pid);
    return true;
  });
  assert.equal(JSON.parse(await readFile(lock, 'utf8')).token, 'creator');
  assert.equal(alive(holder.pid), true);
  await runtime.stop();
});

test('3.7.7: same-process second instance is busy and names the holder pid', async (t) => {
  const { runtime, binary, data } = await fixture(t);
  await runtime.start();
  const other = new EmbeddedMagpieRuntime({
    binaryPath: binary,
    dataDirectory: data,
    startupTimeoutMs: 2000,
    restartBaseDelayMs: 30,
  });
  t.after(() => other.close().catch(() => {}));
  await assert.rejects(other.start(), (error) => {
    assert.equal(error.code, 'MAGPIE_DATA_BUSY');
    assert.equal(error.details.ownerPid, process.pid);
    assert.equal(error.details.childPid, runtime.status().pid);
    return true;
  });
  await other.stop();
  await runtime.stop();
});

test('3.7.7: NodeService only kills its own lock child and deletes lock after verified death', async () => {
  const source = await readFile(
    new URL('../android/app/src/main/java/com/maigent/host/NodeService.kt', import.meta.url),
    'utf8',
  );
  assert.match(source, /Process\.myPid\(\)/);
  assert.match(source, /optInt\("pid", -1\) != Process\.myPid\(\)/);
  assert.match(source, /waitChildDead\(childPid, 1500\)/);
  assert.match(source, /isChildDead\(childPid\)/);
  // No unconditional lock deletion right after SIGTERM.
  assert.doesNotMatch(source, /SIGTERM\)\s*\n\s*lock\.delete\(\)/);
});

test('版本单一源 3.7.7 / 377，组件不升版 0.2.5.6', async () => {
  const read = (name) => readFile(new URL(`../${name}`, import.meta.url), 'utf8');
  const pkg = JSON.parse(await read('package.json'));
  const lock = JSON.parse(await read('package-lock.json'));
  assert.equal(pkg.version, '3.7.7');
  assert.equal(lock.version, '3.7.7');
  assert.equal(lock.packages[''].version, '3.7.7');
  assert.match(await read('android/app/build.gradle.kts'), /versionCode = 377/);
  assert.match(await read('android/app/build.gradle.kts'), /versionName = "3\.7\.7"/);
  assert.match(
    await read('android/app/src/main/AndroidManifest.xml'),
    /android:versionCode=\"377\"/,
  );
  assert.match(
    await read('android/app/src/main/AndroidManifest.xml'),
    /android:versionName="3\.7\.7"/,
  );
  const components = await read('android/app/src/main/java/com/maigent/host/Components.kt');
  assert.match(components, /APP_VERSION = "3\.7\.7"/);
  assert.match(components, /VERSION = "0\.2\.5\.6"/);
  assert.equal(JSON.parse(await read('apps/web/dist/version.json')).version, '3.7.7');
  assert.match(await read('android/scripts/build-apk-manual.sh'), /M-Aigent-host-3\.7\.7-debug\.apk/);
  assert.match(await read('android/scripts/build-apk-manual.sh'), /manual-build-377/);
  assert.equal(CLIENT_USER_AGENT, 'M-Aigent/3.7.7');
});

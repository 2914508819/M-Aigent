// 3.7.2: device 3.7.1 segmented full suite 826/20/3 — the 20
// failures in 7 files, plus the subagent mechanism split.
// - v363/v369 (10): spawn(process.execPath,[bootstrap,...]) on
//   Android double-wraps through the shim; outer layer exited
//   first, caller's jobDir got no stdout/result. Bootstrap now
//   unwraps and writes result.json to both job dirs.
// - tool-journal (1+2): --input-type=module -e must eval as ESM;
//   hard-link fixture skips where the fs denies link().
// - v340 git (4): no git on phone -> skip, not fail.
// - v365 (1): prebuilt shim lives in APK, not pulled source.
// - magpie-runtime + own-bridge (2): shim pid SIGKILL orphaned
//   the app_process child holding lock/port; shim child now sets
//   PR_SET_PDEATHSIG.
// - Subagent split: ephemeral one-shots discard at handoff
//   (record + conversation), sessions persist and resume, max 3
//   sessions concurrently, legacy terminal records boot-discard.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { SubagentManager } from '../apps/server/subagents.mjs';
import { subagentToolDefinitions } from '../apps/core/subagent-tools.mjs';

const root = new URL('../', import.meta.url);
const read = (p) => fs.readFileSync(new URL(p, root), 'utf8');
const bootstrap = new URL('scripts/node-exec-bootstrap.mjs', root).pathname;
const waitFor = async (check, timeoutMs = 5000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.fail('waitFor timed out');
};

(process.env.MAIGENT_EMBEDDED_ANDROID==='1'?test.skip:test)('bootstrap double-wrap unwraps: caller jobDir gets stdout+result, shim jobDir gets result', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'v372-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outerJob = path.join(dir, 'outer');
  const innerJob = path.join(dir, 'inner');
  fs.mkdirSync(outerJob);
  fs.mkdirSync(innerJob);
  const script = path.join(dir, 'job.mjs');
  await writeFile(script, "console.log('inner-ran');\n");
  // Exactly what the shim+NodeExecMain produce on Android when user
  // code spawns process.execPath with the bootstrap explicitly.
  const run = spawnSync(
    process.execPath,
    [bootstrap, outerJob, dir, '--', bootstrap, innerJob, dir, '--', script],
    { encoding: 'utf8', timeout: 20_000, env: { ...process.env, MAIGENT_NODE_CLI: '1' } },
  );
  assert.equal(run.status, 0, run.stderr);
  assert.match(fs.readFileSync(path.join(innerJob, 'stdout.txt'), 'utf8'), /inner-ran/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(innerJob, 'result.json'), 'utf8')), {
    exitCode: 0,
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(outerJob, 'result.json'), 'utf8')), {
    exitCode: 0,
  });
});

(process.env.MAIGENT_EMBEDDED_ANDROID==='1'?test.skip:test)('bootstrap --input-type=module -e evaluates as ESM', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'v372-esm-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const job = path.join(dir, 'job');
  fs.mkdirSync(job);
  const run = spawnSync(
    process.execPath,
    [
      bootstrap,
      job,
      dir,
      '--',
      '--input-type=module',
      '-e',
      "import fs from 'node:fs'; await Promise.resolve(); console.log('esm-ok', typeof fs.readFileSync);",
    ],
    { encoding: 'utf8', timeout: 20_000, env: { ...process.env, MAIGENT_NODE_CLI: '1' } },
  );
  assert.equal(run.status, 0, run.stderr + run.stdout);
  assert.match(run.stdout, /esm-ok function/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(job, 'result.json'), 'utf8')), {
    exitCode: 0,
  });
});

test('shim child dies with parent; env-dependent tests skip honestly', () => {
  const shim = read('android/app/src/main/cpp/node_shim.c');
  assert.match(shim, /PR_SET_PDEATHSIG/);
  assert.match(shim, /getppid\(\) == 1/);
  assert.match(read('tests/v340-git-ops.test.mjs'), /gitMissing \? test\.skip : test/);
  assert.match(read('tests/tool-journal.test.mjs'), /hard link unsupported here/);
  assert.match(read('tests/v365-phone-full-suite.test.mjs'), /MAIGENT_NODE_SHIM/);
});

function managerFixture(t, { limit = 5 } = {}) {
  const handoffs = [];
  const discards = [];
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  return mkdtemp(path.join(os.tmpdir(), 'v372-sub-')).then((temporary) => {
    t.after(() => rm(temporary, { recursive: true, force: true }));
    const manager = new SubagentManager({
      dataDirectory: temporary,
      getLimit: async () => limit,
      onHandoff: async (item) => handoffs.push(item),
      onDiscard: async (item) => discards.push(item),
      onError: () => {},
      runner: async (item, { messages }) => {
        if (item.task.includes('慢')) await gate;
        return {
          content: `结果：${messages.at(-1)}`,
          conversationId: item.conversationId ?? `conv-${item.id}`,
        };
      },
    });
    return { manager, handoffs, discards, release: () => release(), temporary };
  });
}
const spawnArgs = (task, kind) => ({
  task,
  kind,
  parentConversationId: 'p',
  projectId: 'root',
  permissionMode: 'full',
});

test('ephemeral subagent: handoff then discarded, cannot resume, not listed', async (t) => {
  const f = await managerFixture(t);
  await f.manager.initialize();
  const item = await f.manager.spawn(spawnArgs('一次性任务'));
  assert.equal(item.kind, 'ephemeral');
  await waitFor(() => f.handoffs.length === 1);
  await waitFor(() => f.discards.length === 1);
  assert.equal(f.handoffs[0].status, 'completed');
  assert.equal(f.discards[0].id, item.id);
  assert.equal(f.manager.get(item.id), null);
  assert.deepEqual(f.manager.list(), []);
  await assert.rejects(() => f.manager.send(item.id, '再来一轮'), /一次性子代理跑完即丢弃/);
  await f.manager.closeAll();
});

test('session: persists, resumes via send, topology-listed while idle', async (t) => {
  const f = await managerFixture(t);
  await f.manager.initialize();
  const item = await f.manager.spawn(spawnArgs('长期任务', 'session'));
  await waitFor(() => f.handoffs.length === 1);
  assert.equal(f.discards.length, 0);
  assert.equal(f.manager.list().length, 1);
  assert.equal(f.manager.list()[0].kind, 'session');
  await f.manager.send(item.id, '第二轮');
  await waitFor(() => f.handoffs.length === 2);
  assert.match(f.handoffs[1].result, /第二轮/);
  assert.equal(f.manager.get(item.id).runs, 2);
  await f.manager.closeAll();
});

test('session concurrency cap is 3 even when overall limit is higher', async (t) => {
  const f = await managerFixture(t, { limit: 5 });
  await f.manager.initialize();
  for (let i = 0; i < 3; i += 1) await f.manager.spawn(spawnArgs(`慢子会话${i}`, 'session'));
  await assert.rejects(
    () => f.manager.spawn(spawnArgs('慢子会话4', 'session')),
    /子会话并发已达上限（3/,
  );
  // Ephemeral still allowed under the overall cap.
  const eph = await f.manager.spawn(spawnArgs('慢一次性'));
  assert.equal(eph.status, 'running');
  f.release();
  await waitFor(() => f.handoffs.length === 4);
  await f.manager.closeAll();
});

test('legacy pre-split terminal records are discarded on boot', async (t) => {
  const f = await managerFixture(t);
  await writeFile(
    path.join(f.temporary, 'subagents.json'),
    JSON.stringify({
      subagents: [
        {
          id: 'subagent-legacy',
          label: '旧娃',
          task: '旧任务',
          status: 'completed',
          parentConversationId: 'p',
          projectId: 'root',
          conversationId: 'conv-legacy',
          permissionMode: 'full',
          startedAt: '2026-12-01T00:00:00.000Z',
          endedAt: '2026-12-01T00:01:00.000Z',
          runs: 1,
        },
      ],
    }),
  );
  await f.manager.initialize();
  assert.deepEqual(f.manager.list(), []);
  assert.equal(f.discards.length, 1);
  assert.equal(f.discards[0].conversationId, 'conv-legacy');
});

test('spawn tool exposes kind with ephemeral default guidance', () => {
  const [spawn] = subagentToolDefinitions({});
  assert.deepEqual(spawn.inputSchema.properties.kind.enum, ['ephemeral', 'session']);
  assert.match(spawn.description, /一次性子代理/);
  assert.match(spawn.description, /子会话/);
  assert.match(spawn.description, /最多 3 个子会话同时运行/);
});

test('版本单一源 3.7.9 / 375，组件不升版 0.2.5.6', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.version, '3.7.9');
  assert.match(read('android/app/build.gradle.kts'), /versionCode = 379/);
  assert.match(read('android/app/build.gradle.kts'), /versionName = "3\.7\.9"/);
  assert.match(read('android/app/src/main/AndroidManifest.xml'), /android:versionCode=\"379\"/);
  const comps = read('android/app/src/main/java/com/maigent/host/Components.kt');
  assert.match(comps, /APP_VERSION = "3\.7\.9"/);
  assert.match(comps, /VERSION = "0\.2\.5\.6"/);
});

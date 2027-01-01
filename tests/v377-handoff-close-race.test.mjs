// 3.7.9: device gate (3.7.6, slot-a) failed exit 1 with output
// tail CHAT_STORE_CLOSED — subagent handoff writing while the
// chat store was closing. Root cause: SubagentManager deleted
// #live at terminal state, BEFORE persist + onHandoff, and
// closeAll() only awaited #live promises. A child that finished
// just before shutdown therefore looked like "nothing running";
// closeStores drained wakes (none started yet — handoff still
// appending) and closed the chat store under the handoff append.
// Desktop stayed green because the append won the race; the
// phone's slower fsync lost it. Fix: track run promises in
// #settling until handoff + discard settle, closeAll awaits
// those, and spawn/send refuse once closing.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { SubagentManager } from '../apps/server/subagents.mjs';
import { ROOT_PROJECT_ID } from '../apps/shared/chat-contract.mjs';

const root = new URL('../', import.meta.url);
const read = (p) => fs.readFileSync(new URL(p, root), 'utf8');
const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

test('closeAll waits for in-flight handoff, not just the runner', async (t) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'v377-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  let releaseHandoff;
  const handoffGate = new Promise((resolve) => (releaseHandoff = resolve));
  const order = [];
  const manager = new SubagentManager({
    dataDirectory: temporary,
    getLimit: async () => 3,
    runner: async () => ({ content: 'done', conversationId: 'child-1' }),
    onHandoff: async () => {
      order.push('handoff-start');
      await handoffGate; // slow phone append
      order.push('handoff-done');
    },
    onError: (error) => order.push(`error:${error.code ?? error.message}`),
  });
  await manager.initialize();
  const item = await manager.spawn({
    task: '快任务',
    kind: 'session',
    parentConversationId: 'p',
    projectId: ROOT_PROJECT_ID,
    permissionMode: 'workspace',
  });
  // Child reaches terminal state and handoff is in flight — the
  // exact window where #live is already empty.
  for (let i = 0; i < 100 && !order.includes('handoff-start'); i++) await tick();
  assert.equal(manager.get(item.id).status, 'completed');
  assert.equal(manager.runningCount, 0);
  let closed = false;
  const closing = manager.closeAll().then(() => {
    closed = true;
    order.push('closeAll-done');
  });
  await tick();
  await tick();
  assert.equal(closed, false, 'closeAll must not return while handoff appends');
  releaseHandoff();
  await closing;
  assert.deepEqual(order, ['handoff-start', 'handoff-done', 'closeAll-done']);
});

test('spawn/send refuse once closing, ephemeral discard also settles', async (t) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'v377-eph-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  let releaseDiscard;
  const discardGate = new Promise((resolve) => (releaseDiscard = resolve));
  const order = [];
  const manager = new SubagentManager({
    dataDirectory: temporary,
    getLimit: async () => 3,
    runner: async () => ({ content: 'done', conversationId: 'child-2' }),
    onHandoff: async () => order.push('handoff'),
    onDiscard: async () => {
      await discardGate;
      order.push('discard');
    },
    onError: () => {},
  });
  await manager.initialize();
  await manager.spawn({
    task: '一次性',
    kind: 'ephemeral',
    parentConversationId: 'p',
    projectId: ROOT_PROJECT_ID,
    permissionMode: 'workspace',
  });
  for (let i = 0; i < 100 && !order.includes('handoff'); i++) await tick();
  let closed = false;
  const closing = manager.closeAll().then(() => (closed = true));
  await tick();
  assert.equal(closed, false, 'closeAll waits for ephemeral discard too');
  await assert.rejects(
    () =>
      manager.spawn({
        task: '太晚了',
        parentConversationId: 'p',
        projectId: ROOT_PROJECT_ID,
        permissionMode: 'workspace',
      }),
    /SUBAGENT_SHUTTING_DOWN|正在关闭/,
  );
  releaseDiscard();
  await closing;
  assert.deepEqual(order, ['handoff', 'discard']);
});

test('version pin 3.7.9', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.version, '3.7.9');
  assert.match(read('android/app/build.gradle.kts'), /versionName = "3\.7\.9"/);
  assert.match(read('android/app/build.gradle.kts'), /versionCode = 379/);
  assert.match(
    read('android/app/src/main/java/com/maigent/host/Components.kt'),
    /APP_VERSION = "3\.7\.9"/,
  );
  assert.equal(JSON.parse(read('apps/web/dist/version.json')).version, '3.7.9');
  assert.match(read('android/scripts/build-apk-manual.sh'), /M-Aigent-host-3\.7\.9-debug\.apk/);
  assert.match(read('android/scripts/build-apk-manual.sh'), /manual-build-379/);
});

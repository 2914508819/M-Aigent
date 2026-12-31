// 3.4.9: local-update boot wake (AI 拉活) + version timestamp.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { ChatStore } from '../apps/server/chat-store.mjs';
import { ROOT_CONVERSATION_ID } from '../apps/shared/chat-contract.mjs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  claimUpdateWake,
  localUpdateToolDefinitions,
  readUpdateState,
  updateStateFile,
} from '../apps/core/local-update-tools.mjs';

const read = (p) => readFile(new URL(`../${p}`, import.meta.url), 'utf8');

test('claimUpdateWake: installing record claimed exactly once', async () => {
  const data = await mkdtemp(path.join(tmpdir(), 'mai352-'));
  await writeFile(
    updateStateFile(data),
    JSON.stringify({
      state: 'installing',
      conversationId: 'c1',
      sha256: 'a'.repeat(64),
      taskNote: '装完继续',
      startedAt: new Date().toISOString(),
    }),
  );
  const claimed = await claimUpdateWake(data);
  assert.equal(claimed.conversationId, 'c1');
  assert.equal(claimed.state, 'resumed');
  assert.equal((await readUpdateState(data)).state, 'resumed');
  assert.equal(await claimUpdateWake(data), null);
});

test('claimUpdateWake: stale / failed / absent records never wake', async () => {
  const data = await mkdtemp(path.join(tmpdir(), 'mai352-'));
  assert.equal(await claimUpdateWake(data), null);
  await writeFile(
    updateStateFile(data),
    JSON.stringify({
      state: 'installing',
      conversationId: 'c1',
      startedAt: new Date(Date.now() - 3 * 60 * 60_000).toISOString(),
    }),
  );
  assert.equal(await claimUpdateWake(data), null);
  assert.equal((await readUpdateState(data)).state, 'stale');
  await writeFile(
    updateStateFile(data),
    JSON.stringify({
      state: 'failed',
      conversationId: 'c1',
      startedAt: new Date().toISOString(),
    }),
  );
  assert.equal(await claimUpdateWake(data), null);
});

test('install failure before restart leaves failed, not installing', async () => {
  const data = await mkdtemp(path.join(tmpdir(), 'mai352-'));
  const project = await mkdtemp(path.join(tmpdir(), 'mai352-proj-'));
  await writeFile(path.join(project, 'update.tar.gz'), 'fake');
  const tools = localUpdateToolDefinitions({
    client: {
      async invoke() {
        return { ok: false, code: 'X', output: '宿主拒绝' };
      },
    },
    dataDirectory: data,
    resolveProjectDirectory: async () => project,
  });
  const install = tools.find((t) => t.name === 'local_update_install');
  await assert.rejects(
    install.execute(
      { path: 'update.tar.gz', sha256: 'a'.repeat(64) },
      { conversationId: 'c1', projectId: 'p1', callId: 'x' },
    ),
    /宿主拒绝/,
  );
  assert.equal((await readUpdateState(data)).state, 'failed');
  assert.equal(await claimUpdateWake(data), null);
});

test('boot wake + version timestamp wired', async () => {
  const app = await read('apps/server/app.mjs');
  assert.match(app, /claimUpdateWake/);
  assert.match(app, /本地更新唤醒/);
  const store = await read('apps/server/chat-store.mjs');
  assert.match(store, /versionByAssistant\.get\(`\$\{entry\.id\}:createdAt`\)/);
  const web = await read('apps/web/src/useConversations.ts');
  assert.match(web, /重新生成连接中断/);
});

test('retry version shows its own createdAt + stats, not first version', async (t) => {
  const temporary = await mkdtemp(path.join(tmpdir(), 'mai352-store-'));
  const rootDirectory = path.join(temporary, 'root');
  await mkdir(rootDirectory);
  const store = new ChatStore({
    rootDirectory,
    dataDirectory: path.join(temporary, 'data'),
    adapter: { getWorkspace: async () => ({ projects: [] }) },
  });
  await store.initialize();
  t.after(async () => {
    store.close();
    await rm(temporary, { recursive: true, force: true });
  });
  const id = ROOT_CONVERSATION_ID;
  await store.appendUserMessage(id, { id: 'u1', text: '问', attachments: [] });
  const first = await store.appendAssistantMessage(id, {
    text: '第一版',
    status: 'failed',
    stats: { durationMs: 316_000 },
    anchorUserMessageId: 'u1',
  });
  const assistant = first.conversation.messages.find((m) => m.role === 'assistant');
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const second = await store.addAssistantVersion(id, assistant.id, {
    text: '第二版',
    status: 'completed',
    stats: { durationMs: 42_000 },
  });
  const shown = second.conversation.messages.find((m) => m.role === 'assistant');
  assert.equal(shown.text, '第二版');
  assert.equal(shown.stats.durationMs, 42_000);
  assert.ok(shown.createdAt > assistant.createdAt, `${shown.createdAt} > ${assistant.createdAt}`);
  // Switching back restores first version time + duration together.
  const back = await store.selectAssistantVersion(id, assistant.id, 0);
  const old = back.conversation.messages.find((m) => m.role === 'assistant');
  assert.equal(old.createdAt, assistant.createdAt);
  assert.equal(old.stats.durationMs, 316_000);
});

test('版本钉 3.6.8 / 365', async () => {
  const pkg = JSON.parse(await read('package.json'));
  assert.equal(pkg.version, '3.7.7');
  assert.match(await read('android/app/build.gradle.kts'), /versionCode = 377/);
  assert.match(await read('android/app/src/main/AndroidManifest.xml'), /versionCode=\"377\"/);
  assert.match(
    await read('android/app/src/main/java/com/maigent/host/Components.kt'),
    /APP_VERSION = "3\.7\.7"/,
  );
});

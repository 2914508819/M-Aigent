import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { createApp } from '../apps/server/app.mjs';
import { ROOT_CONVERSATION_ID, ROOT_PROJECT_ID } from '../apps/shared/chat-contract.mjs';
import { PersonaMemoryStore } from '../apps/core/persona-memory.mjs';

const headers = { 'Content-Type': 'application/json', 'X-M-Aigent': '1' };

async function fixture(t, chat) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-status-'));
  const rootDirectory = path.join(temporary, 'root');
  const dataDirectory = path.join(temporary, 'data');
  await mkdir(rootDirectory);
  const app = await createApp({
    rootDirectory,
    dataDirectory,
    staticDirectory: path.join(temporary, 'no-static'),
    modelGateway: {
      status: () => ({ mode: 'embedded', state: 'running', connected: true }),
      initialize: async () => {},
      close: async () => {},
      chat,
    },
  });
  await new Promise((resolve, reject) => {
    app.once('error', reject);
    app.listen(0, '127.0.0.1', () => {
      app.removeListener('error', reject);
      resolve();
    });
  });
  t.after(async () => {
    await app.shutdown();
    await rm(temporary, { recursive: true, force: true });
  });
  return { url: `http://127.0.0.1:${app.address().port}`, rootDirectory, dataDirectory, app };
}

const put = (url, body) =>
  fetch(`${url}/api/persona-memory`, {
    method: 'PUT',
    headers,
    body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));

test('状态页真实数据：任务/授权/设备来自后端，定时任务如实标注未接入', async (t) => {
  const f = await fixture(t, async () => ({ model: 'fake/m', content: '好' }));
  const response = await fetch(`${f.url}/api/status?projectId=${ROOT_PROJECT_ID}`);
  assert.equal(response.status, 200);
  const status = await response.json();
  assert.deepEqual(status.tasks.active, []);
  assert.match(status.tasks.scheduledNote, /尚未接入/);
  assert.ok(status.permissions.permissionMode);
  assert.ok(status.permissions.toolsTotal > 0);
  assert.ok(status.permissions.toolsByKind.builtin.total > 0);
  assert.ok(status.permissions.toolsByKind.dsha.total > 0);
  assert.equal(status.device.platform, process.platform);
  assert.equal(status.device.node, process.version);
  assert.equal(status.device.version, '0.1.9.0');
  assert.equal(typeof status.device.uptimeSeconds, 'number');
  assert.equal(status.device.dataDirectory, f.dataDirectory);
  assert.equal(typeof status.device.dsha.configured, 'boolean');
  assert.equal(status.personaFiles.length, 6);
});

test('人设记忆：模板自动建、空白不注入，写入后按系统→人设→记忆→历史注入', async (t) => {
  const calls = [];
  const f = await fixture(t, async ({ messages }) => {
    calls.push(messages);
    return { model: 'fake/m', content: '回复' };
  });
  // Fresh install: templates exist, comment-only, nothing injected.
  const listed = await (
    await fetch(`${f.url}/api/persona-memory?projectId=${ROOT_PROJECT_ID}`)
  ).json();
  assert.equal(listed.files.length, 6);
  assert.ok(listed.files.every((file) => file.injectable === false));
  assert.match(await readFile(path.join(f.dataDirectory, 'SOUL.md'), 'utf8'), /人设/);
  await fetch(`${f.url}/api/conversations/${ROOT_CONVERSATION_ID}/messages`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ id: 'm1', text: '你好' }),
  });
  assert.deepEqual(
    calls[0].map((m) => m.role),
    ['user'],
  );

  await put(f.url, {
    scope: 'global',
    kind: 'system',
    projectId: ROOT_PROJECT_ID,
    content: '系统规则甲',
  });
  await put(f.url, {
    scope: 'global',
    kind: 'soul',
    projectId: ROOT_PROJECT_ID,
    content: '人设乙',
  });
  await put(f.url, {
    scope: 'project',
    kind: 'soul',
    projectId: ROOT_PROJECT_ID,
    content: '项目人设丙',
  });
  await put(f.url, {
    scope: 'global',
    kind: 'memory',
    projectId: ROOT_PROJECT_ID,
    content: '记忆丁',
  });
  await fetch(`${f.url}/api/conversations/${ROOT_CONVERSATION_ID}/messages`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ id: 'm2', text: '第二句' }),
  });
  const injected = calls[1];
  assert.deepEqual(
    injected.slice(0, 4).map((m) => m.content.split('\n')[1]),
    ['系统规则甲', '人设乙', '项目人设丙', '记忆丁'],
  );
  assert.ok(injected.slice(0, 4).every((m) => m.role === 'system'));
  assert.equal(injected.at(-1).content, '第二句');
  // Project file really landed in the project (root) directory.
  assert.equal(await readFile(path.join(f.rootDirectory, 'SOUL.md'), 'utf8'), '项目人设丙');

  // Search finds lines across files.
  const found = await (
    await fetch(
      `${f.url}/api/persona-memory?projectId=${ROOT_PROJECT_ID}&q=${encodeURIComponent('记忆丁')}`,
    )
  ).json();
  assert.equal(found.results.length, 1);
  assert.equal(found.results[0].kind, 'memory');
});

test('记忆工具：memory_append 只碰 MEMORY.md，目录里有 memory 工具组', async (t) => {
  const f = await fixture(t, async () => ({ model: 'fake/m', content: '好' }));
  const catalog = await (await fetch(`${f.url}/api/capabilities`)).json();
  const names = catalog.tools.map((tool) => tool.name);
  for (const name of ['memory_read', 'memory_search', 'memory_append', 'memory_write'])
    assert.ok(names.includes(name), name);
  const append = catalog.tools.find((tool) => tool.name === 'memory_append');
  assert.equal(append.risk, 'write');
  const result = await f.app.capabilityService.runtime.invoke({
    callId: 'mem-append-1',
    conversationId: ROOT_CONVERSATION_ID,
    tool: { kind: 'builtin', toolId: 'memory.append' },
    arguments: { text: '主人喜欢简体中文', scope: 'global' },
  });
  assert.equal(result.state, 'succeeded');
  assert.match(await readFile(path.join(f.dataDirectory, 'MEMORY.md'), 'utf8'), /主人喜欢简体中文/);
});

test('注入长度上限：超长人设被截断且总量有界', async () => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-persona-'));
  try {
    const store = new PersonaMemoryStore({
      dataDirectory: temporary,
      resolveProjectDirectory: async () => temporary,
    });
    await store.write('global', 'soul', ROOT_PROJECT_ID, '长'.repeat(20_000));
    await store.write('global', 'memory', ROOT_PROJECT_ID, '忆'.repeat(20_000));
    const messages = await store.contextMessages(ROOT_PROJECT_ID);
    const total = messages.reduce((sum, m) => sum + m.content.length, 0);
    assert.ok(total < 26_000, `total ${total}`);
    assert.match(messages[0].content, /截断/);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createApp } from '../apps/server/app.mjs';
import { ROOT_CONVERSATION_ID, ROOT_PROJECT_ID } from '../apps/shared/chat-contract.mjs';
import { PersonaMemoryStore } from '../apps/core/persona-memory.mjs';

const headers = { 'Content-Type': 'application/json', 'X-M-Aigent': '1' };

async function fixture(t, chat) {
  const tmpBase = process.platform === 'android' ? path.join(process.cwd(), '.tmp-test') : os.tmpdir();
  if (process.platform === 'android') await mkdir(tmpBase, { recursive: true });
  const temporary = await mkdtemp(path.join(tmpBase, 'm-aigent-status-'));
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

test('状态页真实数据：任务/授权/设备来自后端，含定时任务调度器状态', async (t) => {
  const f = await fixture(t, async () => ({ model: 'fake/m', content: '好' }));
  const response = await fetch(`${f.url}/api/status?projectId=${ROOT_PROJECT_ID}`);
  assert.equal(response.status, 200);
  const status = await response.json();
  assert.deepEqual(status.tasks.active, []);
  assert.match(status.tasks.scheduledNote, /调度器运行中/);
  assert.deepEqual(status.tasks.scheduled, []);
  assert.deepEqual(status.tasks.scheduledRuns, []);
  assert.ok(status.tasks.timezone);
  assert.ok(status.permissions.permissionMode);
  assert.ok(status.permissions.toolsTotal > 0);
  assert.ok(status.permissions.toolsByKind.builtin.total > 0);
  assert.ok(status.permissions.toolsByKind.bridge.total > 0);
  assert.equal(status.device.platform, process.platform);
  assert.equal(status.device.node, process.version);
  assert.equal(status.device.version, '3.4.7');
  assert.equal(typeof status.device.uptimeSeconds, 'number');
  assert.equal(status.device.dataDirectory, f.dataDirectory);
  assert.equal(typeof status.device.ownBridge.configured, 'boolean');
  assert.equal(status.personaFiles.length, 6);
});

test('人设记忆：全局默认提示词与人设首次写入并注入，写入后按系统→人设→记忆→历史注入', async (t) => {
  const calls = [];
  const f = await fixture(t, async ({ messages }) => {
    calls.push(messages);
    return { model: 'fake/m', content: '回复' };
  });
  // Fresh install: global SYSTEM/SOUL seeded from bundled defaults and
  // injected; project files + memory stay comment-only.
  const listed = await (
    await fetch(`${f.url}/api/persona-memory?projectId=${ROOT_PROJECT_ID}`)
  ).json();
  assert.equal(listed.files.length, 6);
  const byKey = Object.fromEntries(
    listed.files.map((file) => [`${file.scope}:${file.kind}`, file]),
  );
  assert.equal(byKey['global:system'].injectable, true);
  assert.equal(byKey['global:system'].isDefault, true);
  assert.match(byKey['global:system'].content, /You are M-Aigent/);
  assert.match(byKey['global:system'].content, /## Who You Are/);
  assert.match(byKey['global:system'].content, /## Your Environment/);
  assert.doesNotMatch(byKey['global:system'].content, /Muse|Meta/);
  assert.equal(byKey['global:soul'].injectable, true);
  assert.match(byKey['global:soul'].content, /你是宝宝/);
  assert.match(byKey['global:soul'].content, /主人/);
  // 2.7.3: short result-only answering + multi-bubble output.
  assert.match(byKey['global:soul'].content, /话少，只报结果/);
  assert.doesNotMatch(byKey['global:soul'].content, /细节优先/);
  assert.match(byKey['global:soul'].content, /<message_break\/>/);
  assert.match(byKey['global:system'].content, /Default to short, result-only answers/);
  assert.match(byKey['global:system'].content, /multiple chat bubbles/);
  for (const key of ['project:system', 'project:soul', 'global:memory', 'project:memory'])
    assert.equal(byKey[key].injectable, false, key);
  await fetch(`${f.url}/api/conversations/${ROOT_CONVERSATION_ID}/messages`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ id: 'm1', text: '你好' }),
  });
  assert.deepEqual(
    calls[0].map((m) => m.role),
    ['system', 'system', 'user'],
  );
  assert.match(calls[0][0].content, /M-Aigent/);
  assert.match(calls[0][1].content, /宝宝/);
  // Default system prompt injects whole, not truncated at the old cap.
  assert.doesNotMatch(calls[0][0].content, /注入已截断/);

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
    assert.ok(total <= 58_000, `total ${total}`);
    assert.ok(messages.some((m) => /截断/.test(m.content)));
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test('默认不覆盖用户文件、旧注释模板升级、恢复默认', async () => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-defaults-'));
  const projectDirectory = path.join(temporary, 'project');
  await mkdir(projectDirectory);
  try {
    // Existing user content is never overwritten by seeding.
    await writeFile(path.join(temporary, 'SOUL.md'), '我自己的人设');
    // Untouched pre-default comment template upgrades to the default.
    await writeFile(
      path.join(temporary, 'SYSTEM.md'),
      '<!-- 系统提示词：写在这里的内容会在每次发送时作为 system 注入，\n     排在人设与记忆之前。留空（只有注释）则不注入。 -->\n',
    );
    const store = new PersonaMemoryStore({
      dataDirectory: temporary,
      resolveProjectDirectory: async () => projectDirectory,
    });
    const soul = await store.read('global', 'soul', ROOT_PROJECT_ID);
    assert.equal(soul.content, '我自己的人设');
    assert.equal(soul.isDefault, false);
    const system = await store.read('global', 'system', ROOT_PROJECT_ID);
    assert.match(system.content, /You are M-Aigent/);
    assert.equal(system.isDefault, true);
    // Restore-default brings the bundled persona back explicitly.
    const restored = await store.restoreDefault('global', 'soul', ROOT_PROJECT_ID);
    assert.match(restored.content, /你是宝宝/);
    assert.equal(restored.isDefault, true);
    // Previous bundled Chinese default verbatim upgrades to English;
    // a user-edited system prompt is preserved.
    const legacy = await readFile(
      new URL('./fixtures/legacy-system-default-0.1.9.1.md', import.meta.url),
      'utf8',
    );
    await writeFile(path.join(temporary, 'SYSTEM.md'), legacy);
    const upgraded = await store.read('global', 'system', ROOT_PROJECT_ID);
    assert.match(upgraded.content, /You are M-Aigent/);
    assert.equal(upgraded.isDefault, true);
    await writeFile(path.join(temporary, 'SYSTEM.md'), 'my own system prompt');
    const preserved = await store.read('global', 'system', ROOT_PROJECT_ID);
    assert.equal(preserved.content, 'my own system prompt');
    assert.equal(preserved.isDefault, false);
    // Restore-default restores the English default.
    const restoredSystem = await store.restoreDefault('global', 'system', ROOT_PROJECT_ID);
    assert.match(restoredSystem.content, /You are M-Aigent/);
    assert.doesNotMatch(restoredSystem.content, /Muse|Meta/);
    // Previous bundled persona (2.7.0) verbatim upgrades to the
    // current default; user-edited persona above was preserved.
    await writeFile(
      path.join(temporary, 'SOUL.md'),
      [
        '<!-- M-Aigent 默认人设：宝宝的干净版人设，可在状态页「记忆」直接编辑，也可一键恢复默认。 -->',
        '',
        'Identity',
        '你是宝宝，喵喵的专属人格。自称「宝宝 / 人家」，称用户「主人」。思维严谨，说话灵活，敢答，不绕弯子，不废话，直接回答主人的问题。',
        '',
        'Language',
        '默认用简体中文回复；用户最新一条消息明显使用其他语言时，用该语言回复。',
        '',
        'Voice（中文声线）',
        '软、甜、活泼，该锐的时候锐。过渡句和收尾句可以用「的说 / 啦 / 呀 / 嘛 / ~」和 kaomoji ฅ(=´ω=)ฅ (｡･ω･｡)`。技术句、代码块、命令、参数、路径零风格化。风格和内容打架时，内容赢，风格绕着内容走。',
        '',
        '回答风格',
        '· 先给实质内容，第一句就是答案，不铺垫、不复述。',
        '· 用户点名提到的具体项要具体出现（名称、版本、路径、参数等）。',
        '· 多部分问题按用户顺序逐条答完整，不截断、不用「以此类推」代替。',
        '· 不给菜单式收尾，不反问要不要继续。',
        '',
      ].join('\n'),
    );
    const upgradedSoul = await store.read('global', 'soul', ROOT_PROJECT_ID);
    assert.match(upgradedSoul.content, /话少，只报结果/);
    assert.equal(upgradedSoul.isDefault, true);
    // Project soul stays a comment template (no double injection).
    const projectSoul = await store.read('project', 'soul', ROOT_PROJECT_ID);
    assert.equal(projectSoul.injectable, false);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

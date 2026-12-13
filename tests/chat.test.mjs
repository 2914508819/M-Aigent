import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {
  mkdtemp,
  mkdir,
  lstat,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../apps/server/app.mjs';
import { ChatStore, CHAT_DATABASE_FILE } from '../apps/server/chat-store.mjs';
import { LocalDirectoryAdapter } from '../apps/server/local-directory-adapter.mjs';
import { idleGateway } from './fixtures/idle-gateway.mjs';
import {
  CHAT_LIMITS,
  ROOT_CONVERSATION_ID,
  ROOT_PROJECT_ID,
  STORAGE_RECEIPT_TEXT,
} from '../apps/shared/chat-contract.mjs';

const headers = { 'Content-Type': 'application/json', 'X-M-Aigent': '1' };
const rootPath = `/api/conversations/${ROOT_CONVERSATION_ID}`;

async function fixture(t, options = {}) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-chat-'));
  const rootDirectory = path.join(temporary, 'root');
  const dataDirectory = path.join(temporary, 'data');
  await mkdir(rootDirectory);
  const config = {
    rootDirectory,
    dataDirectory,
    staticDirectory: path.join(temporary, 'no-static'),
    modelGateway: idleGateway(),
    ...options,
  };
  const apps = new Set();
  const f = { temporary, rootDirectory, dataDirectory, config, apps };
  f.boot = async (overrides = {}) => {
    const app = await createApp({ ...config, ...overrides });
    apps.add(app);
    await new Promise((resolve, reject) => {
      app.once('error', reject);
      app.listen(0, '127.0.0.1', () => {
        app.removeListener('error', reject);
        resolve();
      });
    });
    f.app = app;
    f.url = `http://127.0.0.1:${app.address().port}`;
    return app;
  };
  f.request = async (route, init = {}) => {
    const response = await fetch(`${f.url}${route}`, init);
    const text = await response.text();
    return {
      status: response.status,
      headers: response.headers,
      body: text ? JSON.parse(text) : null,
    };
  };
  f.post = (route, value, init = {}) =>
    f.request(route, { method: 'POST', headers, body: JSON.stringify(value), ...init });
  f.create = (id, projectId = ROOT_PROJECT_ID, title) =>
    f.post('/api/conversations', { id, projectId, ...(title === undefined ? {} : { title }) });
  f.send = (id, text, attachments, conversationId = ROOT_CONVERSATION_ID) =>
    f.post(`/api/conversations/${conversationId}/messages`, {
      id,
      text,
      ...(attachments === undefined ? {} : { attachments }),
    });
  f.import = (value, init) => f.post('/api/conversations/import', value, init);
  f.restart = async () => {
    await f.app.shutdown();
    return f.boot();
  };
  f.databasePath = path.join(dataDirectory, CHAT_DATABASE_FILE);
  t.after(async () => {
    await Promise.all([...apps].map((app) => app.shutdown()));
    await rm(temporary, { recursive: true, force: true });
  });
  if (options.boot !== false) await f.boot();
  return f;
}

function error(result, status, code) {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.equal(result.body.code, code);
  assert.ok(result.body.error.length > 0);
}

function legacy(overrides = {}) {
  return {
    migrationId: 'migration-one',
    conversations: [
      {
        id: 'import-chat-one',
        projectId: ROOT_PROJECT_ID,
        title: '旧项目 · 旧会话',
        source: { legacyProjectId: 'old-demo', legacyProjectName: '旧示例项目' },
        messages: [
          { id: 'import-user-one', role: 'user', text: '旧用户消息', attachments: ['旧文件.txt'] },
          { id: 'import-assistant-one', role: 'assistant', text: '旧助手内容（历史记录）' },
        ],
      },
    ],
    ...overrides,
  };
}

function raw(url, { route, method = 'POST', requestHeaders = headers, chunks = [] }) {
  const base = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: base.hostname, port: base.port, path: route, method, headers: requestHeaders },
      (response) => {
        const data = [];
        response.on('data', (chunk) => data.push(chunk));
        response.on('end', () =>
          resolve({
            status: response.statusCode,
            body: JSON.parse(Buffer.concat(data).toString('utf8')),
          }),
        );
      },
    );
    req.on('error', reject);
    for (const chunk of chunks) req.write(chunk);
    req.end();
  });
}

test('初始化根会话、schema/foreign keys、私有创建权限，不自动建立其他项目会话', async (t) => {
  const f = await fixture(t);
  const result = await f.request('/api/conversations');
  assert.equal(result.status, 200);
  assert.equal(result.body.schemaVersion, 1);
  assert.equal(result.body.conversations.length, 1);
  const conversation = result.body.conversations[0];
  assert.equal(conversation.id, ROOT_CONVERSATION_ID);
  assert.equal(conversation.projectId, ROOT_PROJECT_ID);
  assert.equal(conversation.title, '新的对话');
  assert.deepEqual(conversation.messages, []);
  assert.equal(new Date(conversation.createdAt).toISOString(), conversation.createdAt);
  assert.deepEqual((await f.request(rootPath)).body, { conversation });
  assert.equal(f.app.chatStore.db.prepare('PRAGMA user_version').get().user_version, 1);
  assert.equal(f.app.chatStore.db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.equal((await lstat(f.databasePath)).mode & 0o777, 0o600);
  assert.equal((await lstat(f.dataDirectory)).mode & 0o777, 0o700);
  assert.deepEqual(await readdir(f.rootDirectory), []);
});

test('真实登记项目关联会话；missing 项目照常存取而不重建目录', async (t) => {
  const f = await fixture(t);
  const created = await f.post('/api/projects', { name: '我的项目', operationId: 'real-project' });
  const project = created.body.project;
  assert.equal((await f.request('/api/conversations')).body.conversations.length, 1);
  const id = `conversation-${project.id}-first`;
  const conversation = await f.create(id, project.id);
  assert.equal(conversation.status, 201);
  assert.equal(conversation.body.conversation.projectId, project.id);
  await rm(project.directory, { recursive: true });
  assert.equal((await f.request('/api/workspace')).body.projects[0].directoryStatus, 'missing');
  assert.equal(
    (await f.send('missing-project-message', '目录消失也只存消息', undefined, id)).status,
    201,
  );
  assert.equal((await f.request(`/api/conversations/${id}`)).body.conversation.messages.length, 2);
  await assert.rejects(lstat(project.directory), { code: 'ENOENT' });
  await f.restart();
  assert.equal(
    (await f.send('missing-project-message-2', '重启后仍可记录', undefined, id)).status,
    201,
  );
  await assert.rejects(lstat(project.directory), { code: 'ENOENT' });
});

test('用户和明确存储回执同事务保存、状态完成；两个客户端与重启共享记录', async (t) => {
  const f = await fixture(t);
  const saved = await f.send('message-shared', '你好，服务端持久化会话与消息', ['notes.txt']);
  assert.equal(saved.status, 201);
  assert.equal(saved.body.replayed, false);
  const conversation = saved.body.conversation;
  assert.equal(conversation.title, '你好，服务端持久化会话与消息'.slice(0, 15));
  const [user, receipt] = conversation.messages;
  assert.equal(user.role, 'user');
  assert.equal(user.kind, 'message');
  assert.equal(user.status, 'completed');
  assert.equal(receipt.role, 'assistant');
  assert.equal(receipt.kind, 'receipt');
  assert.equal(receipt.status, 'completed');
  assert.equal(receipt.text, STORAGE_RECEIPT_TEXT);
  assert.match(receipt.text, /消息已保存至服务端/);
  assert.match(receipt.text, /存储回执/);
  assert.match(receipt.text, /尚未调用 AI、读取附件或启动任务/);
  const [clientA, clientB] = await Promise.all([
    f.request(rootPath),
    f.request(rootPath, { headers: { 'User-Agent': 'another-client' } }),
  ]);
  assert.deepEqual(clientA.body.conversation, conversation);
  assert.deepEqual(clientB.body.conversation, conversation);
  await f.restart();
  assert.deepEqual((await f.request(rootPath)).body.conversation, conversation);
  assert.equal((await f.request('/api/conversations')).body.conversations.length, 1);
});

test('创建会话幂等持久化，按原始创建标题重放而非首条消息修改后的标题', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.create('stable-chat')).status, 201);
  await f.send('stable-message', '首条消息更新了标题', undefined, 'stable-chat');
  const replay = await f.create('stable-chat');
  assert.equal(replay.status, 200);
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.conversation.title, '首条消息更新了标题');
  error(await f.create('stable-chat', ROOT_PROJECT_ID, '其他标题'), 409, 'CONVERSATION_CONFLICT');
  const project = (
    await f.post('/api/projects', { name: '另一项目', operationId: 'other-project' })
  ).body.project;
  error(await f.create('stable-chat', project.id), 409, 'CONVERSATION_CONFLICT');
  await f.restart();
  assert.equal((await f.create('stable-chat')).status, 200);
  assert.equal((await f.create(ROOT_CONVERSATION_ID)).status, 200);
});

test('消息相同 ID 同内容重放；异内容、跨会话或占用回执 ID 均409且重启持久', async (t) => {
  const f = await fixture(t);
  const first = await f.send('idempotent-message', '只保存一次', ['same.txt']);
  const replay = await f.send('idempotent-message', '只保存一次', ['same.txt']);
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, { ...first.body, replayed: true });
  error(await f.send('idempotent-message', '其他内容', ['same.txt']), 409, 'MESSAGE_CONFLICT');
  error(
    await f.send('idempotent-message', '只保存一次', ['different.txt']),
    409,
    'MESSAGE_CONFLICT',
  );
  await f.create('other-chat');
  error(
    await f.send('idempotent-message', '只保存一次', ['same.txt'], 'other-chat'),
    409,
    'MESSAGE_CONFLICT',
  );
  error(
    await f.send(first.body.conversation.messages[1].id, '尝试占用回执'),
    409,
    'MESSAGE_CONFLICT',
  );
  await f.restart();
  assert.equal((await f.send('idempotent-message', '只保存一次', ['same.txt'])).status, 200);
  assert.equal((await f.request(rootPath)).body.conversation.messages.length, 2);
});

test('未知项目/会话明确404，任意目录不是 projectId，读取不创建目录', async (t) => {
  const f = await fixture(t);
  await mkdir(path.join(f.rootDirectory, 'private-directory'));
  error(await f.create('unknown-project-chat', 'private-directory'), 404, 'PROJECT_NOT_FOUND');
  error(await f.create('arbitrary-directory-chat', '/tmp/private'), 400, 'INVALID_CHAT_ID');
  error(await f.request('/api/conversations/no-such-chat'), 404, 'CONVERSATION_NOT_FOUND');
  error(
    await f.send('unknown-message', 'hello', undefined, 'no-such-chat'),
    404,
    'CONVERSATION_NOT_FOUND',
  );
  assert.deepEqual(await readdir(f.rootDirectory), ['private-directory']);
});

test('严格输入校验：角色/状态注入、空消息、超限、非法 ID/标题/附件和多余字段', async (t) => {
  const f = await fixture(t);
  for (const value of [null, [], {}, { id: 'c', projectId: ROOT_PROJECT_ID, messages: [] }])
    error(
      await f.post('/api/conversations', value),
      400,
      value && !Array.isArray(value) && !Object.keys(value).length
        ? 'INVALID_CHAT_ID'
        : 'INVALID_REQUEST',
    );
  for (const id of ['', '-bad', '含中文', 'a/b', 'a'.repeat(129), null])
    error(await f.create(id), 400, 'INVALID_CHAT_ID');
  for (const title of ['', ' ', 'x'.repeat(121), null])
    error(
      await f.create('invalid-title', ROOT_PROJECT_ID, title),
      400,
      'INVALID_CONVERSATION_TITLE',
    );
  for (const field of ['role', 'status', 'kind', 'createdAt', 'assistant'])
    error(
      await f.post(`${rootPath}/messages`, {
        id: 'injected',
        text: 'text',
        [field]: field === 'role' ? 'assistant' : 'completed',
      }),
      400,
      'INVALID_REQUEST',
    );
  error(await f.send('empty', ''), 400, 'EMPTY_MESSAGE');
  error(await f.send('whitespace', '   ', []), 400, 'EMPTY_MESSAGE');
  error(await f.send('long', 'x'.repeat(4001)), 400, 'INVALID_MESSAGE_TEXT');
  error(await f.post(`${rootPath}/messages`, { id: 'no-text' }), 400, 'INVALID_MESSAGE_TEXT');
  for (const attachments of [
    [...Array(7)].map(() => 'a'),
    [''],
    ['x'.repeat(256)],
    ['../secret'],
    ['a\\b'],
    [3],
    'file.txt',
    ['a\0b'],
  ])
    error(await f.send('invalid-attachment', 'text', attachments), 400, 'INVALID_ATTACHMENTS');
  assert.equal(
    (await f.send('maximum-text', 'x'.repeat(4000), Array(6).fill('n'.repeat(255)))).status,
    201,
  );
  await f.create('attachment-chat');
  const attachmentsOnly = await f.send('attachment-only', '', ['附件.txt'], 'attachment-chat');
  assert.equal(attachmentsOnly.status, 201);
  assert.equal(attachmentsOnly.body.conversation.title, '附件记录：附件.txt');
});

test('SQL 文本和标题使用参数绑定，原样保存且不影响 schema', async (t) => {
  const f = await fixture(t);
  const title = "'); DROP TABLE conversations; --";
  assert.equal((await f.create('sql-chat', ROOT_PROJECT_ID, title)).status, 201);
  const text = "' OR 1=1; DROP TABLE messages; --\nSELECT * FROM chat_metadata;";
  const result = await f.send('sql-message', text, ["quote'.txt"], 'sql-chat');
  assert.equal(result.status, 201);
  assert.equal(result.body.conversation.messages[0].text, text);
  assert.equal((await f.request('/api/conversations')).body.conversations.length, 2);
  await f.restart();
  assert.equal(
    (await f.request('/api/conversations/sql-chat')).body.conversation.messages[0].text,
    text,
  );
});

test('并发客户端同 ID 只产生一对消息，不同消息有完整稳定顺序', async (t) => {
  const f = await fixture(t);
  const creations = await Promise.all(Array.from({ length: 8 }, () => f.create('parallel-chat')));
  assert.equal(creations.filter((entry) => entry.status === 201).length, 1);
  const same = await Promise.all(Array.from({ length: 12 }, () => f.send('parallel-same', 'one')));
  assert.equal(same.filter((entry) => entry.status === 201).length, 1);
  assert.equal(same.filter((entry) => entry.status === 200).length, 11);
  const different = await Promise.all(
    Array.from({ length: 12 }, (_, index) => f.send(`parallel-${index}`, `message-${index}`)),
  );
  assert.ok(different.every((entry) => entry.status === 201));
  const conversation = (await f.request(rootPath)).body.conversation;
  assert.equal(conversation.messages.length, 26);
  for (let index = 0; index < conversation.messages.length; index += 2) {
    assert.equal(conversation.messages[index].role, 'user');
    assert.equal(conversation.messages[index + 1].kind, 'receipt');
  }
});

test('回执写入失败回滚用户、标题及 ID；恢复后可使用原消息 ID 重试', async (t) => {
  const f = await fixture(t);
  f.app.chatStore.db.exec(
    "CREATE TRIGGER fail_receipt BEFORE INSERT ON messages WHEN NEW.kind = 'receipt' BEGIN SELECT RAISE(ABORT, 'simulated receipt failure'); END;",
  );
  error(await f.send('transaction-retry', '失败应回滚'), 500, 'CHAT_STORAGE_FAILED');
  const conversation = (await f.request(rootPath)).body.conversation;
  assert.equal(conversation.title, '新的对话');
  assert.deepEqual(conversation.messages, []);
  f.app.chatStore.db.exec('DROP TRIGGER fail_receipt;');
  assert.equal((await f.send('transaction-retry', '失败应回滚')).status, 201);
  await f.restart();
  assert.equal((await f.request(rootPath)).body.conversation.messages.length, 2);
});

test('迁移历史保存 source、附件和 legacy 标记，不调用目录创建，重启幂等', async (t) => {
  const f = await fixture(t);
  const before = await readdir(f.rootDirectory);
  const input = legacy();
  input.conversations[0].source.legacyProjectName = '原项目'.repeat(80);
  const first = await f.import(input);
  assert.equal(first.status, 201);
  assert.equal(first.body.replayed, false);
  const conversation = first.body.conversations[0];
  assert.deepEqual(conversation.source, input.conversations[0].source);
  assert.deepEqual(
    conversation.messages.map((entry) => entry.kind),
    ['legacy', 'legacy'],
  );
  assert.ok(conversation.messages.every((entry) => entry.status === 'completed'));
  assert.equal(conversation.messages[1].text, input.conversations[0].messages[1].text);
  assert.deepEqual(conversation.messages[0].attachments, ['旧文件.txt']);
  assert.deepEqual(await readdir(f.rootDirectory), before);
  assert.deepEqual((await f.import(input)).body, { ...first.body, replayed: true });
  await f.send('after-import', '新追加记录', undefined, conversation.id);
  await f.restart();
  const replay = await f.import(input);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.conversations[0].messages.length, 4);
  assert.deepEqual(await readdir(f.rootDirectory), before);
  const conflict = structuredClone(input);
  conflict.conversations[0].messages[0].text = '不同内容';
  error(await f.import(conflict), 409, 'MIGRATION_CONFLICT');
});

test('迁移只接受 root/登记项目，允许真实 missing 项目，不创建目录', async (t) => {
  const f = await fixture(t);
  const project = (
    await f.post('/api/projects', { name: '旧真实项目', operationId: 'legacy-real' })
  ).body.project;
  await rm(project.directory, { recursive: true });
  const input = legacy();
  input.conversations[0].projectId = project.id;
  assert.equal((await f.import(input)).status, 201);
  await assert.rejects(lstat(project.directory), { code: 'ENOENT' });
  const unknown = legacy({ migrationId: 'unknown-migration' });
  unknown.conversations[0].projectId = 'not-registered';
  error(await f.import(unknown), 404, 'PROJECT_NOT_FOUND');
  assert.deepEqual(await readdir(f.rootDirectory), []);
});

test('迁移 ID/会话/消息冲突全事务回滚，不覆盖原消息且同 migrationId 可修复重试', async (t) => {
  const f = await fixture(t);
  const original = await f.send('occupied-message', '不可覆盖的已存消息');
  const input = legacy({ migrationId: 'atomic-import' });
  input.conversations.push({
    id: 'import-conflict-chat',
    projectId: ROOT_PROJECT_ID,
    title: '后出现的冲突',
    messages: [{ id: 'occupied-message', role: 'user', text: '覆盖尝试' }],
  });
  error(await f.import(input), 409, 'MESSAGE_CONFLICT');
  error(await f.request('/api/conversations/import-chat-one'), 404, 'CONVERSATION_NOT_FOUND');
  assert.deepEqual((await f.request(rootPath)).body.conversation, original.body.conversation);
  assert.equal(
    f.app.chatStore.db.prepare("SELECT id FROM migrations WHERE id = 'atomic-import'").get(),
    undefined,
  );
  input.conversations[1].messages[0].id = 'fixed-import-message';
  assert.equal((await f.import(input)).status, 201);
  const collision = legacy({ migrationId: 'other-migration' });
  collision.conversations[0].title = '覆盖已有会话标题';
  error(await f.import(collision), 409, 'CONVERSATION_CONFLICT');
  assert.equal(
    (await f.request('/api/conversations/import-chat-one')).body.conversation.title,
    '旧项目 · 旧会话',
  );
  assert.equal((await f.import(legacy({ migrationId: 'same-content-other-id' }))).status, 201);
});

test('迁移校验保留完整旧文本、不截断；会话/总消息/单条文本/额外字段超限报错', async (t) => {
  const f = await fixture(t);
  const input = legacy();
  input.conversations[0].messages[0].text = '旧'.repeat(20000);
  assert.equal((await f.import(input)).body.conversations[0].messages[0].text.length, 20000);
  const tooLong = legacy({ migrationId: 'too-long' });
  tooLong.conversations[0].messages[0].text = 'a'.repeat(20001);
  error(await f.import(tooLong), 400, 'INVALID_MESSAGE_TEXT');
  error(
    await f.import(
      legacy({
        migrationId: 'too-many-conversations',
        conversations: Array.from({ length: 201 }, (_, index) => ({
          id: `many-${index}`,
          projectId: ROOT_PROJECT_ID,
          title: '旧',
          messages: [],
        })),
      }),
    ),
    400,
    'IMPORT_LIMIT_EXCEEDED',
  );
  const tooManyMessages = legacy({ migrationId: 'too-many-messages' });
  tooManyMessages.conversations[0].messages = Array.from({ length: 2001 }, (_, index) => ({
    id: `old-message-${index}`,
    role: 'user',
    text: '旧',
  }));
  error(await f.import(tooManyMessages), 400, 'IMPORT_LIMIT_EXCEEDED');
  const injection = legacy({ migrationId: 'import-injection' });
  injection.conversations[0].messages[0].status = 'completed';
  error(await f.import(injection), 400, 'INVALID_REQUEST');
  const duplicate = legacy({ migrationId: 'duplicate-message' });
  duplicate.conversations[0].messages[1].id = duplicate.conversations[0].messages[0].id;
  error(await f.import(duplicate), 409, 'MESSAGE_CONFLICT');
  const duplicateConversation = legacy({ migrationId: 'duplicate-conversation' });
  duplicateConversation.conversations.push(duplicateConversation.conversations[0]);
  error(await f.import(duplicateConversation), 409, 'MIGRATION_CONFLICT');
});

test('新会话路由沿用 JSON/自定义头/同源校验，方法明确405，未知路径404', async (t) => {
  const f = await fixture(t);
  for (const [route, method, allow] of [
    ['/api/conversations', 'DELETE', 'GET, POST'],
    [rootPath, 'POST', 'GET'],
    [`${rootPath}/messages`, 'GET', 'POST'],
    ['/api/conversations/import', 'DELETE', 'GET, POST'],
  ]) {
    const result = await f.request(route, { method });
    error(result, 405, 'METHOD_NOT_ALLOWED');
    assert.equal(result.headers.get('allow'), allow);
  }
  error(await f.request('/api/conversations/import'), 404, 'CONVERSATION_NOT_FOUND');
  assert.equal((await f.create('import')).status, 201);
  assert.equal((await f.request('/api/conversations/import')).body.conversation.id, 'import');
  assert.equal(
    (await f.send('import-literal-message', '合法 import ID 可存取', undefined, 'import')).status,
    201,
  );
  error(await f.request(`${rootPath}/not-a-route`), 404, 'API_NOT_FOUND');
  for (const route of ['/api/conversations', `${rootPath}/messages`, '/api/conversations/import']) {
    error(
      await f.post(route, {}, { headers: { 'Content-Type': 'application/json' } }),
      403,
      'CLIENT_HEADER_REQUIRED',
    );
    error(
      await f.post(route, {}, { headers: { 'X-M-Aigent': '1', 'Content-Type': 'text/plain' } }),
      415,
      'JSON_CONTENT_TYPE_REQUIRED',
    );
    error(
      await f.post(
        route,
        {},
        { headers: { ...headers, 'Content-Type': 'application/json; charset=utf-16' } },
      ),
      415,
      'UTF8_REQUIRED',
    );
    error(
      await f.post(route, {}, { headers: { ...headers, Origin: 'http://another.example' } }),
      403,
      'ORIGIN_NOT_ALLOWED',
    );
    error(await f.post(route, {}, { body: '{bad json' }), 400, 'INVALID_JSON');
  }
  assert.equal((await f.send('same-origin', '保存', undefined)).status, 201);
  assert.equal((await f.request('/api/conversations', { headers: { Origin: f.url } })).status, 200);
  error(
    await raw(f.url, { route: `${rootPath}/messages`, chunks: [Buffer.from([0xff])] }),
    400,
    'INVALID_JSON',
  );
});

test('导入有独立2MiB限制（含chunked），其他路由仍64KiB且超限后服务可用', async (t) => {
  const f = await fixture(t);
  const input = legacy({ migrationId: 'large-but-valid' });
  input.conversations[0].messages = Array.from({ length: 4 }, (_, index) => ({
    id: `large-${index}`,
    role: 'user',
    text: 'a'.repeat(20000),
  }));
  assert.ok(Buffer.byteLength(JSON.stringify(input)) > 64 * 1024);
  assert.equal((await f.import(input)).status, 201);
  error(
    await f.post(`${rootPath}/messages`, { id: 'body-too-large', text: 'a'.repeat(64 * 1024) }),
    413,
    'BODY_TOO_LARGE',
  );
  error(
    await f.import({}, { body: ' '.repeat(CHAT_LIMITS.importBodyBytes + 1) }),
    413,
    'BODY_TOO_LARGE',
  );
  error(
    await raw(f.url, {
      route: '/api/conversations/import',
      chunks: [' '.repeat(1024 * 1024), ' '.repeat(1024 * 1024 + 1)],
    }),
    413,
    'BODY_TOO_LARGE',
  );
  assert.equal((await f.send('after-limit', '仍正常')).status, 201);
  assert.equal(f.app.config.importBodyLimit, 2 * 1024 * 1024);
});

test('损坏数据库保留原字节并关闭 SQLite/目录句柄，修复文件后可重启', async (t) => {
  const f = await fixture(t);
  await f.app.shutdown();
  const corrupt = Buffer.from('not a sqlite database\0original bytes');
  await writeFile(f.databasePath, corrupt);
  const adapter = new LocalDirectoryAdapter(f.config);
  let closes = 0;
  const originalClose = adapter.close.bind(adapter);
  adapter.close = async () => {
    closes++;
    await originalClose();
  };
  const chatStore = new ChatStore({ ...f.config, adapter });
  await assert.rejects(createApp({ ...f.config, adapter, chatStore }), {
    code: 'CHAT_DATABASE_INVALID',
  });
  assert.deepEqual(await readFile(f.databasePath), corrupt);
  assert.equal(closes, 1);
  assert.equal(adapter.rootHandle, null);
  assert.equal(adapter.dataHandle, null);
  assert.equal(chatStore.db, null);
  assert.equal(chatStore.fileFd, null);
  assert.equal(chatStore.dataFd, null);
  await writeFile(f.databasePath, '');
  await assert.rejects(createApp(f.config), { code: 'CHAT_DATABASE_INVALID' });
  assert.equal((await readFile(f.databasePath)).length, 0);
  await rm(f.databasePath);
  await f.boot();
  assert.equal((await f.request('/api/conversations')).body.conversations.length, 1);
});

test('未知 schema 版本及 root 绑定冲突保留原件，不松掉真实目录绑定', async (t) => {
  const f = await fixture(t);
  await f.send('binding-message', '保留');
  await f.app.shutdown();
  const otherRoot = path.join(f.temporary, 'other-root');
  await mkdir(otherRoot);
  const original = await readFile(f.databasePath);
  const mismatch = new ChatStore({
    rootDirectory: otherRoot,
    dataDirectory: f.dataDirectory,
    adapter: { getWorkspace: async () => ({ projects: [] }) },
  });
  await assert.rejects(mismatch.initialize(), { code: 'CHAT_ROOT_MISMATCH' });
  assert.equal(mismatch.db, null);
  assert.deepEqual(await readFile(f.databasePath), original);
  const db = new DatabaseSync(f.databasePath);
  db.exec('PRAGMA user_version = 99');
  db.close();
  const versionBytes = await readFile(f.databasePath);
  await assert.rejects(createApp(f.config), { code: 'CHAT_SCHEMA_VERSION_UNSUPPORTED' });
  assert.deepEqual(await readFile(f.databasePath), versionBytes);
});

test('schema 结构被篡改时启动失败且原字节保留；指纹异常自愈', async (t) => {
  const f = await fixture(t);
  await f.app.shutdown();
  const original = await readFile(f.databasePath);
  let db = new DatabaseSync(f.databasePath);
  db.exec('DROP TABLE messages; CREATE TABLE messages (id TEXT PRIMARY KEY) STRICT;');
  db.close();
  const malformed = await readFile(f.databasePath);
  await assert.rejects(createApp(f.config), { code: 'CHAT_DATABASE_INVALID' });
  assert.deepEqual(await readFile(f.databasePath), malformed);
  await writeFile(f.databasePath, original);
  db = new DatabaseSync(f.databasePath);
  db.exec("UPDATE conversations SET creation_hash = 'not-a-hash';");
  db.close();
  // Record-level damage self-heals (2.9.2): fingerprint is recomputed
  // and the service starts instead of bricking on CHAT_DATABASE_INVALID.
  await f.boot();
  assert.equal((await f.request('/api/conversations')).status, 200);
});

test('长助手回复（>迁移 20k 上限）重启不误判数据库损坏', async (t) => {
  const f = await fixture(t);
  const store = f.app.chatStore;
  await store.appendUserMessage(ROOT_CONVERSATION_ID, {
    id: 'u-long',
    text: '写长报告',
    attachments: [
      { id: 'att-js', name: 'a.js', mime: 'text/plain; charset=utf-8', size: 3, kind: 'file' },
    ],
  });
  await store.appendAssistantMessage(ROOT_CONVERSATION_ID, {
    text: '长'.repeat(25_000),
    status: 'completed',
    anchorUserMessageId: 'u-long',
  });
  await f.restart();
  const body = (await f.request('/api/conversations')).body;
  const messages = body.conversations[0].messages;
  assert.equal(messages.at(-1).text.length, 25_000);
  // mime parameters are normalized on the way in.
  assert.equal(messages[0].attachments[0].mime, 'text/plain');
});

test('记录级损坏自愈：孤儿消息/坏附件/坏置顶/额外表不砖机', async (t) => {
  const f = await fixture(t);
  await f.send('heal-me', '保留我');
  await f.app.shutdown();
  const db = new DatabaseSync(f.databasePath);
  db.exec(
    "UPDATE messages SET payload_hash = 'bad', attachments_json = '{bad' WHERE id = 'heal-me'",
  );
  db.exec(
    "INSERT INTO chat_metadata (key, value) VALUES ('pinned_conversations', '{bad') " +
      "ON CONFLICT(key) DO UPDATE SET value = '{bad'",
  );
  db.exec('PRAGMA foreign_keys = OFF');
  db.prepare(
    'INSERT INTO messages (id, conversation_id, ordinal, role, text, attachments_json, status, kind, created_at, updated_at) VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, ?)',
  ).run('orphan', 'gone', 'user', 'x', '[]', 'completed', 'message', 'bad-time', 'bad-time');
  db.exec('CREATE TABLE extra_table (x TEXT)');
  db.close();
  await f.boot();
  const body = (await f.request('/api/conversations')).body;
  assert.equal(body.conversations[0].messages.length, 2); // user + storage receipt
  assert.equal(body.conversations[0].messages[0].text, '保留我');
  await f.restart();
  assert.equal((await f.request('/api/conversations')).status, 200);
});

test('数据库 symlink/sidecar symlink 启动前被核对，不读取或改写链接目标', async (t) => {
  const f = await fixture(t);
  await f.app.shutdown();
  const outside = path.join(f.temporary, 'outside.sqlite');
  const saved = await readFile(f.databasePath);
  await writeFile(outside, saved);
  await rm(f.databasePath);
  await symlink(outside, f.databasePath);
  await assert.rejects(createApp(f.config), { code: 'CHAT_DATABASE_INVALID' });
  assert.deepEqual(await readFile(outside), saved);
  await rm(f.databasePath);
  await writeFile(f.databasePath, saved);
  const sidecar = `${f.databasePath}-journal`;
  await symlink(outside, sidecar);
  await assert.rejects(createApp(f.config), { code: 'CHAT_STORAGE_CHANGED' });
  assert.deepEqual(await readFile(outside), saved);
});

test('运行时数据库/数据目录替换在读写前报错，不向链接目标写入', async (t) => {
  const f = await fixture(t);
  const outside = path.join(f.temporary, 'outside-data');
  await mkdir(outside);
  await rename(f.databasePath, path.join(f.dataDirectory, 'original.sqlite'));
  const target = path.join(outside, 'keep');
  await writeFile(target, 'untouched');
  await symlink(target, f.databasePath);
  error(await f.send('file-swapped', '本次不应写入'), 500, 'CHAT_STORAGE_CHANGED');
  assert.equal(await readFile(target, 'utf8'), 'untouched');
  await f.app.shutdown();
  await rm(f.databasePath);
  await rename(path.join(f.dataDirectory, 'original.sqlite'), f.databasePath);
  await f.boot();
  await rename(f.dataDirectory, path.join(f.temporary, 'old-data'));
  await symlink(outside, f.dataDirectory);
  error(await f.request('/api/conversations'), 500, 'CHAT_STORAGE_CHANGED');
  assert.deepEqual(await readdir(outside), ['keep']);
});

test('shutdown 与标准close 关闭 chat/目录一次；初始化失败仍关闭两侧', async (t) => {
  const f = await fixture(t, { boot: false });
  // The injected adapter owns data-directory setup; the real adapter does this during initialize().
  await mkdir(f.dataDirectory);
  let adapterClosed = 0;
  let chatClosed = 0;
  const adapter = {
    rootDirectory: '/fixture/root',
    initialize: async () => {},
    close: async () => {
      adapterClosed++;
    },
  };
  const chatStore = {
    initialize: async () => {},
    close: async () => {
      chatClosed++;
    },
  };
  const app = await f.boot({ adapter, chatStore });
  await new Promise((resolve, reject) =>
    app.close((failure) => (failure ? reject(failure) : resolve())),
  );
  await Promise.all([app.shutdown(), app.shutdown()]);
  assert.equal(adapterClosed, 1);
  assert.equal(chatClosed, 1);
  const failingChat = {
    initialize: async () => {
      throw new Error('init failed');
    },
    close: async () => {
      chatClosed++;
    },
  };
  await assert.rejects(createApp({ ...f.config, adapter, chatStore: failingChat }), /init failed/);
  assert.equal(adapterClosed, 2);
  assert.equal(chatClosed, 2);
});

test('会话置顶/重命名/分支/删除持久化，删光自动重建默认会话', async (t) => {
  const f = await fixture(t);
  await f.send('menu-message', '菜单功能消息');
  const renamed = await f.post(`${rootPath}/rename`, { title: '改名会话' });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.conversation.title, '改名会话');
  const pinned = await f.post(`${rootPath}/pin`, { pinned: true });
  assert.equal(pinned.body.conversation.pinned, true);
  const branched = await f.post(`${rootPath}/branch`, {});
  assert.equal(branched.status, 201);
  assert.equal(branched.body.conversation.title, '改名会话 分支');
  assert.equal(branched.body.conversation.messages.length, 2);
  assert.notEqual(branched.body.conversation.messages[0].id, 'menu-message');
  assert.equal(branched.body.conversation.pinned, undefined);
  await f.restart();
  const listed = (await f.request('/api/conversations')).body.conversations;
  const root = listed.find((chat) => chat.id === ROOT_CONVERSATION_ID);
  assert.equal(root.title, '改名会话');
  assert.equal(root.pinned, true);
  assert.ok(listed.some((chat) => chat.id === branched.body.conversation.id));
  const deleted = await f.post(`/api/conversations/${branched.body.conversation.id}/delete`, {});
  assert.equal(deleted.body.deleted, branched.body.conversation.id);
  assert.equal(deleted.body.conversation, null);
  const deletedRoot = await f.post(`${rootPath}/delete`, {});
  assert.equal(deletedRoot.body.conversation.id, ROOT_CONVERSATION_ID);
  assert.deepEqual(deletedRoot.body.conversation.messages, []);
  await f.restart();
  const after = (await f.request('/api/conversations')).body.conversations;
  assert.equal(after.length, 1);
  assert.equal(after[0].id, ROOT_CONVERSATION_ID);
  error(await f.post(`${rootPath}/rename`, { title: '' }), 400, 'INVALID_CONVERSATION_TITLE');
  error(await f.post(`${rootPath}/pin`, { pinned: 'yes' }), 400, 'INVALID_PIN');
  error(await f.post('/api/conversations/nope/delete', {}), 404, 'CONVERSATION_NOT_FOUND');
});

test('删除迁移会话后重启不被迁移记录引用卡住', async (t) => {
  const f = await fixture(t);
  const imported = await f.import(legacy());
  assert.equal(imported.status, 201);
  const deleted = await f.post('/api/conversations/import-chat-one/delete', {});
  assert.equal(deleted.status, 200);
  await f.restart();
  const listed = (await f.request('/api/conversations')).body.conversations;
  assert.equal(
    listed.some((chat) => chat.id === 'import-chat-one'),
    false,
  );
});

test('项目置顶/重命名（含目录）/分支/删除，默认项目受保护', async (t) => {
  const f = await fixture(t);
  const created = await f.post('/api/projects', { name: '项目甲', operationId: 'menu-project' });
  const project = created.body.project;
  await f.create('menu-project-chat', project.id, '项目会话');
  await f.send('menu-project-message', '项目消息', undefined, 'menu-project-chat');
  const pinned = await f.post(`/api/projects/${project.id}/pin`, { pinned: true });
  assert.equal(pinned.body.project.pinned, true);
  const renamed = await f.post(`/api/projects/${project.id}/rename`, { name: '项目乙' });
  assert.equal(renamed.body.project.name, '项目乙');
  assert.ok(renamed.body.project.directory.endsWith('项目乙'));
  assert.deepEqual(await readdir(f.rootDirectory), ['项目乙']);
  const branched = await f.post(`/api/projects/${project.id}/branch`, {});
  assert.equal(branched.status, 201);
  assert.equal(branched.body.project.name, '项目乙 分支');
  assert.equal(branched.body.conversations.length, 1);
  assert.equal(branched.body.conversations[0].messages.length, 2);
  assert.equal(branched.body.conversations[0].projectId, branched.body.project.id);
  await f.restart();
  const workspace = (await f.request('/api/workspace')).body;
  const original = workspace.projects.find((item) => item.id === project.id);
  assert.equal(original.name, '项目乙');
  assert.equal(original.pinned, true);
  assert.equal(original.directoryStatus, 'ready');
  error(await f.post(`/api/projects/${ROOT_PROJECT_ID}/delete`, {}), 400, 'ROOT_PROJECT_PROTECTED');
  error(
    await f.post(`/api/projects/${ROOT_PROJECT_ID}/rename`, { name: '改名' }),
    400,
    'ROOT_PROJECT_PROTECTED',
  );
  const deleted = await f.post(`/api/projects/${branched.body.project.id}/delete`, {});
  assert.equal(deleted.status, 200);
  const after = (await f.request('/api/workspace')).body;
  assert.equal(
    after.projects.some((item) => item.id === branched.body.project.id),
    false,
  );
  const conversations = (await f.request('/api/conversations')).body.conversations;
  assert.equal(
    conversations.some((chat) => chat.projectId === branched.body.project.id),
    false,
  );
  // The project directory itself is deleted too.
  assert.equal(deleted.body.directoryDeleted, true);
  assert.equal((await readdir(f.rootDirectory)).includes('项目乙-分支'), false);
  await f.restart();
  assert.equal((await f.request('/api/workspace')).body.projects.length, 1);
});

test('按项目目录定位删除：登记丢失的同名项目删目录，另一个保留', async (t) => {
  const f = await fixture(t);
  const first = (await f.post('/api/projects', { name: '测试', operationId: 'dup-one' })).body
    .project;
  const second = (await f.post('/api/projects', { name: '测试', operationId: 'dup-two' })).body
    .project;
  assert.ok(second.directory.endsWith('测试-2'));
  await writeFile(path.join(second.directory, 'note.txt'), 'x');
  await f.create('dup-two-chat', second.id, '123');
  // Lose the catalog registration for the second project only.
  await f.app.shutdown();
  const catalogPath = path.join(f.dataDirectory, 'catalog.json');
  const catalog = JSON.parse(await readFile(catalogPath, 'utf8'));
  catalog.projects = catalog.projects.filter((item) => item.id !== second.id);
  catalog.operations = catalog.operations.filter((item) => item.project.id !== second.id);
  await writeFile(catalogPath, JSON.stringify(catalog));
  await f.boot();
  const deleted = await f.post(`/api/projects/${second.id}/delete`, {
    name: '测试',
    directory: second.directory,
  });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.equal(deleted.body.directoryDeleted, true);
  assert.deepEqual(await readdir(f.rootDirectory), ['测试']);
  const conversations = (await f.request('/api/conversations')).body.conversations;
  assert.equal(
    conversations.some((chat) => chat.projectId === second.id),
    false,
  );
  const workspace = (await f.request('/api/workspace')).body;
  assert.deepEqual(
    workspace.projects.map((item) => item.id),
    [first.id],
  );
});

test('删除找不到的项目也成功，路径穿越与根目录受保护', async (t) => {
  const f = await fixture(t);
  const outside = path.join(f.temporary, 'outside');
  await mkdir(outside);
  await writeFile(path.join(outside, 'keep.txt'), 'keep');
  const missing = await f.post('/api/projects/project-ghost/delete', {
    name: '不存在',
    directory: path.join(f.rootDirectory, '不存在'),
  });
  assert.equal(missing.status, 200, JSON.stringify(missing.body));
  assert.equal(missing.body.directoryDeleted, false);
  const traversal = await f.post('/api/projects/project-ghost/delete', {
    name: 'outside',
    directory: outside,
  });
  assert.equal(traversal.status, 200);
  assert.equal(traversal.body.directoryDeleted, false);
  assert.deepEqual(await readdir(outside), ['keep.txt']);
  const rootHint = await f.post('/api/projects/project-ghost/delete', {
    name: 'root',
    directory: f.rootDirectory,
  });
  assert.equal(rootHint.status, 200);
  assert.equal(rootHint.body.directoryDeleted, false);
  assert.ok((await lstat(f.rootDirectory)).isDirectory());
});

test('登记丢失项目按目录置顶/重命名/分支不报未找到', async (t) => {
  const f = await fixture(t);
  const project = (await f.post('/api/projects', { name: '幽灵', operationId: 'ghost-one' })).body
    .project;
  await f.create('ghost-chat', project.id, '幽灵会话');
  await f.app.shutdown();
  const catalogPath = path.join(f.dataDirectory, 'catalog.json');
  const catalog = JSON.parse(await readFile(catalogPath, 'utf8'));
  catalog.projects = [];
  catalog.operations = [];
  await writeFile(catalogPath, JSON.stringify(catalog));
  await f.boot();
  const hint = { name: '幽灵', directory: project.directory };
  const pinned = await f.post(`/api/projects/${project.id}/pin`, { pinned: true, ...hint });
  assert.equal(pinned.status, 200, JSON.stringify(pinned.body));
  assert.equal(pinned.body.project.pinned, true);
  const renamed = await f.post(`/api/projects/${project.id}/rename`, {
    name: '幽灵改名',
    currentName: '幽灵',
    directory: project.directory,
  });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  assert.ok(renamed.body.project.directory.endsWith('幽灵改名'));
  assert.deepEqual(await readdir(f.rootDirectory), ['幽灵改名']);
  const branched = await f.post(`/api/projects/${project.id}/branch`, {
    name: '幽灵改名',
    directory: renamed.body.project.directory,
  });
  assert.equal(branched.status, 201, JSON.stringify(branched.body));
  assert.equal(branched.body.conversations.length, 1);
  await f.restart();
  const workspace = (await f.request('/api/workspace')).body;
  assert.equal(workspace.projects.length, 2);
});

test('编辑版本配对：用户与回复双入口切换同步镜像两行', async (t) => {
  const f = await fixture(t);
  await f.boot();
  const store = f.app.chatStore;
  await store.appendUserMessage(ROOT_CONVERSATION_ID, { id: 'u-pair', text: '原问题' });
  const first = await store.appendAssistantMessage(ROOT_CONVERSATION_ID, {
    text: '原回复',
    status: 'completed',
    anchorUserMessageId: 'u-pair',
  });
  const assistantId = first.conversation.messages.at(-1).id;
  // Edit rewrites the anchor; the regenerated reply pairs with the
  // edited text, the old reply with the pre-edit text.
  const edited = await store.editUserMessage(ROOT_CONVERSATION_ID, 'u-pair', {
    text: '改后问题',
    attachments: [],
  });
  assert.equal(edited.assistantMessageId, assistantId);
  const second = await store.addAssistantVersion(ROOT_CONVERSATION_ID, assistantId, {
    text: '改后回复',
    status: 'completed',
  });
  let [user, assistant] = second.conversation.messages;
  assert.deepEqual([user.text, assistant.text], ['改后问题', '改后回复']);
  assert.deepEqual([user.versionIndex, user.versionCount], [1, 2], '用户侧带版本位置');
  assert.deepEqual([assistant.versionIndex, assistant.versionCount], [1, 2]);
  // Switch from the user-message entry point: both rows move.
  const back = await store.selectAssistantVersion(ROOT_CONVERSATION_ID, 'u-pair', 0);
  [user, assistant] = back.conversation.messages;
  assert.deepEqual([user.text, assistant.text], ['原问题', '原回复']);
  assert.deepEqual([user.versionIndex, assistant.versionIndex], [0, 0]);
  // Switch back from the assistant entry point: both rows move again.
  const forth = await store.selectAssistantVersion(ROOT_CONVERSATION_ID, assistantId, 1);
  [user, assistant] = forth.conversation.messages;
  assert.deepEqual([user.text, assistant.text], ['改后问题', '改后回复']);
  assert.deepEqual([user.versionIndex, assistant.versionIndex], [1, 1]);
});

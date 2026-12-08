import test from 'node:test';
import assert from 'node:assert/strict';
import { projectFolder, projectDirectory, uid } from '../apps/web/src/domain/project.ts';
import { freshState } from '../apps/web/src/data/demo.ts';
import { mergeConversations } from '../apps/web/src/conversation-runtime.ts';

test('保留中文名称，并生成可移植的相对目录', () => {
  assert.equal(projectDirectory(' 我的项目 ', []), 'projects/我的项目');
  assert.equal(projectFolder('My  Next Idea'), 'My-Next-Idea');
  assert.equal(projectFolder('Ｍｙ项目'), 'My项目');
});
test('重复名称采用后缀，大小写差异不产生 Windows 冲突', () => {
  assert.equal(projectDirectory('Idea', ['projects/idea', 'projects/Idea-2']), 'projects/Idea-3');
  assert.equal(projectDirectory('我的项目', ['projects/我的项目']), 'projects/我的项目-2');
});
test('目录预览支持真实 root 与 Windows 根目录，磁盘结果仍由服务决定', () => {
  assert.equal(projectDirectory('项目', ['/root/项目'], '/root'), '/root/项目-2');
  assert.equal(
    projectDirectory('Idea', ['C:\\Users\\YG\\idea'], 'C:\\Users\\YG'),
    'C:\\Users\\YG\\Idea-2',
  );
  assert.equal(projectDirectory('项目', [], '/'), '/项目');
});
test('拦截路径穿越、分隔符和控制字符', () => {
  for (const name of [
    '.',
    '..',
    '../outside',
    '/tmp/name',
    'a\\b',
    'a/b',
    'a\0b',
    'a\nb',
    'a:b',
    '<test>',
    'a|b',
    'a?b',
    'a*b',
    'full／slash',
  ]) {
    assert.throws(() => projectFolder(name), undefined, name);
  }
});
test('拦截 Windows 保留设备名称和末尾句点', () => {
  for (const name of ['CON', 'nul', 'COM1', 'lpt9', 'PRN.txt', 'aux.data', 'name.'])
    assert.throws(() => projectFolder(name), undefined, name);
  assert.equal(projectFolder('console'), 'console');
});
test('拦截空名称和过长名称', () => {
  assert.throws(() => projectFolder('  '));
  assert.throws(() => projectFolder('a'.repeat(49)));
  assert.equal(projectFolder('a'.repeat(48)).length, 48);
});
test('局域网 HTTP 缺少 randomUUID 时仍能创建唯一项目 ID', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  const getRandomValues = globalThis.crypto.getRandomValues.bind(globalThis.crypto);
  try {
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: { getRandomValues } });
    const first = uid('project');
    const second = uid('project');
    assert.match(first, /^project-[a-f0-9]{32}$/);
    assert.notEqual(first, second);
  } finally {
    Object.defineProperty(globalThis, 'crypto', original);
  }
});

test('较旧会话快照不回退已确认消息、标题或更新时间，合并 outbox 不修改原状态', () => {
  const createdAt = '2026-01-01T00:00:00.000Z';
  const newerAt = '2026-01-02T00:00:00.000Z';
  const message = {
    id: 'confirmed-message',
    role: 'user',
    text: '已经保存',
    status: 'completed',
    kind: 'message',
    createdAt: newerAt,
    updatedAt: newerAt,
  };
  const remote = {
    id: 'root-first-chat',
    projectId: 'root-workspace',
    title: '较新标题',
    createdAt,
    updatedAt: newerAt,
    messages: [message],
  };
  const current = mergeConversations(freshState(), [remote]);
  const original = structuredClone(current);
  const merged = mergeConversations(current, [
    { ...remote, title: '旧标题', updatedAt: createdAt, messages: [] },
  ]);
  const conversation = merged.projects[0].conversations[0];
  assert.equal(conversation.title, '较新标题');
  assert.equal(conversation.updatedAt, newerAt);
  assert.deepEqual(conversation.messages, [message]);
  const pending = {
    id: 'pending-message',
    conversationId: remote.id,
    projectId: remote.projectId,
    text: '等待核对',
    status: 'failed',
    createdAt: newerAt,
    outcomeUnknown: true,
  };
  const withOutbox = mergeConversations(current, [], [pending]);
  assert.deepEqual(current, original);
  assert.notEqual(withOutbox.projects[0].conversations[0], current.projects[0].conversations[0]);
  assert.deepEqual(
    withOutbox.projects[0].conversations[0].messages.map((entry) => entry.id),
    [message.id, pending.id],
  );
});

import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { createApp } from '../apps/server/app.mjs';
import { ROOT_CONVERSATION_ID } from '../apps/shared/chat-contract.mjs';

const headers = { 'Content-Type': 'application/json', 'X-M-Aigent': '1' };

async function fixture(t, modelGateway) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-model-chat-'));
  const rootDirectory = path.join(temporary, 'root');
  const dataDirectory = path.join(temporary, 'data');
  await mkdir(rootDirectory);
  const app = await createApp({
    rootDirectory,
    dataDirectory,
    staticDirectory: path.join(temporary, 'no-static'),
    modelGateway,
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
  const url = `http://127.0.0.1:${app.address().port}`;
  return {
    async send(id, text) {
      const response = await fetch(`${url}/api/conversations/${ROOT_CONVERSATION_ID}/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ id, text }),
      });
      return { status: response.status, body: await response.json() };
    },
  };
}

function gateway(chat) {
  return {
    status: () => ({ mode: 'embedded', state: 'running', connected: true }),
    initialize: async () => {},
    close: async () => {},
    chat,
  };
}

test('最小对话：假网关回复保存为助手消息，历史传给模型', async (t) => {
  const calls = [];
  const f = await fixture(
    t,
    gateway(async ({ messages }) => {
      calls.push(messages);
      return { model: 'fake/fake-model-1', content: `回复：${messages.at(-1).content}` };
    }),
  );
  const first = await f.send('msg-one', '你好');
  assert.equal(first.status, 201);
  assert.equal(first.body.model, 'fake/fake-model-1');
  assert.deepEqual(
    first.body.conversation.messages.map((m) => [m.role, m.kind, m.text]),
    [
      ['user', 'message', '你好'],
      ['assistant', 'message', '回复：你好'],
    ],
  );
  const second = await f.send('msg-two', '第二句');
  assert.equal(second.status, 201);
  assert.deepEqual(
    calls[1].map((m) => m.content),
    ['你好', '回复：你好', '第二句'],
  );
  // 重放同一消息不重复调用模型
  const replay = await f.send('msg-two', '第二句');
  assert.equal(replay.status, 200);
  assert.equal(replay.body.replayed, true);
  assert.equal(calls.length, 2);
  assert.equal(replay.body.conversation.messages.length, 4);
});

test('最小对话：模型失败保存可见错误消息并返回 modelError', async (t) => {
  const f = await fixture(
    t,
    gateway(async () => {
      const error = new Error('尚未配置可用模型：请先在路由页添加供应商和模型。');
      error.code = 'MODEL_NOT_CONFIGURED';
      throw error;
    }),
  );
  const result = await f.send('msg-fail', '在吗');
  assert.equal(result.status, 201);
  assert.equal(result.body.modelError.code, 'MODEL_NOT_CONFIGURED');
  const assistant = result.body.conversation.messages.at(-1);
  assert.equal(assistant.role, 'assistant');
  assert.equal(assistant.status, 'failed');
  assert.match(assistant.text, /模型调用失败/);
  assert.match(assistant.text, /尚未配置可用模型/);
});

test('最小对话：网关无 chat 能力时保持存储回执', async (t) => {
  const f = await fixture(t, {
    status: () => ({ mode: 'embedded', state: 'stopped', connected: false }),
    initialize: async () => {},
    close: async () => {},
  });
  const result = await f.send('msg-receipt', '保存一下');
  assert.equal(result.status, 201);
  assert.equal(result.body.conversation.messages.at(-1).kind, 'receipt');
});

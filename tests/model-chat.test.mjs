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
    url,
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
  // Bundled default system prompt + persona inject ahead of history.
  assert.deepEqual(
    calls[1].map((m) => m.role),
    ['system', 'system', 'user', 'assistant', 'user'],
  );
  assert.match(calls[1][0].content, /You are M-Aigent/);
  assert.match(calls[1][1].content, /你是宝宝/);
  assert.deepEqual(
    calls[1].slice(2).map((m) => m.content),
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

test('所选模型随消息传给后端 chat，直连层按模型找供应商', async (t) => {
  const calls = [];
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-model-pick-'));
  const rootDirectory = path.join(temporary, 'root');
  await mkdir(rootDirectory);
  const app = await createApp({
    rootDirectory,
    dataDirectory: path.join(temporary, 'data'),
    staticDirectory: path.join(temporary, 'no-static'),
    modelGateway: gateway(async (value) => {
      calls.push(value);
      return { model: value.model, content: '好' };
    }),
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await app.shutdown();
    await rm(temporary, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${app.address().port}`;
  const response = await fetch(`${url}/api/conversations/${ROOT_CONVERSATION_ID}/messages`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ id: 'msg-pick', text: 'hi', model: 'fake/fake-model-2' }),
  });
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.model, 'fake/fake-model-2');
  assert.equal(calls[0].model, 'fake/fake-model-2');
  // model is not stored on the message itself
  assert.equal('model' in body.conversation.messages[0], false);
});

test('完整 Magpie 界面同源代理：/magpie/ 与未知 /api/* 转发，写请求要同源', async (t) => {
  const proxied = [];
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-magpie-proxy-'));
  const rootDirectory = path.join(temporary, 'root');
  await mkdir(rootDirectory);
  const app = await createApp({
    rootDirectory,
    dataDirectory: path.join(temporary, 'data'),
    staticDirectory: path.join(temporary, 'no-static'),
    modelGateway: {
      status: () => ({ mode: 'embedded', state: 'running', connected: true }),
      initialize: async () => {},
      close: async () => {},
      webProxyAvailable: true,
      proxyWeb(request, response, upstreamPath, options) {
        proxied.push({ method: request.method, upstreamPath, prefix: options?.prefix ?? '' });
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        response.end('<title>magpie</title>');
      },
    },
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await app.shutdown();
    await rm(temporary, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${app.address().port}`;
  const page = await fetch(`${url}/magpie/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /magpie/);
  const asset = await fetch(`${url}/magpie/app.js?v=1`);
  assert.equal(asset.status, 200);
  const api = await fetch(`${url}/api/state`);
  assert.equal(api.status, 200);
  assert.deepEqual(proxied, [
    { method: 'GET', upstreamPath: '/', prefix: '/magpie' },
    { method: 'GET', upstreamPath: '/app.js?v=1', prefix: '/magpie' },
    { method: 'GET', upstreamPath: '/api/state', prefix: '' },
  ]);
  // M-Aigent's own namespaces never proxy, even when unknown below them.
  const own = await fetch(`${url}/api/conversations/nope/extra`);
  assert.equal(own.status, 404);
  assert.equal((await own.json()).code, 'API_NOT_FOUND');
  // Cross-origin write through the proxy is refused before forwarding.
  const write = await fetch(`${url}/api/provider/save`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example' },
    body: '{}',
  });
  assert.equal(write.status, 403);
  assert.equal(proxied.length, 3);
  // Same-origin write forwards.
  const okWrite = await fetch(`${url}/api/provider/save`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: url },
    body: '{}',
  });
  assert.equal(okWrite.status, 200);
  assert.equal(proxied.at(-1).upstreamPath, '/api/provider/save');
});

test('推理通道设置即时生效：默认直连，切 Magpie 代理后 chat 带 channel=gateway', async (t) => {
  const calls = [];
  const f = await fixture(
    t,
    gateway(async (value) => {
      calls.push(value.channel);
      return { model: 'fake/fake-model-1', content: '好' };
    }),
  );
  await f.send('msg-direct', 'hi');
  const put = await fetch(`${f.url}/api/tools/settings`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ inferenceChannel: 'gateway' }),
  });
  assert.equal(put.status, 200);
  assert.equal((await put.json()).inferenceChannel, 'gateway');
  await f.send('msg-gateway', 'hi again');
  assert.deepEqual(calls, ['direct', 'gateway']);
  const bad = await fetch(`${f.url}/api/tools/settings`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ inferenceChannel: 'sideways' }),
  });
  assert.equal(bad.status, 400);
});

test('回复输出数据落库：模型/耗时/tokens 随助手消息返回', async (t) => {
  const f = await fixture(
    t,
    gateway(async () => ({
      model: 'fake/fake-model-1',
      content: '带数据的回复',
      usage: { promptTokens: 11, completionTokens: 7, totalTokens: 18, cachedTokens: 3 },
    })),
  );
  const sent = await f.send('msg-stats', 'hi');
  assert.equal(sent.status, 201);
  const assistant = sent.body.conversation.messages.find((m) => m.role === 'assistant');
  assert.equal(assistant.stats.model, 'fake/fake-model-1');
  assert.equal(typeof assistant.stats.durationMs, 'number');
  assert.equal(assistant.stats.promptTokens, 11);
  assert.equal(assistant.stats.completionTokens, 7);
  assert.equal(assistant.stats.totalTokens, 18);
  assert.equal(assistant.stats.cachedTokens, 3);
});

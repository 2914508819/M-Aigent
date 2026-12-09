import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { directChatStream } from '../apps/server/direct-providers.mjs';
import { createApp } from '../apps/server/app.mjs';
import { ROOT_CONVERSATION_ID } from '../apps/shared/chat-contract.mjs';

async function upstream(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}/v1`;
}
const entry = (base) => ({
  id: 'fake',
  responses: base,
  key: 'sk-test',
  headers: {},
  models: ['m1'],
});
const messages = [{ role: 'user', content: 'hi' }];

test('直连流式：responses 增量与推理分离，最终拼装', async (t) => {
  const base = await upstream(t, (req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      assert.equal(JSON.parse(body).stream, true);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(
        'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","delta":"想一下"}\n\n',
      );
      res.write(
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"你"}\n\n',
      );
      setTimeout(() => {
        res.end(
          'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"好"}\n\n' +
            'event: response.completed\ndata: {"type":"response.completed","response":{"model":"m1","usage":{"input_tokens":3,"output_tokens":2,"total_tokens":5}}}\n\n',
        );
      }, 20);
    });
  });
  const deltas = [];
  const reasoning = [];
  const reply = await directChatStream(entry(base), 'm1', messages, {
    onDelta: (x) => deltas.push(x),
    onReasoning: (x) => reasoning.push(x),
  });
  assert.deepEqual(deltas, ['你', '好']);
  assert.deepEqual(reasoning, ['想一下']);
  assert.equal(reply.content, '你好');
  assert.equal(reply.usage.totalTokens, 5);
});

test('直连流式：chat 增量，JSON 回退非流式', async (t) => {
  const chatBase = await upstream(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(
      'data: {"model":"m1","choices":[{"delta":{"reasoning_content":"思","content":"答"}}]}\n\ndata: [DONE]\n\n',
    );
  });
  const deltas = [];
  const reply = await directChatStream(
    { id: 'fake', chat: chatBase, key: 'sk-test', headers: {}, models: ['m1'] },
    'm1',
    messages,
    { onDelta: (x) => deltas.push(x) },
  );
  assert.deepEqual(deltas, ['答']);
  assert.equal(reply.content, '答');

  const jsonBase = await upstream(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ model: 'm1', output_text: '整段回复' }));
  });
  const fallback = [];
  const reply2 = await directChatStream(entry(jsonBase), 'm1', messages, {
    onDelta: (x) => fallback.push(x),
  });
  assert.deepEqual(fallback, ['整段回复']);
  assert.equal(reply2.content, '整段回复');
});

test('直连流式：停止与中断报错', async (t) => {
  const base = await upstream(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"type":"response.output_text.delta","delta":"半"}\n\n');
    // hang until client aborts
  });
  const controller = new AbortController();
  const promise = directChatStream(entry(base), 'm1', messages, {
    signal: controller.signal,
    onDelta: () => controller.abort(),
  });
  await assert.rejects(promise, (error) => error.code === 'MODEL_STREAM_STOPPED');

  const broken = await upstream(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"type":"response.output_text.delta","delta":"半"}\n\n');
    setTimeout(() => res.destroy(), 20);
  });
  await assert.rejects(directChatStream(entry(broken), 'm1', messages, {}), (error) =>
    ['DIRECT_STREAM_INTERRUPTED', 'MODEL_EMPTY_RESPONSE'].includes(error.code),
  );
});

test('SSE 接口：增量事件、心跳字段与最终落库', async (t) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-stream-'));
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
      chat: async () => ({ model: 'fake/m1', content: 'unused' }),
      chatStream: async (value, { onDelta, onReasoning }) => {
        onReasoning('想');
        onDelta('流');
        await new Promise((resolve) => setTimeout(resolve, 10));
        onDelta('式');
        return { model: value.model ?? 'fake/m1', content: '流式' };
      },
    },
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await app.shutdown();
    await rm(temporary, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${app.address().port}`;
  const response = await fetch(`${url}/api/conversations/${ROOT_CONVERSATION_ID}/messages/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-M-Aigent': '1' },
    body: JSON.stringify({ id: 'msg-stream', text: 'hi', model: 'fake/m1' }),
  });
  assert.equal(response.status, 201);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const text = await response.text();
  assert.match(text, /event: delta\ndata: \{"text":"流"\}/);
  assert.match(text, /event: reasoning/);
  assert.match(text, /event: done/);
  const done = JSON.parse(text.split('event: done\ndata: ')[1].trim());
  assert.equal(done.conversation.messages.at(-1).text, '流式');
  assert.equal(done.model, 'fake/m1');
});

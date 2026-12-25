import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, rm, writeFile, readFile, stat } from 'node:fs/promises';
import {
  directChat,
  directChatStream,
  DirectProviderStore,
  usageOf,
} from '../apps/server/direct-providers.mjs';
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
        await new Promise((resolve) => setTimeout(resolve, 30));
        onReasoning('想');
        onDelta('流');
        await new Promise((resolve) => setTimeout(resolve, 10));
        onDelta('式');
        return {
          model: value.model ?? 'fake/m1',
          content: '流式',
          usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
        };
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
  assert.equal(done.usage.totalTokens, 5);
  assert.equal(typeof done.durationMs, 'number');
  // TTFT is measured server-side: first token after ~30ms, before done.
  assert.equal(typeof done.ttftMs, 'number');
  assert.ok(done.ttftMs >= 20, `ttftMs=${done.ttftMs}`);
  assert.ok(done.ttftMs <= done.durationMs);
});

test('直连自动同步：完整界面添加的供应商镜像进直连配置并流式', async (t) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-sync-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const base = await upstream(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"type":"response.output_text.delta","delta":"逐"}\n\n');
    setTimeout(() => {
      res.end(
        'data: {"type":"response.output_text.delta","delta":"字"}\n\n' +
          'data: {"type":"response.completed","response":{"model":"m1","usage":{"input_tokens":1,"output_tokens":2,"total_tokens":3}}}\n\n',
      );
    }, 60);
  });
  const magpieFile = path.join(temporary, 'providers.json');
  await writeFile(
    magpieFile,
    JSON.stringify({
      providers: [
        {
          id: 'full-ui',
          name: '完整界面供应商',
          key: 'sk-sync-test',
          responses: base,
          headers: { originator: 'codex_cli_rs' },
          models: ['m1'],
          off: false,
        },
        { id: 'account-only', name: '账号型', models: ['x'] },
      ],
    }),
  );
  const store = new DirectProviderStore(temporary);
  assert.equal(await store.syncFromMagpieFile(magpieFile), 1);
  const synced = await store.get('full-ui');
  assert.equal(synced.responses, base);
  assert.equal(synced.headers.originator, 'codex_cli_rs');
  assert.equal(await store.get('account-only'), null);
  // Private file permissions, key never in a DTO-shaped return besides store.
  assert.equal((await stat(path.join(temporary, 'direct-providers.json'))).mode & 0o777, 0o600);
  // Chunk-by-chunk: first delta arrives well before the stream ends.
  const times = [];
  const started = Date.now();
  const reply = await directChatStream(synced, 'm1', messages, {
    onDelta: () => times.push(Date.now() - started),
  });
  assert.equal(reply.content, '逐字');
  assert.equal(times.length, 2);
  assert.ok(times[1] - times[0] >= 40, `deltas should be spaced, got ${times}`);
  // Provider deleted in Magpie disappears from the direct store too.
  await writeFile(magpieFile, JSON.stringify({ providers: [] }));
  await store.syncFromMagpieFile(magpieFile);
  assert.equal(await store.get('full-ui'), null);
});

test('usage 缓存字段解析：responses/chat 两种形状与无缓存', () => {
  assert.equal(
    usageOf({
      input_tokens: 1000,
      output_tokens: 50,
      total_tokens: 1050,
      input_tokens_details: { cached_tokens: 960 },
    }).cachedTokens,
    960,
  );
  assert.equal(
    usageOf({
      prompt_tokens: 1000,
      completion_tokens: 50,
      total_tokens: 1050,
      prompt_tokens_details: { cached_tokens: 800 },
    }).cachedTokens,
    800,
  );
  assert.equal(usageOf({ prompt_tokens: 10, prompt_cache_hit_tokens: 7 }).cachedTokens, 7);
  // No cache data reported -> null, UI must not invent a hit rate.
  assert.equal(usageOf({ input_tokens: 3, output_tokens: 2, total_tokens: 5 }).cachedTokens, null);
  assert.equal(usageOf(null), null);
});

test('3.2.9: 直连默认带 M-Aigent 自家标识头，自定义头逐个覆盖', async (t) => {
  const seen = [];
  const base = await upstream(t, (req, res) => {
    seen.push({
      ua: req.headers['user-agent'],
      title: req.headers['x-title'],
      client: req.headers['x-client'],
    });
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ model: 'm1', output_text: '好' }));
    });
  });
  await directChat(entry(base), 'm1', messages);
  await directChat(
    {
      ...entry(base),
      headers: { 'user-agent': 'custom-agent/1.0', 'X-Title': 'Custom Title' },
    },
    'm1',
    messages,
  );
  assert.deepEqual(seen[0], { ua: 'M-Aigent/3.4.9', title: 'M-Aigent', client: 'M-Aigent' });
  // Custom headers win individually; unset identity headers still fill in.
  assert.deepEqual(seen[1], { ua: 'custom-agent/1.0', title: 'Custom Title', client: 'M-Aigent' });
});

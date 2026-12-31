// 3.5.9: stream-retry merged from the phone-side 3.5.3 slot (3.4.8
// self-written rule) so a pull-build no longer loses it. Upstream
// streaming 503 before any output: retry at most twice, backoff
// 1s/2s, retry-after > 10s means no retry, any emitted output
// forbids retry. 503 never takes the tools-fallback path (3.5.2).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import {
  EmbeddedMagpieManagement,
  STREAM_RETRY_DELAYS_MS,
  STREAM_RETRY_AFTER_MAX_SEC,
  streamRetryable503,
} from '../apps/server/magpie-management.mjs';
import { DirectProviderStore, directChatStream } from '../apps/server/direct-providers.mjs';
import { parseRetryAfterSec } from '../apps/server/errors.mjs';

const read = (p) => readFile(new URL(`../${p}`, import.meta.url), 'utf8');
const tools = [
  { name: 'file_read', description: 'read', parameters: { type: 'object', properties: {} } },
];
const err503 = (extra = {}) =>
  Object.assign(new Error('Billing service temporarily unavailable'), {
    status: 503,
    ...extra,
  });

const makeManagement = (gatewayRequest, streamRetryDelaysMs = [1, 1]) =>
  new EmbeddedMagpieManagement({
    runtime: {
      start: async () => {},
      stop: async () => {},
      close: async () => {},
      status: () => ({ state: 'running', address: 'http://127.0.0.1:1' }),
      request: async () => ({}),
      gatewayRequest,
    },
    streamRetryDelaysMs,
  });

const gatewayChat = (management, deltas = []) =>
  management.chatStream(
    {
      model: 'p/one',
      channel: 'gateway',
      messages: [{ role: 'user', content: 'hi' }],
      tools,
      toolsFallback: 'throw',
    },
    { onDelta: (text) => deltas.push(text) },
  );

test('规格常量：最多重试 2 次、退避 1s/2s、retry-after 上限 10s', () => {
  assert.deepEqual([...STREAM_RETRY_DELAYS_MS], [1_000, 2_000]);
  assert.equal(STREAM_RETRY_AFTER_MAX_SEC, 10);
  assert.equal(parseRetryAfterSec('30'), 30);
  assert.equal(parseRetryAfterSec('5'), 5);
  assert.equal(parseRetryAfterSec(null), null);
  assert.equal(streamRetryable503(err503()), true);
  assert.equal(streamRetryable503(err503({ retryAfterSec: 30 })), false);
  assert.equal(streamRetryable503(err503({ retryAfterSec: 10 })), true);
  assert.equal(streamRetryable503(Object.assign(new Error('x'), { status: 500 })), false);
  // Local gateway 503s are not upstream failures.
  assert.equal(streamRetryable503(err503({ code: 'MAGPIE_BUSY' })), false);
  assert.equal(streamRetryable503(err503({ code: 'MAGPIE_UNAVAILABLE' })), false);
  // Direct path shape: AppError 502 carrying details.upstreamStatus.
  assert.equal(
    streamRetryable503(
      Object.assign(new Error('直连模型请求失败（HTTP 503）'), {
        status: 502,
        details: { upstreamStatus: 503 },
      }),
    ),
    true,
  );
});

test('网关流式 503 无输出：重试成功，工具不回退纯聊天', async () => {
  const bodies = [];
  let calls = 0;
  const management = makeManagement(async (requestPath, options) => {
    bodies.push(options.body);
    calls += 1;
    if (calls === 1) throw err503();
    return { model: 'p/one', output_text: '重试好了', usage: { total_tokens: 3 } };
  });
  const deltas = [];
  const reply = await gatewayChat(management, deltas);
  assert.equal(calls, 2);
  assert.equal(reply.content, '重试好了');
  assert.deepEqual(deltas, ['重试好了'], 'output emitted exactly once');
  assert.ok(
    bodies.every((body) => Array.isArray(body.tools) && body.tools.length === 1),
    '503 retry keeps tools; no plain-chat replay',
  );
  await management.close();
});

test('网关流式 503 一直失败：最多重试 2 次（共 3 次尝试）后原样抛出', async () => {
  const stamps = [];
  const management = makeManagement(async () => {
    stamps.push(Date.now());
    throw err503();
  }, [40, 80]);
  await assert.rejects(gatewayChat(management), (error) => error.status === 503);
  assert.equal(stamps.length, 3);
  assert.ok(stamps[1] - stamps[0] >= 30, `first backoff too short: ${stamps[1] - stamps[0]}`);
  assert.ok(stamps[2] - stamps[1] >= 65, `second backoff too short: ${stamps[2] - stamps[1]}`);
  await management.close();
});

test('retry-after > 10s 不重试；<= 10s 照常重试', async () => {
  let calls = 0;
  const noRetry = makeManagement(async () => {
    calls += 1;
    throw err503({ retryAfterSec: 30 });
  });
  await assert.rejects(gatewayChat(noRetry), (error) => error.status === 503);
  assert.equal(calls, 1);
  await noRetry.close();

  calls = 0;
  const retry = makeManagement(async () => {
    calls += 1;
    if (calls === 1) throw err503({ retryAfterSec: 5 });
    return { model: 'p/one', output_text: '好', usage: { total_tokens: 1 } };
  });
  assert.equal((await gatewayChat(retry)).content, '好');
  assert.equal(calls, 2);
  await retry.close();
});

test('非 503 与本地 503 不重试', async () => {
  for (const make of [
    () => Object.assign(new Error('boom'), { status: 500 }),
    () => err503({ code: 'MAGPIE_BUSY' }),
  ]) {
    let calls = 0;
    const management = makeManagement(async () => {
      calls += 1;
      throw make();
    });
    await assert.rejects(gatewayChat(management));
    assert.equal(calls, 1);
    await management.close();
  }
});

test('退避等待中停止：不再重试，报已停止', async () => {
  let calls = 0;
  const management = makeManagement(async () => {
    calls += 1;
    throw err503();
  }, [5_000, 5_000]);
  const controller = new AbortController();
  const promise = management.chatStream(
    { model: 'p/one', channel: 'gateway', messages: [{ role: 'user', content: 'hi' }] },
    { signal: controller.signal },
  );
  setTimeout(() => controller.abort(), 30);
  await assert.rejects(promise, (error) => error.code === 'MODEL_STREAM_STOPPED');
  assert.equal(calls, 1);
  await management.close();
});

async function upstream(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}/v1`;
}

async function directManagement(t, base) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-retry-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const store = new DirectProviderStore(temporary);
  await store.upsert('p', { responses: base, key: 'sk-test', models: ['one'] });
  return new EmbeddedMagpieManagement({
    runtime: {
      start: async () => {},
      stop: async () => {},
      close: async () => {},
      status: () => ({ state: 'running', address: 'http://127.0.0.1:1' }),
      request: async () => ({}),
      gatewayRequest: async () => {
        throw new Error('gateway must not be used on the direct path');
      },
    },
    dataDirectory: temporary,
    streamRetryDelaysMs: [1, 1],
  });
}

test('直连流式 503 无输出：重试成功且只输出一次', async (t) => {
  let calls = 0;
  const base = await upstream(t, (req, res) => {
    req.resume();
    req.on('end', () => {
      calls += 1;
      if (calls === 1) {
        res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' });
        res.end(JSON.stringify({ error: { message: 'Billing service temporarily unavailable' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(
        'data: {"type":"response.output_text.delta","delta":"直连好了"}\n\n' +
          'data: {"type":"response.completed","response":{"model":"one","usage":{"input_tokens":1,"output_tokens":2,"total_tokens":3}}}\n\n',
      );
    });
  });
  const management = await directManagement(t, base);
  const deltas = [];
  const reply = await management.chatStream(
    { model: 'p/one', messages: [{ role: 'user', content: 'hi' }], tools },
    { onDelta: (text) => deltas.push(text) },
  );
  assert.equal(calls, 2);
  assert.equal(reply.content, '直连好了');
  assert.deepEqual(deltas, ['直连好了']);
  await management.close();
});

test('已有输出后 503：绝不重试，避免重复输出', async (t) => {
  let calls = 0;
  const base = await upstream(t, (req, res) => {
    req.resume();
    req.on('end', () => {
      calls += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(
        'data: {"type":"response.output_text.delta","delta":"半截"}\n\n' +
          'data: {"type":"error","error":{"code":"503","message":"Billing service temporarily unavailable"}}\n\n',
      );
    });
  });
  const management = await directManagement(t, base);
  const deltas = [];
  await assert.rejects(
    management.chatStream(
      { model: 'p/one', messages: [{ role: 'user', content: 'hi' }] },
      { onDelta: (text) => deltas.push(text) },
    ),
    (error) => error.details?.upstreamStatus === 503,
  );
  assert.equal(calls, 1, 'no replay after visible output');
  assert.deepEqual(deltas, ['半截']);
  await management.close();
});

test('直连 503 的 Retry-After 头透传到 error.details', async (t) => {
  const base = await upstream(t, (req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '30' });
      res.end(JSON.stringify({ error: { message: 'slow down' } }));
    });
  });
  await assert.rejects(
    directChatStream(
      { id: 'p', responses: base, key: 'sk-test', headers: {}, models: ['one'] },
      'one',
      [{ role: 'user', content: 'hi' }],
      {},
    ),
    (error) => error.details?.upstreamStatus === 503 && error.details?.retryAfterSec === 30,
  );
});

test('版本钉 3.6.8 / 365', async () => {
  const pkg = JSON.parse(await read('package.json'));
  assert.equal(pkg.version, '3.7.5');
  assert.match(await read('android/app/build.gradle.kts'), /versionCode = 375/);
  assert.match(await read('android/app/build.gradle.kts'), /versionName = "3\.7\.5"/);
  assert.match(await read('android/app/src/main/AndroidManifest.xml'), /android:versionCode=\"375\"/);
  assert.match(
    await read('android/app/src/main/AndroidManifest.xml'),
    /android:versionName="3\.7\.5"/,
  );
  assert.match(
    await read('android/app/src/main/java/com/maigent/host/Components.kt'),
    /APP_VERSION = "3\.7\.5"/,
  );
});

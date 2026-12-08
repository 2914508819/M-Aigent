import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { createApp } from '../apps/server/app.mjs';
import { AppError } from '../apps/server/errors.mjs';
import { MagpieAdapter } from '../apps/server/magpie-adapter.mjs';

const jsonHeaders = { 'Content-Type': 'application/json', 'X-M-Aigent': '1' };
function fakeGateway() {
  const calls = [];
  let connected = false;
  let closed = 0;
  const state = () => ({ connected, address: 'http://127.0.0.1:3425', inference: 'not_tested' });
  return {
    calls,
    get closed() {
      return closed;
    },
    status() {
      calls.push(['status']);
      return state();
    },
    async connect(value) {
      calls.push(['connect', value]);
      connected = true;
      return state();
    },
    disconnect() {
      calls.push(['disconnect']);
      connected = false;
      return state();
    },
    async models() {
      calls.push(['models']);
      return { models: [], fetchedAt: '2026-01-01T00:00:00.000Z' };
    },
    async providers() {
      calls.push(['providers']);
      return { providers: [], fetchedAt: '2026-01-01T00:00:00.000Z' };
    },
    async groups() {
      calls.push(['groups']);
      return { groups: [], fetchedAt: '2026-01-01T00:00:00.000Z' };
    },
    async usage(value) {
      calls.push(['usage', value]);
      return { period: value.period, scope: 'gateway', calls: 0 };
    },
    close() {
      closed++;
      connected = false;
    },
  };
}
async function fixture(t, options = {}) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'maigent-gateway-http-'));
  const rootDirectory = path.join(temporary, 'root');
  const dataDirectory = path.join(temporary, 'data');
  await mkdir(rootDirectory);
  await mkdir(dataDirectory);
  // Historical external-adapter coverage stays explicit; production owns an embedded runtime.
  const app = await createApp({
    rootDirectory,
    dataDirectory,
    modelGateway: new MagpieAdapter(),
    ...options,
  });
  t.after(async () => {
    await app.shutdown();
    await rm(temporary, { recursive: true, force: true });
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.address().port}`;
  const request = async (url, init) => {
    const response = await fetch(`${base}${url}`, init);
    return { status: response.status, headers: response.headers, body: await response.json() };
  };
  const post = (url, value, headers = jsonHeaders) =>
    request(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(value),
    });
  return { app, request, post };
}
function error(result, status, code) {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.equal(result.body.code, code);
}

test('显式注入旧 MagpieAdapter 默认断开，服务启动不探测网关，所有能力为未读取', async (t) => {
  const f = await fixture(t);
  const result = await f.request('/api/model-gateway');
  assert.equal(result.status, 200);
  assert.equal(result.body.connected, false);
  assert.equal(result.body.inference, 'not_tested');
  assert.equal(result.body.address, 'http://127.0.0.1:3425');
  for (const channel of Object.values(result.body.channels))
    assert.equal(channel.state, 'not_connected');
  for (const allowed of Object.values(result.body.capabilities)) assert.equal(allowed, false);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  const unread = await f.request('/api/model-gateway/models');
  assert.notEqual(unread.status, 200);
  assert.equal(typeof unread.body.error, 'string');
});

test('同源白名单业务路由仅接受指定方法、查询和 JSON 变更字段', async (t) => {
  const gateway = fakeGateway();
  const f = await fixture(t, { modelGateway: gateway });
  assert.equal(f.app.modelGateway, gateway);
  const connected = await f.post('/api/model-gateway/connect', {});
  assert.equal(connected.status, 200);
  assert.equal(connected.body.connected, true);
  assert.deepEqual(gateway.calls[0], ['connect', {}]);
  assert.equal((await f.request('/api/model-gateway/models')).status, 200);
  assert.equal((await f.request('/api/model-gateway/providers')).status, 200);
  assert.equal((await f.request('/api/model-gateway/groups')).status, 200);
  assert.equal(
    (await f.request('/api/model-gateway/usage?period=7d&tz=Asia%2FShanghai')).status,
    200,
  );
  assert.deepEqual(gateway.calls.at(-1), ['usage', { period: '7d', tz: 'Asia/Shanghai' }]);
  await f.request('/api/model-gateway/usage');
  assert.deepEqual(gateway.calls.at(-1), ['usage', { period: 'today', tz: 'UTC' }]);
  const before = gateway.calls.length;
  for (const url of [
    '/api/model-gateway?url=http://127.0.0.1:1',
    '/api/model-gateway/models?path=/v1/secrets',
    '/api/model-gateway/providers?headers=x',
    '/api/model-gateway/groups?adminKey=bad',
    '/api/model-gateway/usage?period=today&period=7d',
    '/api/model-gateway/usage?tz=UTC&tz=Asia%2FShanghai',
    '/api/model-gateway/usage?url=http://127.0.0.1:1',
  ])
    error(await f.request(url), 400, 'INVALID_GATEWAY_QUERY');
  error(
    await f.post('/api/model-gateway/connect', { address: 'http://127.0.0.1:3425', headers: {} }),
    400,
    'INVALID_CAPABILITY_REQUEST',
  );
  error(
    await f.post('/api/model-gateway/disconnect', { adminKey: 'bad' }),
    400,
    'INVALID_CAPABILITY_REQUEST',
  );
  error(
    await f.post('/api/model-gateway/connect?path=/v1/models', {}),
    400,
    'INVALID_GATEWAY_QUERY',
  );
  error(await f.post('/api/model-gateway/disconnect?url=x', {}), 400, 'INVALID_GATEWAY_QUERY');
  error(
    await f.post('/api/model-gateway/connect', {}, { 'Content-Type': 'application/json' }),
    403,
    'CLIENT_HEADER_REQUIRED',
  );
  error(
    await f.post(
      '/api/model-gateway/disconnect',
      {},
      { 'X-M-Aigent': '1', 'Content-Type': 'text/plain' },
    ),
    415,
    'JSON_CONTENT_TYPE_REQUIRED',
  );
  error(
    await f.post(
      '/api/model-gateway/connect',
      {},
      { ...jsonHeaders, Origin: 'https://elsewhere.example' },
    ),
    403,
    'ORIGIN_NOT_ALLOWED',
  );
  error(
    await f.request('/api/model-gateway/models', {
      headers: { Origin: 'https://elsewhere.example' },
    }),
    403,
    'ORIGIN_NOT_ALLOWED',
  );
  error(await f.request('/api/model-gateway/requests'), 404, 'API_NOT_FOUND');
  error(
    await f.post('/api/model-gateway/proxy', { url: 'http://127.0.0.1:1' }),
    404,
    'API_NOT_FOUND',
  );
  for (const url of [
    '/api/model-gateway',
    '/api/model-gateway/models',
    '/api/model-gateway/providers',
    '/api/model-gateway/groups',
    '/api/model-gateway/usage',
  ]) {
    const wrongMethod = await f.post(url, {});
    error(wrongMethod, 405, 'METHOD_NOT_ALLOWED');
    assert.equal(wrongMethod.headers.get('allow'), 'GET');
  }
  for (const url of ['/api/model-gateway/connect', '/api/model-gateway/disconnect'])
    error(await f.request(url), 405, 'METHOD_NOT_ALLOWED');
  assert.equal(gateway.calls.length, before);
  assert.equal((await f.post('/api/model-gateway/disconnect', {})).body.connected, false);
  await f.app.shutdown();
  await f.app.shutdown();
  assert.equal(gateway.closed, 1);
});

test('业务读取保留适配错误码，关闭服务先取消进行中的网关读取', async (t) => {
  const gateway = fakeGateway();
  let rejectRead;
  let started;
  const reading = new Promise((resolve) => {
    started = resolve;
  });
  gateway.models = () => {
    started();
    return new Promise((resolve, reject) => {
      rejectRead = reject;
    });
  };
  const close = gateway.close;
  gateway.close = () => {
    close();
    rejectRead?.(new AppError(409, 'MAGPIE_ABORTED', '网关连接已结束。'));
  };
  const f = await fixture(t, { modelGateway: gateway });
  const pending = f.request('/api/model-gateway/models');
  await reading;
  const shuttingDown = f.app.shutdown();
  error(await pending, 409, 'MAGPIE_ABORTED');
  await shuttingDown;
  assert.equal(gateway.closed, 1);
});

test('后续子系统初始化失败也释放边界，网关同步关闭异常不吞掉原始错误', async () => {
  const gateway = fakeGateway();
  const close = gateway.close;
  gateway.close = () => {
    close();
    throw new Error('fixture close failure');
  };
  let directoryClosed = false;
  const adapter = {
    initialize: async () => {},
    close: async () => {
      directoryClosed = true;
    },
  };
  const chatStore = {
    initialize: async () => {
      throw new AppError(503, 'TEST_INIT', '初始化夹具失败。');
    },
    close: async () => {},
  };
  await assert.rejects(createApp({ adapter, chatStore, modelGateway: gateway }), {
    code: 'TEST_INIT',
  });
  assert.equal(gateway.closed, 1);
  assert.equal(directoryClosed, true);
});

test('真实适配链路分离身份并仅返回只读白名单，通道失败不抹掉其他能力', async (t) => {
  const upstreamCalls = [];
  let providerForbidden = false;
  const upstream = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    upstreamCalls.push({ path: url.pathname, method: request.method, headers: request.headers });
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    const send = (value) => response.end(JSON.stringify(value));
    if (url.pathname === '/') return send({ name: 'magpie', version: 'test-fixture' });
    if (url.pathname === '/v1/models')
      return send({
        object: 'list',
        has_more: false,
        data: [
          {
            id: 'test/model',
            display_name: '测试模型',
            owned_by: 'fixture',
            context_window: 8192,
            modalities: { input: ['text'], output: ['text'] },
            tool_call: false,
            headers: { token: 'DROP_ME' },
          },
        ],
      });
    if (url.pathname === '/v1/magpie/usage')
      return send({
        period: url.searchParams.get('period'),
        since: '2026-01-01T00:00:00Z',
        calls: 2,
        input: 0,
        output: 5,
        cache_read: 0,
        cache_write: 0,
        cost: 0,
        unpriced: 1,
        series: [
          {
            time: '2026-01-01T00:00:00Z',
            label: '00:00',
            calls: 2,
            input: 0,
            output: 5,
            cost: 0,
            unpriced: 1,
          },
        ],
        providers: [{ id: 'test', calls: 2 }],
        models: [{ id: 'test/model', calls: 2 }],
        sessions: [{ secret: 'DROP_ME' }],
        path: '/private/DROP_ME',
        callerKeys: [{ key: 'DROP_ME' }],
      });
    if (url.pathname === '/v1/magpie/admin/providers') {
      if (providerForbidden) {
        response.statusCode = 403;
        return send({ error: 'DROP_ME' });
      }
      return send({
        providers: [
          {
            id: 'test',
            name: '供应商',
            off: false,
            chat: 'https://upstream.example/DROP_ME',
            headers: { Authorization: 'DROP_ME' },
            models: [
              { id: 'model', on: true },
              { id: 'not-exposed', on: false },
            ],
            key: 'DROP_ME',
          },
        ],
        accounts: [{ secret: 'DROP_ME' }],
      });
    }
    if (url.pathname === '/v1/magpie/admin/routing-groups')
      return send({
        groups: [
          {
            id: 'test-group',
            name: '测试组',
            routing: 'order',
            members: ['test/model#DROP_ME'],
            rules: 'DROP_ME',
          },
        ],
        gatewayKeys: [{ secret: 'DROP_ME' }],
      });
    response.statusCode = 404;
    send({ error: 'unexpected upstream path' });
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => {
      upstream.close(resolve);
      upstream.closeAllConnections();
    });
  });
  const f = await fixture(t);
  const connected = await f.post('/api/model-gateway/connect', {
    address: `http://127.0.0.1:${upstream.address().port}`,
    apiKey: 'fixture-model-secret',
    adminKey: 'fixture-admin-secret',
  });
  assert.equal(connected.status, 200);
  assert.equal(connected.body.connected, true);
  assert.equal(connected.body.inference, 'not_tested');
  for (const name of ['modelsRead', 'usageRead', 'providersRead', 'groupsRead'])
    assert.equal(connected.body.capabilities[name], true);
  for (const name of ['write', 'pluginsRead', 'redactionRead'])
    assert.equal(connected.body.capabilities[name], false);
  assert.equal(upstreamCalls.length, 5);
  const models = await f.request('/api/model-gateway/models');
  assert.equal(models.body.models[0].contextWindow, 8192);
  assert.equal(models.body.models[0].toolCall, false);
  const providers = await f.request('/api/model-gateway/providers');
  assert.deepEqual(providers.body.providers[0], {
    id: 'test',
    name: '供应商',
    enabled: true,
    protocols: ['chat'],
    models: ['model'],
  });
  const groups = await f.request('/api/model-gateway/groups');
  assert.deepEqual(groups.body.groups[0].members, ['test/model']);
  const usage = await f.request('/api/model-gateway/usage?period=30d&tz=UTC');
  assert.equal(usage.body.scope, 'gateway');
  assert.equal(usage.body.calls, 2);
  assert.equal(usage.body.input, 0);
  assert.equal(usage.body.cost, 0);
  assert.equal(usage.body.unpriced, 1);
  assert.equal(usage.body.byProvider[0].input, null);
  const browserData = JSON.stringify([
    connected.body,
    models.body,
    providers.body,
    groups.body,
    usage.body,
  ]);
  assert.equal(/DROP_ME|fixture-model-secret|fixture-admin-secret/.test(browserData), false);
  for (const call of upstreamCalls) {
    assert.equal(call.method, 'GET');
    assert.equal(call.headers.origin, undefined);
    assert.equal(call.headers['sec-fetch-mode'], undefined);
    assert.equal(call.headers.cookie, undefined);
    assert.equal(
      call.headers.authorization,
      call.path === '/'
        ? undefined
        : call.path.startsWith('/v1/magpie/admin/')
          ? 'Bearer fixture-admin-secret'
          : 'Bearer fixture-model-secret',
    );
    assert.equal(call.path.includes('/requests'), false);
  }
  providerForbidden = true;
  error(await f.request('/api/model-gateway/providers'), 502, 'MAGPIE_FORBIDDEN');
  const status = (await f.request('/api/model-gateway')).body;
  assert.equal(status.connected, true);
  assert.equal(status.capabilities.providersRead, false);
  assert.equal(status.capabilities.groupsRead, true);
  assert.equal(status.capabilities.modelsRead, true);
  assert.equal(status.channels.management.state, 'ready');
  assert.equal(status.channels.management.error.code, 'MAGPIE_FORBIDDEN');
  assert.equal(JSON.stringify(status).includes('DROP_ME'), false);
  const beforeDisconnect = upstreamCalls.length;
  assert.equal((await f.post('/api/model-gateway/disconnect', {})).body.connected, false);
  error(await f.request('/api/model-gateway/models'), 409, 'MAGPIE_NOT_CONNECTED');
  assert.equal(upstreamCalls.length, beforeDisconnect);
});

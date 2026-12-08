import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../apps/server/app.mjs';
import { AppError } from '../apps/server/errors.mjs';

const jsonHeaders = { 'Content-Type': 'application/json', 'X-M-Aigent': '1' };
const route = '/api/model-gateway';
const reads = [
  ['models', 'models'],
  ['providers', 'providers'],
  ['groups', 'groups'],
  ['settings', 'settings'],
  ['plugins', 'plugins'],
];
const mutations = [
  ['providers/save', 'saveProvider', { id: 'fixture' }],
  ['providers/delete', 'deleteProvider', { id: 'fixture' }],
  ['groups/save', 'saveGroup', { id: 'fixture', members: ['fixture/model'] }],
  ['groups/delete', 'deleteGroup', { id: 'fixture' }],
  ['redact-rules', 'saveRedactRules', { rules: [] }],
  ['settings', 'saveSettings', { lang: 'en' }],
  ['plugins', 'pluginAction', { action: 'toggle', id: 'fixture', on: false }],
  ['connect', 'connect', {}],
  ['disconnect', 'disconnect', {}],
];
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

function fakeGateway() {
  const calls = [];
  const gateway = {
    calls,
    initialized: 0,
    closed: 0,
    async initialize() {
      gateway.initialized++;
    },
    status() {
      calls.push(['status']);
      return { mode: 'embedded', state: 'running', connected: true, inference: 'not_tested' };
    },
    async close() {
      gateway.closed++;
    },
  };
  for (const name of new Set([
    ...reads.map(([, name]) => name),
    ...mutations.map(([, name]) => name),
    'usage',
  ]))
    gateway[name] = async (...args) => {
      calls.push([name, ...args]);
      return { method: name, value: args[0] ?? null };
    };
  return gateway;
}

async function fixture(t, options = {}) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'maigent-embedded-http-'));
  const rootDirectory = path.join(temporary, 'root');
  const dataDirectory = path.join(temporary, 'data');
  await Promise.all([mkdir(rootDirectory), mkdir(dataDirectory)]);
  const config = {
    rootDirectory,
    dataDirectory,
    magpieOptions: { binaryPath: path.join(temporary, 'missing-magpie') },
    ...options,
  };
  let app;
  t.after(async () => {
    try {
      await app?.shutdown();
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  });
  app = await createApp(config);
  await new Promise((resolve, reject) => {
    app.once('error', reject);
    app.listen(0, '127.0.0.1', () => {
      app.removeListener('error', reject);
      resolve();
    });
  });
  const base = `http://127.0.0.1:${app.address().port}`;
  const request = async (url, init) => {
    const response = await fetch(`${base}${url}`, init);
    const text = await response.text();
    return {
      status: response.status,
      headers: response.headers,
      body: text ? JSON.parse(text) : null,
    };
  };
  const post = (suffix, value, headers = jsonHeaders) =>
    request(`${route}/${suffix}`, { method: 'POST', headers, body: JSON.stringify(value) });
  return { app, config, request, post };
}

function error(result, status, code) {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.equal(result.body.code, code);
  assert.equal(result.headers.get('cache-control'), 'no-store');
}

// Tests inject a model boundary or use an absent binary: none starts/discovers a real gateway.
test('未注入 modelGateway 可显式保持真实内置边界停止，默认仍尝试启动内置实例', async (t) => {
  const stopped = await fixture(t, { autoStartEmbedded: false });
  const status = await stopped.request(route);
  assert.equal(status.status, 200);
  assert.equal(status.body.mode, 'embedded');
  assert.equal(status.body.state, 'stopped');
  assert.equal(status.body.connected, false);
  assert.equal(status.body.pid, null);
  assert.equal(status.body.error, null);
  for (const channel of Object.values(status.body.channels))
    assert.equal(channel.state, 'not_connected');
  for (const value of Object.values(status.body.capabilities)) assert.equal(value, false);
  error(await stopped.post('connect', {}), 503, 'MAGPIE_BINARY_MISSING');
  assert.equal((await stopped.post('disconnect', {})).body.state, 'stopped');

  const automatic = await fixture(t);
  assert.equal(automatic.app.config.autoStartEmbedded, true);
  const failed = (await automatic.request(route)).body;
  assert.equal(failed.mode, 'embedded');
  assert.equal(failed.state, 'failed');
  assert.equal(failed.error.code, 'MAGPIE_BINARY_MISSING');
  assert.equal((await automatic.request('/api/health')).status, 200);
});

test('内置管理路由精确映射读取/变更方法，不透传浏览器 headers', async (t) => {
  const gateway = fakeGateway();
  const f = await fixture(t, { modelGateway: gateway });
  assert.equal(gateway.initialized, 1);
  assert.equal(f.app.config.autoStartEmbedded, true);
  const status = await f.request(route);
  assert.equal(status.status, 200);
  assert.equal(status.body.mode, 'embedded');
  assert.deepEqual(gateway.calls.at(-1), ['status']);
  for (const [suffix, method] of reads) {
    const result = await f.request(`${route}/${suffix}`, {
      headers: {
        Authorization: 'Bearer browser-only',
        Cookie: 'browser=only',
        'X-Upstream': 'drop',
      },
    });
    assert.equal(result.status, 200);
    assert.deepEqual(gateway.calls.at(-1), [method]);
    assert.equal(result.headers.get('cache-control'), 'no-store');
    assert.equal(result.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(result.headers.get('referrer-policy'), 'same-origin');
  }
  assert.equal((await f.request(`${route}/usage`)).status, 200);
  assert.deepEqual(gateway.calls.at(-1), ['usage', { period: 'today', tz: 'UTC' }]);
  assert.equal((await f.request(`${route}/usage?period=7d&tz=Asia%2FShanghai`)).status, 200);
  assert.deepEqual(gateway.calls.at(-1), ['usage', { period: '7d', tz: 'Asia/Shanghai' }]);
  for (const [suffix, method, payload] of mutations) {
    const result = await f.post(suffix, payload, {
      ...jsonHeaders,
      Authorization: 'Bearer browser-only',
      Cookie: 'browser=only',
    });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(gateway.calls.at(-1), method === 'disconnect' ? [method] : [method, payload]);
  }
});

test('内置管理端点限定 HTTP 方法、路由与单值业务查询白名单', async (t) => {
  const gateway = fakeGateway();
  const f = await fixture(t, { modelGateway: gateway });
  for (const suffix of ['', '/models', '/providers', '/groups', '/usage']) {
    const result = await f.request(`${route}${suffix}`, {
      method: 'POST',
      headers: jsonHeaders,
      body: '{}',
    });
    error(result, 405, 'METHOD_NOT_ALLOWED');
    assert.equal(result.headers.get('allow'), 'GET');
  }
  for (const [suffix] of mutations) {
    const result = await f.request(`${route}/${suffix}`, { method: 'DELETE' });
    error(result, 405, 'METHOD_NOT_ALLOWED');
    assert.equal(
      result.headers.get('allow'),
      ['settings', 'plugins'].includes(suffix) ? 'GET, POST' : 'POST',
    );
  }
  for (const suffix of ['connect', 'disconnect', 'providers/save', 'groups/save', 'redact-rules'])
    error(await f.request(`${route}/${suffix}`), 405, 'METHOD_NOT_ALLOWED');
  for (const suffix of ['', '/models', '/providers', '/groups', '/settings', '/plugins'])
    error(
      await f.request(`${route}${suffix}?url=http://127.0.0.1:1`),
      400,
      'INVALID_GATEWAY_QUERY',
    );
  for (const query of ['period=today&period=7d', 'tz=UTC&tz=Asia%2FShanghai', 'path=/api/secrets'])
    error(await f.request(`${route}/usage?${query}`), 400, 'INVALID_GATEWAY_QUERY');
  for (const [suffix, , payload] of mutations)
    error(await f.post(`${suffix}?headers=x`, payload), 400, 'INVALID_GATEWAY_QUERY');
  for (const suffix of [
    'proxy',
    'requests',
    'provider/save',
    'plugins/add',
    'settings/redact-rules',
  ])
    error(
      await f.post(suffix, { url: 'http://127.0.0.1:1', path: '/api/providers' }),
      404,
      'API_NOT_FOUND',
    );
  for (const payload of [
    null,
    [],
    { address: 'http://127.0.0.1:1' },
    { apiKey: 'drop' },
    { adminKey: 'drop' },
    { headers: {} },
  ])
    error(await f.post('connect', payload), 400, 'INVALID_CAPABILITY_REQUEST');
  error(
    await f.post('disconnect', { address: 'http://127.0.0.1:1' }),
    400,
    'INVALID_CAPABILITY_REQUEST',
  );
  assert.deepEqual(gateway.calls, []);
});

test('所有管理变更均要求同源、客户端标记与 UTF-8 JSON headers', async (t) => {
  const gateway = fakeGateway();
  const f = await fixture(t, { modelGateway: gateway });
  for (const [suffix, , payload] of mutations) {
    error(
      await f.post(suffix, payload, { 'Content-Type': 'application/json' }),
      403,
      'CLIENT_HEADER_REQUIRED',
    );
    error(
      await f.post(suffix, payload, { ...jsonHeaders, 'X-M-Aigent': '0' }),
      403,
      'CLIENT_HEADER_REQUIRED',
    );
    error(
      await f.post(suffix, payload, { ...jsonHeaders, 'Content-Type': 'text/plain' }),
      415,
      'JSON_CONTENT_TYPE_REQUIRED',
    );
    error(
      await f.post(suffix, payload, {
        ...jsonHeaders,
        'Content-Type': 'application/json; charset=latin1',
      }),
      415,
      'UTF8_REQUIRED',
    );
    error(
      await f.post(suffix, payload, { ...jsonHeaders, Origin: 'https://elsewhere.example' }),
      403,
      'ORIGIN_NOT_ALLOWED',
    );
  }
  for (const [suffix] of reads)
    error(
      await f.request(`${route}/${suffix}`, { headers: { Origin: 'null' } }),
      403,
      'ORIGIN_NOT_ALLOWED',
    );
  assert.deepEqual(gateway.calls, []);
  const accepted = await f.post(
    'connect',
    {},
    {
      ...jsonHeaders,
      'Content-Type': 'application/json; charset="UTF-8"',
    },
  );
  assert.equal(accepted.status, 200);
  assert.deepEqual(gateway.calls, [['connect', {}]]);
});

test('connect/disconnect 等待异步生命周期再返回 DTO，错误保留 AppError', async (t) => {
  const gateway = fakeGateway();
  const f = await fixture(t, { modelGateway: gateway });
  for (const name of ['connect', 'disconnect']) {
    const started = deferred();
    const release = deferred();
    t.after(() => release.resolve());
    gateway[name] = async (...args) => {
      gateway.calls.push([name, ...args]);
      started.resolve();
      await release.promise;
      return { mode: 'embedded', connected: name === 'connect' };
    };
    let settled = false;
    const pending = f.post(name, {}).then((value) => {
      settled = true;
      return value;
    });
    await started.promise;
    assert.equal(settled, false);
    release.resolve();
    const result = await pending;
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { mode: 'embedded', connected: name === 'connect' });
    assert.deepEqual(gateway.calls.at(-1), name === 'connect' ? [name, {}] : [name]);
  }
  gateway.saveSettings = async () => {
    throw new AppError(409, 'FIXTURE_MANAGEMENT_BUSY', '管理夹具尚未就绪。');
  };
  error(await f.post('settings', {}), 409, 'FIXTURE_MANAGEMENT_BUSY');
});

test('网关初始化失败等待所有已取得边界收尾，关闭错误不覆盖初始化错误', async () => {
  const original = new AppError(503, 'FIXTURE_INITIALIZE', '初始化夹具失败。');
  const release = deferred();
  const closing = deferred();
  const calls = [];
  const gateway = fakeGateway();
  gateway.initialize = async () => {
    throw original;
  };
  gateway.close = async () => {
    calls.push('gateway');
    throw new Error('fixture close failure');
  };
  const adapter = {
    rootDirectory: '/fixture/root',
    initialize: async () => {},
    close: async () => {
      calls.push('adapter');
    },
  };
  const chatStore = {
    initialize: async () => {},
    close: async () => {
      calls.push('chat');
    },
  };
  const journal = {
    initialize: async () => {},
    close: async () => {
      calls.push('journal');
      closing.resolve();
      await release.promise;
    },
  };
  let settled = false;
  const pending = createApp({
    adapter,
    chatStore,
    modelGateway: gateway,
    capabilityOptions: { journal, skillRoots: [] },
  });
  const checked = assert.rejects(pending, (error) => {
    settled = true;
    return error === original;
  });
  try {
    await closing.promise;
    assert.equal(settled, false);
    assert.equal(calls.includes('adapter'), false);
    assert.equal(calls.includes('chat'), false);
  } finally {
    release.resolve();
  }
  await checked;
  assert.deepEqual(calls.toSorted(), ['adapter', 'chat', 'gateway', 'journal']);
});

test('shutdown 和 async dispose 复用并等待异步 close，每个边界只关闭一次', async (t) => {
  const gateway = fakeGateway();
  const started = deferred();
  const release = deferred();
  gateway.close = async () => {
    gateway.closed++;
    started.resolve();
    await release.promise;
  };
  const f = await fixture(t, { modelGateway: gateway, autoStartEmbedded: false });
  // autoStartEmbedded only controls the owned embedded gateway, never an injected boundary.
  assert.equal(gateway.initialized, 1);
  const first = f.app.shutdown();
  assert.equal(f.app.shutdown(), first);
  let disposed = false;
  const disposal = f.app[Symbol.asyncDispose]().then(() => {
    disposed = true;
  });
  try {
    await started.promise;
    assert.equal(disposed, false);
  } finally {
    release.resolve();
  }
  await Promise.all([first, disposal]);
  await f.app.shutdown();
  assert.equal(gateway.closed, 1);
});

test('autoStartEmbedded 严格接受 boolean，错误配置在任何初始化前报错', async () => {
  let initialized = 0;
  const adapter = {
    initialize: async () => {
      initialized++;
    },
    close: async () => {},
  };
  for (const value of [null, 0, 1, 'false', '0', {}, []])
    await assert.rejects(createApp({ adapter, autoStartEmbedded: value }), {
      code: 'INVALID_AUTO_START_EMBEDDED',
    });
  assert.equal(initialized, 0);
});

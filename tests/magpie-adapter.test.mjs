import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import { once } from 'node:events';
import { MagpieAdapter } from '../apps/server/magpie-adapter.mjs';
import { AppError } from '../apps/server/errors.mjs';

const API_KEY = 'fixture-api-secret';
const ADMIN_KEY = 'fixture-admin-secret';
const HIDDEN = 'fixture-private-secret';
const ROOT = { name: 'magpie', version: '0.1.4989' };
const MODEL_BODY = { object: 'list', data: [{ id: 'vendor/model', owned_by: 'vendor' }] };
const USAGE_BODY = {
  period: 'today',
  since: '2026-07-12T00:00:00Z',
  calls: 0,
  input: 0,
  output: 0,
  cache_read: 0,
  cache_write: 0,
  cost: 0,
  unpriced: 0,
  series: [],
  providers: [],
  models: [],
};

function json(response, body, status = 200) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function fixture(t, handler = () => false) {
  const requests = [];
  const server = http.createServer((request, response) => {
    requests.push({ method: request.method, url: request.url, headers: { ...request.headers } });
    if (handler(request, response)) return;
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === '/') json(response, ROOT);
    else if (url.pathname === '/v1/models') json(response, MODEL_BODY);
    else if (url.pathname === '/v1/magpie/usage')
      json(response, { ...USAGE_BODY, period: url.searchParams.get('period') });
    else if (url.pathname === '/v1/magpie/admin/providers') json(response, { providers: [] });
    else if (url.pathname === '/v1/magpie/admin/routing-groups') json(response, { groups: [] });
    else json(response, { error: { message: HIDDEN } }, 404);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  // Every listener is a temporary ephemeral-port fixture. Never use 3425.
  assert.notEqual(server.address().port, 3425);
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  );
  return { address: `http://127.0.0.1:${server.address().port}`, requests, server };
}

function adapterFor(t, options) {
  const adapter = new MagpieAdapter(options);
  t.after(() => adapter.close());
  return adapter;
}

function isError(code, status) {
  return (error) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, code);
    if (status !== undefined) assert.equal(error.status, status);
    assert.equal(error.cause, undefined);
    for (const secret of [API_KEY, ADMIN_KEY, HIDDEN])
      assert.equal(JSON.stringify({ ...error, message: error.message }).includes(secret), false);
    return true;
  };
}

function assertNoSecrets(value) {
  for (const secret of [API_KEY, ADMIN_KEY, HIDDEN])
    assert.equal(JSON.stringify(value).includes(secret), false);
}

const capture = (promise) =>
  promise.then(
    (value) => ({ value }),
    (error) => ({ error }),
  );

test('default status and snapshots are synchronous, anonymous and perform no network I/O', (t) => {
  const native = t.mock.method(http, 'request', () => {
    throw new Error('unexpected I/O');
  });
  const secure = t.mock.method(https, 'request', () => {
    throw new Error('unexpected I/O');
  });
  const adapter = adapterFor(t);
  const status = adapter.status();
  assert.deepEqual(status, {
    connected: false,
    address: 'http://127.0.0.1:3425',
    version: null,
    checkedAt: null,
    inference: 'not_tested',
    channels: {
      models: { state: 'not_connected', error: null },
      usage: { state: 'not_connected', error: null },
      management: { state: 'not_connected', error: null },
    },
    capabilities: {
      modelsRead: false,
      usageRead: false,
      providersRead: false,
      groupsRead: false,
      redactionRead: false,
      pluginsRead: false,
      write: false,
    },
  });
  status.channels.models.state = 'ready';
  status.capabilities.write = true;
  assert.equal(adapter.status().channels.models.state, 'not_connected');
  assert.equal(adapter.status().capabilities.write, false);
  assert.equal(native.mock.callCount(), 0);
  assert.equal(secure.mock.callCount(), 0);
  assert.deepEqual(Object.keys(adapter), []);
});

test('anonymous identity mismatch clears state and never sends either key', async (t) => {
  const site = await fixture(t, (request, response) => {
    if (request.url !== '/') return false;
    json(response, { name: 'other-service', version: '1', error: HIDDEN });
    return true;
  });
  const adapter = adapterFor(t);
  await assert.rejects(
    adapter.connect({ address: site.address, apiKey: API_KEY, adminKey: ADMIN_KEY }),
    isError('MAGPIE_IDENTITY_MISMATCH', 502),
  );
  assert.equal(site.requests.length, 1);
  assert.equal(site.requests[0].url, '/');
  assert.equal(site.requests[0].headers.authorization, undefined);
  assert.equal(adapter.status().connected, false);
  assert.equal(adapter.status().version, null);
  assert.equal(adapter.status().checkedAt, null);
  assertNoSecrets(adapter.status());
  await assert.rejects(adapter.models(), isError('MAGPIE_NOT_CONNECTED', 409));
});

for (const root of [{ name: 'magpie' }, { name: 'magpie', version: 123 }, [], null]) {
  test(`identity requires a string version and object root: ${JSON.stringify(root)}`, async (t) => {
    const site = await fixture(t, (request, response) => {
      if (request.url !== '/') return false;
      json(response, root);
      return true;
    });
    await assert.rejects(
      adapterFor(t).connect({ address: site.address, apiKey: API_KEY }),
      isError('MAGPIE_IDENTITY_MISMATCH', 502),
    );
    assert.equal(site.requests.length, 1);
    assert.equal(site.requests[0].headers.authorization, undefined);
  });
}

test('connect uses native HTTP, anonymous root, isolated Bearer credentials and exact read-only paths', async (t) => {
  const site = await fixture(t);
  const adapter = adapterFor(t);
  const status = await adapter.connect({
    address: `${site.address}/`,
    apiKey: API_KEY,
    adminKey: ADMIN_KEY,
  });
  assert.deepEqual(status, adapter.status());
  assert.equal(status.connected, true);
  assert.equal(status.address, site.address);
  assert.equal(status.version, ROOT.version);
  assert.ok(Number.isFinite(Date.parse(status.checkedAt)));
  assert.equal(status.inference, 'not_tested');
  assert.equal(status.channels.models.state, 'ready');
  assert.equal(status.channels.usage.state, 'ready');
  assert.equal(status.channels.management.state, 'ready');
  assert.equal(status.capabilities.modelsRead, true);
  assert.equal(status.capabilities.usageRead, true);
  assert.equal(status.capabilities.providersRead, true);
  await adapter.models();
  await adapter.usage({ period: '7d', tz: 'Asia/Shanghai' });
  await adapter.providers();
  await adapter.groups();
  assert.equal(adapter.status().capabilities.groupsRead, true);
  assert.equal(site.requests[0].url, '/');
  assert.equal(site.requests[0].headers.authorization, undefined);
  assert.equal(site.requests.filter(({ url }) => url === '/').length, 1);
  assert.equal(site.requests.filter(({ url }) => url.includes('routing-groups')).length, 2);
  assert.ok(site.requests.some(({ url }) => url === '/v1/magpie/usage?period=today&tz=UTC'));
  assert.ok(
    site.requests.some(({ url }) => url === '/v1/magpie/usage?period=7d&tz=Asia%2FShanghai'),
  );
  for (const request of site.requests) {
    assert.equal(request.method, 'GET');
    assert.equal(request.headers.origin, undefined);
    assert.equal(request.headers.cookie, undefined);
    assert.equal(request.headers['sec-fetch-mode'], undefined);
    assert.equal(request.headers['sec-fetch-site'], undefined);
    assert.equal(request.headers['x-api-key'], undefined);
    if (request.url === '/') continue;
    assert.equal(
      request.headers.authorization,
      `Bearer ${request.url.includes('/admin/') ? ADMIN_KEY : API_KEY}`,
    );
  }
  assertNoSecrets(adapter.status());
});

test('apiKey alone never probes management or acts as adminKey', async (t) => {
  const site = await fixture(t);
  const adapter = adapterFor(t);
  const status = await adapter.connect({ address: site.address, apiKey: API_KEY });
  assert.equal(status.connected, true);
  assert.equal(status.channels.management.state, 'auth_required');
  assert.equal(status.capabilities.providersRead, false);
  assert.equal(status.capabilities.groupsRead, false);
  assert.equal(status.channels.models.state, 'ready');
  assert.equal(status.channels.usage.state, 'ready');
  const before = site.requests.length;
  await assert.rejects(adapter.providers(), isError('MAGPIE_ADMIN_KEY_REQUIRED', 502));
  await assert.rejects(adapter.groups(), isError('MAGPIE_ADMIN_KEY_REQUIRED', 502));
  assert.equal(site.requests.length, before);
  assert.equal(
    site.requests.some(({ url }) => url.includes('/admin/')),
    false,
  );
});

test('adminKey alone is never sent to root, model or usage endpoints', async (t) => {
  const site = await fixture(t);
  await adapterFor(t).connect({ address: site.address, adminKey: ADMIN_KEY });
  for (const request of site.requests)
    assert.equal(
      request.headers.authorization,
      request.url.includes('/admin/') ? `Bearer ${ADMIN_KEY}` : undefined,
    );
});

test('whitelist projections exclude keys, accounts, headers, URLs, prompts and request details', async (t) => {
  const secrets = {
    apiKey: API_KEY,
    adminKey: ADMIN_KEY,
    headers: { Authorization: HIDDEN },
    accounts: [{ email: HIDDEN }],
    keys: [HIDDEN],
    sessions: [HIDDEN],
    path: HIDDEN,
    prompts: [HIDDEN],
    details: HIDDEN,
    extraBody: { system: HIDDEN },
  };
  const site = await fixture(t, (request, response) => {
    if (request.url === '/v1/models') {
      json(response, {
        object: 'list',
        ...secrets,
        data: [
          {
            ...secrets,
            id: 'one',
            display_name: 'One',
            owned_by: 'maker',
            context_window: 65_536,
            modalities: { input: ['text', 'image'], output: ['text'] },
            tool_call: false,
          },
        ],
      });
      return true;
    }
    if (request.url.startsWith('/v1/magpie/usage?')) {
      json(response, {
        ...USAGE_BODY,
        ...secrets,
        calls: 2,
        cache_read: 3,
        cache_write: 4,
        series: [{ ...secrets, label: '00:00', time: '2026-07-12T00:00:00Z', calls: 2, cost: 0 }],
        providers: [{ ...secrets, id: 'p', calls: 2, input: 10, output: 20, cost: 0, unpriced: 1 }],
        models: [
          { ...secrets, id: 'p/one', calls: 2, input: 10, output: 20, cost: 0, unpriced: 1 },
        ],
      });
      return true;
    }
    if (request.url === '/v1/magpie/admin/providers') {
      json(response, {
        ...secrets,
        providers: [
          {
            ...secrets,
            id: 'p',
            name: 'Provider',
            off: false,
            chat: `https://private.invalid/${HIDDEN}`,
            responses: 'https://private.invalid/v1',
            anthropic: '',
            gemini: '',
            protocols: [HIDDEN],
            models: [
              { id: 'one', on: true, ...secrets },
              { id: 'hidden-model', on: false },
              { id: 'unknown-model' },
            ],
          },
        ],
      });
      return true;
    }
    if (request.url === '/v1/magpie/admin/routing-groups') {
      json(response, {
        ...secrets,
        groups: [
          {
            ...secrets,
            id: 'g',
            name: 'Group',
            routing: 'fallback',
            members: [`p/one#${HIDDEN}`, 'group/other'],
            memberInfo: [secrets],
          },
        ],
      });
      return true;
    }
    return false;
  });
  const adapter = adapterFor(t);
  await adapter.connect({ address: site.address, apiKey: API_KEY, adminKey: ADMIN_KEY });
  const models = await adapter.models();
  const usage = await adapter.usage();
  const providers = await adapter.providers();
  const groups = await adapter.groups();
  assert.deepEqual(models.models, [
    {
      id: 'one',
      name: 'One',
      ownedBy: 'maker',
      contextWindow: 65_536,
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      toolCall: false,
    },
  ]);
  assert.deepEqual(providers.providers, [
    { id: 'p', name: 'Provider', enabled: true, protocols: ['chat', 'responses'], models: ['one'] },
  ]);
  assert.deepEqual(groups.groups, [
    { id: 'g', name: 'Group', routing: 'fallback', members: ['p/one', 'group/other'] },
  ]);
  assert.equal(usage.scope, 'gateway');
  assert.equal(usage.cacheRead, 3);
  assert.equal(usage.cacheWrite, 4);
  assert.deepEqual(usage.byProvider, [
    { id: 'p', calls: 2, input: 10, output: 20, cost: 0, unpriced: 1 },
  ]);
  assert.deepEqual(usage.byModel, [
    { id: 'p/one', calls: 2, input: 10, output: 20, cost: 0, unpriced: 1 },
  ]);
  assert.deepEqual(
    Object.keys(usage).sort(),
    [
      'period',
      'since',
      'calls',
      'input',
      'output',
      'cacheRead',
      'cacheWrite',
      'cost',
      'unpriced',
      'series',
      'byProvider',
      'byModel',
      'fetchedAt',
      'scope',
    ].sort(),
  );
  for (const result of [models, usage, providers, groups]) {
    assertNoSecrets(result);
    assert.ok(Number.isFinite(Date.parse(result.fetchedAt)));
  }
});

test('unknown numeric and boolean metadata stay null while measured zero remains zero', async (t) => {
  const site = await fixture(t, (request, response) => {
    if (request.url === '/v1/models') {
      json(response, {
        object: 'list',
        data: [{ id: 'gpt-with-tools' }, { id: 'zero', context_window: 0, tool_call: false }],
      });
      return true;
    }
    if (request.url.startsWith('/v1/magpie/usage?')) {
      json(response, {
        period: 'today',
        calls: 0,
        input: '9',
        output: null,
        cost: 0,
        cache_read: 0,
        cache_write: -1,
        unpriced: 0,
        series: [{ label: 'empty', calls: 0 }],
      });
      return true;
    }
    return false;
  });
  const adapter = adapterFor(t);
  await adapter.connect({ address: site.address });
  const { models } = await adapter.models();
  assert.deepEqual(models[0], {
    id: 'gpt-with-tools',
    name: 'gpt-with-tools',
    ownedBy: '',
    contextWindow: null,
    inputModalities: [],
    outputModalities: [],
    toolCall: null,
  });
  assert.equal(models[1].contextWindow, 0);
  assert.equal(models[1].toolCall, false);
  const usage = await adapter.usage();
  assert.equal(usage.calls, 0);
  assert.equal(usage.input, null);
  assert.equal(usage.output, null);
  assert.equal(usage.cost, 0);
  assert.equal(usage.cacheRead, 0);
  assert.equal(usage.cacheWrite, null);
  assert.equal(usage.since, null);
  assert.equal(usage.series[0].calls, 0);
  assert.equal(usage.series[0].input, null);
  assert.equal(usage.series[0].time, null);
});

test('key-scoped ledger aggregates come from by, never named filters or request rows', async (t) => {
  const site = await fixture(t, (request, response) => {
    if (!request.url.startsWith('/v1/magpie/usage?')) return false;
    json(response, {
      period: 'today',
      calls: 1,
      cost: 0,
      rows: [{ prompt: HIDDEN }],
      accounts: [{ id: HIDDEN }],
      providers: [{ id: 'filter-only', name: HIDDEN }],
      by: {
        provider: [{ id: 'p', calls: 1, input: 0 }],
        model: [{ id: 'one', calls: 1, cost: 0 }],
        callerKey: [{ id: HIDDEN, calls: 1 }],
      },
    });
    return true;
  });
  const adapter = adapterFor(t);
  await adapter.connect({ address: site.address, apiKey: API_KEY });
  const usage = await adapter.usage();
  assert.equal(usage.byProvider[0].id, 'p');
  assert.equal(usage.byModel[0].id, 'one');
  assert.equal(usage.since, null);
  assert.equal(usage.scope, 'gateway');
  assertNoSecrets(usage);
  assert.equal(
    site.requests.some(({ url }) => url.includes('/requests')),
    false,
  );
});

for (const [channel, endpoint] of [
  ['models', '/v1/models'],
  ['usage', '/v1/magpie/usage'],
  ['management', '/v1/magpie/admin/providers'],
]) {
  for (const [status, state, code] of [
    [401, 'auth_required', 'MAGPIE_AUTH_REQUIRED'],
    [403, 'forbidden', 'MAGPIE_FORBIDDEN'],
    [404, 'unsupported', 'MAGPIE_UNSUPPORTED'],
  ]) {
    test(`${channel} HTTP ${status} is isolated, sanitized, recorded and never retried`, async (t) => {
      const site = await fixture(t, (request, response) => {
        const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
        if (
          pathname !== endpoint &&
          !(channel === 'management' && pathname === '/v1/magpie/admin/routing-groups')
        )
          return false;
        // Status classification does not require or expose the error MIME/body.
        response.writeHead(status, {
          'Content-Type': 'text/plain',
          'Set-Cookie': `token=${HIDDEN}`,
        });
        response.end(`${API_KEY} ${ADMIN_KEY} ${HIDDEN}`);
        return true;
      });
      const adapter = adapterFor(t);
      const result = await adapter.connect({
        address: site.address,
        apiKey: API_KEY,
        adminKey: ADMIN_KEY,
      });
      assert.equal(result.connected, true);
      assert.equal(result.channels[channel].state, state);
      assert.equal(result.channels[channel].error.code, code);
      for (const other of ['models', 'usage', 'management'].filter((value) => value !== channel))
        assert.equal(result.channels[other].state, 'ready');
      assert.equal(site.requests.filter(({ url }) => url.startsWith(endpoint)).length, 1);
      const read = channel === 'management' ? 'providers' : channel;
      await assert.rejects(adapter[read](), isError(code, 502));
      assert.equal(site.requests.filter(({ url }) => url.startsWith(endpoint)).length, 2);
      assertNoSecrets(adapter.status());
    });
  }
  test(`${channel} total timeout is isolated and root identity still means connected`, async (t) => {
    const site = await fixture(t, (request) => {
      const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
      return (
        pathname === endpoint ||
        (channel === 'management' && pathname === '/v1/magpie/admin/routing-groups')
      );
    });
    const adapter = adapterFor(t, { timeoutMs: 80 });
    const result = await adapter.connect({ address: site.address, adminKey: ADMIN_KEY });
    assert.equal(result.connected, true);
    assert.equal(result.channels[channel].state, 'unavailable');
    assert.equal(result.channels[channel].error.code, 'MAGPIE_TIMEOUT');
    const read = channel === 'management' ? 'providers' : channel;
    await assert.rejects(adapter[read](), isError('MAGPIE_TIMEOUT', 504));
    assert.equal(site.requests.filter(({ url }) => url.startsWith(endpoint)).length, 2);
  });
}

test('management capabilities are independently verified even when one resource fails auth', async (t) => {
  let status = 200;
  const site = await fixture(t, (request, response) => {
    if (request.url !== '/v1/magpie/admin/routing-groups' || status === 200) return false;
    json(response, { error: { message: HIDDEN } }, status);
    return true;
  });
  const adapter = adapterFor(t);
  await adapter.connect({ address: site.address, adminKey: ADMIN_KEY });
  await adapter.groups();
  assert.equal(adapter.status().capabilities.groupsRead, true);
  status = 404;
  await assert.rejects(adapter.groups(), isError('MAGPIE_UNSUPPORTED', 502));
  assert.equal(adapter.status().capabilities.groupsRead, false);
  assert.equal(adapter.status().capabilities.providersRead, true);
  status = 403;
  await assert.rejects(adapter.groups(), isError('MAGPIE_FORBIDDEN', 502));
  assert.equal(adapter.status().capabilities.providersRead, true);
  assert.equal(adapter.status().capabilities.groupsRead, false);
  assert.equal(adapter.status().channels.management.state, 'ready');
  assert.equal(adapter.status().channels.management.error.code, 'MAGPIE_FORBIDDEN');
  status = 200;
  await adapter.groups();
  assert.equal(adapter.status().channels.management.state, 'ready');
});

const protocolCases = [
  [
    'bad JSON',
    'MAGPIE_INVALID_RESPONSE',
    (response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(`{"secret":"${HIDDEN}"`);
    },
  ],
  [
    'invalid UTF-8',
    'MAGPIE_INVALID_RESPONSE',
    (response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(Buffer.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0x22, 0xc0, 0xaf, 0x22, 0x7d]));
    },
  ],
  [
    'non-JSON MIME',
    'MAGPIE_INVALID_CONTENT_TYPE',
    (response) => {
      response.writeHead(200, { 'Content-Type': 'text/plain' });
      response.end(JSON.stringify(MODEL_BODY));
    },
  ],
  [
    'missing MIME',
    'MAGPIE_INVALID_CONTENT_TYPE',
    (response) => response.end(JSON.stringify(MODEL_BODY)),
  ],
  [
    'non-UTF-8 charset',
    'MAGPIE_INVALID_CONTENT_TYPE',
    (response) => {
      response.writeHead(200, { 'Content-Type': 'application/json; charset=iso-8859-1' });
      response.end(JSON.stringify(MODEL_BODY));
    },
  ],
  [
    'compressed body',
    'MAGPIE_INVALID_CONTENT_TYPE',
    (response) => {
      response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
      response.end(JSON.stringify(MODEL_BODY));
    },
  ],
  [
    'large Content-Length',
    'MAGPIE_RESPONSE_TOO_LARGE',
    (response) => {
      response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '999999' });
      response.end('{}');
    },
  ],
  [
    'large chunked body',
    'MAGPIE_RESPONSE_TOO_LARGE',
    (response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.write(' '.repeat(1_025));
      response.end('{}');
    },
  ],
  [
    'redirect',
    'MAGPIE_REDIRECT_REJECTED',
    (response) => {
      response.writeHead(302, { Location: `/do-not-follow?token=${HIDDEN}` });
      response.end(HIDDEN);
    },
  ],
];
for (const [name, code, send] of protocolCases) {
  test(`protocol failure: ${name} is bounded and sanitized without fallback`, async (t) => {
    const site = await fixture(t, (request, response) => {
      if (request.url !== '/v1/models') return false;
      send(response);
      return true;
    });
    const adapter = adapterFor(t, { maxResponseBytes: 1_024 });
    const result = await adapter.connect({ address: site.address, apiKey: API_KEY });
    assert.equal(result.connected, true);
    assert.equal(result.channels.models.state, 'unavailable');
    assert.equal(result.channels.models.error.code, code);
    await assert.rejects(adapter.models(), isError(code, 502));
    assert.equal(site.requests.filter(({ url }) => url === '/v1/models').length, 2);
    assert.equal(
      site.requests.some(({ url }) => url.startsWith('/do-not-follow')),
      false,
    );
    assertNoSecrets(adapter.status());
  });
}

test('JSON suffix MIME is supported and total timeout also covers a continuously flowing response', async (t) => {
  let dribble = false;
  const site = await fixture(t, (request, response) => {
    if (request.url !== '/v1/models') return false;
    response.writeHead(200, { 'Content-Type': 'application/vnd.magpie+json; charset="UTF-8"' });
    if (!dribble) {
      response.end(JSON.stringify(MODEL_BODY));
      return true;
    }
    response.write('{');
    const timer = setInterval(() => response.write(' '), 5);
    response.on('close', () => clearInterval(timer));
    return true;
  });
  const adapter = adapterFor(t, { timeoutMs: 80 });
  await adapter.connect({ address: site.address });
  assert.equal(adapter.status().channels.models.state, 'ready');
  dribble = true;
  const started = performance.now();
  await assert.rejects(adapter.models(), isError('MAGPIE_TIMEOUT', 504));
  assert.ok(performance.now() - started >= 60);
});

for (const [name, body, code] of [
  ['wrong object', { object: 'models', data: [] }, 'MAGPIE_INVALID_RESPONSE'],
  ['missing data', { object: 'list' }, 'MAGPIE_INVALID_RESPONSE'],
  ['nonarray data', { object: 'list', data: {} }, 'MAGPIE_INVALID_RESPONSE'],
  ['missing id', { object: 'list', data: [{}] }, 'MAGPIE_INVALID_RESPONSE'],
  ['numeric id', { object: 'list', data: [{ id: 123 }] }, 'MAGPIE_INVALID_RESPONSE'],
  ['overlong id', { object: 'list', data: [{ id: 'x'.repeat(513) }] }, 'MAGPIE_INVALID_RESPONSE'],
  ['has_more', { object: 'list', has_more: true, data: [] }, 'MAGPIE_MODELS_TRUNCATED'],
  [
    'more than 5000',
    { object: 'list', data: Array.from({ length: 5_001 }, (_, i) => ({ id: `m${i}` })) },
    'MAGPIE_MODELS_TRUNCATED',
  ],
]) {
  test(`models validate ${name} rather than inventing a complete list`, async (t) => {
    const site = await fixture(t, (request, response) => {
      if (request.url !== '/v1/models') return false;
      json(response, body);
      return true;
    });
    const adapter = adapterFor(t);
    await adapter.connect({ address: site.address });
    await assert.rejects(adapter.models(), isError(code, 502));
    assert.equal(adapter.status().capabilities.modelsRead, false);
    if (code === 'MAGPIE_MODELS_TRUNCATED')
      assert.equal(adapter.status().channels.models.state, 'unsupported');
  });
}

test('models accept 5000 bounded entries without mutating stored state via returned arrays', async (t) => {
  const site = await fixture(t, (request, response) => {
    if (request.url !== '/v1/models') return false;
    json(response, {
      object: 'list',
      has_more: false,
      data: Array.from({ length: 5_000 }, (_, index) => ({ id: `m${index}` })),
    });
    return true;
  });
  const adapter = adapterFor(t);
  await adapter.connect({ address: site.address });
  const result = await adapter.models();
  assert.equal(result.models.length, 5_000);
  result.models.length = 0;
  assert.equal((await adapter.models()).models.length, 5_000);
});

test('concurrency is capped at eight without queueing or extra network attempts', async (t) => {
  let hold = false;
  const pending = [];
  const eightSeen = deferred();
  const site = await fixture(t, (request, response) => {
    if (!hold || request.url !== '/v1/models') return false;
    pending.push(response);
    if (pending.length === 8) eightSeen.resolve();
    return true;
  });
  const adapter = adapterFor(t, { timeoutMs: 2_000 });
  await adapter.connect({ address: site.address });
  hold = true;
  const requests = Array.from({ length: 8 }, () => capture(adapter.models()));
  await eightSeen.promise;
  await assert.rejects(adapter.models(), isError('MAGPIE_BUSY', 503));
  assert.equal(pending.length, 8);
  for (const response of pending) json(response, MODEL_BODY);
  const results = await Promise.all(requests);
  assert.ok(results.every(({ value }) => value?.models.length === 1));
  assert.equal(adapter.status().channels.models.state, 'ready');
  assert.equal(site.requests.filter(({ url }) => url === '/v1/models').length, 9);
});

test('disconnect immediately aborts an in-flight read and clears all identity/capabilities', async (t) => {
  let hold = false;
  const seen = deferred();
  const closed = deferred();
  const site = await fixture(t, (request, response) => {
    if (!hold || request.url !== '/v1/models') return false;
    response.on('close', () => closed.resolve());
    seen.resolve();
    return true;
  });
  const adapter = adapterFor(t);
  await adapter.connect({ address: site.address, apiKey: API_KEY, adminKey: ADMIN_KEY });
  hold = true;
  const pending = capture(adapter.models());
  await seen.promise;
  const status = adapter.disconnect();
  const { error } = await pending;
  isError('MAGPIE_CONNECTION_CHANGED', 409)(error);
  await closed.promise;
  assert.equal(status.connected, false);
  assert.equal(status.address, site.address);
  assert.equal(status.version, null);
  assert.equal(status.checkedAt, null);
  assert.ok(
    Object.values(status.channels).every(
      ({ state, error: value }) => state === 'not_connected' && value === null,
    ),
  );
  assert.ok(Object.values(status.capabilities).every((value) => value === false));
  assertNoSecrets(status);
});

test('a new connection supersedes pending identity and old keys never reach either probe', async (t) => {
  const seen = deferred();
  const first = await fixture(t, (request) => {
    if (request.url !== '/') return false;
    seen.resolve();
    return true;
  });
  const second = await fixture(t);
  const adapter = adapterFor(t);
  const old = capture(
    adapter.connect({ address: first.address, apiKey: API_KEY, adminKey: ADMIN_KEY }),
  );
  await seen.promise;
  const status = await adapter.connect({ address: second.address, apiKey: 'new-api' });
  isError('MAGPIE_CONNECTION_CHANGED', 409)((await old).error);
  assert.equal(status.address, second.address);
  assert.equal(status.connected, true);
  assert.equal(adapter.status().address, second.address);
  assert.equal(first.requests.length, 1);
  assert.equal(first.requests[0].headers.authorization, undefined);
  assert.equal(second.requests[0].headers.authorization, undefined);
  for (const request of second.requests.slice(1))
    assert.equal(request.headers.authorization, 'Bearer new-api');
});

test('old read failures and results never overwrite or escape the new connection generation', async (t) => {
  let hold = false;
  const seen = deferred();
  let oldResponse;
  const first = await fixture(t, (request, response) => {
    if (!hold || request.url !== '/v1/models') return false;
    oldResponse = response;
    seen.resolve();
    return true;
  });
  const second = await fixture(t);
  const adapter = adapterFor(t);
  await adapter.connect({ address: first.address, adminKey: ADMIN_KEY });
  hold = true;
  const old = capture(adapter.models());
  await seen.promise;
  const expected = await adapter.connect({ address: second.address });
  json(oldResponse, { object: 'list', data: [{ id: HIDDEN }] });
  isError('MAGPIE_CONNECTION_CHANGED', 409)((await old).error);
  assert.deepEqual(adapter.status(), expected);
  assert.equal((await adapter.models()).models[0].id, 'vendor/model');
});

test('close cancels in-flight requests, removes credentials and is terminal', async (t) => {
  let hold = false;
  const seen = deferred();
  const site = await fixture(t, (request) => {
    if (!hold || request.url !== '/v1/magpie/admin/routing-groups') return false;
    seen.resolve();
    return true;
  });
  const adapter = adapterFor(t);
  await adapter.connect({ address: site.address, apiKey: API_KEY, adminKey: ADMIN_KEY });
  hold = true;
  const pending = capture(adapter.groups());
  await seen.promise;
  adapter.close();
  isError('MAGPIE_CONNECTION_CHANGED', 409)((await pending).error);
  assert.equal(adapter.status().connected, false);
  assertNoSecrets(adapter.status());
  await assert.rejects(adapter.models(), isError('MAGPIE_ADAPTER_CLOSED', 503));
  await assert.rejects(
    adapter.connect({ address: site.address }),
    isError('MAGPIE_ADAPTER_CLOSED', 503),
  );
});

test('input rejects nonliteral loopback, nonroot URLs and every transport override before I/O', async (t) => {
  const native = t.mock.method(http, 'request', () => {
    throw new Error('unexpected I/O');
  });
  const secure = t.mock.method(https, 'request', () => {
    throw new Error('unexpected I/O');
  });
  const adapter = adapterFor(t);
  for (const address of [
    '',
    null,
    1,
    'http://example.com',
    'http://127.1',
    'http://2130706433',
    'http://0177.0.0.1',
    'http://127.0.0.2',
    'http://localhost.',
    'http://[::ffff:127.0.0.1]',
    'http://localhost:0',
    'http://127.0.0.1:00000',
    'http://127.0.0.1:65536',
    'http://u:p@localhost',
    'http://localhost?key=x',
    'http://localhost?',
    'http://localhost#',
    'http://localhost/v1',
    'http://localhost/./',
    'http://localhost/%2f',
    'http://localhost//',
    ' http://localhost',
    'http://localhost/ ',
    'http://local\nhost',
    'ftp://localhost',
    'http:localhost',
  ]) {
    await assert.rejects(adapter.connect({ address }), isError('MAGPIE_INVALID_INPUT', 400));
  }
  for (const options of [
    null,
    [],
    { address: 'http://localhost', headers: {} },
    { address: 'http://localhost', path: '/v1/models' },
    { address: 'http://localhost', cookie: 'x' },
  ])
    await assert.rejects(adapter.connect(options), isError('MAGPIE_INVALID_INPUT', 400));
  assert.equal(native.mock.callCount(), 0);
  assert.equal(secure.mock.callCount(), 0);
});

test('accepted literal loopback address spellings normalize without making a connection', async (t) => {
  const roots = [];
  t.mock.method(http, 'request', (url) => {
    roots.push(url.origin);
    throw new Error(HIDDEN);
  });
  t.mock.method(https, 'request', (url) => {
    roots.push(url.origin);
    throw new Error(HIDDEN);
  });
  const adapter = adapterFor(t);
  for (const [address, expected] of [
    ['http://localhost', 'http://localhost'],
    ['https://localhost:443/', 'https://localhost'],
    ['http://127.0.0.1:80', 'http://127.0.0.1'],
    ['http://[::1]:3425/', 'http://[::1]:3425'],
    ['https://[::1]', 'https://[::1]'],
  ]) {
    await assert.rejects(adapter.connect({ address }), isError('MAGPIE_UNAVAILABLE', 503));
    assert.equal(roots.at(-1), expected);
  }
});

test('key bounds and controls reject before root request and a 4096-byte key is accepted', async (t) => {
  const site = await fixture(t);
  const adapter = adapterFor(t);
  for (const name of ['apiKey', 'adminKey']) {
    for (const value of [
      null,
      1,
      {},
      'x'.repeat(4_097),
      'abc\rdef',
      'abc\ndef',
      'abc\tdef',
      'abc\0def',
      '\u007f',
      '\u009f',
    ])
      await assert.rejects(
        adapter.connect({ address: site.address, [name]: value }),
        isError('MAGPIE_INVALID_INPUT', 400),
      );
  }
  assert.equal(site.requests.length, 0);
  await adapter.connect({ address: site.address, apiKey: 'x'.repeat(4_096) });
  assert.equal(site.requests[0].headers.authorization, undefined);
  assert.equal(site.requests[1].headers.authorization.length, 4_103);
});

test('new invalid connect still invalidates the previous generation and credentials', async (t) => {
  const site = await fixture(t);
  const adapter = adapterFor(t);
  await adapter.connect({ address: site.address, apiKey: API_KEY, adminKey: ADMIN_KEY });
  const before = site.requests.length;
  await assert.rejects(
    adapter.connect({ address: 'https://outside.invalid' }),
    isError('MAGPIE_INVALID_INPUT', 400),
  );
  assert.equal(adapter.status().connected, false);
  await assert.rejects(adapter.groups(), isError('MAGPIE_NOT_CONNECTED', 409));
  assert.equal(site.requests.length, before);
});

test('usage validates period and Intl timezone, never accepting arbitrary query fields', async (t) => {
  const site = await fixture(t);
  const adapter = adapterFor(t);
  await adapter.connect({ address: site.address });
  const before = site.requests.length;
  for (const options of [
    null,
    [],
    { period: 'all' },
    { period: 7 },
    { period: '../requests' },
    { tz: '' },
    { tz: 'Not/AZone' },
    { tz: 'x'.repeat(81) },
    { tz: 'UTC\n' },
    { tz: null },
    { period: 'today', path: '/requests' },
    { limit: 100 },
  ])
    await assert.rejects(adapter.usage(options), isError('MAGPIE_INVALID_INPUT', 400));
  assert.equal(site.requests.length, before);
  assert.equal(adapter.status().channels.usage.state, 'ready');
  for (const period of ['today', '7d', '30d'])
    assert.equal((await adapter.usage({ period, tz: 'UTC' })).period, period);
});

for (const [name, body] of [
  ['fileError', { providers: [], fileError: `${HIDDEN} ${API_KEY}` }],
  ['fetching', { providers: [], fetching: true }],
]) {
  test(`provider ${name} reports partial/unavailable rather than a complete empty catalog`, async (t) => {
    const site = await fixture(t, (request, response) => {
      if (request.url !== '/v1/magpie/admin/providers') return false;
      json(response, body);
      return true;
    });
    const adapter = adapterFor(t);
    const status = await adapter.connect({ address: site.address, adminKey: ADMIN_KEY });
    assert.equal(status.connected, true);
    assert.equal(status.capabilities.providersRead, false);
    assert.equal(status.capabilities.groupsRead, true);
    assert.equal(status.channels.management.state, 'ready');
    assert.equal(status.channels.management.error.code, 'MAGPIE_PARTIAL_RESPONSE');
    await assert.rejects(adapter.providers(), isError('MAGPIE_PARTIAL_RESPONSE', 503));
    assertNoSecrets(adapter.status());
  });
}

for (const [method, body] of [
  ['providers', null],
  ['providers', { providers: null }],
  ['providers', {}],
  ['providers', { providers: [{ id: 'p' }] }],
  ['providers', { providers: [{ id: 'p', models: null }] }],
  [
    'providers',
    {
      providers: [
        { id: 'p', models: [] },
        { id: 'p', models: [] },
      ],
    },
  ],
  ['groups', null],
  ['groups', { groups: null }],
  ['groups', {}],
  ['groups', { groups: [{ id: 'g' }] }],
  ['groups', { groups: [{ id: 'g', members: null }] }],
  [
    'groups',
    {
      groups: [
        { id: 'g', members: [] },
        { id: 'g', members: [] },
      ],
    },
  ],
  ['models', { object: 'list', data: [{ id: 'same' }, { id: 'same' }] }],
]) {
  test(`${method} rejects missing/null required collections and duplicate root ids: ${JSON.stringify(body)}`, async (t) => {
    const endpoint = {
      providers: '/v1/magpie/admin/providers',
      groups: '/v1/magpie/admin/routing-groups',
      models: '/v1/models',
    }[method];
    const site = await fixture(t, (request, response) => {
      if (request.url !== endpoint) return false;
      json(response, body);
      return true;
    });
    const adapter = adapterFor(t);
    await adapter.connect({ address: site.address, adminKey: ADMIN_KEY });
    await assert.rejects(adapter[method](), isError('MAGPIE_INVALID_RESPONSE', 502));
  });
}

test('model metadata uses verified display_name/modalities and context fields, not guessed aliases', async (t) => {
  const site = await fixture(t, (request, response) => {
    if (request.url !== '/v1/models') return false;
    json(response, {
      object: 'list',
      data: [
        {
          id: 'one',
          display_name: 'One',
          context_window: 100,
          context_length: 200,
          modalities: { input: ['audio'], output: ['text'] },
          tool_call: true,
        },
        {
          id: 'two',
          name: HIDDEN,
          input_modalities: [HIDDEN],
          output_modalities: [HIDDEN],
          context_length: 300,
          tools: true,
        },
      ],
    });
    return true;
  });
  const adapter = adapterFor(t);
  await adapter.connect({ address: site.address });
  const { models } = await adapter.models();
  assert.equal(models[0].name, 'One');
  assert.equal(models[0].contextWindow, 100);
  assert.deepEqual(models[0].inputModalities, ['audio']);
  assert.equal(models[0].toolCall, true);
  assert.equal(models[1].name, 'two');
  assert.equal(models[1].contextWindow, 300);
  assert.deepEqual(models[1].inputModalities, []);
  assert.deepEqual(models[1].outputModalities, []);
  assert.equal(models[1].toolCall, null);
  assertNoSecrets(models);
});

test('provider nullable enabled is not guessed and member account pins are removed and deduplicated', async (t) => {
  const site = await fixture(t, (request, response) => {
    if (request.url === '/v1/magpie/admin/providers') {
      json(response, {
        providers: [
          {
            id: 'p',
            name: 'Provider',
            models: [],
            enabled: true,
            protocols: [HIDDEN],
            decide: HIDDEN,
          },
        ],
      });
      return true;
    }
    if (request.url === '/v1/magpie/admin/routing-groups') {
      json(response, {
        groups: [
          {
            id: 'g',
            name: 'Group',
            members: [`p/one#${HIDDEN}`, 'p/one#other-account', 'group/other'],
          },
        ],
        accounts: { p: [HIDDEN] },
        gatewayKeys: [HIDDEN],
      });
      return true;
    }
    return false;
  });
  const adapter = adapterFor(t);
  await adapter.connect({ address: site.address, adminKey: ADMIN_KEY });
  assert.deepEqual((await adapter.providers()).providers, [
    { id: 'p', name: 'Provider', enabled: null, protocols: [], models: [] },
  ]);
  const result = await adapter.groups();
  assert.deepEqual(result.groups, [
    { id: 'g', name: 'Group', routing: '', members: ['p/one', 'group/other'] },
  ]);
  assertNoSecrets(result);
});

test('localhost resolves only to loopback and remains the real HTTP Host', async (t) => {
  const site = await fixture(t);
  const adapter = adapterFor(t);
  const address = site.address.replace('127.0.0.1', 'localhost');
  await adapter.connect({ address });
  assert.equal(adapter.status().connected, true);
  assert.ok(site.requests.every(({ headers }) => headers.host === new URL(address).host));
});

test('anonymous root protocol failure clears an existing identity and never reaches credentialed probes', async (t) => {
  let invalid = false;
  const site = await fixture(t, (request, response) => {
    if (!invalid || request.url !== '/') return false;
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(`{"secret":"${HIDDEN}"`);
    return true;
  });
  const adapter = adapterFor(t);
  await adapter.connect({ address: site.address, apiKey: API_KEY });
  invalid = true;
  const before = site.requests.length;
  await assert.rejects(
    adapter.connect({ address: site.address, apiKey: API_KEY, adminKey: ADMIN_KEY }),
    isError('MAGPIE_INVALID_RESPONSE', 502),
  );
  assert.equal(site.requests.length, before + 1);
  assert.equal(site.requests.at(-1).headers.authorization, undefined);
  assert.equal(adapter.status().connected, false);
  assert.equal(adapter.status().version, null);
});

test('interrupted responses yield a sanitized protocol failure and later successful reads recover the channel', async (t) => {
  let interrupt = false;
  const site = await fixture(t, (request, response) => {
    if (!interrupt || request.url !== '/v1/models') return false;
    response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '999' });
    response.flushHeaders();
    response.write('{');
    setImmediate(() => response.destroy(new Error(HIDDEN)));
    return true;
  });
  const adapter = adapterFor(t);
  await adapter.connect({ address: site.address });
  interrupt = true;
  await assert.rejects(adapter.models(), isError('MAGPIE_RESPONSE_INTERRUPTED', 502));
  assert.equal(adapter.status().channels.models.state, 'unavailable');
  interrupt = false;
  await adapter.models();
  assert.deepEqual(adapter.status().channels.models, { state: 'ready', error: null });
  assert.equal(adapter.status().capabilities.modelsRead, true);
});

test('connect probes models, usage and both configured management resources in parallel after anonymous root', async (t) => {
  const pending = [];
  const allSeen = deferred();
  const site = await fixture(t, (request, response) => {
    if (request.url === '/') return false;
    pending.push({ request, response });
    if (pending.length === 4) allSeen.resolve();
    return true;
  });
  const adapter = adapterFor(t, { timeoutMs: 1_000 });
  const connecting = adapter.connect({
    address: site.address,
    apiKey: API_KEY,
    adminKey: ADMIN_KEY,
  });
  await allSeen.promise;
  assert.equal(site.requests[0].url, '/');
  assert.equal(site.requests[0].headers.authorization, undefined);
  assert.equal(pending.length, 4);
  for (const { request, response } of pending) {
    if (request.url === '/v1/models') json(response, MODEL_BODY);
    else if (request.url.startsWith('/v1/magpie/usage?')) json(response, USAGE_BODY);
    else if (request.url.endsWith('/providers')) json(response, { providers: [] });
    else json(response, { groups: [] });
  }
  const status = await connecting;
  assert.equal(status.capabilities.modelsRead, true);
  assert.equal(status.capabilities.usageRead, true);
  assert.equal(status.capabilities.providersRead, true);
  assert.equal(status.capabilities.groupsRead, true);
});

test('usage captures its generation immediately, including before its first microtask', async (t) => {
  const site = await fixture(t);
  const adapter = adapterFor(t);
  await adapter.connect({ address: site.address });
  const old = capture(adapter.usage());
  adapter.disconnect();
  await adapter.connect({ address: site.address });
  isError('MAGPIE_CONNECTION_CHANGED', 409)((await old).error);
  assert.equal(adapter.status().connected, true);
  assert.equal(adapter.status().channels.usage.state, 'ready');
});

test('connect bounds root plus all probes to twenty seconds even with a larger configured request timeout', async (t) => {
  const rootSeen = deferred();
  const probesSeen = deferred();
  let rootResponse;
  let probes = 0;
  const site = await fixture(t, (request, response) => {
    if (request.url === '/') {
      rootResponse = response;
      rootSeen.resolve();
    } else {
      probes += 1;
      if (probes === 4) probesSeen.resolve();
    }
    return true;
  });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const adapter = adapterFor(t, { timeoutMs: 60_000 });
  const connecting = adapter.connect({ address: site.address, adminKey: ADMIN_KEY });
  await rootSeen.promise;
  now = 15_000;
  t.mock.timers.tick(15_000);
  json(rootResponse, ROOT);
  await probesSeen.promise;
  now = 20_000;
  t.mock.timers.tick(5_000);
  const status = await connecting;
  assert.equal(status.connected, true);
  for (const { state, error } of Object.values(status.channels)) {
    assert.equal(state, 'unavailable');
    assert.equal(error.code, 'MAGPIE_TIMEOUT');
  }
});

test('constructor rejects unsupported options and invalid request limits', () => {
  for (const options of [
    null,
    [],
    { headers: {} },
    { address: 'http://localhost' },
    { timeoutMs: 0 },
    { timeoutMs: -1 },
    { timeoutMs: 0.5 },
    { timeoutMs: Infinity },
    { timeoutMs: 2_147_483_648 },
    { maxResponseBytes: 0 },
    { maxResponseBytes: -1 },
    { maxResponseBytes: 1.5 },
    { maxResponseBytes: '1024' },
  ])
    assert.throws(() => new MagpieAdapter(options), isError('MAGPIE_INVALID_INPUT', 400));
});

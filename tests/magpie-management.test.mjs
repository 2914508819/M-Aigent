import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, access, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { EmbeddedMagpieManagement } from '../apps/server/magpie-management.mjs';
import { AppError } from '../apps/server/errors.mjs';

const HIDDEN = 'fixture-private-secret';
const TOKEN = 'fixture-provider-token';
const ENDPOINT = `https://private.invalid/${HIDDEN}`;
const PRIVATE_PATH = `/fixture/private/${HIDDEN}`;
const clone = (value) => structuredClone(value);
function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const capture = (promise) =>
  promise.then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
function noSecrets(value) {
  const serialized = JSON.stringify(value);
  for (const secret of [HIDDEN, TOKEN, ENDPOINT, PRIVATE_PATH])
    assert.equal(serialized.includes(secret), false, `unexpected secret in ${serialized}`);
}
function errorIs(code, status) {
  return (error) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, code);
    if (status !== undefined) assert.equal(error.status, status);
    assert.deepEqual(error.details, {});
    assert.equal(error.cause, undefined);
    noSecrets({ ...error, message: error.message });
    return true;
  };
}

function provider(id = 'p') {
  return {
    id,
    name: 'Provider',
    preset: '',
    off: false,
    chat: ENDPOINT,
    responses: '',
    anthropic: '',
    gemini: '',
    key: { set: true, masked: TOKEN, optional: false },
    balanceToken: { set: true, takes: true },
    routing: 'order',
    affinity: 'strict',
    sink: true,
    chosen: ['one'],
    models: [
      {
        id: 'one',
        name: 'One',
        on: true,
        images: true,
        headers: { Authorization: TOKEN },
        system: HIDDEN,
      },
      { id: 'two', name: 'Two', on: false, efforts: ['low', 'high'] },
    ],
    outputs: { one: 100, hidden: 200 },
    compacts: { '*': 1000, hidden: 500 },
    headers: { Authorization: TOKEN },
    extraBody: { system: HIDDEN },
    fallback: ['hidden/model'],
    contexts: { '*': 32768 },
    proxy: `http://user:${TOKEN}@private.invalid`,
    accountNames: { [HIDDEN]: HIDDEN },
    accountModels: { [HIDDEN]: ['one'] },
    nativeCompaction: true,
    passUserAgent: false,
    streamOff: true,
    resolve: { 'private.invalid': ['192.0.2.1'] },
    vertex: { project: HIDDEN, credentials: PRIVATE_PATH },
    accounts: [{ secret: HIDDEN }],
    privateValue: HIDDEN,
  };
}
function group(id = 'g') {
  return {
    id,
    name: 'Group',
    routing: 'order',
    members: [`p/one#${HIDDEN}`, 'p/one#other-account', 'p/two'],
    accounts: [HIDDEN],
    keys: [TOKEN],
    affinity: 'strict',
    sink: true,
    rules: [{ use: `p/one#${HIDDEN}`, intent: HIDDEN }],
    off: ['p/two'],
    weights: { [`p/one#${HIDDEN}`]: 3 },
    memberInfo: [{ account: HIDDEN, error: TOKEN }],
    privateValue: HIDDEN,
  };
}
function usage(period) {
  return {
    period,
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
    prompts: [HIDDEN],
    accounts: [{ id: TOKEN }],
  };
}
function fixture(t, options = {}) {
  const calls = [];
  const data = {
    providers: [provider()],
    groups: [group()],
    settings: {
      theme: 'dark',
      lang: 'zh',
      redact: true,
      redactPersonal: true,
      redactShape: false,
      hideRequestText: true,
      noStats: true,
      noUsageStats: false,
      groupSink: true,
      groupFirstToken: 20,
      groupPatience: 45,
      redactRules: [{ kind: 'API_KEY', prefix: 'fixture_' }],
      dir: PRIVATE_PATH,
      gateway: ENDPOINT,
      lanKey: TOKEN,
      githubToken: TOKEN,
      proxy: `http://user:${TOKEN}@private.invalid`,
      otel: { endpoint: ENDPOINT, headers: { Authorization: TOKEN } },
      currency: 'cny',
      colorblind: true,
      noAutoUpdate: true,
      redactWords: [HIDDEN],
      disabledModels: [HIDDEN],
      secret: HIDDEN,
    },
    plugins: [
      {
        spec: '@scope/plugin@1.2.3',
        off: false,
        ownName: 'Plugin',
        error: '',
        options: { token: TOKEN },
        providers: [HIDDEN],
      },
    ],
  };
  const state = {
    mode: 'embedded',
    state: 'stopped',
    pid: null,
    address: null,
    webAddress: null,
    version: null,
    error: null,
  };
  let startCount = 0,
    stopCount = 0,
    closeCount = 0;
  const runtime = {
    status() {
      return clone(state);
    },
    async start() {
      startCount++;
      calls.push({ kind: 'start' });
      if (options.start) return options.start(state);
      Object.assign(state, {
        state: 'running',
        pid: 4321,
        address: 'http://127.0.0.1:48291',
        webAddress: 'http://127.0.0.1:48292',
        version: 'fixture-1',
        error: null,
      });
      return clone(state);
    },
    async stop() {
      stopCount++;
      calls.push({ kind: 'stop' });
      Object.assign(state, {
        state: 'stopped',
        pid: null,
        address: null,
        webAddress: null,
        version: null,
        error: null,
      });
      return clone(state);
    },
    async close() {
      closeCount++;
      await this.stop();
    },
    async request(requestPath, requestOptions) {
      const { method, body } = requestOptions;
      calls.push({ kind: 'request', path: requestPath, options: clone(requestOptions) });
      if (options.request) {
        const override = await options.request(requestPath, requestOptions, data, state);
        if (override !== undefined) return clone(override);
      }
      if (method === 'GET') {
        const resources = {
          '/api/providers': () => ({ providers: data.providers }),
          '/api/groups': () => ({ groups: data.groups }),
          '/api/settings': () => data.settings,
          '/api/plugins': () => ({ plugins: data.plugins }),
        };
        assert.ok(Object.hasOwn(resources, requestPath), `unexpected read ${requestPath}`);
        return clone(resources[requestPath]());
      }
      assert.equal(method, 'POST');
      switch (requestPath) {
        case '/api/provider/save': {
          assert.ok(Array.isArray(body.models));
          assert.ok(body.models.every((m) => typeof m === 'string'));
          assert.notEqual(typeof body.key, 'object');
          assert.equal(body.balanceToken, undefined);
          const old = data.providers.find((row) => row.id === (body.from ?? body.id));
          const models = (old?.models ?? []).map((m) => ({ ...m, on: body.models.includes(m.id) }));
          for (const id of body.models)
            if (!models.some((m) => m.id === id)) models.push({ id, name: id, on: true });
          const saved = {
            ...body,
            models,
            off: old?.off ?? false,
            key: { set: !!(body.key || old?.key?.set), masked: TOKEN, optional: false },
            balanceToken: old?.balanceToken ?? { set: false, takes: false },
            chosen: body.models,
          };
          if (old) data.providers[data.providers.indexOf(old)] = saved;
          else data.providers.push(saved);
          break;
        }
        case '/api/provider/off':
        case '/api/provider/on':
          data.providers.find((row) => row.id === body.id).off = requestPath.endsWith('/off');
          break;
        case '/api/providers/delete':
          assert.deepEqual(Object.keys(body), ['ids']);
          data.providers = data.providers.filter((row) => !body.ids.includes(row.id));
          break;
        case '/api/groups/save': {
          assert.equal(body.new, undefined);
          const old = data.groups.find((row) => row.id === (body.from ?? body.id));
          if (old) data.groups[data.groups.indexOf(old)] = clone(body);
          else data.groups.push(clone(body));
          break;
        }
        case '/api/groups/delete':
          data.groups = data.groups.filter((row) => row.id !== body.id);
          break;
        case '/api/settings':
          Object.assign(data.settings, clone(body));
          break;
        case '/api/settings/redact-rules':
          data.settings.redactRules = clone(body.rules);
          break;
        case '/api/plugins/add':
          data.plugins.push({
            spec: body.spec.includes('@') ? body.spec : `${body.spec}@latest`,
            off: false,
          });
          break;
        case '/api/plugins/off':
          data.plugins.find((row) => row.spec === body.spec).off = body.off;
          break;
        case '/api/plugins/remove':
          data.plugins = data.plugins.filter((row) => row.spec !== body.spec);
          break;
        default:
          assert.fail(`unexpected write ${requestPath}`);
      }
      // This deliberately contains only secrets: writes must ignore it, then
      // fresh-read and project, not return mutation response bodies.
      return { key: TOKEN, body: HIDDEN, path: PRIVATE_PATH };
    },
    async gatewayRequest(requestPath, requestOptions) {
      const { signal, ...rest } = requestOptions ?? {};
      calls.push({
        kind: 'gateway',
        path: requestPath,
        options: clone(rest),
        hasSignal: Boolean(signal),
      });
      if (options.gateway) {
        const override = await options.gateway(requestPath, requestOptions, data);
        if (override !== undefined) return clone(override);
      }
      if (requestPath === '/v1/models')
        return {
          object: 'list',
          data: [
            {
              id: 'p/one',
              display_name: 'One',
              owned_by: 'p',
              context_window: 65536,
              modalities: { input: ['text', 'image'], output: ['text'] },
              tool_call: true,
              key: TOKEN,
              headers: { Authorization: TOKEN },
            },
          ],
        };
      assert.ok(requestPath.startsWith('/v1/magpie/usage?'));
      return usage(new URLSearchParams(requestPath.split('?')[1]).get('period'));
    },
  };
  const management = new EmbeddedMagpieManagement({
    runtime,
    ...(options.dataDirectory ? { dataDirectory: options.dataDirectory } : {}),
  });
  t.after(() => management.close());
  return {
    management,
    runtime,
    calls,
    data,
    state,
    counts: () => ({ startCount, stopCount, closeCount }),
    posts: () => calls.filter((call) => call.kind === 'request' && call.options.method === 'POST'),
  };
}

test('constructor validates private dependency and default status is synchronous and detached', (t) => {
  for (const input of [
    undefined,
    null,
    [],
    {},
    { runtime: {} },
    { runtime: {}, address: ENDPOINT },
  ])
    assert.throws(() => new EmbeddedMagpieManagement(input), errorIs('MAGPIE_INVALID_INPUT', 400));
  const f = fixture(t);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(Object.keys(f.management), []);
  const status = f.management.status();
  assert.equal(status.mode, 'embedded');
  assert.equal(status.state, 'stopped');
  assert.equal(status.pid, null);
  assert.equal(status.address, null);
  assert.equal(status.webAddress, null);
  assert.equal(status.error, null);
  assert.equal(status.connected, false);
  assert.equal(status.inference, 'not_tested');
  assert.ok(Object.values(status.capabilities).every((v) => v === false));
  status.capabilities.write = true;
  assert.equal(f.management.status().capabilities.write, false);
  noSecrets(status);
});

test('initialize starts private runtime and probes all six fixed read channels without credentials or inference', async (t) => {
  const f = fixture(t);
  const status = await f.management.initialize();
  assert.equal(status.connected, true);
  assert.equal(status.state, 'running');
  assert.equal(status.version, 'fixture-1');
  assert.equal(status.pid, 4321);
  assert.equal(status.inference, 'not_tested');
  assert.ok(Number.isFinite(Date.parse(status.checkedAt)));
  assert.ok(Object.values(status.capabilities).every((v) => v === true));
  assert.deepEqual(
    f.calls
      .filter((c) => c.kind === 'request')
      .map((c) => c.path)
      .sort(),
    ['/api/groups', '/api/plugins', '/api/providers', '/api/settings'],
  );
  assert.deepEqual(
    f.calls
      .filter((c) => c.kind === 'gateway')
      .map((c) => c.path)
      .sort(),
    ['/v1/magpie/usage?period=today&tz=UTC', '/v1/models'],
  );
  for (const call of f.calls.filter((c) => c.options))
    assert.deepEqual(call.options, { method: 'GET' });
  assert.equal(f.posts().length, 0);
  noSecrets(status);
});

test('initialize exposes sanitized failed status; explicit connect propagates only stable error', async (t) => {
  const f = fixture(t, {
    start: async (state) => {
      state.state = 'failed';
      state.error = { code: 'MAGPIE_START_FAILED', message: `${TOKEN} ${PRIVATE_PATH}` };
      throw new AppError(
        503,
        'MAGPIE_START_FAILED',
        `${HIDDEN} ${TOKEN}`,
        { path: PRIVATE_PATH },
        { cause: new Error(TOKEN) },
      );
    },
  });
  const status = await f.management.initialize();
  assert.equal(status.state, 'failed');
  assert.equal(status.connected, false);
  assert.equal(status.error.code, 'MAGPIE_START_FAILED');
  noSecrets(status);
  await assert.rejects(f.management.connect({}), errorIs('MAGPIE_START_FAILED', 503));
  assert.equal(
    f.calls.some((call) => call.kind === 'request'),
    false,
  );
});

test('invalid connect values perform no runtime actions and never accept transport overrides', async (t) => {
  const f = fixture(t);
  for (const value of [
    null,
    [],
    { address: ENDPOINT },
    { apiKey: TOKEN },
    { adminKey: TOKEN },
    { method: 'POST' },
    { path: '/' },
    { headers: {} },
    { runtime: f.runtime },
  ])
    await assert.rejects(f.management.connect(value), errorIs('MAGPIE_INVALID_INPUT', 400));
  assert.equal(f.calls.length, 0);
});

test('channel failures remain isolated, sanitized and recover on a fresh read', async (t) => {
  let broken = true;
  const f = fixture(t, {
    request: async (p) => {
      if (broken && p === '/api/settings') throw new Error(`${PRIVATE_PATH} ${TOKEN}`);
    },
  });
  const status = await f.management.initialize();
  assert.equal(status.connected, true);
  assert.equal(status.capabilities.redactionRead, false);
  assert.equal(status.capabilities.providersRead, true);
  assert.equal(status.capabilities.write, false);
  assert.equal(status.channels.management.state, 'ready');
  assert.equal(status.channels.management.error.code, 'MAGPIE_MANAGEMENT_FAILED');
  noSecrets(status);
  await assert.rejects(f.management.settings(), errorIs('MAGPIE_MANAGEMENT_FAILED', 502));
  broken = false;
  await f.management.settings();
  assert.equal(f.management.status().capabilities.write, true);
  assert.equal(f.management.status().channels.management.error, null);
});

test('provider/group/settings/plugin projections exclude endpoint, key, hidden members and plugin error detail', async (t) => {
  const f = fixture(t);
  f.data.plugins[0].error = `failed to load ${PRIVATE_PATH} with ${TOKEN}`;
  f.data.plugins.push({ spec: PRIVATE_PATH, off: true, ownName: PRIVATE_PATH, error: TOKEN });
  await f.management.initialize();
  const providers = await f.management.providers();
  assert.deepEqual(providers.providers, [
    { id: 'p', name: 'Provider', enabled: true, protocols: ['chat'], models: ['one'] },
  ]);
  const groups = await f.management.groups();
  assert.deepEqual(groups.groups, [
    { id: 'g', name: 'Group', routing: 'order', members: ['p/one', 'p/two'] },
  ]);
  const settings = await f.management.settings();
  assert.deepEqual(
    Object.keys(settings.settings).sort(),
    [
      'theme',
      'lang',
      'redact',
      'redactPersonal',
      'redactShape',
      'hideRequestText',
      'noStats',
      'noUsageStats',
      'groupSink',
      'groupFirstToken',
      'groupPatience',
    ].sort(),
  );
  assert.deepEqual(settings.redactRules, [{ kind: 'API_KEY', prefix: 'fixture_' }]);
  const plugins = await f.management.plugins();
  assert.deepEqual(plugins.plugins[0], {
    id: '@scope/plugin@1.2.3',
    spec: '@scope/plugin@1.2.3',
    on: true,
    error: '插件加载失败。',
    title: 'Plugin',
  });
  assert.match(plugins.plugins[1].id, /^restricted-[a-f0-9]{24}$/u);
  assert.deepEqual(plugins.plugins[1], {
    id: plugins.plugins[1].id,
    spec: '',
    on: false,
    error: '插件加载失败。',
    title: '受限插件',
  });
  for (const result of [providers, groups, settings, plugins]) {
    noSecrets(result);
    assert.ok(Number.isFinite(Date.parse(result.fetchedAt)));
  }
  assert.equal((await f.management.providers()).providers[0].name, 'Provider');
});

test('gateway model and usage projections remain old DTOs and never infer missing metadata', async (t) => {
  const f = fixture(t);
  await f.management.initialize();
  const result = await f.management.models();
  assert.deepEqual(result.models, [
    {
      id: 'p/one',
      name: 'One',
      ownedBy: 'p',
      contextWindow: 65536,
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      toolCall: true,
    },
  ]);
  const read = await f.management.usage({ period: '7d', tz: 'Asia/Shanghai' });
  assert.equal(read.scope, 'gateway');
  assert.equal(read.period, '7d');
  assert.equal(read.calls, 0);
  assert.equal(read.cacheRead, 0);
  assert.equal(read.cost, 0);
  assert.ok(f.calls.some((c) => c.path === '/v1/magpie/usage?period=7d&tz=Asia%2FShanghai'));
  noSecrets(read);
  noSecrets(result);
});

test('usage reads key-scoped ledger by aggregates and validates only period/timezone options', async (t) => {
  const f = fixture(t, {
    gateway: async (p) => {
      if (p.startsWith('/v1/magpie/usage?'))
        return {
          period: new URLSearchParams(p.split('?')[1]).get('period'),
          calls: 0,
          providers: [{ id: HIDDEN }],
          by: { provider: [{ id: 'p', calls: 1 }], model: [{ id: 'm', cost: 0 }] },
          rows: [{ body: HIDDEN }],
        };
    },
  });
  await f.management.initialize();
  const result = await f.management.usage();
  assert.equal(result.byProvider[0].id, 'p');
  assert.equal(result.byModel[0].id, 'm');
  assert.equal(result.since, null);
  noSecrets(result);
  const count = f.calls.length;
  for (const value of [
    null,
    [],
    { period: 'all' },
    { period: 7 },
    { period: null },
    { tz: null },
    { tz: 'Not/AZone' },
    { tz: '' },
    { tz: 'UTC\n' },
    { tz: 'x'.repeat(81) },
    { limit: 1 },
    { path: '/api/providers' },
  ])
    await assert.rejects(f.management.usage(value), errorIs('MAGPIE_INVALID_INPUT', 400));
  assert.equal(f.calls.length, count);
});

test('provider edits fresh-read full row, preserve hidden fields and metadata, and keep blank key write-only', async (t) => {
  const f = fixture(t);
  await f.management.initialize();
  f.data.providers[0].headers.Authorization = 'new-hidden-header';
  f.data.providers[0].privateValue = 'latest-hidden-value';
  const result = await f.management.saveProvider({ id: 'p', from: 'p', name: 'Changed', key: '' });
  const post = f.posts()[0];
  assert.equal(post.path, '/api/provider/save');
  assert.equal(post.options.body.name, 'Changed');
  assert.equal(post.options.body.chat, ENDPOINT);
  assert.equal(post.options.body.headers.Authorization, 'new-hidden-header');
  assert.equal(post.options.body.privateValue, 'latest-hidden-value');
  assert.deepEqual(post.options.body.accountModels, { [HIDDEN]: ['one'] });
  assert.equal(post.options.body.key, undefined);
  assert.equal(post.options.body.balanceToken, undefined);
  assert.equal(post.options.body.vertex, undefined);
  assert.deepEqual(post.options.body.models, ['one']);
  assert.deepEqual(result.providers[0], {
    id: 'p',
    name: 'Changed',
    enabled: true,
    protocols: ['chat'],
    models: ['one'],
  });
  const sequence = f.calls.slice(-3);
  assert.deepEqual(
    sequence.map((c) => `${c.options.method} ${c.path}`),
    ['GET /api/providers', 'POST /api/provider/save', 'GET /api/providers'],
  );
  noSecrets(result);
});

test('provider models accept UI string[] or complete id/on list and write real upstream string picks', async (t) => {
  const f = fixture(t);
  await f.management.initialize();
  const result = await f.management.saveProvider({
    id: 'p',
    models: ['two', 'brand-new'],
    key: 'replacement-key',
  });
  const body = f.posts()[0].options.body;
  assert.equal(body.key, 'replacement-key');
  assert.deepEqual(body.models, ['two', 'brand-new']);
  assert.equal(body.noModels, false);
  assert.equal(f.data.providers[0].models[0].headers.Authorization, TOKEN);
  assert.deepEqual(result.providers[0].models, ['two', 'brand-new']);
  await f.management.saveProvider({
    id: 'p',
    models: [
      { id: 'one', on: true },
      { id: 'two', on: false },
    ],
  });
  assert.deepEqual(f.posts().at(-1).options.body.models, ['one']);
  await f.management.saveProvider({ id: 'p', models: [] });
  assert.deepEqual(f.posts().at(-1).options.body.models, []);
  assert.equal(f.posts().at(-1).options.body.noModels, true);
  noSecrets(result);
});

test('provider default catalog selection stays implicit when the UI edits only its name', async (t) => {
  const f = fixture(t);
  f.data.providers[0].chosen = [];
  await f.management.initialize();
  await f.management.saveProvider({ id: 'p', name: 'Auto catalog' });
  assert.deepEqual(f.posts()[0].options.body.models, []);
  assert.equal(f.posts()[0].options.body.noModels, undefined);
});

test('provider routing preferences/limit maps preserve hidden entries and off uses path-selected on/off action', async (t) => {
  const f = fixture(t);
  await f.management.initialize();
  let result = await f.management.saveProvider({
    id: 'p',
    off: true,
    routing: 'rotate',
    affinity: 'turn',
    sink: false,
    outputs: { one: 123 },
    compacts: { one: 456 },
    modelPrefs: { one: { name: 'Uno', efforts: ['low'], images: false, api: 'chat' } },
  });
  assert.equal(result.providers[0].enabled, false);
  assert.deepEqual(
    f.posts().map((c) => c.path),
    ['/api/provider/save', '/api/provider/off'],
  );
  const body = f.posts()[0].options.body;
  assert.deepEqual(body.outputs, { one: 123, hidden: 200 });
  assert.deepEqual(body.compacts, { '*': 1000, hidden: 500, one: 456 });
  assert.deepEqual(body.modelPrefs, {
    one: { name: 'Uno', efforts: ['low'], images: false, api: 'chat' },
  });
  assert.deepEqual(f.posts()[1].options.body, { id: 'p' });
  result = await f.management.saveProvider({ id: 'p', off: false });
  assert.equal(f.posts().at(-1).path, '/api/provider/on');
  assert.equal(result.providers[0].enabled, true);
});

test('responses provider with Codex client headers saves and merges over hidden headers', async (t) => {
  const f = fixture(t);
  await f.management.initialize();
  const result = await f.management.saveProvider({
    id: 'relay',
    name: 'Relay',
    new: true,
    off: false,
    responses: 'https://relay.example/v1',
    key: 'fake-relay-key',
    models: ['gpt-6.1-sol'],
    headers: { originator: 'codex_cli_rs', 'User-Agent': 'codex_cli_rs/0.169.1' },
    modelPrefs: { 'gpt-6.1-sol': { api: 'responses' } },
  });
  assert.ok(result.providers.some((p) => p.id === 'relay' && p.protocols.includes('responses')));
  const post = f.posts().find((c) => c.path === '/api/provider/save');
  assert.equal(post.options.timeoutMs, 30_000);
  assert.deepEqual(post.options.body.headers, {
    originator: 'codex_cli_rs',
    'User-Agent': 'codex_cli_rs/0.169.1',
  });
  // Editing merges into the stored headers instead of dropping hidden ones.
  await f.management.saveProvider({ id: 'p', headers: { originator: 'codex_cli_rs' } });
  const edit = f
    .posts()
    .filter((c) => c.path === '/api/provider/save')
    .at(-1);
  assert.deepEqual(edit.options.body.headers, {
    Authorization: TOKEN,
    originator: 'codex_cli_rs',
  });
});

test('upstream management refusal surfaces a sanitized reason without the key', async (t) => {
  const f = fixture(t, {
    request: async (requestPath) => {
      if (requestPath === '/api/provider/save') {
        const error = new AppError(502, 'MAGPIE_MANAGEMENT_FAILED', '内置 Magpie 请求失败。');
        error.upstreamMessage =
          '"codex" is the id of the codex subscription; pick another name (key sk-fake-secret-1234567890)';
        throw error;
      }
      return undefined;
    },
  });
  await f.management.initialize();
  await assert.rejects(
    f.management.saveProvider({
      id: 'codex',
      name: 'Relay',
      new: true,
      responses: 'https://relay.example/v1',
      key: 'fake-relay-key',
      models: ['gpt-6.1-sol'],
    }),
    (error) => {
      assert.equal(error.code, 'MAGPIE_MANAGEMENT_FAILED');
      assert.match(error.message, /pick another name/);
      assert.equal(error.message.includes('sk-fake-secret'), false);
      return true;
    },
  );
});

test('provider creation, rename and deletion follow fixed methods; stale identities never silently recreate', async (t) => {
  const f = fixture(t);
  await f.management.initialize();
  await assert.rejects(
    f.management.saveProvider({ id: 'p', new: true }),
    errorIs('MAGPIE_CONFLICT', 409),
  );
  await assert.rejects(
    f.management.saveProvider({ id: 'q', from: 'gone' }),
    errorIs('MAGPIE_NOT_FOUND', 404),
  );
  await f.management.saveProvider({
    id: 'q',
    name: 'New',
    new: true,
    chat: 'http://127.0.0.1:12345/v1',
    key: 'new-token',
    models: ['m'],
  });
  await assert.rejects(
    f.management.saveProvider({ id: 'q', from: 'p' }),
    errorIs('MAGPIE_CONFLICT', 409),
  );
  const renamed = await f.management.saveProvider({ id: 'r', from: 'q' });
  assert.ok(renamed.providers.some((p) => p.id === 'r'));
  const result = await f.management.deleteProvider({ id: 'r' });
  assert.deepEqual(f.posts().at(-1), {
    kind: 'request',
    path: '/api/providers/delete',
    options: { method: 'POST', body: { ids: ['r'] } },
  });
  assert.equal(
    result.providers.some((p) => p.id === 'r'),
    false,
  );
  await assert.rejects(f.management.deleteProvider({ id: 'r' }), errorIs('MAGPIE_NOT_FOUND', 404));
});

test('group edits restore all hidden account pins and keep member rules/keys/account restrictions', async (t) => {
  const f = fixture(t);
  await f.management.initialize();
  f.data.groups[0].privateValue = 'latest-private-group-field';
  const result = await f.management.saveGroup({
    id: 'g',
    from: 'g',
    name: 'Changed',
    routing: 'manual',
    members: ['p/one', 'q/three'],
  });
  const body = f.posts()[0].options.body;
  assert.equal(f.posts()[0].path, '/api/groups/save');
  assert.deepEqual(body.members, [`p/one#${HIDDEN}`, 'p/one#other-account', 'q/three']);
  assert.equal(body.privateValue, 'latest-private-group-field');
  assert.deepEqual(body.accounts, [HIDDEN]);
  assert.deepEqual(body.keys, [TOKEN]);
  assert.deepEqual(body.rules, [{ use: `p/one#${HIDDEN}`, intent: HIDDEN }]);
  assert.deepEqual(body.weights, { [`p/one#${HIDDEN}`]: 3 });
  assert.deepEqual(result.groups, [
    { id: 'g', name: 'Changed', routing: 'manual', members: ['p/one', 'q/three'] },
  ]);
  noSecrets(result);
});

test('group new is consumed locally, rename/delete use real contract, and edits never recreate missing ids', async (t) => {
  const f = fixture(t);
  await f.management.initialize();
  await assert.rejects(
    f.management.saveGroup({ id: 'g', new: true, members: ['p/one'] }),
    errorIs('MAGPIE_CONFLICT', 409),
  );
  await assert.rejects(
    f.management.saveGroup({ id: 'g', from: 'gone', members: ['p/one'] }),
    errorIs('MAGPIE_NOT_FOUND', 404),
  );
  await f.management.saveGroup({
    id: 'g.new',
    new: true,
    name: 'New',
    routing: 'fit',
    members: ['p/two'],
  });
  assert.equal(f.posts()[0].options.body.new, undefined);
  await assert.rejects(
    f.management.saveGroup({ id: 'g.new', from: 'g' }),
    errorIs('MAGPIE_CONFLICT', 409),
  );
  await f.management.saveGroup({ id: 'renamed', from: 'g.new' });
  const result = await f.management.deleteGroup({ id: 'renamed' });
  assert.deepEqual(f.posts().at(-1), {
    kind: 'request',
    path: '/api/groups/delete',
    options: { method: 'POST', body: { id: 'renamed' } },
  });
  assert.equal(
    result.groups.some((g) => g.id === 'renamed'),
    false,
  );
});

test('settings partial save carries upstream writable hidden values but exposes only whitelist', async (t) => {
  const f = fixture(t);
  await f.management.initialize();
  f.data.settings.currency = 'provider';
  const result = await f.management.saveSettings({
    redact: false,
    groupFirstToken: 30,
    groupPatience: -1,
  });
  const body = f.posts()[0].options.body;
  assert.equal(body.currency, 'provider');
  assert.equal(body.proxy, `http://user:${TOKEN}@private.invalid`);
  assert.deepEqual(body.otel.headers, { Authorization: TOKEN });
  assert.equal(body.colorblind, true);
  assert.deepEqual(body.redactWords, [HIDDEN]);
  for (const key of [
    'dir',
    'gateway',
    'lanKey',
    'githubToken',
    'secret',
    'disabledModels',
    'redactRules',
  ])
    assert.equal(body[key], undefined);
  assert.equal(result.settings.redact, false);
  assert.equal(result.settings.groupFirstToken, 30);
  assert.equal(result.settings.groupPatience, -1);
  noSecrets(result);
});

test('redact rules save is fixed-route and validates true upstream kind/prefix/RE2 field bounds', async (t) => {
  const f = fixture(t);
  await f.management.initialize();
  const rules = [
    { kind: 'NS', regex: 'ns-[0-9a-f]{12}' },
    { kind: 'KEY', prefix: 'key_' },
  ];
  const result = await f.management.saveRedactRules({ rules });
  assert.deepEqual(f.posts()[0], {
    kind: 'request',
    path: '/api/settings/redact-rules',
    options: { method: 'POST', body: { rules } },
  });
  assert.deepEqual(result.redactRules, rules);
  await f.management.saveRedactRules({ rules: [] });
  assert.deepEqual((await f.management.settings()).redactRules, []);
  for (const value of [
    null,
    {},
    { rules: null },
    { rules: [{ kind: 'A', prefix: 'ab' }] },
    { rules: [{ kind: 'A', prefix: 'abc', regex: 'abc' }] },
    { rules: [{ kind: 'A' }] },
    { rules: [{ kind: 'x'.repeat(25), prefix: 'abc' }] },
    { rules: [{ kind: 'A', regex: 'x'.repeat(301) }] },
    { rules: [{ kind: 'A', prefix: 'a'.repeat(65) }] },
    { rules: [{ kind: 'A', prefix: 'ab\n' }] },
    { rules: [{ kind: 'A', prefix: 'abc', replacement: TOKEN }] },
    { rules: Array(33).fill({ kind: 'A', prefix: 'abc' }) },
    { rules: [], path: '/api/providers' },
  ])
    await assert.rejects(f.management.saveRedactRules(value), errorIs('MAGPIE_INVALID_INPUT', 400));
});

test('plugin actions map install/toggle/delete to real upstream add/off/remove, resolving ids freshly', async (t) => {
  const f = fixture(t);
  await f.management.initialize();
  let result = await f.management.pluginAction({
    action: 'toggle',
    id: '@scope/plugin@1.2.3',
    on: false,
  });
  assert.equal(result.plugins[0].on, false);
  assert.deepEqual(f.posts()[0], {
    kind: 'request',
    path: '/api/plugins/off',
    options: { method: 'POST', body: { spec: '@scope/plugin@1.2.3', off: true } },
  });
  await f.management.pluginAction({ action: 'toggle', spec: '@scope/plugin@1.2.3', on: true });
  assert.equal(f.posts()[1].options.body.off, false);
  await f.management.pluginAction({ action: 'install', spec: 'github:fixture/plugin#main' });
  assert.equal(f.posts().at(-1).path, '/api/plugins/add');
  result = await f.management.pluginAction({ action: 'delete', id: '@scope/plugin@1.2.3' });
  assert.equal(f.posts().at(-1).path, '/api/plugins/remove');
  assert.equal(
    result.plugins.some((p) => p.spec === '@scope/plugin@1.2.3'),
    false,
  );
  noSecrets(result);
  await assert.rejects(
    f.management.pluginAction({ action: 'delete', id: 'gone' }),
    errorIs('MAGPIE_NOT_FOUND', 404),
  );
});

test('plugin installed local paths stay opaque and blocked actions send no path or URL to upstream', async (t) => {
  const f = fixture(t);
  f.data.plugins.push({ spec: PRIVATE_PATH, off: false });
  await f.management.initialize();
  const id = (await f.management.plugins()).plugins[1].id;
  const before = f.posts().length;
  await assert.rejects(
    f.management.pluginAction({ action: 'toggle', id, on: false }),
    errorIs('MAGPIE_INVALID_INPUT', 400),
  );
  assert.equal(f.posts().length, before);
  for (const spec of [
    '',
    PRIVATE_PATH,
    '../plugin',
    './plugin',
    'file:///fixture/plugin',
    'https://example.invalid/plugin.tgz',
    `git+https://${TOKEN}@github.com/a/b`,
    'git+ssh://git@host/repo',
    '-abc',
    'pkg@../x',
    'pkg@latest\n',
    'a/../b',
    'github:a/b#../../escape',
    'x'.repeat(257),
  ])
    await assert.rejects(
      f.management.pluginAction({ action: 'install', spec }),
      errorIs('MAGPIE_INVALID_INPUT', 400),
    );
  for (const value of [
    null,
    { action: 'update' },
    { action: 'install', spec: 'valid', on: false },
    { action: 'toggle', id: 'valid' },
    { action: 'toggle', id: 'valid', on: 1 },
    { action: 'toggle', id: 'valid', spec: 'valid', on: true },
    { action: 'delete', id: 'valid', on: false },
    { action: 'install', spec: 'valid', headers: {} },
  ])
    await assert.rejects(f.management.pluginAction(value), errorIs('MAGPIE_INVALID_INPUT', 400));
  assert.equal(f.posts().length, before);
});

const invalidProviders = [
  null,
  [],
  {},
  { id: 'p', endpoint: ENDPOINT },
  { id: 'p', headers: { 'Bad Header': 'x' } },
  { id: 'p', headers: { 'X-Test': 'a\r\nb' } },
  { id: 'p', headers: [] },
  { id: 'p', path: '/api/settings' },
  { id: 'p', url: ENDPOINT },
  { id: 'p', method: 'DELETE' },
  { id: 'p', key: null },
  { id: 'p', key: TOKEN + '\r' },
  { id: 'p', key: 'x'.repeat(4097) },
  { id: 'P' },
  { id: '../p' },
  { id: 'p', name: 'a'.repeat(513) },
  { id: 'p', name: 'a\u0085b' },
  { id: 'p', off: 1 },
  { id: 'p', new: true, from: 'p' },
  { id: 'p', models: ['m', 'm'] },
  { id: 'p', models: [123] },
  { id: 'p', models: [{ id: 'm', on: true, key: TOKEN }] },
  { id: 'p', models: ['m#pin'] },
  { id: 'p', routing: 'cheap' },
  { id: 'p', affinity: 'forever' },
  { id: 'p', chat: 'file:///fixture' },
  { id: 'p', chat: `https://user:${TOKEN}@private.invalid` },
  { id: 'p', responses: 'https://private.invalid/#fragment' },
  { id: 'p', gemini: 'x'.repeat(2049) },
  { id: 'p', outputs: { m: -1 } },
  { id: 'p', compacts: { m: 1.5 } },
  { id: 'p', modelPrefs: { m: { headers: { Authorization: TOKEN } } } },
  { id: 'p', modelPrefs: { m: { system: HIDDEN } } },
  { id: 'p', modelPrefs: { m: { images: 'true' } } },
  { id: 'p', modelPrefs: { m: { price: { input: Infinity } } } },
];
test('provider strict whitelist rejects unknown/nested transport keys, types, controls and lengths before reads', async (t) => {
  const f = fixture(t);
  await f.management.initialize();
  const before = f.calls.length;
  for (const value of invalidProviders)
    await assert.rejects(f.management.saveProvider(value), errorIs('MAGPIE_INVALID_INPUT', 400));
  const accessor = { id: 'p' };
  Object.defineProperty(accessor, 'name', {
    get() {
      assert.fail('getter evaluated');
    },
    enumerable: true,
  });
  await assert.rejects(f.management.saveProvider(accessor), errorIs('MAGPIE_INVALID_INPUT', 400));
  await assert.rejects(
    f.management.saveProvider(Object.create({ id: 'p' })),
    errorIs('MAGPIE_INVALID_INPUT', 400),
  );
  const symbol = { id: 'p', [Symbol('key')]: TOKEN };
  await assert.rejects(f.management.saveProvider(symbol), errorIs('MAGPIE_INVALID_INPUT', 400));
  assert.equal(f.calls.length, before);
});

test('group/settings/delete inputs reject hidden restrictions and unknown paths, methods and headers before requests', async (t) => {
  const f = fixture(t);
  await f.management.initialize();
  const before = f.calls.length;
  for (const value of [
    null,
    {},
    { id: 'g', keys: [TOKEN] },
    { id: 'g', accounts: [HIDDEN] },
    { id: 'g', note: HIDDEN },
    { id: 'g', members: [`p/m#${HIDDEN}`] },
    { id: 'g', members: ['m'] },
    { id: 'g', members: ['p/m', 'p/m'] },
    { id: '../g' },
    { id: 'g', routing: 'unknown' },
    { id: 'g', new: true, from: 'g' },
  ])
    await assert.rejects(f.management.saveGroup(value), errorIs('MAGPIE_INVALID_INPUT', 400));
  for (const value of [
    null,
    [],
    { proxy: ENDPOINT },
    { redactWords: [HIDDEN] },
    { redactRules: [] },
    { theme: 'purple' },
    { lang: 'ja' },
    { redact: 1 },
    { groupFirstToken: -1 },
    { groupFirstToken: 601 },
    { groupPatience: -2 },
    { groupPatience: 241 },
    { groupPatience: 2.5 },
    { noStats: null },
    { headers: {} },
  ])
    await assert.rejects(f.management.saveSettings(value), errorIs('MAGPIE_INVALID_INPUT', 400));
  for (const method of ['deleteProvider', 'deleteGroup'])
    for (const value of [null, {}, { id: 'x', path: '/' }, { id: '../x' }, { id: 'x\n' }])
      await assert.rejects(f.management[method](value), errorIs('MAGPIE_INVALID_INPUT', 400));
  assert.equal(f.calls.length, before);
});

test('all mutations are globally serialized and fresh reads prevent lost provider and settings updates', async (t) => {
  const entered = deferred(),
    release = deferred();
  let hold = false;
  const f = fixture(t, {
    request: async (p, opts) => {
      if (hold && p === '/api/provider/save' && opts.method === 'POST') {
        hold = false;
        entered.resolve();
        await release.promise;
      }
    },
  });
  await f.management.initialize();
  hold = true;
  const first = f.management.saveProvider({ id: 'p', name: 'First' });
  await entered.promise;
  const second = f.management.saveProvider({ id: 'p', routing: 'rotate' });
  const third = f.management.saveSettings({ redact: false });
  await Promise.resolve();
  assert.equal(f.posts().length, 1);
  release.resolve();
  await Promise.all([first, second, third]);
  assert.equal(f.data.providers[0].name, 'First');
  assert.equal(f.data.providers[0].routing, 'rotate');
  assert.equal(f.data.settings.redact, false);
  assert.equal(f.posts()[1].options.body.name, 'First');
});

test('caller mutations after invoking save never mutate the queued validated patch', async (t) => {
  const f = fixture(t);
  await f.management.initialize();
  const value = {
    id: 'p',
    models: ['two'],
    outputs: { two: 10 },
    modelPrefs: { two: { efforts: ['low'] } },
  };
  const saving = f.management.saveProvider(value);
  value.models[0] = HIDDEN;
  value.outputs.two = 999;
  value.modelPrefs.two.efforts[0] = HIDDEN;
  await saving;
  const body = f.posts()[0].options.body;
  assert.deepEqual(body.models, ['two']);
  assert.equal(body.outputs.two, 10);
  assert.deepEqual(body.modelPrefs.two.efforts, ['low']);
});

test('upstream write failure drops raw body/path/token/cause and a later mutation still runs', async (t) => {
  let fail = true;
  const f = fixture(t, {
    request: async (p, opts) => {
      if (fail && p === '/api/provider/save' && opts.method === 'POST') {
        fail = false;
        throw new AppError(
          502,
          'UPSTREAM_TOKEN_ERROR',
          `${TOKEN} ${PRIVATE_PATH}`,
          { body: HIDDEN },
          { cause: new Error(TOKEN) },
        );
      }
    },
  });
  await f.management.initialize();
  await assert.rejects(
    f.management.saveProvider({ id: 'p', name: 'First' }),
    errorIs('MAGPIE_MANAGEMENT_FAILED', 502),
  );
  const second = await f.management.saveProvider({ id: 'p', name: 'Second' });
  assert.equal(second.providers[0].name, 'Second');
  noSecrets(f.management.status());
});

test('post-write fresh response projection is required and malformed read never masquerades as success', async (t) => {
  let reads = 0,
    active = false;
  const f = fixture(t, {
    request: async (p, opts) => {
      if (active && p === '/api/providers' && opts.method === 'GET') {
        reads++;
        if (reads === 2) return { providers: [{ id: 'p', models: null }], key: TOKEN };
      }
    },
  });
  await f.management.initialize();
  active = true;
  await assert.rejects(
    f.management.saveProvider({ id: 'p', name: 'Saved but malformed read' }),
    errorIs('MAGPIE_INVALID_RESPONSE', 502),
  );
  assert.equal(f.posts().length, 1);
  assert.equal(f.management.status().capabilities.providersRead, false);
});

for (const [method, badBody] of [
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
  ['groups', { groups: [{ id: 'g', members: null }] }],
  ['settings', { redact: 'true' }],
  ['settings', { groupSink: null }],
  ['plugins', { plugins: [{ spec: 'valid', error: {} }] }],
]) {
  test(`${method} malformed collection/types fail with sanitized protocol error`, async (t) => {
    const routes = {
      providers: '/api/providers',
      groups: '/api/groups',
      settings: '/api/settings',
      plugins: '/api/plugins',
    };
    const f = fixture(t, { request: async (p) => (p === routes[method] ? badBody : undefined) });
    await f.management.initialize();
    await assert.rejects(f.management[method](), errorIs('MAGPIE_INVALID_RESPONSE', 502));
    noSecrets(f.management.status());
  });
}

test('partial plugin host errors are sanitized and never advertised as a complete writable catalog', async (t) => {
  const f = fixture(t, {
    request: async (p) =>
      p === '/api/plugins' ? { plugins: [], error: `${TOKEN} ${PRIVATE_PATH}` } : undefined,
  });
  const status = await f.management.initialize();
  assert.equal(status.capabilities.pluginsRead, false);
  assert.equal(status.capabilities.write, false);
  await assert.rejects(f.management.plugins(), errorIs('MAGPIE_PARTIAL_RESPONSE', 503));
  await assert.rejects(
    f.management.pluginAction({ action: 'install', spec: 'valid-plugin' }),
    errorIs('MAGPIE_PARTIAL_RESPONSE', 503),
  );
  assert.equal(f.posts().length, 0);
  noSecrets(status);
});

test('models reject incomplete and oversized catalogs while retaining unknown metadata as null', async (t) => {
  let body = { object: 'list', data: [{ id: 'unknown' }] };
  const f = fixture(t, { gateway: async (p) => (p === '/v1/models' ? body : undefined) });
  await f.management.initialize();
  assert.deepEqual((await f.management.models()).models[0], {
    id: 'unknown',
    name: 'unknown',
    ownedBy: '',
    contextWindow: null,
    inputModalities: [],
    outputModalities: [],
    toolCall: null,
  });
  body = { object: 'list', has_more: true, data: [] };
  await assert.rejects(f.management.models(), errorIs('MAGPIE_MODELS_TRUNCATED', 502));
  body = { object: 'list', data: Array.from({ length: 5001 }, (_, i) => ({ id: `m${i}` })) };
  await assert.rejects(f.management.models(), errorIs('MAGPIE_MODELS_TRUNCATED', 502));
  body = { object: 'list', data: [{ id: 'duplicate' }, { id: 'duplicate' }] };
  await assert.rejects(f.management.models(), errorIs('MAGPIE_INVALID_RESPONSE', 502));
});

test('model preference patches merge individual values without dropping existing private preference fields', async (t) => {
  const f = fixture(t);
  f.data.providers[0].modelPrefs = {
    one: { name: 'Old', headers: { Authorization: TOKEN }, system: HIDDEN },
    two: { images: true },
  };
  await f.management.initialize();
  const result = await f.management.saveProvider({ id: 'p', modelPrefs: { one: { name: 'New' } } });
  assert.deepEqual(f.posts()[0].options.body.modelPrefs, {
    one: { name: 'New', headers: { Authorization: TOKEN }, system: HIDDEN },
    two: { images: true },
  });
  noSecrets(result);
});

test('partial provider catalog forbids writes rather than silently replacing hidden providers', async (t) => {
  const f = fixture(t, {
    request: async (p) =>
      p === '/api/providers' ? { providers: [], fileError: PRIVATE_PATH } : undefined,
  });
  const status = await f.management.initialize();
  assert.equal(status.capabilities.providersRead, false);
  assert.equal(status.channels.management.error.code, 'MAGPIE_PARTIAL_RESPONSE');
  await assert.rejects(
    f.management.saveProvider({ id: 'p' }),
    errorIs('MAGPIE_PARTIAL_RESPONSE', 503),
  );
  assert.equal(f.posts().length, 0);
  noSecrets(status);
});

test('disconnect invalidates in-flight and queued writes and stops only its private runtime', async (t) => {
  const entered = deferred(),
    release = deferred();
  let active = false;
  const f = fixture(t, {
    request: async (p, opts) => {
      if (active && p === '/api/providers' && opts.method === 'GET') {
        active = false;
        entered.resolve();
        await release.promise;
      }
    },
  });
  await f.management.initialize();
  active = true;
  const first = capture(f.management.saveProvider({ id: 'p', name: 'Old generation' }));
  await entered.promise;
  const second = capture(f.management.saveSettings({ redact: false }));
  const status = await f.management.disconnect();
  assert.equal(status.connected, false);
  assert.equal(status.state, 'stopped');
  release.resolve();
  errorIs('MAGPIE_CONNECTION_CHANGED', 409)((await first).error);
  errorIs('MAGPIE_CONNECTION_CHANGED', 409)((await second).error);
  assert.equal(f.posts().length, 0);
  assert.equal(f.counts().stopCount, 1);
  assert.ok(Object.values(status.capabilities).every((v) => !v));
  await f.management.connect({});
  assert.equal(f.management.status().connected, true);
});

test('reconnect waits for an immediately preceding asynchronous disconnect to finish stopping', async (t) => {
  const f = fixture(t);
  await f.management.initialize();
  const entered = deferred(),
    release = deferred();
  const originalStop = f.runtime.stop.bind(f.runtime);
  f.runtime.stop = async () => {
    entered.resolve();
    await release.promise;
    return originalStop();
  };
  const stopping = f.management.disconnect();
  await entered.promise;
  const restarting = f.management.connect({});
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(f.counts().startCount, 1);
  release.resolve();
  await stopping;
  const status = await restarting;
  assert.equal(f.counts().startCount, 2);
  assert.equal(status.state, 'running');
});

test('close is asynchronous idempotent, cancels generations and awaits terminal runtime.close', async (t) => {
  const f = fixture(t);
  await f.management.initialize();
  const release = deferred();
  f.runtime.close = async () => {
    await release.promise;
    await f.runtime.stop();
  };
  const closing = f.management.close();
  assert.equal(closing, f.management.close());
  assert.equal(f.management.status().connected, false);
  let settled = false;
  closing.then(() => {
    settled = true;
  });
  await Promise.resolve();
  assert.equal(settled, false);
  await assert.rejects(f.management.connect({}), errorIs('MAGPIE_MANAGEMENT_CLOSED', 503));
  await assert.rejects(f.management.providers(), errorIs('MAGPIE_MANAGEMENT_CLOSED', 503));
  release.resolve();
  await closing;
  assert.equal(f.management.status().state, 'stopped');
});

test('runtime status output cannot carry raw errors, arbitrary external addresses or properties', (t) => {
  const f = fixture(t);
  Object.assign(f.state, {
    state: 'failed',
    pid: -1,
    address: ENDPOINT,
    webAddress: ENDPOINT,
    error: { code: HIDDEN, message: TOKEN },
    version: `x\n${HIDDEN}`,
    cookie: TOKEN,
    dataDirectory: PRIVATE_PATH,
  });
  const status = f.management.status();
  assert.equal(status.error.code, 'MAGPIE_MANAGEMENT_FAILED');
  assert.equal(status.address, null);
  assert.equal(status.webAddress, null);
  assert.equal(status.pid, null);
  assert.equal(status.version, null);
  noSecrets(status);
});

test(
  'real isolated embedded Magpie manages providers/groups/settings on random ports without an external instance',
  { timeout: 90_000 },
  async (t) => {
    const arch = process.arch === 'x64' ? 'amd64' : process.arch;
    const binaryPath = path.resolve(`runtime/magpie/${process.platform}-${arch}/magpie`);
    try {
      await access(binaryPath);
    } catch {
      t.skip('embedded binary is not built');
      return;
    }
    const { EmbeddedMagpieRuntime } = await import('../apps/server/magpie-runtime.mjs');
    const dataDirectory = await mkdtemp(path.join(os.tmpdir(), 'magpie-management-'));
    const runtime = new EmbeddedMagpieRuntime({ binaryPath, dataDirectory, timeoutMs: 20_000 });
    const management = new EmbeddedMagpieManagement({ runtime });
    t.after(async () => {
      await management.close();
      await rm(dataDirectory, { recursive: true, force: true });
    });
    const status = await management.connect({});
    assert.equal(status.state, 'running');
    assert.equal(status.connected, true);
    assert.notEqual(new URL(status.address).port, '3425');
    assert.notEqual(new URL(status.webAddress).port, '3425');
    const saved = await management.saveProvider({
      id: 'fixture-provider',
      new: true,
      name: 'Fixture',
      chat: 'http://127.0.0.1:1/v1',
      key: TOKEN,
      models: ['fixture-model'],
    });
    assert.ok(saved.providers.some((p) => p.id === 'fixture-provider'));
    noSecrets(saved);
    const changed = await management.saveProvider({
      id: 'fixture-provider',
      from: 'fixture-provider',
      name: 'Changed',
    });
    assert.equal(changed.providers.find((p) => p.id === 'fixture-provider').name, 'Changed');
    const files = await readFile(
      path.join(dataDirectory, 'config', 'magpie', 'providers.json'),
      'utf8',
    );
    assert.ok(
      files.includes(TOKEN),
      'write-only provider key remains saved after noncredential edit',
    );
    const groups = await management.saveGroup({
      id: 'fixture-group',
      new: true,
      name: 'Fixture Group',
      routing: 'order',
      members: ['fixture-provider/fixture-model'],
    });
    assert.ok(groups.groups.some((g) => g.id === 'fixture-group'));
    await management.saveSettings({ redact: true, hideRequestText: true, groupFirstToken: 12 });
    const redaction = await management.saveRedactRules({
      rules: [{ kind: 'FIXTURE_KEY', prefix: 'fixture_' }],
    });
    assert.equal(redaction.settings.groupFirstToken, 12);
    assert.deepEqual(redaction.redactRules, [{ kind: 'FIXTURE_KEY', prefix: 'fixture_' }]);
    assert.ok(Array.isArray((await management.models()).models));
    assert.equal((await management.usage()).scope, 'gateway');
    assert.ok(Array.isArray((await management.plugins()).plugins));
    assert.equal(
      (await management.saveProvider({ id: 'fixture-provider', off: true })).providers.find(
        (p) => p.id === 'fixture-provider',
      ).enabled,
      false,
    );
    assert.equal(
      (await management.saveProvider({ id: 'fixture-provider', off: false })).providers.find(
        (p) => p.id === 'fixture-provider',
      ).enabled,
      true,
    );
    await management.deleteGroup({ id: 'fixture-group' });
    await management.deleteProvider({ id: 'fixture-provider' });
    assert.equal(
      (await management.providers()).providers.some((p) => p.id === 'fixture-provider'),
      false,
    );
    await management.close();
    assert.equal(runtime.status().pid, null);
  },
);

test(
  'real embedded Magpie keeps a long sk- shaped key for a responses provider with Codex headers',
  { timeout: 90_000 },
  async (t) => {
    const arch = process.arch === 'x64' ? 'amd64' : process.arch;
    const binaryPath = path.resolve(`runtime/magpie/${process.platform}-${arch}/magpie`);
    try {
      await access(binaryPath);
    } catch {
      t.skip('embedded binary is not built');
      return;
    }
    // Regression: a real save reported "needs an API key" with providers
    // empty, suspecting an sk- shaped long token was redacted on its way
    // through management/runtime/upstream. A fake key of the same shape
    // (sk- + 64 hex) must reach the vendor list fetch intact.
    const fakeKey = `sk-${'0123456789abcdef'.repeat(4)}`;
    const seen = [];
    const upstream = http.createServer((request, response) => {
      seen.push({
        url: request.url,
        authorization: request.headers.authorization ?? null,
        originator: request.headers.originator ?? null,
        userAgent: request.headers['user-agent'] ?? null,
      });
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({ object: 'list', data: [{ id: 'gpt-6.1-sol', object: 'model' }] }),
      );
    });
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    t.after(() => upstream.close());
    const { EmbeddedMagpieRuntime } = await import('../apps/server/magpie-runtime.mjs');
    const dataDirectory = await mkdtemp(path.join(os.tmpdir(), 'magpie-sk-key-'));
    const runtime = new EmbeddedMagpieRuntime({ binaryPath, dataDirectory, timeoutMs: 20_000 });
    const management = new EmbeddedMagpieManagement({ runtime });
    t.after(async () => {
      await management.close();
      await rm(dataDirectory, { recursive: true, force: true });
    });
    await management.connect({});
    const saved = await management.saveProvider({
      id: 'example-provider',
      new: true,
      name: 'Example Provider',
      responses: `http://127.0.0.1:${upstream.address().port}/v1`,
      key: fakeKey,
      models: ['gpt-6.1-sol'],
      headers: { originator: 'codex_cli_rs', 'User-Agent': 'codex_cli_rs/0.169.1' },
      modelPrefs: { 'gpt-6.1-sol': { api: 'responses' } },
    });
    assert.ok(
      saved.providers.some((p) => p.id === 'example-provider' && p.protocols.includes('responses')),
    );
    assert.equal(JSON.stringify(saved).includes(fakeKey), false);
    const modelFetches = seen.filter((entry) => entry.url.startsWith('/v1/models'));
    assert.ok(modelFetches.length >= 1, 'vendor model list was fetched on save');
    for (const entry of modelFetches) {
      assert.equal(entry.authorization, `Bearer ${fakeKey}`);
      assert.equal(entry.originator, 'codex_cli_rs');
      assert.equal(entry.userAgent, 'codex_cli_rs/0.169.1');
    }
    const stored = await readFile(
      path.join(dataDirectory, 'config', 'magpie', 'providers.json'),
      'utf8',
    );
    assert.ok(stored.includes(fakeKey), 'sk- shaped key is stored, not redacted');
    await management.close();
  },
);

test('direct chat: saveProvider stores private direct config and chat bypasses the gateway', async (t) => {
  const seen = [];
  const upstream = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      seen.push({
        url: request.url,
        authorization: request.headers.authorization ?? null,
        originator: request.headers.originator ?? null,
        userAgent: request.headers['user-agent'] ?? null,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      });
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({
          id: 'resp_fixture',
          object: 'response',
          status: 'completed',
          model: 'gpt-fixture',
          output: [
            { type: 'reasoning', summary: [{ type: 'summary_text', text: 'hidden reasoning' }] },
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'direct hello' }],
            },
          ],
          usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
        }),
      );
    });
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), 'direct-providers-'));
  t.after(() => rm(dataDirectory, { recursive: true, force: true }));
  const f = fixture(t, { dataDirectory });
  await f.management.connect({});
  const saved = await f.management.saveProvider({
    id: 'direct',
    new: true,
    name: 'Direct',
    responses: `http://127.0.0.1:${upstream.address().port}/v1`,
    key: TOKEN,
    models: ['gpt-fixture'],
    headers: { originator: 'codex_cli_rs', 'User-Agent': 'codex_cli_rs/0.169.1' },
  });
  assert.equal(JSON.stringify(saved).includes(TOKEN), false, 'DTO never echoes the key');
  const storeFile = path.join(dataDirectory, 'direct-providers.json');
  assert.equal((await stat(storeFile)).mode & 0o777, 0o600);
  const stored = JSON.parse(await readFile(storeFile, 'utf8'));
  assert.equal(stored.providers.direct.key, TOKEN);
  assert.deepEqual(stored.providers.direct.models, ['gpt-fixture']);

  const gatewayCallsBefore = f.calls.filter((call) => call.kind === 'gateway').length;
  const reply = await f.management.chat({
    model: 'direct/gpt-fixture',
    messages: [
      { role: 'user', content: 'first' },
      { role: 'user', content: 'hi' },
    ],
  });
  assert.equal(reply.model, 'direct/gpt-fixture');
  assert.equal(reply.content, 'direct hello');
  assert.deepEqual(reply.usage, {
    promptTokens: 3,
    completionTokens: 2,
    totalTokens: 5,
    cachedTokens: null,
  });
  assert.equal(
    f.calls.filter((call) => call.kind === 'gateway').length,
    gatewayCallsBefore,
    'chat did not touch the Magpie gateway',
  );
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, '/v1/responses');
  assert.equal(seen[0].authorization, `Bearer ${TOKEN}`);
  assert.equal(seen[0].originator, 'codex_cli_rs');
  assert.equal(seen[0].userAgent, 'codex_cli_rs/0.169.1');
  assert.deepEqual(seen[0].body, {
    model: 'gpt-fixture',
    input: [{ role: 'user', content: 'first\nhi' }],
  });

  // Deleting the provider removes its direct config too.
  await f.management.deleteProvider({ id: 'direct' });
  const afterDelete = JSON.parse(await readFile(storeFile, 'utf8'));
  assert.equal(afterDelete.providers.direct, undefined);
});

test('direct chat: no direct config falls back to the gateway path', async (t) => {
  const f = fixture(t, {
    gateway: async (requestPath) => {
      if (requestPath === '/v1/responses')
        return {
          model: 'p/one',
          output: [
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'gateway hello' }],
            },
          ],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        };
      return undefined;
    },
  });
  await f.management.connect({});
  const reply = await f.management.chat({
    model: 'p/one',
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(reply.content, 'gateway hello');
  assert.ok(
    f.calls.some((call) => call.kind === 'gateway' && call.path === '/v1/responses'),
    'gateway path was used',
  );
});

test('inference channel: gateway forces Magpie gateway, direct bypasses, failure names channel', async (t) => {
  const upstream = http.createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({
          model: 'gpt-fixture',
          output: [
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'direct hello' }],
            },
          ],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        }),
      );
    });
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), 'channel-providers-'));
  t.after(() => rm(dataDirectory, { recursive: true, force: true }));
  let gatewayFails = false;
  const f = fixture(t, {
    dataDirectory,
    gateway: async (requestPath) => {
      if (requestPath !== '/v1/responses') return undefined;
      if (gatewayFails) {
        const error = new Error('upstream forbidden');
        error.code = 'upstream_error';
        error.status = 502;
        throw error;
      }
      return {
        model: 'direct/gpt-fixture',
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'gateway hello' }],
          },
        ],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      };
    },
  });
  await f.management.connect({});
  await f.management.saveProvider({
    id: 'direct',
    new: true,
    name: 'Direct',
    responses: `http://127.0.0.1:${upstream.address().port}/v1`,
    key: TOKEN,
    models: ['gpt-fixture'],
  });
  const messages = [{ role: 'user', content: 'hi' }];
  const viaGateway = await f.management.chat({
    model: 'direct/gpt-fixture',
    messages,
    channel: 'gateway',
  });
  assert.equal(viaGateway.content, 'gateway hello');
  assert.equal(viaGateway.direct, false);
  const viaDirect = await f.management.chat({
    model: 'direct/gpt-fixture',
    messages,
    channel: 'direct',
  });
  assert.equal(viaDirect.content, 'direct hello');
  assert.equal(viaDirect.direct, true);
  gatewayFails = true;
  await assert.rejects(
    f.management.chat({ model: 'direct/gpt-fixture', messages, channel: 'gateway' }),
    /当前推理通道：Magpie 代理/,
  );
});

test('gateway chatStream stop: signal reaches gateway, no plain-chat replay', async (t) => {
  let responsesCalls = 0;
  const f = fixture(t, {
    gateway: async (requestPath, requestOptions) => {
      if (requestPath !== '/v1/responses') return undefined;
      responsesCalls += 1;
      assert.ok(requestOptions.signal, 'stop signal must reach the gateway request');
      await new Promise((resolve) => {
        if (requestOptions.signal.aborted) resolve();
        else requestOptions.signal.addEventListener('abort', resolve, { once: true });
      });
      const error = new Error('已停止生成。');
      error.code = 'MODEL_STREAM_STOPPED';
      error.status = 499;
      throw error;
    },
  });
  await f.management.connect({});
  const controller = new AbortController();
  const pending = f.management.chatStream(
    {
      model: 'p/one',
      channel: 'gateway',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 'noop', description: 'noop', parameters: { type: 'object' } }],
    },
    { signal: controller.signal },
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  controller.abort();
  await assert.rejects(pending, { code: 'MODEL_STREAM_STOPPED' });
  assert.equal(responsesCalls, 1, 'stopped gateway call must not replay without tools');
});

test('3.2.7: long tool loop input sanitizes instead of MAGPIE_INVALID_INPUT', async (t) => {
  const f = fixture(t, {
    gateway: async (requestPath) => {
      if (requestPath === '/v1/responses')
        return {
          model: 'p/one',
          output: [
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'survived' }],
            },
          ],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        };
      return undefined;
    },
  });
  await f.management.connect({});
  const messages = [{ role: 'system', content: 'sys' }];
  for (let i = 0; i < 240; i += 1)
    messages.push({ role: 'user', content: `m${i}\u001b[31m\u0000` });
  messages.push({ role: 'assistant', content: 'x'.repeat(70_000) });
  messages.push({ role: 'user', content: 'go' });
  const reply = await f.management.chat({ model: 'p/one', messages });
  assert.equal(reply.content, 'survived');
});

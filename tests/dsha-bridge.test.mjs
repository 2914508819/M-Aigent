import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm, readFile, stat } from 'node:fs/promises';
import {
  DSHA_CAPABILITIES,
  DSHA_ENDPOINTS,
  DshaBridgeClient,
  dshaToolDefinitions,
  normalizeDshaBaseUrl,
  parseDshaResult,
  readBridgeHeadersToken,
} from '../apps/core/dsha-bridge.mjs';
import { SYSTEM_BRIDGE_PROTOCOL_VERSION } from '../apps/core/validation.mjs';
import { writeFile } from 'node:fs/promises';
import { ToolSettingsStore, publicToolSettings } from '../apps/core/tool-settings.mjs';

async function fakeBridge(t, results = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    requests.push({ method: req.method, url, headers: req.headers });
    const result =
      results[url.pathname] ??
      (url.pathname === '/app/version' ? 'BRIDGE_PROTOCOL=3 App 1.0' : 'ok-result');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ result }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { requests, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

const clientFor = (baseUrl, extra = {}) =>
  new DshaBridgeClient({
    resolveConfig: async () => ({ baseUrl, token: 'secret-token', configured: true, ...extra }),
  });

test('endpoint table covers the contract surface', () => {
  const paths = Object.values(DSHA_ENDPOINTS).map((entry) => entry.path);
  for (const expected of [
    '/app/device',
    '/app/apps',
    '/app/launch',
    '/app/clip',
    '/app/readfile',
    '/app/ui/dump',
    '/app/ui/tap',
    '/app/ui/input',
    '/app/ui/key',
    '/app/ui/swipe',
    '/app/ui/screenshot',
    '/app/ask',
    '/app/notify',
    '/app/toast',
    '/app/vibrate',
    '/app/share',
    '/app/open',
    '/app/export',
    '/app/location',
    '/app/sensors',
    '/app/sensor',
    '/app/torch',
    '/app/version',
    '/app/help',
    '/app/plugins',
    '/app/vscreen/status',
    '/app/vscreen/create',
    '/app/vscreen/launch',
    '/app/vscreen/see',
    '/app/vscreen/close',
  ])
    assert.ok(paths.includes(expected), expected);
});

test('error prefixes map to codes; HTTP 200 is not success', () => {
  assert.deepEqual(parseDshaResult('机型 X').ok, true);
  assert.equal(parseDshaResult('[ERR] SCREEN_TARGET_UNAVAILABLE').code, 'DSHA_ERR');
  assert.equal(parseDshaResult('[ERR] x').state, 'failed');
  assert.equal(parseDshaResult('[POLICY_BLOCKED] no').code, 'POLICY_BLOCKED');
  assert.match(parseDshaResult('[POLICY_BLOCKED] no').hint, /不可绕过/);
  const unknown = parseDshaResult('[EXECUTION_UNKNOWN] maybe');
  assert.equal(unknown.code, 'EXECUTION_UNKNOWN');
  assert.equal(unknown.state, 'outcome_unknown');
  assert.match(unknown.hint, /禁止自动重放/);
  assert.equal(parseDshaResult('DISABLED sensor').code, 'DSHA_DISABLED');
  assert.equal(parseDshaResult('NO_PERMISSION location').code, 'DSHA_NO_PERMISSION');
  assert.equal(parseDshaResult('[POLICY_BLOCKED] no').state, 'failed');
  const json = parseDshaResult('{"displayId":2,"frameSeq":7}');
  assert.equal(json.state, 'succeeded');
  assert.deepEqual(json.value, { displayId: 2, frameSeq: 7 });
});

test('GET + query encoding, credential only in X-Token header', async (t) => {
  const bridge = await fakeBridge(t, { '/app/ask': '继续' });
  const client = clientFor(bridge.baseUrl);
  const envelope = await client.call('ask', { q: '继续吗 ?', options: '继续|取消' });
  assert.equal(envelope.ok, true);
  assert.equal(envelope.output, '继续');
  const ask = bridge.requests.find((req) => req.url.pathname === '/app/ask');
  assert.equal(ask.method, 'GET');
  assert.equal(ask.url.searchParams.get('q'), '继续吗 ?');
  assert.equal(ask.url.searchParams.get('options'), '继续|取消');
  assert.equal(ask.headers['x-token'], 'secret-token');
  assert.ok(!ask.url.href.includes('secret-token'));
  // Feature detection ran first.
  assert.equal(bridge.requests[0].url.pathname, '/app/version');
});

test('version mismatch blocks other endpoints', async (t) => {
  const bridge = await fakeBridge(t, { '/app/version': 'BRIDGE_PROTOCOL=2' });
  const client = clientFor(bridge.baseUrl);
  const status = await client.status();
  assert.equal(status.protocol, 2);
  assert.equal(status.compatible, false);
  const envelope = await client.call('device', {});
  assert.equal(envelope.ok, false);
  assert.match(envelope.output, /协议不匹配/);
  assert.ok(!bridge.requests.some((req) => req.url.pathname === '/app/device'));
});

test('unconfigured and unreachable bridges return human errors', async (t) => {
  const unconfigured = new DshaBridgeClient({
    resolveConfig: async () => ({ baseUrl: 'http://127.0.0.1:3090', token: '', configured: false }),
  });
  const envelope = await unconfigured.call('uiDump', {});
  assert.equal(envelope.code, 'DSHA_DISABLED');
  assert.match(envelope.output, /未配置/);

  const bridge = await fakeBridge(t);
  const dead = clientFor(bridge.baseUrl.replace(/:\d+$/, ':1'));
  const read = await dead.call('device', {});
  assert.equal(read.ok, false);
  assert.match(read.output, /不可达/);
  const action = await dead.call('uiTap', { text: '设置' });
  assert.equal(action.ok, false);
  assert.match(action.output, /未发送/);
});

test('tool definitions: MCP semantic names as builtins, approval list, rhythm rules', () => {
  const definitions = dshaToolDefinitions(clientFor('http://127.0.0.1:3090'));
  const byName = new Map(definitions.map((definition) => [definition.name, definition]));
  for (const name of [
    'android_get_state',
    'android_click',
    'android_swipe',
    'android_type',
    'android_key',
    'android_screenshot',
    'app_device',
    'app_ask',
    'app_vscreen_status',
  ])
    assert.ok(byName.has(name), name);
  assert.ok(definitions.every((definition) => definition.group === 'dsha'));
  // requiresApproval aligned to report §4.1; write/execute risk still
  // drives approval in ask mode for the others.
  for (const name of [
    'android_click',
    'app_clipboard_read',
    'app_clipboard_write',
    'app_export',
    'app_share',
  ]) {
    assert.equal(byName.get(name).requiresApproval, true, name);
    assert.ok(byName.get(name).approvalPrompt, name);
  }
  for (const name of ['android_type', 'android_key', 'android_swipe', 'app_launch', 'app_ask'])
    assert.equal(byName.get(name).requiresApproval, false, name);
  assert.equal(byName.get('android_get_state').requiresApproval, false);
  assert.match(byName.get('android_click').description, /最近一次 android_get_state/);
  assert.match(byName.get('android_click').description, /禁止重放/);
  assert.match(byName.get('app_vscreen_status').description, /frameSeq/);
  assert.equal(byName.get('app_ask').inputSchema.properties.options.maxItems, 3);
});

test('ask options capped at 3 and joined with |', async (t) => {
  const bridge = await fakeBridge(t);
  const definitions = dshaToolDefinitions(clientFor(bridge.baseUrl));
  const ask = definitions.find((definition) => definition.name === 'app_ask');
  await ask.execute({ q: '选?', options: ['甲', '乙', '丙'] }, {});
  const request = bridge.requests.find((req) => req.url.pathname === '/app/ask');
  assert.equal(request.url.searchParams.get('options'), '甲|乙|丙');
});

test('bridge settings persist privately and token is never echoed', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-dsha-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new ToolSettingsStore(directory);
  await store.update({ dsha: { baseUrl: 'http://127.0.0.1:3090/', token: 'secret-token' } });
  const settings = await store.get();
  assert.equal(settings.dsha.configured, true);
  assert.equal(settings.dsha.baseUrl, 'http://127.0.0.1:3090');
  const pub = publicToolSettings(settings);
  assert.equal(pub.dsha.tokenConfigured, true);
  assert.ok(!JSON.stringify(pub).includes('secret-token'));
  const file = path.join(directory, 'tool-settings.json');
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.match(await readFile(file, 'utf8'), /secret-token/);
  // Empty token keeps, null clears.
  await store.update({ dsha: { token: '' } });
  assert.equal((await store.get()).dsha.token, 'secret-token');
  await store.update({ dsha: { token: null } });
  assert.equal((await store.get()).dsha.token, '');
  await assert.rejects(() => store.update({ dsha: { baseUrl: 'http://user:pass@x' } }));
});

test('base url normalization rejects credentials and query', () => {
  assert.equal(normalizeDshaBaseUrl('http://127.0.0.1:3090/app/'), 'http://127.0.0.1:3090');
  assert.throws(() => normalizeDshaBaseUrl('ftp://x'));
  assert.throws(() => normalizeDshaBaseUrl('http://x/?token=1'));
});

test('capability table device.* naming, sideEffects three-state, timeout tiers', () => {
  assert.equal(SYSTEM_BRIDGE_PROTOCOL_VERSION, 1);
  const byTool = new Map(DSHA_CAPABILITIES.map((entry) => [entry.tool, entry]));
  assert.equal(byTool.get('android_get_state').capability, 'device.ui.dump');
  assert.equal(byTool.get('android_click').capability, 'device.ui.tap');
  assert.equal(byTool.get('app_ask').capability, 'device.ask');
  assert.ok(DSHA_CAPABILITIES.every((entry) => entry.capability.startsWith('device.')));
  assert.ok(
    DSHA_CAPABILITIES.every((entry) =>
      ['none', 'idempotent', 'unknown'].includes(entry.sideEffects),
    ),
  );
  assert.equal(DSHA_ENDPOINTS.uiDump.timeoutMs, 10_000);
  assert.equal(DSHA_ENDPOINTS.apps.timeoutMs, 10_000);
  assert.equal(DSHA_ENDPOINTS.uiTap.timeoutMs, 15_000);
  assert.equal(DSHA_ENDPOINTS.vscreenStatus.timeoutMs, 20_000);
  assert.equal(DSHA_ENDPOINTS.location.timeoutMs, 30_000);
  assert.equal(DSHA_ENDPOINTS.device.timeoutMs, 30_000);
  assert.equal(DSHA_ENDPOINTS.ask.timeoutMs, null);
  const definitions = dshaToolDefinitions(clientFor('http://127.0.0.1:3090'));
  const ask = definitions.find((definition) => definition.name === 'app_ask');
  assert.equal(ask.timeoutMs, null);
  assert.equal(ask.capability, 'device.ask');
  assert.equal(ask.sideEffects, 'unknown');
  const dump = definitions.find((definition) => definition.name === 'android_get_state');
  assert.equal(dump.timeoutMs, 25_000);
  assert.equal(dump.sideEffects, 'none');
});

test('timeout and disconnect map to outcome_unknown DSHA_TIMEOUT', async () => {
  const hanging = new DshaBridgeClient({
    resolveConfig: async () => ({ baseUrl: 'http://127.0.0.1:3090', token: 't', configured: true }),
    fetchImpl: async (url, init) => {
      if (String(url).includes('/app/version'))
        return new Response(JSON.stringify({ result: 'BRIDGE_PROTOCOL=3' }), { status: 200 });
      return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    },
  });
  const timedOut = await hanging.call('uiDump', {}, { timeoutMs: 20 });
  assert.equal(timedOut.state, 'outcome_unknown');
  assert.equal(timedOut.code, 'DSHA_TIMEOUT');
  const dead = new DshaBridgeClient({
    resolveConfig: async () => ({ baseUrl: 'http://127.0.0.1:3090', token: 't', configured: true }),
    fetchImpl: async (url) => {
      if (String(url).includes('/app/version'))
        return new Response(JSON.stringify({ result: 'BRIDGE_PROTOCOL=3' }), { status: 200 });
      throw new Error('connect ECONNREFUSED');
    },
  });
  const disconnected = await dead.call('device', {});
  assert.equal(disconnected.state, 'outcome_unknown');
  assert.equal(disconnected.code, 'DSHA_TIMEOUT');
});

test('bridge_headers file token: parse, precedence, never in URL', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-dsha-headers-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, '.bridge_headers');
  await writeFile(file, 'X-Token: file-secret\n', { mode: 0o600 });
  assert.equal(await readBridgeHeadersToken(file), 'file-secret');
  assert.equal(await readBridgeHeadersToken(path.join(directory, 'missing')), '');
  const bridge = await fakeBridge(t);
  const client = new DshaBridgeClient({
    resolveConfig: async () => ({
      baseUrl: bridge.baseUrl,
      token: '',
      tokenFile: file,
      configured: true,
    }),
  });
  const config = await client.config();
  assert.equal(config.tokenSource, 'headers-file');
  assert.equal(config.tokenConfigured, true);
  await client.call('device', {});
  const request = bridge.requests.find((req) => req.url.pathname === '/app/device');
  assert.equal(request.headers['x-token'], 'file-secret');
  assert.ok(!request.url.href.includes('file-secret'));
  // Settings token wins over file.
  const settingsFirst = new DshaBridgeClient({
    resolveConfig: async () => ({
      baseUrl: bridge.baseUrl,
      token: 'settings-secret',
      tokenFile: file,
      configured: true,
    }),
  });
  assert.equal((await settingsFirst.config()).tokenSource, 'settings');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createApp } from '../apps/server/app.mjs';
import {
  OWN_BRIDGE_PROTOCOL,
  OwnBridgeClient,
  normalizeOwnBridgeBaseUrl,
  ownBridgeToolDefinitions,
} from '../apps/core/own-bridge.mjs';
import {
  probeService,
  restartService,
  serviceStatus,
  startGuardian,
  startService,
  stopGuardian,
  stopService,
  supervisorConfig,
  watchService,
} from '../apps/core/service-supervisor.mjs';
import { runBridgeCommand } from '../scripts/bridge.mjs';

const headers = { 'Content-Type': 'application/json', 'X-M-Aigent': '1' };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

// Fake M-Aigent service: answers /api/health like the real one.
const FAKE_SERVICE = `import http from 'node:http';
http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ status: 'ok', service: 'm-aigent', version: '9.9.9.9', bootId: String(process.pid) }));
}).listen(Number(process.env.MAIGENT_PORT), process.env.MAIGENT_HOST);`;

async function fakeProject(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'maigent-bridge-'));
  await mkdir(path.join(root, 'apps', 'server'), { recursive: true });
  await writeFile(path.join(root, 'apps', 'server', 'server.mjs'), FAKE_SERVICE);
  const port = await freePort();
  const config = supervisorConfig(
    {},
    { host: '127.0.0.1', port, projectDirectory: root, dataDirectory: path.join(root, '.data') },
  );
  t.after(async () => {
    await stopService(config).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  return { root, port, config };
}

test('桥拉起服务：未运行则拉起，已运行不重复，停止/重启真实生效', async (t) => {
  const { config } = await fakeProject(t);
  assert.equal((await probeService(config)).running, false);

  const started = await startService(config, { healthTimeoutMs: 10_000 });
  assert.equal(started.ok, true);
  assert.equal(started.alreadyRunning, false);
  assert.ok(started.pid > 0);
  const status = await serviceStatus(config);
  assert.equal(status.running, true);
  assert.equal(status.version, '9.9.9.9');
  assert.equal(status.pid, started.pid);
  assert.equal(status.guardian.running, false);

  const again = await startService(config);
  assert.equal(again.ok, true);
  assert.equal(again.alreadyRunning, true);

  const restarted = await restartService(config, { healthTimeoutMs: 10_000 });
  assert.equal(restarted.ok, true);
  assert.notEqual(restarted.pid, started.pid);
  assert.equal((await probeService(config)).running, true);

  const stopped = await stopService(config);
  assert.equal(stopped.ok, true);
  assert.equal((await probeService(config)).running, false);
  // Stopping again is a clean no-op, not an error.
  assert.equal((await stopService(config)).ok, true);
});

test('桥守护：服务被杀后自动拉回；端口被占不乱杀', async (t) => {
  const { config } = await fakeProject(t);
  const started = await startService(config, { healthTimeoutMs: 10_000 });
  assert.equal(started.ok, true);
  const watcher = watchService(config, { intervalMs: 300 });
  t.after(() => watcher.stop());
  // Simulate the phone OS killing the service.
  process.kill(started.pid, 'SIGKILL');
  const deadline = Date.now() + 15_000;
  let health = await probeService(config);
  while (!health.running && Date.now() < deadline) {
    await sleep(300);
    health = await probeService(config);
  }
  assert.equal(health.running, true, 'guardian should relaunch the killed service');
  const status = await serviceStatus(config);
  assert.notEqual(status.pid, started.pid);
  watcher.stop();
  await stopService(config);

  // Port held by another program: start refuses, occupant untouched.
  const occupant = http.createServer((req, res) => res.end('other'));
  await new Promise((resolve) => occupant.listen(config.port, '127.0.0.1', resolve));
  t.after(() => occupant.close());
  const refused = await startService(config);
  assert.equal(refused.ok, false);
  assert.match(refused.message, /已被其他程序占用/);
  const stillThere = await fetch(`http://127.0.0.1:${config.port}/`).then((r) => r.text());
  assert.equal(stillThere, 'other');
});

test('桥 CLI：status/start/stop 走同一守护实现', async (t) => {
  const { config } = await fakeProject(t);
  const lines = [];
  const log = (line) => lines.push(line);
  const before = await runBridgeCommand('status', config, { log });
  assert.equal(before.status.running, false);
  const started = await runBridgeCommand('start', config, { log, healthTimeoutMs: 10_000 });
  assert.equal(started.ok, true);
  const after = await runBridgeCommand('status', config, { log });
  assert.equal(after.status.running, true);
  assert.equal((await runBridgeCommand('stop', config, { log })).ok, true);
  assert.equal((await runBridgeCommand('bogus', config, { log })).ok, false);
});

test('桥守护进程：startGuardian 拉起独立进程，stopGuardian 精确停止', async (t) => {
  const { root, config } = await fakeProject(t);
  const script = path.join(root, 'fake-bridge.mjs');
  await writeFile(script, 'setInterval(() => {}, 1000);');
  const started = startGuardian(config, { bridgeScript: script });
  assert.equal(started.ok, true);
  assert.ok(started.pid > 0);
  const again = startGuardian(config, { bridgeScript: script });
  assert.equal(again.alreadyRunning, true);
  assert.equal((await serviceStatus(config)).guardian.running, true);
  assert.equal(stopGuardian(config).ok, true);
  await sleep(300);
  assert.equal((await serviceStatus(config)).guardian.running, false);
});

test('自有桥宿主协议：回环限定、token 只走 header、未接入如实 HOST_PENDING', async (t) => {
  assert.throws(() => normalizeOwnBridgeBaseUrl('http://192.168.1.5:3190'), /只走本机直连/);
  assert.throws(() => normalizeOwnBridgeBaseUrl('http://127.0.0.1:3190/?token=x'), /不要带 query/);
  assert.equal(normalizeOwnBridgeBaseUrl(''), 'http://127.0.0.1:3190');

  // Unconfigured: honest pending, no fake success.
  const pending = new OwnBridgeClient({ resolveConfig: async () => ({}), env: {} });
  const pendingStatus = await pending.status({ force: true });
  assert.equal(pendingStatus.hostPending, true);
  assert.equal(pendingStatus.reachable, false);
  const pendingCall = await pending.invoke('host.ui.screenshot');
  assert.equal(pendingCall.ok, false);
  assert.equal(pendingCall.code, 'HOST_PENDING');

  // Fake host implementing the protocol; records how it was called.
  const seen = [];
  const host = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen.push({
      url: req.url,
      token: req.headers['x-m-aigent-bridge-token'] ?? null,
      body: Buffer.concat(chunks).toString('utf8'),
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/bridge/v1/health')
      res.end(
        JSON.stringify({
          protocol: OWN_BRIDGE_PROTOCOL,
          host: { platform: 'android', model: 'fake' },
          capabilities: ['host.device.describe', 'host.ui.tap', 'host.notify'],
        }),
      );
    else
      res.end(
        JSON.stringify({
          ok: true,
          state: 'succeeded',
          code: 'OK',
          output: 'done',
          value: { tapped: true },
        }),
      );
  });
  await new Promise((resolve) => host.listen(0, '127.0.0.1', resolve));
  t.after(() => host.close());
  const baseUrl = `http://127.0.0.1:${host.address().port}`;
  const client = new OwnBridgeClient({
    resolveConfig: async () => ({ baseUrl, token: 'sekret-token', configured: true }),
    env: {},
  });
  const status = await client.status({ force: true });
  assert.equal(status.reachable, true);
  assert.equal(status.compatible, true);
  assert.equal(status.hostPending, false);
  const tapped = await client.invoke('host.ui.tap', { text: '确定' });
  assert.equal(tapped.ok, true);
  assert.deepEqual(tapped.value, { tapped: true });
  // Credential in header only, never in any URL.
  assert.ok(seen.every((entry) => entry.token === 'sekret-token'));
  assert.ok(seen.every((entry) => !entry.url.includes('sekret')));
  // Capability the host did not declare: honest refusal, no call sent.
  const undeclared = await client.invoke('host.location');
  assert.equal(undeclared.ok, false);
  assert.equal(undeclared.code, 'CAPABILITY_NOT_FOUND');

  // Tool definitions carry M-Aigent naming + approval flags.
  const definitions = ownBridgeToolDefinitions(client);
  const click = definitions.find((entry) => entry.name === 'host_click');
  assert.equal(click.group, 'bridge');
  assert.equal(click.risk, 'write');
  assert.equal(click.requiresApproval, true);
  assert.equal(click.capability, 'host.ui.tap');
  // host_notify (3.0.9): conversationId/id in schema, and the
  // calling conversation is injected when the model omits it so
  // tap-to-open + inline reply land in this session.
  const notify = definitions.find((entry) => entry.name === 'host_notify');
  assert.ok(notify.inputSchema.properties.conversationId);
  assert.ok(notify.inputSchema.properties.id);
  const notified = await notify.execute(
    { text: '好了' },
    { conversationId: 'conv-1', callId: 'call-1' },
  );
  assert.equal(notified.ok, true);
  const notifyBody = JSON.parse(seen.at(-1).body);
  assert.equal(notifyBody.capability, 'host.notify');
  assert.equal(notifyBody.arguments.conversationId, 'conv-1');
  // host_root (3.1.5): root channel supersedes Shizuku/adb rung;
  // execute risk, approval-gated, command required.
  const rootTool = definitions.find((entry) => entry.name === 'host_root');
  assert.ok(rootTool);
  assert.equal(rootTool.capability, 'host.root.exec');
  assert.equal(rootTool.risk, 'execute');
  assert.equal(rootTool.requiresApproval, true);
  assert.deepEqual(rootTool.inputSchema.required, ['command']);
  // Virtual screen (3.2.0): root-daemon tools, status/see reads,
  // actions approval-gated writes, close idempotent.
  const vscreenExpect = {
    host_vscreen_status: ['host.vscreen.status', 'read', false],
    host_vscreen_create: ['host.vscreen.create', 'write', true],
    host_vscreen_launch: ['host.vscreen.launch', 'write', true],
    host_vscreen_see: ['host.vscreen.see', 'read', false],
    host_vscreen_dump: ['host.vscreen.dump', 'read', false],
    host_vscreen_tap: ['host.vscreen.tap', 'write', true],
    host_vscreen_swipe: ['host.vscreen.swipe', 'write', true],
    host_vscreen_type: ['host.vscreen.type', 'write', true],
    host_vscreen_key: ['host.vscreen.key', 'write', true],
    host_vscreen_close: ['host.vscreen.close', 'write', true],
  };
  for (const [name, [capability, risk, approval]] of Object.entries(vscreenExpect)) {
    const def = definitions.find((entry) => entry.name === name);
    assert.ok(def, name);
    assert.equal(def.group, 'bridge');
    assert.equal(def.capability, capability);
    assert.equal(def.risk, risk);
    assert.equal(def.requiresApproval, approval);
  }
  assert.deepEqual(
    definitions.find((entry) => entry.name === 'host_vscreen_launch').inputSchema.required,
    ['package'],
  );
  assert.deepEqual(
    definitions.find((entry) => entry.name === 'host_vscreen_tap').inputSchema.required,
    ['x', 'y'],
  );
  const location = definitions.find((entry) => entry.name === 'host_location');
  assert.equal(location.risk, 'read');
  assert.equal(location.requiresApproval, true);

  // Built-in browser tools: open/click/type are approval-gated writes,
  // read/screenshot are plain reads, capabilities map to host.browser.*.
  const browserExpect = {
    browser_open: ['host.browser.open', 'write', true],
    browser_read: ['host.browser.read', 'read', false],
    browser_click: ['host.browser.click', 'write', true],
    browser_type: ['host.browser.type', 'write', true],
    browser_screenshot: ['host.browser.screenshot', 'read', false],
    browser_eval: ['host.browser.eval', 'write', true],
    browser_push: ['host.browser.push', 'write', true],
  };
  for (const [name, [capability, risk, approval]] of Object.entries(browserExpect)) {
    const def = definitions.find((entry) => entry.name === name);
    assert.ok(def, name);
    assert.equal(def.group, 'bridge');
    assert.equal(def.capability, capability);
    assert.equal(def.risk, risk);
    assert.equal(def.requiresApproval, approval);
  }
  const browserOpen = definitions.find((entry) => entry.name === 'browser_open');
  assert.deepEqual(browserOpen.inputSchema.required, ['url']);
  // click/type descriptions must teach the navigated contract
  // (2.9.1): the host waits for navigation to finish, then
  // value.navigated says whether the page actually jumped.
  for (const name of ['browser_click', 'browser_type']) {
    const def = definitions.find((entry) => entry.name === name);
    assert.match(def.description, /value\.navigated/, name);
    assert.match(def.description, /navigated=false/, name);
  }
  // browser_push: url optional (pushes current page), message optional.
  const browserPush = definitions.find((entry) => entry.name === 'browser_push');
  assert.equal(browserPush.inputSchema.required, undefined);
  assert.ok(browserPush.inputSchema.properties.url);
  assert.ok(browserPush.inputSchema.properties.message);
  // browser_eval (2.9.4): expression required, approval-gated
  // because page-context JS is not a read sandbox.
  const browserEval = definitions.find((entry) => entry.name === 'browser_eval');
  assert.deepEqual(browserEval.inputSchema.required, ['expression']);
  assert.match(browserEval.description, /不是只读沙箱/);
});

test('内嵌 Android：桥默认已配置，browser_* 工具可下发', async () => {
  // Regression: the APK never injected MAIGENT_BRIDGE_URL, so bridge
  // tools (host_*/browser_*) were filtered out of the model tool list.
  const client = new OwnBridgeClient({
    env: { MAIGENT_EMBEDDED_ANDROID: '1' },
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          protocol: OWN_BRIDGE_PROTOCOL,
          host: { app: 'M-Aigent' },
          capabilities: ['host.browser.open'],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
  });
  const status = await client.status({ force: true });
  assert.equal(status.configured, true);
  assert.equal(status.reachable, true);
  assert.equal(status.baseUrl, 'http://127.0.0.1:3190');
});

(process.env.MAIGENT_EMBEDDED_ANDROID==='1'?test.skip:test)('状态页/API：自有桥真实状态、工具不可用、桥服务操作接口', async (t) => {
  // This case asserts the unconfigured desktop state (hostPending,
  // bridge tools unavailable). On device the gate inherits
  // MAIGENT_EMBEDDED_ANDROID=1 (+ bridge env), which makes the
  // bridge configured-by-construction and its tools enabled —
  // the 3.7.7 gate failure (enabled 34 !== 0). Isolate the env
  // for the whole case and restore it afterwards.
  const isolatedEnvKeys = [
    'MAIGENT_EMBEDDED_ANDROID',
    'MAIGENT_BRIDGE_URL',
    'MAIGENT_BRIDGE_TOKEN',
    'MAIGENT_BRIDGE_TOKEN_FILE',
  ];
  const previousEnv = Object.fromEntries(
    isolatedEnvKeys.map((key) => [key, process.env[key]]),
  );
  for (const key of isolatedEnvKeys) delete process.env[key];
  t.after(() => {
    for (const key of isolatedEnvKeys) {
      if (previousEnv[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[key];
    }
  });
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'maigent-bridge-app-'));
  const rootDirectory = path.join(temporary, 'root');
  const dataDirectory = path.join(temporary, 'data');
  await mkdir(rootDirectory);
  const { config } = await fakeProject(t);
  const app = await createApp({
    rootDirectory,
    dataDirectory,
    staticDirectory: path.join(temporary, 'no-static'),
    bridgeSupervisor: { config },
    modelGateway: {
      status: () => ({ mode: 'embedded', state: 'running', connected: true }),
      initialize: async () => {},
      close: async () => {},
      chat: async () => ({ model: 'fake/m', content: '好' }),
    },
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

  const status = await (await fetch(`${url}/api/status`)).json();
  assert.equal(status.device.version, '3.7.9');
  assert.equal(status.device.ownBridge.hostPending, true);
  assert.equal(status.device.ownBridge.reachable, false);
  assert.equal(status.device.service.running, false);
  assert.equal(status.device.service.guardian.running, false);
  assert.ok(status.permissions.toolsByKind.bridge.total > 0);
  assert.equal(status.permissions.toolsByKind.bridge.enabled, 0);

  const catalog = await (await fetch(`${url}/api/capabilities`)).json();
  const bridgeTools = catalog.tools.filter((tool) => tool.kind === 'bridge');
  assert.ok(bridgeTools.length >= 10);
  assert.ok(bridgeTools.every((tool) => tool.available === false && tool.enabled === false));
  assert.match(bridgeTools[0].unavailableReason, /待宿主/);
  assert.ok(catalog.bridges.some((bridge) => bridge.id === 'm-aigent-bridge'));
  assert.equal(catalog.ownBridge.configured, false);

  // Bridge service actions over HTTP: health -> start -> health -> stop.
  const action = (body) =>
    fetch(`${url}/api/bridge/service`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    }).then(async (r) => ({ status: r.status, body: await r.json() }));
  assert.equal((await action({ action: 'health' })).body.ok, false);
  const started = await action({ action: 'start' });
  assert.equal(started.body.ok, true);
  assert.equal(started.body.service.running, true);
  assert.equal((await action({ action: 'health' })).body.ok, true);
  assert.equal((await action({ action: 'stop' })).body.ok, true);
  assert.equal((await action({ action: 'nope' })).status, 400);
  // Mutations require the same-origin mutation headers.
  const noHeaders = await fetch(`${url}/api/bridge/service`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'start' }),
  });
  assert.equal(noHeaders.status, 403);

  // Settings: ownBridge token is write-only, non-loopback rejected.
  const saved = await fetch(`${url}/api/tools/settings`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ ownBridge: { baseUrl: 'http://127.0.0.1:3190', token: 'abc123' } }),
  }).then((r) => r.json());
  assert.equal(saved.ownBridge.configured, true);
  assert.equal(saved.ownBridge.tokenConfigured, true);
  assert.equal(JSON.stringify(saved).includes('abc123'), false);
  const rejected = await fetch(`${url}/api/tools/settings`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ ownBridge: { baseUrl: 'http://10.0.0.2:3190' } }),
  });
  assert.equal(rejected.status, 400);
  const bridgeStatus = await (await fetch(`${url}/api/tools/bridge/status?force=1`)).json();
  assert.equal(bridgeStatus.configured, true);
  assert.equal(bridgeStatus.hostPending, true);
  assert.ok(bridgeStatus.service);
});

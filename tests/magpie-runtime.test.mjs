import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import {
  EmbeddedMagpieRuntime,
  injectMagpieUiTweaks,
  isEmbeddedBlockedWrite,
  isPageNavigation,
  magpieWaitingPage,
} from '../apps/server/magpie-runtime.mjs';
import { HEADER_PRESETS_JS } from '../apps/server/header-presets.mjs';

const fixtureScript = `#!/usr/bin/env node
import http from 'node:http';
const web = process.argv.find((arg) => arg.startsWith('--web='))?.slice(6);
const gateway = process.env.MAGPIE_ADDR;
const response = (res, body, status = 200, headers = {}) => { res.writeHead(status, {'content-type':'application/json', ...headers}); res.end(JSON.stringify(body)); };
let abortedResponses = 0;
const gw = http.createServer((req,res) => {
  if (req.url.startsWith('/v1/responses')) { req.resume(); req.on('close', () => { abortedResponses += 1; }); return; }
  if (req.url === '/') return response(res, {name:'magpie',version:'fixture-1'});
  if (req.url.startsWith('/v1/models')) return response(res, {object:'list',data:[]});
  if (req.url.startsWith('/v1/magpie/usage')) return response(res, {period:new URL(req.url,'http://x').searchParams.get('period'),calls:abortedResponses});
  return response(res, {error:'no'}, 404);
});
const ui = http.createServer((req,res) => {
  if (req.url.startsWith('/?k=')) { const k = new URL(req.url,'http://x').searchParams.get('k'); return response(res, {ok:true}, 302, {'set-cookie':[
    'magpie_web_'+ui.address().port+'='+k+'; Path=/; HttpOnly'
  ]}); }
  if (req.headers.cookie?.startsWith('magpie_web_')) {
    if (req.url === '/' || req.url.startsWith('/?view=')) { res.writeHead(200, {'content-type':'text/html; charset=utf-8', etag:'"fixture"', 'cache-control':'no-cache'}); return res.end('<!doctype html><html><head><title>magpie</title></head><body><button id="update">Update</button><button id="updateHide">x</button><nav id="nav"><button data-view="agents" class="on">Agents</button><button data-view="providers">Providers</button></nav></body></html>'); }
    if (req.url.startsWith('/app.js')) { res.writeHead(200, {'content-type':'text/javascript'}); return res.end('console.log("magpie")'); }
    return response(res, {ok:true,path:req.url});
  }
  return response(res, {error:'auth'}, 401);
});
gw.listen(Number(gateway.split(':').pop()), '127.0.0.1'); ui.listen(Number(web.split(':').pop()), '127.0.0.1');
const close = () => { gw.close(); ui.close(); setTimeout(() => process.exit(0), Number(process.env.FIXTURE_STOP_DELAY || 0)); };
process.on('SIGTERM', close); process.on('SIGINT', close);
`;

async function fixture(t, extra = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'magpie-runtime-'));
  const binary = path.join(root, 'fixture-node');
  const data = path.join(root, 'data');
  await writeFile(binary, fixtureScript, { mode: 0o755 });
  await chmod(binary, 0o755);
  const runtime = new EmbeddedMagpieRuntime({
    binaryPath: binary,
    dataDirectory: data,
    startupTimeoutMs: 1200,
    stopTimeoutMs: 500,
    timeoutMs: 300,
    ...extra,
  });
  t.after(async () => {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  });
  return { runtime, root, binary, data };
}

test('starts with a fake shebang binary, sends fixed gateway paths and Cookie management requests', async (t) => {
  const { runtime } = await fixture(t);
  await runtime.start();
  assert.equal(runtime.status().state, 'running');
  assert.deepEqual(await runtime.gatewayRequest('/v1/models'), { object: 'list', data: [] });
  assert.deepEqual(await runtime.gatewayRequest('/v1/magpie/usage?period=7d&tz=UTC'), {
    period: '7d',
    calls: 0,
  });
  assert.deepEqual(await runtime.request('/api/providers'), { ok: true, path: '/api/providers' });
  await assert.rejects(runtime.request('/api/provider/off', { method: 'GET' }), {
    code: 'MAGPIE_INVALID_METHOD',
  });
  await assert.rejects(runtime.gatewayRequest('/v1/unknown'), { code: 'MAGPIE_INVALID_PATH' });
  await assert.rejects(runtime.gatewayRequest('/v1/magpie/usage?period=all'), {
    code: 'MAGPIE_INVALID_QUERY',
  });
});

test('duplicate start/stop join the same lifecycle and close is awaitable', async (t) => {
  const { runtime } = await fixture(t);
  const [a, b] = await Promise.all([runtime.start(), runtime.start()]);
  assert.equal(a.pid, b.pid);
  const [s1, s2] = await Promise.all([runtime.stop(), runtime.stop()]);
  assert.equal(s1.state, 'stopped');
  assert.equal(s2.state, 'stopped');
  const closed = runtime.close();
  assert.ok(closed instanceof Promise);
  assert.equal((await closed).state, 'stopped');
  await assert.rejects(runtime.start(), { code: 'MAGPIE_RUNTIME_CLOSED' });
});

test('startup failure is bounded and does not expose binary path or environment', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'magpie-runtime-fail-'));
  const runtime = new EmbeddedMagpieRuntime({
    binaryPath: path.join(root, 'missing-binary'),
    dataDirectory: path.join(root, 'data'),
    startupTimeoutMs: 100,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(runtime.start(), (error) => {
    assert.equal(error.code, 'MAGPIE_BINARY_MISSING');
    assert.equal(JSON.stringify(error).includes(root), false);
    return true;
  });
});

test('data lock prevents a second process and is released after stop', async (t) => {
  const { runtime, data, binary } = await fixture(t);
  await runtime.start();
  const other = new EmbeddedMagpieRuntime({
    binaryPath: binary,
    dataDirectory: data,
    startupTimeoutMs: 1200,
  });
  t.after(() => other.close());
  await assert.rejects(other.start(), { code: 'MAGPIE_DATA_BUSY' });
  await runtime.stop();
  await other.start();
  await other.close();
});

test('stale data lock is reclaimed: dead owner, corrupt file, leftover reclaim gate, reused pid', async (t) => {
  const deadPid = await new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    child.once('exit', () => resolve(child.pid));
  });
  const old = new Date(Date.now() - 60_000);
  const cases = [
    // Previous server died; its Magpie child is gone too.
    async (lock) => writeFile(lock, JSON.stringify({ pid: deadPid, token: 'x', childPid: deadPid })),
    // Killed mid-write: truncated record must not pin the directory.
    async (lock) => {
      await writeFile(lock, '{"pid":');
      await utimes(lock, old, old);
    },
    // Killed during recovery: legacy empty reclaim gate left behind.
    async (lock) => {
      await writeFile(lock, JSON.stringify({ pid: deadPid, token: 'x', childPid: null }));
      await writeFile(`${lock}.reclaim`, '');
      await utimes(`${lock}.reclaim`, old, old);
    },
    // Owner pid reused (here: by this very process, not holding the lock).
    async (lock) => writeFile(lock, JSON.stringify({ pid: process.pid, token: 'x', childPid: null })),
  ];
  for (const plant of cases) {
    const { runtime, data } = await fixture(t);
    await mkdir(data, { recursive: true });
    await plant(path.join(data, '.magpie-runtime.lock'));
    await runtime.start();
    assert.equal(runtime.status().state, 'running');
    await runtime.stop();
  }
});

test('3.4.0: continuous DATA_BUSY past grace terminates leftover lock owner and takes over', async (t) => {
  const { runtime, root, data } = await fixture(t, {
    busyTakeoverMs: 100,
    restartBaseDelayMs: 50,
  });
  // Leftover old service: live process with a server cmdline holding
  // the lock (Android restart where the old :node never exited).
  const leftoverScript = path.join(root, 'server.mjs');
  await writeFile(leftoverScript, 'setInterval(() => {}, 1000);\n');
  const leftover = spawn(process.execPath, [leftoverScript], { stdio: 'ignore' });
  t.after(() => leftover.kill('SIGKILL'));
  const stat = await readFile(`/proc/${leftover.pid}/stat`, 'utf8');
  const startTicks = Number(stat.slice(stat.lastIndexOf(') ') + 2).split(' ')[19]);
  await mkdir(data, { recursive: true });
  await writeFile(
    path.join(data, '.magpie-runtime.lock'),
    JSON.stringify({ pid: leftover.pid, token: 'old', startTicks, childPid: null }),
  );
  await assert.rejects(runtime.start(), { code: 'MAGPIE_DATA_BUSY' });
  // Busy retry keeps trying; past the grace period it terminates
  // the verified leftover owner and takes over by itself.
  const deadline = Date.now() + 10_000;
  while (runtime.status().state !== 'running' && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(runtime.status().state, 'running');
  assert.throws(() => process.kill(leftover.pid, 0), { code: 'ESRCH' });
  await runtime.stop();
});

test('old process exit cannot replace a newer generation and request concurrency is bounded', async (t) => {
  const { runtime } = await fixture(t);
  await runtime.start();
  const oldPid = runtime.status().pid;
  await runtime.stop();
  await runtime.start();
  assert.notEqual(runtime.status().pid, oldPid);
  const pending = Array.from({ length: 9 }, () =>
    runtime.gatewayRequest('/v1/models', { timeoutMs: 200 }),
  );
  const results = await Promise.allSettled(pending);
  assert.ok(
    results.some((result) => result.status === 'rejected' && result.reason.code === 'MAGPIE_BUSY'),
  );
});

test('Magpie 界面注入隐藏 Agent 底栏入口，默认切供应商', async (t) => {
  const html = '<html><head><title>magpie</title></head><body>Agents</body></html>';
  const injected = injectMagpieUiTweaks(html);
  assert.match(injected, /data-m-aigent="hide-magpie-agents"/);
  assert.match(injected, /#nav button\[data-view="agents"\]/);
  assert.match(injected, /magpie\.navHidden/);
  assert.equal(injectMagpieUiTweaks(injected), injected);

  const { runtime } = await fixture(t);
  await runtime.start();
  const server = http.createServer((req, res) =>
    runtime.proxyWeb(req, res, req.url.slice('/magpie'.length), { prefix: '/magpie' }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  const page = await fetch(`${url}/magpie/`, { headers: { 'If-None-Match': '"fixture"' } });
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('etag'), null);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  const body = await page.text();
  assert.match(body, /hide-magpie-agents/);
  assert.equal(Number(page.headers.get('content-length')), Buffer.byteLength(body));
  // Non-HTML assets pass through untouched.
  const asset = await fetch(`${url}/magpie/app.js`);
  assert.equal(await asset.text(), 'console.log("magpie")');
});

test('内嵌模式隐藏更新入口并拦截自更新 API', async (t) => {
  const injected = injectMagpieUiTweaks('<html><head></head><body></body></html>');
  assert.match(injected, /#update,#updateHide\{display:none!important\}/);
  assert.equal(isEmbeddedBlockedWrite('POST', '/api/update/install'), true);
  assert.equal(isEmbeddedBlockedWrite('POST', '/api/update/check?x=1'), true);
  assert.equal(isEmbeddedBlockedWrite('POST', '/api/restart'), true);
  assert.equal(isEmbeddedBlockedWrite('POST', '/api/update/using'), false);
  assert.equal(isEmbeddedBlockedWrite('GET', '/api/update'), false);

  const { runtime } = await fixture(t);
  await runtime.start();
  const server = http.createServer(async (req, res) => {
    try {
      await runtime.proxyWeb(req, res, req.url, {});
    } catch (error) {
      res.writeHead(error.status ?? 500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: error.message, code: error.code }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  const blocked = await fetch(`${url}/api/update/install`, { method: 'POST', body: '{}' });
  assert.equal(blocked.status, 409);
  const body = await blocked.json();
  assert.equal(body.code, 'MAGPIE_EMBEDDED_UPDATE_DISABLED');
  assert.match(body.error, /M-Aigent 统一升级/);
});

(process.env.MAIGENT_EMBEDDED_ANDROID==='1'?test.skip:test)('子进程被杀后自动重启，proxyWeb 请求自愈恢复', async (t) => {
  const { runtime } = await fixture(t, { restartBaseDelayMs: 50, maxRestarts: 5 });
  await runtime.start();
  const oldPid = runtime.status().pid;
  const server = http.createServer(async (req, res) => {
    try {
      await runtime.proxyWeb(req, res, req.url.slice('/magpie'.length), { prefix: '/magpie' });
    } catch (error) {
      if (!res.headersSent)
        res.writeHead(error.status ?? 500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: error.message, code: error.code }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;

  process.kill(oldPid, 'SIGKILL');
  // No request needed: exit handler schedules a backoff restart.
  const deadline = Date.now() + 5000;
  while (
    Date.now() < deadline &&
    !(runtime.status().state === 'running' && runtime.status().pid !== oldPid)
  )
    await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(runtime.status().state, 'running');
  assert.notEqual(runtime.status().pid, oldPid);
  // Kill again and request immediately: dead-child race recovers too.
  process.kill(runtime.status().pid, 'SIGKILL');
  const page = await fetch(`${url}/magpie/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /hide-magpie-agents/);
  assert.equal(runtime.status().state, 'running');
  assert.notEqual(runtime.status().pid, oldPid);
  assert.deepEqual(await runtime.gatewayRequest('/v1/models'), { object: 'list', data: [] });

  // Explicit stop must not resurrect.
  await runtime.stop();
  const stopped = await fetch(`${url}/magpie/`);
  assert.equal(stopped.status, 409);
  assert.equal((await stopped.json()).code, 'MAGPIE_NOT_RUNNING');
});

test('gatewayRequest abort destroys the Magpie connection (true cancel)', async (t) => {
  const { runtime } = await fixture(t);
  await runtime.start();
  const controller = new AbortController();
  const pending = runtime.gatewayRequest('/v1/responses', {
    method: 'POST',
    body: { model: 'p/one', input: [] },
    timeoutMs: 5_000,
    signal: controller.signal,
  });
  await new Promise((resolve) => setTimeout(resolve, 120));
  controller.abort();
  await assert.rejects(pending, { code: 'MODEL_STREAM_STOPPED' });
  // The fixture counts client disconnects on the hanging responses
  // route: abort must close the socket, not just stop waiting.
  await new Promise((resolve) => setTimeout(resolve, 120));
  const usage = await runtime.gatewayRequest('/v1/magpie/usage?period=7d&tz=UTC');
  assert.ok(usage.calls >= 1, `gateway saw disconnect, calls=${usage.calls}`);
  assert.deepEqual(await runtime.gatewayRequest('/v1/models'), { object: 'list', data: [] });
});

test('3.2.8: 请求头预设内嵌副本与 vendor 原文件一致，含大牌子 Agent', async () => {
  const vendor = await readFile(
    new URL('../vendor/magpie/internal/gui/assets/headerpresets.js', import.meta.url),
    'utf8',
  ).catch(() => null);
  if (vendor !== null) assert.equal(HEADER_PRESETS_JS, vendor);
  for (const name of ['Claude Code', 'Cursor', 'Windsurf', 'Continue', 'Aider', 'Kiro', 'Zed'])
    assert.match(HEADER_PRESETS_JS, new RegExp(`name: "${name}"`));
});

test('3.2.9: DATA_BUSY 不耗尽重启上限，退避重试在旧进程释放后自动接管', async (t) => {
  const { runtime, data, binary } = await fixture(t);
  await runtime.start();
  // maxRestarts deliberately tiny: if busy retries consumed the
  // capped restart budget, recovery would give up after 2 tries.
  const other = new EmbeddedMagpieRuntime({
    binaryPath: binary,
    dataDirectory: data,
    startupTimeoutMs: 1200,
    stopTimeoutMs: 500,
    timeoutMs: 300,
    maxRestarts: 2,
    restartBaseDelayMs: 30,
  });
  t.after(() => other.close());
  await assert.rejects(other.start(), { code: 'MAGPIE_DATA_BUSY' });
  // Waiting, not terminally failed, and no restart budget spent.
  assert.equal(other.status().state, 'starting');
  assert.equal(other.status().error.code, 'MAGPIE_DATA_BUSY');
  assert.equal(other.status().restartAttempts, 0);
  // Several backoff rounds pass (30/60/120/240ms...) while the old
  // process still holds the directory: still waiting, still no
  // budget spent, never parked in failed.
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(other.status().state, 'starting');
  assert.equal(other.status().restartAttempts, 0);
  // Old process exits: the busy retry takes over by itself, with
  // no page reload or manual start.
  await runtime.stop();
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && other.status().state !== 'running')
    await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(other.status().state, 'running');
  assert.equal(other.status().restartAttempts, 0);
  assert.deepEqual(await other.gatewayRequest('/v1/models'), { object: 'list', data: [] });
});

test('3.2.9: 路由页代理失败时导航返回自动刷新等待页，API 保持 JSON', async (t) => {
  const { runtime, data, binary } = await fixture(t);
  await runtime.start();
  const other = new EmbeddedMagpieRuntime({
    binaryPath: binary,
    dataDirectory: data,
    startupTimeoutMs: 1200,
    stopTimeoutMs: 500,
    timeoutMs: 300,
    restartBaseDelayMs: 30,
  });
  t.after(() => other.close());
  await assert.rejects(other.start(), { code: 'MAGPIE_DATA_BUSY' });
  const server = http.createServer((req, res) => {
    const upstream = req.url.startsWith('/magpie') ? req.url.slice('/magpie'.length) : req.url;
    void other.proxyWeb(req, res, upstream, { prefix: '/magpie' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;

  // Browser/iframe navigation: short Chinese waiting page that
  // auto-refreshes instead of bare JSON.
  const page = await fetch(`${url}/magpie/`, {
    headers: { Accept: 'text/html,application/xhtml+xml' },
  });
  assert.equal(page.status, 409);
  assert.match(page.headers.get('content-type'), /text\/html/);
  const html = await page.text();
  assert.match(html, /http-equiv="refresh"/);
  assert.match(html, /旧服务还没退出/);
  assert.match(html, /首页停掉服务/);

  // API/JSON callers keep the exact JSON error contract.
  const api = await fetch(`${url}/magpie/`, { headers: { Accept: 'application/json' } });
  assert.equal(api.status, 409);
  assert.match(api.headers.get('content-type'), /application\/json/);
  assert.equal((await api.json()).code, 'MAGPIE_DATA_BUSY');
  const proxiedApi = await fetch(`${url}/api/providers`);
  assert.equal(proxiedApi.status, 409);
  assert.equal((await proxiedApi.json()).code, 'MAGPIE_DATA_BUSY');
  // A write is never a page navigation, even with an HTML Accept.
  const write = await fetch(`${url}/magpie/api/settings`, {
    method: 'POST',
    headers: { Accept: 'text/html', 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(write.status, 409);
  assert.equal((await write.json()).code, 'MAGPIE_DATA_BUSY');

  assert.equal(isPageNavigation({ method: 'GET', headers: { accept: 'text/html' } }), true);
  assert.equal(isPageNavigation({ method: 'GET', headers: { accept: '*/*' } }), false);
  assert.equal(isPageNavigation({ method: 'POST', headers: { accept: 'text/html' } }), false);
  assert.match(magpieWaitingPage('MAGPIE_DATA_BUSY'), /自动刷新/);
});

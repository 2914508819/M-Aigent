import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EmbeddedMagpieRuntime } from '../apps/server/magpie-runtime.mjs';
import { EmbeddedMagpieManagement } from '../apps/server/magpie-management.mjs';

// 3.3.6: gateway inference shared management's 1MB request cap, so a
// long conversation (200 messages x 64k) died instantly as
// MAGPIE_MANAGEMENT_FAILED (the code had no message mapping either)
// while direct inference worked — read on device as a broken proxy.
const fixtureScript = `#!/usr/bin/env node
import http from 'node:http';
const web = process.argv.find((arg) => arg.startsWith('--web='))?.slice(6);
const gateway = process.env.MAGPIE_ADDR;
const response = (res, body, status = 200, headers = {}) => { res.writeHead(status, {'content-type':'application/json', ...headers}); res.end(JSON.stringify(body)); };
const gw = http.createServer((req,res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    if (req.url === '/') return response(res, {name:'magpie',version:'fixture-1'});
    if (req.url.startsWith('/v1/responses')) return response(res, {model:'m',output_text:'ok',bytes:Buffer.concat(chunks).length});
    if (req.url.startsWith('/v1/models')) return response(res, {object:'list',data:[]});
    if (req.url.startsWith('/v1/magpie/usage')) return response(res, {period:'today',calls:0});
    return response(res, {error:'no'}, 404);
  });
});
const ui = http.createServer((req,res) => {
  if (req.url.startsWith('/?k=')) { const k = new URL(req.url,'http://x').searchParams.get('k'); return response(res, {ok:true}, 302, {'set-cookie':['magpie_web_'+ui.address().port+'='+k+'; Path=/; HttpOnly']}); }
  if (req.headers.cookie?.startsWith('magpie_web_')) return response(res, {ok:true,path:req.url});
  return response(res, {error:'auth'}, 401);
});
gw.listen(Number(gateway.split(':').pop()), '127.0.0.1'); ui.listen(Number(web.split(':').pop()), '127.0.0.1');
const close = () => { gw.close(); ui.close(); setTimeout(() => process.exit(0), 0); };
process.on('SIGTERM', close); process.on('SIGINT', close);
`;

test('3.3.6 网关大请求体放行，管理请求仍限 1MB', { skip: process.platform === 'android' ? '嵌入式 Node 无子进程 shebang 执行，桌面 CI 覆盖' : false }, async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'maigent-v336-'));
  const binary = path.join(root, 'fixture-node');
  await writeFile(binary, fixtureScript, { mode: 0o755 });
  await chmod(binary, 0o755);
  const runtime = new EmbeddedMagpieRuntime({
    binaryPath: binary,
    dataDirectory: path.join(root, 'data'),
    startupTimeoutMs: 5000,
    stopTimeoutMs: 500,
    timeoutMs: 5000,
  });
  t.after(async () => {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  });
  await runtime.start();
  // ~4.5MB of history: the exact device shape that died at 0s.
  const big = '长'.repeat(50_000);
  const reply = await runtime.gatewayRequest('/v1/responses', {
    method: 'POST',
    body: { model: 'm', input: Array.from({ length: 30 }, () => ({ role: 'user', content: big })) },
    timeoutMs: 10000,
  });
  assert.equal(reply.output_text, 'ok');
  assert.ok(reply.bytes > 1024 * 1024);
  // Management writes keep the tight cap.
  await assert.rejects(
    runtime.request('/api/settings', { method: 'POST', body: { pad: 'x'.repeat(2 * 1024 * 1024) } }),
    { code: 'MAGPIE_REQUEST_TOO_LARGE', status: 413 },
  );
});

test('3.3.6 错误透出：超限说清、上游原因带上', async (t) => {
  const make = (gatewayError) =>
    new EmbeddedMagpieManagement({
      runtime: {
        start: async () => {},
        stop: async () => {},
        status: () => ({ state: 'running', version: 'fixture-1', pid: 1 }),
        request: async () => ({}),
        gatewayRequest: async () => {
          throw gatewayError;
        },
        ensureRunning: async () => {},
      },
    });
  const tooLarge = make(
    Object.assign(new Error('内置 Magpie 请求超过大小限制。'), {
      code: 'MAGPIE_REQUEST_TOO_LARGE',
      status: 413,
    }),
  );
  t.after(() => tooLarge.close());
  await assert.rejects(
    tooLarge.chat({
      model: 'p/m',
      channel: 'gateway',
      messages: [{ role: 'user', content: '你好' }],
    }),
    (error) => {
      assert.equal(error.code, 'MAGPIE_REQUEST_TOO_LARGE');
      assert.match(error.message, /对话内容太长/);
      assert.match(error.message, /Magpie 代理/);
      return true;
    },
  );
  const refused = make(
    Object.assign(new Error('模型网关请求失败（client_not_allowed）。'), {
      code: 'client_not_allowed',
      status: 502,
      upstreamMessage: '本站 Claude 模型仅支持最新 Claude Code 客户端使用',
    }),
  );
  t.after(() => refused.close());
  await assert.rejects(
    refused.chat({
      model: 'p/m',
      channel: 'gateway',
      messages: [{ role: 'user', content: '你好' }],
    }),
    (error) => {
      assert.equal(error.code, 'client_not_allowed');
      assert.match(error.message, /仅支持最新 Claude Code/);
      return true;
    },
  );
});

test('3.3.6 钉：版本同步、网关上限独立', async () => {
  const root = new URL('..', import.meta.url);
  const pkg = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
  assert.equal(pkg.version, '3.5.2');
  const runtime = await readFile(new URL('apps/server/magpie-runtime.mjs', root), 'utf8');
  assert.match(runtime, /MAX_GATEWAY_REQUEST_BYTES = 64 \* 1024 \* 1024/);
  assert.match(runtime, /gateway \? MAX_GATEWAY_REQUEST_BYTES : MAX_REQUEST_BYTES/);
});

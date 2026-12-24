import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../apps/server/server.mjs';

// 3.3.5: Magpie hands plugin pages/panels/icons absolute
// /_magpie/plugin/<token>/... URLs (and artifacts /_magpie/a/...).
// The proxy only knew /magpie/ and unknown /api/, so the iframe load
// fell into M-Aigent's static handler: STATIC_NOT_FOUND in the shell.
test('3.3.5 插件页绝对路径走 Magpie 代理，沙箱 Origin null 放行', async (t) => {
  const temporary = await mkdtemp(path.join(tmpdir(), 'maigent-v335-'));
  const rootDirectory = path.join(temporary, 'root');
  const dataDirectory = path.join(temporary, 'data');
  const staticDirectory = path.join(temporary, 'dist');
  await Promise.all([
    mkdir(rootDirectory),
    mkdir(dataDirectory),
    mkdir(staticDirectory, { recursive: true }),
  ]);
  await writeFile(path.join(staticDirectory, 'index.html'), '<!doctype html><title>t</title>');
  const proxied = [];
  const modelGateway = {
    status: () => ({ mode: 'fixture', connected: false, inference: 'not_tested' }),
    close: async () => {},
    webProxyAvailable: true,
    proxyWeb: async (request, response, upstreamPath) => {
      proxied.push({ method: request.method, upstreamPath, origin: request.headers.origin });
      request.resume();
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<html>plugin page</html>');
    },
    proxyUpgrade: () => {},
  };
  const app = await createApp({ rootDirectory, dataDirectory, staticDirectory, modelGateway });
  t.after(async () => {
    await app.shutdown();
    await rm(temporary, { recursive: true, force: true });
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${app.address().port}`;

  // The exact iframe load from the screenshot.
  const page = await fetch(`${url}/_magpie/plugin/deadbeef/index.html`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /plugin page/);
  // Artifact links share the absolute-prefix bug class.
  assert.equal((await fetch(`${url}/_magpie/a/tok/file.html`)).status, 200);
  // Sandboxed frame service write: Origin: null must reach Magpie
  // (its page service accepts only that), not die as ORIGIN_NOT_ALLOWED.
  // Raw http: fetch treats Origin as a forbidden header and drops it.
  const rawPost = (pathname, origin) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        `${url}${pathname}`,
        { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' } },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () =>
            resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }),
          );
        },
      );
      req.on('error', reject);
      req.end('{}');
    });
  const write = await rawPost('/_magpie/plugin/deadbeef/_svc/chat', 'null');
  assert.equal(write.status, 200);
  assert.deepEqual(
    proxied.map((entry) => entry.upstreamPath),
    [
      '/_magpie/plugin/deadbeef/index.html',
      '/_magpie/a/tok/file.html',
      '/_magpie/plugin/deadbeef/_svc/chat',
    ],
  );
  assert.equal(proxied[2].origin, 'null');
  // A real cross-origin write is still refused, and sign-in/passkey
  // paths are not proxied at all (embedded cookie must not sign in).
  const evil = await rawPost('/_magpie/plugin/deadbeef/_svc/chat', 'https://evil.example');
  assert.equal(evil.status, 403);
  assert.equal(JSON.parse(evil.body).code, 'ORIGIN_NOT_ALLOWED');
  const signIn = await fetch(`${url}/_magpie/sign-in`, { method: 'POST', body: 'key=x' });
  assert.notEqual(signIn.status, 200);
  assert.equal(proxied.length, 3);
});

test('3.3.5 钉：版本三处同步、Origin null 不重写', async () => {
  const root = new URL('..', import.meta.url);
  const pkg = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
  assert.equal(pkg.version, '3.3.6');
  const gradle = await readFile(new URL('android/app/build.gradle.kts', root), 'utf8');
  assert.match(gradle, /versionCode = 336/);
  assert.match(gradle, /versionName = "3\.3\.6"/);
  const components = await readFile(
    new URL('android/app/src/main/java/com/maigent/host/Components.kt', root),
    'utf8',
  );
  assert.match(components, /APP_VERSION = "3\.3\.6"/);
  const runtime = await readFile(new URL('apps/server/magpie-runtime.mjs', root), 'utf8');
  assert.match(runtime, /headers\.origin !== 'null'/);
  assert.match(runtime, /'origin: null'/);
});

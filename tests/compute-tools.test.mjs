import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { computeToolDefinitions } from '../apps/core/compute-tools.mjs';

async function setup(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'maigent-compute-'));
  const definitions = computeToolDefinitions(async () => root);
  const byName = Object.fromEntries(definitions.map((d) => [d.name, d]));
  const context = { projectId: 'root', signal: undefined };
  const server = createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { location: '/data' });
      return res.end();
    }
    if (req.url === '/data') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ a: { b: [10, 20] } }));
    }
    if (req.url === '/echo') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(`${req.method}:${body}`);
      });
      return;
    }
    res.writeHead(404);
    res.end('nope');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  // The SSRF guard blocks loopback literals; tests reach the fixture via a
  // public-looking alias is not possible offline, so exercise the guard
  // itself plus the non-HTTP tools, and HTTP through a stubbed fetch.
  return { root, byName, context, port: server.address().port };
}

test('compute tools declare risk levels for permission modes', async (t) => {
  const { byName } = await setup(t);
  assert.equal(byName.http_fetch.risk, 'read');
  assert.equal(byName.http_request.risk, 'write');
  assert.equal(byName.http_download.risk, 'write');
  assert.equal(byName.json_query.risk, 'read');
  assert.equal(byName.script_run.risk, 'execute');
  assert.equal(byName.sqlite_query.risk, 'read');
  assert.equal(byName.sqlite_exec.risk, 'write');
});

test('http_fetch blocks private hosts and bad schemes', async (t) => {
  const { byName, context } = await setup(t);
  await assert.rejects(
    byName.http_fetch.execute({ url: 'http://127.0.0.1:3190/health' }, context),
    /PRIVATE_HOST|内网/,
  );
  await assert.rejects(
    byName.http_fetch.execute({ url: 'file:///etc/passwd' }, context),
    /http\/https/,
  );
});

test('http_fetch follows redirects and parses JSON (stubbed fetch)', async (t) => {
  const { byName, context } = await setup(t);
  const original = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url) => {
    seen.push(String(url));
    if (seen.length === 1)
      return new Response(null, { status: 302, headers: { location: 'https://example.com/data' } });
    return new Response(JSON.stringify({ a: { b: [10, 20] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  t.after(() => (globalThis.fetch = original));
  const result = await byName.http_fetch.execute({ url: 'https://example.com/redirect' }, context);
  assert.equal(result.status, 200);
  assert.equal(result.finalUrl, 'https://example.com/data');
  assert.equal(result.redirects.length, 1);
  assert.deepEqual(result.json, { a: { b: [10, 20] } });
});

test('http_download writes inside project with sha256', async (t) => {
  const { byName, context, root } = await setup(t);
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response('hello', { status: 200 });
  t.after(() => (globalThis.fetch = original));
  const result = await byName.http_download.execute(
    { url: 'https://example.com/x.txt', path: 'sub/x.txt' },
    context,
  );
  assert.equal(result.size, 5);
  assert.equal(await readFile(path.join(root, 'sub/x.txt'), 'utf8'), 'hello');
  await assert.rejects(
    byName.http_download.execute({ url: 'https://example.com/x', path: '../escape' }, context),
    /超出|相对路径/,
  );
});

test('json_query path, keys, length', async (t) => {
  const { byName, context } = await setup(t);
  const text = JSON.stringify({ a: { b: [10, 20] } });
  assert.deepEqual(
    await byName.json_query.execute({ text, query: '.a.b[1]' }, context),
    { value: 20 },
  );
  assert.deepEqual(await byName.json_query.execute({ text, query: '.a', op: 'keys' }, context), {
    keys: ['b'],
  });
  assert.deepEqual(
    await byName.json_query.execute({ text, query: '.a.b', op: 'length' }, context),
    { length: 2 },
  );
  await assert.rejects(byName.json_query.execute({ text, query: '.nope' }, context), /不存在/);
});

test('script_run computes with input, logs, no process access', async (t) => {
  const { byName, context } = await setup(t);
  const result = await byName.script_run.execute(
    { code: 'console.log("hi", input.x); return input.x + 1;', input: { x: 41 } },
    context,
  );
  assert.equal(result.result, 42);
  assert.deepEqual(result.logs, ['log: hi 41']);
  const probe = await byName.script_run.execute(
    { code: 'return typeof process;' },
    context,
  );
  assert.equal(probe.result, 'undefined');
  await assert.rejects(
    byName.script_run.execute({ code: 'while (true) {}', timeoutMs: 300 }, context),
    /上限|失败/,
  );
});

test('sqlite exec + query roundtrip, query stays read-only', async (t) => {
  const { byName, context } = await setup(t);
  await byName.sqlite_exec.execute(
    { path: 'data.db', sql: 'CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)' },
    context,
  );
  const inserted = await byName.sqlite_exec.execute(
    { path: 'data.db', sql: 'INSERT INTO t (name) VALUES (?)', params: ['喵喵'] },
    context,
  );
  assert.equal(inserted.changes, 1);
  const queried = await byName.sqlite_query.execute(
    { path: 'data.db', sql: 'SELECT name FROM t WHERE id = ?', params: [1] },
    context,
  );
  assert.deepEqual(queried.rows, [{ name: '喵喵' }]);
  await assert.rejects(
    byName.sqlite_query.execute({ path: 'data.db', sql: 'DELETE FROM t' }, context),
    /SELECT|sqlite_exec/,
  );
});

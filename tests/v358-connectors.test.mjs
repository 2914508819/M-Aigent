import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ConnectorStore, githubToolDefinitions, scanForSecrets } from '../apps/core/connectors.mjs';

async function freshStore() {
  const dir = await mkdtemp(path.join(tmpdir(), 'maigent-connectors-'));
  return { dir, store: new ConnectorStore(dir) };
}

test('connector defaults: switch off, unconfigured, no secret in public view', async () => {
  const { store } = await freshStore();
  const [github] = await store.publicList();
  assert.equal(github.id, 'github');
  assert.equal(github.enabled, false);
  assert.equal(github.configured, false);
  assert.equal(github.config.repo, '2914508819/M-Aigent');
  await assert.rejects(() => store.require('github'), /开关是关的/);
  await store.update('github', { enabled: true });
  await assert.rejects(() => store.require('github'), /未配置凭据/);
});

test('credentials persist private, never echo, clear drops to unconfigured', async () => {
  const { dir, store } = await freshStore();
  await store.update('github', {
    enabled: true,
    credentials: { token: 'placeholder-value-not-a-secret' },
    config: { repo: 'owner/repo' },
  });
  const [github] = await store.publicList();
  assert.equal(github.configured, true);
  assert.equal(github.config.repo, 'owner/repo');
  assert.ok(!JSON.stringify(github).includes('placeholder-value-not-a-secret'));
  const mode = (await stat(path.join(dir, 'connectors.json'))).mode & 0o777;
  assert.equal(mode, 0o600);
  const reloaded = new ConnectorStore(dir);
  const required = await reloaded.require('github');
  assert.equal(required.credentials.token, 'placeholder-value-not-a-secret');
  await reloaded.update('github', { credentials: { token: null } });
  assert.equal((await reloaded.publicList())[0].configured, false);
  await assert.rejects(
    () => reloaded.update('github', { config: { repo: 'not a repo' } }),
    /owner\/name/,
  );
});

function fakeGithub() {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, method: options.method ?? 'GET', body: options.body });
    const json = (value) => ({ ok: true, status: 200, json: async () => value });
    if (url.endsWith('/commits/main'))
      return json({
        sha: 'a'.repeat(40),
        commit: { message: 'head msg', committer: { date: '2026-12-29T00:00:00Z' } },
      });
    if (url.endsWith('/repos/owner/repo')) return json({ default_branch: 'main', private: false });
    if (url.includes('/git/ref/heads/main')) return json({ object: { sha: 'b'.repeat(40) } });
    if (url.includes('/git/commits/')) return json({ tree: { sha: 'c'.repeat(40) } });
    if (url.endsWith('/git/blobs')) return json({ sha: 'd'.repeat(40) });
    if (url.endsWith('/git/trees')) return json({ sha: 'e'.repeat(40) });
    if (url.endsWith('/git/commits')) return json({ sha: 'f'.repeat(40) });
    if (url.includes('/git/refs/heads/main')) return json({});
    throw new Error(`unexpected ${url}`);
  };
  return { calls, fetchImpl };
}

async function readyTools({ runTests = async () => ({ ok: true, output: '' }) } = {}) {
  const { store } = await freshStore();
  await store.update('github', {
    enabled: true,
    credentials: { token: 'placeholder-value-not-a-secret' },
    config: { repo: 'owner/repo' },
  });
  const { calls, fetchImpl } = fakeGithub();
  const definitions = githubToolDefinitions({
    store,
    resolveProjectDirectory: async () => '/tmp/project',
    fetchImpl,
    runTests,
  });
  return { store, calls, definitions };
}

test('github_status reads repo and main head', async () => {
  const { definitions } = await readyTools();
  const status = definitions.find((tool) => tool.name === 'github_status');
  assert.equal(status.risk, 'read');
  const result = await status.execute({}, { projectId: 'root' });
  assert.equal(result.repo, 'owner/repo');
  assert.equal(result.head.shortSha, 'aaaaaaa');
});

test('github_push direct-pushes main with self-fix versioned message', async () => {
  const { calls, definitions } = await readyTools();
  const push = definitions.find((tool) => tool.name === 'github_push');
  assert.equal(push.risk, 'write');
  const result = await push.execute(
    { message: 'fix thing', files: [{ path: 'apps/core/x.mjs', content: 'export {};\n' }] },
    { projectId: 'root' },
  );
  assert.equal(result.branch, 'main');
  assert.equal(result.shortCommit, 'fffffff');
  assert.match(result.message, /^\[self-fix\] v3\.6\.9 fix thing$/);
  const patch = calls.find((call) => call.method === 'PATCH');
  assert.ok(patch.url.includes('/git/refs/heads/main'));
  assert.equal(JSON.parse(patch.body).force, false);
});

test('github_push refuses when tests fail, secrets present, or switch off', async () => {
  const failing = await readyTools({ runTests: async () => ({ ok: false, output: 'boom' }) });
  const pushFail = failing.definitions.find((tool) => tool.name === 'github_push');
  await assert.rejects(
    () =>
      pushFail.execute(
        { message: 'x', files: [{ path: 'a.txt', content: 'hi' }] },
        { projectId: 'root' },
      ),
    /测试未通过/,
  );
  assert.equal(failing.calls.length, 0);

  const { store, definitions } = await readyTools();
  const push = definitions.find((tool) => tool.name === 'github_push');
  await assert.rejects(
    () =>
      push.execute(
        { message: 'x', files: [{ path: 'a.txt', content: 'token placeholder-value-not-a-secret' }] },
        { projectId: 'root' },
      ),
    /疑似密钥/,
  );
  await store.update('github', { enabled: false });
  await assert.rejects(
    () =>
      push.execute(
        { message: 'x', files: [{ path: 'a.txt', content: 'hi' }] },
        { projectId: 'root' },
      ),
    /开关是关的/,
  );
});

test('secret scan catches token shapes and credential files', () => {
  const hits = scanForSecrets([
    // Positive scan sample is synthesized at runtime so the test
    // source itself never carries a credential-shaped literal.
    { path: 'src/a.mjs', content: `const k = "${'ghp_' + '1234567890' + 'abcdefghijklmnopqrstuv'}";` },
    { path: '.env', content: 'A=1' },
    { path: 'src/ok.mjs', content: 'export const x = 1;' },
  ]);
  assert.deepEqual(
    hits.map((hit) => hit.path),
    ['src/a.mjs', '.env'],
  );
});

test('locate mode is three segmented buttons, no slider', async () => {
  const main = await readFile(
    new URL('../android/app/src/main/java/com/maigent/host/MainActivity.kt', import.meta.url),
    'utf8',
  );
  assert.ok(!main.includes('SeekBar'));
  assert.ok(main.includes('locateButtonRow'));
  assert.ok(main.includes('Prefs.setLocateMode(this@MainActivity, index)'));
});

// 3.7.3: connector real push blocked on device — the conversation
// project directory is a workspace folder without tests/, so the
// gate (which only checked <project>/tests) could never run, and
// an empty directory silently skipped the gate entirely.
// Fix: resolve the source tree from the project directory (itself,
// nested M-Aigent/, an ancestor), fall back to the running slot's
// own source root only for a self-repair push to the MAI repo,
// block honestly when no tree exists, and allow an explicit
// user-configured testGate=skip that is reported as skipped.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir } from 'node:fs/promises';
import {
  ConnectorStore,
  githubToolDefinitions,
  resolveTestGateRoot,
  ownSourceRoot,
  SELF_REPO,
} from '../apps/core/connectors.mjs';

const root = new URL('../', import.meta.url);
const read = (p) => fs.readFileSync(new URL(p, root), 'utf8');

async function tree() {
  const base = await mkdtemp(path.join(os.tmpdir(), 'v373-'));
  const project = path.join(base, 'project');
  await mkdir(project, { recursive: true });
  return { base, project };
}

test('resolveTestGateRoot: project itself, nested M-Aigent, ancestor', async () => {
  const { base, project } = await tree();
  assert.equal(resolveTestGateRoot(project), null);
  const nested = path.join(project, 'M-Aigent');
  await mkdir(path.join(nested, 'tests'), { recursive: true });
  assert.equal(resolveTestGateRoot(project), nested);
  const sub = path.join(nested, 'apps', 'core');
  await mkdir(sub, { recursive: true });
  assert.equal(resolveTestGateRoot(sub), nested);
  await mkdir(path.join(project, 'tests'), { recursive: true });
  assert.equal(resolveTestGateRoot(project), project);
  assert.equal(resolveTestGateRoot(path.join(base, 'elsewhere')), null);
  assert.equal(resolveTestGateRoot(''), null);
  assert.equal(resolveTestGateRoot(null), null);
});

test('resolveTestGateRoot: slot fallback only when allowed', async () => {
  const { project } = await tree();
  assert.equal(resolveTestGateRoot(project), null);
  assert.equal(
    resolveTestGateRoot(project, { allowOwnRootFallback: true }),
    ownSourceRoot(),
  );
  assert.ok(fs.existsSync(path.join(ownSourceRoot(), 'tests')));
});

function fakeGithub(calls) {
  return async (url, options = {}) => {
    calls.push({ url, method: options.method ?? 'GET' });
    const json = (value) => ({ ok: true, status: 200, json: async () => value });
    if (url.includes('/git/ref/heads/main')) return json({ object: { sha: 'b'.repeat(40) } });
    if (url.includes('/git/commits/')) return json({ tree: { sha: 'c'.repeat(40) } });
    if (url.endsWith('/git/blobs')) return json({ sha: 'd'.repeat(40) });
    if (url.endsWith('/git/trees')) return json({ sha: 'e'.repeat(40) });
    if (url.endsWith('/git/commits')) return json({ sha: 'f'.repeat(40) });
    if (url.includes('/git/refs/heads/main')) return json({});
    throw new Error(`unexpected ${url}`);
  };
}

async function pushTool({ directory, repo = SELF_REPO, testGate, runTests }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'v373-store-'));
  const store = new ConnectorStore(dir);
  await store.update('github', {
    enabled: true,
    credentials: { token: 'placeholder-value-not-a-secret' },
    config: { repo, ...(testGate ? { testGate } : {}) },
  });
  const calls = [];
  const definitions = githubToolDefinitions({
    store,
    resolveProjectDirectory: async () => directory,
    fetchImpl: fakeGithub(calls),
    runTests,
  });
  return { store, calls, push: definitions.find((tool) => tool.name === 'github_push') };
}

const probe = { message: 'probe', files: [{ path: 'probe.txt', content: 'hi\n' }] };

test('github_push: empty project directory blocks, never silently skips', async () => {
  let ran = false;
  const { calls, push } = await pushTool({
    directory: null,
    runTests: async () => {
      ran = true;
      return { ok: true, output: '' };
    },
  });
  await assert.rejects(() => push.execute(probe, { projectId: 'root' }), /不会静默跳过/);
  assert.equal(ran, false);
  assert.equal(calls.length, 0);
});

test('github_push: self repo allows slot fallback, other repo does not', async () => {
  const seen = [];
  const runTests = async (directory, options) => {
    seen.push(options);
    return { ok: true, output: '', testRoot: '/slot' };
  };
  const self = await pushTool({ directory: '/tmp/project', runTests });
  const result = await self.push.execute(probe, { projectId: 'root' });
  assert.equal(seen[0].allowOwnRootFallback, true);
  assert.equal(result.testsRun, true);
  assert.equal(result.testGate, 'passed');
  assert.equal(result.testRoot, '/slot');

  const other = await pushTool({ directory: '/tmp/project', repo: 'owner/repo', runTests });
  await other.push.execute(probe, { projectId: 'root' });
  assert.equal(seen[1].allowOwnRootFallback, false);
});

test('github_push: user-configured testGate=skip is explicit, not silent', async () => {
  let ran = false;
  const { push } = await pushTool({
    directory: null,
    testGate: 'skip',
    runTests: async () => {
      ran = true;
      return { ok: true, output: '' };
    },
  });
  const result = await push.execute(probe, { projectId: 'root' });
  assert.equal(ran, false);
  assert.equal(result.testsRun, false);
  assert.equal(result.testGate, 'skipped-by-user-config');
});

test('testGate config only accepts auto/skip', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'v373-cfg-'));
  const store = new ConnectorStore(dir);
  await assert.rejects(
    () => store.update('github', { config: { testGate: 'off' } }),
    /auto 或 skip/,
  );
  const [github] = await store.publicList();
  assert.equal(github.config.testGate, 'auto');
});

test('Android gate runner resolves the same tree (capability-service contract)', () => {
  const capability = read('apps/core/capability-service.mjs');
  assert.match(capability, /resolveTestGateRoot\(cwd, \{ allowOwnRootFallback \}\)/);
  assert.doesNotMatch(capability, /项目根没有 tests\//);
  const connectors = read('apps/core/connectors.mjs');
  assert.match(connectors, /MAIGENT_CONNECTOR_TEST_GATE/);
});

test('版本单一源 3.7.6 / 375，组件不升版 0.2.5.6', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.version, '3.7.6');
  assert.match(read('android/app/build.gradle.kts'), /versionCode = 376/);
  assert.match(read('android/app/build.gradle.kts'), /versionName = "3\.7\.6"/);
  assert.match(read('android/app/src/main/AndroidManifest.xml'), /android:versionCode=\"376\"/);
  assert.match(
    read('android/app/src/main/java/com/maigent/host/Components.kt'),
    /APP_VERSION = "3\.7\.6"/,
  );
});

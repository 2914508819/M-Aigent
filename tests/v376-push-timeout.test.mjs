// 3.7.7: device probe push timed out in conversation at ~157s
// while the 600s test gate ran detached and failed at ~319s,
// output lost (inside-assistant diagnosis 2026-12-31). Chain
// was misaligned at every layer: tool response cap 120s < gate
// 600s, approval window 120s, no gate progress, no persisted
// gate result, late outcome never delivered back. Fix: one
// budget chain (gate 1800s, tool gate+180s, bridge/host above
// gate), live progress, gate log persistence, journal detail,
// late-result delivery, abort stops the gate and the push.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import {
  ConnectorStore,
  githubToolDefinitions,
  defaultRunTests,
  TEST_GATE_TIMEOUT_MS,
  GITHUB_PUSH_TIMEOUT_MS,
} from '../apps/core/connectors.mjs';
import { ToolRuntime, MAX_TOOL_TIMEOUT_MS } from '../apps/core/tool-runtime.mjs';
import { ToolJournal } from '../apps/core/tool-journal.mjs';
import { AppError } from '../apps/server/errors.mjs';

const root = new URL('../', import.meta.url);
const read = (p) => fs.readFileSync(new URL(p, root), 'utf8');

test('budget chain: gate < tool < runtime ceiling, bridge/host above gate', () => {
  assert.equal(TEST_GATE_TIMEOUT_MS, 1_800_000);
  assert.equal(GITHUB_PUSH_TIMEOUT_MS, TEST_GATE_TIMEOUT_MS + 180_000);
  assert.ok(GITHUB_PUSH_TIMEOUT_MS <= MAX_TOOL_TIMEOUT_MS);
  assert.match(read('apps/core/own-bridge.mjs'), /timeoutMs: 1_920_000/);
  assert.match(
    read('android/app/src/main/java/com/maigent/host/BridgeServer.kt'),
    /coerceIn\(1_000, 1_860_000\)/,
  );
  // Agent loop no longer caps declared budgets at 120s.
  const loop = read('apps/server/agent-loop.mjs');
  assert.match(loop, /Math\.min\(2_100_000, tool\.timeoutMs\)/);
  assert.doesNotMatch(loop, /Math\.min\(120_000, tool\.timeoutMs\)/);
  // Approval window default raised off 120s.
  assert.match(read('apps/core/capability-service.mjs'), /: 600_000,\n    \},/);
});

async function readyPush({ runTests, recordGateLog } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'v376-'));
  const store = new ConnectorStore(dir);
  await store.update('github', {
    enabled: true,
    credentials: { token: 'placeholder-value-not-a-secret' },
    config: { repo: 'owner/repo' },
  });
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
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
  const definitions = githubToolDefinitions({
    store,
    resolveProjectDirectory: async () => '/tmp/project',
    fetchImpl,
    runTests,
    recordGateLog,
  });
  return { calls, push: definitions.find((tool) => tool.name === 'github_push') };
}

test('github_push declares gate-sized budget, reports progress, persists gate log', async () => {
  const progress = [];
  const gateLogs = [];
  const { push } = await readyPush({
    runTests: async (cwd, options) => {
      assert.equal(options.timeoutMs, TEST_GATE_TIMEOUT_MS);
      options.onProgress('[run-tests] 进度 已运行=15s pass=10 fail=0');
      return {
        ok: true,
        exitCode: 0,
        timedOut: false,
        testRoot: '/slot',
        durationMs: 1234,
        startedAt: '2026-12-31T00:00:00.000Z',
        output: 'all green',
      };
    },
    recordGateLog: async (gate) => gateLogs.push(gate),
  });
  assert.equal(push.timeoutMs, GITHUB_PUSH_TIMEOUT_MS);
  const result = await push.execute(
    { message: 'x', files: [{ path: 'a.txt', content: 'hi' }] },
    { projectId: 'root', callId: 'call-1', conversationId: 'conv-1', reportProgress: (t) => progress.push(t) },
  );
  assert.equal(result.testGate, 'passed');
  assert.equal(result.gateExitCode, 0);
  assert.ok(progress.some((line) => line.includes('测试门槛运行中')));
  assert.ok(progress.some((line) => line.includes('pass=10')));
  assert.equal(gateLogs.length, 1);
  assert.equal(gateLogs[0].testRoot, '/slot');
  assert.equal(gateLogs[0].exitCode, 0);
  assert.equal(gateLogs[0].callId, 'call-1');
});

test('gate failure persists log and names exitCode/timedOut/testRoot', async () => {
  const gateLogs = [];
  const { calls, push } = await readyPush({
    runTests: async () => ({
      ok: false,
      exitCode: 1,
      timedOut: false,
      testRoot: '/slot',
      durationMs: 319_000,
      output: '✖ some test\nboom tail',
    }),
    recordGateLog: async (gate) => gateLogs.push(gate),
  });
  await assert.rejects(
    () => push.execute({ message: 'x', files: [{ path: 'a.txt', content: 'hi' }] }, { projectId: 'root' }),
    /exitCode=1 timedOut=false testRoot=\/slot/,
  );
  assert.equal(calls.length, 0);
  assert.equal(gateLogs[0].ok, false);
  assert.match(gateLogs[0].output, /boom tail/);
});

test('abort during gate: no GitHub access, no late push', async () => {
  const controller = new AbortController();
  const { calls, push } = await readyPush({
    runTests: async (cwd, options) => {
      controller.abort();
      return { ok: true, exitCode: 0, timedOut: false, testRoot: '/slot', output: '' };
    },
  });
  await assert.rejects(
    () =>
      push.execute(
        { message: 'x', files: [{ path: 'a.txt', content: 'hi' }] },
        { projectId: 'root', signal: controller.signal },
      ),
    /未访问 GitHub，未推送/,
  );
  assert.equal(calls.length, 0);
});

test('defaultRunTests forwards heartbeat progress and stamps exit/duration', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'v376-gate-'));
  await mkdir(path.join(base, 'tests'), { recursive: true });
  await mkdir(path.join(base, 'scripts'), { recursive: true });
  await writeFile(
    path.join(base, 'scripts', 'run-tests.mjs'),
    "console.log('[run-tests] 进度 已运行=0s pass=1 fail=0');\nconsole.log('done');\n",
  );
  const progress = [];
  const result = await defaultRunTests(base, { onProgress: (line) => progress.push(line) });
  assert.equal(result.ok, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.timedOut, false);
  assert.ok(result.durationMs >= 0);
  assert.ok(progress.some((line) => line.includes('pass=1')));
});

test('defaultRunTests abort kills the gate child', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'v376-abort-'));
  await mkdir(path.join(base, 'tests'), { recursive: true });
  await mkdir(path.join(base, 'scripts'), { recursive: true });
  await writeFile(
    path.join(base, 'scripts', 'run-tests.mjs'),
    'setInterval(() => {}, 1000);\n',
  );
  const controller = new AbortController();
  const pending = defaultRunTests(base, { signal: controller.signal, timeoutMs: 60_000 });
  setTimeout(() => controller.abort(), 200);
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.aborted, true);
});

test('runtime accepts declared long budget; late result settles with detail', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'v376-runtime-'));
  const journal = await new ToolJournal({ dataDirectory: dir }).initialize();
  const runtime = new ToolRuntime({
    bridges: { list: () => [] },
    mcp: { listTools: async () => [] },
    journal,
    resolveContext: async () => ({ projectId: 'root' }),
  });
  runtime.registerBuiltin({
    id: 'slow.fail',
    name: 'slow_fail',
    description: 'slow',
    sideEffects: 'unknown',
    risk: 'write',
    timeoutMs: GITHUB_PUSH_TIMEOUT_MS,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: { type: 'object' },
    async execute(args, context) {
      context.reportProgress('halfway');
      await new Promise((resolve) => setTimeout(resolve, 400));
      throw new AppError(409, 'GITHUB_TESTS_FAILED', 'gate failed tail: boom', {
        knownFailure: true,
      });
    },
  });
  const progress = [];
  const timed = await runtime.invoke({
    callId: 'call-late',
    conversationId: 'conv-1',
    tool: { kind: 'builtin', toolId: 'slow.fail' },
    arguments: {},
    timeoutMs: 100,
    onProgress: ({ text }) => progress.push(text),
  });
  assert.equal(timed.state, 'outcome_unknown');
  assert.deepEqual(progress, ['halfway']);
  const late = await runtime.whenSettled('call-late', 'conv-1');
  assert.equal(late.state, 'failed');
  assert.equal(late.errorCode, 'GITHUB_TESTS_FAILED');
  assert.match(late.detail, /boom/);
  // Declared budget above the old 120s cap is accepted.
  const ok = await runtime.invoke({
    callId: 'call-long',
    conversationId: 'conv-1',
    tool: { kind: 'builtin', toolId: 'slow.fail' },
    arguments: {},
    timeoutMs: GITHUB_PUSH_TIMEOUT_MS,
  });
  assert.equal(ok.state, 'failed');
  await runtime.close();
  await journal.close();
});

test('journal v1 database migrates to v2 detail column', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'v376-journal-'));
  const file = path.join(dir, 'tool-calls.sqlite');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE tool_calls (
  call_id TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64 AND fingerprint NOT GLOB '*[^0-9a-f]*'),
  source TEXT NOT NULL,
  name TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'succeeded', 'failed', 'cancelled', 'outcome_unknown', 'waiting_input')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  error_code TEXT
) STRICT;`);
  db.exec('PRAGMA application_id = 1414155852; PRAGMA user_version = 1;');
  db.close();
  const journal = await new ToolJournal({ dataDirectory: dir }).initialize();
  const claim = journal.claim({
    callId: 'call-migrated',
    sessionId: 'conv-1',
    projectId: 'root',
    fingerprint: 'x',
    source: 'builtin',
    name: 'github.push',
  });
  assert.equal(claim.created, true);
  journal.update('call-migrated', {
    state: 'failed',
    errorCode: 'GITHUB_TESTS_FAILED',
    detail: 'output tail kept',
  });
  assert.equal(journal.get('call-migrated').detail, 'output tail kept');
  await journal.close();
  // Reopen validates the migrated schema.
  const again = await new ToolJournal({ dataDirectory: dir }).initialize();
  assert.equal(again.get('call-migrated').detail, 'output tail kept');
  await again.close();
});

test('version pin 3.7.7', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.version, '3.7.7');
  assert.match(read('android/app/build.gradle.kts'), /versionName = "3\.7\.7"/);
  assert.match(read('android/app/build.gradle.kts'), /versionCode = 377/);
  assert.match(
    read('android/app/src/main/java/com/maigent/host/Components.kt'),
    /APP_VERSION = "3\.7\.7"/,
  );
  assert.equal(JSON.parse(read('apps/web/dist/version.json')).version, '3.7.7');
  assert.match(read('android/scripts/build-apk-manual.sh'), /M-Aigent-host-3\.7\.7-debug\.apk/);
});

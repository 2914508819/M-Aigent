import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { createApp } from '../apps/server/app.mjs';
import { summarizeBackgroundTasks } from '../apps/server/background-tasks.mjs';

// Floating bar (3.1.4): the Android host polls
// GET /api/background-tasks while backgrounded and shows `label`
// verbatim on the capsule. These tests pin the counting rule
// (a running subagent's own generation entry must not double
// count) and the capsule wording.

test('悬浮条汇总：无任务时不显示（label 为 null）', () => {
  const summary = summarizeBackgroundTasks({});
  assert.deepEqual(summary, {
    running: false,
    total: 0,
    subagentCount: 0,
    generationCount: 0,
    label: null,
    detail: null,
  });
});

test('悬浮条汇总：子代理不重复计数，主对话生成单独计', () => {
  const subagents = [
    { status: 'running', label: '查资料' },
    { status: 'running', label: '改代码' },
    { status: 'completed', label: '旧任务' },
  ];
  // Each running child also sits in activeGenerations tagged
  // `subagent`; only the untagged main reply counts as generation.
  const activeGenerations = [
    { id: 'g1', subagent: '查资料' },
    { id: 'g2', subagent: '改代码' },
    { id: 'g3' },
  ];
  const both = summarizeBackgroundTasks({
    subagents,
    runningCount: 2,
    activeGenerations,
  });
  assert.equal(both.running, true);
  assert.equal(both.subagentCount, 2);
  assert.equal(both.generationCount, 1);
  assert.equal(both.total, 3);
  assert.equal(both.label, '后台任务 · 3 个（子代理 2）');
  assert.equal(both.detail, '查资料');

  const childrenOnly = summarizeBackgroundTasks({
    subagents,
    runningCount: 2,
    activeGenerations: activeGenerations.slice(0, 2),
  });
  assert.equal(childrenOnly.total, 2);
  assert.equal(childrenOnly.label, '子代理干活中 · 2 个');

  const replyOnly = summarizeBackgroundTasks({
    subagents: [{ status: 'completed', label: '旧任务' }],
    runningCount: 0,
    activeGenerations: [{ id: 'g3' }, { id: 'g4', scheduledTask: '晨报' }],
  });
  assert.equal(replyOnly.total, 2);
  assert.equal(replyOnly.label, '回复生成中 · 2 个');
  assert.equal(replyOnly.detail, null);
});

test('悬浮条汇总：runningCount 缺失时按 running 记录数，脏输入不崩', () => {
  const summary = summarizeBackgroundTasks({
    subagents: [{ status: 'running', label: '  ' }, null, { status: 'failed' }],
    activeGenerations: [null, undefined],
  });
  assert.equal(summary.subagentCount, 1);
  assert.equal(summary.generationCount, 0);
  assert.equal(summary.label, '子代理干活中 · 1 个');
  assert.equal(summary.detail, null);
});

test('GET /api/background-tasks：空闲时返回不运行，POST 拒绝', async (t) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-bg-'));
  const rootDirectory = path.join(temporary, 'root');
  const dataDirectory = path.join(temporary, 'data');
  await mkdir(rootDirectory);
  const app = await createApp({
    rootDirectory,
    dataDirectory,
    staticDirectory: path.join(temporary, 'no-static'),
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

  const response = await fetch(`${url}/api/background-tasks`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    running: false,
    total: 0,
    subagentCount: 0,
    generationCount: 0,
    label: null,
    detail: null,
  });

  const post = await fetch(`${url}/api/background-tasks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-M-Aigent': '1' },
    body: '{}',
  });
  assert.equal(post.status, 405);
});

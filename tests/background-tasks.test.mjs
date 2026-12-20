import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { createApp } from '../apps/server/app.mjs';
import { summarizeBackgroundTasks } from '../apps/server/background-tasks.mjs';

// Floating bar + island (3.1.4/3.1.8, split 3.1.9): the host
// polls GET /api/background-tasks while backgrounded. The bar
// shows actual CONTENT (tool+target / reply tail / task), the
// island shows STATUS only （工作中/看屏幕/提问/虚拟屏； 已回复
// is host-side). Counting rule pinned: a running subagent's own
// generation entry must not double count.

test('悬浮条汇总：无任务时不显示（label 为 null）', () => {
  const summary = summarizeBackgroundTasks({});
  assert.deepEqual(summary, {
    running: false,
    total: 0,
    subagentCount: 0,
    generationCount: 0,
    label: null,
    detail: null,
    status: null,
    content: null,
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
  // Content, not count: newest subagent task text.
  assert.equal(both.content, '查资料');
  assert.equal(both.label, '查资料');
  assert.equal(both.detail, '另有 2 个任务');
  assert.equal(both.status, '工作中');

  const childrenOnly = summarizeBackgroundTasks({
    subagents,
    runningCount: 2,
    activeGenerations: activeGenerations.slice(0, 2),
  });
  assert.equal(childrenOnly.total, 2);
  assert.equal(childrenOnly.content, '查资料');
  assert.equal(childrenOnly.status, '工作中');

  const replyOnly = summarizeBackgroundTasks({
    subagents: [{ status: 'completed', label: '旧任务' }],
    runningCount: 0,
    activeGenerations: [{ id: 'g3' }, { id: 'g4', scheduledTask: '晨报' }],
  });
  assert.equal(replyOnly.total, 2);
  assert.equal(replyOnly.content, '定时任务：晨报');
  assert.equal(replyOnly.detail, '另有 1 个任务');
  assert.equal(replyOnly.status, '工作中');
});

test('悬浮条汇总：runningCount 缺失时按 running 记录数，脏输入不崩', () => {
  const summary = summarizeBackgroundTasks({
    subagents: [{ status: 'running', label: '  ' }, null, { status: 'failed' }],
    activeGenerations: [null, undefined],
  });
  assert.equal(summary.subagentCount, 1);
  assert.equal(summary.generationCount, 0);
  assert.equal(summary.content, null);
  assert.equal(summary.status, '工作中');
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
    status: null,
    content: null,
  });

  const post = await fetch(`${url}/api/background-tasks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-M-Aigent': '1' },
    body: '{}',
  });
  assert.equal(post.status, 405);
});

test('3.1.9: 悬浮条显示内容（工具目标/回复尾巴），岛只显示状态', () => {
  const toolRun = {
    live: {
      text: '先看看',
      approvals: [],
      toolSteps: [
        { name: 'shell_exec', argumentsSummary: 'command=npm test', status: 'running' },
      ],
    },
  };
  const working = summarizeBackgroundTasks({
    activeGenerations: [{ id: 'g1', prompt: '修悬浮条' }],
    liveRuns: [toolRun],
  });
  assert.equal(working.content, '执行 npm test');
  assert.equal(working.status, '工作中');

  const replying = summarizeBackgroundTasks({
    activeGenerations: [{ id: 'g1', prompt: '修悬浮条' }],
    liveRuns: [{ live: { text: '已经改好了，正在构建', approvals: [], toolSteps: [] } }],
  });
  assert.equal(replying.content, '已经改好了，正在构建');
  assert.equal(replying.status, '工作中');

  const promptOnly = summarizeBackgroundTasks({
    activeGenerations: [{ id: 'g1', prompt: '把岛改成只显示状态' }],
  });
  assert.equal(promptOnly.content, '把岛改成只显示状态');

  const screen = summarizeBackgroundTasks({
    activeGenerations: [{ id: 'g1' }],
    liveRuns: [{ live: { text: '', approvals: [], toolSteps: [
      { name: 'host_screenshot', argumentsSummary: '', status: 'running' },
    ] } }],
  });
  assert.equal(screen.status, '看屏幕');
  assert.equal(screen.content, '截屏看手机');

  const asking = summarizeBackgroundTasks({
    activeGenerations: [{ id: 'g1' }],
    liveRuns: [{ live: { text: '', approvals: [{ approvalId: 'a1' }], toolSteps: [
      { name: 'host_screenshot', argumentsSummary: '', status: 'running' },
    ] } }],
  });
  assert.equal(asking.status, '提问');

  // 3.2.2: vscreen_see is 看屏幕 (eye); other vscreen ops are
  // 虚拟屏 (phone-clone) — covered in the latch test below.
  const vscreen = summarizeBackgroundTasks({
    activeGenerations: [{ id: 'g1' }],
    liveRuns: [{ live: { text: '', approvals: [], toolSteps: [
      { name: 'host_vscreen_tap', argumentsSummary: '', status: 'running' },
    ] } }],
  });
  assert.equal(vscreen.status, '虚拟屏');
});

test('岛状态 3.2.2：vscreen_see 是看屏幕，结束的截屏步闩锁几秒', () => {
  const now = 1_000_000;
  const run = (steps) => [{ live: { toolSteps: steps, approvals: [], text: '' } }];
  const base = { subagents: [], runningCount: 0, activeGenerations: [{ id: 'g' }], now };
  // Running vscreen_see: eye outranks clone.
  assert.equal(
    summarizeBackgroundTasks({
      ...base,
      liveRuns: run([{ name: 'host_vscreen_see', status: 'running' }]),
    }).status,
    '看屏幕',
  );
  // Running vscreen op: clone.
  assert.equal(
    summarizeBackgroundTasks({
      ...base,
      liveRuns: run([{ name: 'host_vscreen_tap', status: 'running' }]),
    }).status,
    '虚拟屏',
  );
  // Screenshot finished 3s ago (inside latch): eye still shows,
  // even though another tool is running now.
  assert.equal(
    summarizeBackgroundTasks({
      ...base,
      liveRuns: run([
        { name: 'host_screenshot', status: 'succeeded', endedAt: now - 3_000 },
        { name: 'shell_exec', status: 'running' },
      ]),
    }).status,
    '看屏幕',
  );
  // Latch expired: back to plain working.
  assert.equal(
    summarizeBackgroundTasks({
      ...base,
      liveRuns: run([
        { name: 'host_screenshot', status: 'succeeded', endedAt: now - 30_000 },
        { name: 'shell_exec', status: 'running' },
      ]),
    }).status,
    '工作中',
  );
});

import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { Scheduler, nextCronTime, nextRunTime, parseCron } from '../apps/server/scheduler.mjs';
import { createApp } from '../apps/server/app.mjs';
import { ROOT_PROJECT_ID } from '../apps/shared/chat-contract.mjs';

const at = (y, mo, d, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi, 0, 0);
const fmt = (date) =>
  `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()} ${date.getHours()}:${String(date.getMinutes()).padStart(2, '0')}`;

test('cron 下次时间：每天、工作日、步长、列表、跨月、周日 7', () => {
  assert.equal(fmt(nextCronTime('0 9 * * *', at(2026, 12, 10, 8, 59))), '2026-12-10 9:00');
  assert.equal(fmt(nextCronTime('0 9 * * *', at(2026, 12, 10, 9, 0))), '2026-12-11 9:00');
  // 2026-12-10 is a Thursday; weekday-only 9:00 from Friday evening -> Monday.
  assert.equal(fmt(nextCronTime('0 9 * * 1-5', at(2026, 12, 11, 18, 0))), '2026-12-14 9:00');
  assert.equal(fmt(nextCronTime('*/15 * * * *', at(2026, 12, 10, 9, 7))), '2026-12-10 9:15');
  assert.equal(fmt(nextCronTime('0 9,18 * * *', at(2026, 12, 10, 10, 0))), '2026-12-10 18:00');
  assert.equal(fmt(nextCronTime('30 8 1 * *', at(2026, 12, 10, 9, 0))), '2027-1-1 8:30');
  assert.equal(fmt(nextCronTime('0 10 * * 7', at(2026, 12, 12, 12, 0))), '2026-12-13 10:00');
  assert.equal(
    fmt(nextRunTime({ type: 'daily', time: '09:30' }, at(2026, 12, 10, 9, 30))),
    '2026-12-11 9:30',
  );
  assert.equal(
    fmt(
      nextRunTime(
        { type: 'interval', minutes: 90 },
        at(2026, 12, 10, 10, 0),
        at(2026, 12, 10, 9, 0),
      ),
    ),
    '2026-12-10 10:30',
  );
  assert.throws(() => parseCron('0 9 * *'), /5 段/);
  assert.throws(() => parseCron('61 9 * * *'), /超出范围/);
  assert.throws(() => nextCronTime('0 9 31 2 *', at(2026, 1, 1)), /没有可执行/);
});

async function schedulerFixture(t, { runner, now } = {}) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-scheduler-'));
  const scheduler = new Scheduler({
    dataDirectory: temporary,
    runner: runner ?? (async () => ({ conversationId: 'conv-1' })),
    now: now ?? (() => new Date()),
    tickMs: 60_000,
    onError: () => {},
  });
  t.after(async () => {
    await scheduler.close();
    await rm(temporary, { recursive: true, force: true });
  });
  return { scheduler, temporary };
}

const waitFor = async (check, timeoutMs = 3000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('waitFor timed out');
};

test('调度器：创建默认工作区档位、到点触发、手动运行、暂停不触发', async (t) => {
  let clock = at(2026, 12, 10, 8, 59);
  const calls = [];
  const { scheduler } = await schedulerFixture(t, {
    now: () => clock,
    runner: async (task, { trigger }) => {
      calls.push({ name: task.name, trigger, permissionMode: task.permissionMode });
      return { conversationId: 'conv-x' };
    },
  });
  await scheduler.initialize();
  const task = await scheduler.create({
    name: '每日签到',
    prompt: '签到并汇报',
    schedule: { type: 'daily', time: '09:00' },
  });
  assert.equal(task.permissionMode, 'workspace');
  assert.equal(task.missedPolicy, 'skip');
  assert.equal(fmt(new Date(task.nextRunAt)), '2026-12-10 9:00');

  clock = at(2026, 12, 10, 9, 0);
  scheduler.check();
  await waitFor(() => scheduler.list().runs[0]?.status === 'succeeded');
  assert.deepEqual(calls, [{ name: '每日签到', trigger: 'schedule', permissionMode: 'workspace' }]);
  assert.equal(scheduler.list().runs[0].conversationId, 'conv-x');
  assert.equal(fmt(new Date(scheduler.list().tasks[0].nextRunAt)), '2026-12-11 9:00');

  await scheduler.runNow(task.id);
  await waitFor(() => calls.length === 2);
  assert.equal(calls[1].trigger, 'manual');

  await scheduler.update(task.id, { enabled: false });
  assert.equal(scheduler.list().tasks[0].nextRunAt, null);
  clock = at(2026, 12, 11, 9, 0);
  scheduler.check();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls.length, 2);
  await scheduler.remove(task.id);
  assert.equal(scheduler.list().tasks.length, 0);
});

test('调度器：同任务不重叠、并发上限等待、手动重复运行被拒', async (t) => {
  let clock = at(2026, 12, 10, 8, 0);
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const started = [];
  const { scheduler } = await schedulerFixture(t, {
    now: () => clock,
    runner: async (task) => {
      started.push(task.name);
      await gate;
      return { conversationId: 'c' };
    },
  });
  await scheduler.initialize();
  const a = await scheduler.create({
    name: 'A',
    prompt: 'a',
    schedule: { type: 'interval', minutes: 1 },
  });
  await scheduler.runNow(a.id);
  await waitFor(() => started.length === 1);
  await assert.rejects(() => scheduler.runNow(a.id), /正在运行/);
  // Due again while still running -> skipped + recorded, no overlap.
  clock = at(2026, 12, 10, 8, 2);
  scheduler.check();
  assert.equal(started.length, 1);
  assert.equal(scheduler.list().runs[0].status, 'skipped');
  assert.match(scheduler.list().runs[0].error, /避免重叠/);
  release();
  await waitFor(() => scheduler.list().runningCount === 0);
});

test('调度器：错过策略 skip 记录、run-once 重启补跑', async (t) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-scheduler-missed-'));
  const past = at(2026, 12, 10, 9, 0).toISOString();
  const base = {
    prompt: '做事',
    projectId: ROOT_PROJECT_ID,
    model: null,
    permissionMode: 'workspace',
    enabled: true,
    schedule: { type: 'daily', time: '09:00' },
    createdAt: at(2026, 12, 9, 9, 0).toISOString(),
    updatedAt: past,
    lastRunAt: null,
    lastStatus: null,
    nextRunAt: past,
  };
  await writeFile(
    path.join(temporary, 'scheduled-tasks.json'),
    JSON.stringify({
      schemaVersion: 1,
      tasks: [
        { ...base, id: 'task-skip', name: '跳过', missedPolicy: 'skip' },
        { ...base, id: 'task-once', name: '补跑', missedPolicy: 'run-once' },
      ],
      runs: [],
    }),
  );
  const calls = [];
  const scheduler = new Scheduler({
    dataDirectory: temporary,
    runner: async (task, { trigger }) => {
      calls.push({ name: task.name, trigger });
      return { conversationId: 'conv-missed' };
    },
    now: () => at(2026, 12, 10, 12, 0),
    tickMs: 60_000,
    onError: () => {},
  });
  t.after(async () => {
    await scheduler.close();
    await rm(temporary, { recursive: true, force: true });
  });
  await scheduler.initialize();
  await waitFor(() => calls.length === 1);
  assert.deepEqual(calls, [{ name: '补跑', trigger: 'missed' }]);
  const runs = scheduler.list().runs;
  assert.ok(runs.some((run) => run.taskName === '跳过' && run.status === 'skipped'));
  assert.ok(runs.some((run) => run.taskName === '补跑' && run.status === 'succeeded'));
  for (const task of scheduler.list().tasks)
    assert.equal(fmt(new Date(task.nextRunAt)), '2026-12-11 9:00');
});

test('定时任务 API + 无人值守审批自动拒绝，结果落会话', async (t) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-scheduled-api-'));
  const rootDirectory = path.join(temporary, 'root');
  const dataDirectory = path.join(temporary, 'data');
  await mkdir(rootDirectory);
  let round = 0;
  const app = await createApp({
    rootDirectory,
    dataDirectory,
    staticDirectory: path.join(temporary, 'no-static'),
    modelGateway: {
      status: () => ({ mode: 'embedded', state: 'running', connected: true }),
      initialize: async () => {},
      close: async () => {},
      chat: async ({ tools, messages }) => {
        round += 1;
        if (round === 1 && tools?.length)
          return {
            model: 'fake/m',
            content: '',
            toolCalls: [
              {
                id: 'call-1',
                name: 'shell_exec',
                arguments: JSON.stringify({ command: 'echo hi' }),
              },
            ],
          };
        const toolMessage = messages.find((message) => message.role === 'tool');
        return {
          model: 'fake/m',
          content: toolMessage ? `工具结果：${toolMessage.content}` : '直接回复',
        };
      },
    },
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await app.shutdown();
    await rm(temporary, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${app.address().port}`;
  const headers = { 'Content-Type': 'application/json', 'X-M-Aigent': '1' };
  const created = await fetch(`${url}/api/scheduled-tasks`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: '跑命令',
      prompt: '执行 echo hi',
      projectId: ROOT_PROJECT_ID,
      schedule: { type: 'daily', time: '09:00' },
    }),
  });
  assert.equal(created.status, 201);
  const { task } = await created.json();
  assert.equal(task.permissionMode, 'workspace');
  assert.ok(task.nextRunAt);

  const bad = await fetch(`${url}/api/scheduled-tasks`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: '坏 cron',
      prompt: 'x',
      schedule: { type: 'cron', expression: '99 * * * *' },
    }),
  });
  assert.equal(bad.status, 400);

  const run = await fetch(`${url}/api/scheduled-tasks/${task.id}/run`, {
    method: 'POST',
    headers,
    body: '{}',
  });
  assert.equal(run.status, 202);
  await waitFor(() => app.scheduler.list().runs[0]?.status === 'succeeded');
  const record = app.scheduler.list().runs[0];
  assert.ok(record.conversationId);
  const conversation = await (
    await fetch(`${url}/api/conversations/${record.conversationId}`)
  ).json();
  assert.match(conversation.conversation.title, /定时任务：跑命令/);
  const assistant = conversation.conversation.messages.find((m) => m.role === 'assistant');
  assert.match(assistant.text, /无人值守|自动拒绝/);
  assert.ok(
    assistant.toolSteps?.some((step) => step.name === 'shell_exec' && step.status === 'denied'),
  );

  const status = await (await fetch(`${url}/api/status?projectId=${ROOT_PROJECT_ID}`)).json();
  assert.equal(status.tasks.scheduled.length, 1);
  assert.equal(status.tasks.scheduledRuns.length, 1);
  assert.ok(status.tasks.timezone);
});

test('调度器：并发上限满时 due 任务等待，空位释放后运行', async (t) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-scheduler-cap-'));
  let clock = at(2026, 12, 10, 8, 0);
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const started = [];
  const scheduler = new Scheduler({
    dataDirectory: temporary,
    maxConcurrent: 1,
    runner: async (task) => {
      started.push(task.name);
      if (task.name === '先') await gate;
      return { conversationId: 'c' };
    },
    now: () => clock,
    tickMs: 60_000,
    onError: () => {},
  });
  t.after(async () => {
    await scheduler.close();
    await rm(temporary, { recursive: true, force: true });
  });
  await scheduler.initialize();
  await scheduler.create({ name: '先', prompt: 'a', schedule: { type: 'interval', minutes: 1 } });
  await scheduler.create({ name: '后', prompt: 'b', schedule: { type: 'interval', minutes: 1 } });
  clock = at(2026, 12, 10, 8, 1);
  scheduler.check();
  await waitFor(() => started.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(started, ['先']);
  release();
  await waitFor(() => started.length === 2);
  assert.deepEqual(started, ['先', '后']);
});

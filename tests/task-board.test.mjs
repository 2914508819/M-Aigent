import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { createApp } from '../apps/server/app.mjs';
import { TaskBoard } from '../apps/server/task-board.mjs';
import { ROOT_CONVERSATION_ID, ROOT_PROJECT_ID } from '../apps/shared/chat-contract.mjs';

const headers = { 'Content-Type': 'application/json', 'X-M-Aigent': '1' };
const waitFor = async (check, timeoutMs = 5000) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

test('任务板队列：排队任务等对话空闲按 FIFO 跑，立即任务不等', async (t) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-board-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  let busy = true;
  const ran = [];
  const board = new TaskBoard({
    dataDirectory: temporary,
    isBusy: () => busy,
    runner: async (task) => {
      ran.push(task.text);
    },
  });
  await board.initialize();
  t.after(() => board.close());

  const queued1 = await board.createTask({
    projectId: 'p1',
    conversationId: 'c1',
    text: '排队一',
    mode: 'queue',
  });
  await board.createTask({ projectId: 'p1', conversationId: 'c1', text: '排队二', mode: 'queue' });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(ran, [], '对话忙时排队任务不跑');
  assert.equal(board.list('p1', 'c1').tasks[0].status, 'queued');

  // 取消排队任务后不再执行。
  await board.cancelTask(queued1.id);
  busy = false;
  board.pump();
  await waitFor(() => board.list('p1', 'c1').tasks[1].status === 'done');
  assert.deepEqual(ran, ['排队二']);
  assert.equal(board.list('p1', 'c1').tasks[1].status, 'done');

  // 立即任务不看忙闲。
  busy = true;
  await board.createTask({ projectId: 'p1', conversationId: 'c1', text: '立即', mode: 'now' });
  await waitFor(() => ran.includes('立即'));

  // 目标追踪：建、完成、恢复、删。
  const goal = await board.createGoal({ projectId: 'p1', title: '长期目标', note: '进度说明' });
  assert.equal(board.list('p1', 'c1').goals.length, 1);
  const done = await board.updateGoal(goal.id, { status: 'done' });
  assert.ok(done.completedAt);
  const restored = await board.updateGoal(goal.id, { status: 'active', note: '新进度' });
  assert.equal(restored.completedAt, null);
  assert.equal(restored.note, '新进度');
  await board.deleteGoal(goal.id);
  assert.equal(board.list('p1', 'c1').goals.length, 0);
  // 别的项目/对话看不到。
  assert.equal(board.list('p2', 'c2').tasks.length, 0);
});

test('任务板 API：立即任务进当前对话执行，目标可追踪', async (t) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-board-api-'));
  const rootDirectory = path.join(temporary, 'root');
  const dataDirectory = path.join(temporary, 'data');
  await mkdir(rootDirectory);
  const seen = [];
  const app = await createApp({
    rootDirectory,
    dataDirectory,
    staticDirectory: path.join(temporary, 'no-static'),
    modelGateway: {
      status: () => ({ mode: 'embedded', state: 'running', connected: true }),
      initialize: async () => {},
      close: async () => {},
      chat: async ({ messages }) => {
        seen.push(messages);
        return { model: 'fake/m', content: '任务做完了' };
      },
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
  const call = async (pathname, method, body) => {
    const response = await fetch(`${url}${pathname}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  };

  const created = await call('/api/task-board/tasks', 'POST', {
    projectId: ROOT_PROJECT_ID,
    conversationId: ROOT_CONVERSATION_ID,
    text: '把这件事做完',
    mode: 'now',
  });
  assert.equal(created.status, 201);
  const board = await waitFor(async () => {
    const result = await call(
      `/api/task-board?projectId=${ROOT_PROJECT_ID}&conversationId=${ROOT_CONVERSATION_ID}`,
      'GET',
    );
    return result.body.tasks[0]?.status === 'done' ? result.body : null;
  });
  assert.equal(board.tasks[0].text, '把这件事做完');
  assert.ok(
    seen.some((messages) =>
      messages.some((message) => String(message.content).includes('把这件事做完')),
    ),
    '任务文本作为用户消息进了对话',
  );
  const conversation = await call(`/api/conversations/${ROOT_CONVERSATION_ID}`, 'GET');
  assert.ok(
    conversation.body.conversation.messages.some(
      (message) => message.role === 'assistant' && message.text.includes('任务做完了'),
    ),
  );

  const goal = await call('/api/task-board/goals', 'POST', {
    projectId: ROOT_PROJECT_ID,
    title: '项目长期大目标',
    note: '待完成说明',
  });
  assert.equal(goal.status, 201);
  const listed = await call(
    `/api/task-board?projectId=${ROOT_PROJECT_ID}&conversationId=${ROOT_CONVERSATION_ID}`,
    'GET',
  );
  assert.equal(listed.body.goals[0].title, '项目长期大目标');
  assert.equal(listed.body.goals[0].status, 'active');
});

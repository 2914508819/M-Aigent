import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createApp } from '../apps/server/app.mjs';
import { SubagentManager } from '../apps/server/subagents.mjs';
import { ROOT_CONVERSATION_ID, ROOT_PROJECT_ID } from '../apps/shared/chat-contract.mjs';

const headers = { 'Content-Type': 'application/json', 'X-M-Aigent': '1' };
const waitFor = async (check, timeoutMs = 5000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.fail('waitFor timed out');
};
const lastUser = (messages) =>
  [...messages].reverse().find((message) => message.role === 'user')?.content ?? '';
const toolResult = (messages) => messages.find((message) => message.role === 'tool');

// Fake gateway driven by prompt markers. The main conversation spawns,
// the child answers (or asks for a shell approval), follow-ups append.
async function fixture(t, { gate } = {}) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-subagent-'));
  const rootDirectory = path.join(temporary, 'root');
  const dataDirectory = path.join(temporary, 'data');
  await mkdir(rootDirectory);
  const seenTools = [];
  const app = await createApp({
    rootDirectory,
    dataDirectory,
    staticDirectory: path.join(temporary, 'no-static'),
    modelGateway: {
      status: () => ({ mode: 'embedded', state: 'running', connected: true }),
      initialize: async () => {},
      close: async () => {},
      chat: async ({ messages, tools }) => {
        seenTools.push((tools ?? []).map((tool) => tool.name));
        const user = lastUser(messages);
        const result = toolResult(messages);
        if (result) return { model: 'fake/m', content: `收到工具结果：${result.content}` };
        if (user.includes('派活甲'))
          return {
            model: 'fake/m',
            content: '',
            toolCalls: [
              {
                id: 'c1',
                name: 'subagent_spawn',
                arguments: JSON.stringify({ task: '子任务甲：汇报结果', label: '甲', kind: 'session' }),
              },
            ],
          };
        if (user.includes('派活慢'))
          return {
            model: 'fake/m',
            content: '',
            toolCalls: [
              {
                id: 'c7',
                name: 'subagent_spawn',
                arguments: JSON.stringify({ task: '慢任务', label: '慢娃', kind: 'session' }),
              },
            ],
          };
        if (user.includes('定时派活'))
          return {
            model: 'fake/m',
            content: '',
            toolCalls: [
              {
                id: 'c5',
                name: 'subagent_spawn',
                arguments: JSON.stringify({ task: '子任务审批：跑命令', label: '定时娃', kind: 'session' }),
              },
            ],
          };
        if (user.includes('派活审批'))
          return {
            model: 'fake/m',
            content: '',
            toolCalls: [
              {
                id: 'c2',
                name: 'subagent_spawn',
                arguments: JSON.stringify({ task: '子任务审批：跑命令', label: '审批娃', kind: 'session' }),
              },
            ],
          };
        if (user.includes('追加指令给'))
          return {
            model: 'fake/m',
            content: '',
            toolCalls: [
              {
                id: 'c3',
                name: 'subagent_send',
                arguments: JSON.stringify({
                  id: user.split('追加指令给')[1].trim(),
                  message: '追加任务：再汇报一次',
                }),
              },
            ],
          };
        if (user.includes('[子代理交接]'))
          return { model: 'fake/m', content: '主代理汇总：子代理已交接，结果如上。' };
        if (user.includes('派活降档'))
          return {
            model: 'fake/m',
            content: '',
            toolCalls: [
              {
                id: 'c6',
                name: 'subagent_spawn',
                arguments: JSON.stringify({
                  task: '子任务审批：跑命令',
                  label: '降档娃',
                  kind: 'session',
                  permissionMode: 'read-only',
                }),
              },
            ],
          };
        if (user.includes('子任务甲')) return { model: 'fake/m', content: '甲的结果' };
        if (user.includes('追加任务')) return { model: 'fake/m', content: '追加的结果' };
        if (user.includes('子任务审批'))
          return {
            model: 'fake/m',
            content: '',
            toolCalls: [
              {
                id: 'c4',
                name: 'shell_exec',
                arguments: JSON.stringify({ command: 'echo subagent-ok' }),
              },
            ],
          };
        if (user.includes('慢任务')) {
          await gate;
          return { model: 'fake/m', content: '慢任务完成' };
        }
        return { model: 'fake/m', content: '普通回复' };
      },
    },
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await app.shutdown();
    await rm(temporary, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${app.address().port}`;
  const send = async (id, text, extra = {}) => {
    const response = await fetch(
      `${url}/api/conversations/${ROOT_CONVERSATION_ID}/messages/stream`,
      { method: 'POST', headers, body: JSON.stringify({ id, text, ...extra }) },
    );
    const body = await response.text();
    assert.ok([200, 201].includes(response.status), body);
    return body;
  };
  const getJson = async (pathname) => (await fetch(`${url}${pathname}`)).json();
  return { app, url, send, getJson, seenTools };
}

test('子代理：派活异步不阻塞、独立会话、完成交接回主对话、子工具表无 subagent_*', async (t) => {
  const f = await fixture(t);
  const body = await f.send('m1', '派活甲');
  assert.match(body, /subagent_spawn|后台运行/);
  await waitFor(async () => {
    const { subagents } = await f.getJson('/api/subagents');
    return subagents[0]?.status === 'completed';
  });
  const { subagents } = await f.getJson('/api/subagents');
  assert.equal(subagents[0].label, '甲');
  assert.ok(subagents[0].conversationId);
  assert.notEqual(subagents[0].conversationId, ROOT_CONVERSATION_ID);
  assert.match(subagents[0].result, /甲的结果/);
  assert.ok(subagents[0].durationMs >= 0);
  // lastActivityAt (2.9.8): present, never before the start, and the
  // end-of-run persist stamps it at the finish time.
  assert.ok(subagents[0].lastActivityAt, 'lastActivityAt present after completion');
  assert.ok(Date.parse(subagents[0].lastActivityAt) >= Date.parse(subagents[0].startedAt));
  assert.equal(subagents[0].lastActivityAt, subagents[0].endedAt);
  // Child tool table must not contain subagent tools (depth cap 1).
  const childTools = f.seenTools.find((names) => names.length && !names.includes('subagent_spawn'));
  assert.ok(childTools, 'child run seen');
  assert.ok(
    f.seenTools.some((names) => names.includes('subagent_spawn')),
    'main has spawn',
  );
  // Handoff is a hidden note TO the main agent (2.9.6), never an
  // assistant message impersonating it; the main agent wakes /
  // continues and summarizes in its own voice.
  await waitFor(async () => {
    const parent = await f.getJson(`/api/conversations/${ROOT_CONVERSATION_ID}`);
    return parent.conversation.messages.some((message) =>
      message.text.includes('主代理汇总'),
    );
  });
  const parent = await f.getJson(`/api/conversations/${ROOT_CONVERSATION_ID}`);
  const handoff = parent.conversation.messages.find((message) =>
    message.text.includes('[子代理交接]'),
  );
  assert.ok(handoff, 'handoff note present');
  assert.equal(handoff.role, 'user');
  assert.equal(handoff.hidden, true);
  assert.ok(
    !parent.conversation.messages.some(
      (message) => message.role === 'assistant' && message.text.includes('[子代理交接]'),
    ),
    'no assistant message impersonating the handoff',
  );
  const child = await f.getJson(`/api/conversations/${subagents[0].conversationId}`);
  assert.match(child.conversation.title, /子会话：甲/);
  assert.ok(child.conversation.messages.some((message) => message.text.includes('甲的结果')));
  // Status page data carries the subagent list.
  const status = await f.getJson(`/api/status?projectId=${ROOT_PROJECT_ID}`);
  assert.equal(status.tasks.subagents.length, 1);
  assert.equal(status.tasks.subagentLimit, 3);
});

test('子代理：send 追加开新一轮、嵌套 spawn 被拒', async (t) => {
  const f = await fixture(t);
  await f.send('m1', '派活甲');
  await waitFor(
    async () => (await f.getJson('/api/subagents')).subagents[0]?.status === 'completed',
  );
  const { subagents } = await f.getJson('/api/subagents');
  await f.send('m2', `追加指令给 ${subagents[0].id}`);
  await waitFor(async () => {
    const list = (await f.getJson('/api/subagents')).subagents;
    return list[0]?.status === 'completed' && /追加的结果/.test(list[0].result ?? '');
  });
  // Direct tool invocation from the child conversation: nested spawn refused.
  const nested = await fetch(`${f.url}/api/tool-calls`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      callId: 'nested-1',
      conversationId: subagents[0].conversationId,
      tool: { kind: 'builtin', toolId: 'subagent.spawn' },
      arguments: { task: '再派一个' },
    }),
  });
  const nestedBody = await nested.json();
  assert.notEqual(nestedBody.state, 'succeeded');
  assert.match(JSON.stringify(nestedBody), /不能再派子代理|SUBAGENT_NESTED/);
});

test('子代理：审批卡标注来源、pending 列表可决定', async (t) => {
  const f = await fixture(t);
  await f.send('m1', '派活审批', { permissionMode: 'auto-review' });
  let pending;
  await waitFor(async () => {
    pending = (await f.getJson('/api/tool-approvals/pending')).approvals;
    return pending.length === 1;
  });
  assert.equal(pending[0].name, 'shell_exec');
  assert.equal(pending[0].subagent, '审批娃');
  const decided = await fetch(`${f.url}/api/tool-approvals/${pending[0].approvalId}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ decision: 'approve' }),
  });
  assert.equal(decided.status, 200);
  await waitFor(
    async () => (await f.getJson('/api/subagents')).subagents[0]?.status === 'completed',
  );
  const { subagents } = await f.getJson('/api/subagents');
  assert.match(subagents[0].result, /subagent-ok/);
});

test('子代理：继承主会话完全权限，派活参数降档被忽略、无需单独授权', async (t) => {
  const f = await fixture(t);
  await f.send('m1', '派活降档', { permissionMode: 'full' });
  await waitFor(
    async () => (await f.getJson('/api/subagents')).subagents[0]?.status === 'completed',
  );
  const { subagents } = await f.getJson('/api/subagents');
  assert.equal(subagents[0].permissionMode, 'full');
  assert.match(subagents[0].result, /subagent-ok/);
  const pending = (await f.getJson('/api/tool-approvals/pending')).approvals;
  assert.equal(pending.length, 0);
});

test('子代理管理器：并发上限、停止、失败交接', async (t) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-submgr-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const handoffs = [];
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const manager = new SubagentManager({
    dataDirectory: temporary,
    getLimit: async () => 1,
    onHandoff: async (item) => handoffs.push(item),
    onError: () => {},
    runner: async (item, { signal }) => {
      if (item.task.includes('失败')) throw new Error('boom');
      await Promise.race([
        gate,
        new Promise((_, reject) =>
          signal.addEventListener('abort', () =>
            reject(Object.assign(new Error('stopped'), { code: 'MODEL_STREAM_STOPPED' })),
          ),
        ),
      ]);
      return { content: 'done', conversationId: 'child-1' };
    },
  });
  await manager.initialize();
  const first = await manager.spawn({
    task: '慢任务',
    kind: 'session',
    parentConversationId: 'p',
    projectId: ROOT_PROJECT_ID,
    permissionMode: 'workspace',
  });
  await assert.rejects(
    () =>
      manager.spawn({
        task: '第二个',
        parentConversationId: 'p',
        projectId: ROOT_PROJECT_ID,
        permissionMode: 'workspace',
      }),
    /并发已达上限/,
  );
  assert.equal(manager.close(first.id), true);
  await waitFor(() => handoffs.at(-1)?.status === 'stopped');
  assert.equal(handoffs.at(-1).status, 'stopped');
  const failing = await manager.spawn({
    task: '失败任务',
    kind: 'session',
    parentConversationId: 'p',
    projectId: ROOT_PROJECT_ID,
    permissionMode: 'workspace',
  });
  await waitFor(() => handoffs.at(-1)?.status === 'failed');
  assert.match(manager.get(failing.id).error, /boom/);
  assert.equal(handoffs.at(-1).status, 'failed');
  release();
  await manager.closeAll();
});

test('子代理：定时任务无人值守派活，子代理审批自动拒绝不挂起', async (t) => {
  const f = await fixture(t);
  const created = await fetch(`${f.url}/api/scheduled-tasks`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: '定时派活任务',
      prompt: '定时派活',
      projectId: ROOT_PROJECT_ID,
      schedule: { type: 'daily', time: '09:00' },
    }),
  });
  assert.equal(created.status, 201);
  const { task } = await created.json();
  const run = await fetch(`${f.url}/api/scheduled-tasks/${task.id}/run`, {
    method: 'POST',
    headers,
    body: '{}',
  });
  assert.equal(run.status, 202);
  await waitFor(async () => {
    const { subagents } = await f.getJson('/api/subagents');
    return subagents[0]?.status === 'completed';
  });
  const { subagents } = await f.getJson('/api/subagents');
  assert.equal(subagents[0].unattended, true);
  assert.match(subagents[0].result, /自动拒绝|无人值守/);
  const pending = (await f.getJson('/api/tool-approvals/pending')).approvals;
  assert.equal(pending.length, 0);
});

test('子代理：运行中子会话 generation 接口带 live 工作流快照（2.9.7）', async (t) => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const f = await fixture(t, { gate });
  await f.send('m1', '派活慢');
  await waitFor(async () => {
    const { subagents } = await f.getJson('/api/subagents');
    return subagents[0]?.status === 'running' && subagents[0]?.conversationId;
  });
  const { subagents } = await f.getJson('/api/subagents');
  assert.equal(subagents[0].parentConversationId, ROOT_CONVERSATION_ID);
  assert.ok(subagents[0].lastActivityAt, 'running child carries lastActivityAt');
  assert.ok(Date.parse(subagents[0].lastActivityAt) >= Date.parse(subagents[0].startedAt));
  const live = await f.getJson(
    `/api/conversations/${subagents[0].conversationId}/generation`,
  );
  assert.equal(live.active, true);
  assert.equal(live.subagent, true);
  assert.ok(live.live && Array.isArray(live.live.toolSteps));
  release();
  await waitFor(
    async () => (await f.getJson('/api/subagents')).subagents[0]?.status === 'completed',
  );
  const settled = await f.getJson(
    `/api/conversations/${subagents[0].conversationId}/generation`,
  );
  assert.equal(settled.active, false);
});

test('子代理管理器：lastActivityAt 随 spawn/活动回调/追加/结束更新，旧记录兜底（2.9.8）', async (t) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-subactivity-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  // A record written before 2.9.8 has no lastActivityAt; list/get
  // must fall back to endedAt so the status page can show activity.
  const oldStarted = '2026-12-01T00:00:00.000Z';
  const oldEnded = '2026-12-01T00:02:00.000Z';
  await writeFile(
    path.join(temporary, 'subagents.json'),
    JSON.stringify({
      subagents: [
        {
          id: 'subagent-old',
          label: '旧娃',
          task: '旧任务',
          status: 'completed',
          kind: 'session',
          parentConversationId: 'p',
          projectId: ROOT_PROJECT_ID,
          conversationId: 'child-old',
          model: null,
          permissionMode: 'workspace',
          result: '旧结果',
          error: null,
          startedAt: oldStarted,
          endedAt: oldEnded,
          runs: 1,
        },
      ],
    }),
  );
  const handoffs = [];
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let activity = null;
  const manager = new SubagentManager({
    dataDirectory: temporary,
    getLimit: async () => 3,
    onHandoff: async (item) => handoffs.push(item),
    onError: () => {},
    runner: async (item, { onActivity }) => {
      activity = onActivity;
      await gate;
      return { content: 'done', conversationId: 'child-1' };
    },
  });
  await manager.initialize();
  assert.equal(manager.get('subagent-old').lastActivityAt, oldEnded);
  const spawned = await manager.spawn({
    task: '活动任务',
    kind: 'session',
    parentConversationId: 'p',
    projectId: ROOT_PROJECT_ID,
    permissionMode: 'workspace',
  });
  assert.ok(spawned.lastActivityAt, 'spawn stamps lastActivityAt');
  assert.ok(Date.parse(spawned.lastActivityAt) >= Date.parse(spawned.startedAt));
  await waitFor(() => activity !== null);
  const beforeActivity = manager.get(spawned.id).lastActivityAt;
  await new Promise((resolve) => setTimeout(resolve, 25));
  activity();
  const afterActivity = manager.get(spawned.id).lastActivityAt;
  assert.ok(Date.parse(afterActivity) > Date.parse(beforeActivity), 'onActivity advances it');
  await new Promise((resolve) => setTimeout(resolve, 25));
  const queued = await manager.send(spawned.id, '追加一句');
  assert.equal(queued.queued, true);
  assert.ok(
    Date.parse(queued.lastActivityAt) > Date.parse(afterActivity),
    'queued send refreshes it',
  );
  release();
  await waitFor(() => handoffs.at(-1)?.status === 'completed');
  const finished = manager.get(spawned.id);
  assert.equal(finished.lastActivityAt, finished.endedAt);
  assert.ok(Date.parse(finished.lastActivityAt) >= Date.parse(finished.startedAt));
  await manager.closeAll();
});

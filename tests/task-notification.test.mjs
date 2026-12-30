import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createApp } from '../apps/server/app.mjs';
import { SubagentManager } from '../apps/server/subagents.mjs';
import {
  buildReplyDoneNotification,
  buildTaskEndNotification,
} from '../apps/server/task-notification.mjs';
import { OWN_BRIDGE_CAPABILITIES, ownBridgeToolDefinitions } from '../apps/core/own-bridge.mjs';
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

test('任务结束通知文案：完成摘要截断、失败不带内部码、停止不通知', () => {
  const long = '结'.repeat(300);
  const done = buildTaskEndNotification({
    id: 'subagent-1',
    label: '查资料',
    status: 'completed',
    parentConversationId: 'parent-1',
    result: `# 标题行\n\n${long}`,
    runs: 1,
  });
  assert.equal(done.title, '任务完成：「查资料」');
  assert.equal(done.text, '标题行');
  assert.equal(done.conversationId, 'parent-1');
  assert.equal(done.groupKey, 'parent-1');

  const truncated = buildTaskEndNotification({
    id: 'subagent-2',
    label: '长结果',
    status: 'completed',
    parentConversationId: 'parent-1',
    result: long,
    runs: 2,
  });
  assert.ok(truncated.text.length <= 121, `text truncated: ${truncated.text.length}`);
  assert.ok(truncated.text.endsWith('…'));
  assert.equal(truncated.notificationKey, 'subagent-2-2');

  const failed = buildTaskEndNotification({
    id: 'subagent-3',
    label: '跑命令',
    status: 'failed',
    parentConversationId: 'parent-1',
    error: 'MODEL_CALL_FAILED：upstream socket hang up ECONNRESET',
    runs: 1,
  });
  assert.equal(failed.title, '任务失败：「跑命令」');
  assert.doesNotMatch(failed.text, /MODEL_CALL_FAILED|ECONNRESET|socket/);
  assert.match(failed.text, /运行失败/);

  const failedZh = buildTaskEndNotification({
    id: 'subagent-4',
    label: '跑命令',
    status: 'failed',
    parentConversationId: 'parent-1',
    error: 'TOOL_TIMEOUT：工具执行超时，已停止。',
    runs: 1,
  });
  assert.equal(failedZh.text, '工具执行超时，已停止。');

  assert.equal(
    buildTaskEndNotification({ status: 'stopped', label: 'x', parentConversationId: 'p' }),
    null,
    'user-initiated stop does not notify',
  );
  assert.equal(
    buildTaskEndNotification({ status: 'running', label: 'x', parentConversationId: 'p' }),
    null,
  );
  const interrupted = buildTaskEndNotification({
    id: 'subagent-5',
    label: '旧任务',
    status: 'interrupted',
    parentConversationId: 'parent-1',
    runs: 1,
  });
  assert.match(interrupted.title, /任务已中断/);
});

test('host.task.notify 是内部能力，不注册成模型工具', () => {
  assert.ok(OWN_BRIDGE_CAPABILITIES.some((entry) => entry.capability === 'host.task.notify'));
  const definitions = ownBridgeToolDefinitions({ invoke: async () => ({}) });
  assert.equal(
    definitions.some((entry) => entry.name === 'host_task_notify'),
    false,
    '任务结束通知不能下发给模型',
  );
});

test('子代理管理器：终态触发 onTerminal，停止不触发，中断只报一次', async (t) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-tasknotify-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const terminals = [];
  const handoffs = [];
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const manager = new SubagentManager({
    dataDirectory: temporary,
    getLimit: async () => 3,
    onHandoff: async (item) => handoffs.push(item),
    onTerminal: async (item) => {
      terminals.push(item);
      throw new Error('bridge down');
    },
    onError: () => {},
    runner: async (item, { signal }) => {
      if (item.task.includes('失败')) throw new Error('boom');
      if (item.task.includes('慢')) {
        await Promise.race([
          gate,
          new Promise((_, reject) =>
            signal.addEventListener('abort', () =>
              reject(Object.assign(new Error('stopped'), { code: 'MODEL_STREAM_STOPPED' })),
            ),
          ),
        ]);
      }
      return { content: 'done', conversationId: 'child-1' };
    },
  });
  await manager.initialize();
  const spawn = (task) =>
    manager.spawn({
      task,
      parentConversationId: 'p',
      projectId: ROOT_PROJECT_ID,
      permissionMode: 'workspace',
    });
  await spawn('普通任务');
  await waitFor(() => terminals.at(-1)?.status === 'completed');
  // A throwing notification hook must not break the handoff.
  await waitFor(() => handoffs.at(-1)?.status === 'completed');
  await spawn('失败任务');
  await waitFor(() => terminals.at(-1)?.status === 'failed');
  await waitFor(() => handoffs.at(-1)?.status === 'failed');
  const slow = await spawn('慢任务');
  await waitFor(() => manager.get(slow.id)?.status === 'running');
  assert.equal(manager.close(slow.id), true);
  await waitFor(() => handoffs.at(-1)?.status === 'stopped');
  assert.equal(
    terminals.some((item) => item.status === 'stopped'),
    false,
    'stopped does not notify',
  );
  release();
  await manager.closeAll();

  // Interrupted on boot: notified once for the record this boot
  // transitioned, never again on the next restart.
  const bootDir = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-tasknotify-boot-'));
  t.after(() => rm(bootDir, { recursive: true, force: true }));
  await writeFile(
    path.join(bootDir, 'subagents.json'),
    JSON.stringify({
      subagents: [
        {
          id: 'subagent-running',
          label: '被中断的',
          task: '旧任务',
          status: 'running',
          kind: 'session',
          parentConversationId: 'p',
          projectId: ROOT_PROJECT_ID,
          conversationId: 'child-old',
          result: null,
          error: null,
          startedAt: '2026-12-01T00:00:00.000Z',
          endedAt: null,
          runs: 1,
        },
      ],
    }),
  );
  const bootTerminals = [];
  const bootManager = new SubagentManager({
    dataDirectory: bootDir,
    runner: async () => ({ content: '', conversationId: null }),
    onTerminal: async (item) => bootTerminals.push(item),
    onError: () => {},
  });
  await bootManager.initialize();
  await waitFor(() => bootTerminals.length === 1);
  assert.equal(bootTerminals[0].status, 'interrupted');
  const secondBoot = new SubagentManager({
    dataDirectory: bootDir,
    runner: async () => ({ content: '', conversationId: null }),
    onTerminal: async (item) => bootTerminals.push(item),
    onError: () => {},
  });
  await secondBoot.initialize();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(bootTerminals.length, 1, 'old interrupted record does not re-notify');
});

// Full app with a mock own bridge: terminal state must invoke
// host.task.notify; the setting gates it; a dead bridge changes
// nothing about completion or handoff.
async function fixture(t, { failInvoke = false, capabilities = ['host.task.notify'] } = {}) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-tasknotify-app-'));
  const rootDirectory = path.join(temporary, 'root');
  const dataDirectory = path.join(temporary, 'data');
  await mkdir(rootDirectory);
  const invokes = [];
  process.env.MAIGENT_BRIDGE_URL = 'http://127.0.0.1:3190';
  t.after(() => delete process.env.MAIGENT_BRIDGE_URL);
  const lastUser = (messages) =>
    [...messages].reverse().find((message) => message.role === 'user')?.content ?? '';
  const app = await createApp({
    rootDirectory,
    dataDirectory,
    staticDirectory: path.join(temporary, 'no-static'),
    capabilityOptions: {
      ownBridgeFetch: async (url, init) => {
        if (String(url).endsWith('/health'))
          return new Response(
            JSON.stringify({
              protocol: 1,
              host: { name: 'fake host', version: '3.0.4' },
              capabilities,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        if (init?.body) invokes.push(JSON.parse(init.body));
        if (failInvoke) throw new Error('socket hang up');
        return new Response(
          JSON.stringify({
            ok: true,
            state: 'succeeded',
            code: 'OK',
            output: 'ok',
            value: { posted: true },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    },
    modelGateway: {
      status: () => ({ mode: 'embedded', state: 'running', connected: true }),
      initialize: async () => {},
      close: async () => {},
      chat: async ({ messages }) => {
        const user = lastUser(messages);
        if (user.includes('[子代理交接]')) return { model: 'fake/m', content: '主代理汇总完成。' };
        if (messages.some((message) => message.role === 'tool'))
          return { model: 'fake/m', content: '已派活' };
        if (user.includes('派活'))
          return {
            model: 'fake/m',
            content: '',
            toolCalls: [
              {
                id: 'c1',
                name: 'subagent_spawn',
                arguments: JSON.stringify({ task: '子任务：汇报', label: '汇报娃', kind: 'session' }),
              },
            ],
          };
        if (user.includes('子任务')) return { model: 'fake/m', content: '汇报结果：一切正常' };
        if (user.includes('你好'))
          return {
            model: 'fake/m',
            content: '第一泡先说结论。<message_break/>**最后一泡**：细节在这里。',
          };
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
  const send = async (text = '派活', id = 'm1') => {
    const response = await fetch(
      `${url}/api/conversations/${ROOT_CONVERSATION_ID}/messages/stream`,
      { method: 'POST', headers, body: JSON.stringify({ id, text }) },
    );
    assert.ok([200, 201].includes(response.status), await response.text());
  };
  const getJson = async (pathname) => (await fetch(`${url}${pathname}`)).json();
  const waitHandoff = () =>
    waitFor(async () => {
      const parent = await getJson(`/api/conversations/${ROOT_CONVERSATION_ID}`);
      return parent.conversation.messages.some((message) =>
        message.text.includes('主代理汇总完成'),
      );
    });
  return { app, url, send, getJson, invokes, waitHandoff };
}

test('任务结束通知：子代理完成经桥发 host.task.notify，定位主对话', async (t) => {
  const f = await fixture(t);
  const settings = await f.getJson('/api/tools/settings');
  assert.equal(settings.taskEndNotification, true, 'default on');
  await f.send();
  await waitFor(() => f.invokes.length === 1);
  assert.equal(f.invokes[0].capability, 'host.task.notify');
  assert.equal(f.invokes[0].arguments.title, '任务完成：「汇报娃」');
  assert.match(f.invokes[0].arguments.text, /汇报结果/);
  assert.equal(f.invokes[0].arguments.conversationId, ROOT_CONVERSATION_ID);
  assert.equal(f.invokes[0].arguments.groupKey, ROOT_CONVERSATION_ID);
  await f.waitHandoff();
});

test('任务结束通知：开关关闭后不发，设置持久化回显', async (t) => {
  const f = await fixture(t);
  const put = await fetch(`${f.url}/api/tools/settings`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ taskEndNotification: false }),
  });
  assert.equal(put.status, 200);
  assert.equal((await put.json()).taskEndNotification, false);
  await f.send();
  await f.waitHandoff();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(f.invokes.length, 0, 'disabled setting sends nothing');
  const bad = await fetch(`${f.url}/api/tools/settings`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ taskEndNotification: 'yes' }),
  });
  assert.equal(bad.status, 400);
});

test('任务结束通知：桥失败不影响子代理完成与交接', async (t) => {
  const f = await fixture(t, { failInvoke: true });
  await f.send();
  await waitFor(async () => {
    const { subagents } = await f.getJson('/api/subagents');
    return subagents[0]?.status === 'completed';
  });
  await f.waitHandoff();
  assert.equal(f.invokes.length, 1, 'one attempt, no retry storm');
});

test('回复完成通知文案：标题固定，正文截回复最后一泡', () => {
  const payload = buildReplyDoneNotification(
    'conv-1',
    '第一泡。<message_break/>## 最后一泡\n\n**重点** [链接](https://example.com) ' +
      '长'.repeat(300),
  );
  assert.equal(payload.title, '当前有一个对话已完成回复');
  assert.match(payload.text, /^最后一泡 重点 链接 长/);
  assert.ok(payload.text.length <= 161, `excerpt truncated: ${payload.text.length}`);
  assert.equal(payload.conversationId, 'conv-1');
  assert.equal(payload.id, 'reply-done-conv-1');
  assert.equal(payload.onlyWhenBackground, true);
  assert.equal(
    buildReplyDoneNotification('conv-1', '').text,
    '当前有一个对话已完成回复',
    'empty reply falls back to the fixed line',
  );
});

test('回复完成通知：普通回复完成经桥发 host.notify，定位当前对话', async (t) => {
  const f = await fixture(t, { capabilities: ['host.notify', 'host.task.notify'] });
  const settings = await f.getJson('/api/tools/settings');
  assert.equal(settings.replyDoneNotification, true, 'default on');
  await f.send('你好');
  await waitFor(() => f.invokes.length === 1);
  assert.equal(f.invokes[0].capability, 'host.notify');
  assert.equal(f.invokes[0].arguments.title, '当前有一个对话已完成回复');
  assert.equal(f.invokes[0].arguments.text, '最后一泡：细节在这里。');
  assert.equal(f.invokes[0].arguments.conversationId, ROOT_CONVERSATION_ID);
  assert.equal(f.invokes[0].arguments.id, `reply-done-${ROOT_CONVERSATION_ID}`);
  assert.equal(f.invokes[0].arguments.onlyWhenBackground, true);
});

test('回复完成通知：开关关闭后不发，设置持久化回显', async (t) => {
  const f = await fixture(t, { capabilities: ['host.notify', 'host.task.notify'] });
  const put = await fetch(`${f.url}/api/tools/settings`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ replyDoneNotification: false }),
  });
  assert.equal(put.status, 200);
  assert.equal((await put.json()).replyDoneNotification, false);
  await f.send('你好');
  await waitFor(async () => {
    const parent = await f.getJson(`/api/conversations/${ROOT_CONVERSATION_ID}`);
    return parent.conversation.messages.some((message) => message.text.includes('最后一泡'));
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(f.invokes.length, 0, 'disabled setting sends nothing');
  const bad = await fetch(`${f.url}/api/tools/settings`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ replyDoneNotification: 'yes' }),
  });
  assert.equal(bad.status, 400);
});

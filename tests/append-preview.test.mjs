import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdir, realpath, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createApp } from '../apps/server/app.mjs';
import { AttachmentStore, resolveProjectMedia } from '../apps/server/attachments.mjs';
import { workspaceToolDefinitions } from '../apps/core/workspace-tools.mjs';
import { ROOT_CONVERSATION_ID } from '../apps/shared/chat-contract.mjs';

const headers = { 'Content-Type': 'application/json', 'X-M-Aigent': '1' };
const waitFor = async (check, timeoutMs = 6000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.fail('waitFor timed out');
};

async function fixture(t, modelGateway) {
  const temporary = await realpath(await mkdtemp(path.join(os.tmpdir(), 'm-aigent-append-')));
  const rootDirectory = path.join(temporary, 'root');
  const dataDirectory = path.join(temporary, 'data');
  await mkdir(rootDirectory);
  const app = await createApp({
    rootDirectory,
    dataDirectory,
    staticDirectory: path.join(temporary, 'no-static'),
    modelGateway,
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await app.shutdown();
    await rm(temporary, { recursive: true, force: true });
  });
  return { app, url: `http://127.0.0.1:${app.address().port}`, rootDirectory };
}
const gateway = (chat, chatStream) => ({
  status: () => ({ mode: 'embedded', state: 'running', connected: true }),
  initialize: async () => {},
  close: async () => {},
  chat,
  ...(chatStream ? { chatStream } : {}),
});
const lastUser = (messages) =>
  [...messages].reverse().find((message) => message.role === 'user')?.content ?? '';

test('BUG-1 回归：只读子代理 file_list 落项目目录，不落宿主根', async (t) => {
  const f = await fixture(
    t,
    gateway(async ({ messages }) => {
      const tool = messages.find((message) => message.role === 'tool');
      if (tool) return { model: 'fake/m', content: `工具结果：${tool.content}` };
      const user = lastUser(messages);
      if (user.includes('派只读'))
        return {
          model: 'fake/m',
          content: '',
          toolCalls: [
            {
              id: 'c1',
              name: 'subagent_spawn',
              arguments: JSON.stringify({
                task: '只读列目录',
                label: '只读娃',
                kind: 'session',
                permissionMode: 'read-only',
              }),
            },
          ],
        };
      if (user.includes('只读列目录'))
        return {
          model: 'fake/m',
          content: '',
          toolCalls: [{ id: 'c2', name: 'file_list', arguments: JSON.stringify({ path: '.' }) }],
        };
      return { model: 'fake/m', content: '普通回复' };
    }),
  );
  await writeFile(path.join(f.rootDirectory, 'root-only.txt'), 'root');
  const created = await fetch(`${f.url}/api/projects`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: '测试项目', operationId: 'op-append-preview-1' }),
  });
  assert.ok([200, 201].includes(created.status), await created.clone().text());
  const { project } = await created.json();
  await writeFile(path.join(project.directory, 'inside.txt'), 'inside');
  const conv = await fetch(`${f.url}/api/conversations`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ id: 'parent-conv-1', projectId: project.id, title: '父对话' }),
  });
  assert.ok([200, 201].includes(conv.status), await conv.clone().text());
  const send = await fetch(`${f.url}/api/conversations/parent-conv-1/messages/stream`, {
    method: 'POST',
    headers,
    // Child inherits the parent tier exactly (2.9.6): a read-only
    // child needs a read-only parent; spawn args cannot downgrade.
    body: JSON.stringify({ id: 'm-parent-1', text: '派只读', permissionMode: 'read-only' }),
  });
  assert.equal(send.status, 201);
  await send.text();
  await waitFor(async () => {
    const { subagents } = await (await fetch(`${f.url}/api/subagents`)).json();
    return subagents[0]?.status === 'completed';
  });
  const { subagents } = await (await fetch(`${f.url}/api/subagents`)).json();
  assert.equal(subagents[0].permissionMode, 'read-only');
  assert.equal(subagents[0].projectId, project.id);
  assert.match(subagents[0].result, /inside\.txt/);
  assert.doesNotMatch(subagents[0].result, /root-only\.txt/);
  assert.ok(
    subagents[0].result.includes(project.directory),
    `projectRoot 应为项目目录：${subagents[0].result}`,
  );
  // BUG-2: workspace_inspect distinguishes hostRoot/currentProject.
  const inspect = await fetch(`${f.url}/api/tool-calls`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      callId: 'inspect-1',
      conversationId: subagents[0].conversationId,
      tool: { kind: 'builtin', toolId: 'workspace.inspect' },
      arguments: {},
    }),
  });
  const inspectBody = await inspect.json();
  const value = inspectBody.result?.value?.value ?? inspectBody.result?.value ?? inspectBody.value;
  assert.equal(value.hostRoot, f.rootDirectory);
  assert.equal(value.currentProject.id, project.id);
  assert.equal(value.currentProject.directory, project.directory);
  assert.match(value.note, /不是项目根/);
});

test('BUG-1：context.projectId 缺失显式报错，不静默回落根', async (t) => {
  const definitions = workspaceToolDefinitions(async () => '/tmp');
  const fileList = definitions.find((entry) => entry.name === 'file_list');
  await assert.rejects(
    () => fileList.execute({ path: '.' }, {}),
    (error) => error.code === 'PROJECT_CONTEXT_MISSING',
  );
  const f = await fixture(
    t,
    gateway(async () => ({ model: 'fake/m', content: '好' })),
  );
  await assert.rejects(
    () => f.app.capabilityService.resolveProjectDirectory(undefined),
    (error) => error.code === 'PROJECT_CONTEXT_MISSING',
  );
  await assert.rejects(
    () => f.app.capabilityService.resolveContext(undefined),
    (error) => error.code === 'PROJECT_CONTEXT_MISSING',
  );
});

test('对话追加：纯文本生成中追加，模型本轮看到，不丢不重复', async (t) => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let calls = 0;
  const seen = [];
  const f = await fixture(
    t,
    gateway(
      async () => ({ model: 'fake/m', content: '好' }),
      async ({ messages }, { onDelta }) => {
        calls += 1;
        seen.push(messages.map((message) => `${message.role}:${message.content}`).join('\n'));
        if (calls === 1) {
          onDelta('第一段');
          await gate;
          return { model: 'fake/m', content: '第一段' };
        }
        const text = lastUser(messages).includes('改成蓝色') ? '已按纠偏改成蓝色' : '没看到纠偏';
        onDelta(text);
        return { model: 'fake/m', content: text };
      },
    ),
  );
  const streamPromise = fetch(
    `${f.url}/api/conversations/${ROOT_CONVERSATION_ID}/messages/stream`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'm-append-1', text: '做个红色页面', toolsEnabled: false }),
    },
  );
  // Wait until generation is live, then append twice with the same id.
  await new Promise((resolve) => setTimeout(resolve, 150));
  const append = await fetch(`${f.url}/api/conversations/${ROOT_CONVERSATION_ID}/messages/append`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ id: 'm-append-2', text: '改成蓝色' }),
  });
  assert.equal(append.status, 202, await append.clone().text());
  assert.equal((await append.json()).queued, true);
  const duplicate = await fetch(
    `${f.url}/api/conversations/${ROOT_CONVERSATION_ID}/messages/append`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'm-append-2', text: '改成蓝色' }),
    },
  );
  assert.equal(duplicate.status, 202);
  assert.equal((await duplicate.json()).queued, false, '同 id 追加不重复入队');
  release();
  const stream = await streamPromise;
  const body = await stream.text();
  assert.match(body, /append_received/);
  assert.match(body, /append_injected|append_next_turn/);
  assert.ok(
    seen.some((entry) => entry.includes('改成蓝色')),
    '模型应看到追加',
  );
  const { conversation } = await (
    await fetch(`${f.url}/api/conversations/${ROOT_CONVERSATION_ID}`)
  ).json();
  const appends = conversation.messages.filter((message) => message.id === 'm-append-2');
  assert.equal(appends.length, 1, '追加消息只存一条');
  assert.ok(
    conversation.messages.some(
      (message) => message.role === 'assistant' && message.text.includes('已按纠偏改成蓝色'),
    ),
  );
  // No live generation: append is refused and nothing is saved.
  const late = await fetch(`${f.url}/api/conversations/${ROOT_CONVERSATION_ID}/messages/append`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ id: 'm-append-late', text: '太晚了' }),
  });
  assert.equal(late.status, 409);
  assert.equal((await late.json()).code, 'NO_ACTIVE_GENERATION');
  const after = await (await fetch(`${f.url}/api/conversations/${ROOT_CONVERSATION_ID}`)).json();
  assert.ok(!after.conversation.messages.some((message) => message.id === 'm-append-late'));
});

test('文件预览类型：代码/HTML 按纯文本，穿越与可执行类型拒绝', async (t) => {
  const temporary = await realpath(await mkdtemp(path.join(os.tmpdir(), 'm-aigent-preview-')));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  await writeFile(path.join(temporary, 'report.md'), '# 报告');
  await writeFile(path.join(temporary, 'main.py'), 'print(1)');
  await writeFile(path.join(temporary, 'page.html'), '<script>alert(1)</script>');
  await writeFile(path.join(temporary, 'evil.exe'), 'MZ');
  assert.equal((await resolveProjectMedia(temporary, 'report.md')).mime, 'text/markdown');
  assert.match((await resolveProjectMedia(temporary, 'main.py')).mime, /text\/plain/);
  assert.match((await resolveProjectMedia(temporary, 'page.html')).mime, /text\/plain/);
  assert.equal(await resolveProjectMedia(temporary, '../secret.md'), null);
  assert.equal(await resolveProjectMedia(temporary, 'evil.exe'), null);
  const store = new AttachmentStore(temporary);
  const ref = await store.save('conv-1', 'notes.md', Buffer.from('# hi'));
  assert.equal(ref.kind, 'file');
  const code = await store.save('conv-1', 'tool.js', Buffer.from('console.log(1)'));
  assert.match(code.mime, /text\/plain/);
});

test('生成中断：客户端断连不取消，显式停止才取消且记原因', async (t) => {
  let release;
  let gate = new Promise((resolve) => (release = resolve));
  const f = await fixture(
    t,
    gateway(
      async () => ({ model: 'fake/m', content: '好' }),
      async ({ messages }, { onDelta, signal }) => {
        if (!lastUser(messages).includes('无输出')) onDelta('开始');
        await Promise.race([
          gate,
          new Promise((resolve) => signal?.addEventListener('abort', resolve, { once: true })),
        ]);
        if (signal?.aborted) {
          const error = new Error('已停止生成。');
          error.code = 'MODEL_STREAM_STOPPED';
          throw error;
        }
        const text = lastUser(messages).includes('断连') ? '断连后仍完成' : '第二轮完成';
        onDelta(text);
        return { model: 'fake/m', content: text };
      },
    ),
  );
  // 1) Disconnect mid-generation: run continues and persists.
  const controller = new AbortController();
  const streamPromise = fetch(
    `${f.url}/api/conversations/${ROOT_CONVERSATION_ID}/messages/stream`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'm-disc-1', text: '断连测试', toolsEnabled: false }),
      signal: controller.signal,
    },
  ).catch(() => null);
  await new Promise((resolve) => setTimeout(resolve, 150));
  const status1 = await (
    await fetch(`${f.url}/api/conversations/${ROOT_CONVERSATION_ID}/generation`)
  ).json();
  assert.equal(status1.active, true);
  controller.abort();
  await streamPromise;
  release();
  await waitFor(async () => {
    const { conversation } = await (
      await fetch(`${f.url}/api/conversations/${ROOT_CONVERSATION_ID}`)
    ).json();
    return conversation.messages.some(
      (message) => message.role === 'assistant' && message.text.includes('断连后仍完成'),
    );
  });
  // 2) Explicit stop: aborts and the reason is recorded.
  gate = new Promise((resolve) => (release = resolve));
  const stream2 = fetch(`${f.url}/api/conversations/${ROOT_CONVERSATION_ID}/messages/stream`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ id: 'm-disc-2', text: '停止测试', toolsEnabled: false }),
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  const stop = await fetch(`${f.url}/api/conversations/${ROOT_CONVERSATION_ID}/generation/stop`, {
    method: 'POST',
    headers,
    body: JSON.stringify({}),
  });
  assert.equal((await stop.json()).stopped, true);
  const body2 = await (await stream2).text();
  assert.match(body2, /terminationReason/);
  assert.match(body2, /user_stop/);
  // 3) Stop with zero partial text (gateway channel shape): still a
  // completed 已停止生成 reply, never 模型调用失败/failed.
  gate = new Promise((resolve) => (release = resolve));
  const stream3 = fetch(`${f.url}/api/conversations/${ROOT_CONVERSATION_ID}/messages/stream`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ id: 'm-disc-3', text: '无输出停止测试', toolsEnabled: false }),
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  const stop3 = await fetch(`${f.url}/api/conversations/${ROOT_CONVERSATION_ID}/generation/stop`, {
    method: 'POST',
    headers,
    body: JSON.stringify({}),
  });
  assert.equal((await stop3.json()).stopped, true);
  const body3 = await (await stream3).text();
  assert.match(body3, /user_stop/);
  const { conversation: stoppedConversation } = await (
    await fetch(`${f.url}/api/conversations/${ROOT_CONVERSATION_ID}`)
  ).json();
  const stoppedReply = stoppedConversation.messages.at(-1);
  assert.equal(stoppedReply.role, 'assistant');
  assert.equal(stoppedReply.status, 'completed');
  assert.match(stoppedReply.text, /已停止生成（你点了暂停）/);
  assert.doesNotMatch(stoppedReply.text, /模型调用失败/);
  const status = await (await fetch(`${f.url}/api/status`)).json();
  const events = status.tasks.generationLog.map((entry) => entry.event);
  assert.ok(events.includes('client_disconnected'), `应记断连：${events}`);
  assert.ok(events.includes('completed'));
  assert.ok(events.includes('stopped'));
  release();
});

test('追加断点：工具轮次中追加，模型下一轮收到且气泡进 segments 断点', async (t) => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let calls = 0;
  const seen = [];
  const f = await fixture(
    t,
    gateway(
      async () => ({ model: 'fake/m', content: '好' }),
      async ({ messages }, { onDelta }) => {
        calls += 1;
        seen.push(messages.map((message) => `${message.role}:${message.content}`));
        if (calls === 1) {
          return {
            model: 'fake/m',
            content: '',
            toolCalls: [
              { id: 'c1', name: 'file_list', arguments: JSON.stringify({ path: '.' }) },
            ],
          };
        }
        if (calls === 2) {
          onDelta('干活中');
          await gate;
          return {
            model: 'fake/m',
            content: '干活中',
            toolCalls: [
              { id: 'c2', name: 'file_list', arguments: JSON.stringify({ path: '.' }) },
            ],
          };
        }
        const last = messages.at(-1);
        const text =
          last.role === 'user' && last.content.includes('追加测试XYZ')
            ? '收到追加测试XYZ，已回应'
            : '没收到追加';
        onDelta(text);
        return { model: 'fake/m', content: text };
      },
    ),
  );
  const streamPromise = fetch(
    `${f.url}/api/conversations/${ROOT_CONVERSATION_ID}/messages/stream`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'm-bp-1', text: '假装干活调用工具', permissionMode: 'full' }),
    },
  );
  await waitFor(() => calls === 2);
  const append = await fetch(`${f.url}/api/conversations/${ROOT_CONVERSATION_ID}/messages/append`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ id: 'm-bp-2', text: '追加测试XYZ' }),
  });
  assert.equal(append.status, 202, await append.clone().text());
  release();
  const stream = await streamPromise;
  const body = await stream.text();
  assert.match(body, /append_received/);
  assert.ok(body.includes('追加测试XYZ'), 'append_received 事件带追加原文供断点气泡');
  assert.ok(
    seen.at(-1).some((entry) => entry.startsWith('user:') && entry.includes('追加测试XYZ')),
    `模型最后一轮应收到追加：${JSON.stringify(seen.at(-1))}`,
  );
  assert.ok(
    seen.at(-1).at(-1).includes('追加测试XYZ'),
    '追加是本轮最后一条 user 消息，不被 system 提示埋住',
  );
  const { conversation } = await (
    await fetch(`${f.url}/api/conversations/${ROOT_CONVERSATION_ID}`)
  ).json();
  const appendRow = conversation.messages.find((message) => message.id === 'm-bp-2');
  assert.equal(appendRow.append, true, '追加消息带 append 标记');
  const assistant = conversation.messages.find(
    (message) => message.role === 'assistant' && message.text.includes('收到追加测试XYZ'),
  );
  assert.ok(assistant, '助手回复应回应追加');
  const kinds = (assistant.segments ?? []).map((segment) => segment.type);
  const appendIndex = kinds.indexOf('append');
  assert.ok(appendIndex > 0, `segments 应含断点 append：${kinds.join(',')}`);
  assert.equal(assistant.segments[appendIndex].messageId, 'm-bp-2');
  assert.equal(assistant.segments[appendIndex].text, '追加测试XYZ');
  assert.ok(
    kinds.slice(0, appendIndex).includes('tool'),
    '断点气泡在已执行的工具之后',
  );
  assert.ok(
    kinds.slice(appendIndex + 1).includes('text'),
    '断点气泡之后还有回复文本',
  );
});

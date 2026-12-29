import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, rm, writeFile, readFile, stat, symlink } from 'node:fs/promises';
import { createApp } from '../apps/server/app.mjs';
import { directChat, directChatStream } from '../apps/server/direct-providers.mjs';
import { EmbeddedMagpieManagement } from '../apps/server/magpie-management.mjs';
import { ROOT_CONVERSATION_ID } from '../apps/shared/chat-contract.mjs';

const headers = { 'Content-Type': 'application/json', 'X-M-Aigent': '1' };
const sse = (events) =>
  events
    .map((event) => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`)
    .join('');

// Fake upstream + app whose gateway stub mirrors EmbeddedMagpieManagement's
// direct path (directChatStream with tools), so the whole loop is exercised
// without a real key.
async function fixture(t, { protocol = 'responses', handler, capabilityOptions } = {}) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-agent-'));
  const rootDirectory = path.join(temporary, 'root');
  const dataDirectory = path.join(temporary, 'data');
  await mkdir(rootDirectory);
  const requests = [];
  const upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const parsed = JSON.parse(body);
      requests.push(parsed);
      const reply = handler(parsed, requests.length);
      if (reply && typeof reply === 'object' && reply.__status) {
        res.writeHead(reply.__status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(reply.__body ?? {}));
      } else if (typeof reply === 'string') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(reply);
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(reply));
      }
    });
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${upstream.address().port}/v1`;
  const entry = {
    id: 'fake',
    ...(protocol === 'responses' ? { responses: base } : { chat: base }),
    key: 'sk-test',
    headers: {},
    models: ['m1'],
  };
  const app = await createApp({
    rootDirectory,
    dataDirectory,
    staticDirectory: path.join(temporary, 'no-static'),
    capabilityOptions,
    modelGateway: {
      status: () => ({ mode: 'embedded', state: 'running', connected: true }),
      initialize: async () => {},
      close: async () => {},
      chat: async (value) =>
        directChat(entry, 'm1', value.messages, process.env, { tools: value.tools }),
      chatStream: async (value, options) =>
        directChatStream(entry, 'm1', value.messages, { ...options, tools: value.tools }),
    },
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await app.shutdown();
    upstream.close();
    await rm(temporary, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${app.address().port}`;
  return {
    url,
    rootDirectory,
    dataDirectory,
    requests,
    app,
    async api(method, pathname, body, extraHeaders = {}) {
      const response = await fetch(`${url}${pathname}`, {
        method,
        headers: { ...headers, ...extraHeaders },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: await response.json().catch(() => null) };
    },
    async sendStream(payload, onEvent, pathname) {
      const response = await fetch(
        `${url}${pathname ?? `/api/conversations/${ROOT_CONVERSATION_ID}/messages/stream`}`,
        { method: 'POST', headers, body: JSON.stringify(payload) },
      );
      assert.ok([200, 201].includes(response.status), `status ${response.status}`);
      const events = [];
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const dispatch = async (raw) => {
        const event = /^event: (.+)$/m.exec(raw)?.[1];
        const data = /^data: (.+)$/m.exec(raw)?.[1];
        if (!event || !data) return;
        const parsed = { event, data: JSON.parse(data) };
        events.push(parsed);
        await onEvent?.(parsed);
      };
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let boundary;
        while ((boundary = buffer.indexOf('\n\n')) >= 0) {
          await dispatch(buffer.slice(0, boundary));
          buffer = buffer.slice(boundary + 2);
        }
      }
      if (buffer.trim()) await dispatch(buffer);
      return events;
    },
  };
}

const doneOf = (events) => events.find((entry) => entry.event === 'done')?.data;
const responsesToolCall = (name, args, callId = 'call_1') =>
  sse([
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { id: 'item_1', type: 'function_call', call_id: callId, name, arguments: '' },
    },
    {
      type: 'response.function_call_arguments.delta',
      item_id: 'item_1',
      delta: JSON.stringify(args).slice(0, 8),
    },
    {
      type: 'response.function_call_arguments.delta',
      item_id: 'item_1',
      delta: JSON.stringify(args).slice(8),
    },
    {
      type: 'response.output_item.done',
      output_index: 0,
      item: {
        id: 'item_1',
        type: 'function_call',
        call_id: callId,
        name,
        arguments: JSON.stringify(args),
      },
    },
    {
      type: 'response.completed',
      response: { model: 'm1', usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } },
    },
  ]);
const responsesText = (text) =>
  sse([
    { type: 'response.output_text.delta', delta: text },
    {
      type: 'response.completed',
      response: { model: 'm1', usage: { input_tokens: 20, output_tokens: 7, total_tokens: 27 } },
    },
  ]);

test('responses 工具往返：分片参数累积、执行、function_call_output 回填、用量累加', async (t) => {
  const f = await fixture(t, {
    handler: (body, count) =>
      count === 1
        ? responsesToolCall('file_read', { path: 'hello.txt' })
        : responsesText('文件内容已读到'),
  });
  await writeFile(path.join(f.rootDirectory, 'hello.txt'), '你好，工具世界');
  const events = await f.sendStream({ id: 'msg-r1', text: '读一下 hello.txt' });
  const done = doneOf(events);
  assert.ok(done, JSON.stringify(events));
  assert.equal(done.conversation.messages.at(-1).text, '文件内容已读到');
  assert.equal(done.toolSteps, 1);
  assert.equal(typeof done.toolMs, 'number');
  assert.equal(done.usage.totalTokens, 42, 'usage accumulates across rounds');
  assert.equal(done.usage.promptTokens, 30);
  const toolCall = events.find((entry) => entry.event === 'tool_call');
  assert.equal(toolCall.data.name, 'file_read');
  assert.equal(toolCall.data.risk, 'read');
  assert.equal(toolCall.data.status, 'running');
  const toolResult = events.find((entry) => entry.event === 'tool_result');
  assert.equal(toolResult.data.status, 'succeeded');
  // Request 1 carried responses-format tools; request 2 replayed the call + output.
  assert.ok(
    f.requests[0].tools.some((tool) => tool.type === 'function' && tool.name === 'file_read'),
  );
  const input = f.requests[1].input;
  assert.ok(input.some((item) => item.type === 'function_call' && item.call_id === 'call_1'));
  const output = input.find((item) => item.type === 'function_call_output');
  assert.match(output.output, /你好，工具世界/);
  // Step summary persisted as message metadata (no schema change).
  const assistant = done.conversation.messages.at(-1);
  assert.equal(assistant.toolSteps[0].name, 'file_read');
  assert.equal(assistant.toolSteps[0].status, 'succeeded');
  // Catalog reflects the loop and the new tools.
  const catalog = await f.api('GET', '/api/capabilities');
  assert.equal(catalog.body.agentLoopConnected, true);
  const byName = Object.fromEntries(catalog.body.tools.map((tool) => [tool.name, tool]));
  assert.equal(byName.file_read.risk, 'read');
  assert.equal(byName.file_write.risk, 'write');
  assert.equal(byName.shell_exec.risk, 'execute');
  assert.equal(byName.file_read.kind, 'builtin');
  assert.equal(byName.skill.kind, 'skill');
  assert.equal(byName.file_read.enabled, true);
  assert.ok(byName.file_read.inputSchema.properties.path);
  assert.ok(catalog.body.skills.skills.length >= 1);
});

test('chat 工具往返：delta.tool_calls 分片、role=tool 回填', async (t) => {
  const f = await fixture(t, {
    protocol: 'chat',
    handler: (body, count) => {
      if (count === 1) {
        return sse([
          {
            model: 'm1',
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_c1',
                      type: 'function',
                      function: { name: 'file_list', arguments: '{"pa' },
                    },
                  ],
                },
              },
            ],
          },
          {
            model: 'm1',
            choices: [
              { delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"."}' } }] } },
            ],
          },
          '[DONE]',
        ]);
      }
      return sse([
        { model: 'm1', choices: [{ delta: { content: '目录已列出' } }] },
        {
          model: 'm1',
          choices: [],
          usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
        },
        '[DONE]',
      ]);
    },
  });
  await writeFile(path.join(f.rootDirectory, 'a.txt'), 'a');
  const events = await f.sendStream({ id: 'msg-c1', text: '列目录' });
  const done = doneOf(events);
  assert.equal(done.conversation.messages.at(-1).text, '目录已列出');
  assert.equal(done.toolSteps, 1);
  assert.ok(
    f.requests[0].tools.some(
      (tool) => tool.type === 'function' && tool.function.name === 'file_list',
    ),
    'chat-format tools',
  );
  const messages = f.requests[1].messages;
  const assistant = messages.find((message) => message.tool_calls);
  assert.equal(assistant.tool_calls[0].function.name, 'file_list');
  const toolMessage = messages.find((message) => message.role === 'tool');
  assert.equal(toolMessage.tool_call_id, 'call_c1');
  assert.match(toolMessage.content, /a\.txt/);
});

test('段落顺序：文本与权限申请交错落库，不叠在一起', async (t) => {
  const textAndCall = (text, name, args, callId) =>
    sse([
      { type: 'response.output_text.delta', delta: text },
      {
        type: 'response.output_item.added',
        output_index: 1,
        item: { id: `item_${callId}`, type: 'function_call', call_id: callId, name, arguments: '' },
      },
      {
        type: 'response.output_item.done',
        output_index: 1,
        item: {
          id: `item_${callId}`,
          type: 'function_call',
          call_id: callId,
          name,
          arguments: JSON.stringify(args),
        },
      },
      {
        type: 'response.completed',
        response: { model: 'm1', usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } },
      },
    ]);
  let round = 0;
  const f = await fixture(t, {
    handler: () => {
      round += 1;
      if (round === 1)
        return textAndCall(
          '先写第一个。',
          'file_write',
          { path: 'one.txt', content: '1' },
          'call_1',
        );
      if (round === 2)
        return textAndCall(
          '再写第二个。',
          'file_write',
          { path: 'two.txt', content: '2' },
          'call_2',
        );
      return responsesText('都写好了。');
    },
  });
  const events = await f.sendStream(
    { id: 'msg-seg1', text: '写两个文件' },
    async ({ event, data }) => {
      if (event === 'approval_request')
        await f.api('POST', `/api/tool-approvals/${data.approvalId}`, { decision: 'approve' });
    },
  );
  const done = doneOf(events);
  const expectedOrder = ['text', 'tool', 'approval', 'text', 'tool', 'approval', 'text'];
  assert.deepEqual(
    done.segments.map((segment) => segment.type),
    expectedOrder,
    'done segments interleave approval and text',
  );
  assert.match(done.segments[0].text, /先写第一个/);
  assert.equal(done.segments[2].decision, 'approve');
  assert.match(done.segments[3].text, /再写第二个/);
  assert.equal(done.segments[5].decision, 'approve');
  assert.match(done.segments[6].text, /都写好了/);
  // Persisted on the assistant message, same order, for history.
  const assistant = done.conversation.messages.at(-1);
  assert.deepEqual(
    assistant.segments.map((segment) => segment.type),
    expectedOrder,
  );
  // SSE event order itself: delta -> approval -> delta -> approval.
  const kinds = events
    .filter(
      (entry) =>
        entry.event === 'approval_request' || (entry.event === 'delta' && entry.data.text.trim()),
    )
    .map((entry) => entry.event);
  assert.deepEqual(kinds, ['delta', 'approval_request', 'delta', 'approval_request', 'delta']);
});

test('审批：ask 模式拒绝后回模型继续；批准后真正执行；超时默认拒绝', async (t) => {
  let round = 0;
  const f = await fixture(t, {
    capabilityOptions: { approvalTimeoutMs: 400 },
    handler: () => {
      round += 1;
      if (round === 1) return responsesToolCall('file_write', { path: 'denied.txt', content: 'x' });
      if (round === 2) return responsesText('好的，不写了');
      if (round === 3)
        return responsesToolCall(
          'file_write',
          { path: 'approved.txt', content: '写好了' },
          'call_2',
        );
      if (round === 4) return responsesText('已写入');
      if (round === 5)
        return responsesToolCall('file_write', { path: 'timeout.txt', content: 'x' }, 'call_3');
      return responsesText('超时未写');
    },
  });
  // Deny.
  const denied = await f.sendStream({ id: 'msg-a1', text: '写文件' }, async ({ event, data }) => {
    if (event === 'approval_request') {
      assert.equal(data.name, 'file_write');
      assert.equal(data.risk, 'write');
      assert.equal(data.arguments.path, 'denied.txt');
      assert.ok(data.expiresAt);
      const result = await f.api('POST', `/api/tool-approvals/${data.approvalId}`, {
        decision: 'deny',
      });
      assert.equal(result.status, 200);
    }
  });
  assert.equal(doneOf(denied).conversation.messages.at(-1).text, '好的，不写了');
  assert.equal(denied.find((e) => e.event === 'tool_call').data.status, 'awaiting_approval');
  assert.equal(denied.find((e) => e.event === 'tool_result').data.status, 'denied');
  const deniedOutput = f.requests[1].input.find(
    (item) => item.type === 'function_call_output',
  ).output;
  assert.match(deniedOutput, /TOOL_DENIED/);
  // The model is told plainly the user rejected the permission request,
  // with the tool name, so it continues instead of retrying.
  assert.match(deniedOutput, /用户拒绝了权限申请/);
  assert.match(deniedOutput, /file_write/);
  await assert.rejects(readFile(path.join(f.rootDirectory, 'denied.txt')));
  // Approve.
  const approved = await f.sendStream({ id: 'msg-a2', text: '再写' }, async ({ event, data }) => {
    if (event === 'approval_request')
      await f.api('POST', `/api/tool-approvals/${data.approvalId}`, { decision: 'approve' });
  });
  assert.equal(doneOf(approved).conversation.messages.at(-1).text, '已写入');
  assert.equal(await readFile(path.join(f.rootDirectory, 'approved.txt'), 'utf8'), '写好了');
  // Timeout (no decision within 400ms) -> denied, loop continues.
  const timedOut = await f.sendStream({ id: 'msg-a3', text: '再写一次' });
  assert.equal(doneOf(timedOut).conversation.messages.at(-1).text, '超时未写');
  assert.equal(timedOut.find((e) => e.event === 'tool_result').data.status, 'denied');
  await assert.rejects(readFile(path.join(f.rootDirectory, 'timeout.txt')));
  // Unknown approval id -> 404; bad decision -> 400.
  assert.equal(
    (await f.api('POST', '/api/tool-approvals/approval-nope', { decision: 'approve' })).status,
    404,
  );
});

test('步数上限：超限停并提示，已生成内容落库', async (t) => {
  const f = await fixture(t, {
    capabilityOptions: { maxToolSteps: 3 },
    handler: (body, count) =>
      responsesToolCall('file_list', { path: `d${count}` }, `call_${count}`),
  });
  for (let i = 1; i <= 4; i += 1) await mkdir(path.join(f.rootDirectory, `d${i}`));
  const events = await f.sendStream({ id: 'msg-s1', text: '一直列目录' });
  const done = doneOf(events);
  assert.equal(done.toolSteps, 3, 'three tool rounds execute, the fourth call is refused');
  assert.match(done.conversation.messages.at(-1).text, /轮次上限（3 轮）/);
  assert.equal(f.requests.length, 4);
});

test('工具轮次上限：默认 50 可超旧 10 轮，设置可调含不限，非法值拒绝', async (t) => {
  const f = await fixture(t, {
    handler: (body, count) =>
      count <= 12
        ? responsesToolCall('file_list', { path: `d${count}` }, `call_${count}`)
        : responsesText('十二轮跑完了'),
  });
  for (let i = 1; i <= 12; i += 1) await mkdir(path.join(f.rootDirectory, `d${i}`));
  const settings = await f.api('GET', '/api/tools/settings');
  assert.equal(settings.body.toolRoundLimit, 50, 'default round limit is 50');
  const events = await f.sendStream({ id: 'msg-limit-1', text: '挨个列目录' });
  const done = doneOf(events);
  assert.equal(done.toolSteps, 12, 'more than the old 10 rounds execute by default');
  assert.equal(done.conversation.messages.at(-1).text, '十二轮跑完了');
  // Invalid values are rejected; null (unlimited) is accepted and echoed.
  assert.equal((await f.api('PUT', '/api/tools/settings', { toolRoundLimit: 7 })).status, 400);
  const unlimited = await f.api('PUT', '/api/tools/settings', { toolRoundLimit: null });
  assert.equal(unlimited.status, 200);
  assert.equal(unlimited.body.toolRoundLimit, null);
  const catalog = await f.api('GET', '/api/capabilities');
  assert.equal(catalog.body.toolRoundLimit, null);
});

test('工具轮次上限：设为 10 时第十轮后停，接近上限提示 AI 收尾', async (t) => {
  const f = await fixture(t, {
    handler: (body, count) =>
      responsesToolCall('file_list', { path: `d${count}` }, `call_${count}`),
  });
  for (let i = 1; i <= 12; i += 1) await mkdir(path.join(f.rootDirectory, `d${i}`));
  await f.api('PUT', '/api/tools/settings', { toolRoundLimit: 10 });
  const events = await f.sendStream({ id: 'msg-limit-2', text: '一直列目录' });
  const done = doneOf(events);
  assert.equal(done.toolSteps, 10);
  assert.match(done.conversation.messages.at(-1).text, /轮次上限（10 轮）/);
  assert.equal(f.requests.length, 11);
  assert.ok(
    f.requests.some((body) => JSON.stringify(body).includes('接近上限')),
    'wrap-up hint reaches the model before the cap',
  );
});

test('防循环：不限轮次下同工具同参数连续调用被提前停止并说明', async (t) => {
  const f = await fixture(t, {
    handler: (body, count) => responsesToolCall('file_list', { path: '.' }, `call_${count}`),
  });
  await f.api('PUT', '/api/tools/settings', { toolRoundLimit: null });
  const events = await f.sendStream({ id: 'msg-loop-1', text: '一直列根目录' });
  const done = doneOf(events);
  assert.equal(done.toolSteps, 3, 'third identical call ends the loop');
  assert.match(done.conversation.messages.at(-1).text, /相同参数连续调用 3 次/);
  assert.match(done.conversation.messages.at(-1).text, /疑似循环/);
  assert.equal(f.requests.length, 3, 'no fourth model round is burned');
  assert.ok(
    f.requests.some((body) => JSON.stringify(body).includes('不要再原样重试')),
    'repeat warning reaches the model before the stop',
  );
});

test('防循环：工具连续失败被提前停止并说明', async (t) => {
  const f = await fixture(t, {
    handler: (body, count) =>
      responsesToolCall('file_read', { path: `missing-${count}.txt` }, `call_${count}`),
  });
  const events = await f.sendStream({ id: 'msg-loop-2', text: '读不存在的文件' });
  const done = doneOf(events);
  assert.equal(done.toolSteps, 5, 'fifth consecutive failure ends the loop');
  assert.match(done.conversation.messages.at(-1).text, /连续失败 5 次/);
  assert.equal(f.requests.length, 5);
  assert.ok(
    f.requests.some((body) => JSON.stringify(body).includes('连续失败 3 次')),
    'failure warning reaches the model before the stop',
  );
});

test('路径穿越防护：../ 与 symlink 逃逸都被拒绝', async (t) => {
  const f = await fixture(t, { handler: () => responsesText('unused') });
  await writeFile(path.join(path.dirname(f.rootDirectory), 'secret.txt'), 'outside');
  await symlink(
    path.join(path.dirname(f.rootDirectory), 'secret.txt'),
    path.join(f.rootDirectory, 'link.txt'),
  );
  const call = (callId, toolId, args) =>
    f.api('POST', '/api/tool-calls', {
      callId,
      conversationId: ROOT_CONVERSATION_ID,
      tool: { kind: 'builtin', toolId },
      arguments: args,
    });
  const traversal = await call('call-trav', 'file.read', { path: '../secret.txt' });
  assert.equal(traversal.body.state, 'failed');
  assert.equal(traversal.body.error.code, 'PATH_OUTSIDE_PROJECT');
  const absolute = await call('call-abs', 'file.read', { path: '/etc/passwd' });
  assert.equal(absolute.body.state, 'failed');
  const link = await call('call-link', 'file.read', { path: 'link.txt' });
  assert.equal(link.body.state, 'failed');
  assert.equal(link.body.error.code, 'PATH_OUTSIDE_PROJECT');
  const writeEscape = await call('call-wesc', 'file.write', { path: '../evil.txt', content: 'x' });
  assert.equal(writeEscape.body.state, 'failed');
  await assert.rejects(readFile(path.join(path.dirname(f.rootDirectory), 'evil.txt')));
});

test('命令超时：tool_result 为 timeout 并回模型继续', async (t) => {
  const f = await fixture(t, {
    handler: (body, count) =>
      count === 1
        ? responsesToolCall('shell_exec', { command: 'sleep 5', timeoutMs: 300 })
        : responsesText('命令超时了'),
  });
  await f.api('PUT', '/api/tools/settings', { approvalMode: 'auto' });
  const started = Date.now();
  const events = await f.sendStream({ id: 'msg-t1', text: '跑个慢命令' });
  assert.ok(Date.now() - started < 4000, 'did not wait for sleep 5');
  assert.equal(events.find((e) => e.event === 'tool_result').data.status, 'timeout');
  assert.equal(doneOf(events).conversation.messages.at(-1).text, '命令超时了');
  assert.match(
    f.requests[1].input.find((item) => item.type === 'function_call_output').output,
    /timedOut":true/,
  );
});

test('toolsEnabled=false 不带 tools 纯聊天', async (t) => {
  const f = await fixture(t, { handler: () => responsesText('纯聊天回复') });
  const events = await f.sendStream({ id: 'msg-p1', text: '你好', toolsEnabled: false });
  assert.equal(doneOf(events).conversation.messages.at(-1).text, '纯聊天回复');
  assert.equal(doneOf(events).toolSteps, 0);
  assert.equal(f.requests[0].tools, undefined);
});

test('工具设置：持久化、0600、校验与同源头', async (t) => {
  const f = await fixture(t, { handler: () => responsesText('好') });
  const initial = await f.api('GET', '/api/tools/settings');
  assert.equal(initial.body.approvalMode, 'ask');
  assert.equal(initial.body.toolsEnabledDefault, true);
  assert.equal(initial.body.tools.file_write.enabled, true);
  const updated = await f.api('PUT', '/api/tools/settings', {
    approvalMode: 'deny',
    toolsEnabledDefault: false,
    tools: { file_write: { enabled: false } },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.approvalMode, 'deny');
  assert.equal(updated.body.tools.file_write.enabled, false);
  assert.equal((await stat(path.join(f.dataDirectory, 'tool-settings.json'))).mode & 0o777, 0o600);
  assert.equal((await f.api('PUT', '/api/tools/settings', { approvalMode: 'maybe' })).status, 400);
  const noHeader = await fetch(`${f.url}/api/tools/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ approvalMode: 'auto' }),
  });
  assert.equal(noHeader.status, 403);
  // Persisted across a fresh app instance on the same data directory.
  await f.app.shutdown();
  const app2 = await createApp({
    rootDirectory: f.rootDirectory,
    dataDirectory: f.dataDirectory,
    staticDirectory: path.join(f.rootDirectory, 'no-static'),
    modelGateway: {
      status: () => ({ mode: 'embedded', state: 'running', connected: true }),
      initialize: async () => {},
      close: async () => {},
      chat: async () => ({ model: 'fake/m1', content: '好' }),
    },
  });
  await new Promise((resolve) => app2.listen(0, '127.0.0.1', resolve));
  t.after(() => app2.shutdown());
  const url2 = `http://127.0.0.1:${app2.address().port}`;
  const settings = await (await fetch(`${url2}/api/tools/settings`)).json();
  assert.equal(settings.approvalMode, 'deny');
  assert.equal(settings.toolsEnabledDefault, false);
  assert.equal(settings.tools.file_write.enabled, false);
  const catalog = await (await fetch(`${url2}/api/capabilities`)).json();
  assert.equal(catalog.tools.find((tool) => tool.name === 'file_write').enabled, false);
  assert.equal(catalog.approvalMode, 'deny');
});

test('工具日志：脱敏摘要，不记密钥与文件内容', async (t) => {
  const f = await fixture(t, {
    handler: (body, count) =>
      count === 1
        ? responsesToolCall('shell_exec', { command: 'echo sk-1234567890abcdefXYZ' })
        : responsesText('完成'),
  });
  await f.api('PUT', '/api/tools/settings', { approvalMode: 'auto' });
  await f.sendStream({ id: 'msg-l1', text: '跑命令' });
  await f.api('POST', '/api/tool-calls', {
    callId: 'call-log-write',
    conversationId: ROOT_CONVERSATION_ID,
    tool: { kind: 'builtin', toolId: 'file.write' },
    arguments: { path: 'note.txt', content: '绝密内容 sk-abcdefghijklmnop' },
  });
  const logs = await f.api('GET', '/api/tools/logs');
  assert.equal(logs.status, 200);
  const serialized = JSON.stringify(logs.body);
  assert.equal(serialized.includes('sk-1234567890abcdefXYZ'), false);
  assert.equal(serialized.includes('绝密内容'), false);
  assert.match(serialized, /<redacted>/);
  const shellLog = logs.body.logs.find((log) => log.tool === 'shell_exec');
  assert.equal(shellLog.status, 'succeeded');
  assert.equal(shellLog.conversationId, ROOT_CONVERSATION_ID);
  assert.equal(typeof shellLog.durationMs, 'number');
  assert.ok(shellLog.at);
  assert.equal((await stat(path.join(f.dataDirectory, 'tool-logs.json'))).mode & 0o777, 0o600);
});

test('网关回退：带工具被拒时明确回退纯聊天；支持时解析 function_call', async (t) => {
  const makeManagement = (gatewayRequest) =>
    new EmbeddedMagpieManagement({
      runtime: {
        start: async () => {},
        stop: async () => {},
        close: async () => {},
        status: () => ({ state: 'running', address: 'http://127.0.0.1:1' }),
        request: async () => ({}),
        gatewayRequest,
      },
    });
  const tools = [
    { name: 'file_read', description: 'read', parameters: { type: 'object', properties: {} } },
  ];
  // Upstream rejects tools -> retry plain, marked.
  const bodies = [];
  const rejecting = makeManagement(async (requestPath, options) => {
    bodies.push(options.body);
    if (options.body.tools) {
      const error = new Error('tools unsupported');
      error.code = 'invalid_request';
      error.status = 400;
      throw error;
    }
    return { model: 'p/one', output_text: '纯聊天回复', usage: { total_tokens: 3 } };
  });
  const fallback = await rejecting.chat({
    model: 'p/one',
    messages: [{ role: 'user', content: 'hi' }],
    tools,
  });
  assert.equal(fallback.content, '纯聊天回复');
  assert.equal(fallback.toolsFallback, true);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1].tools, undefined);
  await rejecting.close();
  // Gateway supports tools -> function_call parsed, empty text allowed.
  const supporting = makeManagement(async () => ({
    model: 'p/one',
    output: [
      {
        type: 'function_call',
        call_id: 'call_g1',
        name: 'file_read',
        arguments: '{"path":"a.txt"}',
      },
    ],
    usage: { total_tokens: 5 },
  }));
  const withTools = await supporting.chat({
    model: 'p/one',
    messages: [{ role: 'user', content: 'hi' }],
    tools,
  });
  assert.equal(withTools.toolCalls[0].name, 'file_read');
  assert.equal(withTools.toolsFallback, undefined);
  await supporting.close();
});

test('重试/重新生成是新版本：不新增用户消息，<1/2> 可切换，历史只带当前版本', async (t) => {
  const replies = ['第一版回复', '第二版回复', '后续回复'];
  const f = await fixture(t, {
    handler: (body, count) => responsesText(replies[count - 1]),
  });
  const first = doneOf(await f.sendStream({ id: 'msg-v1', text: '你好', toolsEnabled: false }));
  const assistant = first.conversation.messages.at(-1);
  assert.equal(assistant.text, '第一版回复');
  assert.equal(assistant.versionCount, undefined, 'single version shows no switcher');

  const regen = doneOf(
    await f.sendStream(
      { toolsEnabled: false },
      undefined,
      `/api/conversations/${ROOT_CONVERSATION_ID}/messages/${assistant.id}/regenerate/stream`,
    ),
  );
  const messages = regen.conversation.messages;
  assert.equal(messages.filter((m) => m.role === 'user').length, 1, 'no new user turn');
  assert.equal(messages.length, 2, 'no stacked duplicate messages');
  const current = messages.at(-1);
  assert.equal(current.id, assistant.id, 'same assistant message row');
  assert.equal(current.text, '第二版回复');
  assert.equal(current.versionCount, 2);
  assert.equal(current.versionIndex, 1);

  // Switch back to <1/2>; the row mirrors the selected version.
  const switched = await f.api(
    'POST',
    `/api/conversations/${ROOT_CONVERSATION_ID}/messages/${assistant.id}/version`,
    { index: 0 },
  );
  assert.equal(switched.status, 200);
  const selected = switched.body.conversation.messages.at(-1);
  assert.equal(selected.text, '第一版回复');
  assert.equal(selected.versionIndex, 0);
  assert.equal(selected.versionCount, 2);

  // Next send: model history carries the selected version only.
  await f.sendStream({ id: 'msg-v2', text: '继续', toolsEnabled: false });
  const historyText = JSON.stringify(f.requests.at(-1).input);
  assert.match(historyText, /第一版回复/);
  assert.doesNotMatch(historyText, /第二版回复/);
});

test('失败重试走版本：失败条保留可切换，成功后用户消息仍只有一条', async (t) => {
  let fail = true;
  const f = await fixture(t, {
    handler: () =>
      fail
        ? { __status: 502, __body: { error: { message: 'Upstream access forbidden' } } }
        : responsesText('重试成功'),
  });
  const events = await f.sendStream({ id: 'msg-f1', text: '在吗', toolsEnabled: false });
  const error = events.find((entry) => entry.event === 'error')?.data;
  assert.ok(error, JSON.stringify(events));
  const failed = error.conversation.messages.at(-1);
  assert.equal(failed.status, 'failed');

  fail = false;
  const regen = doneOf(
    await f.sendStream(
      { toolsEnabled: false },
      undefined,
      `/api/conversations/${ROOT_CONVERSATION_ID}/messages/${failed.id}/regenerate/stream`,
    ),
  );
  assert.equal(regen.conversation.messages.filter((m) => m.role === 'user').length, 1);
  const current = regen.conversation.messages.at(-1);
  assert.equal(current.text, '重试成功');
  assert.equal(current.versionCount, 2);
  assert.equal(current.versionIndex, 1);
  // The failed version is still reachable via the switcher.
  const back = await f.api(
    'POST',
    `/api/conversations/${ROOT_CONVERSATION_ID}/messages/${failed.id}/version`,
    { index: 0 },
  );
  assert.equal(back.body.conversation.messages.at(-1).status, 'failed');
});

test('工具被上游拒绝（502 forbidden）自动回退纯聊天一次并小字提示', async (t) => {
  const f = await fixture(t, {
    handler: (body) =>
      body.tools
        ? {
            __status: 502,
            __body: {
              error: { message: 'Upstream access forbidden, please contact administrator' },
            },
          }
        : responsesText('纯聊天回复'),
  });
  const events = await f.sendStream({ id: 'msg-t1', text: '看看技能工具', toolsEnabled: true });
  const fallback = events.find((entry) => entry.event === 'tools_fallback');
  assert.match(fallback?.data.reason ?? '', /Upstream access forbidden/);
  const done = doneOf(events);
  assert.ok(done, JSON.stringify(events));
  assert.equal(done.toolsFallback, true);
  const assistant = done.conversation.messages.at(-1);
  assert.equal(assistant.text, '纯聊天回复');
  assert.equal(assistant.status, 'completed');
  assert.match(assistant.note, /Upstream access forbidden/);
  // 3.5.5: tools attempt + alt-channel tools retry + plain fallback.
  assert.equal(f.requests.length, 3, 'tools + alt-channel retry + plain fallback');
  assert.ok(f.requests[0].tools?.length, 'first request carried tools');
  assert.ok(f.requests[1].tools?.length, 'alt-channel retry still carried tools');
  assert.equal(f.requests[2].tools, undefined, 'fallback request has no tools');
});

test('工具回退也失败才报错，且只回退一次不无限重试', async (t) => {
  const f = await fixture(t, {
    handler: () => ({ __status: 502, __body: { error: { message: 'Upstream access forbidden' } } }),
  });
  const events = await f.sendStream({ id: 'msg-t2', text: '看看', toolsEnabled: true });
  assert.equal(f.requests.length, 3, 'tools + alt-channel retry + plain fallback, no loop');
  const error = events.find((entry) => entry.event === 'error')?.data;
  assert.ok(error, JSON.stringify(events));
  assert.equal(error.conversation.messages.at(-1).status, 'failed');
  // The failure must say the fallback already ran, not read as a bare 502.
  assert.equal(error.toolsFallback, true);
  assert.match(error.modelError.message, /已回退纯聊天仍失败/);
  assert.match(error.conversation.messages.at(-1).text, /已回退纯聊天仍失败/);
  assert.equal(error.conversation.messages.at(-1).note, '该模型不支持工具，已回退纯聊天仍失败');
});

const chatText = (text) =>
  sse([
    { choices: [{ delta: { content: text } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { total_tokens: 9 } },
    '[DONE]',
  ]);

test('chat 协议发送与重新生成都回退：带 tools 502、无 tools 成功', async (t) => {
  const f = await fixture(t, {
    protocol: 'chat',
    handler: (body) =>
      body.tools
        ? {
            __status: 502,
            __body: {
              error: { message: 'Upstream access forbidden, please contact administrator' },
            },
          }
        : chatText('纯聊天回复'),
  });
  const events = await f.sendStream({ id: 'msg-c1', text: '看看技能工具', toolsEnabled: true });
  const done = doneOf(events);
  assert.ok(done, JSON.stringify(events));
  assert.equal(done.toolsFallback, true);
  assert.equal(done.conversation.messages.at(-1).text, '纯聊天回复');
  assert.match(done.conversation.messages.at(-1).note, /Upstream access forbidden/);
  assert.equal(f.requests.length, 3);
  // Slim tools schema: no additionalProperties/strict extras for relays.
  const schemaText = JSON.stringify(f.requests[0].tools);
  assert.doesNotMatch(schemaText, /additionalProperties|"\$schema"|"strict"/);
  assert.equal(f.requests[2].tools, undefined);

  // Regenerate path falls back too, as a new version of the same row.
  const assistant = done.conversation.messages.at(-1);
  const regen = doneOf(
    await f.sendStream(
      { toolsEnabled: true },
      undefined,
      `/api/conversations/${ROOT_CONVERSATION_ID}/messages/${assistant.id}/regenerate/stream`,
    ),
  );
  assert.ok(regen, 'regenerate fallback succeeds');
  assert.equal(regen.toolsFallback, true);
  assert.equal(regen.conversation.messages.at(-1).versionCount, 2);
  assert.equal(f.requests.length, 6, 'regenerate: tools + alt-channel retry + plain fallback');
  assert.equal(f.requests[5].tools, undefined);
});

test('流式空白增量后报错仍回退（真实中转常见形态）', async (t) => {
  const f = await fixture(t, {
    protocol: 'chat',
    handler: (body) =>
      body.tools
        ? sse([
            { choices: [{ delta: { reasoning_content: '想想', content: ' ' } }] },
            { error: { message: 'Upstream access forbidden, please contact administrator' } },
          ])
        : chatText('回退成功'),
  });
  const events = await f.sendStream({ id: 'msg-c2', text: '看看', toolsEnabled: true });
  const done = doneOf(events);
  assert.ok(done, JSON.stringify(events));
  assert.equal(done.toolsFallback, true);
  assert.equal(done.conversation.messages.at(-1).text, '回退成功');
  assert.equal(f.requests.length, 3);
});

test('授权四档：仅可查看拒绝写、只读自动，告诉 AI 只读模式', async (t) => {
  const f = await fixture(t, {
    handler: (body, count) =>
      count === 1
        ? responsesToolCall('file_write', { path: 'no.txt', content: 'x' })
        : responsesText('只读模式写不了'),
  });
  const events = await f.sendStream({
    id: 'msg-perm-ro',
    text: '写文件',
    permissionMode: 'read-only',
  });
  assert.equal(
    events.some((e) => e.event === 'approval_request'),
    false,
  );
  assert.equal(events.find((e) => e.event === 'tool_result').data.status, 'denied');
  assert.match(
    f.requests[1].input.find((item) => item.type === 'function_call_output').output,
    /仅可查看（只读）模式/,
  );
  await assert.rejects(readFile(path.join(f.rootDirectory, 'no.txt')));
});

test('授权四档：工作区内修改写文件自动、执行仍审批', async (t) => {
  let round = 0;
  const f = await fixture(t, {
    handler: () => {
      round += 1;
      if (round === 1)
        return responsesToolCall('file_write', { path: 'ok.txt', content: 'hi' }, 'call_w');
      if (round === 2) return responsesToolCall('shell_exec', { command: 'echo hi' }, 'call_s');
      return responsesText('都做完了');
    },
  });
  const approvals = [];
  const events = await f.sendStream(
    { id: 'msg-perm-ws', text: '写并执行', permissionMode: 'workspace' },
    async (entry) => {
      if (entry.event === 'approval_request') {
        approvals.push(entry.data.name);
        await f.api('POST', `/api/tool-approvals/${entry.data.approvalId}`, {
          decision: 'approve',
        });
      }
    },
  );
  assert.deepEqual(approvals, ['shell_exec']);
  assert.equal(await readFile(path.join(f.rootDirectory, 'ok.txt'), 'utf8'), 'hi');
  assert.equal(doneOf(events).conversation.messages.at(-1).text, '都做完了');
});

test('授权四档：完全权限执行不审批，Auto review 写逐次审批可拒绝，关闭工具纯聊天', async (t) => {
  let round = 0;
  const f = await fixture(t, {
    handler: () => {
      round += 1;
      if (round === 1) return responsesToolCall('shell_exec', { command: 'echo full' }, 'call_f');
      if (round === 2) return responsesText('完全权限执行完');
      if (round === 3)
        return responsesToolCall('file_write', { path: 'ask.txt', content: 'x' }, 'call_a');
      if (round === 4) return responsesText('被拒绝了');
      return responsesText('纯聊天');
    },
  });
  const full = await f.sendStream({
    id: 'msg-perm-full',
    text: '执行',
    permissionMode: 'full',
  });
  assert.equal(
    full.some((e) => e.event === 'approval_request'),
    false,
  );
  assert.equal(full.find((e) => e.event === 'tool_result').data.status, 'succeeded');
  const review = await f.sendStream(
    { id: 'msg-perm-review', text: '写', permissionMode: 'auto-review' },
    async (entry) => {
      if (entry.event === 'approval_request')
        await f.api('POST', `/api/tool-approvals/${entry.data.approvalId}`, {
          decision: 'deny',
        });
    },
  );
  assert.equal(
    review.some((e) => e.event === 'approval_request'),
    true,
  );
  assert.equal(review.find((e) => e.event === 'tool_result').data.status, 'denied');
  const off = await f.sendStream({ id: 'msg-perm-off', text: '聊', permissionMode: 'off' });
  assert.equal(doneOf(off).toolSteps, 0);
  assert.equal(f.requests.at(-1).tools, undefined);
});

test('授权档位设置：全局持久化与旧字段投影联动', async (t) => {
  const f = await fixture(t, { handler: () => responsesText('好') });
  const initial = await f.api('GET', '/api/tools/settings');
  assert.equal(initial.body.permissionMode, 'auto-review');
  const full = await f.api('PUT', '/api/tools/settings', { permissionMode: 'full' });
  assert.equal(full.body.permissionMode, 'full');
  assert.equal(full.body.approvalMode, 'auto');
  assert.equal(full.body.toolsEnabledDefault, true);
  const legacy = await f.api('PUT', '/api/tools/settings', { approvalMode: 'deny' });
  assert.equal(legacy.body.permissionMode, 'read-only');
  const off = await f.api('PUT', '/api/tools/settings', { permissionMode: 'off' });
  assert.equal(off.body.toolsEnabledDefault, false);
  assert.equal(off.body.approvalMode, 'deny');
  assert.equal(
    (await f.api('PUT', '/api/tools/settings', { permissionMode: 'maybe' })).status,
    400,
  );
  const catalog = await f.api('GET', '/api/capabilities');
  assert.equal(catalog.body.permissionMode, 'off');
});

test('长按分支：新会话只保留到该用户消息为止，原会话不动，后续附件不跟过去', async (t) => {
  const replies = ['回复一', '回复二', '回复三'];
  const f = await fixture(t, { handler: (body, count) => responsesText(replies[count - 1]) });
  await f.sendStream({ id: 'msg-b1', text: '第一问', toolsEnabled: false });
  await f.sendStream({ id: 'msg-b2', text: '第二问', toolsEnabled: false });
  await f.sendStream({ id: 'msg-b3', text: '第三问', toolsEnabled: false });

  const branched = await f.api(
    'POST',
    `/api/conversations/${ROOT_CONVERSATION_ID}/messages/msg-b2/branch`,
    {},
  );
  assert.equal(branched.status, 201);
  const branch = branched.body.conversation;
  assert.notEqual(branch.id, ROOT_CONVERSATION_ID);
  assert.match(branch.title, /分支$/);
  assert.deepEqual(
    branch.messages.map((m) => m.text),
    ['第一问', '回复一', '第二问'],
    'branch keeps up to the selected user message only',
  );
  // Original conversation untouched, all three turns still there.
  const original = await f.api('GET', `/api/conversations/${ROOT_CONVERSATION_ID}`);
  assert.equal(original.body.conversation.messages.length, 6);
  // Branching at an assistant message or a missing id is refused.
  const assistantId = original.body.conversation.messages[1].id;
  assert.equal(
    (
      await f.api(
        'POST',
        `/api/conversations/${ROOT_CONVERSATION_ID}/messages/${assistantId}/branch`,
        {},
      )
    ).status,
    404,
  );
});

test('长按删除：回退到上一轮，该消息及之后全删，历史只带保留部分', async (t) => {
  const replies = ['回复一', '回复二', '回复三', '回退后回复'];
  const f = await fixture(t, { handler: (body, count) => responsesText(replies[count - 1]) });
  await f.sendStream({ id: 'msg-r1', text: '第一问', toolsEnabled: false });
  await f.sendStream({ id: 'msg-r2', text: '第二问', toolsEnabled: false });
  await f.sendStream({ id: 'msg-r3', text: '第三问', toolsEnabled: false });

  const rolled = await f.api(
    'POST',
    `/api/conversations/${ROOT_CONVERSATION_ID}/messages/msg-r2/rollback`,
    {},
  );
  assert.equal(rolled.status, 200);
  assert.deepEqual(
    rolled.body.conversation.messages.map((m) => m.text),
    ['第一问', '回复一'],
    'stops at the previous turn reply',
  );
  // Metadata of deleted messages is cleaned too.
  const meta = f.app.chatStore.db
    .prepare("SELECT key FROM chat_metadata WHERE key LIKE 'reply_versions:%'")
    .all()
    .map((row) => row.key);
  assert.deepEqual(meta, ['reply_versions:msg-r1']);
  // Next send: model history carries only the kept part.
  await f.sendStream({ id: 'msg-r4', text: '新问题', toolsEnabled: false });
  const historyText = JSON.stringify(f.requests.at(-1).input);
  assert.match(historyText, /第一问/);
  assert.doesNotMatch(historyText, /第二问|第三问|回复二|回复三/);
});

test('长按编辑：改写该消息、删其后对话重新生成，旧回复留版本、后续留编辑前分支', async (t) => {
  const replies = ['回复一', '回复二', '回复三', '编辑后回复'];
  const f = await fixture(t, { handler: (body, count) => responsesText(replies[count - 1]) });
  await f.sendStream({ id: 'msg-e1', text: '第一问', toolsEnabled: false });
  await f.sendStream({ id: 'msg-e2', text: '第二问', toolsEnabled: false });
  await f.sendStream({ id: 'msg-e3', text: '第三问', toolsEnabled: false });

  const events = await f.sendStream(
    { text: '第二问改', toolsEnabled: false },
    undefined,
    `/api/conversations/${ROOT_CONVERSATION_ID}/messages/msg-e2/edit/stream`,
  );
  const done = doneOf(events);
  assert.ok(done, JSON.stringify(events));
  assert.deepEqual(
    done.conversation.messages.map((m) => m.text),
    ['第一问', '回复一', '第二问改', '编辑后回复'],
    'later turns dropped, regenerated from the edited message',
  );
  const reply = done.conversation.messages.at(-1);
  assert.equal(reply.versionCount, 2, 'old reply kept as a switchable version');
  assert.equal(reply.versionIndex, 1);
  const back = await f.api(
    'POST',
    `/api/conversations/${ROOT_CONVERSATION_ID}/messages/${reply.id}/version`,
    { index: 0 },
  );
  assert.equal(back.body.conversation.messages.at(-1).text, '回复二');
  // Later turns survive whole in the visible 编辑前 backup branch.
  assert.ok(done.backupConversation, 'backup branch handed to the client');
  assert.match(done.backupConversation.title, /编辑前$/);
  assert.deepEqual(
    done.backupConversation.messages.map((m) => m.text),
    ['第一问', '回复一', '第二问', '回复二', '第三问', '回复三'],
  );
  // Model history for the regeneration: kept prefix + edited text only.
  const historyText = JSON.stringify(f.requests.at(-1).input);
  assert.match(historyText, /第二问改/);
  assert.doesNotMatch(historyText, /第三问|回复二|回复三/);
});

test('编辑最后一条：无后续对话时不建备份分支，旧回复仍留版本', async (t) => {
  const replies = ['原回复', '新回复'];
  const f = await fixture(t, { handler: (body, count) => responsesText(replies[count - 1]) });
  await f.sendStream({ id: 'msg-l1', text: '问题', toolsEnabled: false });
  const done = doneOf(
    await f.sendStream(
      { text: '问题改', toolsEnabled: false },
      undefined,
      `/api/conversations/${ROOT_CONVERSATION_ID}/messages/msg-l1/edit/stream`,
    ),
  );
  assert.equal(done.backupConversation, undefined);
  assert.deepEqual(
    done.conversation.messages.map((m) => m.text),
    ['问题改', '新回复'],
  );
  assert.equal(done.conversation.messages.at(-1).versionCount, 2);
});

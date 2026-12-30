import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { realpath, mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { InMemoryTransport } from '@modelcontextprotocol/client';
import { Server } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createApp } from '../apps/server/app.mjs';
import { BridgeRegistry } from '../apps/core/bridges.mjs';
import { ToolRuntime } from '../apps/core/tool-runtime.mjs';
import { snapshot, fingerprint } from '../apps/core/validation.mjs';
import { idleGateway } from './fixtures/idle-gateway.mjs';

const headers = { 'Content-Type': 'application/json', 'X-M-Aigent': '1' };
const session = 'root-first-chat';
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const command = (capability = 'echo', args = {}) => ({
  protocolVersion: 1,
  operationId: 'test-operation',
  capability,
  arguments: args,
});
function testBridge({ execute, capabilities, id = 'other-system' } = {}) {
  return {
    descriptor: {
      id,
      label: '另一系统的契约测试桥',
      protocolVersion: 1,
      transport: 'test-only',
      system: { platform: 'contract-fixture' },
      capabilities: capabilities ?? [
        {
          name: 'echo',
          description: '结构化回显',
          inputSchema: {
            type: 'object',
            properties: { value: { type: 'string', minLength: 2 } },
            required: ['value'],
            additionalProperties: false,
          },
          outputSchema: { type: 'object' },
          sideEffects: 'none',
        },
      ],
    },
    execute: execute ?? (async (input) => ({ state: 'succeeded', value: input.arguments })),
  };
}

async function fixture(t, options = {}) {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'm-aigent-capabilities-')));
  const rootDirectory = path.join(directory, 'root');
  const dataDirectory = path.join(directory, 'data');
  await Promise.all([mkdir(rootDirectory), mkdir(dataDirectory)]);
  let app;
  const boot = async () => {
    app = await createApp({
      rootDirectory,
      dataDirectory,
      modelGateway: idleGateway(),
      ...options,
    });
    await new Promise((resolve, reject) => {
      app.once('error', reject);
      app.listen(0, '127.0.0.1', resolve);
    });
    return app;
  };
  await boot();
  t.after(async () => {
    await app?.shutdown();
    await rm(directory, { recursive: true, force: true });
  });
  const f = {
    directory,
    rootDirectory,
    dataDirectory,
    get app() {
      return app;
    },
    async request(url, init = {}) {
      const response = await fetch(`http://127.0.0.1:${app.address().port}${url}`, init);
      return { status: response.status, body: await response.json() };
    },
    call(callId, toolId, args = {}, extra = {}) {
      return f.request('/api/tool-calls', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          callId,
          conversationId: session,
          tool: { kind: 'builtin', toolId },
          arguments: args,
          ...extra,
        }),
      });
    },
    async restart() {
      await app.shutdown();
      return boot();
    },
  };
  return f;
}

test('桥接：版本、重名、参数约束、能力查找和精确卸载', async () => {
  const registry = new BridgeRegistry();
  const bridge = testBridge();
  const dispose = registry.register(bridge);
  assert.equal(registry.list()[0].system.platform, 'contract-fixture');
  assert.throws(() => registry.register(bridge), { code: 'BRIDGE_CONFLICT' });
  assert.throws(
    () =>
      registry.register({
        ...bridge,
        descriptor: { ...bridge.descriptor, id: 'v2', protocolVersion: 2 },
      }),
    { code: 'BRIDGE_VERSION_MISMATCH' },
  );
  await assert.rejects(registry.execute('other-system', command('echo', { value: 'x' })), {
    code: 'INVALID_TOOL_ARGUMENTS',
  });
  await assert.rejects(registry.execute('other-system', command('missing')), {
    code: 'CAPABILITY_NOT_FOUND',
  });
  const output = await registry.execute('other-system', command('echo', { value: 'okay' }));
  assert.equal(output.state, 'succeeded');
  assert.equal(output.protocolVersion, 1);
  assert.equal(output.bridgeId, 'other-system');
  assert.deepEqual(output.value, { value: 'okay' });
  dispose();
  dispose();
  assert.equal(registry.list().length, 0);
  await assert.rejects(registry.execute('other-system', command()), { code: 'BRIDGE_NOT_FOUND' });
  await registry.close();
});

test('桥接：参数和描述快照不受调用者修改，输出契约会校验', async () => {
  const registry = new BridgeRegistry();
  const bridge = testBridge({ execute: async () => ({ state: 'succeeded', value: 'wrong type' }) });
  registry.register(bridge);
  bridge.descriptor.capabilities[0].inputSchema = {};
  const list = registry.list();
  list[0].id = 'changed';
  assert.equal(registry.list()[0].id, 'other-system');
  await assert.rejects(registry.execute('other-system', command('echo', { value: 'x' })), {
    code: 'INVALID_TOOL_ARGUMENTS',
  });
  const output = await registry.execute('other-system', command('echo', { value: 'okay' }));
  assert.equal(output.state, 'failed');
  assert.equal(output.error.code, 'INVALID_TOOL_OUTPUT');
  await registry.close();
});

test('桥接：分发前取消不执行，有副作用桥接异常保留未知', async () => {
  let calls = 0;
  const registry = new BridgeRegistry();
  registry.register(
    testBridge({
      capabilities: [
        { name: 'write', description: '测试写入', inputSchema: {}, sideEffects: 'unknown' },
      ],
      execute: async () => {
        calls++;
        throw new Error('transport closed');
      },
    }),
  );
  const controller = new AbortController();
  controller.abort();
  const cancelled = await registry.execute('other-system', command('write'), {
    signal: controller.signal,
  });
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(calls, 0);
  const unknown = await registry.execute('other-system', command('write'));
  assert.equal(unknown.state, 'outcome_unknown');
  assert.equal(calls, 1);
  await registry.close();
});

test('JSON契约：拒绝非JSON值和访问器，指纹不依赖对象键顺序', () => {
  for (const value of [undefined, NaN, Infinity, 1n, new Date(), { bad: undefined }, [undefined]])
    assert.throws(() => snapshot(value));
  const cycle = {};
  cycle.self = cycle;
  assert.throws(() => snapshot(cycle));
  let read = false;
  assert.throws(() =>
    snapshot({
      get bad() {
        read = true;
        return 1;
      },
    }),
  );
  assert.equal(read, false);
  const sparseWithExtraKey = Array(1);
  sparseWithExtraKey.extra = 'lost';
  assert.throws(() => snapshot(sparseWithExtraKey), { code: 'INVALID_JSON_VALUE' });
  const withExtraKey = ['item'];
  withExtraKey.extra = 'lost';
  assert.throws(() => snapshot(withExtraKey), { code: 'INVALID_JSON_VALUE' });
  assert.equal(fingerprint({ a: 1, b: 2 }), fingerprint({ b: 2, a: 1 }));
});

test('运行时和桥接注册校验配置，拒绝静默丢失状态的定义', async () => {
  for (const option of [
    { maxActive: 0 },
    { maxCachedResults: -1 },
    { timeoutMs: 0 },
    { timeoutMs: 120001 },
  ])
    assert.throws(() => new ToolRuntime(option), { code: 'INVALID_TOOL_RUNTIME_CONFIG' });
  const registry = new BridgeRegistry();
  for (const capability of [
    null,
    false,
    [],
    { name: 'echo', description: 'invalid effects', inputSchema: {}, sideEffects: 'typo' },
  ])
    assert.throws(() => registry.register(testBridge({ capabilities: [capability] })), {
      code: 'INVALID_BRIDGE',
    });
  assert.deepEqual(registry.list(), []);
  await registry.close();
});

test('能力API：真实系统桥、工具和技能目录可读取，模型循环已连接', async (t) => {
  const f = await fixture(t);
  const result = await f.request('/api/capabilities');
  assert.equal(result.status, 200);
  assert.equal(result.body.agentLoopConnected, true);
  assert.equal(result.body.bridges[0].protocolVersion, 1);
  assert.equal(result.body.bridges[0].system.platform, process.platform);
  assert.ok(result.body.tools.some((tool) => tool.reference.toolId === 'workspace.inspect'));
  assert.ok(result.body.tools.some((tool) => tool.definition.name === 'skill'));
  assert.deepEqual(result.body.mcpConnections, []);
  const skills = await f.request('/api/skills');
  assert.ok(skills.body.skills.some((skill) => skill.name === 'workspace-inspection'));
  assert.equal(JSON.stringify(skills.body).includes('用户提供先前'), false);
  const bridges = (await f.request('/api/bridges')).body.bridges;
  assert.deepEqual(
    bridges.map((bridge) => bridge.id),
    ['local-system', 'm-aigent-bridge'],
  );
  assert.deepEqual((await f.request('/api/mcp/connections')).body.connections, []);
});

test('调用API：Node发出结构化指令，经本机桥取得实际工作区和平台信息', async (t) => {
  const f = await fixture(t);
  const workspace = await f.call('workspace-call', 'workspace.inspect');
  assert.equal(workspace.status, 200);
  assert.equal(workspace.body.state, 'succeeded');
  assert.equal(workspace.body.result.kind, 'bridge');
  assert.equal(workspace.body.result.value.value.rootDirectory, f.rootDirectory);
  assert.equal(workspace.body.result.value.bridgeId, 'local-system');
  const system = await f.call('system-call', 'system.describe');
  assert.equal(system.body.result.value.value.platform, process.platform);
  assert.equal(system.body.result.value.value.runtime.name, 'node');
  assert.equal((await f.request('/api/tool-calls/workspace-call')).body.state, 'succeeded');
});

test('新增另一系统桥无需修改调度器，按相同命令和结果契约调用', async (t) => {
  let received;
  const bridge = testBridge({
    execute: async (input, context) => {
      received = { input, context };
      return { state: 'succeeded', value: { echoed: input.arguments.value } };
    },
  });
  const f = await fixture(t, { capabilityOptions: { additionalBridges: [bridge] } });
  const result = await f.call('other-system-call', 'other-system:echo', { value: 'hello' });
  assert.equal(result.body.state, 'succeeded');
  assert.deepEqual(result.body.result.value.value, { echoed: 'hello' });
  assert.equal(received.input.operationId, 'other-system-call');
  assert.equal(received.input.protocolVersion, 1);
  assert.equal(received.context.projectId, 'root-workspace');
  assert.equal(received.context.sessionId, session);
  assert.equal(received.context.signal instanceof AbortSignal, true);
});

test('项目工具真实创建且沿用既有操作恢复，不在默认新会话时建目录', async (t) => {
  const f = await fixture(t);
  const result = await f.call('create-tool-call', 'project.create', {
    name: '桥接项目',
    operationId: 'project-operation',
  });
  assert.equal(result.body.state, 'succeeded');
  const project = result.body.result.value.value.project;
  assert.equal(project.directory, path.join(f.rootDirectory, '桥接项目'));
  const query = await f.call('inspect-tool-call', 'project.inspect', {
    operationId: 'project-operation',
  });
  assert.equal(query.body.result.value.value.project.id, project.id);
  const legacy = await f.request('/api/projects/operations/project-operation');
  assert.equal(legacy.body.project.id, project.id);
});

test('Skill工具实际加载标准正文和按需资源，不运行脚本', async (t) => {
  const f = await fixture(t);
  const loaded = await f.call('load-skill', 'skill.load', { name: 'workspace-inspection' });
  assert.equal(loaded.body.state, 'succeeded');
  assert.equal(loaded.body.result.value.name, 'workspace-inspection');
  assert.ok(loaded.body.result.value.content.includes('workspace_inspect'));
  assert.match(loaded.body.result.value.fingerprint, /^sha256:/);
  const resource = await f.call('load-reference', 'skill.resource.read', {
    name: 'workspace-inspection',
    path: 'references/states.md',
  });
  assert.equal(resource.body.state, 'succeeded');
  assert.ok(resource.body.result.value.text.includes('outcome_unknown'));
  const escaped = await f.call('bad-reference', 'skill.resource.read', {
    name: 'workspace-inspection',
    path: '../../package.json',
  });
  assert.equal(escaped.body.state, 'failed');
});

test('调用校验：无效参数/额外身份字段/未知会话/隐藏调用归属不会执行', async (t) => {
  let calls = 0;
  const f = await fixture(t, {
    capabilityOptions: {
      additionalBridges: [
        testBridge({
          execute: async () => {
            calls++;
            return { state: 'succeeded', value: {} };
          },
        }),
      ],
    },
  });
  const invalid = await f.call('invalid-args', 'other-system:echo', { value: 'x' });
  assert.equal(invalid.status, 400);
  assert.equal(calls, 0);
  assert.equal(
    (await f.call('forged-project', 'system.describe', {}, { projectId: 'anything' })).status,
    400,
  );
  assert.equal(
    (await f.call('missing-session', 'system.describe', {}, { conversationId: 'missing' })).status,
    404,
  );
  await f.call('owned-call', 'system.describe');
  await f.request('/api/conversations', {
    method: 'POST',
    headers,
    body: JSON.stringify({ id: 'another-session', projectId: 'root-workspace' }),
  });
  assert.equal(
    (await f.request('/api/tool-calls/owned-call?conversationId=another-session')).status,
    404,
  );
  assert.equal(
    (await f.call('invalid-timeout', 'system.describe', {}, { timeoutMs: 0 })).status,
    400,
  );
});

test('变更工具接口保留同源、JSON和专用请求头限制', async (t) => {
  const f = await fixture(t);
  const body = JSON.stringify({
    callId: 'headers',
    conversationId: session,
    tool: { kind: 'builtin', toolId: 'system.describe' },
    arguments: {},
  });
  assert.equal((await f.request('/api/tool-calls', { method: 'POST', body })).status, 403);
  assert.equal(
    (
      await f.request('/api/tool-calls', {
        method: 'POST',
        headers: { ...headers, Origin: 'https://elsewhere.invalid' },
        body,
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await f.request('/api/tool-calls', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'text/plain' },
        body,
      })
    ).status,
    415,
  );
  assert.equal((await f.request('/api/tool-calls')).status, 405);
});

test('同ID并发、响应重读和内容冲突不会再次执行', async (t) => {
  let calls = 0;
  const f = await fixture(t, {
    capabilityOptions: {
      additionalBridges: [
        testBridge({
          execute: async () => {
            calls++;
            await new Promise((resolve) => setTimeout(resolve, 15));
            return { state: 'succeeded', value: { count: calls } };
          },
        }),
      ],
    },
  });
  const [a, b] = await Promise.all([
    f.call('once', 'other-system:echo', { value: 'hello' }),
    f.call('once', 'other-system:echo', { value: 'hello' }),
  ]);
  assert.equal(a.body.state, 'succeeded');
  assert.equal(b.body.state, 'succeeded');
  assert.equal(calls, 1);
  assert.deepEqual(new Set([a.body.replayed, b.body.replayed]), new Set([false, true]));
  assert.equal((await f.call('once', 'other-system:echo', { value: 'different' })).status, 409);
  assert.equal(calls, 1);
});

test('重启保留调用状态与去重，不持久化原始结果或重新执行', async (t) => {
  let calls = 0;
  const f = await fixture(t, {
    capabilityOptions: {
      additionalBridges: [
        testBridge({
          execute: async () => {
            calls++;
            return { state: 'succeeded', value: { privateValue: 'not-written-to-journal' } };
          },
        }),
      ],
    },
  });
  const first = await f.call('durable-once', 'other-system:echo', {
    value: 'private-input-not-persisted',
  });
  assert.equal(first.body.resultAvailable, true);
  await f.restart();
  const replay = await f.call('durable-once', 'other-system:echo', {
    value: 'private-input-not-persisted',
  });
  assert.equal(replay.body.state, 'succeeded');
  assert.equal(replay.body.resultAvailable, false);
  assert.equal(replay.body.replayed, true);
  assert.equal(calls, 1);
  const data = await readFile(path.join(f.dataDirectory, 'tool-calls.sqlite'));
  assert.equal(data.includes(Buffer.from('not-written-to-journal')), false);
  assert.equal(data.includes(Buffer.from('private-input-not-persisted')), false);
});

test('超时先标未知，晚到确认结果可核对，同ID不重放', async (t) => {
  const wait = deferred();
  const started = deferred();
  let calls = 0;
  const f = await fixture(t, {
    capabilityOptions: {
      additionalBridges: [
        testBridge({
          execute: async () => {
            calls++;
            started.resolve();
            await wait.promise;
            return { state: 'succeeded', value: { done: true } };
          },
        }),
      ],
    },
  });
  const pending = f.call('slow-call', 'other-system:echo', { value: 'hello' }, { timeoutMs: 15 });
  await started.promise;
  const timed = await pending;
  assert.equal(timed.body.state, 'outcome_unknown');
  assert.equal(timed.body.error.code, 'TOOL_TIMEOUT');
  assert.equal(
    (await f.call('slow-call', 'other-system:echo', { value: 'hello' }, { timeoutMs: 15 })).body
      .replayed,
    true,
  );
  assert.equal(calls, 1);
  wait.resolve();
  for (let i = 0; i < 20; i++) {
    const status = await f.request('/api/tool-calls/slow-call');
    if (status.body.state === 'succeeded') return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail('late bridge result was not reconciled');
});

test('显式停止只报告请求；桥接确认后再更新终态', async (t) => {
  const wait = deferred();
  const started = deferred();
  let signal;
  const f = await fixture(t, {
    capabilityOptions: {
      additionalBridges: [
        testBridge({
          execute: async (_input, context) => {
            signal = context.signal;
            started.resolve();
            await wait.promise;
            return {
              state: 'cancelled',
              error: { code: 'BRIDGE_STOPPED', message: 'test driver confirmed stop' },
            };
          },
        }),
      ],
    },
  });
  const pending = f.call('cancel-call', 'other-system:echo', { value: 'hello' });
  await started.promise;
  const stop = await f.request('/api/tool-calls/cancel-call/cancel', {
    method: 'POST',
    headers,
    body: JSON.stringify({ conversationId: session }),
  });
  assert.equal(stop.body.cancelRequested, true);
  assert.equal(signal.aborted, true);
  assert.equal((await pending).body.state, 'outcome_unknown');
  wait.resolve();
  for (let i = 0; i < 20; i++) {
    if ((await f.request('/api/tool-calls/cancel-call')).body.state === 'cancelled') return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail('confirmed cancellation was not reconciled');
});

test('官方MCP经HTTP调度保持原生定义与结构化/错误结果，不改远端工具名', async (t) => {
  const f = await fixture(t);
  const [transport, peer] = InMemoryTransport.createLinkedPair();
  const server = new Server(
    { name: 'official-integration-fixture', version: '1' },
    { capabilities: { tools: {} } },
  );
  const calls = [];
  server.setRequestHandler('tools/list', async () => ({
    tools: [
      {
        name: 'native/name',
        title: '原生定义',
        inputSchema: { type: 'object', properties: { fail: { type: 'boolean' } } },
        annotations: { readOnlyHint: true },
        _meta: { fixture: 'preserved' },
      },
    ],
  }));
  server.setRequestHandler('tools/call', async (request) => {
    calls.push(request.params.name);
    return {
      content: [
        { type: 'text', text: request.params.arguments?.fail ? 'business failure' : 'okay' },
      ],
      structuredContent: { original: true },
      ...(request.params.arguments?.fail ? { isError: true } : {}),
      _meta: { response: 'preserved' },
    };
  });
  const handle = serveStdio(() => server, { transport: peer, onerror: () => {} });
  t.after(async () => {
    await handle.close();
    await server.close();
    await peer.close();
  });
  await f.app.capabilityService.mcp.connectTransport({ id: 'official-test', transport });
  const catalog = await f.request('/api/capabilities');
  const native = catalog.body.tools.find((tool) => tool.reference.kind === 'mcp');
  assert.equal(native.definition.name, 'native/name');
  assert.equal(native.definition.annotations.readOnlyHint, true);
  assert.deepEqual(native.definition._meta, { fixture: 'preserved' });
  const call = (id, args) =>
    f.request('/api/tool-calls', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        callId: id,
        conversationId: session,
        tool: { kind: 'mcp', connectionId: 'official-test', remoteName: 'native/name' },
        arguments: args,
      }),
    });
  const success = await call('mcp-success', {});
  assert.equal(success.body.state, 'succeeded');
  assert.deepEqual(success.body.result.value.structuredContent, { original: true });
  assert.equal(success.body.result.value._meta.response, 'preserved');
  assert.equal(
    success.body.result.value._meta['io.modelcontextprotocol/serverInfo'].name,
    'official-integration-fixture',
  );
  const failed = await call('mcp-failure', { fail: true });
  assert.equal(failed.body.state, 'failed');
  assert.equal(failed.body.result.value.isError, true);
  assert.equal(failed.body.error.code, 'MCP_TOOL_ERROR');
  assert.deepEqual(calls, ['native/name', 'native/name']);
});

test('未连接MCP不会伪造可用工具，未接模型时消息仍为原存储回执', async (t) => {
  const f = await fixture(t);
  const missing = await f.request('/api/tool-calls', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      callId: 'mcp-missing',
      conversationId: session,
      tool: { kind: 'mcp', connectionId: 'not-connected', remoteName: 'echo' },
      arguments: {},
    }),
  });
  assert.equal(missing.status, 404);
  const message = await f.request(`/api/conversations/${session}/messages`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ id: 'no-auto-execution', text: '创建一个项目', attachments: [] }),
  });
  assert.equal(message.status, 201);
  assert.ok(message.body.conversation.messages.some((item) => item.text.includes('尚未调用 AI')));
  assert.equal((await f.request('/api/workspace')).body.projects.length, 0);
});

test('桥接：waiting_input 状态与 requiresApproval 校验/透传', async () => {
  const registry = new BridgeRegistry();
  assert.throws(
    () =>
      registry.register(
        testBridge({
          capabilities: [
            {
              name: 'ask',
              description: '阻塞提问',
              inputSchema: { type: 'object', additionalProperties: false },
              sideEffects: 'unknown',
              requiresApproval: 'yes',
            },
          ],
        }),
      ),
    { code: 'INVALID_BRIDGE' },
  );
  registry.register(
    testBridge({
      capabilities: [
        {
          name: 'ask',
          description: '阻塞提问',
          inputSchema: { type: 'object', additionalProperties: false },
          outputSchema: { type: 'object' },
          sideEffects: 'unknown',
          requiresApproval: true,
        },
      ],
      execute: async () => ({ state: 'waiting_input', value: { question: '继续?' } }),
    }),
  );
  const output = await registry.execute('other-system', command('ask'));
  assert.equal(output.state, 'waiting_input');
  assert.equal(output.requiresApproval, true);
  assert.deepEqual(output.value, { question: '继续?' });
  await registry.close();
});

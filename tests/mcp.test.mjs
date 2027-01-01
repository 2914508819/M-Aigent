import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import {
  InMemoryTransport,
  ProtocolError,
  ProtocolErrorCode,
  SdkError,
  SdkErrorCode,
  isInputRequiredResult,
} from '@modelcontextprotocol/client';
import { Server, McpServer, createMcpHandler, inputRequired } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { McpConnections } from '../apps/core/mcp-client.mjs';
import { AppError } from '../apps/server/errors.mjs';

// Resolve the schema library from the official server's own dependencies, rather
// than require the application to add a second copy just for these fixtures.
const { z } = createRequire(import.meta.resolve('@modelcontextprotocol/server'))('zod');
const emptyTool = (name = 'echo') => ({ name, inputSchema: { type: 'object' } });
const textResult = (text) => ({ content: [{ type: 'text', text }] });
const appCode = (code) => (error) => error instanceof AppError && error.code === code;
const protocolCode = (code) => (error) => error instanceof ProtocolError && error.code === code;
const sdkCode = (code) => (error) => error instanceof SdkError && error.code === code;
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

async function memory(t, options = {}) {
  const manager = options.manager ?? new McpConnections({ timeoutMs: 1500 });
  const [transport, peer] = InMemoryTransport.createLinkedPair();
  const state = { definitions: options.tools ?? [emptyTool()], calls: [], cursors: [], closed: 0 };
  const server =
    options.server ??
    new Server(
      { name: 'm-aigent-memory-fixture', version: '1.0.0' },
      { capabilities: { tools: { listChanged: options.listChanged ?? true } } },
    );
  if (!options.server) {
    server.setRequestHandler('tools/list', async (request) => {
      const cursor = request.params?.cursor;
      state.cursors.push(cursor);
      if (options.list) return options.list(request, state);
      const offset = cursor === undefined ? 0 : Number(cursor);
      const size = options.pageSize ?? (state.definitions.length || 1);
      const tools = state.definitions.slice(offset, offset + size);
      return {
        tools,
        ...(offset + size < state.definitions.length ? { nextCursor: String(offset + size) } : {}),
      };
    });
    server.setRequestHandler('tools/call', async (request, context) => {
      state.calls.push(request.params);
      return options.call
        ? options.call(request, context, state)
        : textResult(String(request.params.arguments?.value ?? 'fixture'));
    });
  }
  server.onclose = () => {
    state.closed += 1;
  };
  server.onerror = () => {};
  let handle;
  if (options.legacy) await server.connect(peer);
  else handle = serveStdio(() => server, { transport: peer, onerror: () => {} });
  t.after(async () => {
    await manager.close();
    await handle?.close();
    await server.close();
    await peer.close();
  });
  const id = options.id ?? 'fixture';
  const f = { manager, transport, peer, server, state, id, handle };
  if (options.connect !== false) {
    f.summary = await manager.connectTransport({ id, label: options.label, transport });
  }
  return f;
}

const richTool = {
  name: 'native/inspect.v2',
  title: '原生工具定义',
  description: 'Preserves complete MCP metadata and JSON Schema constraints.',
  inputSchema: {
    type: 'object',
    $defs: { tag: { type: 'string', minLength: 2, pattern: '^[a-z]+$' } },
    properties: {
      tags: { type: 'array', items: { $ref: '#/$defs/tag' }, minItems: 1, uniqueItems: true },
      target: { oneOf: [{ const: 'local' }, { type: 'integer', minimum: 1 }] },
    },
    required: ['tags', 'target'],
    additionalProperties: false,
    'x-fixture-schema': { kept: true },
  },
  outputSchema: {
    type: 'object',
    properties: { value: { type: 'integer', minimum: 0 } },
    required: ['value'],
    additionalProperties: false,
  },
  annotations: {
    title: '只读检查',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  icons: [{ src: 'data:image/png;base64,AA==', mimeType: 'image/png', sizes: ['16x16'] }],
  _meta: { 'fixture/native': { nested: [1, true, 'metadata'] } },
};

test('MCP: constructor/config errors contain no supplied env or headers', async () => {
  for (const options of [
    { timeoutMs: 0 },
    { timeoutMs: 2147483648 },
    { maxConnections: -1 },
    { maxTools: 1.5 },
  ]) {
    assert.throws(() => new McpConnections(options), appCode('MCP_INVALID_CONFIG'));
  }
  const manager = new McpConnections();
  for (const transport of [
    { type: 'shell', command: 'fixture-secret' },
    { type: 'stdio', command: '', env: { SECRET: 'fixture-secret' } },
    { type: 'stdio', command: 'fixture', args: [1], env: { SECRET: 'fixture-secret' } },
    { type: 'stdio', command: 'fixture', env: { SECRET: 1 } },
    { type: 'streamable-http', url: 'file:///fixture-secret' },
    { type: 'streamable-http', url: 'https://user:fixture-secret@example.invalid/mcp' },
    { type: 'streamable-http', url: 'https://example.invalid/mcp', headers: { x: 1 } },
    {
      type: 'streamable-http',
      url: 'https://example.invalid/mcp',
      headers: { Authorization: 'fixture-secret\ninvalid' },
    },
  ]) {
    await assert.rejects(manager.connect({ id: 'invalid', transport }), (error) => {
      assert.ok(appCode('MCP_INVALID_CONFIG')(error));
      assert.ok(!JSON.stringify(error).includes('fixture-secret'));
      assert.ok(!error.message.includes('fixture-secret'));
      return true;
    });
  }
  for (const id of ['', 'has space', 'id/part', '\u0000id', 'A'.repeat(129)]) {
    await assert.rejects(
      manager.connect({ id, transport: { type: 'stdio', command: 'never-started' } }),
      appCode('MCP_INVALID_CONFIG'),
    );
  }
  assert.deepEqual(manager.listConnections(), []);
  await manager.close();
});

test('MCP: native Tool schema, annotations, icons, metadata and extension fields survive pagination', async (t) => {
  const f = await memory(t, {
    tools: [emptyTool('first'), richTool],
    pageSize: 1,
    label: '本地夹具',
  });
  assert.deepEqual(f.state.cursors, [undefined, '1']);
  assert.deepEqual(f.summary, {
    id: 'fixture',
    label: '本地夹具',
    transport: 'custom',
    status: 'connected',
    toolCount: 2,
  });
  const tools = await f.manager.listTools();
  assert.deepEqual(tools[1], { connectionId: 'fixture', definition: richTool });
  tools[1].definition.inputSchema.required.push('consumer-mutation');
  assert.deepEqual((await f.manager.listTools())[1].definition, richTool);
  assert.deepEqual(f.state.cursors, [undefined, '1'], 'snapshot reads do not silently refetch');
});

test('MCP: complete official legacy Tool retains execution/taskSupport without host filtering', async (t) => {
  const definition = { ...richTool, execution: { taskSupport: 'forbidden' } };
  const f = await memory(t, { tools: [definition], legacy: true });
  assert.deepEqual((await f.manager.listTools())[0].definition, definition);
});

test('MCP: modern SDK codecs omit retired/unknown Tool roots without a host whitelist', async (t) => {
  const definition = {
    ...richTool,
    execution: { taskSupport: 'forbidden' },
    'x-fixture-tool-root': { wireOnly: true },
  };
  const f = await memory(t, { tools: [definition] });
  assert.ok(Object.hasOwn(f.state.definitions[0], 'execution'));
  assert.deepEqual((await f.manager.listTools())[0].definition, richTool);
});

test('MCP: input_required root extensions follow SDK codecs while native metadata survives', async (t) => {
  const native = {
    ...inputRequired({ requestState: 'opaque-fixture-state' }),
    'x-fixture-waiting-root': { wireOnly: true },
    _meta: { fixture: 'preserved' },
  };
  const f = await memory(t, { tools: [emptyTool('waiting-extension')], call: async () => native });
  const result = await f.manager.callTool({ connectionId: f.id, name: 'waiting-extension' });
  assert.equal(result.resultType, 'input_required');
  assert.equal(result.requestState, native.requestState);
  assert.equal(result['x-fixture-waiting-root'], undefined);
  assert.equal(result._meta.fixture, 'preserved');
  assert.equal(f.state.calls.length, 1);
});

test('MCP: calls retain original names and full native result instead of flattening to text', async (t) => {
  const expected = {
    content: [
      {
        type: 'text',
        text: 'native result',
        annotations: { audience: ['assistant'], priority: 0.7 },
      },
      { type: 'image', data: 'AA==', mimeType: 'image/png' },
      {
        type: 'resource_link',
        uri: 'fixture://document',
        name: 'document',
        mimeType: 'text/plain',
        description: 'fixture link',
      },
      { type: 'resource', resource: { uri: 'fixture://inline', text: 'inline document' } },
    ],
    structuredContent: { value: 7 },
    isError: false,
    _meta: { 'fixture/result': { original: true } },
    'x-fixture-result': { extension: [1, 2] },
  };
  const f = await memory(t, { tools: [richTool], call: async () => structuredClone(expected) });
  const args = { tags: ['native'], target: 'local' };
  const result = await f.manager.callTool({
    connectionId: f.id,
    name: richTool.name,
    arguments: args,
  });
  assert.equal(f.state.calls.length, 1);
  assert.deepEqual(f.state.calls[0], { name: richTool.name, arguments: args });
  for (const [key, value] of Object.entries(expected)) {
    if (key !== '_meta') assert.deepEqual(result[key], value, key);
  }
  assert.deepEqual(result._meta['fixture/result'], expected._meta['fixture/result']);
  assert.deepEqual(result._meta['io.modelcontextprotocol/serverInfo'], {
    name: 'm-aigent-memory-fixture',
    version: '1.0.0',
  });
  assert.equal(isInputRequiredResult(result), false);
});

test('MCP: official McpServer enforces native input schema constraints', async (t) => {
  const server = new McpServer({ name: 'schema-fixture', version: '1.0.0' });
  let invocations = 0;
  server.registerTool(
    'constrained',
    {
      inputSchema: z
        .object({
          code: z.string().regex(/^[A-Z]{2}$/),
          count: z.number().int().min(1).max(3),
          mode: z.enum(['one', 'two']),
          nested: z.object({ enabled: z.boolean() }).strict(),
        })
        .strict(),
      outputSchema: z.object({ count: z.number().int() }),
      annotations: { readOnlyHint: true, destructiveHint: false },
      _meta: { fixture: { schema: 'official' } },
    },
    async ({ count }) => {
      invocations += 1;
      return { content: [], structuredContent: { count } };
    },
  );
  const f = await memory(t, { server });
  const definition = (await f.manager.listTools())[0].definition;
  assert.equal(definition.inputSchema.additionalProperties, false);
  assert.equal(definition.inputSchema.properties.count.minimum, 1);
  assert.equal(definition.inputSchema.properties.code.pattern, '^[A-Z]{2}$');
  assert.deepEqual(definition._meta, { fixture: { schema: 'official' } });
  const valid = { code: 'AB', count: 2, mode: 'one', nested: { enabled: true } };
  for (const args of [
    { ...valid, code: 'lowercase' },
    { ...valid, count: 0 },
    { ...valid, mode: 'three' },
    { ...valid, extra: true },
    { ...valid, nested: { enabled: true, extra: true } },
  ]) {
    const result = await f.manager.callTool({
      connectionId: f.id,
      name: 'constrained',
      arguments: args,
    });
    assert.equal(result.isError, true);
  }
  assert.equal(invocations, 0, 'invalid input never reaches the actual handler');
  const validResult = await f.manager.callTool({
    connectionId: f.id,
    name: 'constrained',
    arguments: valid,
  });
  assert.deepEqual(validResult.structuredContent, { count: 2 });
  assert.equal(invocations, 1);
});

test('MCP: isError results stay results; SDK protocol exceptions stay typed and are not replayed', async (t) => {
  const f = await memory(t, {
    tools: [emptyTool('tool-error'), emptyTool('protocol-error')],
    call: async ({ params }) => {
      if (params.name === 'protocol-error') {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'fixture protocol error', {
          fixture: 'details',
        });
      }
      return {
        content: [{ type: 'text', text: 'fixture tool failure' }],
        isError: true,
        _meta: { 'fixture/error': true },
        'x-fixture-error': [1, 2],
      };
    },
  });
  const result = await f.manager.callTool({
    connectionId: f.id,
    name: 'tool-error',
    arguments: {},
  });
  assert.equal(result.isError, true);
  assert.equal(result._meta['fixture/error'], true);
  assert.deepEqual(result['x-fixture-error'], [1, 2]);
  await assert.rejects(
    f.manager.callTool({ connectionId: f.id, name: 'protocol-error', arguments: {} }),
    (error) => {
      assert.ok(protocolCode(ProtocolErrorCode.InvalidParams)(error));
      assert.deepEqual(error.data, { fixture: 'details' });
      return true;
    },
  );
  assert.deepEqual(
    f.state.calls.map((call) => call.name),
    ['tool-error', 'protocol-error'],
  );
});

test('MCP: SDK validates complete structured output, including definitions on later pages', async (t) => {
  const f = await memory(t, {
    tools: [emptyTool('first'), richTool],
    pageSize: 1,
    call: async ({ params }) => {
      if (params.arguments?.kind === 'missing') return textResult('no structure');
      return { content: [], structuredContent: { value: 'not-an-integer' } };
    },
  });
  await assert.rejects(
    f.manager.callTool({ connectionId: f.id, name: richTool.name, arguments: { kind: 'invalid' } }),
    protocolCode(ProtocolErrorCode.InvalidParams),
  );
  await assert.rejects(
    f.manager.callTool({ connectionId: f.id, name: richTool.name, arguments: { kind: 'missing' } }),
    protocolCode(ProtocolErrorCode.InvalidRequest),
  );
  assert.equal(f.state.calls.length, 2);
});

test('MCP: tool-level errors are not falsely rejected by the SDK output validator', async (t) => {
  const f = await memory(t, {
    tools: [richTool],
    call: async () => ({
      isError: true,
      content: [{ type: 'text', text: 'fixture failure' }],
      structuredContent: { deliberately: 'not the success shape' },
    }),
  });
  assert.equal(
    (await f.manager.callTool({ connectionId: f.id, name: richTool.name })).isError,
    true,
  );
});

test('MCP: modern native non-object structuredContent stays non-object and validates', async (t) => {
  const tool = {
    ...emptyTool('array-output'),
    outputSchema: { type: 'array', items: { type: 'integer' }, minItems: 1 },
  };
  const f = await memory(t, {
    tools: [tool],
    call: async () => ({ content: [], structuredContent: [1, 2, 3] }),
  });
  const result = await f.manager.callTool({ connectionId: f.id, name: 'array-output' });
  assert.deepEqual(result.structuredContent, [1, 2, 3]);
  assert.equal(isInputRequiredResult(result), false);
});

test('MCP: multiple connections retain same tool names without aliases or cross-routing', async (t) => {
  const manager = new McpConnections({ timeoutMs: 1500 });
  await memory(t, { manager, id: 'a', call: async () => textResult('server a') });
  await memory(t, { manager, id: 'b', call: async () => textResult('server b') });
  assert.deepEqual(
    (await manager.listTools()).map(({ connectionId, definition }) => [
      connectionId,
      definition.name,
    ]),
    [
      ['a', 'echo'],
      ['b', 'echo'],
    ],
  );
  assert.equal((await manager.listTools({ connectionId: 'b' })).length, 1);
  assert.equal(
    (await manager.callTool({ connectionId: 'a', name: 'echo' })).content[0].text,
    'server a',
  );
  assert.equal(
    (await manager.callTool({ connectionId: 'b', name: 'echo' })).content[0].text,
    'server b',
  );
});

test('MCP: duplicate ids and maxConnections preserve existing connection ownership', async (t) => {
  const manager = new McpConnections({ maxConnections: 1, timeoutMs: 1500 });
  const original = await memory(t, { manager, id: 'original' });
  const [incoming, peer] = InMemoryTransport.createLinkedPair();
  t.after(() => Promise.all([incoming.close(), peer.close()]));
  await assert.rejects(
    manager.connectTransport({ id: 'original', transport: incoming }),
    appCode('MCP_CONNECTION_EXISTS'),
  );
  await assert.rejects(
    manager.connectTransport({ id: 'other', transport: incoming }),
    appCode('MCP_CONNECTION_LIMIT'),
  );
  assert.equal(manager.listConnections().length, 1);
  await manager.callTool({ connectionId: original.id, name: 'echo' });
  assert.equal(original.state.calls.length, 1);
});

test('MCP: pool-wide maxTools fails discovery atomically and cleans rejected connection', async (t) => {
  const manager = new McpConnections({ maxTools: 2, timeoutMs: 1500 });
  await memory(t, { manager, id: 'first', tools: [emptyTool('one')] });
  const second = await memory(t, {
    manager,
    id: 'second',
    tools: [emptyTool('two'), emptyTool('three')],
    connect: false,
  });
  await assert.rejects(
    manager.connectTransport({ id: second.id, transport: second.transport }),
    appCode('MCP_TOOL_LIMIT'),
  );
  assert.ok(second.state.closed >= 1);
  assert.deepEqual(
    manager.listConnections().map((connection) => connection.id),
    ['first'],
  );
  assert.deepEqual(
    (await manager.listTools()).map((tool) => tool.definition.name),
    ['one'],
  );
});

test('MCP: SDK pagination cap rejects endless pages without publishing partial tools', async (t) => {
  const f = await memory(t, {
    connect: false,
    list: async (_request, state) => ({
      tools: [emptyTool(`page-${state.cursors.length}`)],
      nextCursor: String(state.cursors.length),
    }),
  });
  await assert.rejects(
    f.manager.connectTransport({ id: f.id, transport: f.transport }),
    sdkCode(SdkErrorCode.ListPaginationExceeded),
  );
  assert.equal(f.state.cursors.length, 64);
  assert.deepEqual(f.manager.listConnections(), []);
  assert.deepEqual(await f.manager.listTools(), []);
  assert.ok(f.state.closed >= 1);
});

test('MCP: explicit refresh replaces definitions and bypasses remote TTL cache', async (t) => {
  const f = await memory(t, {
    list: async (_request, state) => ({
      tools: state.definitions,
      ttlMs: 600000,
      cacheScope: 'public',
    }),
  });
  f.state.definitions = [{ ...emptyTool('replacement'), _meta: { revision: 2 } }];
  const refreshed = await f.manager.refresh(f.id);
  assert.deepEqual(refreshed, [
    { connectionId: f.id, definition: { ...emptyTool('replacement'), _meta: { revision: 2 } } },
  ]);
  assert.equal(f.state.cursors.length, 2);
});

test('MCP: advertised native tool-list notifications unload stale definitions and auto-refresh', async (t) => {
  const gate = deferred();
  const refreshStarted = deferred();
  let refreshing = false;
  const f = await memory(t, {
    list: async (_request, state) => {
      if (refreshing) {
        refreshStarted.resolve();
        await gate.promise;
      }
      return { tools: state.definitions };
    },
  });
  f.state.definitions = [emptyTool('updated')];
  refreshing = true;
  await f.server.sendToolListChanged();
  await refreshStarted.promise;
  assert.equal(f.manager.listConnections()[0].toolCount, 0, 'old tool is already unloaded');
  gate.resolve();
  const tools = await f.manager.listTools();
  assert.deepEqual(
    tools.map((tool) => tool.definition.name),
    ['updated'],
  );
  assert.equal(f.state.cursors.length, 2);
});

test('MCP: notifications arriving during refresh prevent stale snapshots from being committed', async (t) => {
  const gate = deferred();
  const started = deferred();
  let pause = false;
  const f = await memory(t, {
    list: async (_request, state) => {
      const tools = structuredClone(state.definitions);
      if (pause) {
        pause = false;
        started.resolve();
        await gate.promise;
      }
      return { tools };
    },
  });
  pause = true;
  const refreshing = f.manager.refresh(f.id);
  await started.promise;
  f.state.definitions = [emptyTool('new-generation')];
  await f.server.sendToolListChanged();
  gate.resolve();
  const tools = await refreshing;
  assert.deepEqual(
    tools.map((tool) => tool.definition.name),
    ['new-generation'],
  );
  assert.equal(f.state.cursors.length, 3);
});

test('MCP: failed refresh unloads tools and only stores static credential-free diagnostics', async (t) => {
  let fail = false;
  const f = await memory(t, {
    list: async (_request, state) => {
      if (fail)
        throw new ProtocolError(ProtocolErrorCode.InternalError, 'fixture-secret header env');
      return { tools: state.definitions };
    },
  });
  fail = true;
  await assert.rejects(f.manager.refresh(f.id), protocolCode(ProtocolErrorCode.InternalError));
  const summary = f.manager.listConnections()[0];
  assert.equal(summary.toolCount, 0);
  assert.deepEqual(summary.diagnostic, {
    code: 'MCP_TOOLS_REFRESH_FAILED',
    message: 'MCP 工具目录刷新失败。',
  });
  assert.ok(!JSON.stringify(summary).includes('fixture-secret'));
  fail = false;
  assert.equal(
    (await f.manager.listTools()).length,
    1,
    'dirty catalog can recover on next request',
  );
});

test('MCP: remote connection closure unloads tools; disconnect/close are idempotent', async (t) => {
  const f = await memory(t);
  await f.peer.close();
  assert.deepEqual(await f.manager.listTools(), []);
  assert.deepEqual(f.manager.listConnections()[0], {
    id: f.id,
    transport: 'custom',
    status: 'disconnected',
    toolCount: 0,
    diagnostic: { code: 'MCP_CONNECTION_CLOSED', message: 'MCP 连接已断开。' },
  });
  await assert.rejects(
    f.manager.callTool({ connectionId: f.id, name: 'echo' }),
    appCode('MCP_CONNECTION_UNAVAILABLE'),
  );
  await Promise.all([f.manager.disconnect(f.id), f.manager.disconnect(f.id)]);
  await f.manager.disconnect('unknown');
  await Promise.all([f.manager.close(), f.manager.close()]);
  assert.deepEqual(f.manager.listConnections(), []);
  await assert.rejects(
    f.manager.connectTransport({ id: 'again', transport: f.transport }),
    appCode('MCP_CLIENT_CLOSED'),
  );
});

test('MCP: failed transport start preserves original error and closes the owned transport', async () => {
  const manager = new McpConnections({ timeoutMs: 200 });
  const original = new Error('fixture transport failed');
  let closes = 0;
  const transport = {
    async start() {
      throw original;
    },
    async send() {},
    async close() {
      closes += 1;
      this.onclose?.();
    },
  };
  await assert.rejects(
    manager.connectTransport({ id: 'bad', transport }),
    (error) => error === original,
  );
  assert.ok(closes >= 1);
  assert.deepEqual(manager.listConnections(), []);
  await manager.close();
});

test('MCP: failed discovery preserves SDK ProtocolError and closes both client/server sides', async (t) => {
  const f = await memory(t, {
    connect: false,
    list: async () => {
      throw new ProtocolError(ProtocolErrorCode.InternalError, 'discovery fixture error');
    },
  });
  await assert.rejects(
    f.manager.connectTransport({ id: f.id, transport: f.transport }),
    protocolCode(ProtocolErrorCode.InternalError),
  );
  assert.ok(f.state.closed >= 1);
  assert.deepEqual(f.manager.listConnections(), []);
});

test('MCP: context signal reaches the SDK and cancels exactly one actual call', async (t) => {
  const entered = deferred();
  const f = await memory(t, {
    legacy: true,
    call: async (_request, context) => {
      entered.resolve();
      await new Promise((resolve) =>
        context.mcpReq.signal.addEventListener('abort', resolve, { once: true }),
      );
      return textResult('cancelled fixture');
    },
  });
  const abort = new AbortController();
  const result = f.manager.callTool({ connectionId: f.id, name: 'echo' }, { signal: abort.signal });
  // SDK 2.4.0 reports abort as SdkError(RequestTimeout), despite its API prose.
  const rejected = assert.rejects(result, (error) => {
    assert.ok(sdkCode(SdkErrorCode.RequestTimeout)(error));
    assert.match(error.message, /AbortError/);
    return true;
  });
  await entered.promise;
  abort.abort();
  await rejected;
  assert.equal(f.state.calls.length, 1);
});

test('MCP: context timeoutMs overrides pool timeout without wrapping the SDK timeout error', async (t) => {
  const f = await memory(t, {
    legacy: true,
    call: async (_request, context) => {
      await new Promise((resolve) =>
        context.mcpReq.signal.addEventListener('abort', resolve, { once: true }),
      );
      return textResult('timed-out fixture');
    },
  });
  const started = Date.now();
  await assert.rejects(
    f.manager.callTool({ connectionId: f.id, name: 'echo' }, { timeoutMs: 25 }),
    sdkCode(SdkErrorCode.RequestTimeout),
  );
  assert.ok(Date.now() - started < 1000, 'uses the per-call timeout, not the pool timeout');
  assert.equal(f.state.calls.length, 1);
});

test('MCP: close during handshake cleans a connection still being established', async (t) => {
  const manager = new McpConnections({ timeoutMs: 200 });
  const [transport, peer] = InMemoryTransport.createLinkedPair();
  t.after(() => peer.close());
  const opening = manager.connectTransport({ id: 'opening', transport });
  const rejected = assert.rejects(opening);
  const closing = manager.close();
  await Promise.all([rejected, closing]);
  assert.deepEqual(manager.listConnections(), []);
});

test('MCP: modern input_required is preserved as a waiting branch with no success content or replay', async (t) => {
  const f = await memory(t, {
    tools: [emptyTool('waiting')],
    call: async () => ({
      ...inputRequired({ requestState: 'opaque-fixture-state' }),
      _meta: { 'fixture/waiting': true },
    }),
  });
  const result = await f.manager.callTool({ connectionId: f.id, name: 'waiting' });
  assert.ok(isInputRequiredResult(result));
  assert.equal(result.resultType, 'input_required');
  assert.equal(result.requestState, 'opaque-fixture-state');
  assert.equal(result.content, undefined);
  assert.equal(result.isError, undefined);
  assert.equal(result._meta['fixture/waiting'], true);
  assert.equal(f.state.calls.length, 1);
});

test('MCP: SDK 2.4.0 outputSchema + input_required boundary stays typed and never replays', async (t) => {
  const f = await memory(t, {
    tools: [richTool],
    call: async () => inputRequired({ requestState: 'opaque-fixture-state' }),
  });
  await assert.rejects(
    f.manager.callTool({ connectionId: f.id, name: richTool.name }),
    protocolCode(ProtocolErrorCode.InvalidRequest),
  );
  assert.equal(
    f.state.calls.length,
    1,
    'no retry or SDK monkey patch to work around this upstream boundary',
  );
});

test('MCP: malformed native outputSchema retains SDK compile error and never dispatches', async (t) => {
  const f = await memory(t, {
    tools: [
      {
        ...emptyTool('invalid-schema'),
        outputSchema: { type: 'fixture-invalid-json-schema-type' },
      },
    ],
  });
  await assert.rejects(
    f.manager.callTool({ connectionId: f.id, name: 'invalid-schema' }),
    protocolCode(ProtocolErrorCode.InvalidParams),
  );
  assert.equal(f.state.calls.length, 0);
});

test('MCP: duplicate id is reserved during handshake, not just after discovery', async (t) => {
  const manager = new McpConnections({ timeoutMs: 200 });
  const [transport, peer] = InMemoryTransport.createLinkedPair();
  const [other, otherPeer] = InMemoryTransport.createLinkedPair();
  t.after(() => Promise.all([peer.close(), other.close(), otherPeer.close()]));
  const opening = manager.connectTransport({ id: 'pending', transport });
  const rejected = assert.rejects(opening);
  await assert.rejects(
    manager.connectTransport({ id: 'pending', transport: other }),
    appCode('MCP_CONNECTION_EXISTS'),
  );
  await manager.disconnect('pending');
  await rejected;
  assert.deepEqual(manager.listConnections(), []);
  await manager.close();
});

test('MCP: failed handshake times out, cleans resources, and releases its id for retry', async (t) => {
  const manager = new McpConnections({ timeoutMs: 25 });
  const [transport, peer] = InMemoryTransport.createLinkedPair();
  let closes = 0;
  peer.onclose = () => {
    closes += 1;
  };
  t.after(() => peer.close());
  await assert.rejects(
    manager.connectTransport({ id: 'retry', transport }),
    (error) => error instanceof SdkError,
  );
  assert.deepEqual(manager.listConnections(), []);
  assert.ok(closes >= 1);
  await memory(t, { manager, id: 'retry' });
  assert.equal(manager.listConnections()[0].status, 'connected');
});

test('MCP: late transport start after close is still cleaned up', async (t) => {
  const manager = new McpConnections({ timeoutMs: 200 });
  const [transport, peer] = InMemoryTransport.createLinkedPair();
  const entered = deferred();
  const gate = deferred();
  const originalStart = transport.start.bind(transport);
  transport.start = async () => {
    entered.resolve();
    await gate.promise;
    await originalStart();
  };
  t.after(() => peer.close());
  const opening = manager.connectTransport({ id: 'late-start', transport });
  const rejected = assert.rejects(opening);
  await entered.promise;
  const closing = manager.close();
  gate.resolve();
  await Promise.all([closing, rejected]);
  assert.deepEqual(manager.listConnections(), []);
  await assert.rejects(peer.send({ jsonrpc: '2.0', method: 'fixture/after-close' }));
});

test('MCP: actual stdio connection inherits no arbitrary parent env and fully reaps its child', async (t) => {
  const manager = new McpConnections({ timeoutMs: 2500 });
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-mcp-'));
  const key = 'M_AIGENT_MCP_PARENT_ONLY_FIXTURE';
  const previous = process.env[key];
  process.env[key] = 'fixture-parent-only-env';
  t.after(async () => {
    await manager.close();
    await rm(temporary, { recursive: true, force: true });
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  const summary = await manager.connect({
    id: 'stdio',
    label: '隔离 stdio 夹具',
    transport: {
      type: 'stdio',
      command: process.execPath,
      args: [fileURLToPath(new URL('./fixtures/mcp-stdio.mjs', import.meta.url))],
      cwd: temporary,
      env: { M_AIGENT_MCP_EXPLICIT_FIXTURE: 'fixture-explicit-env' },
    },
  });
  assert.equal(summary.transport, 'stdio');
  assert.ok(!JSON.stringify(manager.listConnections()).includes('fixture-explicit-env'));
  assert.ok(!JSON.stringify(manager.listConnections()).includes(process.execPath));
  const result = await manager.callTool({ connectionId: 'stdio', name: 'environment' });
  assert.equal(result.structuredContent.parentOnlyPresent, false);
  assert.equal(result.structuredContent.explicitPresent, true);
  // Android aliases the app cache dir: os.tmpdir() here is
  // /data/user/0/<pkg>/cache while the child's getcwd() resolves
  // the symlink to /data/data/<pkg>/cache (3.7.7 gate failure).
  // Same directory, two names — compare canonical paths.
  assert.equal(
    await realpath(result.structuredContent.cwd),
    await realpath(temporary),
  );
  const pid = result.structuredContent.pid;
  assert.ok(Number.isInteger(pid));
  await manager.disconnect('stdio');
  assert.throws(
    () => process.kill(pid, 0),
    (error) => error.code === 'ESRCH',
  );
  assert.deepEqual(manager.listConnections(), []);
});

test('MCP: actual stdio spawn failure keeps transport error class and leaves no connection', async () => {
  const manager = new McpConnections({ timeoutMs: 250 });
  await assert.rejects(
    manager.connect({
      id: 'missing-command',
      transport: { type: 'stdio', command: '/m-aigent-fixture-command-does-not-exist' },
    }),
    (error) => error.code === 'ENOENT' && !(error instanceof AppError),
  );
  assert.deepEqual(manager.listConnections(), []);
  await manager.close();
});

test('MCP: official Streamable HTTP client interoperates with official server on a temporary local port', async (t) => {
  const received = [];
  const handler = createMcpHandler(() => {
    const server = new Server(
      { name: 'http-fixture', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler('tools/list', async () => ({ tools: [richTool] }));
    server.setRequestHandler('tools/call', async () => ({
      content: [],
      structuredContent: { value: 42 },
    }));
    return server;
  });
  const app = http.createServer(async (req, res) => {
    try {
      received.push(req.headers.authorization);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const request = new Request(`http://127.0.0.1${req.url}`, {
        method: req.method,
        headers: req.headers,
        ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
      });
      const response = await handler.fetch(request);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) Readable.fromWeb(response.body).pipe(res);
      else res.end();
    } catch (error) {
      res.writeHead(500).end(error.name);
    }
  });
  const manager = new McpConnections({ timeoutMs: 2000 });
  t.after(async () => {
    await manager.close();
    await handler.close();
    app.closeAllConnections();
    await new Promise((resolve) => app.close(resolve));
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${app.address().port}/mcp`;
  await manager.connect({
    id: 'http',
    transport: {
      type: 'streamable-http',
      url,
      headers: { Authorization: 'Bearer fixture-http-secret' },
    },
  });
  const tools = await manager.listTools({ connectionId: 'http' });
  assert.deepEqual(tools[0].definition, richTool);
  const result = await manager.callTool({
    connectionId: 'http',
    name: richTool.name,
    arguments: {},
  });
  assert.deepEqual(result.structuredContent, { value: 42 });
  assert.equal(isInputRequiredResult(result), false);
  assert.ok(received.length >= 3);
  assert.ok(received.every((value) => value === 'Bearer fixture-http-secret'));
  const summary = JSON.stringify(manager.listConnections());
  assert.ok(!summary.includes('fixture-http-secret'));
  assert.ok(!summary.includes('Authorization'));
  assert.ok(!summary.includes(url));
});

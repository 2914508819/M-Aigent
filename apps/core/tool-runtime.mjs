import { AppError } from '../server/errors.mjs';
import { compileSchema, fields, fingerprint, freeze, identifier, snapshot } from './validation.mjs';

// Declared long tools (connector test gate, local update
// install) carry their own budget up to this ceiling; the
// default response budget stays 120s. Pre-3.7.6 every numeric
// budget was capped at 120s in the agent loop and rejected
// above it here, so a 600s test gate always outlived its tool
// call and its result landed detached with the output lost.
export const MAX_TOOL_TIMEOUT_MS = 2_100_000;

function reference(value) {
  if (value?.kind === 'builtin') {
    fields(value, ['kind', 'toolId'], '自带工具引用');
    return { kind: 'builtin', toolId: identifier(value.toolId, 'toolId') };
  }
  if (value?.kind === 'mcp') {
    fields(value, ['kind', 'connectionId', 'remoteName'], 'MCP 工具引用');
    if (typeof value.remoteName !== 'string' || !value.remoteName || value.remoteName.length > 512)
      throw new AppError(400, 'INVALID_CAPABILITY_REQUEST', 'MCP 工具引用缺少原始工具名。');
    return {
      kind: 'mcp',
      connectionId: identifier(value.connectionId, 'connectionId'),
      remoteName: value.remoteName,
    };
  }
  throw new AppError(400, 'INVALID_TOOL_REFERENCE', '当前仅接受已注册的 builtin 或 mcp 工具引用。');
}

/** Model-independent dispatch. The existing chat storage receipt never invokes this runtime. */
export class ToolRuntime {
  constructor({
    bridges,
    mcp,
    journal,
    resolveContext,
    timeoutMs = 30_000,
    maxActive = 16,
    maxCachedResults = 128,
  }) {
    if (
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > 120_000 ||
      !Number.isSafeInteger(maxActive) ||
      maxActive < 1 ||
      !Number.isSafeInteger(maxCachedResults) ||
      maxCachedResults < 0
    )
      throw new AppError(500, 'INVALID_TOOL_RUNTIME_CONFIG', '工具超时、并发与缓存容量配置无效。');
    this.bridges = bridges;
    this.mcp = mcp;
    this.journal = journal;
    this.resolveContext = resolveContext;
    this.timeoutMs = timeoutMs;
    this.maxActive = maxActive;
    this.maxCachedResults = maxCachedResults;
    this.builtins = new Map();
    this.active = new Map();
    this.inFlight = new Map();
    this.results = new Map();
    this.closed = false;
  }

  registerBuiltin(definition) {
    if (this.closed) throw new AppError(503, 'TOOL_RUNTIME_CLOSED', '工具运行时已关闭。');
    const { execute, ...publicDefinition } = definition;
    const schema = freeze(snapshot(publicDefinition));
    identifier(schema.id, 'tool.id');
    identifier(schema.name, 'tool.name');
    if (typeof execute !== 'function' || typeof schema.description !== 'string')
      throw new AppError(500, 'INVALID_TOOL_DEFINITION', '工具需声明用途与执行入口。');
    if (
      this.builtins.has(schema.id) ||
      [...this.builtins.values()].some((entry) => entry.schema.name === schema.name)
    )
      throw new AppError(409, 'TOOL_CONFLICT', '自带工具 ID 或模型名称重复。');
    const entry = {
      schema,
      execute,
      input: compileSchema(schema.inputSchema),
      output: schema.outputSchema ? compileSchema(schema.outputSchema) : undefined,
    };
    this.builtins.set(schema.id, entry);
    return () => {
      if (this.builtins.get(schema.id) === entry) this.builtins.delete(schema.id);
    };
  }

  async listTools() {
    if (this.closed) throw new AppError(503, 'TOOL_RUNTIME_CLOSED', '工具运行时已关闭。');
    const builtin = [...this.builtins.values()].map(({ schema }) => ({
      reference: { kind: 'builtin', toolId: schema.id },
      definition: snapshot(schema),
    }));
    const mcp = (await this.mcp.listTools()).map(({ connectionId, definition }) => ({
      reference: { kind: 'mcp', connectionId, remoteName: definition.name },
      // Keep the native definition separate from host identity and dispatch metadata.
      definition,
    }));
    return [...builtin, ...mcp];
  }

  async invoke(payload) {
    if (this.closed) throw new AppError(503, 'TOOL_RUNTIME_CLOSED', '工具运行时已关闭。');
    fields(
      payload,
      ['callId', 'conversationId', 'tool', 'arguments', 'timeoutMs', 'onProgress'],
      '工具调用',
    );
    if (payload.onProgress !== undefined && typeof payload.onProgress !== 'function')
      throw new AppError(400, 'INVALID_TOOL_PROGRESS', 'onProgress 应为函数。');
    const callId = identifier(payload.callId, 'callId');
    const conversationId = identifier(payload.conversationId, 'conversationId');
    const tool = reference(payload.tool);
    const args = freeze(snapshot(payload.arguments));
    // timeoutMs: null means uncapped (blocking tools like host
    // ask); numbers stay within the declared-long-tool ceiling.
    const timeoutMs = payload.timeoutMs === undefined ? this.timeoutMs : payload.timeoutMs;
    if (
      timeoutMs !== null &&
      (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TOOL_TIMEOUT_MS)
    )
      throw new AppError(
        400,
        'INVALID_TOOL_TIMEOUT',
        `工具超时请填写 1–${MAX_TOOL_TIMEOUT_MS} 毫秒，或 null 表示不设上限。`,
      );
    const context = await this.resolveContext(conversationId);
    if (this.closed) throw new AppError(503, 'TOOL_RUNTIME_CLOSED', '工具运行时已关闭。');
    const hash = fingerprint({
      conversationId,
      projectId: context.projectId,
      tool,
      arguments: args,
      timeoutMs,
    });
    // A durable claim survives response loss and process restarts. Existing calls never dispatch again.
    const claimInput = {
      callId,
      sessionId: conversationId,
      projectId: context.projectId,
      fingerprint: hash,
      source: tool.kind,
      name: tool.kind === 'builtin' ? tool.toolId : `${tool.connectionId}/${tool.remoteName}`,
    };
    let existing;
    try {
      existing = this.journal.get(callId);
    } catch (error) {
      if (error.code !== 'TOOL_CALL_NOT_FOUND') throw error;
    }
    if (existing) {
      this.journal.claim(claimInput);
      const active = this.active.get(callId);
      if (active) await active.promise;
      return { ...this._view(callId), replayed: true };
    }
    if (this.inFlight.size >= this.maxActive || this.active.size >= this.maxActive)
      throw new AppError(503, 'TOOL_RUNTIME_BUSY', '同时进行的工具调用已达上限。');
    // Claim and register cancellation before asynchronous discovery. No await in this reservation window.
    const claim = this.journal.claim(claimInput);
    if (!claim.created) return { ...this._view(callId), replayed: true };
    const controller = new AbortController();
    const entry = { controller, promise: null, dispatched: false };
    this.active.set(callId, entry);
    entry.promise = this._run({ callId, tool, args, timeoutMs, context, controller, entry, onProgress: payload.onProgress });
    try {
      await entry.promise;
      return { ...this._view(callId), replayed: false };
    } finally {
      if (this.active.get(callId) === entry) this.active.delete(callId);
    }
  }

  async _prepare(tool, args) {
    if (tool.kind === 'builtin') {
      const entry = this.builtins.get(tool.toolId);
      if (!entry) throw new AppError(404, 'TOOL_NOT_FOUND', '自带工具未注册或已卸载。');
      entry.input(args);
      return entry;
    }
    const tools = await this.mcp.listTools({ connectionId: tool.connectionId });
    const entry = tools.find((item) => item.definition.name === tool.remoteName);
    if (!entry) throw new AppError(404, 'TOOL_NOT_FOUND', '该 MCP 连接当前没有此工具。');
    // The official SDK/server owns native MCP schema handling, not the first-party schema DSL.
    return entry;
  }

  _aborted({ controller, entry }) {
    return {
      state: entry.dispatched ? 'outcome_unknown' : 'cancelled',
      error: {
        code: controller.signal.reason?.code ?? 'CANCEL_REQUESTED',
        message: entry.dispatched
          ? '已请求停止；已分发的操作是否完成须核对原调用，不自动重放。'
          : '调用在分发前已停止，工具尚未执行。',
      },
    };
  }

  async _execute(input) {
    const { callId, tool, args, context, prepared, controller, timeoutMs, entry } = input;
    const executionContext = {
      ...context,
      callId,
      signal: controller.signal,
      timeoutMs,
      // Live progress for long tools (test gate heartbeat);
      // best-effort, never throws into the tool.
      reportProgress: (text) => {
        try {
          input.onProgress?.({ callId, text: String(text ?? '').slice(0, 300) });
        } catch { /* progress is visibility only */ }
      },
    };
    if (controller.signal.aborted || this.closed) return this._aborted(input);
    // Recheck visibility before invoking the captured implementation.
    if (tool.kind === 'builtin' && this.builtins.get(tool.toolId) !== prepared)
      throw new AppError(404, 'TOOL_NOT_FOUND', '工具在分发前已卸载或替换。');
    // A running-state persistence error must stop dispatch, not become an untracked side effect.
    this.journal.update(callId, { state: 'running' });
    entry.dispatched = true;
    if (tool.kind === 'mcp') {
      const native = snapshot(
        await this.mcp.callTool(
          { connectionId: tool.connectionId, name: tool.remoteName, arguments: args },
          executionContext,
        ),
      );
      return {
        state:
          native.resultType === 'input_required'
            ? 'waiting_input'
            : native.isError === true
              ? 'failed'
              : 'succeeded',
        result: { kind: 'mcp', value: native },
        ...(native.isError === true
          ? {
              error: {
                code: 'MCP_TOOL_ERROR',
                message: 'MCP 服务返回了工具错误，原生内容保留在结果中。',
              },
            }
          : {}),
      };
    }
    const value = snapshot(await prepared.execute(args, executionContext));
    prepared.output?.(value, 'INVALID_TOOL_OUTPUT');
    if (prepared.schema.bridge) {
      return {
        state: value.state,
        result: { kind: 'bridge', value },
        ...(value.error ? { error: value.error } : {}),
      };
    }
    return { state: 'succeeded', result: { kind: 'builtin', value } };
  }

  async _run(input) {
    const { callId, tool, controller, timeoutMs, entry } = input;
    let timeout;
    let removeListener;
    const aborted = new Promise((resolve) => {
      const listener = () => resolve({ outcome: this._aborted(input) });
      controller.signal.addEventListener('abort', listener, { once: true });
      removeListener = () => controller.signal.removeEventListener('abort', listener);
      // The timeout includes discovery/validation, not just the final invocation.
      timeout =
        timeoutMs === null
          ? null
          : setTimeout(() => controller.abort({ code: 'TOOL_TIMEOUT' }), timeoutMs);
    });
    const executed = Promise.resolve()
      .then(async () => {
        if (controller.signal.aborted || this.closed) return { outcome: this._aborted(input) };
        input.prepared = await this._prepare(tool, input.args);
        if (controller.signal.aborted || this.closed) return { outcome: this._aborted(input) };
        return { outcome: await this._execute(input) };
      })
      .catch((error) => {
        if (controller.signal.aborted && !entry.dispatched)
          return { outcome: this._aborted(input) };
        return {
          outcome: {
            state:
              entry.dispatched &&
              (tool.kind === 'mcp' || input.prepared?.schema.sideEffects !== 'none') &&
              // A tool may report a failure it knows had no side effect
              // (e.g. path confinement rejected before touching disk).
              error?.details?.knownFailure !== true
                ? 'outcome_unknown'
                : 'failed',
            error: {
              code:
                error instanceof AppError
                  ? error.code
                  : tool.kind === 'mcp'
                    ? 'MCP_CALL_FAILED'
                    : 'TOOL_EXECUTION_FAILED',
              message:
                error instanceof AppError
                  ? error.message
                  : tool.kind === 'mcp'
                    ? 'MCP 调用未取得确认结果；原调用不会自动重放。'
                    : '工具未取得有效结果。',
              category: tool.kind === 'mcp' ? 'mcp_protocol_or_transport' : 'tool',
            },
          },
          // Keep established HTTP validation/not-found errors for the first, undispatched request.
          ...(!entry.dispatched
            ? {
                preflightError:
                  error instanceof AppError
                    ? error
                    : new AppError(
                        502,
                        'TOOL_PREPARATION_FAILED',
                        '工具分发前的能力发现或校验失败。',
                        {},
                        { cause: error },
                      ),
              }
            : {}),
        };
      });
    const pending = { controller, promise: executed };
    this.inFlight.set(callId, pending);
    void executed.then(() => {
      if (this.inFlight.get(callId) === pending) this.inFlight.delete(callId);
    });
    try {
      const completed = await Promise.race([executed, aborted]);
      // Keep observing actual work even if the response deadline expired. Never replay it.
      if (controller.signal.aborted) {
        void executed
          .then((late) => {
            if (!this.closed) this._commit(callId, late.outcome);
          })
          .catch(() => {
            /* Persistent failure leaves the durable claim intact for restart reconciliation. */
          });
      }
      this._commit(callId, completed.outcome);
      if (completed.preflightError) throw completed.preflightError;
    } finally {
      if (timeout) clearTimeout(timeout);
      removeListener();
    }
  }

  _commit(callId, outcome) {
    const detached = freeze(snapshot(outcome));
    const nativeCode = detached.error?.code;
    const errorCode =
      typeof nativeCode === 'string' && /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/.test(nativeCode)
        ? nativeCode
        : detached.result?.kind === 'bridge'
          ? 'BRIDGE_TOOL_ERROR'
          : detached.result?.kind === 'mcp'
            ? 'MCP_TOOL_ERROR'
            : 'TOOL_EXECUTION_FAILED';
    this.journal.update(callId, {
      state: detached.state,
      ...(detached.error ? { errorCode } : {}),
      // Bounded error detail persisted with the call (3.7.6):
      // a gate failure landing after the conversation timed
      // out keeps its output tail instead of bare error_code.
      ...(detached.error?.message
        ? { detail: String(detached.error.message).slice(-4000) }
        : {}),
    });
    this.results.delete(callId);
    this.results.set(callId, detached);
    while (this.results.size > this.maxCachedResults)
      this.results.delete(this.results.keys().next().value);
  }

  _view(callId) {
    const record = this.journal.get(callId);
    const result = this.results.get(callId);
    return { ...record, resultAvailable: Boolean(result), ...(result ?? {}) };
  }

  async getCall(callId, conversationId) {
    identifier(callId, 'callId');
    identifier(conversationId, 'conversationId');
    await this.resolveContext(conversationId);
    const record = this.journal.get(callId);
    if (record.sessionId !== conversationId)
      throw new AppError(404, 'TOOL_CALL_NOT_FOUND', '此会话没有对应的工具调用。');
    return this._view(callId);
  }

  /**
   * Late-result delivery (3.7.6): resolves with the final view
   * once the dispatched work actually settles, even if the
   * response deadline already expired and the caller moved on.
   * Never replays the call.
   */
  async whenSettled(callId, conversationId) {
    const view = await this.getCall(callId, conversationId);
    const pending = this.inFlight.get(callId);
    if (!pending) return view;
    await pending.promise.catch(() => {});
    return this._view(callId);
  }

  async cancel(callId, conversationId) {
    await this.getCall(callId, conversationId);
    const pending = this.active.get(callId) ?? this.inFlight.get(callId);
    pending?.controller.abort({ code: 'CANCEL_REQUESTED' });
    return { ...this._view(callId), cancelRequested: Boolean(pending) };
  }

  close() {
    if (this.closing) return this.closing;
    this.closed = true;
    this.closing = Promise.resolve().then(async () => {
      const active = [...this.active.values()];
      for (const entry of [...active, ...this.inFlight.values()])
        entry.controller.abort({ code: 'SERVICE_STOPPING' });
      // Await the bounded call responses, not an uncooperative remote operation.
      await Promise.allSettled(active.map((entry) => entry.promise));
      this.builtins.clear();
      this.results.clear();
    });
    return this.closing;
  }
}

import { randomUUID } from 'node:crypto';
import { AppError } from './errors.mjs';
import { approvalArguments, argumentsSummary, redactText } from '../core/tool-settings.mjs';

// Server-side agent loop: model -> tool calls -> approval -> execution ->
// tool outputs -> model, until a final text reply or the step cap.
// SSE contract (frontend consumes these):
//   tool_call        { callId, name, argumentsSummary, risk, status }
//   approval_request { approvalId, callId, name, arguments, summary, risk, expiresAt }
//   tool_result      { callId, name, status, durationMs, summary }
//   tools_fallback   { reason }  (gateway rejected tools; plain chat reply)
// done (sent by app.mjs) additionally carries toolSteps / toolMs / usage.

const OUTPUT_MAX_CHARS = 48_000;
const MODEL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

export class ApprovalRegistry {
  #pending = new Map();

  /** Register a pending approval; promise resolves approve|deny|timeout|aborted. */
  create({ timeoutMs, signal }) {
    const approvalId = `approval-${randomUUID()}`;
    const expiresAt = new Date(Date.now() + timeoutMs).toISOString();
    let settle;
    const promise = new Promise((resolve) => (settle = resolve));
    const finish = (decision) => {
      if (!this.#pending.delete(approvalId)) return;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      settle(decision);
    };
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    timer.unref?.();
    const onAbort = () => finish('aborted');
    if (signal?.aborted) queueMicrotask(onAbort);
    else signal?.addEventListener('abort', onAbort, { once: true });
    this.#pending.set(approvalId, { finish });
    return { approvalId, expiresAt, promise };
  }

  /** Returns true when a pending approval was decided. */
  decide(approvalId, decision) {
    const pending = this.#pending.get(approvalId);
    if (!pending) return false;
    pending.finish(decision);
    return true;
  }

  get size() {
    return this.#pending.size;
  }
}

function modelToolName(tool, used) {
  let name =
    tool.kind === 'mcp'
      ? `mcp_${tool.reference.connectionId}_${tool.reference.remoteName}`
      : tool.name;
  name = name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'tool';
  if (!MODEL_NAME.test(name)) name = `tool_${name}`.slice(0, 64);
  let candidate = name;
  let suffix = 2;
  while (used.has(candidate)) candidate = `${name.slice(0, 60)}_${suffix++}`;
  used.add(candidate);
  return candidate;
}

function modelParameters(schema) {
  const parameters =
    schema && typeof schema === 'object' && !Array.isArray(schema) ? structuredClone(schema) : {};
  if (parameters.type !== 'object') {
    return { type: 'object', properties: parameters.properties ?? {} };
  }
  parameters.properties ??= {};
  return parameters;
}

function resultSummary(name, value, status) {
  if (status === 'denied') return '已拒绝执行';
  if (status === 'timeout') return '执行超时';
  if (status === 'failed') return '执行失败';
  if (value && typeof value === 'object') {
    if (name === 'file_read')
      return `${value.path} · ${value.bytesRead} bytes${value.truncated ? '（截断）' : ''}`;
    if (name === 'file_list') return `${value.path} · ${value.entries?.length ?? 0} 项`;
    if (name === 'file_write') return `${value.path} · 写入 ${value.bytesWritten} bytes`;
    if (name === 'shell_exec')
      return `exit ${value.exitCode ?? value.signal ?? '?'}${value.truncated ? '（输出截断）' : ''}`;
  }
  return '执行成功';
}

function toolOutputText(value) {
  let text;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value ?? null);
  } catch {
    text = String(value);
  }
  return text.length > OUTPUT_MAX_CHARS
    ? `${text.slice(0, OUTPUT_MAX_CHARS)}\n[工具输出已截断]`
    : text;
}

function addUsage(total, usage) {
  if (!usage) return total;
  const sum = (a, b) => (a === null && b === null ? null : (a ?? 0) + (b ?? 0));
  return {
    promptTokens: sum(total.promptTokens, usage.promptTokens ?? null),
    completionTokens: sum(total.completionTokens, usage.completionTokens ?? null),
    totalTokens: sum(total.totalTokens, usage.totalTokens ?? null),
    cachedTokens: sum(total.cachedTokens, usage.cachedTokens ?? null),
  };
}

const stoppedError = () => new AppError(499, 'MODEL_STREAM_STOPPED', '已停止生成。');

/**
 * Run one user turn. Returns { content, model, usage, toolSteps, toolMs,
 * toolStepDetails, toolsFallback }. On failure the thrown error carries
 * partialContent / toolStepDetails / usage so the caller can persist what
 * was already generated.
 */
export async function runAgentLoop({
  modelGateway,
  capabilities,
  approvals,
  conversationId,
  history,
  model,
  toolsEnabled,
  signal,
  sendEvent,
  onDelta,
  onReasoning,
}) {
  const settings = await capabilities.getToolSettings();
  const enabled = toolsEnabled ?? settings.toolsEnabledDefault;
  const approvalMode = settings.approvalMode;
  const { maxSteps, approvalTimeoutMs } = capabilities.agentConfig;

  let catalog = [];
  const byModelName = new Map();
  if (enabled) {
    const used = new Set();
    catalog = (await capabilities.toolCatalog()).filter((tool) => tool.enabled);
    for (const tool of catalog) {
      const name = modelToolName(tool, used);
      byModelName.set(name, { ...tool, modelName: name });
    }
  }
  const toolDefinitions = [...byModelName.values()].map((tool) => ({
    name: tool.modelName,
    description: tool.description || tool.name,
    parameters: modelParameters(tool.inputSchema),
  }));

  const messages = [...history];
  let content = '';
  let replyModel = model ?? null;
  let usage = { promptTokens: null, completionTokens: null, totalTokens: null, cachedTokens: null };
  let usageSeen = false;
  let toolSteps = 0;
  let toolMs = 0;
  const toolStepDetails = [];
  let toolsFallback = false;

  const emitDelta = (text) => {
    if (!text) return;
    content += text;
    onDelta(text);
  };

  async function callModel() {
    let roundText = '';
    let separated = false;
    const roundDelta = (text) => {
      if (!text) return;
      if (!separated) {
        separated = true;
        if (content && !content.endsWith('\n')) emitDelta('\n\n');
      }
      roundText += text;
      emitDelta(text);
    };
    const invoke = async (withTools) => {
      const input = {
        ...(model ? { model } : {}),
        messages,
        ...(withTools && toolDefinitions.length ? { tools: toolDefinitions } : {}),
      };
      if (typeof modelGateway.chatStream === 'function') {
        return modelGateway.chatStream(input, {
          signal,
          onDelta: roundDelta,
          onReasoning,
        });
      }
      const reply = await modelGateway.chat(input);
      if (signal?.aborted) throw stoppedError();
      return reply;
    };
    let reply;
    try {
      reply = await invoke(true);
    } catch (error) {
      // Some providers reject the tools parameter outright (HTTP
      // 400/403/502, e.g. "Upstream access forbidden"). On the first
      // round, before any text or tool step, retry once without tools
      // and surface the fallback instead of a hard failure. A genuine
      // failure fails the plain retry too and surfaces from there;
      // never loop.
      const upstreamStatus = error?.details?.upstreamStatus ?? error?.status;
      const toolsSuspect =
        toolDefinitions.length > 0 &&
        !toolsFallback &&
        !content &&
        !roundText &&
        toolSteps === 0 &&
        !signal?.aborted &&
        [400, 403, 502].includes(upstreamStatus) &&
        !['MODEL_NOT_CONFIGURED', 'MAGPIE_NOT_RUNNING', 'MODEL_STREAM_STOPPED'].includes(
          error?.code,
        );
      if (!toolsSuspect) throw error;
      toolsFallback = true;
      sendEvent('tools_fallback', {
        reason: '该模型不支持工具，已回退纯聊天',
      });
      await capabilities.recordToolLog({
        conversationId,
        tool: '(upstream)',
        kind: 'builtin',
        status: 'failed',
        durationMs: null,
        argumentsSummary: '',
        summary: `上游拒绝工具参数（HTTP ${upstreamStatus}），已回退纯聊天`,
      });
      reply = await invoke(false);
      reply = { ...reply, toolsFallback: true };
    }
    if (!roundText && reply.content) roundDelta(reply.content);
    if (reply.model) replyModel = reply.model;
    if (reply.usage) {
      usage = addUsage(usage, reply.usage);
      usageSeen = true;
    }
    if (reply.toolsFallback && !toolsFallback) {
      toolsFallback = true;
      sendEvent('tools_fallback', {
        reason: '该模型不支持工具，已回退纯聊天',
      });
      await capabilities.recordToolLog({
        conversationId,
        tool: '(gateway)',
        kind: 'builtin',
        status: 'failed',
        durationMs: null,
        argumentsSummary: '',
        summary: '网关不支持工具，已回退纯聊天',
      });
    }
    return { ...reply, roundText };
  }

  async function executeCall(call) {
    const callId = `call-${randomUUID()}`;
    const tool = byModelName.get(call.name);
    const displayName = tool?.name ?? call.name;
    let args = {};
    let parseError = null;
    try {
      args = call.arguments ? JSON.parse(call.arguments) : {};
      if (!args || typeof args !== 'object' || Array.isArray(args))
        throw new Error('arguments must be an object');
    } catch {
      parseError = '工具参数不是有效的 JSON 对象。';
    }
    const summary = argumentsSummary(args);
    const risk = tool?.risk ?? 'execute';
    const startedAt = Date.now();
    const finish = async (status, output, detailSummary) => {
      const durationMs = Date.now() - startedAt;
      toolSteps += 1;
      toolMs += durationMs;
      const detail = {
        name: displayName,
        status,
        durationMs,
        summary: redactText(detailSummary, 300),
      };
      toolStepDetails.push(detail);
      sendEvent('tool_result', {
        callId,
        name: displayName,
        status,
        durationMs,
        summary: detail.summary,
      });
      await capabilities.recordToolLog({
        conversationId,
        tool: displayName,
        kind: tool?.kind ?? 'builtin',
        status,
        durationMs,
        argumentsSummary: summary,
        summary: detail.summary,
      });
      return { role: 'tool', toolCallId: call.id, name: call.name, content: output };
    };

    if (!tool) {
      sendEvent('tool_call', {
        callId,
        name: displayName,
        argumentsSummary: summary,
        risk,
        status: 'running',
      });
      return finish(
        'failed',
        toolOutputText({
          error: { code: 'TOOL_NOT_AVAILABLE', message: `工具 ${call.name} 不存在或已禁用。` },
        }),
        '工具不存在或已禁用',
      );
    }
    if (parseError) {
      sendEvent('tool_call', {
        callId,
        name: displayName,
        argumentsSummary: summary,
        risk,
        status: 'running',
      });
      return finish(
        'failed',
        toolOutputText({ error: { code: 'INVALID_TOOL_ARGUMENTS', message: parseError } }),
        parseError,
      );
    }

    const needsApproval = risk !== 'read' || tool.requiresApproval === true;
    if (needsApproval && approvalMode === 'deny') {
      sendEvent('tool_call', {
        callId,
        name: displayName,
        argumentsSummary: summary,
        risk,
        status: 'running',
      });
      return finish(
        'denied',
        toolOutputText({
          error: {
            code: 'TOOL_DENIED',
            message: '当前审批模式为禁止（deny），该工具未执行。请改用只读工具或直接回答。',
          },
        }),
        '审批模式为禁止，未执行',
      );
    }
    if (needsApproval && approvalMode === 'ask') {
      sendEvent('tool_call', {
        callId,
        name: displayName,
        argumentsSummary: summary,
        risk,
        status: 'awaiting_approval',
      });
      const pending = approvals.create({ timeoutMs: approvalTimeoutMs, signal });
      const approvalPrompt = tool.approvalPrompt
        ? tool.approvalPrompt
            .replace(/\{(\w+)\}/g, (_, key) =>
              args[key] === undefined ? '' : String(args[key]).slice(0, 80),
            )
            .replace(/\s+/g, ' ')
            .trim()
        : undefined;
      sendEvent('approval_request', {
        approvalId: pending.approvalId,
        callId,
        name: displayName,
        arguments: approvalArguments(args),
        summary,
        risk,
        ...(approvalPrompt ? { approvalPrompt } : {}),
        expiresAt: pending.expiresAt,
      });
      const decision = await pending.promise;
      if (decision === 'aborted' || signal?.aborted) throw stoppedError();
      if (decision !== 'approve') {
        return finish(
          'denied',
          toolOutputText({
            error: {
              code: decision === 'timeout' ? 'TOOL_APPROVAL_TIMEOUT' : 'TOOL_DENIED',
              message:
                decision === 'timeout'
                  ? '审批超时，该工具未执行。请改用其他方式或直接回答。'
                  : '用户拒绝了该工具调用，未执行。请改用其他方式或直接回答。',
            },
          }),
          decision === 'timeout' ? '审批超时，未执行' : '用户拒绝，未执行',
        );
      }
    } else {
      sendEvent('tool_call', {
        callId,
        name: displayName,
        argumentsSummary: summary,
        risk,
        status: 'running',
      });
    }

    if (signal?.aborted) throw stoppedError();
    // Per-tool timeout tier (DSHA capability table); null = uncapped
    // (blocking device.ask), shell keeps its argument-derived budget.
    const timeoutMs =
      displayName === 'shell_exec'
        ? Math.min(
            120_000,
            (Number.isSafeInteger(args.timeoutMs) ? args.timeoutMs : 60_000) + 10_000,
          )
        : tool.timeoutMs === null
          ? null
          : Number.isSafeInteger(tool.timeoutMs)
            ? Math.min(120_000, tool.timeoutMs)
            : 120_000;
    const onAbort = () => {
      capabilities.runtime.cancel(callId, conversationId).catch(() => {});
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    let result;
    try {
      result = await capabilities.runtime.invoke({
        callId,
        conversationId,
        tool: tool.reference,
        arguments: args,
        timeoutMs,
      });
    } catch (error) {
      // Preflight validation / not-found errors surface as throws.
      if (signal?.aborted) throw stoppedError();
      return finish(
        'failed',
        toolOutputText({
          error: {
            code: typeof error?.code === 'string' ? error.code : 'TOOL_EXECUTION_FAILED',
            message: redactText(error?.message ?? '工具执行失败。', 500),
          },
        }),
        redactText(error?.message ?? '工具执行失败', 200),
      );
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    if (signal?.aborted) throw stoppedError();

    const value = result.result?.value;
    if (result.state === 'succeeded' && value?.timedOut === true) {
      return finish('timeout', toolOutputText(value), `命令超时（${value.timeoutMs ?? ''}ms）`);
    }
    if (result.state === 'succeeded') {
      return finish(
        'succeeded',
        toolOutputText(value),
        resultSummary(displayName, value, 'succeeded'),
      );
    }
    const error = result.error ?? {
      code: 'TOOL_EXECUTION_FAILED',
      message: '工具未取得有效结果。',
    };
    const status = error.code === 'TOOL_TIMEOUT' ? 'timeout' : 'failed';
    return finish(
      status,
      toolOutputText({
        error: { code: error.code, message: redactText(error.message ?? '工具执行失败。', 500) },
        ...(value !== undefined ? { result: value } : {}),
      }),
      redactText(error.message ?? '工具执行失败', 200),
    );
  }

  try {
    // maxSteps bounds tool-execution rounds; one extra model round is
    // allowed afterwards so the model can answer from the last outputs.
    for (let step = 1; step <= maxSteps + 1; step += 1) {
      if (signal?.aborted) throw stoppedError();
      const reply = await callModel();
      const calls = Array.isArray(reply.toolCalls) ? reply.toolCalls : [];
      if (!calls.length || toolsFallback) break;
      if (step > maxSteps) {
        emitDelta(
          `${content && !content.endsWith('\n') ? '\n\n' : ''}[已达到工具调用步数上限（${maxSteps} 步），已停止继续调用工具。]`,
        );
        break;
      }
      messages.push({
        role: 'assistant',
        content: reply.roundText ?? '',
        toolCalls: calls.map((call) => ({
          id: call.id,
          name: call.name,
          arguments: call.arguments || '{}',
        })),
      });
      for (const call of calls) messages.push(await executeCall(call));
    }
  } catch (error) {
    error.partialContent = content;
    error.toolSteps = toolSteps;
    error.toolMs = toolMs;
    error.toolStepDetails = toolStepDetails;
    error.usage = usageSeen ? usage : null;
    error.model = replyModel;
    throw error;
  }

  return {
    content,
    model: replyModel,
    usage: usageSeen ? usage : null,
    toolSteps,
    toolMs,
    toolStepDetails,
    toolsFallback,
  };
}

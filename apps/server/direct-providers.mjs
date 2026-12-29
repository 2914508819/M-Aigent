import { mkdir, readFile, rename, writeFile, chmod, rm } from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { AppError, parseRetryAfterSec } from './errors.mjs';
import { sanitizeUpstreamMessage } from './magpie-runtime.mjs';
import { CLIENT_IDENTITY_HEADERS } from '../core/version.mjs';

// Direct inference: Magpie manages providers/catalog/usage, but chat goes
// straight to the provider. The gateway translation path is slow and, for
// responses-only upstreams, broken (400/hang), while a direct
// POST {base}/responses answers in seconds.
//
// The direct config (endpoint, key, headers) is captured at saveProvider
// time into a private file in the data directory: mode 0600, never echoed
// in a DTO, never logged, never committed (.data/ is gitignored and the
// data directory lives outside the source tree in real installs).

const FILE_NAME = 'direct-providers.json';
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const TIMEOUT_MS = 120_000;
// Streaming: no total cap while deltas keep arriving; only a long
// silence (no chunk at all) is a timeout.
export const STREAM_IDLE_TIMEOUT_MS = 90_000;

const failure = (status, code, message) => new AppError(status, code, message);
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export class DirectProviderStore {
  #directory;
  #file;
  #cache = null;

  constructor(dataDirectory) {
    this.#directory = dataDirectory;
    this.#file = path.join(dataDirectory, FILE_NAME);
  }

  async #load() {
    if (this.#cache) return this.#cache;
    let providers = {};
    try {
      const parsed = JSON.parse(await readFile(this.#file, 'utf8'));
      if (record(parsed) && record(parsed.providers)) providers = parsed.providers;
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        // A corrupt store must not silently drop keys; surface it so the
        // user re-saves the provider instead of chatting through a fallback.
        throw failure(500, 'DIRECT_STORE_INVALID', '直连供应商配置损坏，请重新保存供应商。');
      }
    }
    this.#cache = providers;
    return providers;
  }

  async #persist(providers) {
    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    const tmp = `${this.#file}.tmp-${randomBytes(6).toString('hex')}`;
    try {
      await writeFile(tmp, `${JSON.stringify({ providers }, null, 2)}\n`, { mode: 0o600 });
      await chmod(tmp, 0o600);
      await rename(tmp, this.#file);
      await chmod(this.#file, 0o600);
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {});
      throw failure(500, 'DIRECT_STORE_WRITE_FAILED', '直连供应商配置保存失败，请重试保存供应商。');
    }
    this.#cache = providers;
  }

  /** Merge a saveProvider patch into the stored entry. Returns the entry. */
  async upsert(id, patch, { from = null, models = null } = {}) {
    const providers = structuredClone(await this.#load());
    const previous = providers[from ?? id] ?? providers[id] ?? null;
    // A metadata-only edit of a provider saved before direct config
    // existed must not create an incomplete entry that blocks chat;
    // only a save carrying endpoint/key (or an existing entry) lands here.
    if (!previous && !patch.responses && !patch.chat && !patch.key) return null;
    const prior = previous ?? {};
    if (from && from !== id) delete providers[from];
    const entry = { ...prior, id };
    for (const key of ['name', 'responses', 'chat', 'anthropic', 'gemini']) {
      if (typeof patch[key] === 'string') entry[key] = patch[key];
    }
    if (patch.key) entry.key = patch.key;
    if (record(patch.headers)) entry.headers = { ...(prior.headers ?? {}), ...patch.headers };
    if (Array.isArray(models)) entry.models = [...models];
    else if (Array.isArray(patch.models)) {
      entry.models = patch.models
        .map((m) => (typeof m === 'string' ? m : m?.on ? m.id : null))
        .filter(Boolean);
    }
    if (typeof patch.off === 'boolean') entry.off = patch.off;
    entry.updatedAt = new Date().toISOString();
    providers[id] = entry;
    await this.#persist(providers);
    return entry;
  }

  async remove(id) {
    const providers = structuredClone(await this.#load());
    if (!providers[id]) return;
    delete providers[id];
    await this.#persist(providers);
  }

  /**
   * Mirror providers added in Magpie's full native UI into the direct
   * store. Those saves never pass through saveProvider, so without this
   * they have no direct entry and chat falls back to the gateway path,
   * which returns the whole reply at once (no streaming). The Magpie
   * providers file lives in the same private data directory; keys are
   * copied only into this store's 0600 file, never logged or echoed.
   * Entries created here are tagged source:'magpie-sync' so a provider
   * deleted in Magpie disappears here too; manual entries are kept.
   */
  async syncFromMagpieFile(file) {
    let parsed;
    try {
      parsed = JSON.parse(await readFile(file, 'utf8'));
    } catch {
      return 0; // not created yet / unreadable: keep current entries
    }
    const list = Array.isArray(parsed?.providers) ? parsed.providers : [];
    const providers = structuredClone(await this.#load());
    const seen = new Set();
    let changed = false;
    for (const raw of list) {
      if (!record(raw) || typeof raw.id !== 'string' || !raw.id) continue;
      const endpoint = [raw.responses, raw.chat].some((v) => typeof v === 'string' && v.trim());
      if (!endpoint || typeof raw.key !== 'string' || !raw.key) continue;
      seen.add(raw.id);
      const entry = {
        id: raw.id,
        source: 'magpie-sync',
        ...(typeof raw.name === 'string' ? { name: raw.name } : {}),
        ...(typeof raw.responses === 'string' && raw.responses ? { responses: raw.responses } : {}),
        ...(typeof raw.chat === 'string' && raw.chat ? { chat: raw.chat } : {}),
        key: raw.key,
        headers: record(raw.headers)
          ? Object.fromEntries(
              Object.entries(raw.headers).filter(
                ([k, v]) => typeof k === 'string' && typeof v === 'string',
              ),
            )
          : {},
        models: Array.isArray(raw.models) ? raw.models.filter((m) => typeof m === 'string') : [],
        off: raw.off === true,
        updatedAt: new Date().toISOString(),
      };
      const prior = providers[raw.id];
      const same =
        prior &&
        ['name', 'responses', 'chat', 'key', 'off'].every((k) => prior[k] === entry[k]) &&
        JSON.stringify(prior.headers ?? {}) === JSON.stringify(entry.headers) &&
        JSON.stringify(prior.models ?? []) === JSON.stringify(entry.models);
      if (!same) {
        providers[raw.id] = entry;
        changed = true;
      }
    }
    for (const [id, entry] of Object.entries(providers)) {
      if (entry?.source === 'magpie-sync' && !seen.has(id)) {
        delete providers[id];
        changed = true;
      }
    }
    if (changed) await this.#persist(providers);
    return seen.size;
  }

  async get(id) {
    const providers = await this.#load();
    return providers[id] ? structuredClone(providers[id]) : null;
  }

  async list() {
    return structuredClone(await this.#load());
  }
}

function joinEndpoint(base, suffix) {
  const trimmed = base.replace(/\/+$/u, '');
  return trimmed.endsWith(suffix) ? trimmed : `${trimmed}${suffix}`;
}

// Direct JSON POST via global fetch. Node fetch honours proxy env vars
// when NODE_USE_ENV_PROXY=1 (sandboxed VMs); on a normal machine with no
// proxy vars it connects directly.
async function postJson(url, headers, payload, env, signal) {
  if (signal?.aborted) throw failure(499, 'MODEL_STREAM_STOPPED', '已停止生成。');
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const response = await fetch(url, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    // Caller stop destroys the upstream connection too, not just
    // the local wait.
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  }).catch((error) => {
    if (signal?.aborted) throw failure(499, 'MODEL_STREAM_STOPPED', '已停止生成。');
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError')
      throw failure(504, 'DIRECT_UPSTREAM_TIMEOUT', '直连模型请求超时（120 秒）。');
    throw error;
  });
  let text;
  try {
    text = await response.text();
  } catch (error) {
    if (signal?.aborted) throw failure(499, 'MODEL_STREAM_STOPPED', '已停止生成。');
    throw error;
  }
  if (Buffer.byteLength(text) > MAX_RESPONSE_BYTES)
    throw failure(502, 'DIRECT_RESPONSE_TOO_LARGE', '直连模型响应过大。');
  return { status: response.status, text, retryAfter: response.headers.get('retry-after') };
}

// Internal agent-loop message shapes (host-side only):
//   { role: 'system'|'user'|'assistant', content, images?: [{mime, dataBase64}] }
//   { role: 'assistant', content, toolCalls: [{ id, name, arguments }] }
//   { role: 'tool', toolCallId, name, content }
// Tool definitions are neutral: [{ name, description, parameters }].
const isToolMessage = (message) => message?.role === 'tool';
const hasToolCalls = (message) =>
  message?.role === 'assistant' && Array.isArray(message.toolCalls) && message.toolCalls.length > 0;

function mergePlain(messages) {
  const merged = [];
  for (const message of messages) {
    const last = merged.at(-1);
    if (
      last &&
      !isToolMessage(message) &&
      !hasToolCalls(message) &&
      !isToolMessage(last) &&
      !hasToolCalls(last) &&
      !message.images?.length &&
      !last.images?.length &&
      last.role === message.role
    )
      last.content += `\n${message.content}`;
    else merged.push({ ...message });
  }
  return merged;
}

export function responsesInput(messages) {
  const input = [];
  for (const message of mergePlain(messages)) {
    if (isToolMessage(message)) {
      input.push({
        type: 'function_call_output',
        call_id: message.toolCallId,
        output: message.content,
      });
    } else if (hasToolCalls(message)) {
      if (message.content) input.push({ role: 'assistant', content: message.content });
      for (const call of message.toolCalls)
        input.push({
          type: 'function_call',
          call_id: call.id,
          name: call.name,
          arguments: call.arguments,
        });
    } else if (message.images?.length) {
      // Responses multimodal: input_text + input_image (data URI).
      input.push({
        role: message.role,
        content: [
          ...(message.content ? [{ type: 'input_text', text: message.content }] : []),
          ...message.images.map((image) => ({
            type: 'input_image',
            image_url: `data:${image.mime};base64,${image.dataBase64}`,
          })),
        ],
      });
    } else input.push({ role: message.role, content: message.content });
  }
  return input;
}

export function chatMessages(messages) {
  return mergePlain(messages).map((message) => {
    if (isToolMessage(message))
      return { role: 'tool', tool_call_id: message.toolCallId, content: message.content };
    if (hasToolCalls(message))
      return {
        role: 'assistant',
        content: message.content || null,
        tool_calls: message.toolCalls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: call.arguments },
        })),
      };
    if (message.images?.length)
      // Chat multimodal: text + image_url parts (data URI).
      return {
        role: message.role,
        content: [
          ...(message.content ? [{ type: 'text', text: message.content }] : []),
          ...message.images.map((image) => ({
            type: 'image_url',
            image_url: { url: `data:${image.mime};base64,${image.dataBase64}` },
          })),
        ],
      };
    return { role: message.role, content: message.content };
  });
}

export const responsesTools = (tools) =>
  tools.map((tool) => ({
    type: 'function',
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }));

export const chatTools = (tools) =>
  tools.map((tool) => ({
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  }));

export function toolCallsFromResponsesOutput(output) {
  if (!Array.isArray(output)) return [];
  return output
    .filter((item) => item?.type === 'function_call' && typeof item.name === 'string')
    .map((item, index) => ({
      id: typeof item.call_id === 'string' && item.call_id ? item.call_id : `call_${index}`,
      name: item.name,
      arguments: typeof item.arguments === 'string' ? item.arguments : '{}',
    }));
}

export function toolCallsFromChatMessage(message) {
  if (!Array.isArray(message?.tool_calls)) return [];
  return message.tool_calls
    .filter((call) => typeof call?.function?.name === 'string')
    .map((call, index) => ({
      id: typeof call.id === 'string' && call.id ? call.id : `call_${index}`,
      name: call.function.name,
      arguments: typeof call.function.arguments === 'string' ? call.function.arguments : '{}',
    }));
}

// A mid-stream SSE error event may carry its own status (numeric
// status field, or a bare "503" code); keep it so stream-retry
// (3.5.7) can tell a 503-after-output from a generic stream failure.
function streamErrorStatus(err) {
  const status = Number(err?.status);
  if (Number.isInteger(status) && status >= 400 && status <= 599) return status;
  if (typeof err?.code === 'string' && /^\d{3}$/u.test(err.code)) return Number(err.code);
  if (Number.isInteger(err?.code) && err.code >= 400 && err.code <= 599) return err.code;
  return 502;
}

function upstreamError(status, parsed, key, retryAfter = null) {
  const rawCode =
    typeof parsed?.error?.code === 'string'
      ? parsed.error.code
      : typeof parsed?.code === 'string'
        ? parsed.code
        : null;
  const code =
    rawCode && /^[a-z][a-z0-9_.-]{0,63}$/u.test(rawCode) ? rawCode : 'DIRECT_UPSTREAM_FAILED';
  let message = sanitizeUpstreamMessage(
    typeof parsed?.error?.message === 'string'
      ? parsed.error.message
      : typeof parsed?.error === 'string'
        ? parsed.error
        : typeof parsed?.message === 'string'
          ? parsed.message
          : null,
  );
  if (message && key) message = message.split(key).join('<redacted>');
  // Keep the real upstream status in details: the agent loop uses it
  // to tell a tools-rejection (400/403/502) from a plain failure.
  const retryAfterSec = parseRetryAfterSec(retryAfter);
  return new AppError(
    502,
    code,
    `直连模型请求失败（HTTP ${status}${rawCode ? `，${rawCode}` : ''}）${message ? `：${message}` : ''}`,
    {
      upstreamStatus: status,
      ...(retryAfterSec === null ? {} : { retryAfterSec }),
    },
  );
}

// Thinking level -> upstream parameter. auto sends nothing (upstream
// default); off asks for no reasoning; max maps to xhigh (the top
// effort OpenAI-style APIs accept). Chat protocol uses the flat
// reasoning_effort field, Responses nests reasoning.effort.
// Fast mode (the Codex lightning toggle) is not a header: it is the
// top-level request-body field service_tier="priority" on both
// protocols, independent of the effort level.
export function reasoningParams(useResponses, reasoningEffort, fastMode = false) {
  const tier = fastMode ? { service_tier: 'priority' } : {};
  if (!reasoningEffort || reasoningEffort === 'auto') return tier;
  const effort =
    reasoningEffort === 'off' ? 'none' : reasoningEffort === 'max' ? 'xhigh' : reasoningEffort;
  return useResponses ? { reasoning: { effort }, ...tier } : { reasoning_effort: effort, ...tier };
}

function directRequest(
  entry,
  modelName,
  messages,
  stream,
  tools = null,
  reasoningEffort = null,
  fastMode = false,
) {
  const useResponses = typeof entry.responses === 'string' && entry.responses;
  const base = useResponses ? entry.responses : entry.chat;
  if (!base || !entry.key) {
    throw failure(
      409,
      'MODEL_NOT_CONFIGURED',
      '直连配置不完整：请在路由页重新保存供应商并填写服务地址与 API Key。',
    );
  }
  const url = new URL(joinEndpoint(base, useResponses ? '/responses' : '/chat/completions'));
  const headers = { ...(record(entry.headers) ? entry.headers : {}) };
  for (const name of Object.keys(headers)) {
    if (name.toLowerCase() === 'authorization' || name.toLowerCase() === 'content-type')
      delete headers[name];
  }
  // M-Aigent's own identity (UA + X-Title/X-Client) on every direct
  // request; a provider's custom header of the same name wins.
  for (const [name, value] of Object.entries(CLIENT_IDENTITY_HEADERS)) {
    if (!Object.keys(headers).some((existing) => existing.toLowerCase() === name.toLowerCase()))
      headers[name] = value;
  }
  headers.Authorization = `Bearer ${entry.key}`;
  const withTools = Array.isArray(tools) && tools.length > 0;
  const payload = useResponses
    ? {
        model: modelName,
        input: responsesInput(messages),
        ...(stream ? { stream: true } : {}),
        ...reasoningParams(true, reasoningEffort, fastMode),
        ...(withTools ? { tools: responsesTools(tools), tool_choice: 'auto' } : {}),
      }
    : {
        model: modelName,
        messages: chatMessages(messages),
        stream: !!stream,
        ...(stream ? { stream_options: { include_usage: true } } : {}),
        ...reasoningParams(false, reasoningEffort, fastMode),
        ...(withTools ? { tools: chatTools(tools), tool_choice: 'auto' } : {}),
      };
  return { useResponses, url, headers, payload };
}

// Normalize upstream usage, including prompt-cache fields across the
// Responses (input_tokens_details.cached_tokens) and Chat
// (prompt_tokens_details.cached_tokens) shapes plus common aliases.
// cachedTokens stays null when the upstream reports no cache data, so
// the UI never invents a hit rate.
export function usageOf(usage) {
  if (!record(usage)) return null;
  const number = (value) => (Number.isFinite(value) ? value : null);
  const cached =
    usage.input_tokens_details?.cached_tokens ??
    usage.prompt_tokens_details?.cached_tokens ??
    usage.cached_tokens ??
    usage.cache_read_input_tokens ??
    usage.prompt_cache_hit_tokens ??
    null;
  return {
    promptTokens: number(usage.input_tokens ?? usage.prompt_tokens),
    completionTokens: number(usage.output_tokens ?? usage.completion_tokens),
    totalTokens: number(usage.total_tokens),
    cachedTokens: number(cached),
  };
}

function parsedReply(parsed, useResponses, modelName) {
  if (!record(parsed)) throw failure(502, 'MODEL_EMPTY_RESPONSE', '模型返回了空回复。');
  let content = null;
  let toolCalls = [];
  if (useResponses) {
    toolCalls = toolCallsFromResponsesOutput(parsed.output);
    if (typeof parsed.output_text === 'string') content = parsed.output_text;
    else if (Array.isArray(parsed.output)) {
      content = parsed.output
        .filter((item) => item?.type === 'message' && Array.isArray(item.content))
        .flatMap((item) => item.content)
        .filter((part) => part?.type === 'output_text' && typeof part.text === 'string')
        .map((part) => part.text)
        .join('');
    }
  } else {
    const message = parsed.choices?.[0]?.message;
    content = message?.content ?? null;
    toolCalls = toolCallsFromChatMessage(message);
  }
  if (typeof content !== 'string') content = '';
  if (!content.trim() && toolCalls.length === 0)
    throw failure(502, 'MODEL_EMPTY_RESPONSE', '模型返回了空回复。');
  return {
    model: typeof parsed.model === 'string' ? parsed.model : modelName,
    content: content.slice(0, 100_000),
    usage: usageOf(parsed.usage),
    toolCalls,
  };
}

/**
 * Direct chat against one stored provider entry.
 * Returns { model, content, usage } like the gateway chat path.
 */
export async function directChat(entry, modelName, messages, env = process.env, options = {}) {
  const { useResponses, url, headers, payload } = directRequest(
    entry,
    modelName,
    messages,
    false,
    options.tools ?? null,
    options.reasoningEffort ?? null,
    options.fastMode === true,
  );
  let result;
  try {
    result = await postJson(url, headers, payload, env, options.signal);
  } catch (error) {
    if (error instanceof AppError) throw error;
    const detail = sanitizeUpstreamMessage(error?.message ?? String(error));
    throw failure(502, 'DIRECT_UPSTREAM_FAILED', `直连模型请求失败${detail ? `：${detail}` : ''}`);
  }
  let parsed = null;
  try {
    parsed = JSON.parse(result.text);
  } catch {
    // handled below as invalid/empty
  }
  if (result.status < 200 || result.status >= 300)
    throw upstreamError(result.status, parsed, entry.key, result.retryAfter);
  return parsedReply(parsed, useResponses, modelName);
}

/**
 * Streaming direct chat. onDelta(text) / onReasoning(text) fire per
 * increment; reasoning is kept apart from the answer text. Idle timeout
 * resets on every upstream chunk, so a long reply that keeps streaming
 * never times out. Providers that answer plain JSON instead of SSE fall
 * back to a single delta. Abort via options.signal (stop generation).
 */
export async function directChatStream(entry, modelName, messages, options = {}) {
  const {
    onDelta = () => {},
    onReasoning = () => {},
    signal,
    idleTimeoutMs,
    tools = null,
    reasoningEffort = null,
    fastMode = false,
  } = options;
  const idleMs = idleTimeoutMs ?? STREAM_IDLE_TIMEOUT_MS;
  const { useResponses, url, headers, payload } = directRequest(
    entry,
    modelName,
    messages,
    true,
    tools,
    reasoningEffort,
    fastMode === true,
  );
  const controller = new AbortController();
  let idleTimer = null;
  let timedOut = false;
  const armIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, idleMs);
  };
  const onAbort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  let content = '';
  let model = modelName;
  let usage = null;
  // Streamed tool calls, keyed by responses item id / chat index.
  const pendingCalls = new Map();
  const callSlot = (key, seed = {}) => {
    if (!pendingCalls.has(key))
      pendingCalls.set(key, {
        id: seed.id ?? null,
        name: seed.name ?? '',
        arguments: seed.arguments ?? '',
      });
    const slot = pendingCalls.get(key);
    if (seed.id) slot.id = seed.id;
    if (seed.name) slot.name = seed.name;
    return slot;
  };
  const collectedToolCalls = () =>
    [...pendingCalls.values()]
      .filter((call) => call.name)
      .map((call, index) => ({
        id: call.id || `call_${index}`,
        name: call.name,
        arguments: call.arguments || '{}',
      }));
  const emit = (text) => {
    if (typeof text !== 'string' || !text) return;
    content += text;
    onDelta(text);
  };
  try {
    armIdle();
    let response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } catch (error) {
      if (timedOut)
        throw failure(
          504,
          'DIRECT_UPSTREAM_TIMEOUT',
          `直连模型流式请求超时：${Math.round(idleMs / 1000)} 秒无增量。`,
        );
      if (signal?.aborted || error?.name === 'AbortError')
        throw failure(499, 'MODEL_STREAM_STOPPED', '已停止生成。');
      const detail = sanitizeUpstreamMessage(error?.message ?? String(error));
      throw failure(
        502,
        'DIRECT_UPSTREAM_FAILED',
        `直连模型请求失败${detail ? `：${detail}` : ''}`,
      );
    }
    armIdle();
    const contentType = response.headers.get('content-type') ?? '';
    if (!response.ok || !contentType.includes('text/event-stream') || !response.body) {
      const text = await response.text().catch(() => '');
      let parsed = null;
      try {
        parsed = JSON.parse(text);
      } catch {}
      if (!response.ok)
        throw upstreamError(
          response.status,
          parsed,
          entry.key,
          response.headers.get('retry-after'),
        );
      // No streaming support upstream: plain JSON reply as one delta.
      const reply = parsedReply(parsed, useResponses, modelName);
      if (reply.content) emit(reply.content);
      return reply;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let size = 0;
    const handleEvent = (raw) => {
      const data = raw
        .split(/\r?\n/u)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
      if (!data || data === '[DONE]') return;
      let event;
      try {
        event = JSON.parse(data);
      } catch {
        return;
      }
      if (useResponses) {
        if (event.type === 'response.output_item.added' && event.item?.type === 'function_call') {
          callSlot(event.item.id ?? `index:${event.output_index}`, {
            id: event.item.call_id,
            name: event.item.name,
            arguments: typeof event.item.arguments === 'string' ? event.item.arguments : '',
          });
        } else if (event.type === 'response.function_call_arguments.delta') {
          const slot = callSlot(event.item_id ?? `index:${event.output_index}`);
          if (typeof event.delta === 'string') slot.arguments += event.delta;
        } else if (event.type === 'response.function_call_arguments.done') {
          const slot = callSlot(event.item_id ?? `index:${event.output_index}`);
          if (typeof event.arguments === 'string') slot.arguments = event.arguments;
        } else if (
          event.type === 'response.output_item.done' &&
          event.item?.type === 'function_call'
        ) {
          const slot = callSlot(event.item.id ?? `index:${event.output_index}`, {
            id: event.item.call_id,
            name: event.item.name,
          });
          if (typeof event.item.arguments === 'string' && event.item.arguments)
            slot.arguments = event.item.arguments;
        } else if (event.type === 'response.output_text.delta') emit(event.delta);
        else if (
          event.type === 'response.reasoning_summary_text.delta' ||
          event.type === 'response.reasoning_text.delta'
        )
          onReasoning(event.delta ?? '');
        else if (event.type === 'response.completed' && record(event.response)) {
          if (typeof event.response.model === 'string') model = event.response.model;
          if (record(event.response.usage)) usage = event.response.usage;
          for (const call of toolCallsFromResponsesOutput(event.response.output)) {
            const existing = [...pendingCalls.values()].find(
              (slot) => slot.id === call.id || (slot.name === call.name && !slot.arguments),
            );
            if (existing) {
              existing.id = call.id;
              if (call.arguments && call.arguments !== '{}') existing.arguments = call.arguments;
            } else callSlot(`completed:${call.id}`, call);
          }
          if (!content && pendingCalls.size === 0) {
            try {
              emit(parsedReply(event.response, true, modelName).content);
            } catch {}
          }
        } else if (event.type === 'response.failed' || event.type === 'error') {
          const err = event.response?.error ?? event.error ?? event;
          throw upstreamError(streamErrorStatus(err), { error: err }, entry.key);
        }
      } else {
        const choice = event.choices?.[0];
        if (typeof event.model === 'string') model = event.model;
        if (record(event.usage)) usage = event.usage;
        const delta = choice?.delta ?? choice?.message ?? {};
        if (typeof delta.reasoning_content === 'string') onReasoning(delta.reasoning_content);
        if (typeof delta.content === 'string') emit(delta.content);
        if (Array.isArray(delta.tool_calls)) {
          for (const part of delta.tool_calls) {
            const slot = callSlot(`index:${part.index ?? 0}`, {
              id: part.id,
              name: part.function?.name,
            });
            if (typeof part.function?.arguments === 'string')
              slot.arguments += part.function.arguments;
          }
        }
        if (event.error) throw upstreamError(streamErrorStatus(event.error), event, entry.key);
      }
    };
    for (;;) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch (error) {
        if (timedOut)
          throw failure(
            504,
            'DIRECT_UPSTREAM_TIMEOUT',
            `直连模型流式请求超时：${Math.round(idleMs / 1000)} 秒无增量。`,
          );
        if (signal?.aborted || error?.name === 'AbortError')
          throw failure(499, 'MODEL_STREAM_STOPPED', '已停止生成。');
        throw failure(502, 'DIRECT_STREAM_INTERRUPTED', '直连模型流式响应中断，请重试。');
      }
      if (chunk.done) break;
      armIdle();
      size += chunk.value.byteLength;
      if (size > MAX_RESPONSE_BYTES)
        throw failure(502, 'DIRECT_RESPONSE_TOO_LARGE', '直连模型响应过大。');
      buffer += decoder.decode(chunk.value, { stream: true });
      let boundary;
      while ((boundary = buffer.search(/\r?\n\r?\n/u)) >= 0) {
        const raw = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary).replace(/^\r?\n\r?\n/u, '');
        handleEvent(raw);
      }
    }
    if (buffer.trim()) handleEvent(buffer);
  } finally {
    clearTimeout(idleTimer);
    signal?.removeEventListener('abort', onAbort);
  }
  const toolCalls = collectedToolCalls();
  if (!content.trim() && toolCalls.length === 0)
    throw failure(502, 'MODEL_EMPTY_RESPONSE', '模型返回了空回复。');
  return {
    model,
    content: content.slice(0, 100_000),
    usage: usageOf(usage),
    toolCalls,
  };
}

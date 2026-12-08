import http from 'node:http';
import https from 'node:https';
import { TextDecoder } from 'node:util';
import { AppError } from './errors.mjs';

const DEFAULT_ADDRESS = 'http://127.0.0.1:3425';
const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_CONCURRENT_REQUESTS = 8;
const MAX_ITEMS = 5_000;
const MAX_STRING = 512;
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/u;
const own = (value, key) => Object.hasOwn(value, key);
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const failure = (status, code, message) => new AppError(status, code, message);
const invalidInput = () => failure(400, 'MAGPIE_INVALID_INPUT', 'Magpie 接入参数格式无效。');
const invalidResponse = () =>
  failure(502, 'MAGPIE_INVALID_RESPONSE', 'Magpie 返回的 JSON 数据结构无效。');
const changed = () => failure(409, 'MAGPIE_CONNECTION_CHANGED', 'Magpie 连接已更换或断开。');

function inputObject(value, allowed) {
  if (
    !record(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
    Reflect.ownKeys(value).some((key) => !allowed.includes(key))
  )
    throw invalidInput();
  return value;
}

function addressOf(value) {
  if (typeof value !== 'string' || value.length > 256 || /\s/u.test(value)) throw invalidInput();
  // Validate the literal spelling before WHATWG URL normalization: aliases such
  // as 127.1, octal/numeric IPv4, escaped paths and trailing dots are not origins.
  const match = /^(https?):\/\/(127\.0\.0\.1|localhost|\[::1\])(?::([0-9]{1,5}))?\/?$/i.exec(value);
  if (!match || (match[3] !== undefined && (+match[3] < 1 || +match[3] > 65_535)))
    throw invalidInput();
  try {
    return new URL(value).origin;
  } catch {
    throw invalidInput();
  }
}

function keyOf(value) {
  if (value === undefined || value === '') return null;
  if (typeof value !== 'string' || value.length > 4_096 || CONTROLS.test(value))
    throw invalidInput();
  try {
    http.validateHeaderValue('Authorization', `Bearer ${value}`);
  } catch {
    throw invalidInput();
  }
  return value;
}

function usageOptions(value) {
  const { period = 'today', tz = 'UTC' } = inputObject(value, ['period', 'tz']);
  if (
    !['today', '7d', '30d'].includes(period) ||
    typeof tz !== 'string' ||
    tz.length === 0 ||
    tz.length > 80 ||
    CONTROLS.test(tz)
  )
    throw invalidInput();
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
  } catch {
    throw invalidInput();
  }
  return { period, tz };
}

function initialState(address = DEFAULT_ADDRESS) {
  return {
    connected: false,
    address,
    version: null,
    checkedAt: null,
    inference: 'not_tested',
    channels: {
      models: { state: 'not_connected', error: null },
      usage: { state: 'not_connected', error: null },
      management: { state: 'not_connected', error: null },
    },
    capabilities: {
      modelsRead: false,
      usageRead: false,
      providersRead: false,
      groupsRead: false,
      redactionRead: false,
      pluginsRead: false,
      write: false,
    },
  };
}

function stateOf(error) {
  switch (error.code) {
    case 'MAGPIE_AUTH_REQUIRED':
    case 'MAGPIE_ADMIN_KEY_REQUIRED':
      return 'auth_required';
    case 'MAGPIE_FORBIDDEN':
      return 'forbidden';
    case 'MAGPIE_UNSUPPORTED':
    case 'MAGPIE_MODELS_TRUNCATED':
      return 'unsupported';
    default:
      return 'unavailable';
  }
}

function httpFailure(status) {
  if (status === 401)
    return failure(502, 'MAGPIE_AUTH_REQUIRED', 'Magpie 读取通道需要有效的网关凭据。');
  if (status === 403)
    return failure(502, 'MAGPIE_FORBIDDEN', 'Magpie 当前身份没有此读取通道的权限。');
  if ([404, 405, 501].includes(status))
    return failure(502, 'MAGPIE_UNSUPPORTED', 'Magpie 当前版本未提供此读取通道。');
  if (status >= 300 && status < 400)
    return failure(502, 'MAGPIE_REDIRECT_REJECTED', 'Magpie 读取通道返回了重定向。');
  return failure(
    status === 429 || status === 503 ? 503 : 502,
    'MAGPIE_HTTP_ERROR',
    'Magpie 读取通道返回了异常 HTTP 状态。',
  );
}

function boundedString(value, { required = false, fallback = '', max = MAX_STRING } = {}) {
  if (value === undefined || value === null) {
    if (required) throw invalidResponse();
    return fallback;
  }
  if (
    typeof value !== 'string' ||
    value.length > max ||
    CONTROLS.test(value) ||
    (required && value.length === 0)
  )
    throw invalidResponse();
  return value;
}

function list(value, { required = false, max = MAX_ITEMS } = {}) {
  if (!required && (value === undefined || value === null)) return [];
  if (!Array.isArray(value) || value.length > max) throw invalidResponse();
  return value;
}

function stringList(value, max = MAX_ITEMS, stringMax = MAX_STRING) {
  return list(value, { max }).map((entry) =>
    boundedString(entry, { required: true, max: stringMax }),
  );
}

function objectOf(value) {
  if (!record(value)) throw invalidResponse();
  return value;
}

function uniqueIds(rows) {
  const ids = new Set();
  for (const row of rows) {
    const id = boundedString(objectOf(row).id, { required: true });
    if (ids.has(id)) throw invalidResponse();
    ids.add(id);
  }
  return rows;
}

const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);
const amount = (value) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const boolean = (value) => (typeof value === 'boolean' ? value : null);
function timeOf(value) {
  if (
    typeof value !== 'string' ||
    value.length > 80 ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u.test(value) ||
    !Number.isFinite(Date.parse(value))
  )
    return null;
  return value;
}

function totals(value) {
  return {
    calls: count(value.calls),
    input: count(value.input),
    output: count(value.output),
    cost: amount(value.cost),
    unpriced: count(value.unpriced),
  };
}

function modelsOf(body) {
  objectOf(body);
  if (body.object !== 'list' || !Array.isArray(body.data)) throw invalidResponse();
  if (body.has_more === true || body.data.length > MAX_ITEMS)
    throw failure(502, 'MAGPIE_MODELS_TRUNCATED', 'Magpie 模型列表不完整或超过 5000 项。');
  if (own(body, 'has_more') && typeof body.has_more !== 'boolean') throw invalidResponse();
  return {
    models: uniqueIds(body.data).map((value) => {
      const model = objectOf(value);
      const id = boundedString(model.id, { required: true });
      return {
        id,
        name: boundedString(model.display_name, { fallback: id }),
        ownedBy: boundedString(model.owned_by),
        // These Magpie model-list fields were structurally verified separately
        // from GUI provider settings. Never infer abilities from model names.
        contextWindow: count(
          own(model, 'context_window') ? model.context_window : model.context_length,
        ),
        inputModalities: stringList(
          model.modalities == null ? undefined : objectOf(model.modalities).input,
          16,
          64,
        ),
        outputModalities: stringList(
          model.modalities == null ? undefined : objectOf(model.modalities).output,
          16,
          64,
        ),
        toolCall: boolean(model.tool_call),
      };
    }),
    fetchedAt: new Date().toISOString(),
  };
}

function usageOf(body, period) {
  objectOf(body);
  if (body.period !== period) throw invalidResponse();
  // usageapi.Usage embeds usage.Summary and usage.Totals. A key-scoped
  // usageapi.Ledger instead carries totals plus by.provider / by.model;
  // top-level providers there are just filter labels, not aggregate counts.
  const by = body.by === undefined ? null : objectOf(body.by);
  const grouped = (values) =>
    uniqueIds(list(values)).map((value) => {
      const row = objectOf(value);
      return { id: boundedString(row.id, { required: true }), ...totals(row) };
    });
  return {
    period,
    since: timeOf(body.since),
    ...totals(body),
    cacheRead: count(body.cache_read),
    cacheWrite: count(body.cache_write),
    series: list(body.series).map((value) => {
      const point = objectOf(value);
      return {
        label: boundedString(point.label, { max: 80 }),
        time: timeOf(point.time),
        ...totals(point),
      };
    }),
    byProvider: grouped(by ? by.provider : body.providers),
    byModel: grouped(by ? by.model : body.models),
    fetchedAt: new Date().toISOString(),
    // This is the gateway identity's visible usage, not a project attribution
    // claim or an assertion that every gateway caller is visible to this key.
    scope: 'gateway',
  };
}

function providersOf(body) {
  objectOf(body);
  if (body.fileError || body.fetching === true)
    throw failure(503, 'MAGPIE_PARTIAL_RESPONSE', 'Magpie 提供商目录尚未完整可读。');
  if (
    (own(body, 'fileError') && typeof body.fileError !== 'string') ||
    (own(body, 'fetching') && typeof body.fetching !== 'boolean')
  )
    throw invalidResponse();
  return {
    providers: uniqueIds(list(body.providers, { required: true })).map((value) => {
      const provider = objectOf(value);
      return {
        id: boundedString(provider.id, { required: true }),
        name: boundedString(provider.name),
        enabled: typeof provider.off === 'boolean' ? !provider.off : null,
        // gui.providerJSON declares endpoint addresses, not a protocols array.
        // Only the endpoint's presence is exposed; no URL or header is copied.
        protocols: ['chat', 'responses', 'anthropic', 'gemini'].filter(
          (protocol) => typeof provider[protocol] === 'string' && provider[protocol].length > 0,
        ),
        // GUI models contains the entire vendor list, not just exposed models.
        models: uniqueIds(list(provider.models, { required: true }))
          .filter((model) => model.on === true)
          .map((model) => boundedString(model.id, { required: true })),
      };
    }),
    fetchedAt: new Date().toISOString(),
  };
}

function groupsOf(body) {
  objectOf(body);
  return {
    groups: uniqueIds(list(body.groups, { required: true })).map((value) => {
      const group = objectOf(value);
      return {
        id: boundedString(group.id, { required: true }),
        name: boundedString(group.name),
        routing: boundedString(group.routing, { max: 128 }),
        // A member may be pinned as provider/model#account. Account bindings
        // are outside this DTO; expose the model/group reference alone.
        members: [
          ...new Set(
            list(group.members, { required: true }).map((member) => {
              const ref = boundedString(member, { required: true });
              return boundedString(ref.split('#', 1)[0], { required: true });
            }),
          ),
        ],
      };
    }),
    fetchedAt: new Date().toISOString(),
  };
}

// localhost is resolved locally, never through ambient DNS or hosts aliases.
// Use the same IPv4 loopback as the default address without fallback/retry.
// http.request retains the actual Host and normal TLS certificate validation.
function loopbackLookup(_hostname, options, callback) {
  if (options.all) callback(null, [{ address: '127.0.0.1', family: 4 }]);
  else callback(null, '127.0.0.1', 4);
}

/**
 * First-round read-only Magpie gateway boundary. All credentials, requests and
 * mutable state are private; only bounded whitelist projections leave it.
 */
export class MagpieAdapter {
  #timeoutMs;
  #maxResponseBytes;
  #state = initialState();
  #apiKey = null;
  #adminKey = null;
  #generation = 0;
  #pending = new Set();
  #closed = false;
  #managementReads = { providers: false, groups: false };
  #managementErrors = { providers: null, groups: null };
  #connectDeadline = null;

  constructor(options = {}) {
    const { timeoutMs = DEFAULT_TIMEOUT_MS, maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES } =
      inputObject(options, ['timeoutMs', 'maxResponseBytes']);
    if (
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > 2_147_483_647 ||
      !Number.isSafeInteger(maxResponseBytes) ||
      maxResponseBytes < 1
    )
      throw invalidInput();
    this.#timeoutMs = timeoutMs;
    this.#maxResponseBytes = maxResponseBytes;
  }

  status() {
    return structuredClone(this.#state);
  }

  #assertOpen() {
    if (this.#closed) throw failure(503, 'MAGPIE_ADAPTER_CLOSED', 'Magpie 适配器已关闭。');
  }

  #assertGeneration(generation) {
    if (generation !== this.#generation || this.#closed) throw changed();
  }

  #reset(address = this.#state.address) {
    this.#generation += 1;
    this.#apiKey = null;
    this.#adminKey = null;
    this.#state = initialState(address);
    this.#managementReads = { providers: false, groups: false };
    this.#managementErrors = { providers: null, groups: null };
    this.#connectDeadline = null;
    for (const cancel of [...this.#pending]) cancel();
  }

  disconnect() {
    this.#reset();
    return this.status();
  }

  close() {
    this.#closed = true;
    this.#reset();
  }

  async connect(options = {}) {
    this.#assertOpen();
    this.#reset();
    const generation = this.#generation;
    try {
      inputObject(options, ['address', 'apiKey', 'adminKey']);
      this.#state.address = addressOf(
        options.address === undefined ? DEFAULT_ADDRESS : options.address,
      );
      this.#apiKey = keyOf(options.apiKey);
      this.#adminKey = keyOf(options.adminKey);
      this.#connectDeadline = performance.now() + 20_000;
      options = null;
      // Identity is always anonymous, even when both keys were configured.
      const root = await this.#request(generation, '/', null);
      this.#assertGeneration(generation);
      if (
        !record(root) ||
        root.name !== 'magpie' ||
        typeof root.version !== 'string' ||
        root.version.length === 0 ||
        root.version.length > 128 ||
        CONTROLS.test(root.version)
      )
        throw failure(502, 'MAGPIE_IDENTITY_MISMATCH', '此地址未返回有效的 Magpie 网关标识。');
      this.#state.connected = true;
      this.#state.version = root.version;
      this.#state.checkedAt = new Date().toISOString();
      const probes = [this.models(), this.usage({ period: 'today', tz: 'UTC' })];
      if (this.#adminKey) {
        probes.push(this.providers(), this.groups());
      } else {
        this.#setChannel(
          'management',
          failure(502, 'MAGPIE_ADMIN_KEY_REQUIRED', '管理读取需单独配置 adminKey。'),
        );
      }
      await Promise.allSettled(probes);
      this.#assertGeneration(generation);
      this.#connectDeadline = null;
      return this.status();
    } catch (error) {
      if (generation !== this.#generation || this.#closed) throw changed();
      this.#reset();
      if (error instanceof AppError) throw error;
      throw failure(502, 'MAGPIE_INVALID_RESPONSE', 'Magpie 接入验证失败。');
    }
  }

  #setChannel(channel, error = null, endpoint = null) {
    this.#state.channels[channel] = {
      state: error ? stateOf(error) : 'ready',
      error: error ? { code: error.code, message: error.message } : null,
    };
    if (channel === 'models') this.#state.capabilities.modelsRead = !error;
    if (channel === 'usage') this.#state.capabilities.usageRead = !error;
    if (channel === 'management') {
      if (endpoint) {
        this.#managementReads[endpoint] = !error;
        this.#managementErrors[endpoint] = error;
      } else {
        this.#managementReads = { providers: !error, groups: !error };
        this.#managementErrors = { providers: error, groups: error };
      }
      this.#state.capabilities.providersRead = this.#managementReads.providers;
      this.#state.capabilities.groupsRead = this.#managementReads.groups;
      const partialError = this.#managementErrors.providers ?? this.#managementErrors.groups;
      this.#state.channels.management = {
        state: Object.values(this.#managementReads).some(Boolean)
          ? 'ready'
          : partialError
            ? stateOf(partialError)
            : 'not_connected',
        error: partialError ? { code: partialError.code, message: partialError.message } : null,
      };
    }
  }

  async #read(channel, path, project, endpoint = null) {
    this.#assertOpen();
    if (!this.#state.connected) throw failure(409, 'MAGPIE_NOT_CONNECTED', 'Magpie 尚未连接。');
    const generation = this.#generation;
    try {
      const key = channel === 'management' ? this.#adminKey : this.#apiKey;
      if (channel === 'management' && !key)
        throw failure(502, 'MAGPIE_ADMIN_KEY_REQUIRED', '管理读取需单独配置 adminKey。');
      const body = await this.#request(generation, path, key);
      this.#assertGeneration(generation);
      const result = project(body);
      this.#setChannel(channel, null, endpoint);
      return result;
    } catch (error) {
      this.#assertGeneration(generation);
      const safe =
        error instanceof AppError
          ? error
          : failure(502, 'MAGPIE_INVALID_RESPONSE', 'Magpie 返回的数据格式无效。');
      this.#setChannel(channel, safe, endpoint);
      throw safe;
    }
  }

  models() {
    return this.#read('models', '/v1/models', modelsOf);
  }

  async usage(options = {}) {
    // An async function keeps validation failures asynchronous while capturing
    // this connection generation now, not in a later microtask after reconnect.
    const { period, tz } = usageOptions(options);
    return this.#read('usage', `/v1/magpie/usage?${new URLSearchParams({ period, tz })}`, (body) =>
      usageOf(body, period),
    );
  }

  providers() {
    return this.#read('management', '/v1/magpie/admin/providers', providersOf, 'providers');
  }

  groups() {
    return this.#read('management', '/v1/magpie/admin/routing-groups', groupsOf, 'groups');
  }

  #request(generation, path, key) {
    this.#assertGeneration(generation);
    if (this.#pending.size >= MAX_CONCURRENT_REQUESTS)
      return Promise.reject(failure(503, 'MAGPIE_BUSY', 'Magpie 同时读取请求已达 8 个。'));
    const timeoutMs =
      this.#connectDeadline === null
        ? this.#timeoutMs
        : Math.min(this.#timeoutMs, this.#connectDeadline - performance.now());
    if (timeoutMs <= 0)
      return Promise.reject(failure(504, 'MAGPIE_TIMEOUT', 'Magpie 读取请求超过总时限。'));
    const url = new URL(path, this.#state.address);
    return new Promise((resolve, reject) => {
      let request;
      let response;
      let done = false;
      let timer;
      let chunks = [];
      const finish = (error, body) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.#pending.delete(cancel);
        chunks = [];
        if (error) {
          reject(error);
          response?.destroy();
          request?.destroy();
        } else {
          resolve(body);
        }
      };
      const cancel = () => finish(changed());
      this.#pending.add(cancel);
      timer = setTimeout(
        () => finish(failure(504, 'MAGPIE_TIMEOUT', 'Magpie 读取请求超过总时限。')),
        timeoutMs,
      );
      try {
        const headers = { Accept: 'application/json' };
        if (key) headers.Authorization = `Bearer ${key}`;
        request = (url.protocol === 'https:' ? https : http).request(
          url,
          {
            method: 'GET',
            headers,
            agent: false,
            maxHeaderSize: 16 * 1024,
            ...(url.hostname === 'localhost' ? { lookup: loopbackLookup } : {}),
          },
          (incoming) => {
            response = incoming;
            if (done) {
              incoming.destroy();
              return;
            }
            if (incoming.statusCode !== 200) {
              finish(httpFailure(incoming.statusCode));
              return;
            }
            const type = incoming.headers['content-type'];
            if (
              typeof type !== 'string' ||
              !/^application\/(?:json|[a-z0-9!#$&^_.+-]+\+json)(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i.test(
                type,
              ) ||
              (incoming.headers['content-encoding'] &&
                incoming.headers['content-encoding'] !== 'identity')
            ) {
              finish(failure(502, 'MAGPIE_INVALID_CONTENT_TYPE', 'Magpie 响应须为 UTF-8 JSON。'));
              return;
            }
            const length = incoming.headers['content-length'];
            if (length !== undefined && Number(length) > this.#maxResponseBytes) {
              finish(failure(502, 'MAGPIE_RESPONSE_TOO_LARGE', 'Magpie 响应超过字节上限。'));
              return;
            }
            let bytes = 0;
            incoming.on('data', (chunk) => {
              if (done) return;
              bytes += chunk.length;
              if (bytes > this.#maxResponseBytes) {
                finish(failure(502, 'MAGPIE_RESPONSE_TOO_LARGE', 'Magpie 响应超过字节上限。'));
                return;
              }
              chunks.push(chunk);
            });
            incoming.on('error', () =>
              finish(failure(502, 'MAGPIE_RESPONSE_INTERRUPTED', 'Magpie 响应在完成前中断。')),
            );
            incoming.on('aborted', () =>
              finish(failure(502, 'MAGPIE_RESPONSE_INTERRUPTED', 'Magpie 响应在完成前中断。')),
            );
            incoming.on('end', () => {
              if (done) return;
              if (!incoming.complete) {
                finish(failure(502, 'MAGPIE_RESPONSE_INTERRUPTED', 'Magpie 响应在完成前中断。'));
                return;
              }
              try {
                const text = new TextDecoder('utf-8', { fatal: true }).decode(
                  Buffer.concat(chunks, bytes),
                );
                const body = JSON.parse(text);
                this.#assertGeneration(generation);
                finish(null, body);
              } catch (error) {
                finish(error?.code === 'MAGPIE_CONNECTION_CHANGED' ? error : invalidResponse());
              }
            });
          },
        );
        request.on('error', () =>
          finish(failure(503, 'MAGPIE_UNAVAILABLE', 'Magpie 网关连接暂不可用。')),
        );
        request.end();
      } catch {
        finish(failure(503, 'MAGPIE_UNAVAILABLE', 'Magpie 网关连接暂不可用。'));
      }
    });
  }
}

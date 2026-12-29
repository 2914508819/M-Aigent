import { createHash } from 'node:crypto';
import path from 'node:path';
import { AppError, parseRetryAfterSec } from './errors.mjs';
import { sanitizeUpstreamMessage } from './magpie-runtime.mjs';
import {
  DirectProviderStore,
  directChat,
  directChatStream,
  responsesInput,
  responsesTools,
  toolCallsFromResponsesOutput,
  usageOf as normalizeUsage,
} from './direct-providers.mjs';

const MAX_ITEMS = 5_000;
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/u;
const own = (value, key) => Object.hasOwn(value, key);
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const failure = (status, code, message) => new AppError(status, code, message);
const invalidInput = () => failure(400, 'MAGPIE_INVALID_INPUT', 'Magpie 管理参数格式无效。');
const invalidResponse = () =>
  failure(502, 'MAGPIE_INVALID_RESPONSE', 'Magpie 返回的数据结构无效。');
const changed = () => failure(409, 'MAGPIE_CONNECTION_CHANGED', 'Magpie 私有实例已停止或更换。');
const stopped = () => failure(499, 'MODEL_STREAM_STOPPED', '已停止生成。');
const now = () => new Date().toISOString();

// Stream-retry (3.5.7, merged from the phone-side 3.5.3 slot; the
// 3.4.8 self-written rule): an upstream streaming request that fails
// with 503 before any output is retried at most twice, backing off
// 1s then 2s. Retry-After over 10s means do not retry at all. Any
// output already emitted (answer or reasoning) forbids a retry, so a
// replay can never duplicate visible text. 503 never takes the
// tools-fallback path (3.5.2) — it comes here instead.
export const STREAM_RETRY_DELAYS_MS = Object.freeze([1_000, 2_000]);
export const STREAM_RETRY_AFTER_MAX_SEC = 10;
// Local 503s are not upstream failures: retrying them as if the model
// provider blinked would just spin against a closed/busy gateway.
const LOCAL_503_CODES = new Set([
  'MAGPIE_BUSY',
  'MAGPIE_UNAVAILABLE',
  'MAGPIE_MANAGEMENT_CLOSED',
  'MAGPIE_RUNTIME_CLOSED',
  'MAGPIE_NOT_RUNNING',
  'MODEL_STREAM_STOPPED',
]);

export function streamRetryable503(error) {
  if (!error || LOCAL_503_CODES.has(error.code)) return false;
  const statusFromMessage = /HTTP\s+(\d{3})/u.exec(error?.message ?? '')?.[1];
  const upstreamStatus = Number(
    error?.details?.upstreamStatus ??
      error?.upstreamStatus ??
      statusFromMessage ??
      error?.status,
  );
  if (upstreamStatus !== 503) return false;
  const retryAfterSec = parseRetryAfterSec(
    error?.details?.retryAfterSec ?? error?.retryAfterSec ?? error?.retryAfter,
  );
  return retryAfterSec === null || retryAfterSec <= STREAM_RETRY_AFTER_MAX_SEC;
}

const sleepAbortable = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(stopped());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(stopped());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

// Never copy an upstream cause, URL query or filesystem path. A sanitized
// upstream management message is surfaced so a refused save says why.
const ERROR_MESSAGES = Object.freeze({
  MAGPIE_BINARY_MISSING: '内置 Magpie 尚未构建，请先运行 npm run build:magpie。',
  MAGPIE_DATA_INVALID: '内置 Magpie 数据目录无效。',
  MAGPIE_DATA_LOCKED: '内置 Magpie 数据目录正在使用。',
  MAGPIE_START_FAILED: '内置 Magpie 启动失败。',
  MAGPIE_START_TIMEOUT: '内置 Magpie 启动超时。',
  MAGPIE_START_CHANGED: '内置 Magpie 启动已停止或更换。',
  MAGPIE_EXITED: '内置 Magpie 进程已退出。',
  MAGPIE_RUNTIME_CLOSED: '内置 Magpie 运行时已关闭。',
  MAGPIE_NOT_RUNNING: '内置 Magpie 尚未运行。',
  MAGPIE_IDENTITY_MISMATCH: '内置 Magpie 标识验证失败。',
  MAGPIE_WEB_AUTH_FAILED: '内置 Magpie 管理登录失败。',
  MAGPIE_UNAVAILABLE: '内置 Magpie 暂不可用。',
  MAGPIE_BUSY: '内置 Magpie 请求已达并发上限。',
  MAGPIE_TIMEOUT: '内置 Magpie 请求超时。',
  MAGPIE_RESPONSE_TOO_LARGE: '内置 Magpie 响应超过大小限制。',
  MAGPIE_RESPONSE_INTERRUPTED: '内置 Magpie 响应中断。',
  MAGPIE_INVALID_CONTENT_TYPE: '内置 Magpie 响应格式无效。',
  MAGPIE_INVALID_RESPONSE: 'Magpie 返回的数据结构无效。',
  MAGPIE_MANAGEMENT_FAILED: '内置 Magpie 管理请求失败。',
  // Without these, safeError rewrote them as MAGPIE_MANAGEMENT_FAILED
  // and a too-large gateway body read as a broken proxy (3.3.6).
  MAGPIE_REQUEST_TOO_LARGE: '对话内容太长，超过 Magpie 代理的请求大小限制。',
  MAGPIE_INVALID_PATH: '内置 Magpie 请求路径无效。',
  MAGPIE_INVALID_METHOD: '内置 Magpie 请求方法无效。',
  MAGPIE_INVALID_BODY: '内置 Magpie 请求正文无效。',
  MAGPIE_INVALID_REQUEST: '内置 Magpie 请求参数无效。',
  MAGPIE_INVALID_TIMEOUT: '内置 Magpie 请求时限无效。',
  MAGPIE_INVALID_QUERY: '内置 Magpie 请求查询参数无效。',
  MAGPIE_AUTH_REQUIRED: '内置 Magpie 通道凭据验证失败。',
  MAGPIE_FORBIDDEN: '内置 Magpie 通道权限验证失败。',
  MAGPIE_UNSUPPORTED: '内置 Magpie 当前版本未提供此通道。',
  MODEL_NOT_CONFIGURED: '尚未配置可用模型：请先在路由页添加供应商和模型。',
  MODEL_EMPTY_RESPONSE: '模型返回了空回复。',
});

// Upstream status / retry-after ride in details (never the raw error):
// the tools-fallback rule (3.5.2) and stream-retry (3.5.7) both key
// off the real upstream status, which the runtime reports as
// error.upstreamStatus while the AppError status stays 502.
function upstreamDetails(error) {
  const details = {};
  const status = Number(error?.details?.upstreamStatus ?? error?.upstreamStatus);
  if (Number.isInteger(status) && status >= 400 && status <= 599)
    details.upstreamStatus = status;
  const retryAfterSec = parseRetryAfterSec(
    error?.details?.retryAfterSec ?? error?.retryAfterSec ?? error?.retryAfter,
  );
  if (retryAfterSec !== null) details.retryAfterSec = retryAfterSec;
  return details;
}

function safeError(error, { upstreamCode: allowUpstreamCode = false } = {}) {
  const upstreamCode =
    allowUpstreamCode &&
    typeof error?.code === 'string' &&
    /^[a-z][a-z0-9_.-]{0,63}$/u.test(error.code)
      ? error.code
      : null;
  if (upstreamCode) {
    // Keep the upstream's own reason (e.g. client_not_allowed's
    // explanation), sanitized — the bare code sent the user hunting
    // for a proxy bug that was really an upstream refusal.
    const reason = sanitizeUpstreamMessage(error?.upstreamMessage);
    const wrapped = failure(
      502,
      upstreamCode,
      reason
        ? `模型网关请求失败（${upstreamCode}）：${reason}`
        : `模型网关请求失败（${upstreamCode}）。`,
    );
    wrapped.details = upstreamDetails(error);
    return wrapped;
  }
  const code = own(ERROR_MESSAGES, error?.code) ? error.code : 'MAGPIE_MANAGEMENT_FAILED';
  const status =
    Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599
      ? error.status
      : 502;
  const upstreamMessage =
    code === 'MAGPIE_MANAGEMENT_FAILED'
      ? sanitizeUpstreamMessage(error?.upstreamMessage)
      : code === 'MAGPIE_EXITED'
        ? // Runtime message already carries exit code + sanitized output
          // tail (e.g. linker64 refusing a non-PIE binary); surface it
          // instead of the bare generic line.
          sanitizeUpstreamMessage(error?.message?.replace(/^内置 Magpie 进程已退出/u, ''))
        : null;
  const wrapped = failure(
    status,
    code,
    upstreamMessage
      ? `${ERROR_MESSAGES[code].replace(/。$/u, '')}：${upstreamMessage}`
      : ERROR_MESSAGES[code],
  );
  wrapped.details = upstreamDetails(error);
  return wrapped;
}

function inputObject(value, keys) {
  if (!record(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value)))
    throw invalidInput();
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!keys.includes(key) || !own(descriptor, 'value')) throw invalidInput();
  }
  return value;
}

function text(value, { max = 512, empty = false, response = false } = {}) {
  if (typeof value !== 'string' || value.length > max || CONTROLS.test(value) || (!empty && !value))
    throw response ? invalidResponse() : invalidInput();
  return value;
}
const outText = (value, fallback = '', max = 512) =>
  text(value === undefined || value === null ? fallback : value, {
    max,
    empty: true,
    response: true,
  });
function array(value, { max = MAX_ITEMS, response = false, optional = false } = {}) {
  if (optional && value == null) return [];
  if (!Array.isArray(value) || value.length > max)
    throw response ? invalidResponse() : invalidInput();
  return value;
}
function object(value) {
  if (!record(value)) throw invalidResponse();
  return value;
}
function strings(value, { max = MAX_ITEMS, size = 512, response = false } = {}) {
  return array(value, { max, response }).map((entry) => text(entry, { max: size, response }));
}
function unique(values, response = false) {
  if (new Set(values).size !== values.length) throw response ? invalidResponse() : invalidInput();
  return values;
}
function rows(value) {
  const result = array(value, { response: true });
  unique(
    result.map((row) => text(object(row).id, { response: true })),
    true,
  );
  return result;
}
function bool(value) {
  if (typeof value !== 'boolean') throw invalidInput();
  return value;
}
function integer(value, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw invalidInput();
  return value;
}
function choice(value, choices) {
  if (!choices.includes(value)) throw invalidInput();
  return value;
}
function idOf(value, group = false) {
  text(value, { max: 128 });
  if (!(group ? /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/u : /^[a-z0-9]+(?:-[a-z0-9]+)*$/u).test(value))
    throw invalidInput();
  return value;
}
function modelID(value) {
  text(value);
  if (/\s|#/u.test(value)) throw invalidInput();
  return value;
}
function memberID(value) {
  modelID(value);
  if (!/^[^/]+\/.+$/u.test(value)) throw invalidInput();
  return value;
}
function endpoint(value) {
  text(value, { max: 2_048, empty: true });
  if (!value) return value;
  try {
    const url = new URL(value);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.hash ||
      /\s/u.test(value)
    )
      throw invalidInput();
  } catch {
    throw invalidInput();
  }
  return value;
}
function routing(value, group = false) {
  text(value, { max: 128, empty: true });
  const common = [
    '',
    'order',
    'rotate',
    'usage',
    'pace',
    'weight',
    'free',
    'fast',
    'drain',
    'pace-drain',
  ];
  if (
    !common.includes(value) &&
    !(group && ['cheap', 'expiring', 'free-cheap', 'fit', 'manual'].includes(value)) &&
    !/^[A-Za-z0-9._-]+\/[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(value)
  )
    throw invalidInput();
  return value;
}
function mapOf(value, check, max = MAX_ITEMS) {
  inputObject(value, Object.keys(value ?? {}));
  const entries = Object.entries(value);
  if (entries.length > max) throw invalidInput();
  return Object.fromEntries(entries.map(([key, entry]) => [modelID(key), check(entry)]));
}
function priceOf(value) {
  inputObject(value, ['input', 'output', 'cache_read', 'cache_write', 'cache_write_1h']);
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => {
      if (typeof entry !== 'number' || !Number.isFinite(entry) || entry < 0 || entry > 1e9)
        throw invalidInput();
      return [key, entry];
    }),
  );
}
function modelPref(value) {
  const checks = {
    name: (v) => text(v, { empty: true }),
    efforts: (v) => unique(strings(v, { max: 32, size: 64 })),
    override: (v) => unique(strings(v, { max: 32, size: 64 })),
    reasonless: bool,
    images: bool,
    ownImages: bool,
    ownPrice: bool,
    fastOffered: bool,
    api: (v) => choice(v, ['', 'chat', 'responses', 'anthropic', 'gemini']),
    same: (v) => text(v, { empty: true }),
    id: (v) => text(v, { empty: true }),
    kind: (v) => choice(v, ['', 'image', 'video', 'speech', 'transcription']),
    tier: (v) => choice(v, ['', 'priority', 'ultrafast']),
    upstream: (v) => text(v, { empty: true }),
    effortBy: (v) => text(v, { empty: true }),
    price: priceOf,
  };
  inputObject(value, Object.keys(checks));
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, checks[key](entry)]));
}

const PROVIDER_KEYS = [
  'id',
  'name',
  'preset',
  'chat',
  'responses',
  'anthropic',
  'gemini',
  'key',
  'models',
  'new',
  'from',
  'off',
  'routing',
  'affinity',
  'sink',
  'modelPrefs',
  'outputs',
  'compacts',
  'headers',
];
function providerInput(value) {
  inputObject(value, PROVIDER_KEYS);
  const result = { id: idOf(value.id) };
  for (const [key, entry] of Object.entries(value)) {
    switch (key) {
      case 'id':
        break;
      case 'name':
        result.name = text(entry, { empty: true });
        break;
      case 'preset':
        result.preset = entry === '' ? '' : idOf(entry);
        break;
      case 'from':
        result.from = idOf(entry);
        break;
      case 'key':
        result.key = text(entry, { max: 4_096, empty: true });
        break;
      case 'chat':
      case 'responses':
      case 'anthropic':
      case 'gemini':
        result[key] = endpoint(entry);
        break;
      case 'new':
      case 'off':
      case 'sink':
        result[key] = bool(entry);
        break;
      case 'affinity':
        result.affinity = choice(entry, ['', 'session', 'turn', 'off', 'strict']);
        break;
      case 'routing':
        result.routing = routing(entry);
        break;
      case 'models': {
        const models = array(entry);
        result.models = models.every((m) => typeof m === 'string')
          ? unique(models.map(modelID))
          : models.map((m) => {
              inputObject(m, ['id', 'on']);
              return { id: modelID(m.id), on: bool(m.on) };
            });
        unique(result.models.map((m) => (typeof m === 'string' ? m : m.id)));
        break;
      }
      case 'modelPrefs':
        result.modelPrefs = mapOf(entry, modelPref);
        break;
      case 'outputs':
      case 'compacts':
        result[key] = mapOf(entry, (n) => integer(n, 0, 1_000_000_000));
        break;
      case 'headers': {
        inputObject(entry, Object.keys(entry ?? {}));
        const entries = Object.entries(entry);
        if (entries.length > 32) throw invalidInput();
        result.headers = Object.fromEntries(
          entries.map(([name, val]) => {
            if (!/^[A-Za-z0-9-]+$/u.test(name)) throw invalidInput();
            text(val, { max: 1_024, empty: true });
            if (/[\r\n]/u.test(val)) throw invalidInput();
            return [name, val];
          }),
        );
        break;
      }
    }
  }
  if (result.new && result.from) throw invalidInput();
  return result;
}
function groupInput(value) {
  inputObject(value, ['id', 'name', 'routing', 'members', 'from', 'new']);
  const result = { id: idOf(value.id, true) };
  if (own(value, 'name')) result.name = text(value.name, { empty: true });
  if (own(value, 'routing')) result.routing = routing(value.routing, true);
  if (own(value, 'members')) result.members = unique(array(value.members).map(memberID));
  if (own(value, 'from')) result.from = idOf(value.from, true);
  if (own(value, 'new')) result.new = bool(value.new);
  if (result.new && result.from) throw invalidInput();
  return result;
}

// Verified in internal/settingsapi/settingsapi.go: Keys. Carry all the page's
// writable settings from a fresh read: several older choices omitted from a
// small UI patch otherwise become their zero value in Merge.
const UPSTREAM_SETTINGS_KEYS =
  `theme contrast accent colorblind reduceMotion noBird noSavings lang uiFont codeFont fallbackFont
tray dock dockWindow dockNever lightweight gpuRendering keepAwake keepAwakeDisplay noWSLAgents sessionTerminal signInLinkOnly quitNoAsk restoreOnQuit name
trayUsages trayUsage trayUsageEvery trayNoLogos trayAnthropicMark trayNoBird trayNoNumber trayPace trayNoCost trayWindows
currency totalCurrency trayCurrency chineseUnits inUncached cardHide dayStart timeZone usageAlert balanceAlert resetReminder turnDoneAlert maskAlert
proxy pluginProxy updateProxy updateSource redact redactPersonal redactKinds redactWords redactWordsAnyCase redactWordsWhole redactShape
hideRequestText noStats noUsageStats otel gatewayKeepDays gatewayKeepMB codexWarmup claudeWarmup codexWarmAt claudeWarmAt codexWarmAts claudeWarmAts
workbuddyCheckin traeCheckin minimaxCheckin qoderCheckin checkinAt replyModel conciseOutput noLoopGuard claudeLeanPrompt claudeNoExtraUsage claudeRegionHold claudeWaysOut claudePrintMode refusalRetries retryAfterCap
vision visionEffort imageGen videoGen speechToText textToSpeech imageTimeout imageResolution classifyTimeout translate groupDraft
groupSink groupFirstToken groupPatience fallback searcher searcherThen searcherEffort searchFirst noUpdatePill noWhatsNew noAutoUpdate updateEvery noAutoDownload autoRestart updateChannel`.split(
    /\s+/u,
  );
const SETTINGS_CHECKS = {
  theme: (v) => choice(v, ['', 'system', 'light', 'dark']),
  lang: (v) => choice(v, ['', 'system', 'en', 'zh']),
  redact: bool,
  redactPersonal: bool,
  redactShape: bool,
  hideRequestText: bool,
  noStats: bool,
  noUsageStats: bool,
  groupSink: bool,
  groupFirstToken: (v) => integer(v, 0, 600),
  groupPatience: (v) => integer(v, -1, 240),
};
function settingsInput(value) {
  inputObject(value, Object.keys(SETTINGS_CHECKS));
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, SETTINGS_CHECKS[key](entry)]),
  );
}
function rulesOf(value, response = false) {
  return array(value, { max: 32, response, optional: response }).map((value) => {
    if (response) object(value);
    else inputObject(value, ['kind', 'prefix', 'regex']);
    const rule = { kind: text(value.kind, { max: 24, empty: true, response }) };
    for (const [key, max] of [
      ['prefix', 64],
      ['regex', 300],
    ])
      if (own(value, key)) rule[key] = text(value[key], { max, empty: true, response });
    if (
      !response &&
      (!(rule.prefix || rule.regex) ||
        (rule.prefix && rule.regex) ||
        (rule.prefix && rule.prefix.trim().length < 3))
    )
      throw invalidInput();
    return rule;
  });
}

// Entry.Spec supports npm, git and local paths upstream (plugin/store.go).
// This public boundary intentionally accepts only bounded registry names and
// GitHub shorthand, never local paths, userinfo, arbitrary transports or URLs.
function allowedSpec(value) {
  if (typeof value !== 'string' || !value || value.length > 256 || CONTROLS.test(value))
    return false;
  if (
    /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*(?:@[A-Za-z0-9][A-Za-z0-9.+_-]{0,79})?$/u.test(
      value,
    )
  )
    return true;
  return (
    /^(?:github:)?[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*(?:#[A-Za-z0-9][A-Za-z0-9._/-]{0,127})?$/u.test(
      value,
    ) && !value.split(/[\/#]/u).includes('..')
  );
}
function pluginID(spec) {
  return allowedSpec(spec)
    ? spec
    : `restricted-${createHash('sha256').update(spec).digest('hex').slice(0, 24)}`;
}
function pluginInput(value) {
  inputObject(value, ['action', 'id', 'spec', 'on']);
  const action = choice(value.action, ['install', 'toggle', 'delete']);
  if (action === 'install') {
    inputObject(value, ['action', 'spec']);
    if (!allowedSpec(value.spec)) throw invalidInput();
    return { action, spec: value.spec };
  }
  inputObject(
    value,
    action === 'toggle' ? ['action', 'id', 'spec', 'on'] : ['action', 'id', 'spec'],
  );
  if ((own(value, 'id') ? 1 : 0) + (own(value, 'spec') ? 1 : 0) !== 1) throw invalidInput();
  const result = { action };
  if (own(value, 'id')) result.id = text(value.id, { max: 256 });
  if (own(value, 'spec')) {
    if (!allowedSpec(value.spec)) throw invalidInput();
    result.spec = value.spec;
  }
  if (action === 'toggle') result.on = bool(value.on);
  return result;
}

function providersOf(body) {
  object(body);
  if (
    (own(body, 'fileError') && typeof body.fileError !== 'string') ||
    (own(body, 'fetching') && typeof body.fetching !== 'boolean')
  )
    throw invalidResponse();
  if (body.fileError || body.fetching === true)
    throw failure(503, 'MAGPIE_PARTIAL_RESPONSE', 'Magpie 供应商目录尚未完整可读。');
  return {
    providers: rows(body.providers).map((p) => ({
      id: text(p.id, { response: true }),
      name: outText(p.name),
      enabled: typeof p.off === 'boolean' ? !p.off : null,
      protocols: ['chat', 'responses', 'anthropic', 'gemini'].filter(
        (key) => typeof p[key] === 'string' && !!p[key],
      ),
      models: rows(p.models)
        .filter((model) => model.on === true)
        .map((model) => model.id),
    })),
    fetchedAt: now(),
  };
}
function groupsOf(body) {
  return {
    groups: rows(object(body).groups).map((g) => ({
      id: text(g.id, { response: true }),
      name: outText(g.name),
      routing: outText(g.routing, '', 128),
      members: [
        ...new Set(
          strings(g.members, { response: true }).map((ref) =>
            text(ref.split('#', 1)[0], { response: true }),
          ),
        ),
      ],
    })),
    fetchedAt: now(),
  };
}
function settingsOf(body) {
  object(body);
  const settings = {};
  for (const [key, check] of Object.entries(SETTINGS_CHECKS)) {
    const fallback = ['theme', 'lang'].includes(key)
      ? ''
      : key.startsWith('group') && key !== 'groupSink'
        ? 0
        : false;
    const value = own(body, key) ? body[key] : fallback;
    try {
      settings[key] = check(value);
    } catch {
      throw invalidResponse();
    }
  }
  return { settings, redactRules: rulesOf(body.redactRules, true), fetchedAt: now() };
}
function pluginsOf(body) {
  object(body);
  if (own(body, 'error') && typeof body.error !== 'string') throw invalidResponse();
  if (body.error) throw failure(503, 'MAGPIE_PARTIAL_RESPONSE', 'Magpie 插件目录尚未完整可读。');
  const plugins = array(body.plugins, { response: true }).map((entry) => {
    object(entry);
    const spec = text(entry.spec, { max: 2_048, response: true });
    if (own(entry, 'off') && typeof entry.off !== 'boolean') throw invalidResponse();
    if (own(entry, 'error') && typeof entry.error !== 'string') throw invalidResponse();
    const allowed = allowedSpec(spec);
    return {
      id: pluginID(spec),
      spec: allowed ? spec : '',
      on: !entry.off,
      error: entry.error ? '插件加载失败。' : null,
      title: allowed ? outText(entry.ownName, spec) || spec : '受限插件',
    };
  });
  unique(
    plugins.map((p) => p.id),
    true,
  );
  return { plugins, fetchedAt: now() };
}

// These four old Gateway DTO projections mirror magpie-adapter.mjs without
// altering that class's read-only semantics or its transport boundary.
const count = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
const amount = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
const totals = (v) => ({
  calls: count(v.calls),
  input: count(v.input),
  output: count(v.output),
  cost: amount(v.cost),
  unpriced: count(v.unpriced),
});
function timeOf(v) {
  return typeof v === 'string' &&
    v.length <= 80 &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u.test(v) &&
    Number.isFinite(Date.parse(v))
    ? v
    : null;
}
function modelsOf(body) {
  object(body);
  if (
    body.object !== 'list' ||
    !Array.isArray(body.data) ||
    (own(body, 'has_more') && typeof body.has_more !== 'boolean')
  )
    throw invalidResponse();
  if (body.has_more === true || body.data.length > MAX_ITEMS)
    throw failure(502, 'MAGPIE_MODELS_TRUNCATED', 'Magpie 模型列表不完整或超过 5000 项。');
  return {
    models: rows(body.data).map((m) => ({
      id: m.id,
      name: outText(m.display_name, m.id),
      ownedBy: outText(m.owned_by),
      contextWindow: count(own(m, 'context_window') ? m.context_window : m.context_length),
      inputModalities: strings(m.modalities == null ? [] : (object(m.modalities).input ?? []), {
        response: true,
        max: 16,
        size: 64,
      }),
      outputModalities: strings(m.modalities == null ? [] : (object(m.modalities).output ?? []), {
        response: true,
        max: 16,
        size: 64,
      }),
      toolCall: typeof m.tool_call === 'boolean' ? m.tool_call : null,
    })),
    fetchedAt: now(),
  };
}
function usageOptions(value) {
  inputObject(value, ['period', 'tz']);
  const { period = 'today', tz = 'UTC' } = value;
  choice(period, ['today', '7d', '30d']);
  text(tz, { max: 80 });
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
  } catch {
    throw invalidInput();
  }
  return { period, tz };
}
function usageOf(body, period) {
  object(body);
  if (body.period !== period) throw invalidResponse();
  const by = body.by === undefined ? null : object(body.by);
  const grouped = (v) => rows(v ?? []).map((row) => ({ id: row.id, ...totals(row) }));
  return {
    period,
    since: timeOf(body.since),
    ...totals(body),
    cacheRead: count(body.cache_read),
    cacheWrite: count(body.cache_write),
    series: array(body.series, { response: true, optional: true }).map((point) => ({
      label: outText(object(point).label, '', 80),
      time: timeOf(point.time),
      ...totals(point),
    })),
    byProvider: grouped(by ? by.provider : body.providers),
    byModel: grouped(by ? by.model : body.models),
    fetchedAt: now(),
    scope: 'gateway',
  };
}

const READS = Object.freeze({
  providers: ['/api/providers', providersOf],
  groups: ['/api/groups', groupsOf],
  settings: ['/api/settings', settingsOf],
  plugins: ['/api/plugins', pluginsOf],
});
const emptyChannel = () => ({ state: 'not_connected', error: null });
function publicOrigin(value) {
  return typeof value === 'string' &&
    /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/u.test(value) &&
    Number(value.split(':').at(-1)) <= 65_535
    ? value
    : null;
}

/** Private, owned Magpie instance. No browser-provided transport options. */
export class EmbeddedMagpieManagement {
  #runtime;
  #directStore;
  #dataDirectory;
  #generation = 0;
  #queue = Promise.resolve();
  #closed = false;
  #closePromise = null;
  #checkedAt = null;
  #error = null;
  #reads = {};
  #streamRetryDelaysMs;

  constructor(options) {
    // streamRetryDelaysMs is a test seam only; production callers omit
    // it and get the 1s/2s rule (STREAM_RETRY_DELAYS_MS).
    inputObject(options, ['runtime', 'dataDirectory', 'streamRetryDelaysMs']);
    const runtime = options.runtime;
    if (
      !runtime ||
      ['start', 'stop', 'status', 'request'].some((name) => typeof runtime[name] !== 'function')
    )
      throw invalidInput();
    if (
      options.dataDirectory !== undefined &&
      (typeof options.dataDirectory !== 'string' || !options.dataDirectory)
    )
      throw invalidInput();
    this.#runtime = runtime;
    // Direct inference config lives beside the other private data. Without
    // a data directory (unit fixtures) chat falls back to the gateway path.
    this.#dataDirectory = options.dataDirectory ?? null;
    this.#directStore = options.dataDirectory
      ? new DirectProviderStore(options.dataDirectory)
      : null;
    const delays = options.streamRetryDelaysMs;
    if (
      delays !== undefined &&
      (!Array.isArray(delays) ||
        delays.length > 2 ||
        delays.some((ms) => !Number.isFinite(ms) || ms < 0))
    )
      throw invalidInput();
    this.#streamRetryDelaysMs = delays ?? STREAM_RETRY_DELAYS_MS;
    this.#reset();
  }

  #reset() {
    this.#reads = Object.fromEntries(
      ['models', 'usage', ...Object.keys(READS)].map((key) => [key, emptyChannel()]),
    );
    this.#checkedAt = null;
    this.#error = null;
  }

  status() {
    let runtime;
    try {
      runtime = object(this.#runtime.status());
    } catch {
      runtime = { state: 'failed', error: {} };
    }
    const states = ['stopped', 'starting', 'running', 'stopping', 'failed'];
    const state = states.includes(runtime.state) ? runtime.state : 'failed';
    const connected = !this.#closed && state === 'running' && !this.#error;
    const error = this.#error ?? (runtime.error ? safeError(runtime.error) : null);
    const exposeError = (e) => (e ? { code: e.code, message: e.message } : null);
    const ready = (key) => connected && this.#reads[key].state === 'ready';
    const management = Object.keys(READS).map((key) => this.#reads[key]);
    const firstError = management.find((channel) => channel.error)?.error ?? null;
    const channel = (key) => (connected ? this.#reads[key] : emptyChannel());
    const version =
      typeof runtime.version === 'string' &&
      runtime.version.length <= 128 &&
      !CONTROLS.test(runtime.version)
        ? runtime.version
        : null;
    return structuredClone({
      mode: 'embedded',
      state,
      pid: Number.isSafeInteger(runtime.pid) && runtime.pid > 0 ? runtime.pid : null,
      connected,
      address: publicOrigin(runtime.address),
      webAddress: publicOrigin(runtime.webAddress),
      version,
      error: exposeError(error),
      checkedAt: this.#checkedAt,
      inference: 'not_tested',
      channels: {
        models: channel('models'),
        usage: channel('usage'),
        management: connected
          ? {
              state: management.some((c) => c.state === 'ready')
                ? 'ready'
                : firstError
                  ? 'unavailable'
                  : 'not_connected',
              error: firstError,
            }
          : emptyChannel(),
      },
      capabilities: {
        modelsRead: ready('models'),
        usageRead: ready('usage'),
        providersRead: ready('providers'),
        groupsRead: ready('groups'),
        redactionRead: ready('settings'),
        pluginsRead: ready('plugins'),
        write: Object.keys(READS).every(ready),
      },
    });
  }

  #assertOpen() {
    if (this.#closed) throw failure(503, 'MAGPIE_MANAGEMENT_CLOSED', 'Magpie 管理实例已关闭。');
  }
  #assertGeneration(generation) {
    if (this.#closed || generation !== this.#generation) throw changed();
  }
  #assertRunning() {
    this.#assertOpen();
    if (!this.status().connected)
      throw failure(409, 'MAGPIE_NOT_RUNNING', '内置 Magpie 尚未运行。');
  }
  // Self-heal: a crashed/self-updated child is restarted by the runtime
  // on demand instead of every request failing MAGPIE_NOT_RUNNING.
  async #ensureRunning() {
    this.#assertOpen();
    if (this.status().connected) return;
    if (typeof this.#runtime.ensureRunning === 'function') {
      try {
        await this.#runtime.ensureRunning();
      } catch (error) {
        throw safeError(error);
      }
      return;
    }
    this.#assertRunning();
  }
  #serialize(task, { running = true } = {}) {
    this.#assertOpen();
    const generation = this.#generation;
    const next = this.#queue.then(async () => {
      this.#assertGeneration(generation);
      if (running) await this.#ensureRunning();
      this.#assertGeneration(generation);
      return task(generation);
    });
    this.#queue = next.catch(() => {});
    return next;
  }

  async #start(generation) {
    this.#reset();
    try {
      await this.#runtime.start();
      this.#assertGeneration(generation);
      this.#checkedAt = now();
      await Promise.allSettled([
        this.models(),
        this.usage(),
        ...Object.keys(READS).map((key) => this[key]()),
      ]);
      this.#assertGeneration(generation);
      return this.status();
    } catch (error) {
      this.#assertGeneration(generation);
      this.#error = safeError(error);
      throw this.#error;
    }
  }
  async initialize() {
    try {
      return await this.connect({});
    } catch {
      return this.status();
    }
  }
  async connect(value = {}) {
    inputObject(value, []);
    return this.#serialize((generation) => this.#start(generation), { running: false });
  }
  async disconnect() {
    this.#assertOpen();
    ++this.#generation;
    this.#reset();
    const stopping = Promise.resolve().then(() => this.#runtime.stop());
    // Stop immediately, invalidating outstanding work, but make a subsequent
    // connect wait until both the old queue and this stop have settled.
    this.#queue = Promise.allSettled([this.#queue, stopping]).then(() => {});
    try {
      await stopping;
    } catch (error) {
      this.#error = safeError(error);
      throw this.#error;
    }
    return this.status();
  }
  close() {
    if (this.#closePromise) return this.#closePromise;
    this.#closed = true;
    ++this.#generation;
    this.#reset();
    this.#closePromise = (async () => {
      try {
        if (typeof this.#runtime.close === 'function') await this.#runtime.close();
        else await this.#runtime.stop();
        await this.#queue;
      } catch (error) {
        this.#error = safeError(error);
        throw this.#error;
      }
    })();
    return this.#closePromise;
  }

  async #request(
    generation,
    requestPath,
    options = { method: 'GET' },
    gateway = false,
    { upstreamCode = false, signal } = {},
  ) {
    if (signal?.aborted) throw stopped();
    this.#assertGeneration(generation);
    try {
      const transport = signal ? { ...options, signal } : options;
      const result = gateway
        ? await this.#runtime.gatewayRequest(requestPath, transport)
        : await this.#runtime.request(requestPath, transport);
      // A stop that landed while the reply was in flight wins over
      // the generation token: report 已停止生成， not a token failure.
      if (signal?.aborted) throw stopped();
      this.#assertGeneration(generation);
      return result;
    } catch (error) {
      if (signal?.aborted || error?.code === 'MODEL_STREAM_STOPPED') throw stopped();
      this.#assertGeneration(generation);
      throw safeError(error, { upstreamCode });
    }
  }
  async #read(
    key,
    path,
    project,
    { raw = false, gateway = false, generation = this.#generation } = {},
  ) {
    await this.#ensureRunning();
    try {
      const body = await this.#request(generation, path, { method: 'GET' }, gateway);
      const dto = project(body);
      this.#reads[key] = { state: 'ready', error: null };
      return raw ? body : dto;
    } catch (error) {
      this.#assertGeneration(generation);
      const safe = error instanceof AppError ? error : invalidResponse();
      this.#reads[key] = {
        state: 'unavailable',
        error: { code: safe.code, message: safe.message },
      };
      throw safe;
    }
  }
  #resource(key, options) {
    const [path, project] = READS[key];
    return this.#read(key, path, project, options);
  }
  providers() {
    return this.#resource('providers');
  }
  groups() {
    return this.#resource('groups');
  }
  settings() {
    return this.#resource('settings');
  }
  plugins() {
    return this.#resource('plugins');
  }
  models() {
    // Model selection reads Magpie's own service interface: the gateway
    // /v1/models catalog of configured provider/model pairs.
    return this.#read('models', '/v1/models', modelsOf, { gateway: true });
  }

  // Full native Magpie web UI through the app server, same-origin.
  get webProxyAvailable() {
    // Available even while the child is down: proxyWeb self-heals by
    // restarting it. Explicit disconnect still fails inside the runtime.
    return typeof this.#runtime.proxyWeb === 'function';
  }
  proxyWeb(request, response, upstreamPath, options) {
    this.#assertOpen();
    return this.#runtime.proxyWeb(request, response, upstreamPath, options);
  }
  proxyUpgrade(request, socket, head, upstreamPath) {
    if (typeof this.#runtime.proxyUpgrade !== 'function') {
      socket.destroy();
      return;
    }
    return this.#runtime.proxyUpgrade(request, socket, head, upstreamPath);
  }

  async #directTarget(model) {
    if (!this.#directStore) return null;
    // Providers added in Magpie's full UI never pass saveProvider; mirror
    // its providers.json (private data dir: magpie/config/magpie/, with
    // XDG_CONFIG_HOME=<data>/magpie/config) so they stream direct too
    // instead of falling back to the whole-reply gateway path.
    if (this.#dataDirectory) {
      for (const file of [
        path.join(this.#dataDirectory, 'magpie', 'config', 'magpie', 'providers.json'),
        path.join(this.#dataDirectory, 'magpie', 'config', 'providers.json'),
      ]) {
        if ((await this.#directStore.syncFromMagpieFile(file).catch(() => 0)) > 0) break;
      }
    }
    const providers = await this.#directStore.list();
    const entries = Object.values(providers);
    if (!entries.length) return null;
    if (model) {
      const slash = model.indexOf('/');
      if (slash > 0) {
        const entry = providers[model.slice(0, slash)];
        return entry ? { entry, modelName: model.slice(slash + 1) } : null;
      }
      const entry = entries.find((candidate) => candidate.models?.includes(model));
      return entry ? { entry, modelName: model } : null;
    }
    const entry = entries.find((candidate) => !candidate.off && candidate.models?.length);
    return entry ? { entry, modelName: entry.models[0] } : null;
  }

  #chatInput(value) {
    inputObject(value, [
      'model',
      'messages',
      'tools',
      'channel',
      'reasoningEffort',
      'fastMode',
      'toolsFallback',
    ]);
    // 3.2.7: a long tool loop must not die whole-round on one
    // oversize/control-char message (device: MAGPIE_INVALID_INPUT
    // after 28 steps — tool output with ANSI/control bytes, a
    // >64k history reply, or >200 loop messages each hard-failed
    // the round). Sanitize + truncate with a marker instead;
    // only structural invalidity still throws.
    const cleanText = (content, { allowEmpty = false } = {}) => {
      if (typeof content !== 'string' || (!allowEmpty && !content))
        throw invalidInput();
      const clean = content.replace(
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu,
        '',
      );
      return clean.length > 64_000
        ? `${clean.slice(0, 64_000)}\n[内容过长已截断]`
        : clean;
    };
    const rawMessages = array(value.messages, { max: 5_000 });
    // Keep head system context + the recent tail; drop orphan
    // tool results at the cut so pairing stays valid upstream.
    const trimmed =
      rawMessages.length > 200
        ? (() => {
            const head = [];
            for (const message of rawMessages) {
              if (message?.role !== 'system' || head.length >= 8) break;
              head.push(message);
            }
            const tail = rawMessages.slice(-(200 - head.length));
            while (tail.length && tail[0]?.role === 'tool') tail.shift();
            return [...head, ...tail];
          })()
        : rawMessages;
    const messages = trimmed.map((message) => {
      inputObject(message, ['role', 'content', 'toolCalls', 'toolCallId', 'name', 'images']);
      const role = choice(message.role, ['system', 'user', 'assistant', 'tool']);
      if (role === 'tool') {
        return {
          role,
          toolCallId: text(message.toolCallId, { max: 256 }),
          name: text(message.name ?? '', { max: 128, empty: true }),
          content: cleanText(message.content),
        };
      }
      if (message.toolCalls !== undefined) {
        if (role !== 'assistant') throw invalidInput();
        const toolCalls = array(message.toolCalls, { max: 64 }).map((call) => {
          inputObject(call, ['id', 'name', 'arguments']);
          if (!/^[A-Za-z0-9_-]{1,64}$/u.test(call.name ?? '')) throw invalidInput();
          return {
            id: text(call.id, { max: 256 }),
            name: call.name,
            arguments: cleanText(call.arguments ?? '{}', { allowEmpty: true }) || '{}',
          };
        });
        return { role, content: cleanText(message.content ?? '', { allowEmpty: true }), toolCalls };
      }
      const content = cleanText(message.content, { allowEmpty: !!message.images?.length });
      if (message.images !== undefined) {
        if (role !== 'user') throw invalidInput();
        const images = array(message.images, { max: 64 }).slice(-6).map((image) => {
          inputObject(image, ['mime', 'dataBase64']);
          if (
            !/^image\/(png|jpeg|gif|webp)$/.test(image.mime ?? '') ||
            typeof image.dataBase64 !== 'string' ||
            !image.dataBase64 ||
            image.dataBase64.length > 14 * 1024 * 1024 ||
            !/^[A-Za-z0-9+/=]+$/.test(image.dataBase64)
          )
            throw invalidInput();
          return { mime: image.mime, dataBase64: image.dataBase64 };
        });
        return { role, content, ...(images.length ? { images } : {}) };
      }
      return { role, content };
    });
    // Trailing system hints (tool-loop wrap-up / repeat warnings) are
    // legitimate last messages; rejecting them killed the whole round.
    if (!messages.length || !['user', 'tool', 'system'].includes(messages.at(-1).role))
      throw invalidInput();
    const model = value.model === undefined || value.model === '' ? null : modelID(value.model);
    let tools = null;
    if (value.tools !== undefined && value.tools !== null) {
      // Cap must stay well above the built-in catalog: 3.5.5 OCR
      // (+2) and 3.5.8 GitHub connector (+2) pushed the enabled
      // catalog to 66, and the old 64 cap rejected every tool round
      // locally as MAGPIE_INVALID_INPUT before anything went upstream
      // (device 2026-12-30, misread as an upstream tools refusal).
      tools = array(value.tools, { max: 256 }).map((tool) => {
        inputObject(tool, ['name', 'description', 'parameters']);
        if (!/^[A-Za-z0-9_-]{1,64}$/u.test(tool.name ?? '')) throw invalidInput();
        if (!record(tool.parameters)) throw invalidInput();
        return {
          name: tool.name,
          description: text(tool.description ?? '', { max: 2_000, empty: true }),
          parameters: structuredClone(tool.parameters),
        };
      });
      if (!tools.length) tools = null;
    }
    const channel =
      value.channel === undefined || value.channel === 'direct'
        ? 'direct'
        : value.channel === 'gateway'
          ? 'gateway'
          : (() => {
              throw invalidInput();
            })();
    const reasoningEffort =
      value.reasoningEffort === undefined || value.reasoningEffort === 'auto'
        ? null
        : choice(value.reasoningEffort, ['off', 'low', 'medium', 'high', 'max']);
    if (value.fastMode !== undefined && typeof value.fastMode !== 'boolean') throw invalidInput();
    // 'throw' lets the agent loop own the fallback (try the other
    // channel with tools first); default 'plain' keeps plain-chat
    // retry for callers that cannot act on a tools rejection.
    const toolsFallback =
      value.toolsFallback === undefined || value.toolsFallback === 'plain'
        ? 'plain'
        : value.toolsFallback === 'throw'
          ? 'throw'
          : (() => {
              throw invalidInput();
            })();
    return {
      messages,
      model,
      tools,
      channel,
      reasoningEffort,
      fastMode: value.fastMode === true,
      toolsFallback,
    };
  }

  // Failure text names the inference channel actually used, so a gateway
  // failure is not mistaken for a direct one (and vice versa). Code,
  // status and details are preserved for fallback logic upstream.
  #channelError(error, label) {
    if (error?.code === 'MODEL_STREAM_STOPPED') return error;
    const message =
      typeof error?.message === 'string' && error.message ? error.message : '模型调用失败。';
    if (message.includes('当前推理通道')) return error;
    const wrapped = failure(
      Number.isInteger(error?.status) ? error.status : 502,
      typeof error?.code === 'string' ? error.code : 'MODEL_CALL_FAILED',
      `${message.replace(/。$/u, '')}（当前推理通道：${label}）。`,
    );
    if (error?.details) wrapped.details = error.details;
    if (error?.toolsFallback) wrapped.toolsFallback = true;
    return wrapped;
  }

  async chatStream(value = {}, { onDelta = () => {}, onReasoning = () => {}, signal } = {}) {
    // 3.5.7 stream-retry wrapper (see STREAM_RETRY_DELAYS_MS): covers
    // both the direct stream and the gateway whole-reply path, since
    // both surface here as one streaming call to the agent loop.
    let emitted = false;
    const trackedDelta = (text) => {
      if (typeof text === 'string' && text) emitted = true;
      onDelta(text);
    };
    const trackedReasoning = (text) => {
      if (typeof text === 'string' && text) emitted = true;
      onReasoning(text);
    };
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.#chatStreamOnce(value, {
          onDelta: trackedDelta,
          onReasoning: trackedReasoning,
          signal,
        });
      } catch (error) {
        if (
          emitted ||
          signal?.aborted ||
          attempt >= this.#streamRetryDelaysMs.length ||
          !streamRetryable503(error)
        )
          throw error;
        await sleepAbortable(this.#streamRetryDelaysMs[attempt], signal);
      }
    }
  }

  async #chatStreamOnce(value = {}, { onDelta = () => {}, onReasoning = () => {}, signal } = {}) {
    const { messages, model, tools, channel, reasoningEffort, fastMode } = this.#chatInput(value);
    // Gateway channel skips direct entirely so Magpie records the
    // routing process; direct channel is direct-first as before.
    const direct = channel === 'gateway' ? null : await this.#directTarget(model);
    if (direct) {
      if (direct.entry.off)
        throw failure(409, 'MODEL_NOT_CONFIGURED', '该供应商已停用，请在路由页启用后重试。');
      let reply;
      try {
        reply = await directChatStream(direct.entry, direct.modelName, messages, {
          onDelta,
          onReasoning,
          signal,
          tools,
          reasoningEffort,
          fastMode,
        });
      } catch (error) {
        throw this.#channelError(error, '直连');
      }
      return {
        ...reply,
        model: `${direct.entry.id}/${direct.modelName}`,
        direct: true,
        protocol: direct.entry.responses ? 'responses' : 'chat',
      };
    }
    // Gateway fallback has no increment channel here: one delta at the
    // end, while the app layer heartbeats so the UI shows 正在回复。
    // Tools are still attempted through the gateway (see chat()); if the
    // upstream rejects them the reply carries toolsFallback: true.
    // The stop signal rides into chat(): pausing destroys the gateway
    // connection instead of letting Magpie run the request to
    // completion and only discarding the reply afterwards.
    const reply = await this.chat(value, { signal });
    if (signal?.aborted) throw stopped();
    if (reply.content) onDelta(reply.content);
    return reply;
  }

  async chat(value = {}, { signal } = {}) {
    if (signal?.aborted) throw stopped();
    const { messages, tools, channel, reasoningEffort, fastMode, toolsFallback } =
      this.#chatInput(value);
    let model = value.model === undefined || value.model === '' ? null : modelID(value.model);
    // Direct inference first: Magpie manages the provider, chat goes
    // straight to it. Only providers saved since direct config existed
    // have an entry; anything else falls back to the gateway path below.
    const direct = channel === 'gateway' ? null : await this.#directTarget(model);
    if (direct) {
      if (direct.entry.off)
        throw failure(409, 'MODEL_NOT_CONFIGURED', '该供应商已停用，请在路由页启用后重试。');
      let reply;
      try {
        reply = await directChat(direct.entry, direct.modelName, messages, process.env, {
          tools,
          reasoningEffort,
          fastMode,
          signal,
        });
      } catch (error) {
        throw this.#channelError(error, '直连');
      }
      return {
        ...reply,
        model: `${direct.entry.id}/${direct.modelName}`,
        direct: true,
        protocol: direct.entry.responses ? 'responses' : 'chat',
      };
    }
    await this.#ensureRunning();
    const generation = this.#generation;
    if (!model) {
      const catalog = await this.models();
      this.#assertGeneration(generation);
      model = catalog.models[0]?.id ?? null;
      if (!model)
        throw failure(
          409,
          'MODEL_NOT_CONFIGURED',
          '尚未配置可用模型：请先在路由页添加供应商和模型。',
        );
    }
    // Responses protocol end to end: chat-completions translation into a
    // responses-only upstream can hang; /v1/responses is the native path.
    // Tools ride along in responses format; if the gateway/upstream
    // rejects them we retry once as plain chat and mark toolsFallback so
    // the caller can surface it instead of pretending tools ran. Only
    // tool-suspect rejections fall back (3.5.2): a transient 503/429/504
    // or an empty reply is not evidence tools are unsupported, and
    // replaying it as plain chat killed the tool loop for the turn
    // while mislabelling the cause.
    const gatewayCall = async (withTools, plainNote = null) => {
      const flattened = withTools
        ? messages
        : messages.flatMap((message) => {
            if (message.role === 'tool')
              return [
                {
                  role: 'user',
                  content: `[工具结果 ${message.name || 'tool'}] ${message.content.slice(0, 4_000)}`,
                },
              ];
            if (message.toolCalls?.length)
              return [
                {
                  role: 'assistant',
                  content:
                    message.content ||
                    `[调用工具 ${message.toolCalls.map((call) => call.name).join('、')}]`,
                },
              ];
            return [message];
          });
      const plain = plainNote
        ? [...flattened, { role: 'system', content: plainNote }]
        : flattened;
      const body = await this.#request(
        generation,
        '/v1/responses',
        {
          method: 'POST',
          body: {
            model,
            input: responsesInput(plain),
            ...(reasoningEffort
              ? {
                  reasoning: {
                    effort:
                      reasoningEffort === 'off'
                        ? 'none'
                        : reasoningEffort === 'max'
                          ? 'xhigh'
                          : reasoningEffort,
                  },
                }
              : {}),
            ...(fastMode ? { service_tier: 'priority' } : {}),
            ...(withTools ? { tools: responsesTools(tools), tool_choice: 'auto' } : {}),
          },
          timeoutMs: 240_000,
        },
        true,
        { upstreamCode: true, signal },
      );
      const toolCalls = withTools ? toolCallsFromResponsesOutput(body?.output) : [];
      const content =
        body?.output_text ??
        (Array.isArray(body?.output)
          ? body.output
              .filter((item) => item?.type === 'message' || !item?.type)
              .flatMap((item) => (Array.isArray(item?.content) ? item.content : []))
              .filter((part) => typeof part?.text === 'string')
              .map((part) => part.text)
              .join('')
          : body?.choices?.[0]?.message?.content);
      if ((typeof content !== 'string' || !content.trim()) && toolCalls.length === 0)
        throw failure(502, 'MODEL_EMPTY_RESPONSE', '模型返回了空回复。');
      return {
        model: typeof body.model === 'string' ? body.model : model,
        content: typeof content === 'string' ? content.slice(0, 100_000) : '',
        usage: normalizeUsage(body.usage),
        toolCalls,
        direct: false,
        protocol: 'gateway',
      };
    };
    const gatewayLabel =
      channel === 'gateway' ? 'Magpie 代理' : '直连（该供应商无直连配置，已走 Magpie 网关）';
    try {
      if (!tools) return await gatewayCall(false);
      try {
        return await gatewayCall(true);
      } catch (error) {
        // Never replay as plain chat after a user stop.
        if (signal?.aborted || error?.code === 'MODEL_STREAM_STOPPED') throw stopped();
        if (
          ['MAGPIE_NOT_RUNNING', 'MODEL_NOT_CONFIGURED', 'MAGPIE_MANAGEMENT_CLOSED'].includes(
            error?.code,
          )
        )
          throw error;
        const statusFromMessage = /HTTP\s+(\d{3})/u.exec(error?.message ?? '')?.[1];
        const upstreamStatus = Number(
          error?.details?.upstreamStatus ?? statusFromMessage ?? error?.status,
        );
        const toolSuspect =
          [400, 403, 404, 422, 502].includes(upstreamStatus) &&
          error?.code !== 'MODEL_EMPTY_RESPONSE';
        // Transient upstream failure (503 billing, 429, 504, timeout):
        // surface it as-is so retry/user sees the real cause instead
        // of a plain-chat reply that silently abandons the tool task.
        if (!toolSuspect) throw error;
        const reason = `网关/上游拒绝工具参数（HTTP ${upstreamStatus}）：${String(error?.message ?? '').slice(0, 200)}`;
        if (toolsFallback === 'throw') {
          const rejected = failure(upstreamStatus, 'TOOLS_UNSUPPORTED', reason);
          rejected.details = {
            ...(error?.details ?? {}),
            upstreamStatus,
            toolsFallback: true,
          };
          rejected.toolsFallback = true;
          throw rejected;
        }
        const reply = await gatewayCall(
          false,
          '[系统提示：本轮带工具的请求被网关/上游拒绝，已回退纯聊天，你现在没有任何工具可用。' +
            '不要假装已执行、已查看或已修改任何东西；明确告诉用户本轮未执行工具、任务未完成，' +
            '并建议换一个支持工具的模型，或切换直连/网关通道后重试。]',
        );
        return { ...reply, toolsFallback: true, toolsFallbackReason: reason };
      }
    } catch (error) {
      throw this.#channelError(error, gatewayLabel);
    }
  }
  async usage(value = {}) {
    const { period, tz } = usageOptions(value);
    return this.#read(
      'usage',
      `/v1/magpie/usage?${new URLSearchParams({ period, tz })}`,
      (body) => usageOf(body, period),
      { gateway: true },
    );
  }
  #post(generation, path, body, timeoutMs) {
    return this.#request(generation, path, {
      method: 'POST',
      body,
      ...(timeoutMs ? { timeoutMs } : {}),
    });
  }

  async saveProvider(value) {
    const patch = providerInput(value);
    return this.#serialize(async (generation) => {
      const fresh = await this.#resource('providers', { raw: true, generation });
      const before = fresh.providers;
      const old = before.find((row) => row.id === (patch.from ?? patch.id));
      if (patch.from && !old) throw failure(404, 'MAGPIE_NOT_FOUND', 'Magpie 供应商已不存在。');
      if ((patch.new && old) || before.some((row) => row.id === patch.id && row !== old))
        throw failure(409, 'MAGPIE_CONFLICT', 'Magpie 供应商标识已存在。');
      const body = { ...(old ? structuredClone(old) : {}), ...patch };
      // GUI key/balanceToken are metadata objects, not Provider's string
      // credentials. Omit them: upstream keeps its actual saved credentials.
      delete body.key;
      delete body.balanceToken;
      delete body.vertex;
      if (patch.key) body.key = patch.key;
      const catalog = old?.models ?? [];
      if (own(patch, 'models')) {
        const entries = patch.models;
        const selected = entries.every((m) => typeof m === 'string')
          ? entries
          : entries.filter((m) => m.on).map((m) => m.id);
        const full = catalog.map((model) => ({ ...model, on: selected.includes(model.id) }));
        for (const id of selected)
          if (!full.some((model) => model.id === id)) full.push({ id, on: true });
        // The read contract is modelJSON[] with on, but save's Provider.Models
        // is string[]. Never POST the GUI's model objects as Models.
        body.models = full.filter((model) => model.on).map((model) => model.id);
        body.noModels = body.models.length === 0;
      } else {
        body.models =
          old && Array.isArray(old.chosen)
            ? strings(old.chosen, { response: true })
            : catalog.filter((m) => m.on).map((m) => m.id);
      }
      if (patch.modelPrefs) {
        body.modelPrefs = Object.assign(Object.create(null), old?.modelPrefs ?? {});
        for (const [id, prefs] of Object.entries(patch.modelPrefs))
          body.modelPrefs[id] = { ...(body.modelPrefs[id] ?? {}), ...prefs };
      }
      for (const key of ['outputs', 'compacts'])
        if (own(patch, key)) body[key] = { ...(old?.[key] ?? {}), ...patch[key] };
      if (own(patch, 'headers')) body.headers = { ...(old?.headers ?? {}), ...patch.headers };
      // Upstream save synchronously fetches the vendor model list (8s budget
      // in gui/providers.go) plus key prefill; the 5s default would time out
      // a slow-but-valid save and report failure for a provider it stored.
      await this.#post(generation, '/api/provider/save', body, 30_000);
      let current = await this.#resource('providers', { raw: true, generation });
      if (own(patch, 'off')) {
        const target =
          current.providers.find((row) => row.id === patch.id) ??
          current.providers.filter((row) => !before.some((previous) => previous.id === row.id))[0];
        if (!target) throw invalidResponse();
        if (target.off !== patch.off) {
          await this.#post(generation, patch.off ? '/api/provider/off' : '/api/provider/on', {
            id: target.id,
          });
          current = await this.#resource('providers', { raw: true, generation });
        }
      }
      if (this.#directStore) {
        await this.#directStore.upsert(patch.id, patch, {
          from: patch.from ?? null,
          models: body.models,
        });
      }
      return providersOf(current);
    });
  }
  async deleteProvider(value) {
    inputObject(value, ['id']);
    const id = idOf(value.id);
    return this.#serialize(async (generation) => {
      const fresh = await this.#resource('providers', { raw: true, generation });
      if (!fresh.providers.some((row) => row.id === id))
        throw failure(404, 'MAGPIE_NOT_FOUND', 'Magpie 供应商已不存在。');
      await this.#post(generation, '/api/providers/delete', { ids: [id] });
      if (this.#directStore) await this.#directStore.remove(id);
      return this.#resource('providers', { generation });
    });
  }
  async saveGroup(value) {
    const patch = groupInput(value);
    return this.#serialize(async (generation) => {
      const fresh = await this.#resource('groups', { raw: true, generation });
      const old = fresh.groups.find((row) => row.id === (patch.from ?? patch.id));
      if (patch.from && !old) throw failure(404, 'MAGPIE_NOT_FOUND', 'Magpie 路由组已不存在。');
      if ((patch.new && old) || fresh.groups.some((row) => row.id === patch.id && row !== old))
        throw failure(409, 'MAGPIE_CONFLICT', 'Magpie 路由组标识已存在。');
      const body = { ...(old ? structuredClone(old) : {}), ...patch };
      delete body.new;
      if (patch.members) {
        // A projected member loses its #account suffix. Restore *all* saved
        // pins for retained references; never broaden a pinned member to all
        // accounts because a UI saved its redacted DTO.
        body.members = patch.members.flatMap((ref) => {
          const pinned = old?.members.filter((member) => member.split('#', 1)[0] === ref);
          return pinned?.length ? pinned : [ref];
        });
      }
      if (!Array.isArray(body.members) || !body.members.length) throw invalidInput();
      await this.#post(generation, '/api/groups/save', body);
      return this.#resource('groups', { generation });
    });
  }
  async deleteGroup(value) {
    inputObject(value, ['id']);
    const id = idOf(value.id, true);
    return this.#serialize(async (generation) => {
      const fresh = await this.#resource('groups', { raw: true, generation });
      if (!fresh.groups.some((row) => row.id === id))
        throw failure(404, 'MAGPIE_NOT_FOUND', 'Magpie 路由组已不存在。');
      await this.#post(generation, '/api/groups/delete', { id });
      return this.#resource('groups', { generation });
    });
  }
  async saveSettings(value) {
    const patch = settingsInput(value);
    return this.#serialize(async (generation) => {
      const fresh = await this.#resource('settings', { raw: true, generation });
      const body = Object.fromEntries(
        UPSTREAM_SETTINGS_KEYS.filter((key) => own(fresh, key)).map((key) => [
          key,
          structuredClone(fresh[key]),
        ]),
      );
      await this.#post(generation, '/api/settings', { ...body, ...patch });
      return this.#resource('settings', { generation });
    });
  }
  async saveRedactRules(value) {
    inputObject(value, ['rules']);
    const rules = rulesOf(value.rules);
    return this.#serialize(async (generation) => {
      await this.#resource('settings', { raw: true, generation });
      await this.#post(generation, '/api/settings/redact-rules', { rules });
      return this.#resource('settings', { generation });
    });
  }
  async pluginAction(value) {
    const input = pluginInput(value);
    return this.#serialize(async (generation) => {
      const fresh = await this.#resource('plugins', { raw: true, generation });
      let spec = input.spec;
      if (input.action !== 'install') {
        const entry = fresh.plugins.find((row) =>
          input.id ? pluginID(row.spec) === input.id : row.spec === spec,
        );
        if (!entry) throw failure(404, 'MAGPIE_NOT_FOUND', 'Magpie 插件已不存在。');
        if (!allowedSpec(entry.spec)) throw invalidInput();
        spec = entry.spec;
      }
      const paths = {
        install: '/api/plugins/add',
        toggle: '/api/plugins/off',
        delete: '/api/plugins/remove',
      };
      const body = input.action === 'toggle' ? { spec, off: !input.on } : { spec };
      await this.#post(generation, paths[input.action], body);
      return this.#resource('plugins', { generation });
    });
  }
}

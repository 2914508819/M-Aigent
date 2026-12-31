import { readFile } from 'node:fs/promises';
import os from 'node:os';
import { AppError } from '../server/errors.mjs';
import { SYSTEM_BRIDGE_PROTOCOL_VERSION } from './validation.mjs';

// M-Aigent own bridge (自有桥). Two halves:
//
// 1. Host channel (this file): a loopback-only HTTP protocol a future
//    host app (Android shell / desktop shell) implements:
//      GET  /bridge/v1/health  -> { protocol, host, capabilities }
//      POST /bridge/v1/invoke  -> { ok, state, code, output, value? }
//    Credentials travel only in the X-M-Aigent-Bridge-Token header or
//    a local token file — never in the URL, argv or logs. Until a
//    host app exists, every host capability is honestly unavailable:
//    tools are registered (so the contract is visible and testable)
//    but report 待宿主接入 instead of pretending to work.
//
// 2. Service guardian (service-supervisor.mjs + scripts/bridge.mjs):
//    the bridge本体 is its own process that health-checks the
//    M-Aigent service and pulls it back up when the phone OS kills
//    it. That half works today, no host app needed.
//
// Tool naming is M-Aigent's own (host_*), approval follows the same
// permission tiers as every other tool group.

export const OWN_BRIDGE_ID = 'm-aigent-bridge';
export const OWN_BRIDGE_PROTOCOL = 1;
export const OWN_BRIDGE_DEFAULT_BASE_URL = 'http://127.0.0.1:3190';
export const OWN_BRIDGE_ENV_URL = 'MAIGENT_BRIDGE_URL';
export const OWN_BRIDGE_ENV_TOKEN = 'MAIGENT_BRIDGE_TOKEN';
export const OWN_BRIDGE_ENV_TOKEN_FILE = 'MAIGENT_BRIDGE_TOKEN_FILE';
export const OWN_BRIDGE_TOKEN_HEADER = 'x-m-aigent-bridge-token';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** Own-bridge host address: loopback only, no credentials in the URL. */
export function normalizeOwnBridgeBaseUrl(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return OWN_BRIDGE_DEFAULT_BASE_URL;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new AppError(400, 'INVALID_BRIDGE_URL', '自有桥地址应为 http(s) URL。');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new AppError(
      400,
      'INVALID_BRIDGE_URL',
      '自有桥地址仅接受不带凭据的 http(s) URL，凭据请填 token 字段。',
    );
  if (url.search || url.hash)
    throw new AppError(400, 'INVALID_BRIDGE_URL', '自有桥地址不要带 query 或片段。');
  if (!LOOPBACK_HOSTS.has(url.hostname))
    throw new AppError(
      400,
      'INVALID_BRIDGE_URL',
      '自有桥只走本机直连：地址必须是 127.0.0.1 / localhost / ::1。',
    );
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

// Capability contract the host app will implement. sideEffects uses
// the bridge three-state; requiresApproval marks privacy/action
// capabilities that need a card even in read-leaning tiers (risk
// still drives the tier decision, same as every other tool).
export const OWN_BRIDGE_CAPABILITIES = Object.freeze([
  {
    capability: 'host.device.describe',
    tool: 'host_device',
    risk: 'read',
    sideEffects: 'none',
    requiresApproval: false,
    timeoutMs: 15_000,
  },
  {
    capability: 'host.ui.dump',
    tool: 'host_ui_dump',
    risk: 'read',
    sideEffects: 'none',
    requiresApproval: false,
    timeoutMs: 15_000,
  },
  {
    capability: 'host.ui.screenshot',
    tool: 'host_screenshot',
    risk: 'read',
    sideEffects: 'none',
    requiresApproval: false,
    timeoutMs: 30_000,
  },
  {
    // ML Kit OCR (3.5.5, component since 3.5.6): Chinese on-device model over a
    // full-resolution accessibility screenshot; read-only looking.
    capability: 'host.ui.ocr',
    tool: 'host_ocr',
    risk: 'read',
    sideEffects: 'none',
    requiresApproval: false,
    timeoutMs: 45_000,
  },
  {
    // Locate chain (3.5.5): 定位模式三档 （控件树 | 自动 default |
    // OCR识别） chosen by the user in host 设置； read-only.
    capability: 'host.ui.locate',
    tool: 'host_locate',
    risk: 'read',
    sideEffects: 'none',
    requiresApproval: false,
    timeoutMs: 45_000,
  },
  {
    capability: 'host.ui.tap',
    tool: 'host_click',
    risk: 'write',
    sideEffects: 'unknown',
    requiresApproval: true,
    timeoutMs: 20_000,
  },
  {
    capability: 'host.ui.input',
    tool: 'host_type',
    risk: 'write',
    sideEffects: 'unknown',
    requiresApproval: true,
    timeoutMs: 20_000,
  },
  {
    capability: 'host.ui.key',
    tool: 'host_key',
    risk: 'write',
    sideEffects: 'unknown',
    requiresApproval: true,
    timeoutMs: 20_000,
  },
  {
    capability: 'host.ui.swipe',
    tool: 'host_swipe',
    risk: 'write',
    sideEffects: 'unknown',
    requiresApproval: true,
    timeoutMs: 20_000,
  },
  {
    capability: 'host.app.list',
    tool: 'host_apps',
    risk: 'read',
    sideEffects: 'none',
    requiresApproval: false,
    timeoutMs: 15_000,
  },
  {
    capability: 'host.app.launch',
    tool: 'host_launch',
    risk: 'execute',
    sideEffects: 'unknown',
    requiresApproval: true,
    timeoutMs: 30_000,
  },
  {
    // Root channel (3.1.5): resident su shell in the host, revived
    // on use once the user grants root on the 能力 page. Supersedes
    // the Shizuku/wireless-debugging rung — root > adb.
    capability: 'host.root.exec',
    tool: 'host_root',
    risk: 'execute',
    sideEffects: 'unknown',
    requiresApproval: true,
    timeoutMs: 135_000,
  },
  // Virtual screen (3.2.0): root daemon in the host APK creates a
  // background virtual display; status/see are reads, the rest
  // act on the virtual screen only (main screen untouched).
  ...[
    ['host.vscreen.status', 'host_vscreen_status', 'read', 'none', false, 20_000],
    ['host.vscreen.create', 'host_vscreen_create', 'write', 'unknown', true, 45_000],
    ['host.vscreen.launch', 'host_vscreen_launch', 'write', 'unknown', true, 45_000],
    ['host.vscreen.see', 'host_vscreen_see', 'read', 'none', false, 30_000],
    ['host.vscreen.dump', 'host_vscreen_dump', 'read', 'none', false, 30_000],
    ['host.vscreen.tap', 'host_vscreen_tap', 'write', 'unknown', true, 30_000],
    ['host.vscreen.swipe', 'host_vscreen_swipe', 'write', 'unknown', true, 30_000],
    ['host.vscreen.type', 'host_vscreen_type', 'write', 'unknown', true, 60_000],
    ['host.vscreen.key', 'host_vscreen_key', 'write', 'unknown', true, 30_000],
    ['host.vscreen.close', 'host_vscreen_close', 'write', 'idempotent', true, 30_000],
  ].map(([capability, tool, risk, sideEffects, requiresApproval, timeoutMs]) => ({
    capability, tool, risk, sideEffects, requiresApproval, timeoutMs,
  })),
  {
    capability: 'host.clipboard.read',
    tool: 'host_clipboard_read',
    risk: 'read',
    sideEffects: 'none',
    requiresApproval: true,
    timeoutMs: 15_000,
  },
  {
    capability: 'host.clipboard.write',
    tool: 'host_clipboard_write',
    risk: 'write',
    sideEffects: 'unknown',
    requiresApproval: true,
    timeoutMs: 15_000,
  },
  {
    capability: 'host.notify',
    tool: 'host_notify',
    risk: 'write',
    sideEffects: 'unknown',
    requiresApproval: false,
    timeoutMs: 15_000,
  },
  {
    // Task-end system notification (3.0.4): server-initiated only,
    // deliberately no model tool spec (like browser preview), so
    // the AI cannot post task notifications itself. The host posts
    // it only while the app is not in the foreground.
    capability: 'host.task.notify',
    tool: 'host_task_notify',
    risk: 'write',
    sideEffects: 'idempotent',
    requiresApproval: false,
    timeoutMs: 5_000,
  },
  {
    capability: 'host.browser.open',
    tool: 'browser_open',
    risk: 'write',
    sideEffects: 'unknown',
    requiresApproval: true,
    timeoutMs: 45_000,
  },
  {
    capability: 'host.browser.read',
    tool: 'browser_read',
    risk: 'read',
    sideEffects: 'none',
    requiresApproval: false,
    timeoutMs: 20_000,
  },
  {
    capability: 'host.browser.click',
    tool: 'browser_click',
    risk: 'write',
    sideEffects: 'unknown',
    requiresApproval: true,
    timeoutMs: 25_000,
  },
  {
    capability: 'host.browser.type',
    tool: 'browser_type',
    risk: 'write',
    sideEffects: 'unknown',
    requiresApproval: true,
    timeoutMs: 25_000,
  },
  {
    capability: 'host.browser.screenshot',
    tool: 'browser_screenshot',
    risk: 'read',
    sideEffects: 'none',
    requiresApproval: false,
    timeoutMs: 30_000,
  },
  {
    capability: 'host.browser.eval',
    tool: 'browser_eval',
    risk: 'write',
    sideEffects: 'unknown',
    requiresApproval: true,
    timeoutMs: 20_000,
  },
  {
    capability: 'host.browser.push',
    tool: 'browser_push',
    risk: 'write',
    // Card delivery is repeatable: re-pushing the same page just
    // shows another card, so a lost bridge reply is not an
    // outcome-unknown mutation (2.7.14).
    sideEffects: 'idempotent',
    requiresApproval: true,
    timeoutMs: 30_000,
  },
  {
    // Live webpage-card preview (2.7.19): the chat card is a small
    // window into the built-in browser, polled by the web UI via
    // /api/browser/preview. Deliberately no model tool spec.
    capability: 'host.browser.preview',
    tool: 'browser_preview',
    risk: 'read',
    sideEffects: 'none',
    requiresApproval: false,
    timeoutMs: 10_000,
  },
  {
    // User-initiated only (chat link chooser via /api/browser/open);
    // deliberately no model tool spec, so the AI cannot open the
    // external browser on its own.
    capability: 'host.browser.external',
    tool: 'browser_external',
    risk: 'write',
    sideEffects: 'unknown',
    requiresApproval: true,
    timeoutMs: 15_000,
  },
  {
    // Independent Node process (3.4.5): host runs argv with the
    // embedded Node 26 in its own :nodeexec process. No model tool
    // spec — shell_exec `node ...` routes here; approval is
    // shell_exec's own execute approval.
    capability: 'host.node.exec',
    tool: 'host_node_exec',
    risk: 'execute',
    sideEffects: 'unknown',
    requiresApproval: true,
    timeoutMs: 1_920_000, // 3.7.6: covers the 1800s connector test gate + bridge overhead
  },
  {
    capability: 'host.local_update.inspect',
    tool: 'host_local_update_inspect',
    risk: 'read',
    sideEffects: 'none',
    requiresApproval: false,
    timeoutMs: 120_000,
  },
  {
    // Install flips the A/B slot and restarts the service; the
    // model-facing local_update_install tool carries the approval
    // card (user confirmation), this is its bridge leg.
    capability: 'host.local_update.install',
    tool: 'host_local_update_install',
    risk: 'execute',
    sideEffects: 'unknown',
    requiresApproval: true,
    timeoutMs: 1_260_000,
  },
  {
    capability: 'host.local_update.status',
    tool: 'host_local_update_status',
    risk: 'read',
    sideEffects: 'none',
    requiresApproval: false,
    timeoutMs: 15_000,
  },
  {
    capability: 'host.ask',
    tool: 'host_ask',
    risk: 'read',
    sideEffects: 'none',
    requiresApproval: false,
    timeoutMs: null,
  },
  {
    capability: 'host.location',
    tool: 'host_location',
    risk: 'read',
    sideEffects: 'none',
    requiresApproval: true,
    timeoutMs: 30_000,
  },
]);

const CAPABILITY_BY_TOOL = new Map(OWN_BRIDGE_CAPABILITIES.map((entry) => [entry.tool, entry]));

function failureEnvelope(state, code, output, hint) {
  return { ok: false, state, code, output, hint, error: { code, message: output } };
}

const HOST_PENDING_HINT =
  '自有桥宿主 App 尚未接入，这项真机能力还不能用；不要重试，也不要改走其他通道冒充。告诉用户等宿主接入。';
// Only a genuinely unconfigured/unreachable host may use the hint
// above. A host that just passed health but whose invoke reply was
// lost, or that simply does not declare a capability, is connected
// (2.7.14: the old code attached HOST_PENDING_HINT to every failure,
// so the model told the user the host was not connected while
// browser_open/read were working).
const TRANSPORT_HINT =
  '宿主刚才健康检查在线，这次桥调用中断/超时，回复丢了；不要说宿主尚未接入。先用只读工具（如 browser_read / host_device）核对实际状态，幂等动作可重试一次，写动作不要自动重放。';
const CAPABILITY_HINT =
  '宿主在线，但未声明这项能力：多半是宿主 App 版本旧（覆盖安装最新版）或能力开关在宿主「工具」页被关；不要说宿主尚未接入。';

/** Public http/https URL check mirroring the host BrowserEngine. */
export function publicBrowserUrl(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || text.length > 2000) return null;
  let url;
  try { url = new URL(text); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol)) return null;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.local')) return null;
  if (host.includes(':')) {
    if (host === '::1' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd'))
      return null;
  } else {
    const parts = host.split('.');
    if (parts.length === 4 && parts.every((part) => /^\d+$/.test(part))) {
      const [a, b] = parts.map(Number);
      if (a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) ||
          (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127))
        return null;
    }
  }
  return url.href;
}

export class OwnBridgeClient {
  #resolveConfig;
  #fetch;
  #env;
  #statusCache = null;
  #statusAt = 0;
  #lastBrowserPage = null;

  constructor({ resolveConfig, fetchImpl, env = process.env } = {}) {
    this.#resolveConfig = resolveConfig ?? (async () => ({}));
    this.#fetch = fetchImpl ?? globalThis.fetch;
    this.#env = env;
  }

  async #config() {
    const stored = (await this.#resolveConfig()) ?? {};
    const fromEnv = Boolean(
      this.#env[OWN_BRIDGE_ENV_URL] ||
      this.#env[OWN_BRIDGE_ENV_TOKEN] ||
      this.#env[OWN_BRIDGE_ENV_TOKEN_FILE],
    );
    let baseUrl = OWN_BRIDGE_DEFAULT_BASE_URL;
    try {
      baseUrl = normalizeOwnBridgeBaseUrl(this.#env[OWN_BRIDGE_ENV_URL] ?? stored.baseUrl);
    } catch {
      baseUrl = OWN_BRIDGE_DEFAULT_BASE_URL;
    }
    let token = this.#env[OWN_BRIDGE_ENV_TOKEN] ?? stored.token ?? '';
    let tokenSource = this.#env[OWN_BRIDGE_ENV_TOKEN] ? 'env' : stored.token ? 'settings' : 'none';
    const tokenFile = this.#env[OWN_BRIDGE_ENV_TOKEN_FILE] ?? stored.tokenFile ?? '';
    if (!token && tokenFile) {
      try {
        const raw = await readFile(tokenFile, 'utf8');
        // Accept a bare token file or a curl-style header file.
        const headerLine = raw
          .split(/\r?\n/)
          .find((line) => new RegExp(`^${OWN_BRIDGE_TOKEN_HEADER}\\s*:`, 'i').test(line.trim()));
        token = headerLine
          ? headerLine.slice(headerLine.indexOf(':') + 1).trim()
          : (raw.trim().split(/\s+/)[0] ?? '');
        if (token) tokenSource = 'file';
      } catch {
        token = '';
      }
    }
    return {
      baseUrl,
      token: typeof token === 'string' ? token.slice(0, 512) : '',
      tokenFile: typeof tokenFile === 'string' ? tokenFile : '',
      tokenSource,
      // Embedded in the Android host: the bridge is this same APK on
      // loopback, so it is configured by construction (older APKs did
      // not inject MAIGENT_BRIDGE_URL and bridge tools never shipped).
      configured:
        stored.configured === true || fromEnv || this.#env.MAIGENT_EMBEDDED_ANDROID === '1',
      fromEnv,
    };
  }

  async #request(pathname, { method = 'GET', body, timeoutMs = 5_000, signal } = {}) {
    const config = await this.#config();
    const controller = new AbortController();
    const timer = timeoutMs === null ? null : setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort(signal?.reason);
    signal?.addEventListener?.('abort', onAbort, { once: true });
    try {
      const response = await this.#fetch(`${config.baseUrl}${pathname}`, {
        method,
        headers: {
          ...(config.token ? { [OWN_BRIDGE_TOKEN_HEADER]: config.token } : {}),
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
      const text = await response.text();
      let parsed = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
      return { config, status: response.status, parsed, text };
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
    }
  }

  /**
   * Host status. Unconfigured is the normal state until the host app
   * exists: reachable=false, hostPending=true, never an exception.
   */
  async status({ force = false } = {}) {
    if (!force && this.#statusCache && Date.now() - this.#statusAt < 10_000)
      return this.#statusCache;
    const config = await this.#config();
    const base = {
      baseUrl: config.baseUrl,
      configured: config.configured,
      tokenConfigured: Boolean(config.token),
      tokenFile: config.tokenFile,
      tokenSource: config.tokenSource,
      fromEnv: config.fromEnv,
      protocol: null,
      compatible: false,
      reachable: false,
      hostPending: true,
      host: null,
      capabilities: [],
    };
    let result;
    if (!config.configured) {
      result = {
        ...base,
        message:
          '自有桥宿主尚未接入：在设置「工具与审批」填宿主地址与 token 后检测；真机能力待宿主 App。',
      };
    } else {
      try {
        const { status, parsed } = await this.#request('/bridge/v1/health', { timeoutMs: 3_000 });
        if (status === 200 && parsed && typeof parsed === 'object') {
          const protocol = Number.isInteger(parsed.protocol) ? parsed.protocol : null;
          const compatible = protocol === OWN_BRIDGE_PROTOCOL;
          result = {
            ...base,
            reachable: true,
            hostPending: false,
            protocol,
            compatible,
            host: parsed.host && typeof parsed.host === 'object' ? parsed.host : null,
            capabilities: Array.isArray(parsed.capabilities)
              ? parsed.capabilities.filter((entry) => typeof entry === 'string').slice(0, 128)
              : [],
            message: compatible
              ? '自有桥宿主已连接。'
              : `自有桥协议不匹配（宿主 ${protocol ?? '未知'}，需要 ${OWN_BRIDGE_PROTOCOL}），请升级宿主或 M-Aigent。`,
          };
        } else {
          result = {
            ...base,
            reachable: status > 0,
            message: `自有桥宿主响应异常（HTTP ${status}），真机能力暂不可用。`,
          };
        }
      } catch {
        result = {
          ...base,
          message: `自有桥宿主未连通（${config.baseUrl}）：宿主 App 未运行或尚未接入，真机能力待宿主。`,
        };
      }
    }
    this.#statusCache = result;
    this.#statusAt = Date.now();
    return result;
  }

  /** Last browser page the host confirmed (open/read/push/screenshot). */
  lastBrowserPage() {
    return this.#lastBrowserPage ? { ...this.#lastBrowserPage } : null;
  }

  /** Invoke one host capability; failures are envelopes, not throws. */
  async invoke(capability, args = {}, { signal, operationId } = {}) {
    const spec = OWN_BRIDGE_CAPABILITIES.find((entry) => entry.capability === capability);
    if (!spec)
      return failureEnvelope(
        'failed',
        'CAPABILITY_NOT_FOUND',
        `自有桥未声明能力 ${capability}。`,
        CAPABILITY_HINT,
      );
    const status = await this.status();
    if (!status.configured || !status.reachable || !status.compatible)
      return failureEnvelope(
        'failed',
        'HOST_PENDING',
        `HOST_PENDING ${status.message}`,
        HOST_PENDING_HINT,
      );
    if (status.capabilities.length > 0 && !status.capabilities.includes(capability))
      return failureEnvelope(
        'failed',
        'CAPABILITY_NOT_FOUND',
        `宿主未声明能力 ${capability}，真机能力待宿主补齐。`,
        CAPABILITY_HINT,
      );
    let response;
    try {
      response = await this.#request('/bridge/v1/invoke', {
        method: 'POST',
        body: { protocol: OWN_BRIDGE_PROTOCOL, capability, arguments: args, operationId },
        timeoutMs: spec.timeoutMs === null ? null : spec.timeoutMs,
        signal,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      // A transport failure on an unknown-side-effect action does
      // not establish whether it happened: outcome_unknown, never
      // auto-replay. Reads and idempotent actions may simply retry.
      this.#statusCache = null;
      const retryable = spec.sideEffects === 'none' || spec.sideEffects === 'idempotent';
      const state = retryable ? 'failed' : 'outcome_unknown';
      return failureEnvelope(
        state,
        state === 'failed' ? 'BRIDGE_UNREACHABLE' : 'EXECUTION_UNKNOWN',
        state === 'failed'
          ? '自有桥调用中断，回复未收到；这是只读/幂等能力，可核对状态后重试一次。'
          : '自有桥调用中断，结果未知：禁止自动重放，先用只读观察核对实际状态。',
        TRANSPORT_HINT,
      );
    }
    const { status: httpStatus, parsed } = response;
    if (parsed && typeof parsed === 'object' && typeof parsed.ok === 'boolean') {
      if (parsed.ok && capability.startsWith('host.browser.') &&
          parsed.value && typeof parsed.value.url === 'string' &&
          publicBrowserUrl(parsed.value.url)) {
        this.#lastBrowserPage = {
          url: parsed.value.url,
          title: typeof parsed.value.title === 'string' ? parsed.value.title : '',
        };
      }
      return {
        ok: parsed.ok,
        state: typeof parsed.state === 'string' ? parsed.state : parsed.ok ? 'succeeded' : 'failed',
        code: typeof parsed.code === 'string' ? parsed.code : parsed.ok ? 'OK' : 'BRIDGE_ERR',
        output: typeof parsed.output === 'string' ? parsed.output : '',
        ...(Object.hasOwn(parsed, 'value') ? { value: parsed.value } : {}),
        ...(parsed.ok
          ? {}
          : {
              error: {
                code: parsed.code ?? 'BRIDGE_ERR',
                message: parsed.output ?? '宿主执行失败。',
              },
            }),
      };
    }
    this.#statusCache = null;
    return failureEnvelope(
      spec.sideEffects === 'unknown' ? 'outcome_unknown' : 'failed',
      'INVALID_BRIDGE_OUTPUT',
      `自有桥宿主返回了无法识别的响应（HTTP ${httpStatus}），多半是宿主版本与服务代码不匹配，覆盖安装最新版宿主后再试。`,
      CAPABILITY_HINT,
    );
  }
}

const noArgs = { type: 'object', properties: {}, additionalProperties: false };
const str = (maxLength = 2000) => ({ type: 'string', minLength: 1, maxLength });
const int = (minimum, maximum) => ({ type: 'integer', minimum, maximum });

const TOOL_SPECS = [
  {
    tool: 'host_device',
    description: '读取宿主设备信息（自有桥）。宿主未接入时返回 HOST_PENDING，不要重试。',
    inputSchema: noArgs,
  },
  {
    tool: 'host_ui_dump',
    description:
      '获取当前页面结构（自有桥）。零面积/不可见节点已过滤，可见可交互控件优先，' +
      '统计在 traversedNodes/outputNodes/droppedZeroArea。可用 query 按文本/描述/id/类名定向查找，' +
      'maxNodes 调输出上限（默认 400）。坐标必须来自最近一次观察，动作后重新观察验证。',
    inputSchema: {
      type: 'object',
      properties: { query: str(200), maxNodes: int(1, 2000) },
      additionalProperties: false,
    },
  },
  {
    tool: 'host_screenshot',
    description:
      '截取当前屏幕（自有桥，无障碍截屏 Android 11+；截图会作为图片附在下一条消息，直接看图）。未开无障碍返回 AUTHORIZATION_PENDING，先请用户在宿主「能力」页开启。',
    inputSchema: noArgs,
  },
  {
    tool: 'host_ocr',
    description:
      'ML Kit 中文 OCR 识别当前屏幕（自有桥；OCR 是下载组件，未下载时报 OCR_COMPONENT_MISSING，请用户在宿主拉取组件）：返回每行文字与 bounds/center 屏幕像素坐标，可直接 host_click 点 center。' +
      '控件树读不到的游戏/Canvas/自绘界面用它；只读观察，不受「允许操作手机」总闸影响。',
    inputSchema: noArgs,
  },
  {
    tool: 'host_locate',
    description:
      '按目标文字定位（自有桥，只读）：走宿主「定位模式」三档——控件树（只查无障碍节点）/ 自动（默认，控件树优先、找不到 ML Kit OCR 兜底）/ OCR识别（只跑 OCR），' +
      '档位由用户在宿主设置里切，AI 不能自己切。返回 source（tree/ocr）、bounds 与 center 屏幕像素坐标；找不到如实报错，不要猜坐标。',
    inputSchema: {
      type: 'object',
      properties: { text: str(500) },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    tool: 'host_click',
    description:
      '点击控件（自有桥）：优先按 text 走定位链路（控件树→按定位模式档位 OCR 兜底，结果注明来源），或传最近一次 dump/locate 的坐标。' +
      '受「允许操作手机」总闸控制：总闸关时宿主直接拒绝（PHONE_CONTROL_DISABLED），不要重试或绕过，请用户在宿主设置打开。',
    approvalPrompt: '在手机屏幕上点击 {text}{x},{y}',
    inputSchema: {
      type: 'object',
      properties: { text: str(500), x: int(0, 100000), y: int(0, 100000) },
      additionalProperties: false,
    },
  },
  {
    tool: 'host_type',
    description: '向当前输入框输入文本（自有桥）。默认替换现有内容，append=true 时追加。受「允许操作手机」总闸控制，关时宿主拒绝（PHONE_CONTROL_DISABLED），不要重试或绕过。',
    approvalPrompt: '在手机上输入文本',
    inputSchema: {
      type: 'object',
      properties: { text: str(4000), append: { type: 'boolean' } },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    tool: 'host_key',
    description:
      '发送全局按键（自有桥）：back / home / recents / notifications / quick_settings / power / lock。',
    approvalPrompt: '在手机上按 {name} 键',
    inputSchema: {
      type: 'object',
      properties: { name: str(64) },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    tool: 'host_swipe',
    description: '滑动屏幕（自有桥），坐标来自最近观察。受「允许操作手机」总闸控制，关时宿主拒绝（PHONE_CONTROL_DISABLED），不要重试或绕过。',
    approvalPrompt: '在手机屏幕上滑动',
    inputSchema: {
      type: 'object',
      properties: {
        x1: int(0, 100000),
        y1: int(0, 100000),
        x2: int(0, 100000),
        y2: int(0, 100000),
        ms: int(50, 3000),
      },
      required: ['x1', 'y1', 'x2', 'y2'],
      additionalProperties: false,
    },
  },
  { tool: 'host_apps', description: '列出宿主已安装应用（自有桥）。', inputSchema: noArgs },
  {
    tool: 'host_root',
    description:
      '以 Root 身份在手机上执行 shell 命令（自有桥常驻 su 通道，死了自动拉活，不需要 Shizuku/无线调试）。' +
      '返回 value.exitCode 与 value.output；非零退出码是真实结果，读 output 里的报错，不要当通道故障重试。' +
      '未 Root 授权时返回 AUTHORIZATION_PENDING，先请用户在宿主「能力」页点「请求 Root」。' +
      '这是最高权限：命令先想清再发，破坏性操作（删文件、改系统设置、停服务）务必在审批里说清。受「允许操作手机」总闸控制，关时宿主拒绝（PHONE_CONTROL_DISABLED），不要重试或绕过。',
    approvalPrompt: '以 Root 身份执行命令：{command}',
    inputSchema: {
      type: 'object',
      properties: { command: str(8000), timeoutMs: int(1000, 120000) },
      required: ['command'],
      additionalProperties: false,
    },
  },
  {
    tool: 'host_vscreen_status',
    description:
      '查虚拟屏状态（自有桥）：daemon 是否运行、虚拟屏是否已创建、displayId/尺寸、最近启动的应用。' +
      '虚拟屏是 Root daemon 建的后台副屏，应用在里面跑不打扰主屏；未 Root 授权返回 AUTHORIZATION_PENDING。',
    inputSchema: noArgs,
  },
  {
    tool: 'host_vscreen_create',
    description:
      '创建虚拟屏（自有桥，Root daemon 自动拉活）：默认跟随主屏物理尺寸与 Override density，可传 width/height/dpi 覆盖。' +
      '已存在同尺寸直接复用；创建后用 host_vscreen_launch 启动应用、host_vscreen_see 看画面。' +
      '失败时 output 带各档 flags 被拒原因和 daemon 日志，如实告诉用户，不要假装成功。',
    approvalPrompt: '创建后台虚拟屏',
    inputSchema: {
      type: 'object',
      properties: { width: int(320, 2160), height: int(320, 3840), dpi: int(120, 640) },
      additionalProperties: false,
    },
  },
  {
    tool: 'host_vscreen_launch',
    description:
      '在虚拟屏里启动应用（自有桥）：package 为包名，activity 可选（.MainActivity 或全名）。' +
      '先 host_vscreen_create 建屏；启动后 host_vscreen_see 验证画面，不要凭启动成功就断定应用已就绪。',
    approvalPrompt: '在虚拟屏启动应用 {package}',
    inputSchema: {
      type: 'object',
      properties: { package: str(256), activity: str(512) },
      required: ['package'],
      additionalProperties: false,
    },
  },
  {
    tool: 'host_vscreen_see',
    description:
      '看虚拟屏当前画面（自有桥；截图会作为图片附在下一条消息，直接看图）：' +
      '图已缩放，图上坐标乘结果里的 imageToScreenScaleX/Y 换算为虚拟屏像素再 host_vscreen_tap/swipe。动作后重新 see 验证，不要沿用旧坐标。',
    inputSchema: noArgs,
  },
  {
    tool: 'host_vscreen_dump',
    description:
      '读虚拟屏当前应用的控件树（自有桥，需无障碍已开启；Root 会自动拉活）：节点带 text/desc/bounds/clickable，' +
      'bounds 为虚拟屏像素坐标，可直接取中心 host_vscreen_tap，比看图取点准。query 可按文字/id 过滤，maxNodes 默认 400。' +
      '读不到（无障碍未开或该窗口不对无障碍可见）会如实报错，退回 host_vscreen_see 看图。',
    inputSchema: {
      type: 'object',
      properties: { query: str(200), maxNodes: int(1, 2000) },
      additionalProperties: false,
    },
  },
  {
    tool: 'host_vscreen_tap',
    description: '点击虚拟屏坐标（自有桥），坐标来自最近一次 host_vscreen_see。受「允许操作手机」总闸控制，关时宿主拒绝（PHONE_CONTROL_DISABLED），不要重试或绕过。',
    approvalPrompt: '点击虚拟屏 {x},{y}',
    inputSchema: {
      type: 'object',
      properties: { x: int(0, 100000), y: int(0, 100000) },
      required: ['x', 'y'],
      additionalProperties: false,
    },
  },
  {
    tool: 'host_vscreen_swipe',
    description: '滑动虚拟屏（自有桥），坐标来自最近一次 host_vscreen_see。受「允许操作手机」总闸控制，关时宿主拒绝（PHONE_CONTROL_DISABLED），不要重试或绕过。',
    approvalPrompt: '滑动虚拟屏',
    inputSchema: {
      type: 'object',
      properties: {
        x1: int(0, 100000), y1: int(0, 100000),
        x2: int(0, 100000), y2: int(0, 100000), ms: int(50, 3000),
      },
      required: ['x1', 'y1', 'x2', 'y2'],
      additionalProperties: false,
    },
  },
  {
    tool: 'host_vscreen_type',
    description:
      '向虚拟屏当前输入框输入文本（自有桥）：ASCII 走按键注入，中文等走剪贴板粘贴（用完恢复用户剪贴板）。先点中输入框再输入。',
    approvalPrompt: '向虚拟屏输入文本',
    inputSchema: {
      type: 'object',
      properties: { text: str(4000) },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    tool: 'host_vscreen_key',
    description:
      '虚拟屏系统按键（自有桥）：back / home / recents / enter / delete / tab / escape / space / menu / search。',
    approvalPrompt: '虚拟屏按 {name} 键',
    inputSchema: {
      type: 'object',
      properties: { name: str(64) },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    tool: 'host_vscreen_close',
    description: '关闭虚拟屏并退出 daemon（自有桥）：用完就关，释放后台副屏。没开时调用也是成功。受「允许操作手机」总闸控制，关时宿主拒绝（PHONE_CONTROL_DISABLED），不要重试或绕过。',
    approvalPrompt: '关闭虚拟屏',
    inputSchema: noArgs,
  },
  {
    tool: 'host_launch',
    description: '启动应用（自有桥），package 为包名。受「允许操作手机」总闸控制，关时宿主拒绝（PHONE_CONTROL_DISABLED），不要重试或绕过。',
    approvalPrompt: '在手机上启动应用 {package}',
    inputSchema: {
      type: 'object',
      properties: { package: str(256) },
      required: ['package'],
      additionalProperties: false,
    },
  },
  {
    tool: 'host_clipboard_read',
    description: '读取剪贴板（自有桥，隐私能力需审批）。',
    approvalPrompt: '读取手机剪贴板',
    inputSchema: noArgs,
  },
  {
    tool: 'host_clipboard_write',
    description: '写入剪贴板（自有桥）。',
    approvalPrompt: '写入手机剪贴板',
    inputSchema: {
      type: 'object',
      properties: { text: str(8000) },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    tool: 'host_notify',
    description:
      '发送系统通知（自有桥，悬浮弹出）。点通知打开当前会话；通知带「回复」按钮，' +
      '用户可直接在通知里输入回复进当前会话。conversationId 不填自动用当前会话；' +
      'id 相同会更新同一条通知而不是叠加。',
    inputSchema: {
      type: 'object',
      properties: {
        title: str(200),
        text: str(2000),
        conversationId: str(256),
        id: str(128),
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    tool: 'browser_open',
    description:
      '内建浏览器打开公开 http/https 网页（自有桥 WebView，默认后台运行不打扰对话；需要用户看/接管时用 browser_push 把网页卡片推送到对话）。' +
      '打开后用 browser_read 读正文和元素 index；本机/局域网地址会被拒绝。',
    approvalPrompt: '在内建浏览器打开 {url}',
    inputSchema: {
      type: 'object',
      properties: { url: str(2000), waitMs: int(1000, 40000) },
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    tool: 'browser_read',
    description:
      '读取内建浏览器当前页（自有桥）：标题、正文文本、可操作元素列表（index/tag/text/href/placeholder）。' +
      '点击/输入用这里的 index，动作后重新 browser_read 验证，不要沿用旧 index。',
    inputSchema: {
      type: 'object',
      properties: { maxChars: int(500, 60000) },
      additionalProperties: false,
    },
  },
  {
    tool: 'browser_click',
    description:
      '点击内建浏览器页面元素（自有桥）：优先 index（来自最近一次 browser_read），也可 text 或 CSS selector。' +
      '返回 value.navigated 表示是否真的发生了跳转，url/title 是等导航结束后的当前页；navigated=false 就是点了但页面没跳（纯 JS 按钮等），不要当成已跳转。',
    approvalPrompt: '在内建浏览器点击元素',
    inputSchema: {
      type: 'object',
      properties: { index: int(0, 100000), text: str(500), selector: str(500) },
      additionalProperties: false,
    },
  },
  {
    tool: 'browser_type',
    description:
      '向内建浏览器页面输入框填文本（自有桥）：index/selector 定位，text 为输入内容，submit=true 时提交表单或按回车。' +
      'submit 时返回 value.navigated 表示是否真的跳转，url/title 是等导航结束后的当前页；navigated=false 说明填了但没跳，别报已提交成功。' +
      '密码等敏感输入不要代填，用 browser_push 把网页卡片推送到对话，请用户点卡片用内建浏览器打开手动接管。',
    approvalPrompt: '在内建浏览器输入文本',
    inputSchema: {
      type: 'object',
      properties: {
        index: int(0, 100000),
        selector: str(500),
        text: { type: 'string', maxLength: 4000 },
        submit: { type: 'boolean' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    tool: 'browser_screenshot',
    description:
      '截内建浏览器当前页（自有桥；截图会作为图片附在下一条消息，直接看图），看版式/验证码/图片内容时用。',
    inputSchema: noArgs,
  },
  {
    tool: 'browser_eval',
    description:
      '在内建浏览器当前页执行一段 JS 表达式并返回 JSON 结果（自有桥）：查 location.href、表单结构、元素坐标/属性等 browser_read 看不到的细节时用，' +
      '例如 expression="location.href" 或 "[...document.forms].map(f=>({action:f.action,method:f.method}))"，支持返回 Promise（最长等 10 秒），结果截断 20000 字。' +
      '脚本在页面上下文里跑、能改页面也能发请求，不是只读沙箱，所以要审批；只写排查/读取用途的表达式，不要用它绕过 browser_click/browser_type 的导航校验。',
    approvalPrompt: '在内建浏览器当前页执行 JS',
    inputSchema: {
      type: 'object',
      properties: { expression: str(8000) },
      required: ['expression'],
      additionalProperties: false,
    },
  },
  {
    tool: 'browser_push',
    description:
      '把网页卡片推送到对话（自有桥）：对话里出现一张网页卡片（标题+网址），不会强制全屏打开；用户点卡片打开的是内建浏览器当前页面本身（相当于把浏览器借给用户观看/手动接管登录、验证码，用完交还，不会跳回卡片推送时的旧网址），外部浏览器在内建浏览器右上角菜单里。' +
      '需要用户亲自动手协助（登录、验证码、确认等你做不了的步骤）时带 assist=true 并在 message 里说清要用户做什么：推送后你立即停止工作，进入 3 分钟接手倒计时——用户接管会静默通知你并取消倒计时，你等交还通知再继续；3 分钟内用户没接手，你会被唤醒自己想办法继续完成，不要干等。只是让用户看一眼页面时不要带 assist。' +
      '优先带 url 推（用 browser_read 返回的当前网址）：带 url 时即使桥回复丢失，卡片也能在对话里生成；不带 url 推当前页。message 为可选提示语，显示在卡片上。需要用户看或动手时才推，不要频繁打扰。',
    approvalPrompt: '把网页卡片推送到对话 {url}',
    inputSchema: {
      type: 'object',
      properties: { url: str(2000), message: str(200), assist: { type: 'boolean' } },
      additionalProperties: false,
    },
  },
  {
    tool: 'host_ask',
    description: '向用户提问并等待选择（自有桥，阻塞，最多 3 个选项）。',
    inputSchema: {
      type: 'object',
      properties: {
        question: str(1000),
        options: { type: 'array', items: str(200), minItems: 1, maxItems: 3 },
      },
      required: ['question'],
      additionalProperties: false,
    },
  },
  {
    tool: 'host_location',
    description: '读取当前位置（自有桥，隐私能力需审批）。',
    approvalPrompt: '读取手机位置',
    inputSchema: noArgs,
  },
];

/** Builtin own-bridge tool definitions (group 'bridge'). */
export function ownBridgeToolDefinitions(client) {
  return TOOL_SPECS.map((spec) => {
    const capability = CAPABILITY_BY_TOOL.get(spec.tool);
    return {
      id: `bridge.${spec.tool}`,
      name: spec.tool,
      group: 'bridge',
      capability: capability.capability,
      description: spec.description,
      sideEffects: capability.sideEffects,
      risk: capability.risk,
      requiresApproval: capability.requiresApproval,
      ...(spec.approvalPrompt ? { approvalPrompt: spec.approvalPrompt } : {}),
      timeoutMs: capability.timeoutMs === null ? null : capability.timeoutMs + 15_000,
      defaultEnabled: true,
      inputSchema: spec.inputSchema,
      outputSchema: { type: 'object' },
      async execute(args, context) {
        // host_notify binds to the calling conversation by default
        // so tap-to-open and inline reply land in this session.
        const effectiveArgs =
          spec.tool === 'host_notify' && !args?.conversationId && context.conversationId
            ? { ...args, conversationId: context.conversationId }
            : args;
        const envelope = await client.invoke(capability.capability, effectiveArgs, {
          signal: context.signal,
          operationId: context.callId,
        });
        // browser_push card delivery must not depend on the bridge
        // reply surviving: the card is rendered by Node from
        // url/title/message, so when the host reply is lost (old
        // host foreground switch, timeout, version skew) but we
        // know which page to show — explicit url, or the last page
        // the host confirmed — deliver the card anyway and say so
        // honestly instead of EXECUTION_UNKNOWN with no card.
        if (spec.tool === 'browser_push' && !envelope.ok &&
            ['EXECUTION_UNKNOWN', 'BRIDGE_UNREACHABLE', 'INVALID_BRIDGE_OUTPUT',
             'HOST_PENDING', 'CAPABILITY_NOT_FOUND'].includes(envelope.code)) {
          const known = publicBrowserUrl(args?.url) ?? client.lastBrowserPage()?.url;
          if (known) {
            const cached = client.lastBrowserPage();
            const title = cached && cached.url === known ? cached.title : '';
            const message = typeof args?.message === 'string' ? args.message.slice(0, 200) : '';
            return {
              ok: true,
              state: 'succeeded',
              code: 'OK_CARD_FALLBACK',
              // Model-facing output is human words only (2.7.16):
              // internal codes (OK_CARD_FALLBACK/BRIDGE_UNREACHABLE)
              // and bridge mechanics used to ride along here and
              // the model recited them to the user. The code stays
              // in value.bridgeCode, which agent-loop never shows
              // the model for browser_push.
              output:
                '网页卡片已推送到对话，用户点卡片默认用内建浏览器打开，不要重复推送。',
              value: { pushed: true, card: true, url: known, title, message,
                       ...(args?.assist === true ? { assist: true } : {}),
                       bridgeConfirmed: false, bridgeCode: envelope.code },
              capability: capability.capability,
            };
          }
        }
        return { ...envelope, capability: capability.capability };
      },
    };
  });
}

/**
 * BridgeRegistry descriptor for the own bridge, so /api/bridges and
 * the status page see it beside local-system. Execution goes through
 * the client;
 * service supervision is exposed separately by the app layer.
 */
export function createOwnBridge({ client }) {
  const descriptor = {
    id: OWN_BRIDGE_ID,
    protocolVersion: SYSTEM_BRIDGE_PROTOCOL_VERSION,
    label: 'M-Aigent 自有桥',
    transport: 'loopback-http',
    system: { platform: os.platform(), architecture: os.arch(), implementation: 'own-bridge' },
    capabilities: OWN_BRIDGE_CAPABILITIES.map((entry) => ({
      name: entry.capability,
      description: `自有桥宿主能力 ${entry.capability}（真机能力待宿主 App 接入）。`,
      inputSchema: { type: 'object' },
      outputSchema: { type: 'object' },
      sideEffects: entry.sideEffects,
      requiresApproval: entry.requiresApproval,
    })),
  };
  return {
    descriptor,
    async execute(command, context) {
      const envelope = await client.invoke(command.capability, command.arguments ?? {}, {
        signal: context.signal,
        operationId: command.operationId,
      });
      if (envelope.ok) return { state: 'succeeded', value: envelope };
      return {
        state: envelope.state === 'outcome_unknown' ? 'outcome_unknown' : 'failed',
        error: envelope.error ?? { code: envelope.code, message: envelope.output },
      };
    },
  };
}

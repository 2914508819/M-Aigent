import { AppError } from '../server/errors.mjs';

// DSHA HTTP bridge adapter (BRIDGE_PROTOCOL=3), aligned with the DSHA tool
// contract: GET + query, credential only in the X-Token header (never in
// URL/argv/logs), responses wrapped as {"result": "..."} with HTTP status
// almost always 200 — failures are text prefixes inside result, mapped
// here to the unified { ok, code, output } envelope. The device shell
// channel is deliberately not connected; HTTP bridge only.

export const DSHA_DEFAULT_BASE_URL = 'http://127.0.0.1:3090';
export const DSHA_BRIDGE_PROTOCOL = 3;
export const DSHA_ENV_URL = 'MAIGENT_DSHA_BRIDGE_URL';
export const DSHA_ENV_TOKEN = 'MAIGENT_DSHA_BRIDGE_TOKEN';

// Endpoint table (contract §3), frozen so paths/params never scatter.
export const DSHA_ENDPOINTS = Object.freeze({
  device: { path: '/app/device', action: false },
  apps: { path: '/app/apps', action: false },
  launch: { path: '/app/launch', action: true },
  clipRead: { path: '/app/clip', action: false },
  clipWrite: { path: '/app/clip', action: true },
  readfile: { path: '/app/readfile', action: false },
  uiDump: { path: '/app/ui/dump', action: false },
  uiTap: { path: '/app/ui/tap', action: true },
  uiInput: { path: '/app/ui/input', action: true },
  uiKey: { path: '/app/ui/key', action: true },
  uiSwipe: { path: '/app/ui/swipe', action: true },
  uiScreenshot: { path: '/app/ui/screenshot', action: false },
  ask: { path: '/app/ask', action: true, timeoutMs: 110_000 },
  notify: { path: '/app/notify', action: true },
  toast: { path: '/app/toast', action: true },
  vibrate: { path: '/app/vibrate', action: true },
  share: { path: '/app/share', action: true },
  open: { path: '/app/open', action: true },
  export: { path: '/app/export', action: true },
  location: { path: '/app/location', action: false, timeoutMs: 30_000 },
  sensors: { path: '/app/sensors', action: false },
  sensor: { path: '/app/sensor', action: false },
  torch: { path: '/app/torch', action: true },
  version: { path: '/app/version', action: false, timeoutMs: 3_000 },
  help: { path: '/app/help', action: false },
  plugins: { path: '/app/plugins', action: false },
  vscreenStatus: { path: '/app/vscreen/status', action: false },
  vscreenCreate: { path: '/app/vscreen/create', action: true },
  vscreenLaunch: { path: '/app/vscreen/launch', action: true },
  vscreenSee: { path: '/app/vscreen/see', action: false },
  vscreenClose: { path: '/app/vscreen/close', action: true },
});

const ERROR_PREFIXES = [
  [
    '[POLICY_BLOCKED]',
    'POLICY_BLOCKED',
    '设备保护策略拦截，不可绕过；请改走 App 层端点或请用户处理。',
  ],
  [
    '[EXECUTION_UNKNOWN]',
    'EXECUTION_UNKNOWN',
    '命令可能已执行：禁止自动重放，先用只读观察核对实际状态。',
  ],
  ['[ERR]', 'ERR', '桥层错误，上报用户，不要盲目重试。'],
  ['DISABLED', 'DISABLED', '该能力未在 DSHA 配置页开启，请告诉用户去开启，重试无效。'],
  ['NO_PERMISSION', 'NO_PERMISSION', '系统权限未授予，请告诉用户去授权，重试无效。'],
];

/** Map a bridge result text to the unified envelope. HTTP 200 is not success. */
export function parseDshaResult(result) {
  const output = typeof result === 'string' ? result : JSON.stringify(result ?? '');
  const trimmed = output.trimStart();
  for (const [prefix, code, hint] of ERROR_PREFIXES) {
    if (trimmed.startsWith(prefix)) return { ok: false, code, output, hint };
  }
  return { ok: true, code: 'OK', output };
}

export function normalizeDshaBaseUrl(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return DSHA_DEFAULT_BASE_URL;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new AppError(400, 'INVALID_DSHA_BRIDGE_URL', 'DSHA 桥地址应为 http(s) URL。');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new AppError(
      400,
      'INVALID_DSHA_BRIDGE_URL',
      'DSHA 桥地址仅接受不带凭据的 http(s) URL，凭据请填 token 字段。',
    );
  if (url.search || url.hash)
    throw new AppError(400, 'INVALID_DSHA_BRIDGE_URL', 'DSHA 桥地址不要带 query 或片段。');
  let pathname = url.pathname.replace(/\/+$/, '');
  if (pathname.endsWith('/app')) pathname = pathname.slice(0, -4);
  return `${url.origin}${pathname}`;
}

function protocolOf(output) {
  const match =
    /BRIDGE_PROTOCOL\s*[=:]\s*(\d+)/i.exec(output) ??
    /bridge[_ ]?protocol["']?\s*[:=]\s*"?(\d+)/i.exec(output);
  return match ? Number(match[1]) : null;
}

const VERSION_CACHE_MS = 30_000;

export class DshaBridgeClient {
  #resolveConfig;
  #fetch;
  #versionCache = null;

  /** resolveConfig() -> { baseUrl, token, configured } (token may be ''). */
  constructor({ resolveConfig, fetchImpl } = {}) {
    this.#resolveConfig = resolveConfig;
    this.#fetch = fetchImpl ?? globalThis.fetch;
  }

  async config() {
    const raw = (await this.#resolveConfig?.()) ?? {};
    const envUrl = process.env[DSHA_ENV_URL];
    const envToken = process.env[DSHA_ENV_TOKEN];
    return {
      baseUrl: normalizeDshaBaseUrl(envUrl || raw.baseUrl || DSHA_DEFAULT_BASE_URL),
      token: typeof (envToken ?? raw.token) === 'string' ? (envToken ?? raw.token) : '',
      configured: Boolean(envUrl || envToken || raw.configured),
      tokenConfigured: Boolean(envToken || raw.token),
      fromEnv: Boolean(envUrl || envToken),
    };
  }

  async #request(endpointKey, params, { signal, timeoutMs } = {}) {
    const endpoint = DSHA_ENDPOINTS[endpointKey];
    if (!endpoint)
      throw new AppError(500, 'DSHA_ENDPOINT_UNKNOWN', `未知 DSHA 端点 ${endpointKey}`);
    const config = await this.config();
    const url = new URL(`${config.baseUrl}${endpoint.path}`);
    for (const [key, value] of Object.entries(params ?? {})) {
      if (value === undefined || value === null || value === '') continue;
      url.searchParams.set(key, String(value)); // URL-encoded, incl. 中文/空格/|
    }
    const timeout = timeoutMs ?? endpoint.timeoutMs ?? 15_000;
    const signals = [AbortSignal.timeout(timeout)];
    if (signal) signals.push(signal);
    let response;
    try {
      response = await this.#fetch(url, {
        method: 'GET',
        headers: config.token ? { 'X-Token': config.token } : {},
        signal: AbortSignal.any(signals),
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      // Action + transport failure: it may already have executed.
      if (endpoint.action)
        return {
          ok: false,
          code: 'EXECUTION_UNKNOWN',
          output: `[EXECUTION_UNKNOWN] DSHA 桥请求中断（${endpoint.path}），动作可能已执行。`,
          hint: '禁止自动重放，先用 android_get_state 等只读观察核对实际状态。',
        };
      return {
        ok: false,
        code: 'ERR',
        output: `[ERR] DSHA 桥不可达（${config.baseUrl}）：请确认 DSHA App 在前台、桥地址正确。`,
        hint: '桥不可达时不要反复重试，先请用户检查 DSHA 是否运行。',
      };
    }
    const text = await response.text().catch(() => '');
    let result = text;
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && 'result' in parsed) result = parsed.result;
    } catch {
      // Non-JSON body: treat the raw text as the result payload.
    }
    if (response.status === 401 || response.status === 403)
      return {
        ok: false,
        code: 'NO_PERMISSION',
        output: `NO_PERMISSION DSHA 桥拒绝凭据（HTTP ${response.status}），请检查设置里的桥 token。`,
        hint: '凭据只走 X-Token header，不要把 token 写进 URL。',
      };
    return parseDshaResult(result);
  }

  /** Feature detection via /app/version (cached). Never throws. */
  async status({ force = false } = {}) {
    const config = await this.config();
    const base = {
      configured: config.configured,
      baseUrl: config.baseUrl,
      tokenConfigured: config.tokenConfigured,
      fromEnv: config.fromEnv,
    };
    if (!config.configured)
      return {
        ...base,
        reachable: false,
        protocol: null,
        compatible: false,
        message: 'DSHA 桥未配置：在设置「工具与审批」填桥地址与 token 后可用。',
      };
    const cacheKey = `${config.baseUrl}|${config.tokenConfigured}`;
    if (
      !force &&
      this.#versionCache?.key === cacheKey &&
      Date.now() - this.#versionCache.at < VERSION_CACHE_MS
    )
      return { ...base, ...this.#versionCache.value };
    const envelope = await this.#request('version', {});
    const protocol = envelope.ok ? protocolOf(envelope.output) : null;
    const compatible = envelope.ok && (protocol === null || protocol === DSHA_BRIDGE_PROTOCOL);
    const value = {
      reachable: envelope.ok,
      protocol,
      compatible,
      versionOutput: envelope.output.slice(0, 500),
      message: !envelope.ok
        ? envelope.output
        : protocol !== null && protocol !== DSHA_BRIDGE_PROTOCOL
          ? `桥协议不匹配：期望 BRIDGE_PROTOCOL=${DSHA_BRIDGE_PROTOCOL}，实际 ${protocol}，已停止调用 DSHA 端点。`
          : 'DSHA 桥已连接。',
    };
    this.#versionCache = { key: cacheKey, at: Date.now(), value };
    return { ...base, ...value };
  }

  /**
   * Call one endpoint; always resolves to the { ok, code, output } envelope
   * (bridge failures are data for the model, not exceptions), except user
   * abort which rethrows.
   */
  async call(endpointKey, params, options = {}) {
    if (endpointKey !== 'version') {
      const status = await this.status();
      if (!status.configured)
        return {
          ok: false,
          code: 'DISABLED',
          output: 'DISABLED DSHA 桥未配置：在设置「工具与审批」填桥地址与 token 后可用。',
          hint: '不要重试，请用户先完成 DSHA 桥配置。',
        };
      if (status.protocol !== null && status.protocol !== DSHA_BRIDGE_PROTOCOL)
        return {
          ok: false,
          code: 'ERR',
          output: `[ERR] ${status.message}`,
          hint: '协议不匹配时不要调用新端点，请用户升级 DSHA 或 M-Aigent。',
        };
      if (!status.reachable && DSHA_ENDPOINTS[endpointKey]?.action)
        return {
          ok: false,
          code: 'ERR',
          output: `[ERR] DSHA 桥不可达（${status.baseUrl}），动作未发送。请确认 DSHA App 在前台。`,
          hint: '桥不可达时不要反复重试。',
        };
    }
    return this.#request(endpointKey, params, options);
  }
}

const OBSERVE_RULE =
  '节奏铁律：坐标必须来自最近一次 android_get_state 观察，不许凭记忆；动作后必须重新 android_get_state 验证，不要连发。';
const UNKNOWN_RULE = '结果未知（EXECUTION_UNKNOWN）时禁止重放，先观察实际状态。';

function definition(client, spec) {
  return {
    id: `dsha.${spec.name}`,
    name: spec.name,
    group: 'dsha',
    description: spec.description,
    sideEffects: spec.risk === 'read' ? 'none' : 'write',
    risk: spec.risk,
    requiresApproval: Boolean(spec.requiresApproval),
    ...(spec.approvalPrompt ? { approvalPrompt: spec.approvalPrompt } : {}),
    defaultEnabled: true,
    inputSchema: spec.inputSchema,
    outputSchema: { type: 'object' },
    async execute(args, context) {
      const params = spec.params ? spec.params(args) : args;
      const envelope = await client.call(spec.endpoint, params, { signal: context.signal });
      return { ...envelope, endpoint: DSHA_ENDPOINTS[spec.endpoint].path };
    },
  };
}

const noArgs = { type: 'object', properties: {}, additionalProperties: false };
const str = (maxLength = 2000) => ({ type: 'string', minLength: 1, maxLength });
const int = (minimum, maximum) => ({ type: 'integer', minimum, maximum });

/** Builtin DSHA tool definitions (MCP names first, then app_*). */
export function dshaToolDefinitions(client) {
  const specs = [
    {
      name: 'android_get_state',
      endpoint: 'uiDump',
      risk: 'read',
      description: `获取当前页面结构（无障碍树扁平文本+坐标）。${OBSERVE_RULE}`,
      inputSchema: noArgs,
    },
    {
      name: 'android_click',
      endpoint: 'uiTap',
      risk: 'write',
      requiresApproval: true,
      approvalPrompt: '在手机屏幕上点击 {text}{x},{y}',
      description: `点击控件：优先按 text 点，坐标会漂移；x/y 必须来自最近一次 android_get_state。动作后重新观察验证。${UNKNOWN_RULE}`,
      inputSchema: {
        type: 'object',
        properties: { text: str(500), x: int(0, 100000), y: int(0, 100000) },
        additionalProperties: false,
      },
      params: (args) => (args.text ? { text: args.text } : { x: args.x, y: args.y }),
    },
    {
      name: 'android_swipe',
      endpoint: 'uiSwipe',
      risk: 'write',
      requiresApproval: true,
      approvalPrompt: '在手机屏幕上滑动',
      description: `滑动屏幕，坐标来自最近观察，ms 50–3000。动作后重新 android_get_state。${UNKNOWN_RULE}`,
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
    {
      name: 'android_type',
      endpoint: 'uiInput',
      risk: 'write',
      requiresApproval: true,
      approvalPrompt: '向手机当前输入框填入文本',
      description: `填当前焦点输入框（≤2000 字）；无焦点先 android_click。动作后重新 android_get_state。${UNKNOWN_RULE}`,
      inputSchema: {
        type: 'object',
        properties: { text: str(2000) },
        required: ['text'],
        additionalProperties: false,
      },
    },
    {
      name: 'android_key',
      endpoint: 'uiKey',
      risk: 'write',
      requiresApproval: true,
      approvalPrompt: '按手机导航键 {name}',
      description: `导航键 back/home/recents/notifications/quicksettings/lock。动作后重新 android_get_state。${UNKNOWN_RULE}`,
      inputSchema: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            enum: ['back', 'home', 'recents', 'notifications', 'quicksettings', 'lock'],
          },
        },
        required: ['name'],
        additionalProperties: false,
      },
    },
    {
      name: 'android_screenshot',
      endpoint: 'uiScreenshot',
      risk: 'read',
      description:
        '截屏并返回保存路径（不回 base64）。SCREEN_TARGET_UNAVAILABLE 是环境态，不是参数错误。',
      inputSchema: noArgs,
    },
    {
      name: 'app_device',
      endpoint: 'device',
      risk: 'read',
      description: '设备信息：机型/系统/电量/网络/屏幕/存储/内存。',
      inputSchema: noArgs,
    },
    {
      name: 'app_apps',
      endpoint: 'apps',
      risk: 'read',
      description: '列已安装应用，可按 q 搜索、limit 限量、user=1 只看用户应用。',
      inputSchema: {
        type: 'object',
        properties: { q: str(200), limit: int(1, 500), user: { type: 'boolean' } },
        additionalProperties: false,
      },
      params: (args) => ({ q: args.q, limit: args.limit, user: args.user ? 1 : undefined }),
    },
    {
      name: 'app_launch',
      endpoint: 'launch',
      risk: 'execute',
      requiresApproval: true,
      approvalPrompt: '在手机上启动应用 {pkg}',
      description: `按包名启动应用。启动后 android_get_state 验证。${UNKNOWN_RULE}`,
      inputSchema: {
        type: 'object',
        properties: { pkg: str(256) },
        required: ['pkg'],
        additionalProperties: false,
      },
    },
    {
      name: 'app_clipboard_read',
      endpoint: 'clipRead',
      risk: 'read',
      requiresApproval: true,
      approvalPrompt: '读取手机剪贴板',
      description: '读取剪贴板文本（隐私敏感，需用户批准）。',
      inputSchema: noArgs,
    },
    {
      name: 'app_clipboard_write',
      endpoint: 'clipWrite',
      risk: 'write',
      requiresApproval: true,
      approvalPrompt: '写入手机剪贴板',
      description: '写剪贴板（需 DSHA App 在前台）。',
      inputSchema: {
        type: 'object',
        properties: { text: str(8000) },
        required: ['text'],
        additionalProperties: false,
      },
    },
    {
      name: 'app_read_file',
      endpoint: 'readfile',
      risk: 'read',
      description: '按路径读设备文件文本；凭据区（.dsh/.ssh/.android）桥侧不可读，不要尝试绕过。',
      inputSchema: {
        type: 'object',
        properties: { path: str(1024) },
        required: ['path'],
        additionalProperties: false,
      },
    },
    {
      name: 'app_ask',
      endpoint: 'ask',
      risk: 'read',
      description:
        '阻塞式向用户提问并等回答：q 为问题，options 最多 3 个。要用户拍板时用它，不要干等猜测。',
      inputSchema: {
        type: 'object',
        properties: {
          q: str(1000),
          options: {
            type: 'array',
            items: str(100),
            minItems: 1,
            maxItems: 3,
          },
        },
        required: ['q'],
        additionalProperties: false,
      },
      params: (args) => ({
        q: args.q,
        options: Array.isArray(args.options) ? args.options.slice(0, 3).join('|') : undefined,
      }),
    },
    {
      name: 'app_notify',
      endpoint: 'notify',
      risk: 'write',
      description: '发通知栏通知。',
      inputSchema: {
        type: 'object',
        properties: { title: str(200), text: str(2000) },
        required: ['title', 'text'],
        additionalProperties: false,
      },
    },
    {
      name: 'app_toast',
      endpoint: 'toast',
      risk: 'write',
      description: 'App 内 toast 提示。',
      inputSchema: {
        type: 'object',
        properties: { text: str(500) },
        required: ['text'],
        additionalProperties: false,
      },
    },
    {
      name: 'app_vibrate',
      endpoint: 'vibrate',
      risk: 'write',
      description: '震动提醒（长任务完成叫人）。',
      inputSchema: {
        type: 'object',
        properties: { ms: int(1, 10000) },
        required: ['ms'],
        additionalProperties: false,
      },
    },
    {
      name: 'app_share',
      endpoint: 'share',
      risk: 'execute',
      requiresApproval: true,
      approvalPrompt: '通过手机分享内容',
      description: '系统分享 text 或文件 path。',
      inputSchema: {
        type: 'object',
        properties: { text: str(8000), path: str(1024) },
        additionalProperties: false,
      },
    },
    {
      name: 'app_open',
      endpoint: 'open',
      risk: 'execute',
      requiresApproval: true,
      approvalPrompt: '在手机上打开链接 {url}',
      description: '打开链接。打开后 android_get_state 验证。',
      inputSchema: {
        type: 'object',
        properties: { url: str(2048) },
        required: ['url'],
        additionalProperties: false,
      },
    },
    {
      name: 'app_export',
      endpoint: 'export',
      risk: 'execute',
      requiresApproval: true,
      approvalPrompt: '把文件导出到 Download/DSHA：{path}',
      description: '把产物文件导出交给用户（落 Download/DSHA）；凭据区不可导出。',
      inputSchema: {
        type: 'object',
        properties: { path: str(1024) },
        required: ['path'],
        additionalProperties: false,
      },
    },
    {
      name: 'app_location',
      endpoint: 'location',
      risk: 'read',
      requiresApproval: true,
      approvalPrompt: '读取手机定位',
      description:
        '读取定位（默认关闭，需用户在 DSHA 配置页开启；fresh=1 强制重定位可能等数秒）。DISABLED 时告诉用户去开启。',
      inputSchema: {
        type: 'object',
        properties: { fresh: { type: 'boolean' } },
        additionalProperties: false,
      },
      params: (args) => ({ fresh: args.fresh ? 1 : undefined }),
    },
    {
      name: 'app_sensors',
      endpoint: 'sensors',
      risk: 'read',
      description: '列可用传感器（默认关闭，需 DSHA 配置页开启）。',
      inputSchema: noArgs,
    },
    {
      name: 'app_sensor',
      endpoint: 'sensor',
      risk: 'read',
      description:
        '读单个传感器：light/accel/gyro/magnet/pressure/proximity/gravity/rotation/steps。',
      inputSchema: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            enum: [
              'light',
              'accel',
              'gyro',
              'magnet',
              'pressure',
              'proximity',
              'gravity',
              'rotation',
              'steps',
            ],
          },
        },
        required: ['name'],
        additionalProperties: false,
      },
    },
    {
      name: 'app_torch',
      endpoint: 'torch',
      risk: 'write',
      requiresApproval: true,
      approvalPrompt: '开关手机手电筒',
      description: '开关手电筒。',
      inputSchema: {
        type: 'object',
        properties: { on: { type: 'boolean' } },
        required: ['on'],
        additionalProperties: false,
      },
      params: (args) => ({ on: args.on ? 1 : 0 }),
    },
    {
      name: 'app_version',
      endpoint: 'version',
      risk: 'read',
      description: '桥协议版本与 App 版本（特性检测）。协议不匹配时不要调用新端点。',
      inputSchema: noArgs,
    },
    {
      name: 'app_help',
      endpoint: 'help',
      risk: 'read',
      description: 'DSHA 桥帮助（端点清单）。',
      inputSchema: noArgs,
    },
    {
      name: 'app_plugins',
      endpoint: 'plugins',
      risk: 'read',
      description: '列 DSHA 插件。',
      inputSchema: noArgs,
    },
    {
      name: 'app_vscreen_status',
      endpoint: 'vscreenStatus',
      risk: 'read',
      description:
        '虚拟屏状态：displayId、尺寸、frameSeq。虚拟屏输入必须带最新 frameSeq，先查状态再操作，旧 frameSeq 直接失败。',
      inputSchema: noArgs,
    },
    {
      name: 'app_vscreen_create',
      endpoint: 'vscreenCreate',
      risk: 'write',
      requiresApproval: true,
      approvalPrompt: '创建独立虚拟屏',
      description: '创建独立虚拟屏（Android 11+），orientation portrait/landscape。',
      inputSchema: {
        type: 'object',
        properties: {
          orientation: { type: 'string', enum: ['portrait', 'landscape'] },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'app_vscreen_launch',
      endpoint: 'vscreenLaunch',
      risk: 'execute',
      requiresApproval: true,
      approvalPrompt: '在虚拟屏启动应用 {package}',
      description:
        '在虚拟屏按包名启动应用。操作前先 app_vscreen_status 取最新 frameSeq，输入必须带最新 frameSeq。',
      inputSchema: {
        type: 'object',
        properties: { package: str(256), frameSeq: int(0, 1000000000) },
        required: ['package'],
        additionalProperties: false,
      },
    },
    {
      name: 'app_vscreen_see',
      endpoint: 'vscreenSee',
      risk: 'read',
      description: '看虚拟屏最新预览；同时核对 frameSeq 是否已变化。',
      inputSchema: noArgs,
    },
    {
      name: 'app_vscreen_close',
      endpoint: 'vscreenClose',
      risk: 'write',
      requiresApproval: true,
      approvalPrompt: '关闭并回收虚拟屏',
      description: '关闭虚拟屏并回收。',
      inputSchema: noArgs,
    },
  ];
  return specs.map((spec) => definition(client, spec));
}

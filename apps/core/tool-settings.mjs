import { mkdir, readFile, rename, writeFile, chmod, rm } from 'node:fs/promises';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { AppError } from '../server/errors.mjs';
import { DSHA_DEFAULT_BASE_URL, normalizeDshaBaseUrl } from './dsha-bridge.mjs';
import { OWN_BRIDGE_DEFAULT_BASE_URL, normalizeOwnBridgeBaseUrl } from './own-bridge.mjs';

// Tool settings + call logs, persisted as private files (0600) in the data
// directory, beside direct-providers.json. Settings hold the global
// approval mode, the conversation tools default and per-tool enable
// overrides. Logs are bounded and store only redacted argument summaries:
// never secrets, never full file contents (the tool journal deliberately
// stores no arguments at all; this is the human-facing summary layer).

const SETTINGS_FILE = 'tool-settings.json';
const LOGS_FILE = 'tool-logs.json';
export const MAX_TOOL_LOGS = 200;
export const APPROVAL_MODES = Object.freeze(['auto', 'ask', 'deny']);
export const INFERENCE_CHANNELS = Object.freeze(['direct', 'gateway']);
// Tool-execution rounds per user turn. null = unlimited (the agent loop's
// repeat/failure detection still stops runaway loops). Default 50: the
// old hard cap of 10 ran out after a few ordinary calls.
export const TOOL_ROUND_LIMITS = Object.freeze([10, 25, 50, 100, null]);
export const DEFAULT_TOOL_ROUND_LIMIT = 50;
// Concurrent subagents (Muse-style delegation). Default 3: enough to
// parallelize, far from the swarm that once clogged a 10-concurrency
// upstream. Depth is separately capped at 1 in the subagent manager.
export const SUBAGENT_LIMITS = Object.freeze([1, 2, 3, 5]);
export const DEFAULT_SUBAGENT_LIMIT = 3;
// DSH-style permission menu tiers. approvalMode/toolsEnabledDefault are
// kept in sync as the legacy projection so older clients/settings files
// keep working: read-only<->deny, workspace/auto-review<->ask,
// full<->auto, off<->toolsEnabledDefault=false.
export const PERMISSION_MODES = Object.freeze([
  'read-only',
  'workspace',
  'full',
  'auto-review',
  'off',
]);
const PERMISSION_PROJECTION = {
  'read-only': { approvalMode: 'deny', toolsEnabledDefault: true },
  workspace: { approvalMode: 'ask', toolsEnabledDefault: true },
  full: { approvalMode: 'auto', toolsEnabledDefault: true },
  'auto-review': { approvalMode: 'ask', toolsEnabledDefault: true },
  // off only flips the tools default; the last approval mode is kept
  // so turning tools back on restores it.
  off: { toolsEnabledDefault: false },
};
export function permissionFromLegacy(approvalMode, toolsEnabledDefault) {
  if (toolsEnabledDefault === false) return 'off';
  if (approvalMode === 'auto') return 'full';
  if (approvalMode === 'deny') return 'read-only';
  return 'auto-review';
}

const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const failure = (status, code, message) => new AppError(status, code, message);

const SECRET_KEY = /(key|token|secret|password|passwd|authorization|credential|cookie)/i;
const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:api[_-]?key|access[_-]?token|secret|password)\s*[:=]\s*\S+/gi,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
];

/** Mask likely secrets inside a short human-facing string. */
export function redactText(value, maxLength = 240) {
  let text = String(value ?? '');
  for (const pattern of SECRET_PATTERNS) text = text.replace(pattern, '<redacted>');
  text = text.replace(/\s+/g, ' ').trim();
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

function summarizeValue(key, value) {
  if (SECRET_KEY.test(key)) return '<redacted>';
  if (typeof value === 'string') {
    // File contents and other long payloads never enter summaries/logs.
    if (key === 'content') return `<${Buffer.byteLength(value)} bytes>`;
    return redactText(value, 160);
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null)
    return String(value);
  if (Array.isArray(value)) return `<${value.length} items>`;
  if (record(value)) return `<${Object.keys(value).length} fields>`;
  return '<value>';
}

/**
 * One-line redacted argument summary, e.g.
 * `path=src/a.txt content=<128 bytes>` or `command=echo hi`.
 */
export function argumentsSummary(args) {
  if (!record(args)) return redactText(JSON.stringify(args ?? null), 240);
  const parts = Object.entries(args).map(([key, value]) => `${key}=${summarizeValue(key, value)}`);
  return redactText(parts.join(' '), 300);
}

/** Deep-copy arguments for the approval prompt: long strings truncated, secrets masked. */
export function approvalArguments(args) {
  if (!record(args)) return {};
  const result = {};
  for (const [key, value] of Object.entries(args)) {
    if (SECRET_KEY.test(key)) result[key] = '<redacted>';
    else if (typeof value === 'string')
      result[key] =
        value.length > 2000
          ? `${redactText(value.slice(0, 2000), 2000)}…<truncated ${value.length} chars>`
          : redactText(value, 2000);
    else if (typeof value === 'number' || typeof value === 'boolean' || value === null)
      result[key] = value;
    else result[key] = redactText(JSON.stringify(value), 500);
  }
  return result;
}

async function persistPrivate(directory, file, value) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const target = path.join(directory, file);
  const tmp = `${target}.tmp-${randomBytes(6).toString('hex')}`;
  try {
    await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, target);
    await chmod(target, 0o600);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw failure(500, 'TOOL_SETTINGS_WRITE_FAILED', '工具设置保存失败，请重试。');
  }
}

async function loadPrivate(directory, file, code, message) {
  try {
    const parsed = JSON.parse(await readFile(path.join(directory, file), 'utf8'));
    if (!record(parsed)) throw new Error('not an object');
    return parsed;
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw failure(500, code, message);
  }
}

/** Settings DTO for APIs/UI: bridge token is write-only, never echoed. */
export function publicToolSettings(settings) {
  const { dsha, ownBridge, ...rest } = settings ?? {};
  return {
    ...rest,
    dsha: {
      baseUrl: dsha?.baseUrl ?? DSHA_DEFAULT_BASE_URL,
      configured: dsha?.configured === true,
      tokenConfigured: Boolean(dsha?.token),
      tokenFile: typeof dsha?.tokenFile === 'string' ? dsha.tokenFile : '',
    },
    // Own bridge host config: same write-only token rule as DSHA.
    ownBridge: {
      baseUrl: ownBridge?.baseUrl ?? OWN_BRIDGE_DEFAULT_BASE_URL,
      configured: ownBridge?.configured === true,
      tokenConfigured: Boolean(ownBridge?.token),
      tokenFile: typeof ownBridge?.tokenFile === 'string' ? ownBridge.tokenFile : '',
    },
  };
}

export class ToolSettingsStore {
  #directory;
  #settings = null;
  #logs = null;
  #queue = Promise.resolve();

  constructor(dataDirectory) {
    this.#directory = dataDirectory;
  }

  #serialize(task) {
    const next = this.#queue.then(task, task);
    this.#queue = next.catch(() => {});
    return next;
  }

  async #loadSettings() {
    if (this.#settings) return this.#settings;
    const parsed = await loadPrivate(
      this.#directory,
      SETTINGS_FILE,
      'TOOL_SETTINGS_INVALID',
      '工具设置文件损坏，请检查数据目录。',
    );
    const tools = {};
    if (record(parsed?.tools)) {
      for (const [key, value] of Object.entries(parsed.tools)) {
        if (
          typeof key === 'string' &&
          key.length <= 256 &&
          record(value) &&
          typeof value.enabled === 'boolean'
        )
          tools[key] = { enabled: value.enabled };
      }
    }
    let dsha = { baseUrl: DSHA_DEFAULT_BASE_URL, token: '', tokenFile: '', configured: false };
    if (record(parsed?.dsha)) {
      try {
        dsha = {
          baseUrl: normalizeDshaBaseUrl(parsed.dsha.baseUrl),
          token: typeof parsed.dsha.token === 'string' ? parsed.dsha.token.slice(0, 512) : '',
          tokenFile:
            typeof parsed.dsha.tokenFile === 'string' ? parsed.dsha.tokenFile.slice(0, 1024) : '',
          configured: parsed.dsha.configured === true,
        };
      } catch {
        dsha = { baseUrl: DSHA_DEFAULT_BASE_URL, token: '', tokenFile: '', configured: false };
      }
    }
    let ownBridge = {
      baseUrl: OWN_BRIDGE_DEFAULT_BASE_URL,
      token: '',
      tokenFile: '',
      configured: false,
    };
    if (record(parsed?.ownBridge)) {
      try {
        ownBridge = {
          baseUrl: normalizeOwnBridgeBaseUrl(parsed.ownBridge.baseUrl),
          token:
            typeof parsed.ownBridge.token === 'string' ? parsed.ownBridge.token.slice(0, 512) : '',
          tokenFile:
            typeof parsed.ownBridge.tokenFile === 'string'
              ? parsed.ownBridge.tokenFile.slice(0, 1024)
              : '',
          configured: parsed.ownBridge.configured === true,
        };
      } catch {
        ownBridge = {
          baseUrl: OWN_BRIDGE_DEFAULT_BASE_URL,
          token: '',
          tokenFile: '',
          configured: false,
        };
      }
    }
    const legacyApproval = APPROVAL_MODES.includes(parsed?.approvalMode)
      ? parsed.approvalMode
      : 'ask';
    const legacyTools =
      typeof parsed?.toolsEnabledDefault === 'boolean' ? parsed.toolsEnabledDefault : true;
    const permissionMode = PERMISSION_MODES.includes(parsed?.permissionMode)
      ? parsed.permissionMode
      : permissionFromLegacy(legacyApproval, legacyTools);
    this.#settings = {
      permissionMode,
      approvalMode: legacyApproval,
      toolsEnabledDefault: legacyTools,
      ...PERMISSION_PROJECTION[permissionMode],
      inferenceChannel: INFERENCE_CHANNELS.includes(parsed?.inferenceChannel)
        ? parsed.inferenceChannel
        : 'direct',
      toolRoundLimit: TOOL_ROUND_LIMITS.includes(parsed?.toolRoundLimit)
        ? parsed.toolRoundLimit
        : DEFAULT_TOOL_ROUND_LIMIT,
      subagentLimit: SUBAGENT_LIMITS.includes(parsed?.subagentLimit)
        ? parsed.subagentLimit
        : DEFAULT_SUBAGENT_LIMIT,
      tools,
      dsha,
      ownBridge,
    };
    return this.#settings;
  }

  /** Raw persisted settings (per-tool entries are overrides only). */
  async get() {
    return structuredClone(await this.#loadSettings());
  }

  /**
   * Merge a partial update: { approvalMode?, toolsEnabledDefault?,
   * tools?: { [key]: { enabled } | boolean } }. Unknown fields rejected.
   */
  async update(patch) {
    if (!record(patch)) throw failure(400, 'INVALID_TOOL_SETTINGS', '工具设置应为 JSON 对象。');
    for (const key of Object.keys(patch)) {
      if (
        ![
          'approvalMode',
          'toolsEnabledDefault',
          'permissionMode',
          'inferenceChannel',
          'toolRoundLimit',
          'subagentLimit',
          'tools',
          'dsha',
          'ownBridge',
        ].includes(key)
      )
        throw failure(400, 'INVALID_TOOL_SETTINGS', `工具设置不接受 ${key} 字段。`);
    }
    if (patch.approvalMode !== undefined && !APPROVAL_MODES.includes(patch.approvalMode))
      throw failure(400, 'INVALID_TOOL_SETTINGS', 'approvalMode 仅接受 auto、ask 或 deny。');
    if (patch.toolsEnabledDefault !== undefined && typeof patch.toolsEnabledDefault !== 'boolean')
      throw failure(400, 'INVALID_TOOL_SETTINGS', 'toolsEnabledDefault 应为布尔值。');
    if (patch.permissionMode !== undefined && !PERMISSION_MODES.includes(patch.permissionMode))
      throw failure(
        400,
        'INVALID_TOOL_SETTINGS',
        'permissionMode 仅接受 read-only、workspace、full、auto-review 或 off。',
      );
    if (
      patch.inferenceChannel !== undefined &&
      !INFERENCE_CHANNELS.includes(patch.inferenceChannel)
    )
      throw failure(400, 'INVALID_TOOL_SETTINGS', 'inferenceChannel 仅接受 direct 或 gateway。');
    if (patch.toolRoundLimit !== undefined && !TOOL_ROUND_LIMITS.includes(patch.toolRoundLimit))
      throw failure(
        400,
        'INVALID_TOOL_SETTINGS',
        'toolRoundLimit 仅接受 10、25、50、100 或 null（不限）。',
      );
    if (patch.subagentLimit !== undefined && !SUBAGENT_LIMITS.includes(patch.subagentLimit))
      throw failure(400, 'INVALID_TOOL_SETTINGS', 'subagentLimit 仅接受 1、2、3 或 5。');
    if (patch.tools !== undefined) {
      if (!record(patch.tools) || Object.keys(patch.tools).length > 256)
        throw failure(400, 'INVALID_TOOL_SETTINGS', 'tools 应为工具开关对象。');
      for (const [key, value] of Object.entries(patch.tools)) {
        const enabled =
          typeof value === 'boolean' ? value : record(value) ? value.enabled : undefined;
        if (!key || key.length > 256 || typeof enabled !== 'boolean')
          throw failure(400, 'INVALID_TOOL_SETTINGS', `工具 ${key} 的 enabled 应为布尔值。`);
        if (record(value) && Object.keys(value).some((field) => field !== 'enabled'))
          throw failure(400, 'INVALID_TOOL_SETTINGS', `工具 ${key} 仅接受 enabled 字段。`);
      }
    }
    if (patch.dsha !== undefined) {
      if (!record(patch.dsha)) throw failure(400, 'INVALID_TOOL_SETTINGS', 'dsha 应为对象。');
      for (const key of Object.keys(patch.dsha)) {
        if (!['baseUrl', 'token', 'tokenFile'].includes(key))
          throw failure(400, 'INVALID_TOOL_SETTINGS', `dsha 不接受 ${key} 字段。`);
      }
      if (patch.dsha.baseUrl !== undefined) normalizeDshaBaseUrl(patch.dsha.baseUrl);
      if (
        patch.dsha.token !== undefined &&
        patch.dsha.token !== null &&
        (typeof patch.dsha.token !== 'string' || patch.dsha.token.length > 512)
      )
        throw failure(400, 'INVALID_TOOL_SETTINGS', 'dsha token 应为字符串。');
      if (
        patch.dsha.tokenFile !== undefined &&
        patch.dsha.tokenFile !== null &&
        (typeof patch.dsha.tokenFile !== 'string' || patch.dsha.tokenFile.length > 1024)
      )
        throw failure(400, 'INVALID_TOOL_SETTINGS', 'dsha tokenFile 应为文件路径字符串。');
    }
    if (patch.ownBridge !== undefined) {
      if (!record(patch.ownBridge))
        throw failure(400, 'INVALID_TOOL_SETTINGS', 'ownBridge 应为对象。');
      for (const key of Object.keys(patch.ownBridge)) {
        if (!['baseUrl', 'token', 'tokenFile'].includes(key))
          throw failure(400, 'INVALID_TOOL_SETTINGS', `ownBridge 不接受 ${key} 字段。`);
      }
      if (patch.ownBridge.baseUrl !== undefined) normalizeOwnBridgeBaseUrl(patch.ownBridge.baseUrl);
      if (
        patch.ownBridge.token !== undefined &&
        patch.ownBridge.token !== null &&
        (typeof patch.ownBridge.token !== 'string' || patch.ownBridge.token.length > 512)
      )
        throw failure(400, 'INVALID_TOOL_SETTINGS', 'ownBridge token 应为字符串。');
      if (
        patch.ownBridge.tokenFile !== undefined &&
        patch.ownBridge.tokenFile !== null &&
        (typeof patch.ownBridge.tokenFile !== 'string' || patch.ownBridge.tokenFile.length > 1024)
      )
        throw failure(400, 'INVALID_TOOL_SETTINGS', 'ownBridge tokenFile 应为文件路径字符串。');
    }
    return this.#serialize(async () => {
      const settings = structuredClone(await this.#loadSettings());
      // permissionMode is authoritative; legacy fields project from it.
      // A legacy-only patch (old settings UI) maps back the other way.
      if (patch.permissionMode !== undefined) {
        settings.permissionMode = patch.permissionMode;
        Object.assign(settings, PERMISSION_PROJECTION[patch.permissionMode]);
      } else if (patch.approvalMode !== undefined || patch.toolsEnabledDefault !== undefined) {
        if (patch.approvalMode !== undefined) settings.approvalMode = patch.approvalMode;
        if (patch.toolsEnabledDefault !== undefined)
          settings.toolsEnabledDefault = patch.toolsEnabledDefault;
        settings.permissionMode = permissionFromLegacy(
          settings.approvalMode,
          settings.toolsEnabledDefault,
        );
        Object.assign(settings, PERMISSION_PROJECTION[settings.permissionMode]);
      }
      if (patch.inferenceChannel !== undefined) settings.inferenceChannel = patch.inferenceChannel;
      if (patch.toolRoundLimit !== undefined) settings.toolRoundLimit = patch.toolRoundLimit;
      if (patch.subagentLimit !== undefined) settings.subagentLimit = patch.subagentLimit;
      if (patch.dsha !== undefined) {
        // Saving bridge settings marks it configured. Empty token keeps the
        // stored one; token:null clears it. Token never leaves this file.
        if (patch.dsha.baseUrl !== undefined)
          settings.dsha.baseUrl = normalizeDshaBaseUrl(patch.dsha.baseUrl);
        if (typeof patch.dsha.token === 'string' && patch.dsha.token)
          settings.dsha.token = patch.dsha.token;
        if (patch.dsha.token === null) settings.dsha.token = '';
        if (typeof patch.dsha.tokenFile === 'string')
          settings.dsha.tokenFile = patch.dsha.tokenFile.trim();
        if (patch.dsha.tokenFile === null) settings.dsha.tokenFile = '';
        settings.dsha.configured = true;
      }
      if (patch.ownBridge !== undefined) {
        if (patch.ownBridge.baseUrl !== undefined)
          settings.ownBridge.baseUrl = normalizeOwnBridgeBaseUrl(patch.ownBridge.baseUrl);
        if (typeof patch.ownBridge.token === 'string' && patch.ownBridge.token)
          settings.ownBridge.token = patch.ownBridge.token;
        if (patch.ownBridge.token === null) settings.ownBridge.token = '';
        if (typeof patch.ownBridge.tokenFile === 'string')
          settings.ownBridge.tokenFile = patch.ownBridge.tokenFile.trim();
        if (patch.ownBridge.tokenFile === null) settings.ownBridge.tokenFile = '';
        settings.ownBridge.configured = true;
      }
      for (const [key, value] of Object.entries(patch.tools ?? {})) {
        settings.tools[key] = { enabled: typeof value === 'boolean' ? value : value.enabled };
      }
      await persistPrivate(this.#directory, SETTINGS_FILE, settings);
      this.#settings = settings;
      return structuredClone(settings);
    });
  }

  async #loadLogs() {
    if (this.#logs) return this.#logs;
    const parsed = await loadPrivate(
      this.#directory,
      LOGS_FILE,
      'TOOL_LOGS_INVALID',
      '工具日志文件损坏，请检查数据目录。',
    );
    this.#logs = Array.isArray(parsed?.logs)
      ? parsed.logs.filter(record).slice(-MAX_TOOL_LOGS)
      : [];
    return this.#logs;
  }

  /** Append one bounded, redacted call record. Never throws into the caller path. */
  async record(entry) {
    const safe = {
      id: randomUUID(),
      at: new Date().toISOString(),
      conversationId: typeof entry.conversationId === 'string' ? entry.conversationId : null,
      tool: redactText(entry.tool ?? 'unknown', 128),
      kind: typeof entry.kind === 'string' ? entry.kind : 'builtin',
      status: typeof entry.status === 'string' ? entry.status : 'failed',
      durationMs: Number.isFinite(entry.durationMs) ? Math.round(entry.durationMs) : null,
      argumentsSummary: redactText(entry.argumentsSummary ?? '', 300),
      summary: redactText(entry.summary ?? '', 300),
    };
    return this.#serialize(async () => {
      const logs = [...(await this.#loadLogs()), safe].slice(-MAX_TOOL_LOGS);
      await persistPrivate(this.#directory, LOGS_FILE, { logs });
      this.#logs = logs;
      return safe;
    }).catch(() => safe);
  }

  /** Most recent first. */
  async list(limit = 100) {
    const logs = await this.#loadLogs();
    const bounded = Number.isSafeInteger(limit) ? Math.min(Math.max(limit, 1), MAX_TOOL_LOGS) : 100;
    return structuredClone(logs.slice(-bounded).reverse());
  }
}

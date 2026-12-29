import { ApiError, request } from './runtime';
import type { PermissionMode } from './domain/types';
export type { PermissionMode };

// Real backend tool catalog / settings / logs / approvals.
// Contracts (implemented server-side):
//   GET  /api/capabilities      -> catalog with tools/skills/mcpConnections
//   GET  /api/tools/settings    -> { approvalMode, toolsEnabledDefault, tools }
//   PUT  /api/tools/settings    -> partial update, same-origin + X-M-Aigent
//   GET  /api/tools/logs?limit= -> { logs } newest first, summaries redacted
//   POST /api/tool-approvals/:approvalId { decision: 'approve' | 'deny' }

export type ToolKind = 'builtin' | 'bridge' | 'mcp' | 'skill';
export type ToolRisk = 'read' | 'write' | 'execute';
export type ApprovalMode = 'auto' | 'ask' | 'deny';
export type InferenceChannel = 'direct' | 'gateway';
/** Tool-execution rounds per turn; null = unlimited (repeat/failure detection still guards). */
export type ToolRoundLimit = 10 | 25 | 50 | 100 | null;
export const TOOL_ROUND_LIMIT_OPTIONS: Array<{ id: ToolRoundLimit; label: string }> = [
  { id: 10, label: '10 轮' },
  { id: 25, label: '25 轮' },
  { id: 50, label: '50 轮' },
  { id: 100, label: '100 轮' },
  { id: null, label: '不限' },
];
export type ToolStepStatus = 'succeeded' | 'failed' | 'denied' | 'timeout';
/** Concurrent subagents; depth is separately capped at 1. */
export type SubagentLimit = 1 | 2 | 3 | 5;
export const SUBAGENT_LIMIT_OPTIONS: Array<{ id: SubagentLimit; label: string }> = [
  { id: 1, label: '1 个' },
  { id: 2, label: '2 个' },
  { id: 3, label: '3 个' },
  { id: 5, label: '5 个' },
];
/** Rolling summary (3.3.8): summarise every N rounds, keep M verbatim. */
export type SummaryEveryRounds = 5 | 10 | 15 | 20;
export const SUMMARY_EVERY_OPTIONS: Array<{ id: SummaryEveryRounds; label: string }> = [
  { id: 5, label: '5 轮' },
  { id: 10, label: '10 轮' },
  { id: 15, label: '15 轮' },
  { id: 20, label: '20 轮' },
];
export type SummaryKeepRecentRounds = 3 | 6 | 10;
export const SUMMARY_KEEP_OPTIONS: Array<{ id: SummaryKeepRecentRounds; label: string }> = [
  { id: 3, label: '3 轮' },
  { id: 6, label: '6 轮' },
  { id: 10, label: '10 轮' },
];

export interface CatalogTool {
  kind: ToolKind;
  key: string;
  name: string;
  description: string;
  inputSchema: unknown;
  sideEffects: string;
  risk: ToolRisk;
  enabled: boolean;
  enabledPreference?: boolean;
  available?: boolean;
  unavailableReason?: string;
  requiresApproval?: boolean;
  approvalPrompt?: string;
  capability?: string;
  timeoutMs?: number | null;
}
export interface OwnBridgeSettings {
  baseUrl: string;
  configured: boolean;
  tokenConfigured: boolean;
  tokenFile?: string;
  tokenSource?: string;
}
export interface OwnBridgeStatus extends OwnBridgeSettings {
  reachable: boolean;
  protocol: number | null;
  compatible: boolean;
  hostPending: boolean;
  message: string;
  host?: Record<string, unknown> | null;
  capabilities?: string[];
  fromEnv?: boolean;
  service?: BridgeServiceStatus;
}
export interface BridgeServiceStatus {
  running: boolean;
  reachable: boolean;
  version: string | null;
  bootId: string | null;
  host: string;
  port: number;
  url: string;
  pid: number | null;
  pidAlive: boolean;
  guardian: { pid: number | null; running: boolean };
  logFile: string;
  bridgeLogFile: string;
}
export type BridgeServiceAction =
  'health' | 'start' | 'stop' | 'restart' | 'guardian-start' | 'guardian-stop';
export interface SkillSummary {
  name: string;
  description: string;
  sourceId: string;
  reference?: unknown;
}
export interface McpConnection {
  id: string;
  label?: string;
  transport?: string;
  status?: string;
  toolCount?: number;
  diagnostic?: { code?: string; message?: string };
}
export interface Capabilities {
  permissionMode: PermissionMode;
  tools: CatalogTool[];
  skills: { skills: SkillSummary[]; diagnostics: unknown[] };
  mcpConnections: McpConnection[];
  approvalMode: ApprovalMode;
  toolsEnabledDefault: boolean;
  inferenceChannel: InferenceChannel;
  toolRoundLimit: ToolRoundLimit;
  subagentLimit: SubagentLimit;
  taskEndNotification: boolean;
  replyDoneNotification: boolean;
  summaryEveryRounds: SummaryEveryRounds;
  summaryKeepRecentRounds: SummaryKeepRecentRounds;
  agentLoopConnected: boolean;
  ownBridge?: OwnBridgeSettings;
}
export interface ConnectorInfo {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  configured: boolean;
  config: Record<string, string>;
  credentialFields: Array<{ key: string; label: string; secret: boolean; configured: boolean }>;
  configFields: Array<{ key: string; label: string; default: string }>;
  tools: Array<{ name: string; label: string; risk: string }>;
}
export interface ToolSettings {
  permissionMode: PermissionMode;
  approvalMode: ApprovalMode;
  toolsEnabledDefault: boolean;
  inferenceChannel: InferenceChannel;
  toolRoundLimit: ToolRoundLimit;
  subagentLimit: SubagentLimit;
  taskEndNotification: boolean;
  replyDoneNotification: boolean;
  summaryEveryRounds: SummaryEveryRounds;
  summaryKeepRecentRounds: SummaryKeepRecentRounds;
  tools: Record<string, { enabled: boolean }>;
  ownBridge: OwnBridgeSettings;
  connectors: ConnectorInfo[];
}
export interface ToolLogEntry {
  id: string;
  at: string;
  conversationId?: string;
  tool: string;
  kind: string;
  status: string;
  durationMs: number | null;
  argumentsSummary: string;
  summary: string;
}

export const RISK_LABEL: Record<ToolRisk, string> = {
  read: '只读',
  write: '写入',
  execute: '执行',
};
export const RISK_TONE: Record<ToolRisk, 'green' | 'amber' | 'purple'> = {
  read: 'green',
  write: 'amber',
  execute: 'purple',
};
export const APPROVAL_MODE_LABEL: Record<ApprovalMode, string> = {
  auto: '自动',
  ask: '询问',
  deny: '禁止',
};
export const PERMISSION_OPTIONS: Array<{
  id: PermissionMode;
  label: string;
  hint: string;
  exp?: boolean;
  danger?: boolean;
}> = [
  { id: 'read-only', label: '仅可查看', hint: '只读工具自动执行；写入、执行与设备动作一律拒绝。' },
  {
    id: 'workspace',
    label: '工作区内修改',
    hint: '项目目录内写文件自动执行；执行命令、目录外与设备动作需审批。',
  },
  {
    id: 'full',
    label: '完全权限',
    hint: '高风险：写入与执行直接运行，不再弹审批。命令不是沙箱。',
    danger: true,
  },
  {
    id: 'auto-review',
    label: 'Auto review',
    hint: '写入与执行逐次弹审批卡，由你确认后才执行。',
    exp: true,
  },
  { id: 'off', label: '关闭工具', hint: '纯聊天，不向模型提供任何工具。' },
];
export const PERMISSION_LABEL: Record<PermissionMode, string> = Object.fromEntries(
  PERMISSION_OPTIONS.map((option) => [option.id, option.label]),
) as Record<PermissionMode, string>;
export const isPermissionMode = (value: unknown): value is PermissionMode =>
  PERMISSION_OPTIONS.some((option) => option.id === value);
const permissionMode = (
  value: unknown,
  fallback: PermissionMode = 'auto-review',
): PermissionMode => (isPermissionMode(value) ? value : fallback);
export const TOOL_STEP_STATUS_LABEL: Record<string, string> = {
  running: '运行中',
  awaiting_approval: '等待审批',
  succeeded: '已完成',
  failed: '失败',
  denied: '已拒绝',
  timeout: '超时',
};

const headers = { 'Content-Type': 'application/json', 'X-M-Aigent': '1' };
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const approvalMode = (value: unknown): ApprovalMode =>
  value === 'auto' || value === 'deny' ? value : 'ask';
const inferenceChannel = (value: unknown): InferenceChannel =>
  value === 'gateway' ? 'gateway' : 'direct';
const toolRoundLimit = (value: unknown): ToolRoundLimit =>
  value === null || value === 10 || value === 25 || value === 100 ? value : 50;
const subagentLimit = (value: unknown): SubagentLimit =>
  value === 1 || value === 2 || value === 5 ? value : 3;
const summaryEveryRounds = (value: unknown): SummaryEveryRounds =>
  value === 5 || value === 15 || value === 20 ? value : 10;
const summaryKeepRecentRounds = (value: unknown): SummaryKeepRecentRounds =>
  value === 3 || value === 10 ? value : 6;

function catalogTool(value: unknown): CatalogTool | null {
  if (!record(value) || typeof value.key !== 'string' || typeof value.name !== 'string')
    return null;
  return {
    kind:
      value.kind === 'mcp' || value.kind === 'skill' || value.kind === 'bridge'
        ? value.kind
        : 'builtin',
    key: value.key,
    name: value.name,
    description: typeof value.description === 'string' ? value.description : '',
    inputSchema: value.inputSchema ?? { type: 'object', properties: {} },
    sideEffects: typeof value.sideEffects === 'string' ? value.sideEffects : 'unknown',
    risk: value.risk === 'read' || value.risk === 'execute' ? value.risk : 'write',
    enabled: value.enabled !== false,
    enabledPreference: value.enabledPreference !== false,
    available: value.available !== false,
    unavailableReason:
      typeof value.unavailableReason === 'string' ? value.unavailableReason : undefined,
    requiresApproval: value.requiresApproval === true,
    approvalPrompt: typeof value.approvalPrompt === 'string' ? value.approvalPrompt : undefined,
    capability: typeof value.capability === 'string' ? value.capability : undefined,
    timeoutMs:
      value.timeoutMs === null || typeof value.timeoutMs === 'number' ? value.timeoutMs : undefined,
  };
}

export async function loadCapabilities(): Promise<Capabilities> {
  const result = await request<Record<string, unknown>>('/api/capabilities');
  if (!record(result) || !Array.isArray(result.tools))
    throw new ApiError('工具目录返回的数据格式有误，未展示为真实工具。');
  const skillsRaw = record(result.skills) ? result.skills : {};
  const skills = (Array.isArray(skillsRaw.skills) ? skillsRaw.skills : [])
    .filter(record)
    .filter((skill) => typeof skill.name === 'string')
    .map((skill) => ({
      name: skill.name as string,
      description: typeof skill.description === 'string' ? skill.description : '',
      sourceId: typeof skill.sourceId === 'string' ? skill.sourceId : '',
      reference: skill.reference,
    }));
  return {
    tools: result.tools.map(catalogTool).filter((tool): tool is CatalogTool => !!tool),
    skills: {
      skills,
      diagnostics: Array.isArray(skillsRaw.diagnostics) ? skillsRaw.diagnostics : [],
    },
    mcpConnections: (Array.isArray(result.mcpConnections) ? result.mcpConnections : []).filter(
      record,
    ) as unknown as McpConnection[],
    permissionMode: permissionMode(result.permissionMode),
    approvalMode: approvalMode(result.approvalMode),
    toolsEnabledDefault: result.toolsEnabledDefault !== false,
    inferenceChannel: inferenceChannel(result.inferenceChannel),
    toolRoundLimit: toolRoundLimit(result.toolRoundLimit),
    subagentLimit: subagentLimit(result.subagentLimit),
    taskEndNotification: result.taskEndNotification !== false,
    replyDoneNotification: result.replyDoneNotification !== false,
    summaryEveryRounds: summaryEveryRounds(result.summaryEveryRounds),
    summaryKeepRecentRounds: summaryKeepRecentRounds(result.summaryKeepRecentRounds),
    agentLoopConnected: result.agentLoopConnected === true,
    ownBridge: bridgeSettings(result.ownBridge),
  };
}

function bridgeSettings(value: unknown, fallback = 'http://127.0.0.1:3190'): OwnBridgeSettings {
  const raw = record(value) ? value : {};
  return {
    baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl : fallback,
    configured: raw.configured === true,
    tokenConfigured: raw.tokenConfigured === true,
    tokenFile: typeof raw.tokenFile === 'string' ? raw.tokenFile : '',
    tokenSource: typeof raw.tokenSource === 'string' ? raw.tokenSource : undefined,
  };
}

function connectorList(value: unknown): ConnectorInfo[] {
  if (!Array.isArray(value)) return [];
  return value.filter(record).map((raw) => ({
    id: typeof raw.id === 'string' ? raw.id : '',
    name: typeof raw.name === 'string' ? raw.name : '',
    description: typeof raw.description === 'string' ? raw.description : '',
    enabled: raw.enabled === true,
    configured: raw.configured === true,
    config: record(raw.config)
      ? (Object.fromEntries(
          Object.entries(raw.config).filter(([, v]) => typeof v === 'string'),
        ) as Record<string, string>)
      : {},
    credentialFields: (Array.isArray(raw.credentialFields) ? raw.credentialFields : [])
      .filter(record)
      .map((field) => ({
        key: String(field.key ?? ''),
        label: String(field.label ?? ''),
        secret: field.secret === true,
        configured: field.configured === true,
      })),
    configFields: (Array.isArray(raw.configFields) ? raw.configFields : [])
      .filter(record)
      .map((field) => ({
        key: String(field.key ?? ''),
        label: String(field.label ?? ''),
        default: String(field.default ?? ''),
      })),
    tools: (Array.isArray(raw.tools) ? raw.tools : []).filter(record).map((tool) => ({
      name: String(tool.name ?? ''),
      label: String(tool.label ?? ''),
      risk: String(tool.risk ?? ''),
    })),
  }));
}

function toolSettings(result: unknown): ToolSettings {
  if (!record(result)) throw new ApiError('工具设置返回的数据格式有误。');
  const tools: Record<string, { enabled: boolean }> = {};
  if (record(result.tools))
    for (const [key, value] of Object.entries(result.tools))
      if (record(value)) tools[key] = { enabled: value.enabled !== false };
  return {
    permissionMode: permissionMode(result.permissionMode),
    approvalMode: approvalMode(result.approvalMode),
    toolsEnabledDefault: result.toolsEnabledDefault !== false,
    inferenceChannel: inferenceChannel(result.inferenceChannel),
    toolRoundLimit: toolRoundLimit(result.toolRoundLimit),
    subagentLimit: subagentLimit(result.subagentLimit),
    taskEndNotification: result.taskEndNotification !== false,
    replyDoneNotification: result.replyDoneNotification !== false,
    summaryEveryRounds: summaryEveryRounds(result.summaryEveryRounds),
    summaryKeepRecentRounds: summaryKeepRecentRounds(result.summaryKeepRecentRounds),
    tools,
    ownBridge: bridgeSettings(result.ownBridge),
    connectors: connectorList(result.connectors),
  };
}

export async function loadToolSettings(): Promise<ToolSettings> {
  return toolSettings(await request('/api/tools/settings'));
}

export async function updateToolSettings(
  patch: Partial<{
    permissionMode: PermissionMode;
    approvalMode: ApprovalMode;
    toolsEnabledDefault: boolean;
    inferenceChannel: InferenceChannel;
    toolRoundLimit: ToolRoundLimit;
    subagentLimit: SubagentLimit;
    taskEndNotification: boolean;
    replyDoneNotification: boolean;
    summaryEveryRounds: SummaryEveryRounds;
    summaryKeepRecentRounds: SummaryKeepRecentRounds;
    tools: Record<string, { enabled: boolean }>;
    ownBridge: { baseUrl?: string; token?: string | null; tokenFile?: string | null };
    connectors: Record<
      string,
      {
        enabled?: boolean;
        config?: Record<string, string>;
        credentials?: Record<string, string | null>;
      }
    >;
  }>,
): Promise<ToolSettings> {
  return toolSettings(
    await request('/api/tools/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify(patch),
    }),
  );
}

export async function loadOwnBridgeStatus(force = false): Promise<OwnBridgeStatus> {
  const result = await request<Record<string, unknown>>(
    `/api/tools/bridge/status${force ? '?force=1' : ''}`,
  );
  return {
    ...bridgeSettings(result),
    reachable: result.reachable === true,
    protocol: typeof result.protocol === 'number' ? result.protocol : null,
    compatible: result.compatible === true,
    hostPending: result.hostPending !== false,
    message: typeof result.message === 'string' ? result.message : '',
    host: record(result.host) ? result.host : null,
    capabilities: Array.isArray(result.capabilities)
      ? result.capabilities.filter((entry): entry is string => typeof entry === 'string')
      : [],
    fromEnv: result.fromEnv === true,
    tokenSource: typeof result.tokenSource === 'string' ? result.tokenSource : undefined,
    tokenFile: typeof result.tokenFile === 'string' ? result.tokenFile : '',
    service: record(result.service)
      ? (result.service as unknown as BridgeServiceStatus)
      : undefined,
  };
}

export async function bridgeServiceAction(
  action: BridgeServiceAction,
): Promise<{ ok: boolean; message: string; service?: BridgeServiceStatus }> {
  const result = await request<Record<string, unknown>>('/api/bridge/service', {
    method: 'POST',
    headers,
    body: JSON.stringify({ action }),
  });
  return {
    ok: result.ok === true,
    message: typeof result.message === 'string' ? result.message : '',
    service: record(result.service)
      ? (result.service as unknown as BridgeServiceStatus)
      : undefined,
  };
}

export async function loadToolLogs(limit = 100): Promise<ToolLogEntry[]> {
  const result = await request<{ logs?: unknown }>(`/api/tools/logs?limit=${limit}`);
  if (!Array.isArray(result.logs)) throw new ApiError('调用日志返回的数据格式有误。');
  return result.logs.filter(record).map((log, index) => ({
    id: typeof log.id === 'string' ? log.id : `log-${index}`,
    at: typeof log.at === 'string' ? log.at : '',
    conversationId: typeof log.conversationId === 'string' ? log.conversationId : undefined,
    tool: typeof log.tool === 'string' ? log.tool : '未知工具',
    kind: typeof log.kind === 'string' ? log.kind : 'builtin',
    status: typeof log.status === 'string' ? log.status : 'failed',
    durationMs: typeof log.durationMs === 'number' ? log.durationMs : null,
    argumentsSummary: typeof log.argumentsSummary === 'string' ? log.argumentsSummary : '',
    summary: typeof log.summary === 'string' ? log.summary : '',
  }));
}

export interface PendingToolApproval {
  approvalId: string;
  callId: string;
  conversationId?: string;
  name: string;
  arguments: Record<string, unknown>;
  summary: string;
  risk: 'read' | 'write' | 'execute';
  approvalPrompt?: string;
  /** Label of the subagent that raised this approval, when applicable. */
  subagent?: string;
  expiresAt: string;
}

/** Approvals waiting anywhere (incl. background subagents). */
export async function loadPendingApprovals(): Promise<PendingToolApproval[]> {
  const result = await request<{ approvals?: unknown }>('/api/tool-approvals/pending');
  if (!Array.isArray(result.approvals)) return [];
  return result.approvals.filter(record).flatMap((item) =>
    typeof item.approvalId === 'string' && typeof item.name === 'string'
      ? [
          {
            approvalId: item.approvalId,
            callId: typeof item.callId === 'string' ? item.callId : '',
            conversationId:
              typeof item.conversationId === 'string' ? item.conversationId : undefined,
            name: item.name,
            arguments: record(item.arguments) ? item.arguments : {},
            summary: typeof item.summary === 'string' ? item.summary : '',
            risk: item.risk === 'read' || item.risk === 'execute' ? item.risk : 'write',
            approvalPrompt:
              typeof item.approvalPrompt === 'string' ? item.approvalPrompt : undefined,
            subagent: typeof item.subagent === 'string' ? item.subagent : undefined,
            expiresAt: typeof item.expiresAt === 'string' ? item.expiresAt : '',
          } as PendingToolApproval,
        ]
      : [],
  );
}

export async function decideToolApproval(
  approvalId: string,
  decision: 'approve' | 'deny',
): Promise<void> {
  await request(`/api/tool-approvals/${encodeURIComponent(approvalId)}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ decision }),
  });
}

// Permission tier: global default lives in backend tool settings; a
// conversation can override it locally (per conversation id). Choosing
// in the composer menu sets the conversation override and also saves
// the global default, so new conversations start from the last choice.
export const PERMISSION_KEY = 'm-aigent.permission-mode';
export function storedPermissionMode(conversationId: string): PermissionMode | null {
  try {
    const raw = localStorage.getItem(`${PERMISSION_KEY}:${conversationId}`);
    if (isPermissionMode(raw)) return raw;
    // Migrate the old boolean tools toggle once.
    const legacy = localStorage.getItem('m-aigent.tools-enabled');
    return legacy === '0' ? 'off' : null;
  } catch {
    return null;
  }
}
export function storePermissionMode(conversationId: string, mode: PermissionMode) {
  try {
    localStorage.setItem(`${PERMISSION_KEY}:${conversationId}`, mode);
  } catch {}
}

export function formatToolDuration(ms: number | null | undefined) {
  if (ms == null) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

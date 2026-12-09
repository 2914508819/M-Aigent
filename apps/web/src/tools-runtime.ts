import { ApiError, request } from './runtime';

// Real backend tool catalog / settings / logs / approvals.
// Contracts (implemented server-side):
//   GET  /api/capabilities      -> catalog with tools/skills/mcpConnections
//   GET  /api/tools/settings    -> { approvalMode, toolsEnabledDefault, tools }
//   PUT  /api/tools/settings    -> partial update, same-origin + X-M-Aigent
//   GET  /api/tools/logs?limit= -> { logs } newest first, summaries redacted
//   POST /api/tool-approvals/:approvalId { decision: 'approve' | 'deny' }

export type ToolKind = 'builtin' | 'dsha' | 'mcp' | 'skill';
export type ToolRisk = 'read' | 'write' | 'execute';
export type ApprovalMode = 'auto' | 'ask' | 'deny';
export type InferenceChannel = 'direct' | 'gateway';
export type ToolStepStatus = 'succeeded' | 'failed' | 'denied' | 'timeout';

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
export interface DshaSettings {
  baseUrl: string;
  configured: boolean;
  tokenConfigured: boolean;
  tokenFile?: string;
  tokenSource?: string;
}
export interface DshaStatus extends DshaSettings {
  reachable: boolean;
  protocol: number | null;
  compatible: boolean;
  message: string;
  versionOutput?: string;
  fromEnv?: boolean;
}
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
  tools: CatalogTool[];
  skills: { skills: SkillSummary[]; diagnostics: unknown[] };
  mcpConnections: McpConnection[];
  approvalMode: ApprovalMode;
  toolsEnabledDefault: boolean;
  inferenceChannel: InferenceChannel;
  agentLoopConnected: boolean;
  dsha?: DshaSettings;
}
export interface ToolSettings {
  approvalMode: ApprovalMode;
  toolsEnabledDefault: boolean;
  inferenceChannel: InferenceChannel;
  tools: Record<string, { enabled: boolean }>;
  dsha: DshaSettings;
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

function catalogTool(value: unknown): CatalogTool | null {
  if (!record(value) || typeof value.key !== 'string' || typeof value.name !== 'string')
    return null;
  return {
    kind:
      value.kind === 'mcp' || value.kind === 'skill' || value.kind === 'dsha'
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
    approvalMode: approvalMode(result.approvalMode),
    toolsEnabledDefault: result.toolsEnabledDefault !== false,
    inferenceChannel: inferenceChannel(result.inferenceChannel),
    agentLoopConnected: result.agentLoopConnected === true,
    dsha: dshaSettings(result.dsha),
  };
}

function dshaSettings(value: unknown): DshaSettings {
  const raw = record(value) ? value : {};
  return {
    baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl : 'http://127.0.0.1:3090',
    configured: raw.configured === true,
    tokenConfigured: raw.tokenConfigured === true,
    tokenFile: typeof raw.tokenFile === 'string' ? raw.tokenFile : '',
    tokenSource: typeof raw.tokenSource === 'string' ? raw.tokenSource : undefined,
  };
}

function toolSettings(result: unknown): ToolSettings {
  if (!record(result)) throw new ApiError('工具设置返回的数据格式有误。');
  const tools: Record<string, { enabled: boolean }> = {};
  if (record(result.tools))
    for (const [key, value] of Object.entries(result.tools))
      if (record(value)) tools[key] = { enabled: value.enabled !== false };
  return {
    approvalMode: approvalMode(result.approvalMode),
    toolsEnabledDefault: result.toolsEnabledDefault !== false,
    inferenceChannel: inferenceChannel(result.inferenceChannel),
    tools,
    dsha: dshaSettings(result.dsha),
  };
}

export async function loadToolSettings(): Promise<ToolSettings> {
  return toolSettings(await request('/api/tools/settings'));
}

export async function updateToolSettings(
  patch: Partial<{
    approvalMode: ApprovalMode;
    toolsEnabledDefault: boolean;
    inferenceChannel: InferenceChannel;
    tools: Record<string, { enabled: boolean }>;
    dsha: { baseUrl?: string; token?: string | null; tokenFile?: string | null };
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

export async function loadDshaStatus(force = false): Promise<DshaStatus> {
  const result = await request<Record<string, unknown>>(
    `/api/tools/dsha/status${force ? '?force=1' : ''}`,
  );
  return {
    ...dshaSettings(result),
    reachable: result.reachable === true,
    protocol: typeof result.protocol === 'number' ? result.protocol : null,
    compatible: result.compatible === true,
    message: typeof result.message === 'string' ? result.message : '',
    versionOutput: typeof result.versionOutput === 'string' ? result.versionOutput : undefined,
    fromEnv: result.fromEnv === true,
    tokenSource: typeof result.tokenSource === 'string' ? result.tokenSource : undefined,
    tokenFile: typeof result.tokenFile === 'string' ? result.tokenFile : '',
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

// Conversation-level tools toggle: persisted locally; when the user has
// never chosen, the backend default (toolsEnabledDefault) applies.
export const TOOLS_ENABLED_KEY = 'm-aigent.tools-enabled';
export function storedToolsEnabled(): boolean | null {
  try {
    const raw = localStorage.getItem(TOOLS_ENABLED_KEY);
    return raw === '1' ? true : raw === '0' ? false : null;
  } catch {
    return null;
  }
}
export function storeToolsEnabled(enabled: boolean) {
  try {
    localStorage.setItem(TOOLS_ENABLED_KEY, enabled ? '1' : '0');
  } catch {}
}

export function formatToolDuration(ms: number | null | undefined) {
  if (ms == null) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

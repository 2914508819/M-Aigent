export type GatewayChannelState =
  'not_connected' | 'ready' | 'auth_required' | 'forbidden' | 'unsupported' | 'unavailable';
export interface GatewayChannel {
  state: GatewayChannelState;
  error: { code: string; message: string } | null;
}
export interface GatewayStatus {
  connected: boolean;
  address: string | null;
  mode?: 'embedded';
  state?: 'running' | 'stopped' | 'starting' | 'stopping' | 'failed';
  pid?: number | null;
  webAddress?: string | null;
  error?: { code: string; message: string } | null;
  version: string | null;
  checkedAt: string | null;
  inference: 'not_tested';
  channels: { models: GatewayChannel; usage: GatewayChannel; management: GatewayChannel };
  capabilities: {
    modelsRead: boolean;
    usageRead: boolean;
    providersRead: boolean;
    groupsRead: boolean;
    redactionRead: boolean;
    pluginsRead: boolean;
    write: boolean;
  };
}
// Kept as the connect API's name for callers; the App always starts its own process.
export type GatewayConnection = Record<string, never>;
export type GatewayProtocol = 'chat' | 'responses' | 'anthropic' | 'gemini';
export interface GatewayProviderInput {
  id: string;
  name: string;
  chat?: string;
  responses?: string;
  anthropic?: string;
  gemini?: string;
  key?: string;
  models: string[];
  new: boolean;
  off: boolean;
}
export interface GatewayGroupInput {
  id: string;
  name: string;
  members: string[];
  routing: string;
  new: boolean;
  from?: string;
}
export interface GatewayRedactRule {
  kind: string;
  prefix?: string;
  regex?: string;
}
export interface GatewaySettings {
  theme: string;
  lang: string;
  redact: boolean;
  redactPersonal: boolean;
  redactShape: boolean;
  hideRequestText: boolean;
  noStats: boolean;
  noUsageStats: boolean;
  groupSink: boolean;
  groupFirstToken: number;
  groupPatience: number;
}
export interface GatewaySettingsResult {
  settings: GatewaySettings;
  redactRules: GatewayRedactRule[];
  fetchedAt: string;
}
export interface GatewayPlugin {
  id: string;
  spec: string;
  on: boolean;
  title: string;
  error: string | null;
}
export type GatewayPluginAction =
  | { action: 'install'; spec: string }
  | { action: 'toggle'; id: string; on: boolean }
  | { action: 'delete'; id: string };
export interface GatewayModel {
  id: string;
  name: string;
  ownedBy: string;
  contextWindow: number | null;
  inputModalities: string[];
  outputModalities: string[];
  toolCall: boolean | null;
}
export interface GatewayProvider {
  id: string;
  name: string;
  enabled: boolean | null;
  protocols: string[];
  models: string[];
}
export interface GatewayGroup {
  id: string;
  name: string;
  routing: string;
  members: string[];
}
export interface GatewayUsageRow {
  id: string;
  calls: number | null;
  input: number | null;
  output: number | null;
  cost: number | null;
  unpriced: number | null;
}
export interface GatewayUsage {
  period: string;
  since: string | null;
  calls: number | null;
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  cost: number | null;
  unpriced: number | null;
  series: {
    label: string;
    time: string | null;
    calls: number | null;
    input: number | null;
    output: number | null;
    cost: number | null;
    unpriced: number | null;
  }[];
  byProvider: GatewayUsageRow[];
  byModel: GatewayUsageRow[];
  fetchedAt: string;
  scope: 'gateway';
}
export interface GatewayClient {
  status(): Promise<GatewayStatus>;
  connect(value: GatewayConnection): Promise<GatewayStatus>;
  disconnect(): Promise<GatewayStatus>;
  models(): Promise<{ models: GatewayModel[]; fetchedAt: string }>;
  providers(): Promise<{ providers: GatewayProvider[]; fetchedAt: string }>;
  groups(): Promise<{ groups: GatewayGroup[]; fetchedAt: string }>;
  usage(period: string, tz: string): Promise<GatewayUsage>;
  saveProvider(value: GatewayProviderInput): Promise<unknown>;
  deleteProvider(value: { id: string }): Promise<unknown>;
  saveGroup(value: GatewayGroupInput): Promise<unknown>;
  deleteGroup(value: { id: string }): Promise<unknown>;
  settings(): Promise<GatewaySettingsResult>;
  saveSettings(value: Partial<GatewaySettings>): Promise<unknown>;
  saveRedactRules(value: { rules: GatewayRedactRule[] }): Promise<unknown>;
  plugins(): Promise<{ plugins: GatewayPlugin[]; fetchedAt: string }>;
  pluginAction(value: GatewayPluginAction): Promise<unknown>;
}
export const disconnectedGateway = (): GatewayStatus => ({
  connected: false,
  address: null,
  mode: 'embedded',
  state: 'stopped',
  pid: null,
  webAddress: null,
  error: null,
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
});

export class GatewayRequestError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = 'GatewayRequestError';
  }
}

async function gatewayRequest<T>(path: string, payload?: unknown): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25_000);
  try {
    const response = await fetch(`/api/model-gateway${path}`, {
      method: payload === undefined ? 'GET' : 'POST',
      cache: 'no-store',
      signal: controller.signal,
      ...(payload === undefined
        ? {}
        : {
            headers: { 'Content-Type': 'application/json', 'X-M-Aigent': '1' },
            body: JSON.stringify(payload),
          }),
    });
    const result: unknown = await response.json();
    if (!response.ok) {
      const failure =
        result && typeof result === 'object' ? (result as Record<string, unknown>) : {};
      throw new GatewayRequestError(
        typeof failure.error === 'string' ? failure.error : '网关适配请求失败。',
        typeof failure.code === 'string' ? failure.code : 'MODEL_GATEWAY_REQUEST_FAILED',
      );
    }
    return result as T;
  } catch (error) {
    if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError'))
      throw new GatewayRequestError(
        '网关适配请求超时，先核对连接状态；未自动重试。',
        'MODEL_GATEWAY_REQUEST_TIMEOUT',
      );
    if (error instanceof TypeError || error instanceof SyntaxError)
      throw new GatewayRequestError(
        'M·Aigent 网关适配服务暂不可用，请核对 Node.js 服务。',
        'MODEL_GATEWAY_SERVICE_UNAVAILABLE',
      );
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
export const modelGatewayClient: GatewayClient = {
  status: () => gatewayRequest(''),
  connect: (value) => gatewayRequest('/connect', value),
  disconnect: () => gatewayRequest('/disconnect', {}),
  models: () => gatewayRequest('/models'),
  providers: () => gatewayRequest('/providers'),
  groups: () => gatewayRequest('/groups'),
  usage: (period, tz) => gatewayRequest(`/usage?${new URLSearchParams({ period, tz }).toString()}`),
  saveProvider: (value) => gatewayRequest('/providers/save', value),
  deleteProvider: (value) => gatewayRequest('/providers/delete', value),
  saveGroup: (value) => gatewayRequest('/groups/save', value),
  deleteGroup: (value) => gatewayRequest('/groups/delete', value),
  settings: () => gatewayRequest('/settings'),
  saveSettings: (value) => gatewayRequest('/settings', value),
  saveRedactRules: (value) => gatewayRequest('/redact-rules', value),
  plugins: () => gatewayRequest('/plugins'),
  pluginAction: (value) => gatewayRequest('/plugins', value),
};

import type {
  CallToolRequestParams,
  CallToolResult,
  InputRequiredResult,
  Tool,
  Transport,
} from '@modelcontextprotocol/client';

export interface McpConnectionOptions {
  timeoutMs?: number;
  maxConnections?: number;
  /** Total tool count across the entire pool, not per server. */
  maxTools?: number;
}

export interface McpStdioTransportConfig {
  type: 'stdio';
  command: string;
  args?: string[];
  cwd?: string;
  /** Explicit entries augment only the official SDK's small default allowlist. */
  env?: Record<string, string>;
}

export interface McpHttpTransportConfig {
  type: 'streamable-http';
  url: string;
  headers?: Record<string, string>;
}

/** Trusted host configuration only: never expose process launch config to a model. */
export interface McpConnectionConfig {
  id: string;
  label?: string;
  transport: McpStdioTransportConfig | McpHttpTransportConfig;
}

export interface McpConnectionSummary {
  id: string;
  label?: string;
  transport: 'stdio' | 'streamable-http' | 'custom';
  status: 'connecting' | 'connected' | 'disconnecting' | 'disconnected';
  toolCount: number;
  /** Static host messages only; never raw remote errors, URLs, env or headers. */
  diagnostic?: { code: string; message: string };
}

export interface McpDiscoveredTool {
  connectionId: string;
  /** The whole official SDK Tool, without conversion to a host-specific subset. */
  definition: Tool;
}

export interface McpToolCall {
  connectionId: string;
  /** Original server tool name, not any flattened host alias. */
  name: string;
  arguments?: CallToolRequestParams['arguments'];
}

export interface McpCallContext {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export class McpConnections {
  constructor(options?: McpConnectionOptions);
  connect(config: McpConnectionConfig): Promise<McpConnectionSummary>;
  /** Uses a new official Client and transfers transport ownership on reservation. */
  connectTransport(config: {
    id: string;
    label?: string;
    transport: Transport;
  }): Promise<McpConnectionSummary>;
  listConnections(): McpConnectionSummary[];
  /** Snapshot read; waits for in-progress or dirty notification-driven refreshes. */
  listTools(options?: { connectionId?: string }): Promise<McpDiscoveredTool[]>;
  /** SDK-native aggregation (default SDK cap: 64 pages) and cache refresh. */
  refresh(id: string): Promise<McpDiscoveredTool[]>;
  /**
   * Returns the exact SDK result, including isError and supported waiting branches.
   * No auto-fulfilment, input collection, continuation or tool-call replay occurs.
   * ProtocolError / SdkError / transport errors propagate without reclassification.
   * SDK 2.4.0 currently throws ProtocolError for input_required + outputSchema.
   */
  callTool(
    request: McpToolCall,
    context?: McpCallContext,
  ): Promise<CallToolResult | InputRequiredResult>;
  /** Unknown/already-removed ids are a no-op. */
  disconnect(id: string): Promise<void>;
  /** Idempotent and terminal: further connects fail with MCP_CLIENT_CLOSED. */
  close(): Promise<void>;
}

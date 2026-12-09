export type JsonValue =
  null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type JsonSchema = Record<string, unknown>;

export interface BridgeCapability {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
  sideEffects?: 'none' | 'idempotent' | 'unknown';
  requiresApproval?: boolean;
}

export interface BridgeDescriptor {
  id: string;
  protocolVersion: 1;
  label: string;
  transport: string;
  system?: Record<string, JsonValue>;
  capabilities: BridgeCapability[];
}

export interface BridgeCommand {
  protocolVersion: 1;
  operationId: string;
  capability: string;
  arguments: JsonValue;
}

export interface BridgeContext {
  callId?: string;
  sessionId?: string;
  projectId?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface BridgeError {
  code: string;
  message: string;
  status?: number;
  details?: Record<string, JsonValue>;
}

export type BridgeOutcome =
  | { state: 'succeeded'; value: JsonValue }
  | { state: 'waiting_input'; value?: JsonValue; error?: BridgeError }
  | { state: 'failed' | 'cancelled' | 'outcome_unknown'; error: BridgeError };

export interface SystemBridge {
  descriptor: BridgeDescriptor;
  execute(command: BridgeCommand, context: BridgeContext): BridgeOutcome | Promise<BridgeOutcome>;
  close?(): void | Promise<void>;
}

export type BridgeExecution = BridgeOutcome & {
  requiresApproval: boolean;
  protocolVersion: 1;
  operationId: string;
  bridgeId: string;
  capability: string;
};

export class BridgeRegistry {
  register(bridge: SystemBridge): () => void;
  list(): BridgeDescriptor[];
  get(id: string): BridgeDescriptor;
  execute(
    bridgeId: string,
    command: BridgeCommand,
    context?: BridgeContext,
  ): Promise<BridgeExecution>;
  close(): Promise<void>;
}

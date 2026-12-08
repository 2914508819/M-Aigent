export type ToolCallState =
  'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'outcome_unknown' | 'waiting_input';

export interface ToolJournalOptions {
  /** An existing, real directory; the journal never creates it. */
  dataDirectory: string;
  /** A single filename, defaulting to tool-calls.sqlite. */
  filename?: string;
  /** Nonnegative safe integer; existing records are never pruned. Default: 10000. */
  maxRecords?: number;
}

export interface ToolCallClaim {
  callId: string;
  sessionId: string;
  projectId: string;
  /** An opaque nonempty string; only its SHA-256 digest is stored. */
  fingerprint: string;
  source: string;
  name: string;
}

export interface ToolCallRecord {
  callId: string;
  sessionId: string;
  projectId: string;
  source: string;
  name: string;
  state: ToolCallState;
  createdAt: string;
  updatedAt: string;
  errorCode?: string;
}

export interface ToolCallUpdate {
  state: ToolCallState;
  /** Machine code (1–128 ASCII characters); omission clears a previous code. */
  errorCode?: string;
}

/** A single-service-instance persistence boundary; it never executes or replays tools. */
export class ToolJournal {
  constructor(options: ToolJournalOptions);
  initialize(): Promise<this>;
  claim(input: ToolCallClaim): { created: boolean; record: ToolCallRecord };
  update(callId: string, patch: ToolCallUpdate): ToolCallRecord;
  get(callId: string): ToolCallRecord;
  close(): Promise<void>;
}

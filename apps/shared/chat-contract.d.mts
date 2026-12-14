export const CHAT_SCHEMA_VERSION: 1;
export const ROOT_PROJECT_ID: 'root-workspace';
export const ROOT_CONVERSATION_ID: 'root-first-chat';
export const DEFAULT_CONVERSATION_TITLE: '新的对话';
export const STORAGE_RECEIPT_TEXT: string;
export const CHAT_LIMITS: Readonly<{
  id: 128;
  title: 120;
  text: 4000;
  attachments: 6;
  attachmentName: 255;
  importConversations: 200;
  importMessages: 2000;
  importText: 20000;
  importBodyBytes: 2097152;
}>;

export interface AttachmentRef {
  id: string;
  name: string;
  mime: string;
  size: number;
  kind: 'image' | 'video' | 'audio' | 'file';
}
export type MessageAttachment = string | AttachmentRef;
export type MessageRole = 'user' | 'assistant';
export type MessageStatus = 'completed' | 'failed' | 'sending';
export type MessageKind = 'message' | 'receipt' | 'legacy';
export interface ToolStepSummary {
  name: string;
  status: 'succeeded' | 'failed' | 'denied' | 'timeout';
  durationMs: number;
  summary: string;
}
/** Reply pieces in occurrence order: text, tool steps and approval
 * requests interleaved as they happened. */
export type ReplySegment =
  | { type: 'text'; text: string }
  | {
      type: 'append';
      messageId: string;
      text: string;
      attachments?: MessageAttachment[];
    }
  | {
      type: 'tool';
      name: string;
      status: string;
      durationMs?: number;
      summary?: string;
      risk?: 'read' | 'write' | 'execute';
      argumentsSummary?: string;
    }
  | {
      type: 'approval';
      name: string;
      risk?: 'read' | 'write' | 'execute';
      summary?: string;
      approvalPrompt?: string;
      decision?: 'approve' | 'deny' | 'timeout';
    }
  | {
      // Webpage card pushed by browser_push into the conversation.
      type: 'webpage';
      url: string;
      title?: string;
      message?: string;
      /** Real page preview, JPEG base64 (no data: prefix). */
      thumbnail?: string;
    };
export interface ConversationSource {
  legacyProjectId: string;
  legacyProjectName: string;
}
/** Per-reply output data reported by the upstream. */
export interface MessageStats {
  model?: string;
  durationMs?: number;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cachedTokens?: number;
}
export interface ServerMessage {
  id: string;
  role: MessageRole;
  text: string;
  attachments?: MessageAttachment[];
  /** Agent tool steps that produced this reply (summary only). */
  toolSteps?: ToolStepSummary[];
  segments?: ReplySegment[];
  /** Small note under the reply (e.g. tools fallback). */
  note?: string;
  stats?: MessageStats;
  /** Reply version position when regenerated/retried (>1 versions). */
  versionIndex?: number;
  versionCount?: number;
  append?: boolean;
  /** Quiet system-to-model note: in model history, never rendered. */
  hidden?: boolean;
  status: MessageStatus;
  kind: MessageKind;
  createdAt: string;
  updatedAt: string;
}
export interface ServerConversation {
  id: string;
  projectId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messages: ServerMessage[];
  source?: ConversationSource;
  pinned?: boolean;
}
export interface ConversationInput {
  id: string;
  projectId: string;
  title?: string;
}
export type ReasoningEffort = 'auto' | 'off' | 'low' | 'medium' | 'high' | 'max';
export interface UserMessageInput {
  id: string;
  text: string;
  attachments?: MessageAttachment[];
  /** Magpie provider/model id for this call; not stored with the message. */
  model?: string;
  /** Agent tool loop toggle for this call; not stored with the message. */
  toolsEnabled?: boolean;
  /** DSH-style permission tier for this call; not stored with the message. */
  permissionMode?: 'read-only' | 'workspace' | 'full' | 'auto-review' | 'off';
  /** Thinking level for this call; auto = upstream default. Not stored. */
  reasoningEffort?: ReasoningEffort;
  /** Codex fast mode (lightning) for this call: service_tier=priority. Not stored. */
  fastMode?: boolean;
}
export interface ImportMessageInput extends UserMessageInput {
  role: MessageRole;
}
export interface ImportConversationInput extends ConversationInput {
  messages: ImportMessageInput[];
  source?: ConversationSource;
}
export interface ImportInput {
  migrationId: string;
  conversations: ImportConversationInput[];
}
export interface ConversationSnapshot {
  schemaVersion: 1;
  conversations: ServerConversation[];
}
export interface ConversationResult {
  conversation: ServerConversation;
  replayed: boolean;
}
export interface ImportResult {
  conversations: ServerConversation[];
  replayed: boolean;
}
export class ChatContractError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status?: number);
}
export function validateChatId(value: unknown, field?: string): string;
export function validateConversationInput(value: unknown): Required<ConversationInput>;
export function validateRenameInput(value: unknown): { title: string };
export function validatePinInput(value: unknown): { pinned: boolean };
export function validateUserMessageInput(
  value: unknown,
): Required<
  Omit<
    UserMessageInput,
    'model' | 'toolsEnabled' | 'permissionMode' | 'reasoningEffort' | 'fastMode'
  >
>;
export function validateImportInput(value: unknown): {
  migrationId: string;
  conversations: Array<
    Required<ConversationInput> & {
      messages: Array<Required<UserMessageInput> & { role: MessageRole }>;
      source?: ConversationSource;
    }
  >;
};
export function attachmentDisplayName(entry: MessageAttachment): string;

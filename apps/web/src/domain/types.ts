export type Page = 'chat' | 'status' | 'tools' | 'routing' | 'settings';
export type Theme = 'light' | 'dark' | 'system';
export type StatusTab = 'tasks' | 'permissions' | 'devices' | 'memory';
export type ToolCategory = 'mcp' | 'http' | 'script' | 'builtin';
/** DSH-style permission tiers from the composer shield menu. */
export type PermissionMode = 'read-only' | 'workspace' | 'full' | 'auto-review' | 'off';
export interface ToolStepSummary {
  name: string;
  status: 'succeeded' | 'failed' | 'denied' | 'timeout';
  durationMs: number;
  summary: string;
}
/** One piece of an assistant reply in the order it happened, so text,
 * tool steps and approval requests render interleaved instead of
 * stacked in separate piles. */
export type ReplySegment =
  | { type: 'text'; text: string }
  | {
      // Breakpoint user bubble: mid-generation append inside the reply.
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
      // Webpage card pushed by browser_push into the conversation;
      // tapping it opens the 内建浏览器 by default (2.7.17).
      type: 'webpage';
      url: string;
      title?: string;
      message?: string;
      /** Real page preview, JPEG base64 (no data: prefix). */
      thumbnail?: string;
    }
  | {
      type: 'approval';
      name: string;
      risk?: 'read' | 'write' | 'execute';
      summary?: string;
      approvalPrompt?: string;
      decision?: 'approve' | 'deny' | 'timeout';
      subagent?: string;
    };
export interface AttachmentRef {
  id: string;
  name: string;
  mime: string;
  size: number;
  kind: 'image' | 'video' | 'audio' | 'file';
}
export type MessageAttachment = string | AttachmentRef;
/** Per-reply output data reported by the upstream (absent on old replies). */
export interface MessageStats {
  model?: string;
  durationMs?: number;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cachedTokens?: number;
}
export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  attachments?: MessageAttachment[];
  /** Agent tool steps that produced this reply (summary only). */
  toolSteps?: ToolStepSummary[];
  /** Reply pieces in occurrence order (text/tool/approval interleaved). */
  segments?: ReplySegment[];
  /** Small note under the reply (e.g. tools fallback). */
  note?: string;
  /** Model / duration / token usage for this reply, when reported. */
  stats?: MessageStats;
  /** Reply version position when regenerated/retried (>1 versions). */
  versionIndex?: number;
  versionCount?: number;
  /** Mid-generation append: standalone row hidden when the reply's
   * segments (or the live timeline) carry it as a breakpoint bubble. */
  append?: boolean;
  /** Quiet system-to-model note (browser takeover/handover, assist
   * countdown): carried in model history, never rendered in chat. */
  hidden?: boolean;
  status?: 'sending' | 'completed' | 'failed';
  kind?: 'message' | 'receipt' | 'legacy';
  createdAt?: string;
  updatedAt?: string;
  error?: string;
  outcomeUnknown?: boolean;
}
export interface Conversation {
  id: string;
  title: string;
  messages: ChatMessage[];
  storage?: 'server' | 'local';
  pinned?: boolean;
  createdAt?: string;
  updatedAt?: string;
  source?: { legacyProjectId: string; legacyProjectName: string };
}
export interface Project {
  id: string;
  name: string;
  directory: string;
  color: string;
  favorite: boolean;
  conversations: Conversation[];
  kind?: 'root' | 'project';
  directoryStatus?: 'ready' | 'missing' | 'unavailable' | 'unverified';
  lastConversationId?: string;
  pinned?: boolean;
}
export interface DemoTask {
  id: string;
  title: string;
  project: string;
  description: string;
  status: 'running' | 'waiting' | 'completed';
  progress: number;
}
export interface DemoTool {
  id: string;
  name: string;
  category: ToolCategory;
  description: string;
  detail: string;
  icon: string;
  marked: boolean;
  count: number;
}
export interface Memory {
  id: string;
  title: string;
  content: string;
  category: '偏好' | '项目' | '习惯';
}
export type UiScale = 'small' | 'standard' | 'large';
/** auto: desktop Enter sends, touch Enter inserts a newline. */
export type EnterBehavior = 'auto' | 'send' | 'newline';
export interface Settings {
  theme: Theme;
  compact: boolean;
  hints: boolean;
  projectRoot: string;
  uiScale: UiScale;
  enterBehavior: EnterBehavior;
}
export interface WorkspaceState {
  schemaVersion: 1;
  projects: Project[];
  activeProjectId: string;
  activeConversationId: string;
  tasks: DemoTask[];
  tools: DemoTool[];
  memories: Memory[];
  permissions: Record<string, boolean>;
  settings: Settings;
}
export type UpdateWorkspace = (updater: (state: WorkspaceState) => WorkspaceState) => void;

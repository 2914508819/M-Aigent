export type Page = 'chat' | 'status' | 'tools' | 'routing' | 'settings';
export type Theme = 'light' | 'dark' | 'system';
export type StatusTab = 'tasks' | 'permissions' | 'devices' | 'memory';
export type ToolCategory = 'mcp' | 'http' | 'script' | 'builtin';
export interface ToolStepSummary {
  name: string;
  status: 'succeeded' | 'failed' | 'denied' | 'timeout';
  durationMs: number;
  summary: string;
}
export interface AttachmentRef {
  id: string;
  name: string;
  mime: string;
  size: number;
  kind: 'image' | 'video' | 'audio' | 'file';
}
export type MessageAttachment = string | AttachmentRef;
export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  attachments?: MessageAttachment[];
  /** Agent tool steps that produced this reply (summary only). */
  toolSteps?: ToolStepSummary[];
  /** Small note under the reply (e.g. tools fallback). */
  note?: string;
  /** Reply version position when regenerated/retried (>1 versions). */
  versionIndex?: number;
  versionCount?: number;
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
export interface Settings {
  theme: Theme;
  compact: boolean;
  hints: boolean;
  projectRoot: string;
  uiScale: UiScale;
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

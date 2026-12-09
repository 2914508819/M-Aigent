import type { ChatMessage, Conversation, WorkspaceState } from './domain/types';
import { ROOT_PROJECT_ID } from './domain/project';
import { ApiError, request, type WorkspaceSnapshot } from './runtime';
import type {
  ServerConversation,
  ConversationSnapshot,
  UserMessageInput as MessageInput,
  ImportInput as LegacyImport,
} from '../../shared/chat-contract.mjs';
export type {
  ServerConversation,
  ConversationSnapshot,
  UserMessageInput as MessageInput,
  ImportInput as LegacyImport,
} from '../../shared/chat-contract.mjs';
export interface LegacyArchive {
  version: 1;
  migrationId: string;
  /** Exact original JSON, retained even after a successful import. */
  original: string;
  attempt?: { rootDirectory: string; payload: LegacyImport };
  completedRoot?: string;
}
export interface PendingMessage extends MessageInput {
  projectId: string;
  conversationId: string;
  status: 'sending' | 'failed';
  createdAt: string;
  error?: string;
  outcomeUnknown?: boolean;
}

const headers = { 'Content-Type': 'application/json', 'X-M-Aigent': '1' };
function post<T>(path: string, body: unknown) {
  return request<T>(path, { method: 'POST', headers, body: JSON.stringify(body) });
}
function validConversation(value: unknown): value is ServerConversation {
  if (!value || typeof value !== 'object') return false;
  const item = value as ServerConversation;
  return (
    typeof item.id === 'string' &&
    !!item.id &&
    typeof item.projectId === 'string' &&
    !!item.projectId &&
    typeof item.title === 'string' &&
    typeof item.createdAt === 'string' &&
    typeof item.updatedAt === 'string' &&
    Array.isArray(item.messages) &&
    item.messages.every(
      (message) =>
        message &&
        typeof message.id === 'string' &&
        ['user', 'assistant'].includes(message.role) &&
        typeof message.text === 'string' &&
        ['sending', 'completed', 'failed'].includes(message.status ?? '') &&
        ['message', 'receipt', 'legacy'].includes(message.kind ?? '') &&
        typeof message.createdAt === 'string' &&
        typeof message.updatedAt === 'string' &&
        (message.attachments === undefined ||
          (Array.isArray(message.attachments) &&
            message.attachments.every((name) => typeof name === 'string'))),
    )
  );
}
function conversationResult(result: { conversation: ServerConversation }) {
  if (!validConversation(result.conversation))
    throw new ApiError('会话服务返回的数据格式有误，未覆盖当前记录。');
  return result.conversation;
}
export async function loadConversations(): Promise<ConversationSnapshot> {
  const result = await request<ConversationSnapshot>('/api/conversations');
  if (
    result.schemaVersion !== 1 ||
    !Array.isArray(result.conversations) ||
    !result.conversations.every(validConversation)
  )
    throw new ApiError('会话快照格式有误，未覆盖当前记录。');
  return result;
}
export async function getConversation(id: string) {
  return conversationResult(
    await request<{ conversation: ServerConversation }>(
      `/api/conversations/${encodeURIComponent(id)}`,
    ),
  );
}
export async function createConversation(id: string, projectId: string, title = '新的对话') {
  return conversationResult(
    await post<{ conversation: ServerConversation }>('/api/conversations', {
      id,
      projectId,
      title,
    }),
  );
}
export interface ModelError {
  code: string;
  message: string;
}
export async function appendMessage(
  conversationId: string,
  input: MessageInput,
): Promise<{ conversation: ServerConversation; modelError?: ModelError }> {
  const result = await post<{ conversation: ServerConversation; modelError?: ModelError }>(
    `/api/conversations/${encodeURIComponent(conversationId)}/messages`,
    input,
  );
  return { conversation: conversationResult(result), modelError: result.modelError };
}
export async function importConversations(payload: LegacyImport) {
  const result = await post<{ conversations: ServerConversation[] }>(
    '/api/conversations/import',
    payload,
  );
  if (!Array.isArray(result.conversations) || !result.conversations.every(validConversation))
    throw new ApiError('迁移结果格式有误，请沿用原迁移编号核对。');
  return result.conversations;
}

const SEED_IDS = new Set(['root-first-chat', 'first-chat', 'ideas-chat', 'reading-chat']);
export function legacyEntries(workspace: WorkspaceState) {
  return workspace.projects.flatMap((project) =>
    project.conversations
      .filter(
        (conversation) =>
          conversation.storage !== 'server' &&
          (conversation.messages.length > 0 || !SEED_IDS.has(conversation.id)),
      )
      .map((conversation) => ({ project, conversation })),
  );
}
export function buildLegacyImport(
  archive: LegacyArchive,
  snapshot: WorkspaceSnapshot,
): LegacyImport {
  const original = JSON.parse(archive.original) as WorkspaceState;
  const registered = new Set([ROOT_PROJECT_ID, ...snapshot.projects.map((project) => project.id)]);
  return {
    migrationId: archive.migrationId,
    conversations: legacyEntries(original).map(({ project, conversation }, index) => {
      const projectId = registered.has(project.id) ? project.id : ROOT_PROJECT_ID;
      const mapped = projectId !== project.id;
      return {
        id: `${archive.migrationId}-c${index}`,
        projectId,
        // Preserve the complete original title/name in the archive and source metadata.
        title:
          (mapped ? `${project.name} · ${conversation.title}` : conversation.title).slice(0, 120) ||
          '旧版对话',
        source: { legacyProjectId: project.id, legacyProjectName: project.name },
        messages: conversation.messages.map((message, messageIndex) => ({
          id: `${archive.migrationId}-m${index}-${messageIndex}`,
          role: message.role,
          text: message.text,
          ...(message.attachments?.length ? { attachments: message.attachments } : {}),
        })),
      };
    }),
  };
}

export function pendingMatches(message: ChatMessage, pending: PendingMessage) {
  return (
    message.id === pending.id &&
    message.role === 'user' &&
    message.text === pending.text &&
    JSON.stringify(message.attachments ?? []) === JSON.stringify(pending.attachments ?? [])
  );
}

/** Server records are authoritative. Only acknowledged records and the explicit outbox
 * survive an older overlapping snapshot; legacy local messages are never silently uploaded. */
export function mergeConversations(
  state: WorkspaceState,
  incoming: ServerConversation[],
  outbox: PendingMessage[] = [],
): WorkspaceState {
  const projects = state.projects.map((project) => {
    if (!project.kind) return project;
    const remote = incoming.filter((conversation) => conversation.projectId === project.id);
    const previous = new Map(
      project.conversations
        .filter((conversation) => conversation.storage === 'server')
        .map((conversation) => [conversation.id, conversation]),
    );
    const conversations: Conversation[] = remote.map((conversation) => {
      const current = previous.get(conversation.id);
      previous.delete(conversation.id);
      const messages: ChatMessage[] = [...conversation.messages];
      // There is no deletion endpoint in v1. Keep records confirmed by a newer request.
      for (const message of current?.messages ?? [])
        if (
          (message.status === 'completed' ||
            (message.role === 'assistant' && message.status === 'failed')) &&
          !messages.some((item) => item.id === message.id)
        )
          messages.push(message);
      return {
        ...conversation,
        storage: 'server',
        title:
          current?.updatedAt && current.updatedAt > conversation.updatedAt
            ? current.title
            : conversation.title,
        updatedAt:
          current?.updatedAt && current.updatedAt > conversation.updatedAt
            ? current.updatedAt
            : conversation.updatedAt,
        messages,
      };
    });
    conversations.push(
      ...Array.from(previous.values(), (conversation) => ({
        ...conversation,
        messages: [...conversation.messages],
      })),
    );
    if (!conversations.length) return project;
    for (const conversation of conversations) {
      conversation.messages = conversation.messages.filter(
        // Failed assistant replies carry the visible model error; only the
        // local user outbox entries are re-added below.
        (message) =>
          message.role === 'assistant' ||
          (message.status !== 'sending' && message.status !== 'failed'),
      );
      for (const pending of outbox.filter((item) => item.conversationId === conversation.id))
        if (!conversation.messages.some((message) => message.id === pending.id))
          conversation.messages.push({
            id: pending.id,
            role: 'user',
            text: pending.text,
            attachments: pending.attachments,
            status: pending.status,
            kind: 'message',
            createdAt: pending.createdAt,
            error: pending.error,
            outcomeUnknown: pending.outcomeUnknown,
          });
    }
    conversations.sort(
      (a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? '') || a.id.localeCompare(b.id),
    );
    return { ...project, conversations };
  });
  let activeProject =
    projects.find((project) => project.id === state.activeProjectId) ?? projects[0];
  const activeConversationId = activeProject.conversations.some(
    (conversation) => conversation.id === state.activeConversationId,
  )
    ? state.activeConversationId
    : (activeProject.conversations.find(
        (conversation) => conversation.id === activeProject.lastConversationId,
      )?.id ?? activeProject.conversations[0].id);
  return { ...state, projects, activeProjectId: activeProject.id, activeConversationId };
}

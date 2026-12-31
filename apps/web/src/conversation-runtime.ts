import type { ChatMessage, Conversation, PermissionMode, WorkspaceState } from './domain/types';
import { ROOT_PROJECT_ID } from './domain/project';
import { ApiError, request, type WorkspaceSnapshot } from './runtime';
import type {
  ServerConversation,
  ConversationSnapshot,
  UserMessageInput as MessageInput,
  ImportInput as LegacyImport,
  ReasoningEffort,
} from '../../shared/chat-contract.mjs';
export type {
  ServerConversation,
  ConversationSnapshot,
  UserMessageInput as MessageInput,
  ImportInput as LegacyImport,
  ReasoningEffort,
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
  // permissionMode rides along from MessageInput so a retry keeps the
  // same permission tier as the original send.
  projectId: string;
  conversationId: string;
  status: 'sending' | 'failed';
  createdAt: string;
  error?: string;
  outcomeUnknown?: boolean;
}

const headers = { 'Content-Type': 'application/json', 'X-M-Aigent': '1' };
export function isMessageAttachment(value: unknown): boolean {
  if (typeof value === 'string') return !!value;
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.id === 'string' &&
    typeof item.name === 'string' &&
    typeof item.mime === 'string' &&
    typeof item.size === 'number' &&
    ['image', 'video', 'audio', 'file'].includes(String(item.kind))
  );
}
export async function uploadAttachment(conversationId: string, file: File) {
  const response = await fetch(
    `/api/conversations/${encodeURIComponent(conversationId)}/attachments?name=${encodeURIComponent(file.name)}`,
    {
      method: 'POST',
      headers: { 'X-M-Aigent': '1', 'Content-Type': file.type || 'application/octet-stream' },
      body: file,
    },
  );
  const body = (await response.json().catch(() => null)) as {
    attachment?: unknown;
    error?: string;
  } | null;
  if (!response.ok || !isMessageAttachment(body?.attachment))
    throw new Error(body?.error || '附件上传失败。');
  return body!.attachment as import('./domain/types').AttachmentRef;
}
export const attachmentUrl = (conversationId: string, id: string, download = false) =>
  `/api/attachments/${encodeURIComponent(conversationId)}/${encodeURIComponent(id)}${download ? '?download=1' : ''}`;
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
    (item.pinned === undefined || typeof item.pinned === 'boolean') &&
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
          (Array.isArray(message.attachments) && message.attachments.every(isMessageAttachment))) &&
        (message.note === undefined || typeof message.note === 'string') &&
        (message.stats === undefined ||
          (message.stats &&
            typeof message.stats === 'object' &&
            (message.stats.model === undefined || typeof message.stats.model === 'string') &&
            (message.stats.durationMs === undefined ||
              typeof message.stats.durationMs === 'number') &&
            (message.stats.promptTokens === undefined ||
              typeof message.stats.promptTokens === 'number') &&
            (message.stats.completionTokens === undefined ||
              typeof message.stats.completionTokens === 'number') &&
            (message.stats.totalTokens === undefined ||
              typeof message.stats.totalTokens === 'number') &&
            (message.stats.cachedTokens === undefined ||
              typeof message.stats.cachedTokens === 'number'))) &&
        (message.append === undefined || typeof message.append === 'boolean') &&
        (message.hidden === undefined || typeof message.hidden === 'boolean') &&
        (message.versionIndex === undefined || Number.isInteger(message.versionIndex)) &&
        (message.versionCount === undefined || Number.isInteger(message.versionCount)) &&
        (message.toolSteps === undefined ||
          (Array.isArray(message.toolSteps) &&
            message.toolSteps.every(
              (step) =>
                step &&
                typeof step.name === 'string' &&
                ['succeeded', 'failed', 'denied', 'timeout'].includes(step.status) &&
                typeof step.durationMs === 'number' &&
                typeof step.summary === 'string',
            ))) &&
        (message.segments === undefined ||
          (Array.isArray(message.segments) &&
            message.segments.every(
              (segment) =>
                segment &&
                ((segment.type === 'text' && typeof segment.text === 'string') ||
                  (segment.type === 'append' &&
                    typeof segment.messageId === 'string' &&
                    typeof segment.text === 'string') ||
                  // Webpage card pushed by browser_push (2.7.12+).
                  // Missing here, every conversation containing a card
                  // failed validation forever: sends reported
                  // 数据格式有误/待核对 and refresh could not recover.
                  (segment.type === 'webpage' &&
                    typeof segment.url === 'string' &&
                    /^https?:\/\//i.test(segment.url) &&
                    (segment.title === undefined || typeof segment.title === 'string') &&
                    (segment.message === undefined || typeof segment.message === 'string') &&
                    (segment.thumbnail === undefined ||
                      (typeof segment.thumbnail === 'string' &&
                        segment.thumbnail.length <= 262_144))) ||
                  ((segment.type === 'tool' || segment.type === 'approval') &&
                    typeof segment.name === 'string')),
            ))),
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
export interface ConversationSearchResult {
  conversationId: string;
  projectId: string;
  title: string;
  messageId: string | null;
  role: 'user' | 'assistant' | null;
  matchedIn: 'title' | 'message';
  snippet: string;
  createdAt: string;
  updatedAt: string;
}

export async function searchConversations(
  query: string,
  projectId = '',
  limit = 30,
  offset = 0,
): Promise<{ results: ConversationSearchResult[]; hasMore: boolean }> {
  const params = new URLSearchParams({ q: query, limit: String(limit), offset: String(offset) });
  if (projectId) params.set('projectId', projectId);
  const result = await request<{ results: ConversationSearchResult[]; hasMore: boolean }>(
    `/api/search/conversations?${params}`,
  );
  if (!Array.isArray(result.results)) throw new ApiError('搜索结果格式有误。');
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
/** Mid-generation append (纠偏): queued into the live run server-side.
 * 409 NO_ACTIVE_GENERATION means nothing was saved; send normally. */
export async function appendDuringGeneration(conversationId: string, input: MessageInput) {
  const result = await post<{ conversation: ServerConversation; queued: boolean; note?: string }>(
    `/api/conversations/${encodeURIComponent(conversationId)}/messages/append`,
    input,
  );
  return { conversation: conversationResult(result), queued: result.queued, note: result.note };
}

/** Explicit user stop — the only client-driven cancellation.
 * Disconnecting the SSE stream no longer aborts server-side. */
export async function stopGeneration(conversationId: string) {
  return post<{ stopped: boolean }>(
    `/api/conversations/${encodeURIComponent(conversationId)}/generation/stop`,
    {},
  );
}
/** Live snapshot of a server-side wake turn (browser handover /
 * assist timeout): no SSE client exists for it, so the chat polls
 * this and renders the streaming bubble from the snapshot. */
export interface LiveGenerationSnapshot {
  text: string;
  reasoning: string;
  toolSteps: Array<{
    callId: string;
    name: string;
    argumentsSummary: string;
    risk: 'read' | 'write' | 'execute';
    status: 'running' | 'awaiting_approval' | 'succeeded' | 'failed' | 'denied' | 'timeout';
    durationMs?: number;
    summary?: string;
    progress?: string;
  }>;
  approvals: ApprovalRequestEvent[];
  timeline: Array<
    | { kind: 'text'; text: string }
    | { kind: 'tool'; callId: string }
    | { kind: 'approval'; approvalId: string }
    | { kind: 'webpage'; url: string; title?: string; message?: string; thumbnail?: string }
    | { kind: 'note'; text: string; detail?: string; rolling?: boolean }
  >;
  toolsFallback?: string;
}
export async function generationStatus(conversationId: string) {
  return request<{
    active: boolean;
    startedAt: string | null;
    queuedAppends: number;
    browserWake?: boolean;
    live?: LiveGenerationSnapshot | null;
  }>(`/api/conversations/${encodeURIComponent(conversationId)}/generation`);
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
export async function renameConversation(id: string, title: string) {
  return conversationResult(
    await post<{ conversation: ServerConversation }>(
      `/api/conversations/${encodeURIComponent(id)}/rename`,
      { title },
    ),
  );
}
export async function pinConversation(id: string, pinned: boolean) {
  return conversationResult(
    await post<{ conversation: ServerConversation }>(
      `/api/conversations/${encodeURIComponent(id)}/pin`,
      { pinned },
    ),
  );
}
export async function branchConversation(id: string) {
  return conversationResult(
    await post<{ conversation: ServerConversation }>(
      `/api/conversations/${encodeURIComponent(id)}/branch`,
      {},
    ),
  );
}
export async function deleteConversation(id: string) {
  const result = await post<{
    deleted: string;
    projectId: string;
    conversation: ServerConversation | null;
  }>(`/api/conversations/${encodeURIComponent(id)}/delete`, {});
  if (result.conversation !== null && !validConversation(result.conversation))
    throw new ApiError('删除会话结果格式有误。');
  return result;
}
/** Long-press 分支: new conversation with only the messages up to
 * this user message; the original is untouched. */
export async function branchConversationAtMessage(conversationId: string, messageId: string) {
  return conversationResult(
    await post<{ conversation: ServerConversation }>(
      `/api/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/branch`,
      {},
    ),
  );
}

/** Long-press 删除: roll back to the previous turn, deleting this
 * user message and everything after it. */
export async function rollbackConversationMessage(conversationId: string, messageId: string) {
  return conversationResult(
    await post<{ conversation: ServerConversation }>(
      `/api/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/rollback`,
      {},
    ),
  );
}

export async function selectMessageVersion(
  conversationId: string,
  messageId: string,
  index: number,
) {
  return conversationResult(
    await post<{ conversation: ServerConversation }>(
      `/api/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/version`,
      { index },
    ),
  );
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
  snapshotStartedAt?: string,
  // Conversations whose server copy is authoritative down to the
  // message list (rollback/edit truncation): locally confirmed
  // messages missing from it were deleted on purpose and must not
  // be resurrected by the overlap protection below.
  authoritativeIds?: ReadonlySet<string>,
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
      // Keep records confirmed by a newer request that an older
      // overlapping snapshot cannot know about yet — unless this
      // conversation was truncated authoritatively (rollback/edit).
      for (const message of authoritativeIds?.has(conversation.id) ? [] : (current?.messages ?? []))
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
    // Partial updates keep locally confirmed records the payload does not
    // mention. A full snapshot is authoritative (deletions stick), except
    // records confirmed after the snapshot fetch started, which an older
    // overlapping snapshot cannot know about yet.
    conversations.push(
      ...Array.from(previous.values())
        .filter(
          (conversation) =>
            !snapshotStartedAt || (conversation.updatedAt ?? '') > snapshotStartedAt,
        )
        .map((conversation) => ({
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
      (a, b) =>
        Number(b.pinned ?? false) - Number(a.pinned ?? false) ||
        (b.createdAt ?? '').localeCompare(a.createdAt ?? '') ||
        a.id.localeCompare(b.id),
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

export interface ToolCallEvent {
  callId: string;
  name: string;
  argumentsSummary: string;
  risk: 'read' | 'write' | 'execute';
  status: 'running' | 'awaiting_approval';
  progress?: string;
}
export interface ApprovalRequestEvent {
  approvalId: string;
  callId: string;
  name: string;
  arguments: Record<string, unknown>;
  summary: string;
  risk: 'read' | 'write' | 'execute';
  approvalPrompt?: string;
  subagent?: string;
  expiresAt: string;
}
export interface ToolResultEvent {
  callId: string;
  name: string;
  status: 'succeeded' | 'failed' | 'denied' | 'timeout';
  durationMs: number;
  summary: string;
}
export interface StreamHandlers {
  onSaved?: (conversation: ServerConversation) => void;
  onDelta?: (text: string) => void;
  onReasoning?: (text: string) => void;
  onToolCall?: (event: ToolCallEvent) => void;
  onApprovalRequest?: (event: ApprovalRequestEvent) => void;
  onToolResult?: (event: ToolResultEvent) => void;
  onToolsFallback?: (reason: string) => void;
  onContextCompacted?: (message: string, detail?: { summaryText?: string; rolling?: boolean }) => void;
  onAppendNote?: (message: string) => void;
  onAppendBubble?: (event: {
    messageId: string;
    text: string;
    attachments?: import('./domain/types').MessageAttachment[];
  }) => void;
  onWebpageCard?: (event: {
    url: string;
    title?: string;
    message?: string;
    thumbnail?: string;
  }) => void;
  signal?: AbortSignal;
}

/** SSE streaming send. Idle timeout resets on every event/heartbeat, so
 * a reply that keeps streaming never looks like "no response". */
export async function appendMessageStream(
  conversationId: string,
  input: MessageInput,
  handlers: StreamHandlers = {},
) {
  return streamReply(
    `/api/conversations/${encodeURIComponent(conversationId)}/messages/stream`,
    input,
    handlers,
  );
}

/** Retry/regenerate: streams a new version of an existing assistant
 * message; no new user message is sent. */
export async function regenerateMessageStream(
  conversationId: string,
  messageId: string,
  input: {
    model?: string;
    permissionMode?: PermissionMode;
    reasoningEffort?: ReasoningEffort;
    fastMode?: boolean;
  },
  handlers: StreamHandlers = {},
) {
  return streamReply(
    `/api/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/regenerate/stream`,
    input,
    handlers,
  );
}

/** Long-press 编辑: rewrite this user message, drop everything after
 * its reply, stream the regenerated reply as a new version. The
 * final event may carry the 「编辑前」 backup branch conversation. */
export async function editMessageStream(
  conversationId: string,
  messageId: string,
  input: {
    text: string;
    attachments: MessageInput['attachments'];
    model?: string;
    permissionMode?: PermissionMode;
    reasoningEffort?: ReasoningEffort;
    fastMode?: boolean;
  },
  handlers: StreamHandlers = {},
) {
  return streamReply(
    `/api/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/edit/stream`,
    input,
    handlers,
  );
}

async function streamReply(
  path: string,
  input:
    | MessageInput
    | {
        model?: string;
        permissionMode?: PermissionMode;
        reasoningEffort?: ReasoningEffort;
        fastMode?: boolean;
      }
    | {
        text: string;
        attachments: MessageInput['attachments'];
        model?: string;
        permissionMode?: PermissionMode;
        reasoningEffort?: ReasoningEffort;
        fastMode?: boolean;
      },
  handlers: StreamHandlers = {},
): Promise<{
  backupConversation?: ServerConversation;
  conversation: ServerConversation;
  modelError?: ModelError;
  stopped?: boolean;
  usage?: {
    promptTokens: number | null;
    completionTokens: number | null;
    totalTokens: number | null;
    cachedTokens?: number | null;
  } | null;
  durationMs?: number | null;
  ttftMs?: number | null;
  toolSteps?: number;
  toolMs?: number;
  toolStepDetails?: { name: string; status: string; durationMs: number; summary: string }[];
  toolsFallback?: boolean;
}> {
  const controller = new AbortController();
  const idleMs = 90_000;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const armIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, idleMs);
  };
  const onAbort = () => controller.abort();
  if (handlers.signal?.aborted) controller.abort();
  else handlers.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    armIdle();
    let response: Response;
    try {
      response = await fetch(path, {
        method: 'POST',
        headers,
        body: JSON.stringify(input),
        signal: controller.signal,
        cache: 'no-store',
      });
    } catch (error) {
      if (timedOut)
        throw new ApiError(
          `模型流式请求超时：${idleMs / 1000} 秒无增量，请重试。`,
          504,
          'STREAM_IDLE_TIMEOUT',
        );
      if (handlers.signal?.aborted) throw new ApiError('已停止生成。', 499, 'MODEL_STREAM_STOPPED');
      throw new ApiError(
        'Node.js 服务连接中断，请重新连接并核对结果；本地缓存与待发送消息已保留。',
      );
    }
    if (!response.ok || !response.body) {
      let result: any = null;
      try {
        result = await response.json();
      } catch {}
      throw new ApiError(result?.error || '消息发送失败。', response.status, result?.code ?? '');
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let final: any = null;
    const handle = (raw: string) => {
      const event = /^event:\s*(.+)$/m.exec(raw)?.[1]?.trim();
      const data = raw
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
      if (!event || !data) return;
      let parsed: any;
      try {
        parsed = JSON.parse(data);
      } catch {
        return;
      }
      if (event === 'saved') {
        if (parsed.conversation) handlers.onSaved?.(parsed.conversation);
      } else if (event === 'delta') handlers.onDelta?.(parsed.text ?? '');
      else if (event === 'reasoning') handlers.onReasoning?.(parsed.text ?? '');
      else if (event === 'tool_call') handlers.onToolCall?.(parsed as ToolCallEvent);
      else if (event === 'approval_request')
        handlers.onApprovalRequest?.(parsed as ApprovalRequestEvent);
      else if (event === 'tool_result') handlers.onToolResult?.(parsed as ToolResultEvent);
      else if (event === 'tools_fallback')
        handlers.onToolsFallback?.(typeof parsed.reason === 'string' ? parsed.reason : '');
      else if (event === 'context_compacted')
        handlers.onContextCompacted?.(
          typeof parsed.message === 'string' ? parsed.message : '上下文已压缩',
          {
            summaryText: typeof parsed.summaryText === 'string' ? parsed.summaryText : undefined,
            rolling: parsed.rolling === true,
          },
        );
      else if (event === 'append_received') {
        // Live breakpoint bubble at the exact point of arrival; the
        // system note text no longer masquerades as model output.
        if (typeof parsed.messageId === 'string')
          handlers.onAppendBubble?.({
            messageId: parsed.messageId,
            text: typeof parsed.text === 'string' ? parsed.text : '',
            ...(Array.isArray(parsed.attachments) ? { attachments: parsed.attachments } : {}),
          });
      } else if (event === 'webpage_card') {
        // Live webpage card at the point browser_push ran; without
        // this dispatch the card only existed in the persisted
        // segments and never appeared during the reply.
        if (typeof parsed.url === 'string' && /^https?:\/\//i.test(parsed.url))
          handlers.onWebpageCard?.({
            url: parsed.url,
            ...(typeof parsed.title === 'string' && parsed.title ? { title: parsed.title } : {}),
            ...(typeof parsed.message === 'string' && parsed.message
              ? { message: parsed.message }
              : {}),
            ...(typeof parsed.thumbnail === 'string' && parsed.thumbnail.length <= 262_144
              ? { thumbnail: parsed.thumbnail }
              : {}),
          });
      } else if (event === 'append_injected' || event === 'append_next_turn') {
        // Receipt only: bubble already placed by append_received.
      } else if (event === 'done' || event === 'error') final = parsed;
    };
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch {
        if (timedOut)
          throw new ApiError(
            `模型流式请求超时：${idleMs / 1000} 秒无增量，请重试。`,
            504,
            'STREAM_IDLE_TIMEOUT',
          );
        if (handlers.signal?.aborted)
          throw new ApiError('已停止生成。', 499, 'MODEL_STREAM_STOPPED');
        throw new ApiError('流式响应中断，请核对并重试。', 502, 'STREAM_INTERRUPTED');
      }
      if (chunk.done) break;
      armIdle();
      buffer += decoder.decode(chunk.value, { stream: true });
      let boundary: number;
      while ((boundary = buffer.search(/\r?\n\r?\n/)) >= 0) {
        const raw = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary).replace(/^\r?\n\r?\n/, '');
        handle(raw);
      }
    }
    if (buffer.trim()) handle(buffer);
    if (!final?.conversation)
      throw new ApiError('流式响应中断，未收到最终结果，请核对并重试。', 502, 'STREAM_INTERRUPTED');
    return {
      conversation: conversationResult(final),
      ...(final.backupConversation && validConversation(final.backupConversation)
        ? { backupConversation: final.backupConversation as ServerConversation }
        : {}),
      modelError: final.modelError,
      stopped: final.stopped,
      usage: final.usage ?? null,
      durationMs: typeof final.durationMs === 'number' ? final.durationMs : null,
      ttftMs: typeof final.ttftMs === 'number' ? final.ttftMs : null,
      toolSteps: typeof final.toolSteps === 'number' ? final.toolSteps : 0,
      toolMs: typeof final.toolMs === 'number' ? final.toolMs : 0,
      toolStepDetails: Array.isArray(final.toolStepDetails) ? final.toolStepDetails : [],
      toolsFallback: final.toolsFallback === true,
    };
  } finally {
    clearTimeout(idleTimer);
    handlers.signal?.removeEventListener('abort', onAbort);
  }
}

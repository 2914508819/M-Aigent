import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  Project,
  Conversation,
  PermissionMode,
  UpdateWorkspace,
  WorkspaceState,
} from './domain/types';
import { ROOT_PROJECT_ID, uid } from './domain/project';
import { ROOT_CONVERSATION_ID } from '../../shared/chat-contract.mjs';
import { ApiError, type WorkspaceSnapshot } from './runtime';
import {
  appendDuringGeneration,
  appendMessageStream,
  branchConversation as branchConversationRequest,
  branchConversationAtMessage as branchAtMessageRequest,
  editMessageStream,
  rollbackConversationMessage as rollbackMessageRequest,
  buildLegacyImport,
  createConversation,
  deleteConversation as deleteConversationRequest,
  generationStatus,
  getConversation,
  importConversations,
  isMessageAttachment,
  legacyEntries,
  loadConversations,
  mergeConversations,
  pendingMatches,
  pinConversation as pinConversationRequest,
  regenerateMessageStream,
  renameConversation as renameConversationRequest,
  selectMessageVersion as selectMessageVersionRequest,
  stopGeneration,
  type ApprovalRequestEvent,
  type LegacyArchive,
  type PendingMessage,
  type ReasoningEffort,
  type ServerConversation,
  type StreamHandlers,
} from './conversation-runtime';
import { decideToolApproval as decideToolApprovalRequest } from './tools-runtime';
import { StreamSmoother } from './stream-smoother';
import { clearComposerDraft } from './composer-draft';

// Live tool-loop state for one streaming reply: steps as they run,
// approval cards awaiting a decision, and the pure-chat fallback note.
export interface StreamingToolStep {
  callId: string;
  name: string;
  argumentsSummary: string;
  risk: 'read' | 'write' | 'execute';
  status: 'running' | 'awaiting_approval' | 'succeeded' | 'failed' | 'denied' | 'timeout';
  durationMs?: number;
  summary?: string;
  progress?: string;
}
export interface PendingApproval extends ApprovalRequestEvent {
  deciding?: boolean;
  decision?: 'approve' | 'deny';
  error?: string;
}
export interface StreamingState {
  text: string;
  reasoning: string;
  toolSteps: StreamingToolStep[];
  approvals: PendingApproval[];
  toolsFallback?: string;
  /** When set, this stream is a rewrite of that assistant message:
   * the UI covers the old reply in place instead of appending a
   * second streaming message below it. */
  regeneratingMessageId?: string;
  /** Long-press edit in flight: the anchor user message is shown
   * already rewritten (editingText) and its old reply is covered in
   * place by the generating new version, exactly like a rewrite. */
  editingMessageId?: string;
  editingText?: string;
  editingAttachments?: import('./domain/types').MessageAttachment[];
  /** Occurrence order of text / tool steps / approval cards, so they
   * render interleaved ([approval] text [approval] text) instead of
   * approvals stacked together with all text after them. */
  timeline?: StreamingTimelineItem[];
}
export type StreamingTimelineItem =
  | { kind: 'text'; text: string }
  | { kind: 'tool'; callId: string }
  | { kind: 'approval'; approvalId: string }
  | {
      kind: 'append';
      messageId: string;
      text: string;
      attachments?: import('./domain/types').MessageAttachment[];
    }
  | { kind: 'webpage'; url: string; title?: string; message?: string; thumbnail?: string }
  | { kind: 'note'; text: string; detail?: string; rolling?: boolean };
const emptyStreaming = (): StreamingState => ({
  text: '',
  reasoning: '',
  toolSteps: [],
  approvals: [],
  timeline: [],
});
const appendTimelineText = (
  timeline: StreamingTimelineItem[],
  text: string,
): StreamingTimelineItem[] => {
  const last = timeline[timeline.length - 1];
  if (last?.kind === 'text')
    return [...timeline.slice(0, -1), { kind: 'text', text: last.text + text }];
  return [...timeline, { kind: 'text', text }];
};

/** Parent/child link for a subagent conversation (2.9.7): child
 * conversations wrap into their parent in the picker/sidebar, the
 * topbar shows 一级/二级， and a running child's workflow streams
 * into its own conversation. Source: /api/subagents records. */
export interface SubagentLink {
  id: string;
  label: string;
  // 3.7.2 split: 'session' 子会话 persists in picker/topology;
  // 'ephemeral' one-shot subagent appears only while running and
  // is discarded (record + conversation) at handoff.
  kind: string;
  status: string;
  parentConversationId: string;
  conversationId: string;
  projectId: string;
}

export const OUTBOX_KEY = 'm-aigent.message-outbox.v1';

// Per-conversation session/usage totals for the dsh-style stat pills.
// Persisted locally; older records without the newer fields read as 0.
export interface UsageStats {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens: number;
  cacheReported: boolean;
  lastDurationMs: number | null;
  modelMs: number;
  toolMs: number;
  ttftTotalMs: number;
  ttftCount: number;
  reported: boolean;
}
export const emptyUsageStats = (): UsageStats => ({
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  cachedTokens: 0,
  cacheReported: false,
  lastDurationMs: null,
  modelMs: 0,
  toolMs: 0,
  ttftTotalMs: 0,
  ttftCount: 0,
  reported: false,
});
const CREATE_KEY = 'm-aigent.conversation-create.v1';
function initialOutbox(): { items: PendingMessage[]; error: string } {
  try {
    const raw = localStorage.getItem(OUTBOX_KEY);
    const items: unknown = raw ? JSON.parse(raw) : [];
    if (
      !Array.isArray(items) ||
      items.length > 200 ||
      !items.every(
        (item) =>
          item &&
          typeof item.id === 'string' &&
          typeof item.conversationId === 'string' &&
          typeof item.projectId === 'string' &&
          typeof item.text === 'string' &&
          typeof item.createdAt === 'string' &&
          ['sending', 'failed'].includes(item.status) &&
          (item.attachments === undefined ||
            (Array.isArray(item.attachments) && item.attachments.every(isMessageAttachment))) &&
          (item.toolsEnabled === undefined || typeof item.toolsEnabled === 'boolean') &&
          (item.permissionMode === undefined ||
            ['read-only', 'workspace', 'full', 'auto-review', 'off'].includes(item.permissionMode)),
      )
    )
      throw new Error('待发送记录格式异常，原记录已保留；请先导出数据再处理。');
    return {
      items: (items as PendingMessage[]).map((item) => ({
        ...item,
        status: 'failed' as const,
        outcomeUnknown: item.status === 'sending' || item.outcomeUnknown,
        error: item.error || '上次发送结果待核对，请连接服务后核对并重试。',
      })),
      error: '',
    };
  } catch (error) {
    return { items: [], error: error instanceof Error ? error.message : '待发送记录读取失败。' };
  }
}

export function useConversations({
  state,
  update,
  runtime,
  notify,
  legacyArchive,
  saveLegacyArchive,
}: {
  state: WorkspaceState;
  update: UpdateWorkspace;
  runtime: WorkspaceSnapshot | null;
  notify: (text: string) => void;
  legacyArchive: LegacyArchive | null;
  saveLegacyArchive: (archive: LegacyArchive) => void;
}) {
  const [initial] = useState(initialOutbox);
  const [outbox, setOutbox] = useState(initial.items);
  const outboxRef = useRef(initial.items);
  const [ready, setReady] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(initial.error);
  const [createBusy, setCreateBusy] = useState(false);
  const [migrationBusy, setMigrationBusy] = useState(false);
  const inflight = useRef(new Set<string>());
  const streamControllers = useRef(
    new Map<string, { controller: AbortController; conversationId: string }>(),
  );
  const [regenerating, setRegenerating] = useState<ReadonlySet<string>>(new Set());
  const decidedApprovals = useRef(new Set<string>());
  const [streaming, setStreaming] = useState<Record<string, StreamingState>>({});
  // Conversations with a server-side browser wake turn running
  // (handover / assist timeout): counts as AI working for the
  // status bar, composer and pause button, like a local send.
  const [wakeActive, setWakeActive] = useState<ReadonlySet<string>>(new Set());
  const wakeStreamingIds = useRef(new Set<string>());
  const [subagentLinks, setSubagentLinks] = useState<SubagentLink[]>([]);
  // Per-conversation usage totals (upstream usage when reported), kept
  // locally for the composer stats line.
  const [usageStats, setUsageStats] = useState<Record<string, UsageStats>>(() => {
    try {
      return JSON.parse(localStorage.getItem('m-aigent.usage-stats') ?? '{}');
    } catch {
      return {};
    }
  });
  const creating = useRef(false);
  const migrating = useRef(false);
  const alive = useRef(true);
  const context = useRef({ state, runtime, notify, legacyArchive, saveLegacyArchive, ready });
  context.current = { state, runtime, notify, legacyArchive, saveLegacyArchive, ready };
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const remember = useCallback(
    (items: PendingMessage[]) => {
      if (initial.error) throw new Error(initial.error);
      if (items.length) localStorage.setItem(OUTBOX_KEY, JSON.stringify(items));
      else localStorage.removeItem(OUTBOX_KEY);
      outboxRef.current = items;
      if (alive.current) setOutbox(items);
    },
    [initial.error],
  );

  const apply = useCallback(
    (
      conversations: ServerConversation[],
      snapshotStartedAt?: string,
      authoritativeIds?: ReadonlySet<string>,
    ) => {
      const remaining = outboxRef.current.filter(
        (pending) =>
          // An in-flight send stays in the outbox until its stream
          // settles: it is also the UI's "AI is working" signal
          // (chatSending). A mid-generation append returns a
          // conversation that already contains the original user
          // message; dropping the entry here flipped the UI to idle,
          // hid the streaming reply mid-output (追加截断) and let a
          // second send race the live run. deliver() removes the id
          // from inflight right before its final apply.
          inflight.current.has(pending.id) ||
          !conversations.some(
            (conversation) =>
              conversation.id === pending.conversationId &&
              conversation.messages.some((message) => pendingMatches(message, pending)),
          ),
      );
      try {
        if (remaining.length !== outboxRef.current.length) remember(remaining);
      } catch (failure) {
        if (alive.current)
          setError(`服务端已保存，但本地待发送记录清理失败：${(failure as Error).message}`);
      }
      if (alive.current)
        update((current) =>
          mergeConversations(
            current,
            conversations,
            outboxRef.current,
            snapshotStartedAt,
            authoritativeIds,
          ),
        );
    },
    [remember, update],
  );

  const refresh = useCallback(
    async (workspace?: WorkspaceSnapshot, quiet = false) => {
      const snapshot = workspace ?? context.current.runtime;
      if (!snapshot) throw new Error('请先连接 Node.js 服务，再加载服务端会话。');
      if (alive.current && !quiet) setLoading(true);
      const snapshotStartedAt = new Date().toISOString();
      try {
        const result = await loadConversations();
        const records = [...result.conversations];
        // The root/default project is a real place to chat: make sure it
        // has a conversation so the user can send right away without
        // being forced to create a project first.
        if (!records.some((conversation) => conversation.projectId === ROOT_PROJECT_ID))
          records.push(await createConversation(ROOT_CONVERSATION_ID, ROOT_PROJECT_ID));
        for (const projectId of snapshot.projects.map((project) => project.id)) {
          if (!records.some((conversation) => conversation.projectId === projectId))
            records.push(await createConversation(`conversation-${projectId}-first`, projectId));
        }
        apply(records, snapshotStartedAt);
        if (alive.current) {
          setReady(true);
          if (!quiet) setError(initial.error);
        }
        return records;
      } catch (failure) {
        if (alive.current && !quiet) {
          setReady(false);
          setError((failure as Error).message);
        }
        throw failure;
      } finally {
        if (alive.current && !quiet) setLoading(false);
      }
    },
    [apply, initial.error],
  );

  const projectKey =
    runtime?.projects
      .map((project) => project.id)
      .sort()
      .join('|') ?? '';
  useEffect(() => {
    if (!runtime) {
      setReady(false);
      return;
    }
    void refresh(runtime).catch(() => {});
  }, [runtime?.rootDirectory, projectKey, refresh]);
  // Browser takeover/handover turns happen server-side with no live
  // stream in this client (2.7.17): quietly re-sync when the
  // workbench comes back to the foreground (returning from the
  // built-in browser), and keep polling while a handover message is
  // still waiting for the woken reply. Quiet: no loading flicker,
  // and apply() protects in-flight sends.
  const isWakeNote = (message: { role: string; hidden?: boolean; text: string } | undefined) =>
    Boolean(
      message &&
      message.role === 'user' &&
      message.hidden &&
      (message.text.startsWith('[内建浏览器]') || message.text.startsWith('[子代理交接]')),
    );
  const wakeConversationIds = state.projects.flatMap((project) =>
    project.conversations
      .filter((conversation) => isWakeNote(conversation.messages.at(-1)))
      .map((conversation) => conversation.id),
  );
  const awaitingBrowserReply = state.projects.some((project) =>
    project.conversations.some((conversation) => {
      const last = conversation.messages.at(-1);
      if (!last) return false;
      // Handover / assist-timeout / subagent-handoff wake turns
      // land server-side.
      if (isWakeNote(last)) return true;
      // Assist countdown running (2.7.18): poll so the timeout
      // wake's reply appears without a manual refresh. Bounded so
      // a dead service does not poll forever.
      return (
        last.role === 'assistant' &&
        last.text.includes('3 分钟内没接手我就自己继续') &&
        Date.now() - Date.parse(last.createdAt ?? '') < 10 * 60_000
      );
    }),
  );
  useEffect(() => {
    if (!runtime) return;
    const onVisible = () => {
      // No visibilityState check: WebView may report hidden while
      // visible; a refresh on return-to-foreground is always safe.
      void refresh(runtime, true).catch(() => {});
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    window.addEventListener('pageshow', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
      window.removeEventListener('pageshow', onVisible);
    };
  }, [runtime, refresh]);
  const subagentFinishedSignature = useRef<string | null>(null);
  useEffect(() => {
    if (!runtime) return;
    let alive = true;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const poll = () =>
      fetch('/api/subagents', { cache: 'no-store' })
        .then((response) => (response.ok ? response.json() : null))
        .then((data) => {
          if (!alive || !data || !Array.isArray(data.subagents)) return;
          // Parent/child links for picker wrapping + breadcrumb.
          const links: SubagentLink[] = data.subagents
            .filter(
              (item: { conversationId?: unknown; parentConversationId?: unknown }) =>
                typeof item.conversationId === 'string' &&
                item.conversationId &&
                typeof item.parentConversationId === 'string' &&
                item.parentConversationId,
            )
            .map(
              (item: {
                id: string;
                label: string;
                kind?: string;
                status: string;
                parentConversationId: string;
                conversationId: string;
                projectId: string;
              }) => ({
                id: item.id,
                label: item.label,
                kind: item.kind ?? 'ephemeral',
                status: item.status,
                parentConversationId: item.parentConversationId,
                conversationId: item.conversationId,
                projectId: item.projectId,
              }),
            );
          setSubagentLinks((previous) =>
            previous.length === links.length &&
            previous.every(
              (item, index) =>
                item.id === links[index].id &&
                item.status === links[index].status &&
                item.conversationId === links[index].conversationId &&
                item.parentConversationId === links[index].parentConversationId,
            )
              ? previous
              : links,
          );
          const signature = data.subagents
            .filter((item: { status: string }) => item.status !== 'running')
            .map((item: { id: string; status: string }) => `${item.id}:${item.status}`)
            .join('|');
          if (subagentFinishedSignature.current === null) {
            subagentFinishedSignature.current = signature;
            return;
          }
          if (signature !== subagentFinishedSignature.current) {
            subagentFinishedSignature.current = signature;
            // A child finished: its hidden handoff note is appended
            // server-side AFTER the record flips to completed, and
            // the wake summary lands later still. One immediate
            // refresh can fetch the conversation before the note
            // exists — then nothing ever re-syncs and the reply
            // only appears after killing/re-entering the app
            // (2.9.7 stuck-display bug). Refresh now and again on
            // a short ladder so the note (and a fast summary) are
            // pulled in; the wake poll below covers the rest.
            void refresh(runtime, true).catch(() => {});
            for (const delay of [1500, 4000])
              timers.push(
                setTimeout(() => {
                  if (alive) void refresh(runtime, true).catch(() => {});
                }, delay),
              );
          }
        })
        .catch(() => {});
    void poll();
    // No visibilityState gate: in the Android WebView it can report
    // hidden while the user is looking at the chat, which froze
    // these polls until the app was backgrounded/re-entered.
    // Background timers are throttled by the browser anyway.
    const timer = setInterval(() => void poll(), 3000);
    return () => {
      alive = false;
      clearInterval(timer);
      timers.forEach(clearTimeout);
    };
  }, [runtime, refresh]);
  useEffect(() => {
    if (!runtime || !awaitingBrowserReply) return;
    const timer = setInterval(() => {
      void refresh(runtime, true).catch(() => {});
    }, 3000);
    return () => clearInterval(timer);
  }, [runtime, refresh, awaitingBrowserReply]);
  // Live output for server-side runs with no SSE stream here
  // (2.7.19 wake turn; 2.9.7 running subagent child): poll the
  // generation snapshot and render the normal streaming bubble
  // (tool steps + text as they happen) instead of showing nothing
  // until the finished reply lands. On settle, refresh history
  // and drop the snapshot so the reply is not shown twice — and
  // drop it even when this effect is being torn down because the
  // refreshed history already contains the reply (that teardown
  // used to strand a permanent 正在思考 bubble over the answer).
  const runningChildIds = subagentLinks
    .filter((link) => link.status === 'running')
    .map((link) => link.conversationId);
  const liveIdsKey = [...new Set([...wakeConversationIds, ...runningChildIds])].join('|');
  useEffect(() => {
    if (!runtime || !liveIdsKey) return;
    let stopped = false;
    const ids = liveIdsKey.split('|');
    const clearLive = (id: string) => {
      wakeStreamingIds.current.delete(id);
      setWakeActive((current) => {
        if (!current.has(id)) return current;
        const next = new Set(current);
        next.delete(id);
        return next;
      });
      setStreaming((current) => {
        if (!current[id]) return current;
        const next = { ...current };
        delete next[id];
        return next;
      });
    };
    const poll = async () => {
      for (const id of ids) {
        if (stopped) return;
        const status = await generationStatus(id).catch(() => null);
        if (stopped || !status) continue;
        if (status.active && status.live) {
          wakeStreamingIds.current.add(id);
          setWakeActive((current) => (current.has(id) ? current : new Set([...current, id])));
          const live = status.live;
          setStreaming((current) => ({
            ...current,
            [id]: {
              text: live.text ?? '',
              reasoning: live.reasoning ?? '',
              toolSteps: live.toolSteps ?? [],
              approvals: live.approvals ?? [],
              timeline: live.timeline ?? [],
              ...(live.toolsFallback ? { toolsFallback: live.toolsFallback } : {}),
            },
          }));
        } else if (!status.active && wakeStreamingIds.current.has(id)) {
          wakeStreamingIds.current.delete(id);
          await refresh(runtime, true).catch(() => {});
          clearLive(id);
        }
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 1000);
    return () => {
      stopped = true;
      clearInterval(timer);
      // Leaving the live set means history now carries the reply
      // (or the child finished): never strand the snapshot.
      for (const id of ids) if (wakeStreamingIds.current.has(id)) clearLive(id);
    };
  }, [runtime, refresh, liveIdsKey]);

  const ensureProject = useCallback(async (projectId: string) => {
    const records = await loadConversations();
    const existing = records.conversations.find(
      (conversation) => conversation.projectId === projectId,
    );
    const conversation =
      existing ?? (await createConversation(`conversation-${projectId}-first`, projectId));
    return conversation;
  }, []);

  const createInProject = useCallback(
    async (projectId: string) => {
      if (creating.current) return;
      if (!context.current.runtime || !context.current.ready) {
        context.current.notify('会话服务尚未连接，新建会话未创建；请先重新连接。');
        return;
      }
      creating.current = true;
      setCreateBusy(true);
      try {
        // A leftover attempt from another workspace root, another project,
        // or a corrupt cache must never block creating a conversation:
        // discard it silently and start fresh. Only a matching attempt is
        // reused, so a lost response still replays the same id.
        let attempt: { id: string; projectId: string; rootDirectory: string } | null = null;
        try {
          const raw = sessionStorage.getItem(CREATE_KEY);
          const parsed = raw ? JSON.parse(raw) : null;
          if (
            parsed &&
            typeof parsed.id === 'string' &&
            parsed.projectId === projectId &&
            parsed.rootDirectory === context.current.runtime.rootDirectory
          )
            attempt = parsed;
          else if (raw) sessionStorage.removeItem(CREATE_KEY);
        } catch {
          try {
            sessionStorage.removeItem(CREATE_KEY);
          } catch {}
        }
        let conversation: ServerConversation | null = null;
        for (let round = 0; round < 2 && !conversation; round++) {
          if (!attempt) {
            attempt = {
              id: uid('conversation'),
              projectId,
              rootDirectory: context.current.runtime.rootDirectory,
            };
            try {
              sessionStorage.setItem(CREATE_KEY, JSON.stringify(attempt));
            } catch {}
          }
          const currentAttempt = attempt;
          try {
            const existing = await getConversation(currentAttempt.id);
            if (existing.projectId === projectId) conversation = existing;
            else {
              // Id already belongs to another project; drop and retry fresh.
              attempt = null;
              sessionStorage.removeItem(CREATE_KEY);
            }
          } catch (failure) {
            if (failure instanceof ApiError && failure.status === 404) {
              try {
                conversation = await createConversation(
                  currentAttempt.id,
                  currentAttempt.projectId,
                );
              } catch (createFailure) {
                if (
                  createFailure instanceof ApiError &&
                  [400, 409, 422].includes(createFailure.status) &&
                  round === 0
                ) {
                  attempt = null;
                  sessionStorage.removeItem(CREATE_KEY);
                  continue;
                }
                throw createFailure;
              }
            } else throw failure;
          }
        }
        if (!conversation) throw new Error('新建会话失败，请重试。');
        apply([conversation]);
        update((current) => ({
          ...current,
          activeProjectId: projectId,
          activeConversationId: conversation.id,
          projects: current.projects.map((project) =>
            project.id === projectId
              ? { ...project, lastConversationId: conversation.id }
              : project,
          ),
        }));
        sessionStorage.removeItem(CREATE_KEY);
        const projectName = context.current.state.projects.find(
          (project) => project.id === projectId,
        )?.name;
        context.current.notify(
          projectId === ROOT_PROJECT_ID
            ? '已新建对话。'
            : projectName
              ? `已在项目「${projectName}」新建会话。`
              : '已新建会话。',
        );
      } catch (failure) {
        if (failure instanceof ApiError && [400, 409, 422].includes(failure.status)) {
          try {
            sessionStorage.removeItem(CREATE_KEY);
          } catch {}
        }
        context.current.notify(`新建会话失败：${(failure as Error).message}`);
      } finally {
        creating.current = false;
        if (alive.current) setCreateBusy(false);
      }
    },
    [apply, update],
  );

  const renameChat = useCallback(
    async (conversationId: string, title: string) => {
      const conversation = await renameConversationRequest(conversationId, title);
      apply([conversation]);
      return conversation;
    },
    [apply],
  );

  const pinChat = useCallback(
    async (conversationId: string, pinned: boolean) => {
      const conversation = await pinConversationRequest(conversationId, pinned);
      apply([conversation]);
      return conversation;
    },
    [apply],
  );

  const branchChat = useCallback(
    async (conversationId: string) => {
      const conversation = await branchConversationRequest(conversationId);
      apply([conversation]);
      update((current) => ({
        ...current,
        activeProjectId: conversation.projectId,
        activeConversationId: conversation.id,
        projects: current.projects.map((project) =>
          project.id === conversation.projectId
            ? { ...project, lastConversationId: conversation.id }
            : project,
        ),
      }));
      return conversation;
    },
    [apply, update],
  );

  const deleteChat = useCallback(
    async (conversationId: string) => {
      const result = await deleteConversationRequest(conversationId);
      clearComposerDraft(conversationId);
      // Drop any pending outbox entries for the deleted conversation so
      // they cannot resurrect it on the next merge.
      const remaining = outboxRef.current.filter((item) => item.conversationId !== conversationId);
      if (remaining.length !== outboxRef.current.length) {
        try {
          remember(remaining);
        } catch {}
      }
      if (result.conversation) apply([result.conversation]);
      update((current) => {
        const projects = current.projects.map((project) =>
          project.id === result.projectId
            ? {
                ...project,
                conversations: project.conversations.filter((chat) => chat.id !== conversationId),
                ...(project.lastConversationId === conversationId
                  ? { lastConversationId: result.conversation?.id }
                  : {}),
              }
            : project,
        );
        let { activeProjectId, activeConversationId } = current;
        if (activeConversationId === conversationId) {
          const owner = projects.find((project) => project.id === result.projectId);
          const next =
            result.conversation ??
            owner?.conversations.find((chat) => chat.id === owner.lastConversationId) ??
            owner?.conversations[0];
          if (next) {
            activeProjectId = result.projectId;
            activeConversationId = next.id;
          } else {
            const root = projects.find((project) => project.id === ROOT_PROJECT_ID) ?? projects[0];
            activeProjectId = root.id;
            activeConversationId = root.conversations[0].id;
          }
        }
        return { ...current, projects, activeProjectId, activeConversationId };
      });
      return result;
    },
    [apply, remember, update],
  );

  const forgetProject = useCallback(
    (projectId: string) => {
      const remaining = outboxRef.current.filter((item) => item.projectId !== projectId);
      if (remaining.length !== outboxRef.current.length) {
        try {
          remember(remaining);
        } catch {}
      }
    },
    [remember],
  );

  // Shared SSE handlers for a fresh send and for regenerate/retry.
  // Upstream deltas arrive in batches; a per-stream smoother queue
  // releases them a few characters per animation frame so the reply
  // types out continuously. Tool/approval/note events go through the
  // same queue as barriers, preserving [approval] text [approval]
  // order. Callers await smoother.finish() before applying the final
  // conversation so the finished message does not jump in.
  const streamHandlers = useCallback(
    (
      conversationId: string,
      signal: AbortSignal,
      onSaved?: (conversation: ServerConversation) => void,
    ) => {
      const smoother = new StreamSmoother((kind, text) => {
        if (!alive.current) return;
        setStreaming((current) => {
          const prior = current[conversationId] ?? emptyStreaming();
          return {
            ...current,
            [conversationId]:
              kind === 'reasoning'
                ? { ...prior, reasoning: prior.reasoning + text }
                : {
                    ...prior,
                    text: prior.text + text,
                    timeline: appendTimelineText(prior.timeline ?? [], text),
                  },
          };
        });
      });
      const handlers: StreamHandlers = {
        signal,
        onSaved,
        onDelta: (text) => smoother.pushText('text', text),
        onReasoning: (text) => smoother.pushText('reasoning', text),
        onToolCall: (event) =>
          smoother.pushEvent(() => {
            if (!alive.current) return;
            setStreaming((current) => {
              const prior = current[conversationId] ?? emptyStreaming();
              const exists = prior.toolSteps.some((step) => step.callId === event.callId);
              return {
                ...current,
                [conversationId]: {
                  ...prior,
                  toolSteps: exists
                    ? prior.toolSteps.map((step) =>
                        step.callId === event.callId ? { ...step, status: event.status } : step,
                      )
                    : [
                        ...prior.toolSteps,
                        {
                          callId: event.callId,
                          name: event.name,
                          argumentsSummary: event.argumentsSummary ?? '',
                          risk: event.risk ?? 'write',
                          status: event.status,
                          progress: event.progress,
                        },
                      ],
                  timeline: exists
                    ? (prior.timeline ?? [])
                    : [...(prior.timeline ?? []), { kind: 'tool' as const, callId: event.callId }],
                },
              };
            });
          }),
        onApprovalRequest: (event) =>
          smoother.pushEvent(() => {
            if (!alive.current) return;
            setStreaming((current) => {
              const prior = current[conversationId] ?? emptyStreaming();
              if (prior.approvals.some((item) => item.approvalId === event.approvalId))
                return current;
              return {
                ...current,
                [conversationId]: {
                  ...prior,
                  approvals: [...prior.approvals, { ...event }],
                  timeline: [
                    ...(prior.timeline ?? []),
                    { kind: 'approval' as const, approvalId: event.approvalId },
                  ],
                },
              };
            });
          }),
        onToolResult: (event) =>
          smoother.pushEvent(() => {
            if (!alive.current) return;
            setStreaming((current) => {
              const prior = current[conversationId] ?? emptyStreaming();
              const exists = prior.toolSteps.some((step) => step.callId === event.callId);
              return {
                ...current,
                [conversationId]: {
                  ...prior,
                  toolSteps: exists
                    ? prior.toolSteps.map((step) =>
                        step.callId === event.callId
                          ? {
                              ...step,
                              status: event.status,
                              durationMs: event.durationMs,
                              summary: event.summary,
                            }
                          : step,
                      )
                    : [
                        ...prior.toolSteps,
                        {
                          callId: event.callId,
                          name: event.name,
                          argumentsSummary: '',
                          risk: 'write' as const,
                          status: event.status,
                          durationMs: event.durationMs,
                          summary: event.summary,
                        },
                      ],
                  timeline: exists
                    ? (prior.timeline ?? [])
                    : [...(prior.timeline ?? []), { kind: 'tool' as const, callId: event.callId }],
                },
              };
            });
          }),
        onToolsFallback: (reason) => {
          // The server discards the rejected attempt's text before the
          // plain-chat retry; drop its queued characters too so stale
          // text does not type out above the fallback note.
          smoother.clearText('text');
          smoother.pushEvent(() => {
            if (!alive.current) return;
            setStreaming((current) => {
              const prior = current[conversationId] ?? emptyStreaming();
              return {
                ...current,
                [conversationId]: {
                  ...prior,
                  text: '',
                  timeline: [
                    ...(prior.timeline ?? []).filter((item) => item.kind !== 'text'),
                    { kind: 'note' as const, text: reason || '该模型不支持工具，已回退纯聊天' },
                  ],
                  toolsFallback: reason || '该模型不支持工具，已回退纯聊天',
                },
              };
            });
          });
        },
        onContextCompacted: (message, detail) =>
          smoother.pushEvent(() => {
            if (!alive.current) return;
            setStreaming((current) => {
              const prior = current[conversationId] ?? emptyStreaming();
              return {
                ...current,
                [conversationId]: {
                  ...prior,
                  timeline: [
                    ...(prior.timeline ?? []),
                    {
                      kind: 'note' as const,
                      text: message || '上下文已压缩',
                      detail: detail?.summaryText,
                      rolling: detail?.rolling,
                    },
                  ],
                },
              };
            });
          }),
        onWebpageCard: (event) =>
          smoother.pushEvent(() => {
            if (!alive.current) return;
            setStreaming((current) => {
              const prior = current[conversationId] ?? emptyStreaming();
              return {
                ...current,
                [conversationId]: {
                  ...prior,
                  timeline: [
                    ...(prior.timeline ?? []),
                    {
                      kind: 'webpage' as const,
                      url: event.url,
                      ...(event.title ? { title: event.title } : {}),
                      ...(event.message ? { message: event.message } : {}),
                      ...(event.thumbnail ? { thumbnail: event.thumbnail } : {}),
                    },
                  ],
                },
              };
            });
          }),
        onAppendBubble: (event) =>
          smoother.pushEvent(() => {
            if (!alive.current) return;
            setStreaming((current) => {
              const prior = current[conversationId] ?? emptyStreaming();
              if (
                prior.timeline?.some(
                  (item) => item.kind === 'append' && item.messageId === event.messageId,
                )
              )
                return current;
              return {
                ...current,
                [conversationId]: {
                  ...prior,
                  timeline: [
                    ...(prior.timeline ?? []),
                    {
                      kind: 'append' as const,
                      messageId: event.messageId,
                      text: event.text,
                      ...(event.attachments?.length ? { attachments: event.attachments } : {}),
                    },
                  ],
                },
              };
            });
          }),
      };
      return { handlers, smoother };
    },
    [],
  );
  const recordUsage = useCallback(
    (
      conversationId: string,
      result: {
        usage?: {
          promptTokens: number | null;
          completionTokens: number | null;
          totalTokens: number | null;
          cachedTokens?: number | null;
        } | null;
        durationMs?: number | null;
        ttftMs?: number | null;
        toolMs?: number;
      },
    ) => {
      if (!alive.current || !(result.usage || result.durationMs != null || result.toolMs)) return;
      setUsageStats((current) => {
        const prior = { ...emptyUsageStats(), ...current[conversationId] };
        const next = {
          ...current,
          [conversationId]: {
            promptTokens: prior.promptTokens + (result.usage?.promptTokens ?? 0),
            completionTokens: prior.completionTokens + (result.usage?.completionTokens ?? 0),
            totalTokens:
              prior.totalTokens +
              (result.usage?.totalTokens ??
                (result.usage?.promptTokens ?? 0) + (result.usage?.completionTokens ?? 0)),
            cachedTokens: prior.cachedTokens + (result.usage?.cachedTokens ?? 0),
            cacheReported: prior.cacheReported || result.usage?.cachedTokens != null,
            lastDurationMs: result.durationMs ?? prior.lastDurationMs,
            modelMs: prior.modelMs + (result.durationMs ?? 0),
            toolMs: prior.toolMs + (result.toolMs ?? 0),
            ttftTotalMs: prior.ttftTotalMs + (result.ttftMs ?? 0),
            ttftCount: prior.ttftCount + (result.ttftMs != null ? 1 : 0),
            reported: prior.reported || !!result.usage,
          },
        };
        try {
          localStorage.setItem('m-aigent.usage-stats', JSON.stringify(next));
        } catch {}
        return next;
      });
    },
    [],
  );

  const deliver = useCallback(
    async (pending: PendingMessage) => {
      if (inflight.current.has(pending.id)) return;
      inflight.current.add(pending.id);
      const controller = new AbortController();
      streamControllers.current.set(pending.id, {
        controller,
        conversationId: pending.conversationId,
      });
      if (alive.current)
        setStreaming((current) => ({
          ...current,
          [pending.conversationId]: emptyStreaming(),
        }));
      try {
        // A timeout/connection loss is not evidence of a failed write. Inspect first.
        // A stale local conversation id (e.g. after switching model/project
        // against an older cache) is recreated in its project and retried
        // once instead of surfacing 未找到该会话.
        let observed: Awaited<ReturnType<typeof getConversation>>;
        try {
          observed = await getConversation(pending.conversationId);
        } catch (failure) {
          if (!(failure instanceof ApiError) || failure.status !== 404) throw failure;
          observed = await createConversation(pending.conversationId, pending.projectId);
        }
        const found = observed.messages.find((message) => message.id === pending.id);
        if (found) {
          if (!pendingMatches(found, pending))
            throw new ApiError(
              '该消息编号已被不同内容占用，原草稿已保留，请导出后核对。',
              409,
              'MESSAGE_CONFLICT',
            );
          apply([observed]);
          // The message landed but its reply may still be generating
          // server-side (this client disconnected / reloaded mid-run;
          // disconnect no longer cancels). Poll until the reply is
          // persisted or the run ends, instead of showing a dead end.
          const answered = (conv: typeof observed) => {
            const index = conv.messages.findIndex((message) => message.id === pending.id);
            return (
              index >= 0 &&
              conv.messages.slice(index + 1).some((message) => message.role === 'assistant')
            );
          };
          if (!answered(observed)) {
            for (;;) {
              if (controller.signal.aborted) break;
              const status = await generationStatus(pending.conversationId).catch(() => null);
              if (!status?.active) {
                observed = await getConversation(pending.conversationId);
                break;
              }
              await new Promise((resolve) => setTimeout(resolve, 2000));
              observed = await getConversation(pending.conversationId);
              apply([observed]);
              if (answered(observed)) break;
            }
          }
          // Settled: let the final apply drop the outbox entry.
          inflight.current.delete(pending.id);
          apply([observed]);
          return;
        }
        // Server persists the user message before generating and
        // sends it back as the first 'saved' SSE event: apply it
        // immediately so the bubble stops showing 发送中… while the
        // AI is already working. The outbox entry stays (inflight)
        // as the working signal until the stream settles.
        const stream = streamHandlers(pending.conversationId, controller.signal, (saved) =>
          apply([saved]),
        );
        let result;
        try {
          result = await appendMessageStream(
            pending.conversationId,
            {
              id: pending.id,
              text: pending.text,
              ...(pending.attachments?.length ? { attachments: pending.attachments } : {}),
              ...(pending.model ? { model: pending.model } : {}),
              ...(pending.permissionMode !== undefined
                ? { permissionMode: pending.permissionMode }
                : {}),
              ...(pending.reasoningEffort !== undefined
                ? { reasoningEffort: pending.reasoningEffort }
                : {}),
              ...(pending.fastMode ? { fastMode: true } : {}),
            },
            stream.handlers,
          );
        } catch (failure) {
          stream.smoother.cancel();
          throw failure;
        }
        await stream.smoother.finish();
        // Settled: let this apply drop the outbox entry (see apply).
        inflight.current.delete(pending.id);
        apply([result.conversation]);
        recordUsage(pending.conversationId, result);
        if (result.modelError && !result.stopped && alive.current)
          context.current.notify(`模型调用失败：${result.modelError.message}`);
        else if (result.stopped && alive.current) context.current.notify('已停止生成。');
      } catch (failure) {
        const stopped =
          controller.signal.aborted ||
          (failure instanceof ApiError && failure.code === 'MODEL_STREAM_STOPPED');
        if (stopped) {
          // Fallback path (grace-period fetch abort): the server is
          // cancelling upstream and persisting the stopped reply;
          // poll until that reply lands after this user message
          // instead of mistaking an older assistant reply for it or
          // leaving a failed outbox entry behind.
          for (let attempt = 0; attempt < 20; attempt += 1) {
            try {
              const observed = await getConversation(pending.conversationId);
              const userIndex = observed.messages.findIndex((message) => message.id === pending.id);
              const answered =
                userIndex >= 0 &&
                observed.messages
                  .slice(userIndex + 1)
                  .some((message) => message.role === 'assistant');
              if (answered) {
                inflight.current.delete(pending.id);
                apply([observed]);
                if (alive.current) context.current.notify('已停止生成。');
                return;
              }
              const status = await generationStatus(pending.conversationId).catch(() => null);
              if (status && !status.active) break;
            } catch {}
            await new Promise((resolve) => setTimeout(resolve, 500));
          }
        }
        const unknown =
          !stopped &&
          (!(failure instanceof ApiError) || failure.status === 0 || failure.status >= 500);
        const items = outboxRef.current.map((item) =>
          item.id === pending.id
            ? {
                ...item,
                status: 'failed' as const,
                error: stopped ? '已停止生成。' : (failure as Error).message,
                outcomeUnknown: unknown,
              }
            : item,
        );
        try {
          remember(items);
        } catch (storageFailure) {
          if (alive.current) setError(`待发送记录写入失败：${(storageFailure as Error).message}`);
        }
        if (alive.current) {
          update((current) => mergeConversations(current, [], items));
          context.current.notify(
            stopped
              ? '已停止生成。'
              : unknown
                ? '发送结果待核对，原消息已保留；请使用核对并重试。'
                : '发送失败，原消息已保留，可核对并重试。',
          );
        }
      } finally {
        inflight.current.delete(pending.id);
        streamControllers.current.delete(pending.id);
        // A follow-up send may already own the streaming slot for
        // this conversation (append-after-finish fallback); only
        // clear it when no other run is registered.
        const stillRunning = [...streamControllers.current.values()].some(
          (entry) => entry.conversationId === pending.conversationId,
        );
        if (alive.current && !stillRunning)
          setStreaming((current) => {
            const next = { ...current };
            delete next[pending.conversationId];
            return next;
          });
      }
    },
    [apply, remember, update, streamHandlers, recordUsage],
  );

  // Approval cards: one decision per approvalId; repeat clicks while a
  // decision is in flight (or after it landed) are ignored. A 404 from
  // the server means it already expired/was handled — say so on the card.
  const decideApproval = useCallback(
    async (conversationId: string, approvalId: string, decision: 'approve' | 'deny') => {
      if (decidedApprovals.current.has(approvalId)) return;
      decidedApprovals.current.add(approvalId);
      setStreaming((current) => {
        const prior = current[conversationId];
        if (!prior) return current;
        return {
          ...current,
          [conversationId]: {
            ...prior,
            approvals: prior.approvals.map((item) =>
              item.approvalId === approvalId ? { ...item, deciding: true, error: undefined } : item,
            ),
          },
        };
      });
      try {
        await decideToolApprovalRequest(approvalId, decision);
        if (!alive.current) return;
        setStreaming((current) => {
          const prior = current[conversationId];
          if (!prior) return current;
          return {
            ...current,
            [conversationId]: {
              ...prior,
              approvals: prior.approvals.map((item) =>
                item.approvalId === approvalId ? { ...item, deciding: false, decision } : item,
              ),
            },
          };
        });
      } catch (failure) {
        if (!alive.current) return;
        const expired = failure instanceof ApiError && failure.status === 404;
        if (!expired) decidedApprovals.current.delete(approvalId);
        const message = expired
          ? '该审批已超时或已处理，未执行。'
          : `审批提交失败：${(failure as Error).message}`;
        setStreaming((current) => {
          const prior = current[conversationId];
          if (!prior) return current;
          return {
            ...current,
            [conversationId]: {
              ...prior,
              approvals: prior.approvals.map((item) =>
                item.approvalId === approvalId
                  ? { ...item, deciding: false, error: message }
                  : item,
              ),
            },
          };
        });
      }
    },
    [],
  );

  const stopStreaming = useCallback((conversationId: string) => {
    // True cancel: the stop endpoint aborts the server run, which
    // destroys the upstream/gateway connection and persists the
    // stopped reply, then closes this stream with a final event.
    // Keep the stream open to receive that settlement instead of
    // cutting the UI instantly while the gateway kept running.
    // Only if the stream has not settled after a grace period do
    // we abort the fetch locally (deliver then polls for the
    // persisted stopped reply).
    void stopGeneration(conversationId).catch(() => {});
    const entries = [...streamControllers.current.entries()].filter(
      ([, entry]) => entry.conversationId === conversationId,
    );
    if (!entries.length) return;
    setTimeout(() => {
      for (const [id, entry] of entries)
        if (streamControllers.current.get(id) === entry) entry.controller.abort();
    }, 4_000);
  }, []);

  const send = useCallback(
    async (
      project: Project,
      conversation: Conversation,
      text: string,
      attachments: import('./domain/types').MessageAttachment[],
      model?: string,
      permissionMode?: PermissionMode,
      reasoningEffort?: ReasoningEffort,
      fastMode?: boolean,
    ) => {
      if (project.kind !== 'project' && project.kind !== 'root') {
        context.current.notify('旧版记录只读，可在设置中迁移后继续发送。');
        return false;
      }
      if (!context.current.ready || conversation.storage !== 'server') {
        context.current.notify('请连接会话服务后发送；旧版浏览器对话可先迁移。');
        return false;
      }
      if (outboxRef.current.some((item) => item.conversationId === conversation.id)) {
        context.current.notify('请先核对这段对话的待发送消息，再发送下一条。');
        return false;
      }
      const pending: PendingMessage = {
        id: uid('message'),
        projectId: project.id,
        conversationId: conversation.id,
        text,
        attachments,
        ...(model ? { model } : {}),
        ...(permissionMode !== undefined ? { permissionMode } : {}),
        ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
        ...(fastMode ? { fastMode: true } : {}),
        createdAt: new Date().toISOString(),
        status: 'sending',
      };
      try {
        remember([...outboxRef.current, pending]);
      } catch (failure) {
        context.current.notify(`草稿尚未备份，未发送：${(failure as Error).message}`);
        return false;
      }
      update((current) => mergeConversations(current, [], outboxRef.current));
      void deliver(pending);
      return true;
    },
    [deliver, remember, update],
  );

  // Mid-generation append (纠偏): saved + queued server-side into the
  // live run; the model sees it next round, or it auto-runs as the
  // next turn. Returns false (draft kept by caller) when generation
  // already ended, so nothing is lost or duplicated.
  const appendDuring = useCallback(
    async (
      conversation: Conversation,
      text: string,
      attachments: import('./domain/types').MessageAttachment[],
      model?: string,
      permissionMode?: PermissionMode,
      reasoningEffort?: ReasoningEffort,
      fastMode?: boolean,
    ) => {
      try {
        const result = await appendDuringGeneration(conversation.id, {
          id: uid('message'),
          text,
          ...(attachments.length ? { attachments } : {}),
          ...(model ? { model } : {}),
          ...(permissionMode !== undefined ? { permissionMode } : {}),
          ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
          ...(fastMode ? { fastMode: true } : {}),
        });
        apply([result.conversation]);
        context.current.notify(result.note ?? '已追加：模型会在下一轮看到你的纠偏。');
        return true;
      } catch (failure) {
        if (failure instanceof ApiError && failure.code === 'NO_ACTIVE_GENERATION') {
          // Generation ended between the UI state and this request:
          // nothing was saved server-side. Signal the caller to send
          // it as a normal next message instead of stranding the
          // draft (the reported 追加异常).
          context.current.notify('生成刚结束，追加已自动转为下一条发送。');
          return 'ended' as const;
        }
        context.current.notify(`追加失败，内容还在输入框里：${(failure as Error).message}`);
        return false;
      }
    },
    [apply],
  );

  const retry = useCallback(
    (id: string) => {
      const pending = outboxRef.current.find((item) => item.id === id);
      if (!pending || inflight.current.has(id)) return;
      const next = { ...pending, status: 'sending' as const, error: undefined };
      try {
        remember(outboxRef.current.map((item) => (item.id === id ? next : item)));
      } catch (failure) {
        context.current.notify((failure as Error).message);
        return;
      }
      update((current) => mergeConversations(current, [], outboxRef.current));
      void deliver(next);
    },
    [deliver, remember, update],
  );

  // Retry/regenerate an existing assistant reply: streams a new
  // version under the original user message. No outbox entry, no new
  // user message; the old version stays switchable via <1/2>.
  const regenerate = useCallback(
    async (
      conversationId: string,
      messageId: string,
      model?: string,
      permissionMode?: PermissionMode,
      reasoningEffort?: ReasoningEffort,
      fastMode?: boolean,
    ) => {
      const key = `regen:${messageId}`;
      if (inflight.current.has(key)) return;
      inflight.current.add(key);
      const controller = new AbortController();
      streamControllers.current.set(key, { controller, conversationId });
      if (alive.current) {
        setRegenerating((current) => new Set(current).add(conversationId));
        setStreaming((current) => ({
          ...current,
          [conversationId]: { ...emptyStreaming(), regeneratingMessageId: messageId },
        }));
      }
      try {
        const stream = streamHandlers(conversationId, controller.signal);
        let result;
        try {
          result = await regenerateMessageStream(
            conversationId,
            messageId,
            {
              ...(model ? { model } : {}),
              ...(permissionMode !== undefined ? { permissionMode } : {}),
              ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
              ...(fastMode ? { fastMode: true } : {}),
            },
            stream.handlers,
          );
        } catch (failure) {
          stream.smoother.cancel();
          throw failure;
        }
        await stream.smoother.finish();
        apply([result.conversation]);
        recordUsage(conversationId, result);
        if (result.modelError && !result.stopped && alive.current)
          context.current.notify(`模型调用失败：${result.modelError.message}`);
        else if (result.stopped && alive.current) context.current.notify('已停止生成。');
      } catch (failure) {
        const stopped =
          controller.signal.aborted ||
          (failure instanceof ApiError && failure.code === 'MODEL_STREAM_STOPPED');
        if (stopped) {
          try {
            apply([await getConversation(conversationId)]);
          } catch {}
          if (alive.current) context.current.notify('已停止生成。');
        } else if (alive.current) {
          // 3.4.9: a local-update install restarts the service
          // mid-stream; the stream dies but the run may have
          // landed (or the wake turn is coming). Refetch instead
          // of leaving the old version + old 耗时 on screen.
          for (let attempt = 0; attempt < 3; attempt += 1) {
            try {
              apply([await getConversation(conversationId)]);
              break;
            } catch {
              await new Promise((resolve) => setTimeout(resolve, 3000));
            }
          }
          context.current.notify(`重新生成连接中断：${(failure as Error).message}（已刷新会话状态）`);
        }
      } finally {
        inflight.current.delete(key);
        streamControllers.current.delete(key);
        if (alive.current) {
          setRegenerating((current) => {
            const next = new Set(current);
            next.delete(conversationId);
            return next;
          });
          setStreaming((current) => {
            const next = { ...current };
            delete next[conversationId];
            return next;
          });
        }
      }
    },
    [apply, streamHandlers, recordUsage],
  );

  const selectVersion = useCallback(
    async (conversationId: string, messageId: string, index: number) => {
      try {
        apply([await selectMessageVersionRequest(conversationId, messageId, index)]);
      } catch (failure) {
        if (alive.current) context.current.notify(`切换版本失败：${(failure as Error).message}`);
      }
    },
    [apply],
  );

  // Long-press 分支: fork at this user message (branch keeps only up
  // to it, original untouched) and switch into the branch.
  const branchAtMessage = useCallback(
    async (conversationId: string, messageId: string) => {
      try {
        const conversation = await branchAtMessageRequest(conversationId, messageId);
        apply([conversation]);
        update((current) => ({
          ...current,
          activeProjectId: conversation.projectId,
          activeConversationId: conversation.id,
          projects: current.projects.map((project) =>
            project.id === conversation.projectId
              ? { ...project, lastConversationId: conversation.id }
              : project,
          ),
        }));
        context.current.notify('已从这条消息分支，分支只保留到这条为止。');
        return true;
      } catch (failure) {
        if (alive.current) context.current.notify(`分支失败：${(failure as Error).message}`);
        return false;
      }
    },
    [apply, update],
  );

  // Long-press 删除: roll back to the previous turn. The truncated
  // server copy is authoritative so deleted messages cannot be
  // resurrected by the merge overlap protection.
  const rollbackMessage = useCallback(
    async (conversationId: string, messageId: string) => {
      try {
        const conversation = await rollbackMessageRequest(conversationId, messageId);
        apply([conversation], undefined, new Set([conversationId]));
        context.current.notify('已回退到上一轮对话。');
        return true;
      } catch (failure) {
        if (alive.current) context.current.notify(`删除失败：${(failure as Error).message}`);
        return false;
      }
    },
    [apply],
  );

  // Long-press 编辑 (sent from the composer): rewrite the user
  // message, truncate after its reply, stream the new reply as a
  // version. Mirrors regenerate's streaming bookkeeping.
  const editMessage = useCallback(
    async (
      conversationId: string,
      messageId: string,
      text: string,
      attachments: import('./domain/types').MessageAttachment[],
      model?: string,
      permissionMode?: PermissionMode,
      reasoningEffort?: ReasoningEffort,
      fastMode?: boolean,
    ) => {
      const key = `edit:${messageId}`;
      if (inflight.current.has(key)) return false;
      inflight.current.add(key);
      const controller = new AbortController();
      streamControllers.current.set(key, { controller, conversationId });
      // Cover in place like a rewrite: find the reply row under the
      // anchor so the stream renders over it (old reply disappears
      // immediately), and show the edited user text right away.
      const known = context.current.state.projects
        .flatMap((project) => project.conversations)
        .find((chat) => chat.id === conversationId);
      const anchorIndex = known?.messages.findIndex((message) => message.id === messageId) ?? -1;
      const reply = anchorIndex >= 0 ? known?.messages[anchorIndex + 1] : undefined;
      const replyId =
        reply && reply.role === 'assistant' && reply.kind !== 'receipt' ? reply.id : undefined;
      if (alive.current) {
        setRegenerating((current) => new Set(current).add(conversationId));
        setStreaming((current) => ({
          ...current,
          [conversationId]: {
            ...emptyStreaming(),
            ...(replyId ? { regeneratingMessageId: replyId } : {}),
            editingMessageId: messageId,
            editingText: text,
            editingAttachments: attachments,
          },
        }));
      }
      try {
        const stream = streamHandlers(conversationId, controller.signal);
        let result;
        try {
          result = await editMessageStream(
            conversationId,
            messageId,
            {
              text,
              attachments,
              ...(model ? { model } : {}),
              ...(permissionMode !== undefined ? { permissionMode } : {}),
              ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
              ...(fastMode ? { fastMode: true } : {}),
            },
            stream.handlers,
          );
        } catch (failure) {
          stream.smoother.cancel();
          throw failure;
        }
        await stream.smoother.finish();
        apply(
          [result.conversation, ...(result.backupConversation ? [result.backupConversation] : [])],
          undefined,
          new Set([conversationId]),
        );
        recordUsage(conversationId, result);
        if (result.backupConversation && alive.current)
          context.current.notify('编辑前的后续对话已保留在「编辑前」分支会话里。');
        if (result.modelError && !result.stopped && alive.current)
          context.current.notify(`模型调用失败：${result.modelError.message}`);
        else if (result.stopped && alive.current) context.current.notify('已停止生成。');
        return true;
      } catch (failure) {
        const stopped =
          controller.signal.aborted ||
          (failure instanceof ApiError && failure.code === 'MODEL_STREAM_STOPPED');
        if (stopped) {
          try {
            apply([await getConversation(conversationId)], undefined, new Set([conversationId]));
          } catch {}
          if (alive.current) context.current.notify('已停止生成。');
          return true;
        }
        if (alive.current) {
          for (let attempt = 0; attempt < 3; attempt += 1) {
            try {
              apply([await getConversation(conversationId)], undefined, new Set([conversationId]));
              break;
            } catch {
              await new Promise((resolve) => setTimeout(resolve, 3000));
            }
          }
          context.current.notify(`编辑连接中断：${(failure as Error).message}（已刷新会话状态）`);
        }
        return false;
      } finally {
        inflight.current.delete(key);
        streamControllers.current.delete(key);
        if (alive.current) {
          setRegenerating((current) => {
            const next = new Set(current);
            next.delete(conversationId);
            return next;
          });
          setStreaming((current) => {
            const next = { ...current };
            delete next[conversationId];
            return next;
          });
        }
      }
    },
    [apply, streamHandlers, recordUsage],
  );

  const migrate = useCallback(async () => {
    if (migrating.current) return false;
    const { legacyArchive: archive, runtime: snapshot } = context.current;
    if (!archive || !snapshot) {
      context.current.notify('请先连接服务，再迁移旧对话。');
      return false;
    }
    migrating.current = true;
    setMigrationBusy(true);
    try {
      if (archive.attempt && archive.attempt.rootDirectory !== snapshot.rootDirectory)
        throw new Error('已有迁移操作属于另一工作根目录，原记录已保留，请核对根目录。');
      const attempt = archive.attempt ?? {
        rootDirectory: snapshot.rootDirectory,
        payload: buildLegacyImport(archive, snapshot),
      };
      const saved = { ...archive, attempt };
      // Freeze IDs and project mapping before the request; a lost response reuses this payload.
      context.current.saveLegacyArchive(saved);
      const conversations = await importConversations(attempt.payload);
      apply(conversations);
      context.current.saveLegacyArchive({ ...saved, completedRoot: snapshot.rootDirectory });
      const current = context.current.state;
      const target =
        conversations.find(
          (conversation) => conversation.source?.legacyProjectId === current.activeProjectId,
        ) ?? conversations[0];
      if (target)
        update((state) => ({
          ...state,
          activeProjectId: target.projectId,
          activeConversationId: target.id,
        }));
      context.current.notify(
        `已迁移 ${conversations.length} 段旧对话；原始浏览器备份保留，未创建目录。`,
      );
      return true;
    } catch (failure) {
      context.current.notify(
        `迁移未确认：${(failure as Error).message} 原始备份与迁移编号已保留。`,
      );
      return false;
    } finally {
      migrating.current = false;
      if (alive.current) setMigrationBusy(false);
    }
  }, [apply, update]);

  const legacyCount = legacyArchive ? legacyEntries(JSON.parse(legacyArchive.original)).length : 0;
  return {
    ready,
    loading,
    error,
    outbox,
    createBusy,
    migrationBusy,
    refresh,
    ensureProject,
    createInProject,
    renameChat,
    pinChat,
    branchChat,
    deleteChat,
    forgetProject,
    applyServerConversations: apply,
    send,
    appendDuring,
    retry,
    regenerate,
    regenerating,
    selectVersion,
    branchAtMessage,
    rollbackMessage,
    editMessage,
    streaming,
    wakeActive,
    subagentLinks,
    usageStats,
    stopStreaming,
    decideApproval,
    migrate,
    legacyCount,
    migrationComplete: !!runtime && legacyArchive?.completedRoot === runtime.rootDirectory,
  };
}

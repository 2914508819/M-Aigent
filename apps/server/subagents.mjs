import { mkdir, readFile, rename, writeFile, chmod, rm } from 'node:fs/promises';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { AppError } from './errors.mjs';

// Two mechanisms, split 3.7.2 (user spec — not a rename):
//
// - kind 'ephemeral' （子代理， default): a one-shot task. It runs in
//   a throwaway conversation, hands its result back, and is then
//   DISCARDED — record removed, conversation deleted. It never
//   piles into the conversation list, the picker, or the topology
//   as a finished node; it is visible only while running.
// - kind 'session' （子会话）: a long-lived child conversation for
//   multi-round work. Record + conversation persist, subagent_send
//   resumes it round after round, it shows in the picker/topology
//   whether running or idle. At most 3 sessions run concurrently.
//
// Both inherit the parent's permission tier exactly, depth is
// capped at 1 (a child never spawns children), and overall running
// concurrency follows the tool-settings cap (default 3). A session
// left "running" by a shutdown is marked interrupted on the next
// boot, never silently resumed; an ephemeral left running is
// discarded on boot (its result can never hand off). Records from
// before the split have no kind: they were one-shot spawns under
// the old single mechanism, so terminal ones are discarded on
// boot instead of piling up forever.

const FILE = 'subagents.json';
const MAX_RECORDS = 100;
export const SUBAGENT_LIMITS = Object.freeze([1, 2, 3, 5]);
export const DEFAULT_SUBAGENT_LIMIT = 3;
export const SUBAGENT_KINDS = Object.freeze(['ephemeral', 'session']);
export const SESSION_CONCURRENCY_CAP = 3;
export const SUBAGENT_STATUSES = Object.freeze([
  'running',
  'completed',
  'failed',
  'stopped',
  'interrupted',
]);

const failure = (status, code, message) => new AppError(status, code, message);
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const clip = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');

async function persistPrivate(directory, value) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const target = path.join(directory, FILE);
  const tmp = `${target}.tmp-${randomBytes(6).toString('hex')}`;
  try {
    await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, target);
    await chmod(target, 0o600);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

export class SubagentManager {
  #directory;
  #runner;
  #getLimit;
  #onHandoff;
  #onTerminal;
  #onDiscard;
  #onError;
  #records = [];
  #live = new Map(); // id -> { controller, inbox: string[], promise }
  // Run promises tracked until handoff + discard settle (3.7.7).
  // #live is deleted before persist/handoff so status/concurrency
  // free up at terminal state, but closeAll must not mistake that
  // for "nothing in flight": on a slow phone the handoff append
  // was still running when shutdown closed the chat store under
  // it (CHAT_STORE_CLOSED, handoff lost, gate red on device while
  // desktop finished fast enough to stay green).
  #settling = new Set();
  #closing = false;
  #queue = Promise.resolve();
  #initialized = false;

  /**
   * runner(record, { signal, messages, onActivity }) runs one turn of
   * the child (messages = task first, then follow-ups from
   * subagent_send) and resolves { content, conversationId }.
   * onActivity() refreshes lastActivityAt in memory only (the runner
   * calls it from its event/text/reasoning callbacks, far too often
   * to persist each time; the value lands on disk with the existing
   * end-of-run persist). onHandoff(record) is called once per
   * finished run so the app can inject the result into the parent
   * conversation. onTerminal(record) is the task-end notification
   * hook (3.0.4): fired once per run that reaches completed /
   * failed (and once per record found interrupted on boot), never
   * for a user-initiated stop. It is fire-and-forget — a slow or
   * failing notification must never delay or break the handoff.
   */
  constructor({ dataDirectory, runner, getLimit, onHandoff, onTerminal, onDiscard, onError = console.error }) {
    this.#directory = dataDirectory;
    this.#runner = runner;
    this.#getLimit = getLimit ?? (async () => DEFAULT_SUBAGENT_LIMIT);
    this.#onHandoff = onHandoff ?? (async () => {});
    this.#onTerminal = onTerminal ?? (async () => {});
    this.#onDiscard = onDiscard ?? (async () => {});
    this.#onError = onError;
  }

  async initialize() {
    if (this.#initialized) return;
    this.#initialized = true;
    try {
      const parsed = JSON.parse(await readFile(path.join(this.#directory, FILE), 'utf8'));
      if (Array.isArray(parsed?.subagents))
        this.#records = parsed.subagents.filter(record).slice(-MAX_RECORDS);
    } catch (error) {
      if (error?.code !== 'ENOENT') this.#records = [];
    }
    let changed = false;
    const interruptedNow = [];
    const discardNow = [];
    for (const item of this.#records) {
      // Pre-split records (no kind) and ephemeral one-shots never
      // survive a boot: terminal ones are pile-up, running ones
      // can never hand off. Sessions persist; a running session
      // becomes interrupted (resumable via send, never auto-run).
      if (item.kind !== 'session') {
        discardNow.push(item);
        changed = true;
        continue;
      }
      if (item.status === 'running') {
        interruptedNow.push(item);
        item.status = 'interrupted';
        item.endedAt = item.endedAt ?? new Date().toISOString();
        item.lastActivityAt = item.lastActivityAt ?? item.endedAt;
        item.error = '服务重启，子会话运行被中断，未自动续跑。';
        changed = true;
      }
    }
    if (discardNow.length) {
      const gone = new Set(discardNow.map((item) => item.id));
      this.#records = this.#records.filter((item) => !gone.has(item.id));
    }
    if (changed) {
      await this.#persist().catch(() => {});
      for (const item of discardNow)
        await this.#onDiscard(this.#public(item)).catch((error) => this.#onError(error));
      // Only records interrupted by THIS boot notify; an old
      // interrupted record must not re-notify on every restart.
      for (const item of interruptedNow) this.#notifyTerminal(item);
    }
  }

  /** Fire-and-forget terminal hook; failures are swallowed here. */
  #notifyTerminal(item) {
    if (!['completed', 'failed', 'interrupted'].includes(item.status)) return;
    const snapshot = this.#public(item);
    void Promise.resolve()
      .then(() => this.#onTerminal(snapshot))
      .catch(() => {});
  }

  #serialize(task) {
    const next = this.#queue.then(task, task);
    this.#queue = next.catch(() => {});
    return next;
  }

  async #persist() {
    this.#records = this.#records.slice(-MAX_RECORDS);
    await persistPrivate(this.#directory, { subagents: this.#records });
  }

  #public(item) {
    const started = Date.parse(item.startedAt ?? '');
    const ended = item.endedAt ? Date.parse(item.endedAt) : Date.now();
    return {
      ...item,
      // Records written before 2.9.8 have no lastActivityAt; fall back
      // to the end (finished) or start (still running) so the status
      // page can always show an activity time.
      lastActivityAt: item.lastActivityAt ?? item.endedAt ?? item.startedAt ?? null,
      durationMs:
        Number.isFinite(started) && Number.isFinite(ended) ? Math.max(0, ended - started) : null,
    };
  }

  /** Refresh lastActivityAt in memory; persisted at end of run. */
  #touch(item) {
    item.lastActivityAt = new Date().toISOString();
  }

  list() {
    // Topology / picker / monitor / subagent_list show sessions
    // (running or idle) plus currently-running ephemeral
    // subagents. Finished one-shots are discarded at handoff, so
    // they cannot pile up here; the filter also hides any legacy
    // terminal record that has not been boot-cleaned yet.
    return [...this.#records]
      .reverse()
      .filter((item) => item.kind === 'session' || item.status === 'running')
      .map((item) => this.#public(item));
  }

  get(id) {
    const item = this.#records.find((entry) => entry.id === id);
    return item ? this.#public(item) : null;
  }

  #runningSessions() {
    return this.#records.filter(
      (item) => item.kind === 'session' && this.#live.has(item.id),
    ).length;
  }

  get runningCount() {
    return this.#live.size;
  }

  /** True when this conversation belongs to a subagent (depth guard). */
  isSubagentConversation(conversationId) {
    return this.#records.some((item) => item.conversationId === conversationId);
  }

  async spawn({
    task,
    label,
    kind = 'ephemeral',
    model,
    parentConversationId,
    projectId,
    permissionMode,
    reasoningEffort,
    fastMode,
    unattended,
  }) {
    if (this.#closing)
      throw failure(503, 'SUBAGENT_SHUTTING_DOWN', '服务正在关闭，不能再派子代理。');
    const text = typeof task === 'string' ? task.trim() : '';
    if (!text || text.length > 4000)
      throw failure(400, 'INVALID_SUBAGENT_TASK', '子代理任务说明应为 1–4000 字的自包含说明。');
    if (!SUBAGENT_KINDS.includes(kind))
      throw failure(400, 'INVALID_SUBAGENT_KIND', "kind 应为 'ephemeral'（一次性子代理）或 'session'（长期子会话）。");
    const limit = await this.#getLimit();
    const cap = SUBAGENT_LIMITS.includes(limit) ? limit : DEFAULT_SUBAGENT_LIMIT;
    if (this.#live.size >= cap)
      throw failure(
        409,
        'SUBAGENT_LIMIT_REACHED',
        `子代理并发已达上限（${cap} 个正在运行）。等一个完成或先停止一个再派活，不要堆积。`,
      );
    if (kind === 'session' && this.#runningSessions() >= SESSION_CONCURRENCY_CAP)
      throw failure(
        409,
        'SUBSESSION_LIMIT_REACHED',
        `子会话并发已达上限（${SESSION_CONCURRENCY_CAP} 个正在运行）。等一个子会话跑完一轮再开新的。`,
      );
    const now = new Date().toISOString();
    const item = {
      id: `subagent-${randomUUID()}`,
      label: clip(typeof label === 'string' && label.trim() ? label.trim() : text, 80),
      task: text,
      status: 'running',
      kind,
      parentConversationId,
      projectId,
      conversationId: null,
      model: typeof model === 'string' && model ? model : null,
      permissionMode,
      reasoningEffort:
        typeof reasoningEffort === 'string' && reasoningEffort ? reasoningEffort : null,
      fastMode: fastMode === true,
      unattended: unattended === true,
      result: null,
      error: null,
      startedAt: now,
      endedAt: null,
      lastActivityAt: now,
      runs: 0,
    };
    this.#records.push(item);
    await this.#serialize(() => this.#persist()).catch((error) => this.#onError(error));
    this.#start(item, [text]);
    return this.#public(item);
  }

  /** Append an instruction: queued into the live run, or a new turn. */
  async send(id, message) {
    if (this.#closing)
      throw failure(503, 'SUBAGENT_SHUTTING_DOWN', '服务正在关闭，不能再追加子会话。');
    const text = typeof message === 'string' ? message.trim() : '';
    if (!text || text.length > 4000)
      throw failure(400, 'INVALID_SUBAGENT_MESSAGE', '追加指令应为 1–4000 字。');
    const item = this.#records.find((entry) => entry.id === id);
    if (!item)
      throw failure(
        404,
        'SUBAGENT_NOT_FOUND',
        '未找到该子代理/子会话。一次性子代理跑完即丢弃、不能续跑；需要多轮续跑的长期任务请用 kind=session 开子会话。',
      );
    const live = this.#live.get(id);
    if (live) {
      live.inbox.push(text);
      this.#touch(item);
      return { ...this.#public(item), queued: true };
    }
    // Only sessions resume after a finished round; ephemeral
    // records are discarded at handoff, so reaching here with a
    // non-live ephemeral means a legacy record — refuse honestly.
    if (item.kind !== 'session')
      throw failure(
        409,
        'SUBAGENT_EPHEMERAL_DONE',
        '一次性子代理已结束并丢弃，不能续跑；长期任务请用 kind=session 开子会话。',
      );
    const limit = await this.#getLimit();
    const cap = SUBAGENT_LIMITS.includes(limit) ? limit : DEFAULT_SUBAGENT_LIMIT;
    if (this.#live.size >= cap || this.#runningSessions() >= SESSION_CONCURRENCY_CAP)
      throw failure(
        409,
        'SUBAGENT_LIMIT_REACHED',
        `并发已达上限（子会话最多 ${SESSION_CONCURRENCY_CAP} 个同时运行），稍后再追加。`,
      );
    item.status = 'running';
    item.endedAt = null;
    item.error = null;
    item.startedAt = new Date().toISOString();
    item.lastActivityAt = item.startedAt;
    await this.#serialize(() => this.#persist()).catch((error) => this.#onError(error));
    this.#start(item, [text]);
    return { ...this.#public(item), queued: false };
  }

  /** Stop a running child. Returns false when it was not running. */
  close(id) {
    const live = this.#live.get(id);
    if (!live) return false;
    live.controller.abort();
    return true;
  }

  #start(item, messages) {
    const controller = new AbortController();
    const live = { controller, inbox: [], promise: null };
    this.#live.set(item.id, live);
    live.promise = (async () => {
      let pending = messages;
      try {
        for (;;) {
          item.runs += 1;
          this.#touch(item);
          const outcome = await this.#runner(item, {
            signal: controller.signal,
            messages: pending,
            onActivity: () => this.#touch(item),
          });
          this.#touch(item);
          if (outcome?.conversationId) item.conversationId = outcome.conversationId;
          item.resultChars = typeof outcome?.content === 'string' ? outcome.content.length : 0;
          item.resultTruncated = item.resultChars > 20000;
          item.result = clip(outcome?.content ?? '', 20000) || null;
          if (controller.signal.aborted) throw stopped();
          if (!live.inbox.length) break;
          pending = live.inbox.splice(0);
        }
        item.status = 'completed';
        item.error = null;
      } catch (error) {
        if (controller.signal.aborted || error?.code === 'MODEL_STREAM_STOPPED') {
          item.status = 'stopped';
          item.error = '子代理已被停止。';
          if (typeof error?.partialContent === 'string' && error.partialContent.trim())
            item.resultChars = error.partialContent.length;
            item.resultTruncated = item.resultChars > 20000;
            item.result = clip(error.partialContent, 20000);
        } else {
          item.status = 'failed';
          item.error = clip(
            `${error?.code ? `${error.code}：` : ''}${error?.message ?? '子代理运行失败。'}`,
            1000,
          );
          if (typeof error?.partialContent === 'string' && error.partialContent.trim())
            item.resultChars = error.partialContent.length;
            item.resultTruncated = item.resultChars > 20000;
            item.result = clip(error.partialContent, 20000);
        }
        if (error?.conversationId) item.conversationId = error.conversationId;
      } finally {
        item.endedAt = new Date().toISOString();
        item.lastActivityAt = item.endedAt;
        this.#live.delete(item.id);
        await this.#serialize(() => this.#persist()).catch((error) => this.#onError(error));
        // Task-end notification (completed/failed only; a stop the
        // user pressed themselves does not notify). Not awaited:
        // bridge latency/failure never touches the handoff below.
        this.#notifyTerminal(item);
        // Handoff back to the parent conversation (completed, failed or
        // stopped — the parent hears about all three, honestly).
        await this.#onHandoff(this.#public(item)).catch((error) => this.#onError(error));
        // One-shot subagent: hand off, then throw everything away
        // — record and conversation. Sessions stay for send-resume.
        if (item.kind !== 'session') {
          this.#records = this.#records.filter((entry) => entry.id !== item.id);
          await this.#serialize(() => this.#persist()).catch((error) => this.#onError(error));
          await this.#onDiscard(this.#public(item)).catch((error) => this.#onError(error));
        }
      }
    })();
    live.promise.catch(() => {});
    this.#settling.add(live.promise);
    void live.promise.finally(() => this.#settling.delete(live.promise));
  }

  async closeAll() {
    // No new runs once closing: a spawn/send landing mid-shutdown
    // would hand off into a chat store that is about to close.
    this.#closing = true;
    for (const live of this.#live.values()) live.controller.abort();
    // Wait for handoff/discard too, not just the runner: #live
    // empties at terminal state, before onHandoff persists.
    while (this.#settling.size)
      await Promise.allSettled([...this.#settling]);
  }
}

const stopped = () => new AppError(499, 'MODEL_STREAM_STOPPED', '已停止生成。');

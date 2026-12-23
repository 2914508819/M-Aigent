import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from './errors.mjs';

// Task board (3.1.3): the 任务 tab's two cards.
//   任务 — tasks bound to one conversation. mode 'now' executes at
//     once (appended into the live generation when the conversation
//     is busy, otherwise woken immediately); mode 'queue' waits in
//     FIFO order until the conversation is idle and earlier queued
//     tasks for it have finished.
//   目标 — long-term project goals with a tracking list (title +
//     progress note, active/done), like the Muse 目标 page.
// Both persist in <dataDirectory>/task-board.json (atomic replace,
// 0600). Execution itself is injected by app.mjs (runner), which
// appends the task text as a user message and wakes the
// conversation; this module only owns records + queueing.

const MAX_TASKS = 200;
const MAX_GOALS = 200;
// 3.3.3 cleanup: finished tasks are history, not a growing pile.
// Keep the newest few per board for the 任务 tab to show, prune
// the rest automatically when a task finishes / on boot.
const KEEP_FINISHED = 20;
const FINISHED = ['done', 'failed', 'cancelled'];
const PUMP_INTERVAL_MS = 2_000;

function fail(code, message, status = 400) {
  throw new AppError(status, code, message);
}
function cleanText(value, label, max) {
  if (typeof value !== 'string' || !value.trim()) fail('INVALID_TASK_BOARD', `${label}不能为空。`);
  const text = value.trim();
  if (text.length > max) fail('INVALID_TASK_BOARD', `${label}不能超过 ${max} 字。`);
  return text;
}
function cleanOptionalText(value, label, max) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') fail('INVALID_TASK_BOARD', `${label}应为文本。`);
  const text = value.trim();
  if (text.length > max) fail('INVALID_TASK_BOARD', `${label}不能超过 ${max} 字。`);
  return text;
}
function cleanId(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > 200)
    fail('INVALID_TASK_BOARD', `${label}无效。`);
  return value.trim();
}

export class TaskBoard {
  constructor({ dataDirectory, runner, isBusy, onError = console.error }) {
    this.file = path.join(dataDirectory, 'task-board.json');
    this.runner = runner;
    this.isBusy = isBusy ?? (() => false);
    this.onError = onError;
    this.tasks = [];
    this.goals = [];
    this.running = new Set(); // task ids currently executing
    this.saveChain = Promise.resolve();
    this.timer = null;
  }

  async initialize() {
    try {
      const raw = JSON.parse(await readFile(this.file, 'utf8'));
      this.tasks = Array.isArray(raw.tasks) ? raw.tasks : [];
      this.goals = Array.isArray(raw.goals) ? raw.goals : [];
    } catch (error) {
      if (error?.code !== 'ENOENT') this.onError(error);
      this.tasks = [];
      this.goals = [];
    }
    // A task left 'running' by a restart never finished: put it back
    // in the queue. The runner appends with a deterministic message
    // id, so re-running does not duplicate the user message.
    let changed = false;
    for (const task of this.tasks) {
      if (task.status === 'running') {
        task.status = 'queued';
        task.startedAt = null;
        changed = true;
      }
    }
    if (this.pruneFinished()) changed = true;
    if (changed) await this.save();
    this.timer = setInterval(() => this.pump(), PUMP_INTERVAL_MS);
    this.timer.unref?.();
    this.pump();
  }

  close() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  save() {
    const snapshot = JSON.stringify({ tasks: this.tasks, goals: this.goals }, null, 2);
    this.saveChain = this.saveChain.then(async () => {
      await mkdir(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${randomUUID()}.tmp`;
      await writeFile(tmp, snapshot, { mode: 0o600 });
      await rename(tmp, this.file);
    });
    return this.saveChain;
  }

  list(projectId, conversationId) {
    return {
      tasks: this.tasks
        .filter((task) => task.conversationId === conversationId)
        .map((task) => ({ ...task })),
      goals: this.goals
        .filter((goal) => goal.projectId === projectId)
        .map((goal) => ({ ...goal })),
    };
  }

  async createTask({ projectId, conversationId, text, mode }) {
    const task = {
      id: randomUUID(),
      projectId: cleanId(projectId, '项目'),
      conversationId: cleanId(conversationId, '对话'),
      text: cleanText(text, '任务内容', 4000),
      mode: mode === 'now' ? 'now' : mode === 'queue' ? 'queue' : fail('INVALID_TASK_BOARD', '执行方式应为立即执行或排队执行。'),
      status: 'queued',
      error: null,
      createdAt: new Date().toISOString(),
      startedAt: null,
      endedAt: null,
    };
    this.tasks.push(task);
    // Keep history bounded: drop oldest finished tasks first.
    while (this.tasks.length > MAX_TASKS) {
      const index = this.tasks.findIndex((item) => ['done', 'failed', 'cancelled'].includes(item.status));
      if (index < 0) break;
      this.tasks.splice(index, 1);
    }
    await this.save();
    this.pump();
    return { ...task };
  }

  async runTaskNow(id) {
    const task = this.tasks.find((item) => item.id === id);
    if (!task) fail('TASK_NOT_FOUND', '任务不存在。', 404);
    if (task.status !== 'queued') fail('TASK_NOT_QUEUED', '只有排队中的任务可以立即执行。', 409);
    task.mode = 'now';
    await this.save();
    this.pump();
    return { ...task };
  }

  async cancelTask(id) {
    const task = this.tasks.find((item) => item.id === id);
    if (!task) fail('TASK_NOT_FOUND', '任务不存在。', 404);
    if (task.status !== 'queued') fail('TASK_NOT_QUEUED', '只有排队中的任务可以取消。', 409);
    task.status = 'cancelled';
    task.endedAt = new Date().toISOString();
    await this.save();
    return { ...task };
  }

  // Drop all but the newest KEEP_FINISHED finished tasks.
  // Returns true when something was removed.
  pruneFinished() {
    const finished = this.tasks.filter((task) => FINISHED.includes(task.status));
    if (finished.length <= KEEP_FINISHED) return false;
    const drop = new Set(finished.slice(0, finished.length - KEEP_FINISHED).map((t) => t.id));
    this.tasks = this.tasks.filter((task) => !drop.has(task.id));
    return true;
  }

  // 3.3.3: deleting a running task no longer 409s. The run itself
  // cannot be un-started (its message is already in the
  // conversation), so the delete is recorded and the record is
  // removed the moment execution ends — 完成后自动清理.
  async deleteTask(id) {
    const index = this.tasks.findIndex((item) => item.id === id);
    if (index < 0) fail('TASK_NOT_FOUND', '任务不存在。', 404);
    const task = this.tasks[index];
    if (task.status === 'running') {
      task.deleteRequested = true;
      await this.save();
      return { deleted: false, pendingDelete: true };
    }
    this.tasks.splice(index, 1);
    await this.save();
    return { deleted: true };
  }

  // One-click cleanup for the 任务 tab: remove every finished
  // task (optionally only one conversation's), never queued or
  // running ones.
  async clearFinished(conversationId) {
    const before = this.tasks.length;
    this.tasks = this.tasks.filter(
      (task) =>
        !FINISHED.includes(task.status) ||
        (conversationId !== undefined && task.conversationId !== conversationId),
    );
    const removed = before - this.tasks.length;
    if (removed) await this.save();
    return { removed };
  }

  async createGoal({ projectId, title, note }) {
    const goal = {
      id: randomUUID(),
      projectId: cleanId(projectId, '项目'),
      title: cleanText(title, '目标标题', 200),
      note: cleanOptionalText(note, '目标说明', 1000),
      status: 'active',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedAt: null,
    };
    this.goals.push(goal);
    while (this.goals.length > MAX_GOALS) {
      const index = this.goals.findIndex((item) => item.status === 'done');
      if (index < 0) break;
      this.goals.splice(index, 1);
    }
    await this.save();
    return { ...goal };
  }

  async updateGoal(id, patch) {
    const goal = this.goals.find((item) => item.id === id);
    if (!goal) fail('GOAL_NOT_FOUND', '目标不存在。', 404);
    if (patch.title !== undefined) goal.title = cleanText(patch.title, '目标标题', 200);
    if (patch.note !== undefined) goal.note = cleanOptionalText(patch.note, '目标说明', 1000);
    if (patch.status !== undefined) {
      if (patch.status !== 'active' && patch.status !== 'done')
        fail('INVALID_TASK_BOARD', '目标状态应为进行中或已完成。');
      goal.status = patch.status;
      goal.completedAt = patch.status === 'done' ? new Date().toISOString() : null;
    }
    goal.updatedAt = new Date().toISOString();
    await this.save();
    return { ...goal };
  }

  async deleteGoal(id) {
    const index = this.goals.findIndex((item) => item.id === id);
    if (index < 0) fail('GOAL_NOT_FOUND', '目标不存在。', 404);
    this.goals.splice(index, 1);
    await this.save();
    return { deleted: true };
  }

  // Start every task that may run now: 'now' tasks always (the runner
  // appends into a live generation), 'queue' tasks only when their
  // conversation is idle. One board task per conversation at a time,
  // FIFO within the conversation.
  pump() {
    const busyConversations = new Set(
      this.tasks.filter((task) => task.status === 'running').map((task) => task.conversationId),
    );
    for (const task of this.tasks) {
      if (task.status !== 'queued') continue;
      if (busyConversations.has(task.conversationId)) continue;
      if (task.mode === 'queue' && this.isBusy(task.conversationId)) continue;
      busyConversations.add(task.conversationId);
      void this.execute(task);
    }
  }

  async execute(task) {
    task.status = 'running';
    task.startedAt = new Date().toISOString();
    task.error = null;
    this.running.add(task.id);
    await this.save().catch((error) => this.onError(error));
    try {
      await this.runner(task);
      task.status = 'done';
    } catch (error) {
      task.status = 'failed';
      task.error = String(error?.message ?? '任务执行失败。').slice(0, 500);
    } finally {
      task.endedAt = new Date().toISOString();
      this.running.delete(task.id);
      // Delete-while-running (3.3.3): the record goes away now
      // that execution has ended, instead of lingering as done.
      if (task.deleteRequested) this.tasks = this.tasks.filter((item) => item.id !== task.id);
      this.pruneFinished();
      await this.save().catch((error) => this.onError(error));
      this.pump();
    }
  }
}

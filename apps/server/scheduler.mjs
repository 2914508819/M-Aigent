import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from './errors.mjs';

// Scheduled tasks: a lightweight in-process scheduler. Tasks persist in
// <dataDirectory>/scheduled-tasks.json (atomic replace, 0600). A timer
// ticks every second; due tasks run through the injected runner (app.mjs
// opens a fresh conversation and runs the agent loop unattended).
//
// Schedule shapes:
//   { type: 'cron', expression: '0 9 * * *' }   5-field cron, local time
//   { type: 'daily', time: '09:00' }            every day at HH:MM local
//   { type: 'interval', minutes: 60 }           every N minutes
//
// Missed runs (server was off at the due time): policy 'skip' (default)
// records a skipped run and moves on; 'run-once' runs once on startup.
// The same task never overlaps itself; at most maxConcurrent tasks run
// at once, extra due tasks wait for a free slot instead of piling up.

export const PERMISSION_MODES = ['read-only', 'workspace', 'full', 'auto-review', 'off'];
const MAX_TASKS = 100;
const MAX_RUNS = 500;
const MISSED_GRACE_MS = 90_000;

function fail(code, message, status = 400) {
  throw new AppError(status, code, message);
}

// ---- cron (5 fields: minute hour day-of-month month day-of-week) ----

const CRON_FIELDS = [
  { name: '分钟', min: 0, max: 59 },
  { name: '小时', min: 0, max: 23 },
  { name: '日', min: 1, max: 31 },
  { name: '月', min: 1, max: 12 },
  { name: '星期', min: 0, max: 7 },
];

export function parseCron(expression) {
  if (typeof expression !== 'string' || !expression.trim())
    fail('INVALID_CRON', 'cron 表达式不能为空，例如 0 9 * * * 表示每天 9 点。');
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5)
    fail('INVALID_CRON', 'cron 表达式需要 5 段：分钟 小时 日 月 星期，例如 0 9 * * *。');
  const fields = parts.map((part, index) => {
    const { name, min, max } = CRON_FIELDS[index];
    const values = new Set();
    for (const piece of part.split(',')) {
      const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(piece);
      if (!match) fail('INVALID_CRON', `cron 第 ${index + 1} 段（${name}）格式无效：${piece}。`);
      const step = match[2] === undefined ? 1 : Number(match[2]);
      if (!Number.isSafeInteger(step) || step < 1)
        fail('INVALID_CRON', `cron 第 ${index + 1} 段（${name}）步长无效：${piece}。`);
      let low;
      let high;
      if (match[1] === '*') {
        low = min;
        high = max;
      } else if (match[1].includes('-')) {
        [low, high] = match[1].split('-').map(Number);
      } else {
        low = Number(match[1]);
        high = match[2] === undefined ? low : max;
      }
      if (low < min || high > max || low > high)
        fail(
          'INVALID_CRON',
          `cron 第 ${index + 1} 段（${name}）超出范围 ${min}–${max}：${piece}。`,
        );
      for (let value = low; value <= high; value += step) values.add(value);
    }
    if (index === 4 && values.has(7)) {
      values.delete(7);
      values.add(0);
    }
    return { values, restricted: part !== '*' };
  });
  return fields;
}

function cronMatches(fields, date) {
  if (!fields[0].values.has(date.getMinutes())) return false;
  if (!fields[1].values.has(date.getHours())) return false;
  if (!fields[3].values.has(date.getMonth() + 1)) return false;
  const domOk = fields[2].values.has(date.getDate());
  const dowOk = fields[4].values.has(date.getDay());
  // Standard cron: when both day fields are restricted, either may match.
  if (fields[2].restricted && fields[4].restricted) return domOk || dowOk;
  return domOk && dowOk;
}

/** Next local time strictly after `from` matching the cron expression. */
export function nextCronTime(expression, from = new Date()) {
  const fields = parseCron(expression);
  const cursor = new Date(from.getTime());
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);
  // Five years of minutes covers Feb 29 cycles; impossible dates
  // (e.g. Feb 31) exhaust the scan and are reported, not looped forever.
  const limit = 5 * 366 * 24 * 60;
  for (let step = 0; step < limit; step += 1) {
    if (cronMatches(fields, cursor)) return new Date(cursor.getTime());
    cursor.setMinutes(cursor.getMinutes() + 1);
  }
  fail('INVALID_CRON', '该 cron 表达式在未来五年内没有可执行的时间，请检查日期。');
}

export function validateSchedule(schedule) {
  if (!schedule || typeof schedule !== 'object' || Array.isArray(schedule))
    fail('INVALID_SCHEDULE', 'schedule 请填写定时方式。');
  if (schedule.type === 'cron') {
    parseCron(schedule.expression);
    // Also prove a next time exists so impossible dates fail at save.
    nextCronTime(schedule.expression, new Date());
    return { type: 'cron', expression: schedule.expression.trim().replace(/\s+/g, ' ') };
  }
  if (schedule.type === 'daily') {
    const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(schedule.time ?? '');
    if (!match) fail('INVALID_SCHEDULE', '每天几点请填写 HH:MM，例如 09:00。');
    return { type: 'daily', time: schedule.time };
  }
  if (schedule.type === 'interval') {
    const minutes = schedule.minutes;
    if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 60 * 24 * 30)
      fail('INVALID_SCHEDULE', '间隔分钟请填写 1–43200 的整数。');
    return { type: 'interval', minutes };
  }
  fail('INVALID_SCHEDULE', 'schedule.type 仅接受 cron、daily 或 interval。');
}

/** Next run strictly after `from` for any schedule shape. */
export function nextRunTime(schedule, from = new Date(), anchor = null) {
  if (schedule.type === 'cron') return nextCronTime(schedule.expression, from);
  if (schedule.type === 'daily') {
    const [hour, minute] = schedule.time.split(':').map(Number);
    return nextCronTime(`${minute} ${hour} * * *`, from);
  }
  const stepMs = schedule.minutes * 60_000;
  const base = anchor instanceof Date && Number.isFinite(anchor.getTime()) ? anchor : from;
  if (base.getTime() > from.getTime()) return new Date(base.getTime());
  const elapsed = from.getTime() - base.getTime();
  return new Date(base.getTime() + (Math.floor(elapsed / stepMs) + 1) * stepMs);
}

export function scheduleLabel(schedule) {
  if (schedule.type === 'cron') return `cron ${schedule.expression}`;
  if (schedule.type === 'daily') return `每天 ${schedule.time}`;
  return `每 ${schedule.minutes} 分钟`;
}

function validateTaskInput(payload, { partial = false } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload))
    fail('INVALID_TASK', '定时任务请求体应为 JSON 对象。');
  const allowed = [
    'name',
    'prompt',
    'projectId',
    'model',
    'permissionMode',
    'enabled',
    'schedule',
    'missedPolicy',
  ];
  for (const key of Object.keys(payload))
    if (!allowed.includes(key)) fail('INVALID_TASK', `定时任务仅接受 ${allowed.join('、')} 字段。`);
  const out = {};
  const need = (key) => {
    if (!partial && payload[key] === undefined) fail('INVALID_TASK', `定时任务缺少 ${key} 字段。`);
    return payload[key] !== undefined;
  };
  if (need('name')) {
    if (typeof payload.name !== 'string' || !payload.name.trim() || payload.name.length > 80)
      fail('INVALID_TASK', '任务名称请填写 1–80 个字符。');
    out.name = payload.name.trim();
  }
  if (need('prompt')) {
    if (
      typeof payload.prompt !== 'string' ||
      !payload.prompt.trim() ||
      payload.prompt.length > 4000
    )
      fail('INVALID_TASK', '任务提示词请填写 1–4000 个字符。');
    out.prompt = payload.prompt;
  }
  if (payload.projectId !== undefined) {
    if (
      typeof payload.projectId !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(payload.projectId)
    )
      fail('INVALID_TASK', 'projectId 格式无效。');
    out.projectId = payload.projectId;
  }
  if (payload.model !== undefined) {
    if (
      payload.model !== null &&
      (typeof payload.model !== 'string' ||
        !payload.model ||
        payload.model.length > 512 ||
        /[\s#\u0000-\u001f\u007f]/.test(payload.model))
    )
      fail('INVALID_TASK', 'model 请使用不含空白的模型 ID 字符串，或 null 表示默认。');
    out.model = payload.model;
  }
  if (payload.permissionMode !== undefined) {
    if (!PERMISSION_MODES.includes(payload.permissionMode))
      fail('INVALID_TASK', 'permissionMode 不是有效的授权档位。');
    out.permissionMode = payload.permissionMode;
  }
  if (payload.enabled !== undefined) {
    if (typeof payload.enabled !== 'boolean') fail('INVALID_TASK', 'enabled 请使用布尔值。');
    out.enabled = payload.enabled;
  }
  if (need('schedule')) out.schedule = validateSchedule(payload.schedule);
  if (payload.missedPolicy !== undefined) {
    if (!['skip', 'run-once'].includes(payload.missedPolicy))
      fail('INVALID_TASK', "missedPolicy 仅接受 'skip' 或 'run-once'。");
    out.missedPolicy = payload.missedPolicy;
  }
  return out;
}

export class Scheduler {
  #file;
  #runner;
  #now;
  #tickMs;
  #maxConcurrent;
  #onError;
  #timer = null;
  #tasks = [];
  #runs = [];
  #running = new Map(); // taskId -> { runId, controller }
  #persistQueue = Promise.resolve();
  #started = false;

  constructor({
    dataDirectory,
    runner,
    now = () => new Date(),
    tickMs = 1000,
    maxConcurrent = 2,
    onError = console.error,
  }) {
    this.#file = path.join(dataDirectory, 'scheduled-tasks.json');
    this.#runner = runner;
    this.#now = now;
    this.#tickMs = tickMs;
    this.#maxConcurrent = maxConcurrent;
    this.#onError = onError;
  }

  async initialize() {
    try {
      const parsed = JSON.parse(await readFile(this.#file, 'utf8'));
      if (Array.isArray(parsed?.tasks)) this.#tasks = parsed.tasks;
      if (Array.isArray(parsed?.runs)) this.#runs = parsed.runs.slice(-MAX_RUNS);
    } catch (error) {
      if (error.code !== 'ENOENT') this.#onError(error);
    }
    const now = this.#now();
    for (const task of this.#tasks) {
      // A run left 'running' by a dead process never finished.
      for (const run of this.#runs)
        if (run.taskId === task.id && run.status === 'running') {
          run.status = 'failed';
          run.endedAt = now.toISOString();
          run.error = '服务重启时该次运行未结束，已标记失败。';
        }
      if (!task.enabled) continue;
      const due = task.nextRunAt ? new Date(task.nextRunAt) : null;
      if (!due || !Number.isFinite(due.getTime())) {
        task.nextRunAt = this.#computeNext(task, now).toISOString();
      } else if (now.getTime() - due.getTime() > MISSED_GRACE_MS) {
        // Missed while the server was off.
        task.nextRunAt = this.#computeNext(task, now).toISOString();
        if (task.missedPolicy === 'run-once' && this.#running.size < this.#maxConcurrent) {
          void this.#execute(task, 'missed').catch((error) => this.#onError(error));
        } else if (task.missedPolicy === 'run-once') {
          // No free slot at startup: stay due, the first tick runs it.
          task.nextRunAt = now.toISOString();
        } else {
          this.#recordRun(task, 'missed', 'skipped', {
            startedAt: due.toISOString(),
            endedAt: now.toISOString(),
            error: '错过执行时间（服务未运行），按策略跳过。',
          });
          task.lastStatus = 'skipped';
        }
      }
    }
    await this.#persist();
    this.#started = true;
    this.#timer = setInterval(() => {
      try {
        this.check();
      } catch (error) {
        this.#onError(error);
      }
    }, this.#tickMs);
    this.#timer.unref?.();
    this.check();
  }

  async close() {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    const pending = [...this.#running.values()];
    for (const { controller } of pending) controller.abort();
    await Promise.allSettled(pending.map(({ promise }) => promise).filter(Boolean));
    await this.#persistQueue;
  }

  #computeNext(task, from) {
    const anchor = task.schedule.type === 'interval' ? new Date(task.createdAt) : null;
    return nextRunTime(task.schedule, from, anchor);
  }

  #persist() {
    const snapshot = JSON.stringify(
      { schemaVersion: 1, tasks: this.#tasks, runs: this.#runs.slice(-MAX_RUNS) },
      null,
      2,
    );
    this.#persistQueue = this.#persistQueue.then(async () => {
      await mkdir(path.dirname(this.#file), { recursive: true, mode: 0o700 });
      const temporary = `${this.#file}.tmp-${randomUUID()}`;
      await writeFile(temporary, snapshot, { mode: 0o600 });
      await rename(temporary, this.#file);
    });
    return this.#persistQueue;
  }

  #recordRun(task, trigger, status, extra = {}) {
    const run = {
      id: `run-${randomUUID()}`,
      taskId: task.id,
      taskName: task.name,
      trigger,
      status,
      startedAt: extra.startedAt ?? this.#now().toISOString(),
      endedAt: extra.endedAt ?? null,
      conversationId: extra.conversationId ?? null,
      error: extra.error ?? null,
    };
    this.#runs.push(run);
    if (this.#runs.length > MAX_RUNS) this.#runs = this.#runs.slice(-MAX_RUNS);
    return run;
  }

  list() {
    return {
      tasks: this.#tasks.map((task) => ({
        ...task,
        scheduleLabel: scheduleLabel(task.schedule),
        running: this.#running.has(task.id),
      })),
      runs: [...this.#runs].reverse().slice(0, 100),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'local',
      maxConcurrent: this.#maxConcurrent,
      runningCount: this.#running.size,
    };
  }

  async create(payload) {
    if (this.#tasks.length >= MAX_TASKS) fail('TOO_MANY_TASKS', `定时任务最多 ${MAX_TASKS} 个。`);
    const input = validateTaskInput(payload);
    const now = this.#now();
    const task = {
      id: `task-${randomUUID()}`,
      name: input.name,
      prompt: input.prompt,
      projectId: input.projectId ?? 'root-workspace',
      model: input.model ?? null,
      // Default tier: workspace edits. Full access must be chosen
      // explicitly in the form (with its warning), never by default.
      permissionMode: input.permissionMode ?? 'workspace',
      enabled: input.enabled ?? true,
      schedule: input.schedule,
      missedPolicy: input.missedPolicy ?? 'skip',
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      lastRunAt: null,
      lastStatus: null,
      nextRunAt: null,
    };
    task.nextRunAt = task.enabled ? this.#computeNext(task, now).toISOString() : null;
    this.#tasks.push(task);
    await this.#persist();
    return this.list().tasks.find((item) => item.id === task.id);
  }

  #find(id) {
    const task = this.#tasks.find((item) => item.id === id);
    if (!task) fail('TASK_NOT_FOUND', '未找到该定时任务。', 404);
    return task;
  }

  async update(id, payload) {
    const task = this.#find(id);
    const input = validateTaskInput(payload, { partial: true });
    Object.assign(task, input);
    task.updatedAt = this.#now().toISOString();
    task.nextRunAt = task.enabled ? this.#computeNext(task, this.#now()).toISOString() : null;
    await this.#persist();
    return this.list().tasks.find((item) => item.id === task.id);
  }

  async remove(id) {
    const task = this.#find(id);
    if (this.#running.has(id)) fail('TASK_RUNNING', '该任务正在运行，结束后再删除。', 409);
    this.#tasks = this.#tasks.filter((item) => item.id !== task.id);
    await this.#persist();
    return { deleted: id };
  }

  /** Manual run. Rejects when the task is already running or slots are full. */
  async runNow(id) {
    // (see #execute for the tracked promise)
    const task = this.#find(id);
    if (this.#running.has(id)) fail('TASK_RUNNING', '该任务正在运行，不能重复启动。', 409);
    if (this.#running.size >= this.#maxConcurrent)
      fail(
        'SCHEDULER_BUSY',
        `同时运行的定时任务已达上限（${this.#maxConcurrent}），稍后再试。`,
        409,
      );
    const run = this.#execute(task, 'manual');
    // Manual runs report acceptance immediately; completion lands in runs.
    run.catch((error) => this.#onError(error));
    return { accepted: true, taskId: id };
  }

  /** One scheduler tick: start every due task that fits. */
  check() {
    if (!this.#started) return;
    const now = this.#now();
    for (const task of this.#tasks) {
      if (!task.enabled || !task.nextRunAt) continue;
      if (new Date(task.nextRunAt).getTime() > now.getTime()) continue;
      if (this.#running.has(task.id)) {
        // Same task never overlaps: this occurrence is skipped, recorded.
        this.#recordRun(task, 'schedule', 'skipped', {
          startedAt: task.nextRunAt,
          endedAt: now.toISOString(),
          error: '上一次运行尚未结束，本次跳过，避免重叠。',
        });
        task.lastStatus = 'skipped';
        task.nextRunAt = this.#computeNext(task, now).toISOString();
        void this.#persist().catch((error) => this.#onError(error));
        continue;
      }
      if (this.#running.size >= this.#maxConcurrent) continue; // wait for a slot
      task.nextRunAt = this.#computeNext(task, now).toISOString();
      void this.#execute(task, 'schedule').catch((error) => this.#onError(error));
    }
  }

  #execute(task, trigger) {
    const promise = this.#executeInner(task, trigger);
    const entry = this.#running.get(task.id);
    if (entry) entry.promise = promise;
    return promise;
  }

  async #executeInner(task, trigger) {
    const controller = new AbortController();
    const run = this.#recordRun(task, trigger, 'running');
    this.#running.set(task.id, { runId: run.id, controller });
    task.lastRunAt = run.startedAt;
    await this.#persist().catch((error) => this.#onError(error));
    try {
      const result = await this.#runner(task, {
        signal: controller.signal,
        trigger,
        runId: run.id,
      });
      run.status = 'succeeded';
      run.conversationId = result?.conversationId ?? null;
      run.error = null;
    } catch (error) {
      run.status = 'failed';
      run.conversationId = error?.conversationId ?? run.conversationId;
      run.error = String(error?.message ?? '运行失败。').slice(0, 500);
    } finally {
      run.endedAt = this.#now().toISOString();
      task.lastStatus = run.status;
      task.updatedAt = run.endedAt;
      this.#running.delete(task.id);
      await this.#persist().catch((error) => this.#onError(error));
      // A slot freed: due tasks waiting on concurrency can start now.
      this.check();
    }
    return run;
  }
}

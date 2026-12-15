import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Brain,
  CheckCircle2,
  Clock3,
  KeyRound,
  Laptop,
  ListTodo,
  Monitor,
  Pause,
  Play,
  Plus,
  Save,
  Server,
  ShieldCheck,
  Smartphone,
  Target,
  Check,
} from 'lucide-react';
import { Badge, Modal, Switch, Tabs } from '../components';
import { request } from '../runtime';
import {
  PERMISSION_LABEL,
  PERMISSION_OPTIONS,
  bridgeServiceAction,
  type BridgeServiceAction,
  type BridgeServiceStatus,
  type PermissionMode,
} from '../tools-runtime';
import type { StatusTab } from '../domain/types';
import { toolDisplayName } from '../tool-names';

// Real status page (no demo data), tabs 状态/任务/设备/记忆 (3.1.3):
// 状态 = subagent topology + in-flight generations + tool logs +
// permission tier, 任务 = current-conversation tasks （立即/排队） +
// project goals tracking + scheduled tasks, 设备 = this host + own
// bridge, 记忆 = the actual SYSTEM/SOUL/MEMORY.md files.

interface ToolLog {
  at?: string;
  tool?: string;
  kind?: string;
  status?: string;
  durationMs?: number;
  summary?: string;
  argumentsSummary?: string;
}
interface PersonaFile {
  scope: 'global' | 'project';
  kind: 'system' | 'soul' | 'memory';
  filename: string;
  label: string;
  path: string;
  content: string;
  bytes: number;
  updatedAt: string;
  injectable: boolean;
  hasDefault?: boolean;
  isDefault?: boolean;
}
type Schedule =
  | { type: 'cron'; expression: string }
  | { type: 'daily'; time: string }
  | { type: 'interval'; minutes: number };
interface ScheduledTask {
  id: string;
  name: string;
  prompt: string;
  projectId: string;
  model: string | null;
  permissionMode: PermissionMode;
  enabled: boolean;
  schedule: Schedule;
  scheduleLabel: string;
  missedPolicy: 'skip' | 'run-once';
  lastRunAt: string | null;
  lastStatus: string | null;
  nextRunAt: string | null;
  running: boolean;
}
interface ScheduledRun {
  id: string;
  taskId: string;
  taskName: string;
  trigger: string;
  status: string;
  startedAt: string;
  endedAt: string | null;
  conversationId: string | null;
  error: string | null;
}
interface SubagentRecord {
  id: string;
  label: string;
  task: string;
  status: string;
  parentConversationId: string;
  projectId: string;
  conversationId: string | null;
  model: string | null;
  permissionMode: PermissionMode;
  result: string | null;
  error: string | null;
  startedAt: string;
  endedAt: string | null;
  // Absent on records written before 2.9.8; fall back to endedAt /
  // startedAt when showing 上次活动.
  lastActivityAt?: string | null;
  durationMs: number | null;
  // Topology node labels (3.1.2), enriched by /api/status.
  parentConversationTitle?: string | null;
  conversationTitle?: string | null;
}
interface BoardTask {
  id: string;
  projectId: string;
  conversationId: string;
  text: string;
  mode: 'now' | 'queue';
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
}
interface BoardGoal {
  id: string;
  projectId: string;
  title: string;
  note: string;
  status: 'active' | 'done';
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}
interface StatusData {
  tasks: {
    active: {
      id: string;
      conversationId: string;
      model: string | null;
      startedAt: string;
      scheduledTask?: string;
    }[];
    logs: ToolLog[];
    scheduled: ScheduledTask[];
    scheduledRuns: ScheduledRun[];
    subagents?: SubagentRecord[];
    subagentLimit?: number;
    timezone: string;
    scheduledNote: string;
  };
  permissions: {
    permissionMode: PermissionMode;
    inferenceChannel: string;
    toolRoundLimit: number | null;
    toolsByKind: Record<string, { total: number; enabled: number }>;
    toolsTotal: number;
    toolsEnabled: number;
    ownBridge?: { baseUrl: string; configured: boolean; tokenConfigured: boolean };
  };
  device: {
    platform: string;
    arch: string;
    node: string;
    version: string;
    uptimeSeconds: number;
    rootDirectory: string;
    dataDirectory: string;
    ownBridge?: {
      configured: boolean;
      reachable: boolean;
      protocol: number | null;
      compatible?: boolean;
      hostPending?: boolean;
      baseUrl?: string;
      message?: string;
      capabilities?: string[];
    };
    service?: BridgeServiceStatus;
  };
}

const PERSONA_KINDS = [
  { kind: 'system', label: '系统提示词' },
  { kind: 'soul', label: '人设' },
  { kind: 'memory', label: '记忆' },
] as const;
const PERSONA_SCOPES = [
  { scope: 'global', label: '全局' },
  { scope: 'project', label: '项目' },
] as const;

const KIND_LABEL: Record<string, string> = {
  builtin: '内置工具',
  bridge: '自有桥工具',
  skill: '技能工具',
  mcp: 'MCP 工具',
};

function formatUptime(seconds: number) {
  if (seconds < 60) return `${seconds} 秒`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟`;
  return `${Math.floor(seconds / 3600)} 小时 ${Math.floor((seconds % 3600) / 60)} 分钟`;
}

// Subagent scheduling (2.9.8): elapsed as 分:秒 (时:分:秒 past an
// hour), last activity as x 秒/分钟前. A running child with no
// activity for over 2 minutes is 安静中 — possibly waiting on a slow
// model or tool, not declared failed.
const SUBAGENT_QUIET_MS = 2 * 60_000;
function formatDurationMs(ms: number | null | undefined) {
  if (ms == null || !Number.isFinite(ms)) return null;
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const seconds = String(totalSeconds % 60).padStart(2, '0');
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const hours = Math.floor(totalSeconds / 3600);
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}`
    : `${minutes}:${seconds}`;
}
function formatAgo(fromMs: number, nowMs: number) {
  const seconds = Math.max(0, Math.floor((nowMs - fromMs) / 1000));
  if (seconds < 60) return `${seconds} 秒前`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`;
  return `${Math.floor(seconds / 3600)} 小时前`;
}

const RUN_STATUS_LABEL: Record<string, string> = {
  running: '运行中',
  succeeded: '成功',
  failed: '失败',
  skipped: '已跳过',
};
const SUBAGENT_STATUS_LABEL: Record<string, string> = {
  running: '运行中',
  completed: '已完成',
  failed: '失败',
  stopped: '已停止',
  interrupted: '已中断',
};
const SUBAGENT_STATUS_COLOR: Record<string, string> = {
  running: '#8b5cf6',
  completed: '#22c55e',
  failed: '#ef4444',
  stopped: '#94a3b8',
  interrupted: '#f59e0b',
};
const BOARD_TASK_STATUS_LABEL: Record<BoardTask['status'], string> = {
  queued: '排队中',
  running: '执行中',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消',
};
const TRIGGER_LABEL: Record<string, string> = {
  schedule: '定时',
  manual: '手动',
  missed: '错过补跑',
};

export function StatusPage({
  notify,
  activeTab: tab,
  onTabChange: setTab,
  projectId,
  conversationId = '',
  conversationTitle = '',
  projects = [],
  onOpenSettings,
  onOpenConversation,
}: {
  notify: (text: string) => void;
  activeTab: StatusTab;
  onTabChange: (tab: StatusTab) => void;
  projectId: string;
  conversationId?: string;
  conversationTitle?: string;
  projects?: { id: string; name: string }[];
  onOpenSettings: () => void;
  onOpenConversation?: (projectId: string, conversationId: string) => void;
}) {
  const [data, setData] = useState<StatusData | null>(null);
  const [error, setError] = useState('');
  const [files, setFiles] = useState<PersonaFile[]>([]);
  const [selected, setSelected] = useState('global:soul');
  const [draft, setDraft] = useState('');
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmRestore, setConfirmRestore] = useState(false);
  const [taskForm, setTaskForm] = useState<null | {
    id: string | null;
    name: string;
    prompt: string;
    projectId: string;
    model: string;
    permissionMode: PermissionMode;
    enabled: boolean;
    scheduleType: Schedule['type'];
    time: string;
    expression: string;
    minutes: string;
    missedPolicy: 'skip' | 'run-once';
  }>(null);
  const [taskBusy, setTaskBusy] = useState(false);
  const [confirmDeleteTask, setConfirmDeleteTask] = useState('');
  const [bridgeBusy, setBridgeBusy] = useState('');
  const [confirmBridgeStop, setConfirmBridgeStop] = useState(false);
  const [selectedSubagentId, setSelectedSubagentId] = useState('');
  const [board, setBoard] = useState<{ tasks: BoardTask[]; goals: BoardGoal[] }>({
    tasks: [],
    goals: [],
  });
  const [boardBusy, setBoardBusy] = useState(false);
  const [newTaskText, setNewTaskText] = useState('');
  const [newTaskMode, setNewTaskMode] = useState<'now' | 'queue'>('now');
  const [goalForm, setGoalForm] = useState<null | { id: string | null; title: string; note: string }>(
    null,
  );
  const [confirmDeleteGoal, setConfirmDeleteGoal] = useState('');
  async function runBridgeAction(action: BridgeServiceAction) {
    if (bridgeBusy) return;
    setBridgeBusy(action);
    try {
      const result = await bridgeServiceAction(action);
      notify(result.message || (result.ok ? '桥操作完成。' : '桥操作未完成。'));
      setConfirmBridgeStop(false);
      await load();
    } catch (failure) {
      notify(failure instanceof Error ? failure.message : '桥操作失败。');
    } finally {
      setBridgeBusy('');
    }
  }

  const loadBoard = useCallback(async () => {
    try {
      const result = await request<{ tasks: BoardTask[]; goals: BoardGoal[] }>(
        `/api/task-board?projectId=${encodeURIComponent(projectId)}&conversationId=${encodeURIComponent(conversationId)}`,
      );
      setBoard(result);
    } catch {
      // Board is one tab; a failure there must not blank the page.
    }
  }, [projectId, conversationId]);

  const load = useCallback(async () => {
    try {
      const [status, persona] = await Promise.all([
        request<StatusData>(`/api/status?projectId=${encodeURIComponent(projectId)}`),
        request<{ files: PersonaFile[] }>(
          `/api/persona-memory?projectId=${encodeURIComponent(projectId)}`,
        ),
      ]);
      setData(status);
      setFiles(persona.files);
      void loadBoard();
      setError('');
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : '状态加载失败。');
    }
  }, [projectId, loadBoard]);

  useEffect(() => {
    void load();
  }, [load]);

  // Keep scheduled-task state (running / next run / records) fresh.
  useEffect(() => {
    if (tab !== 'tasks' && tab !== 'status') return;
    const timer = setInterval(() => void load(), tab === 'tasks' ? 5_000 : 10_000);
    return () => clearInterval(timer);
  }, [tab, load]);

  const current = files.find((file) => `${file.scope}:${file.kind}` === selected);
  const [selectedScope, selectedKind] = selected.split(':');
  function selectPersonaFile(scope: string, kind: string) {
    const file = files.find((item) => item.scope === scope && item.kind === kind);
    if (!file) return;
    setSelected(`${scope}:${kind}`);
    setConfirmRestore(false);
    setDirty(false);
    setDraft(file.content);
  }
  useEffect(() => {
    if (current && !dirty) setDraft(current.content);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, files.length]);

  async function save() {
    if (!current || saving) return;
    setSaving(true);
    try {
      const result = await request<{ file: PersonaFile }>('/api/persona-memory', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-M-Aigent': '1' },
        body: JSON.stringify({
          scope: current.scope,
          kind: current.kind,
          projectId,
          content: draft,
        }),
      });
      setFiles((list) =>
        list.map((file) =>
          file.scope === result.file.scope && file.kind === result.file.kind ? result.file : file,
        ),
      );
      setDirty(false);
      notify(`${result.file.label}已保存，下次发送生效。`);
    } catch (saveError) {
      notify(saveError instanceof Error ? saveError.message : '保存失败。');
    } finally {
      setSaving(false);
    }
  }

  async function restoreDefault() {
    if (!current || saving) return;
    if (!confirmRestore) {
      setConfirmRestore(true);
      return;
    }
    setConfirmRestore(false);
    setSaving(true);
    try {
      const result = await request<{ file: PersonaFile }>('/api/persona-memory', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-M-Aigent': '1' },
        body: JSON.stringify({
          scope: current.scope,
          kind: current.kind,
          projectId,
          restoreDefault: true,
        }),
      });
      setFiles((list) =>
        list.map((file) =>
          file.scope === result.file.scope && file.kind === result.file.kind ? result.file : file,
        ),
      );
      setDraft(result.file.content);
      setDirty(false);
      notify(`${result.file.label}已恢复默认，下次发送生效。`);
    } catch (restoreError) {
      notify(restoreError instanceof Error ? restoreError.message : '恢复默认失败。');
    } finally {
      setSaving(false);
    }
  }

  const scheduledTasks = data?.tasks.scheduled ?? [];
  const subagents = data?.tasks.subagents ?? [];
  const scheduledRuns = data?.tasks.scheduledRuns ?? [];
  const runningSubagents = subagents.filter((item) => item.status === 'running');
  const finishedSubagents = subagents.filter((item) => item.status !== 'running');
  // Tick once a second while a child runs so 已运行 / 上次活动 /
  // 安静中 stay live between the 10-second status polls.
  const [nowMs, setNowMs] = useState(() => Date.now());
  const hasRunningSubagent = runningSubagents.length > 0;
  useEffect(() => {
    if (tab !== 'tasks' || !hasRunningSubagent) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [tab, hasRunningSubagent]);

  function openTaskForm(task?: ScheduledTask) {
    setTaskForm(
      task
        ? {
            id: task.id,
            name: task.name,
            prompt: task.prompt,
            projectId: task.projectId,
            model: task.model ?? '',
            permissionMode: task.permissionMode,
            enabled: task.enabled,
            scheduleType: task.schedule.type,
            time: task.schedule.type === 'daily' ? task.schedule.time : '09:00',
            expression: task.schedule.type === 'cron' ? task.schedule.expression : '0 9 * * *',
            minutes: task.schedule.type === 'interval' ? String(task.schedule.minutes) : '60',
            missedPolicy: task.missedPolicy,
          }
        : {
            id: null,
            name: '',
            prompt: '',
            projectId,
            model: '',
            permissionMode: 'workspace',
            enabled: true,
            scheduleType: 'daily',
            time: '09:00',
            expression: '0 9 * * *',
            minutes: '60',
            missedPolicy: 'skip',
          },
    );
  }

  async function taskRequest(path: string, method: string, body: unknown, done: string) {
    if (taskBusy) return false;
    setTaskBusy(true);
    try {
      await request(path, {
        method,
        headers: { 'Content-Type': 'application/json', 'X-M-Aigent': '1' },
        body: JSON.stringify(body),
      });
      notify(done);
      await load();
      return true;
    } catch (taskError) {
      notify(taskError instanceof Error ? taskError.message : '定时任务操作失败。');
      return false;
    } finally {
      setTaskBusy(false);
    }
  }


  async function boardRequest(path: string, method: string, body: unknown, done: string) {
    if (boardBusy) return false;
    setBoardBusy(true);
    try {
      await request(path, {
        method,
        headers: { 'Content-Type': 'application/json', 'X-M-Aigent': '1' },
        body: JSON.stringify(body),
      });
      notify(done);
      await loadBoard();
      return true;
    } catch (boardError) {
      notify(boardError instanceof Error ? boardError.message : '操作失败。');
      return false;
    } finally {
      setBoardBusy(false);
    }
  }

  async function addBoardTask() {
    const text = newTaskText.trim();
    if (!text || !conversationId) return;
    const ok = await boardRequest(
      '/api/task-board/tasks',
      'POST',
      { projectId, conversationId, text, mode: newTaskMode },
      newTaskMode === 'now' ? '任务已开始执行。' : '任务已排队，当前对话空闲时按顺序执行。',
    );
    if (ok) setNewTaskText('');
  }

  async function saveGoal() {
    if (!goalForm || !goalForm.title.trim()) return;
    const ok = goalForm.id
      ? await boardRequest(
          `/api/task-board/goals/${goalForm.id}`,
          'PUT',
          { title: goalForm.title.trim(), note: goalForm.note.trim() },
          '目标已保存。',
        )
      : await boardRequest(
          '/api/task-board/goals',
          'POST',
          { projectId, title: goalForm.title.trim(), note: goalForm.note.trim() },
          '目标已添加，开始追踪。',
        );
    if (ok) setGoalForm(null);
  }

  async function saveTask() {
    if (!taskForm) return;
    const schedule: Schedule =
      taskForm.scheduleType === 'daily'
        ? { type: 'daily', time: taskForm.time }
        : taskForm.scheduleType === 'cron'
          ? { type: 'cron', expression: taskForm.expression.trim() }
          : { type: 'interval', minutes: Number(taskForm.minutes) };
    const body = {
      name: taskForm.name.trim(),
      prompt: taskForm.prompt,
      projectId: taskForm.projectId,
      model: taskForm.model.trim() || null,
      permissionMode: taskForm.permissionMode,
      enabled: taskForm.enabled,
      schedule,
      missedPolicy: taskForm.missedPolicy,
    };
    const ok = taskForm.id
      ? await taskRequest(`/api/scheduled-tasks/${taskForm.id}`, 'PUT', body, '定时任务已保存。')
      : await taskRequest('/api/scheduled-tasks', 'POST', body, '定时任务已创建。');
    if (ok) setTaskForm(null);
  }

  function renderSubagentCard(item: SubagentRecord) {
    const running = item.status === 'running';
    const startedMs = Date.parse(item.startedAt);
    const endedMs = item.endedAt ? Date.parse(item.endedAt) : Number.NaN;
    const elapsedMs = running
      ? Number.isFinite(startedMs)
        ? Math.max(0, nowMs - startedMs)
        : item.durationMs
      : (item.durationMs ??
        (Number.isFinite(startedMs) && Number.isFinite(endedMs) ? endedMs - startedMs : null));
    const lastActivityMs = Date.parse(item.lastActivityAt ?? item.endedAt ?? item.startedAt ?? '');
    const quiet =
      running && Number.isFinite(lastActivityMs) && nowMs - lastActivityMs >= SUBAGENT_QUIET_MS;
    const duration = formatDurationMs(elapsedMs);
    return (
      <article className="task-card" key={item.id}>
        <span className="task-symbol purple">
          <Activity size={21} />
        </span>
        <div className="task-content">
          <div className="task-title">
            <h3>{item.label}</h3>
            <Badge
              tone={
                item.status === 'running'
                  ? 'purple'
                  : item.status === 'completed'
                    ? 'green'
                    : item.status === 'failed'
                      ? 'red'
                      : 'gray'
              }
            >
              {SUBAGENT_STATUS_LABEL[item.status] ?? item.status}
            </Badge>
            {quiet && <Badge tone="gray">安静中</Badge>}
            <Badge>{PERMISSION_LABEL[item.permissionMode] ?? item.permissionMode}</Badge>
          </div>
          {/* Task flow record (2.9.6): the full task and result live
              here on the status page, not in the conversation. */}
          <details className="subagent-record">
            <summary>任务说明</summary>
            <pre>{item.task}</pre>
          </details>
          {item.error && <p>{item.error}</p>}
          {item.result && item.status !== 'running' && (
            <details className="subagent-record">
              <summary>完整结果</summary>
              <pre>{item.result}</pre>
            </details>
          )}
          <div className="task-meta">
            <span>开始 {new Date(item.startedAt).toLocaleString()}</span>
            {running ? (
              <>
                {duration && <span>已运行 {duration}</span>}
                {Number.isFinite(lastActivityMs) && (
                  <span>上次活动 {formatAgo(lastActivityMs, nowMs)}</span>
                )}
              </>
            ) : (
              <>
                {item.endedAt && <span>结束 {new Date(item.endedAt).toLocaleString()}</span>}
                {duration && <span>耗时 {duration}</span>}
              </>
            )}
            {item.model && <span>{item.model}</span>}
          </div>
          <div className="scheduled-actions">
            {item.conversationId && onOpenConversation && (
              <button
                type="button"
                className="button button-secondary button-small"
                onClick={() =>
                  onOpenConversation(item.projectId || projectId, item.conversationId!)
                }
              >
                查看子会话
              </button>
            )}
            {item.parentConversationId && onOpenConversation && (
              <button
                type="button"
                className="button button-secondary button-small"
                onClick={() =>
                  onOpenConversation(item.projectId || projectId, item.parentConversationId)
                }
              >
                查看主会话
              </button>
            )}
            {item.status === 'running' && (
              <button
                type="button"
                className="button button-secondary button-small"
                disabled={taskBusy}
                onClick={() =>
                  void taskRequest(
                    `/api/subagents/${item.id}/close`,
                    'POST',
                    {},
                    `子代理「${item.label}」正在停止。`,
                  )
                }
              >
                <Pause size={14} />
                停止
              </button>
            )}
          </div>
        </div>
      </article>
    );
  }

  // Topology view (3.1.2): one block per parent conversation — main
  // node on the left, its subagent nodes stacked on the right, curved
  // edges colored by status (running edges flow). Clicking a node
  // enters that conversation; the 详情 chip selects the record shown
  // in the detail card below (task/result/stop stay reachable).
  function subagentMeta(item: SubagentRecord) {
    const running = item.status === 'running';
    const startedMs = Date.parse(item.startedAt);
    const endedMs = item.endedAt ? Date.parse(item.endedAt) : Number.NaN;
    const elapsedMs = running
      ? Number.isFinite(startedMs)
        ? Math.max(0, nowMs - startedMs)
        : item.durationMs
      : (item.durationMs ??
        (Number.isFinite(startedMs) && Number.isFinite(endedMs) ? endedMs - startedMs : null));
    const lastActivityMs = Date.parse(item.lastActivityAt ?? item.endedAt ?? item.startedAt ?? '');
    const quiet =
      running && Number.isFinite(lastActivityMs) && nowMs - lastActivityMs >= SUBAGENT_QUIET_MS;
    return { running, elapsedMs, lastActivityMs, quiet, duration: formatDurationMs(elapsedMs) };
  }

  function renderSubagentTopology() {
    const visible = [...runningSubagents, ...finishedSubagents.slice(0, 20)];
    const groups = new Map<string, SubagentRecord[]>();
    for (const item of visible) {
      const key = item.parentConversationId || 'unknown';
      groups.set(key, [...(groups.get(key) ?? []), item]);
    }
    const selected = visible.find((item) => item.id === selectedSubagentId) ?? visible[0] ?? null;
    return (
      <>
        <div className="topology-legend" aria-label="子代理状态图例">
          {Object.entries(SUBAGENT_STATUS_LABEL).map(([status, label]) => (
            <span key={status}>
              <i style={{ background: SUBAGENT_STATUS_COLOR[status] }} />
              {label}
            </span>
          ))}
        </div>
        {[...groups.entries()].map(([parentId, items]) => {
          const rows = items.length;
          const parentTitle =
            items.find((item) => item.parentConversationTitle)?.parentConversationTitle || '主对话';
          const project = items[0].projectId || projectId;
          return (
            <div className="topology-group" key={parentId}>
              <svg
                className="topology-edges"
                viewBox={`0 0 100 ${rows * 10}`}
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                {items.map((item, index) => {
                  const y = index * 10 + 5;
                  const mid = (rows * 10) / 2;
                  return (
                    <path
                      key={item.id}
                      d={`M 33 ${mid} C 39 ${mid}, 39 ${y}, 45 ${y}`}
                      fill="none"
                      stroke={SUBAGENT_STATUS_COLOR[item.status] ?? '#94a3b8'}
                      strokeWidth={item.status === 'running' ? 0.55 : 0.4}
                      strokeDasharray={item.status === 'running' ? '1.6 1.2' : undefined}
                      className={item.status === 'running' ? 'topology-edge-flow' : ''}
                      vectorEffect="non-scaling-stroke"
                    />
                  );
                })}
              </svg>
              <button
                type="button"
                className="topology-node topology-parent"
                aria-label={`主对话 ${parentTitle}，点击进入`}
                onClick={() => onOpenConversation?.(project, parentId)}
              >
                <span className="topology-dot parent" />
                <span className="topology-node-text">
                  <strong>{parentTitle}</strong>
                  <small>主对话 · {items.length} 个子代理</small>
                </span>
              </button>
              <div className="topology-children">
                {items.map((item) => {
                  const meta = subagentMeta(item);
                  const color = SUBAGENT_STATUS_COLOR[item.status] ?? '#94a3b8';
                  return (
                    <div
                      key={item.id}
                      className={`topology-node topology-child${selected?.id === item.id ? ' selected' : ''}`}
                      style={{ borderColor: color }}
                    >
                      <button
                        type="button"
                        className="topology-child-main"
                        aria-label={`子代理 ${item.label}，${SUBAGENT_STATUS_LABEL[item.status] ?? item.status}，点击进入子会话`}
                        onClick={() => {
                          setSelectedSubagentId(item.id);
                          if (item.conversationId)
                            onOpenConversation?.(item.projectId || projectId, item.conversationId);
                        }}
                      >
                        <span
                          className={`topology-dot${meta.running ? ' pulsing' : ''}`}
                          style={{ background: color }}
                        />
                        <span className="topology-node-text">
                          <strong>{item.label}</strong>
                          <small style={{ color }}>
                            {SUBAGENT_STATUS_LABEL[item.status] ?? item.status}
                            {meta.quiet ? ' · 安静中' : ''}
                            {meta.duration
                              ? meta.running
                                ? ` · 已运行 ${meta.duration}`
                                : ` · 耗时 ${meta.duration}`
                              : ''}
                          </small>
                        </span>
                      </button>
                      <button
                        type="button"
                        className="topology-detail-chip"
                        aria-label={`${item.label} 详情`}
                        onClick={() => setSelectedSubagentId(item.id)}
                      >
                        详情
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
        {selected && (
          <>
            <h4 className="status-section-title">节点详情</h4>
            <div className="task-list">{renderSubagentCard(selected)}</div>
          </>
        )}
      </>
    );
  }

  const boardActiveCount = board.tasks.filter(
    (task) => task.status === 'queued' || task.status === 'running',
  ).length;
  const tabs = [
    { id: 'status' as const, label: '状态', icon: Activity, count: data?.tasks.active.length },
    { id: 'tasks' as const, label: '任务', icon: ListTodo, count: boardActiveCount || undefined },
    { id: 'devices' as const, label: '设备', icon: Monitor },
    { id: 'memory' as const, label: '记忆', icon: Brain },
  ];

  return (
    <div className="page-container status-page">
      <h1 className="sr-only">状态</h1>
      <div className="page-toolbar">
        <Tabs items={tabs} active={tab} onChange={setTab} label="状态分类" />
      </div>
      {error && (
        <div className="notice-card">
          <ShieldCheck size={19} />
          <div>
            <strong>状态加载失败</strong>
            <p>{error}</p>
          </div>
        </div>
      )}
      {!data && !error && <p className="subtle-notice">正在读取真实状态…</p>}
      {data && (
        <div
          className="tab-panel"
          role="tabpanel"
          aria-label={tabs.find((item) => item.id === tab)?.label}
        >
          {tab === 'tasks' && (
            <>
              <section className="board-card" aria-label="任务">
                <div className="board-card-head">
                  <span className="board-card-icon purple">
                    <ListTodo size={19} />
                  </span>
                  <div>
                    <h3>任务</h3>
                    <p>
                      当前对话{conversationTitle ? `「${conversationTitle}」` : ''}的任务：
                      立即执行直接开干（生成中则追加进去），排队执行等对话空闲后按顺序跑。
                    </p>
                  </div>
                </div>
                <textarea
                  aria-label="新任务内容"
                  className="text-input form-textarea board-task-input"
                  placeholder="写下要当前对话执行的任务…"
                  value={newTaskText}
                  onChange={(event) => setNewTaskText(event.target.value)}
                  rows={3}
                />
                <div className="board-task-actions">
                  <div className="persona-segmented board-mode-segmented" role="tablist" aria-label="执行方式">
                    {(
                      [
                        { mode: 'now', label: '立即执行' },
                        { mode: 'queue', label: '排队执行' },
                      ] as const
                    ).map(({ mode, label }) => (
                      <button
                        type="button"
                        role="tab"
                        aria-selected={newTaskMode === mode}
                        key={mode}
                        className={newTaskMode === mode ? 'active' : ''}
                        onClick={() => setNewTaskMode(mode)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    className="button button-primary button-small"
                    disabled={boardBusy || !newTaskText.trim() || !conversationId}
                    onClick={() => void addBoardTask()}
                  >
                    <Plus size={15} />
                    添加任务
                  </button>
                </div>
                {board.tasks.length === 0 ? (
                  <p className="subtle-notice">当前对话还没有任务。</p>
                ) : (
                  <div className="board-list">
                    {[...board.tasks].reverse().map((task) => (
                      <article className="board-row" key={task.id}>
                        <div className="board-row-main">
                          <div className="task-title">
                            <h3>{task.text}</h3>
                            <Badge
                              tone={
                                task.status === 'running'
                                  ? 'purple'
                                  : task.status === 'done'
                                    ? 'green'
                                    : task.status === 'failed'
                                      ? 'red'
                                      : 'gray'
                              }
                            >
                              {BOARD_TASK_STATUS_LABEL[task.status]}
                            </Badge>
                            <Badge>{task.mode === 'now' ? '立即执行' : '排队执行'}</Badge>
                          </div>
                          {task.error && <p>{task.error}</p>}
                          <div className="task-meta">
                            <span>创建 {new Date(task.createdAt).toLocaleString()}</span>
                            {task.endedAt && (
                              <span>结束 {new Date(task.endedAt).toLocaleString()}</span>
                            )}
                          </div>
                          <div className="scheduled-actions">
                            {task.status === 'queued' && (
                              <>
                                <button
                                  type="button"
                                  className="button button-secondary button-small"
                                  disabled={boardBusy}
                                  onClick={() =>
                                    void boardRequest(
                                      `/api/task-board/tasks/${task.id}/run`,
                                      'POST',
                                      {},
                                      '任务已开始执行。',
                                    )
                                  }
                                >
                                  <Play size={14} />
                                  立即执行
                                </button>
                                <button
                                  type="button"
                                  className="button button-secondary button-small"
                                  disabled={boardBusy}
                                  onClick={() =>
                                    void boardRequest(
                                      `/api/task-board/tasks/${task.id}/cancel`,
                                      'POST',
                                      {},
                                      '任务已取消。',
                                    )
                                  }
                                >
                                  取消
                                </button>
                              </>
                            )}
                            {task.status !== 'running' && task.status !== 'queued' && (
                              <button
                                type="button"
                                className="button button-secondary button-small"
                                disabled={boardBusy}
                                onClick={() =>
                                  void boardRequest(
                                    `/api/task-board/tasks/${task.id}`,
                                    'DELETE',
                                    {},
                                    '任务记录已删除。',
                                  )
                                }
                              >
                                删除记录
                              </button>
                            )}
                            {onOpenConversation && (
                              <button
                                type="button"
                                className="button button-secondary button-small"
                                onClick={() => onOpenConversation(projectId, task.conversationId)}
                              >
                                查看对话
                              </button>
                            )}
                          </div>
                        </div>
                      </article>
                    ))}
                  </div>
                )}
              </section>

              <section className="board-card" aria-label="目标">
                <div className="board-card-head">
                  <span className="board-card-icon green">
                    <Target size={19} />
                  </span>
                  <div>
                    <h3>目标</h3>
                    <p>
                      <span className="board-tracking-dot" aria-hidden="true" />
                      <span className="board-tracking-label">追踪</span>
                      {' · '}本项目长期大目标与待完成目标，勾选即完成。
                    </p>
                  </div>
                  <button
                    type="button"
                    className="button button-primary button-small board-goal-add"
                    onClick={() => setGoalForm({ id: null, title: '', note: '' })}
                  >
                    <Plus size={15} />
                    新目标
                  </button>
                </div>
                {goalForm && (
                  <div className="board-goal-form">
                    <input
                      aria-label="目标标题"
                      className="text-input"
                      placeholder="目标标题，例如：把 M-Aigent 后台模式做完"
                      value={goalForm.title}
                      onChange={(event) => setGoalForm({ ...goalForm, title: event.target.value })}
                    />
                    <input
                      aria-label="目标说明"
                      className="text-input"
                      placeholder="进度说明（可选），例如：子代理拓扑已推，待状态机细节"
                      value={goalForm.note}
                      onChange={(event) => setGoalForm({ ...goalForm, note: event.target.value })}
                    />
                    <div className="board-task-actions">
                      <button
                        type="button"
                        className="button button-secondary button-small"
                        onClick={() => setGoalForm(null)}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        className="button button-primary button-small"
                        disabled={boardBusy || !goalForm.title.trim()}
                        onClick={() => void saveGoal()}
                      >
                        <Save size={14} />
                        保存目标
                      </button>
                    </div>
                  </div>
                )}
                {board.goals.length === 0 ? (
                  <p className="subtle-notice">还没有目标。点「新目标」把项目长期大目标写进来追踪。</p>
                ) : (
                  <div className="board-list">
                    {[...board.goals]
                      .sort((a, b) =>
                        a.status === b.status
                          ? a.createdAt.localeCompare(b.createdAt)
                          : a.status === 'active'
                            ? -1
                            : 1,
                      )
                      .map((goal) => (
                        <article
                          className={`board-row board-goal-row${goal.status === 'done' ? ' done' : ''}`}
                          key={goal.id}
                        >
                          <button
                            type="button"
                            className="board-goal-check"
                            aria-label={goal.status === 'done' ? `恢复目标 ${goal.title}` : `完成目标 ${goal.title}`}
                            aria-pressed={goal.status === 'done'}
                            disabled={boardBusy}
                            onClick={() =>
                              void boardRequest(
                                `/api/task-board/goals/${goal.id}`,
                                'PUT',
                                { status: goal.status === 'done' ? 'active' : 'done' },
                                goal.status === 'done' ? '目标已恢复追踪。' : '目标已完成。',
                              )
                            }
                          >
                            {goal.status === 'done' && <Check size={15} />}
                          </button>
                          <div className="board-row-main">
                            <h3 className="board-goal-title">{goal.title}</h3>
                            {goal.note && <p>{goal.note}</p>}
                            <div className="scheduled-actions">
                              <button
                                type="button"
                                className="button button-secondary button-small"
                                disabled={boardBusy}
                                onClick={() =>
                                  setGoalForm({ id: goal.id, title: goal.title, note: goal.note })
                                }
                              >
                                编辑
                              </button>
                              <button
                                type="button"
                                className="button button-secondary button-small"
                                disabled={boardBusy}
                                onClick={() => {
                                  if (confirmDeleteGoal !== goal.id) {
                                    setConfirmDeleteGoal(goal.id);
                                    return;
                                  }
                                  setConfirmDeleteGoal('');
                                  void boardRequest(
                                    `/api/task-board/goals/${goal.id}`,
                                    'DELETE',
                                    {},
                                    '目标已删除。',
                                  );
                                }}
                              >
                                {confirmDeleteGoal === goal.id ? '确认删除？' : '删除'}
                              </button>
                            </div>
                          </div>
                        </article>
                      ))}
                  </div>
                )}
              </section>

              <div className="list-toolbar">
                <h3 className="status-section-title">定时任务</h3>
                <button
                  type="button"
                  className="button button-primary button-small"
                  onClick={() => openTaskForm()}
                >
                  <Plus size={15} />
                  新建定时任务
                </button>
              </div>
              {scheduledTasks.length === 0 ? (
                <div className="empty-list">
                  <ListTodo size={28} />
                  <h3>还没有定时任务</h3>
                  <p>
                    新建一个，例如每天 9
                    点自动签到、整理文件。到点会自动开会话运行，结果落在对应项目会话里。
                  </p>
                </div>
              ) : (
                <div className="task-list">
                  {scheduledTasks.map((task) => (
                    <article className="task-card" key={task.id}>
                      <span className="task-symbol purple">
                        <Clock3 size={21} />
                      </span>
                      <div className="task-content">
                        <div className="task-title">
                          <h3>{task.name}</h3>
                          <Badge tone={task.running ? 'purple' : task.enabled ? 'green' : 'gray'}>
                            {task.running ? '运行中' : task.enabled ? '已启用' : '已暂停'}
                          </Badge>
                          {task.permissionMode === 'full' && <Badge tone="red">完全权限</Badge>}
                        </div>
                        <p>{task.prompt}</p>
                        <div className="task-meta">
                          <span>{task.scheduleLabel}</span>
                          <span>
                            项目{' '}
                            {projects.find((project) => project.id === task.projectId)?.name ??
                              task.projectId}
                          </span>
                          <span>{PERMISSION_LABEL[task.permissionMode]}</span>
                          <span>
                            {task.enabled && task.nextRunAt
                              ? `下次 ${new Date(task.nextRunAt).toLocaleString()}`
                              : '无下次运行'}
                          </span>
                          {task.lastRunAt && (
                            <span>
                              上次 {new Date(task.lastRunAt).toLocaleString()}
                              {task.lastStatus
                                ? ` · ${RUN_STATUS_LABEL[task.lastStatus] ?? task.lastStatus}`
                                : ''}
                            </span>
                          )}
                        </div>
                        <div className="scheduled-actions">
                          <button
                            type="button"
                            className="button button-secondary button-small"
                            disabled={taskBusy || task.running}
                            onClick={() =>
                              void taskRequest(
                                `/api/scheduled-tasks/${task.id}/run`,
                                'POST',
                                {},
                                `「${task.name}」已开始运行。`,
                              )
                            }
                          >
                            <Play size={14} />
                            立即运行
                          </button>
                          <button
                            type="button"
                            className="button button-secondary button-small"
                            disabled={taskBusy}
                            onClick={() => openTaskForm(task)}
                          >
                            编辑
                          </button>
                          <button
                            type="button"
                            className="button button-secondary button-small"
                            disabled={taskBusy}
                            onClick={() =>
                              void taskRequest(
                                `/api/scheduled-tasks/${task.id}`,
                                'PUT',
                                { enabled: !task.enabled },
                                task.enabled
                                  ? `「${task.name}」已暂停。`
                                  : `「${task.name}」已启用。`,
                              )
                            }
                          >
                            {task.enabled ? <Pause size={14} /> : <Play size={14} />}
                            {task.enabled ? '暂停' : '启用'}
                          </button>
                          <button
                            type="button"
                            className="button button-secondary button-small"
                            disabled={taskBusy || task.running}
                            onClick={() => {
                              if (confirmDeleteTask !== task.id) {
                                setConfirmDeleteTask(task.id);
                                return;
                              }
                              setConfirmDeleteTask('');
                              void taskRequest(
                                `/api/scheduled-tasks/${task.id}`,
                                'DELETE',
                                {},
                                `「${task.name}」已删除。`,
                              );
                            }}
                          >
                            {confirmDeleteTask === task.id ? '确认删除？' : '删除'}
                          </button>
                        </div>
                      </div>
                    </article>
                  ))}
                </div>
              )}
              <div className="subtle-notice">
                <Clock3 size={14} />
                {data.tasks.scheduledNote} 时间按本机时区（{data.tasks.timezone}
                ）；无人值守时需要审批的工具会自动拒绝并记录，不会挂起等待。
              </div>

              <h3 className="status-section-title">运行记录</h3>
              {scheduledRuns.length === 0 ? (
                <p className="subtle-notice">还没有定时任务运行记录。</p>
              ) : (
                <div className="task-list">
                  {scheduledRuns.slice(0, 20).map((run) => {
                    const owner = scheduledTasks.find((task) => task.id === run.taskId);
                    return (
                      <article className="task-card" key={run.id}>
                        <div className="task-content">
                          <div className="task-title">
                            <h3>{run.taskName}</h3>
                            <Badge
                              tone={
                                run.status === 'succeeded'
                                  ? 'green'
                                  : run.status === 'running'
                                    ? 'purple'
                                    : run.status === 'skipped'
                                      ? 'gray'
                                      : 'red'
                              }
                            >
                              {RUN_STATUS_LABEL[run.status] ?? run.status}
                            </Badge>
                            <Badge>{TRIGGER_LABEL[run.trigger] ?? run.trigger}</Badge>
                          </div>
                          {run.error && <p>{run.error}</p>}
                          <div className="task-meta">
                            <span>开始 {new Date(run.startedAt).toLocaleString()}</span>
                            {run.endedAt && (
                              <span>结束 {new Date(run.endedAt).toLocaleString()}</span>
                            )}
                          </div>
                          {run.conversationId && onOpenConversation && (
                            <div className="scheduled-actions">
                              <button
                                type="button"
                                className="button button-secondary button-small"
                                onClick={() =>
                                  onOpenConversation(
                                    owner?.projectId ?? projectId,
                                    run.conversationId!,
                                  )
                                }
                              >
                                查看会话
                              </button>
                            </div>
                          )}
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}

            </>
          )}
          {tab === 'status' && (
            <>
              <div className="stats-grid">
                {[
                  { label: '进行中生成', value: data.tasks.active.length, icon: Activity },
                  { label: '定时任务', value: scheduledTasks.length, icon: ListTodo },
                  {
                    label: '已启用',
                    value: scheduledTasks.filter((task) => task.enabled).length,
                    icon: CheckCircle2,
                  },
                  {
                    label: '运行记录',
                    value: scheduledRuns.length,
                    icon: Clock3,
                  },
                ].map(({ label, value, icon: Icon }) => (
                  <div className="stat-card" key={label}>
                    <span className="stat-icon purple">
                      <Icon size={19} />
                    </span>
                    <div>
                      <span>{label}</span>
                      <strong>{value.toString().padStart(2, '0')}</strong>
                    </div>
                  </div>
                ))}
              </div>

              <h3 className="status-section-title">
                子代理（运行中 {runningSubagents.length}/{data.tasks.subagentLimit ?? 3}
                ，深度上限 1）
              </h3>
              {subagents.length === 0 ? (
                <p className="subtle-notice">
                  还没有子代理。在对话里让 AI 派活，它会启动子代理在后台并行干活，
                  完成后交接给主代理汇总；任务流记录在这里。
                </p>
              ) : (
                renderSubagentTopology()
              )}

              {data.tasks.active.length > 0 && (
                <>
                  <h3 className="status-section-title">进行中生成</h3>
                  <div className="task-list">
                    {data.tasks.active.map((task) => (
                      <article className="task-card" key={task.id}>
                        <span className="task-symbol purple">
                          <Activity size={21} />
                        </span>
                        <div className="task-content">
                          <div className="task-title">
                            <h3>
                              {task.scheduledTask
                                ? `定时任务：${task.scheduledTask}`
                                : '正在生成回复'}
                            </h3>
                            <Badge tone="purple">进行中</Badge>
                          </div>
                          <p>
                            会话 {task.conversationId}
                            {task.model ? ` · ${task.model}` : ''} · 开始于{' '}
                            {new Date(task.startedAt).toLocaleTimeString()}
                          </p>
                        </div>
                      </article>
                    ))}
                  </div>
                </>
              )}

              <h3 className="status-section-title">最近工具调用</h3>
              {data.tasks.logs.length === 0 ? (
                <p className="subtle-notice">还没有工具调用记录。</p>
              ) : (
                <div className="task-list">
                  {data.tasks.logs.slice(0, 30).map((log, index) => (
                    <article className="task-card" key={`${log.at ?? ''}-${index}`}>
                      <div className="task-content">
                        <div className="task-title">
                          <h3 title={log.tool}>{toolDisplayName(log.tool)}</h3>
                          <Badge
                            tone={
                              log.status === 'succeeded'
                                ? 'green'
                                : log.status === 'denied'
                                  ? 'red'
                                  : 'amber'
                            }
                          >
                            {log.status ?? '未知'}
                          </Badge>
                        </div>
                        <p>{log.argumentsSummary || log.summary || ''}</p>
                        <div className="task-meta">
                          <span>
                            {log.at ? new Date(log.at).toLocaleString() : ''}
                            {typeof log.durationMs === 'number' ? ` · ${log.durationMs}ms` : ''}
                          </span>
                        </div>
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </>
          )}
          {tab === 'status' && (
            <>
              <h3 className="status-section-title">授权</h3>
              <div className="notice-card">
                <ShieldCheck size={19} />
                <div>
                  <strong>
                    当前授权档位：
                    {PERMISSION_LABEL[data.permissions.permissionMode] ??
                      data.permissions.permissionMode}
                  </strong>
                  <p>
                    推理通道{' '}
                    {data.permissions.inferenceChannel === 'gateway' ? 'Magpie 代理' : '直连'}
                    {' · '}工具轮次上限{' '}
                    {data.permissions.toolRoundLimit === null
                      ? '不限'
                      : `${data.permissions.toolRoundLimit} 轮`}
                    {' · '}工具开启 {data.permissions.toolsEnabled}/{data.permissions.toolsTotal}
                  </p>
                </div>
                <button
                  type="button"
                  className="button button-primary button-small"
                  onClick={onOpenSettings}
                >
                  去设置修改
                </button>
              </div>
              <div className="settings-card permission-card">
                {Object.entries(data.permissions.toolsByKind).map(([kind, counts]) => (
                  <div className="permission-row" key={kind}>
                    <span className="permission-icon">
                      <KeyRound size={21} />
                    </span>
                    <div className="setting-description">
                      <h3>{KIND_LABEL[kind] ?? kind}</h3>
                      <p>
                        已开启 {counts.enabled} / 共 {counts.total}
                        {kind === 'bridge'
                          ? data.permissions.ownBridge?.configured
                            ? ' · 自有桥宿主已配置'
                            : ' · 自有桥宿主待接入，真机能力不可用'
                          : ''}
                      </p>
                    </div>
                    <Badge tone={counts.enabled > 0 ? 'green' : 'gray'}>
                      {counts.enabled > 0 ? '部分开启' : '全部关闭'}
                    </Badge>
                  </div>
                ))}
              </div>
              <div className="subtle-notice">
                <ShieldCheck size={14} />
                授权档位与每个工具的开关都在设置「工具与审批」与工具页修改，这里只读展示真实状态。
              </div>
            </>
          )}
          {tab === 'devices' && (
            <div className="device-grid">
              <article className="device-card">
                <div className="card-topline">
                  <span className="device-icon purple">
                    <Server size={25} strokeWidth={1.5} />
                  </span>
                  <Badge tone="green">
                    <span className="tiny-dot" />
                    本机运行中
                  </Badge>
                </div>
                <span className="card-eyebrow">常驻端（宿主）</span>
                <h3>
                  {data.device.platform}/{data.device.arch}
                </h3>
                <p>
                  M-Aigent {data.device.version} · Node {data.device.node} · 已运行{' '}
                  {formatUptime(data.device.uptimeSeconds)}
                </p>
                <div className="capability-tags">
                  <span>工作根 {data.device.rootDirectory}</span>
                  <span>数据目录 {data.device.dataDirectory}</span>
                </div>
              </article>
              <article className="device-card">
                <div className="card-topline">
                  <span className="device-icon blue">
                    <Smartphone size={25} strokeWidth={1.5} />
                  </span>
                  <Badge
                    tone={
                      data.device.ownBridge?.reachable && data.device.ownBridge?.compatible
                        ? 'green'
                        : data.device.service?.guardian.running
                          ? 'green'
                          : 'gray'
                    }
                  >
                    {data.device.ownBridge?.reachable && data.device.ownBridge?.compatible
                      ? '宿主已连接'
                      : data.device.service?.guardian.running
                        ? '守护运行中'
                        : '宿主待接入'}
                  </Badge>
                </div>
                <span className="card-eyebrow">自有本机桥 · 直连</span>
                <h3>自有桥</h3>
                <p>
                  {data.device.ownBridge?.message ?? '自有桥宿主尚未接入：真机能力待宿主 App。'}
                  服务守护
                  {data.device.service?.guardian.running
                    ? `运行中（进程 ${data.device.service.guardian.pid}），服务被系统杀掉会自动拉回。`
                    : '未运行，开启后服务被系统杀掉会自动拉回。'}
                </p>
                <div className="capability-tags">
                  <span>{data.device.ownBridge?.baseUrl ?? 'http://127.0.0.1:3190'}</span>
                  <span>
                    服务 {data.device.service?.running ? '运行中' : '未运行'}
                    {data.device.service?.pid ? ` · 进程 ${data.device.service.pid}` : ''}
                  </span>
                  <span>真机能力待宿主接入</span>
                </div>
                <div className="bridge-service-actions">
                  <button
                    type="button"
                    className="button button-secondary button-small"
                    disabled={Boolean(bridgeBusy)}
                    onClick={() => void runBridgeAction('health')}
                  >
                    健康检查
                  </button>
                  <button
                    type="button"
                    className="button button-secondary button-small"
                    disabled={Boolean(bridgeBusy)}
                    onClick={() => void runBridgeAction('start')}
                  >
                    拉起服务
                  </button>
                  <button
                    type="button"
                    className="button button-secondary button-small"
                    disabled={Boolean(bridgeBusy)}
                    onClick={() => void runBridgeAction('restart')}
                  >
                    重启服务
                  </button>
                  <button
                    type="button"
                    className="button button-secondary button-small"
                    disabled={Boolean(bridgeBusy)}
                    onClick={() =>
                      void runBridgeAction(
                        data.device.service?.guardian.running ? 'guardian-stop' : 'guardian-start',
                      )
                    }
                  >
                    {data.device.service?.guardian.running ? '停止守护' : '开启守护'}
                  </button>
                  {confirmBridgeStop ? (
                    <button
                      type="button"
                      className="button button-secondary button-small"
                      disabled={Boolean(bridgeBusy)}
                      onClick={() => void runBridgeAction('stop')}
                    >
                      确认停止服务
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="button button-secondary button-small"
                      disabled={Boolean(bridgeBusy)}
                      onClick={() => setConfirmBridgeStop(true)}
                    >
                      停止服务
                    </button>
                  )}
                </div>
              </article>
              {[
                {
                  title: 'Windows 执行器',
                  icon: Monitor,
                  text: '跨平台 Node 核心可运行，专属执行器待接入。',
                },
                {
                  title: 'macOS 桌面壳',
                  icon: Laptop,
                  text: '复用同一套核心与界面，桌面封装待评估。',
                },
                {
                  title: '设备互联（B/C 端工具侧）',
                  icon: Smartphone,
                  text: '主体寄生常驻端、其余设备作工具侧的互联方案待后续设计，尚未接入。',
                },
              ].map(({ title, icon: Icon, text }) => (
                <article className="device-card" key={title}>
                  <div className="card-topline">
                    <span className="device-icon blue">
                      <Icon size={25} strokeWidth={1.5} />
                    </span>
                    <Badge>
                      <span className="offline-dot" />
                      待接入
                    </Badge>
                  </div>
                  <h3>{title}</h3>
                  <p>{text}</p>
                </article>
              ))}
            </div>
          )}
          {tab === 'memory' && (
            <>
              <div className="persona-switch">
                <div
                  className="persona-segmented persona-segmented-kind"
                  role="tablist"
                  aria-label="文件类型"
                >
                  {PERSONA_KINDS.map(({ kind, label }) => {
                    const active = selectedKind === kind;
                    const injectable = files.some(
                      (file) =>
                        file.kind === kind && file.scope === selectedScope && file.injectable,
                    );
                    return (
                      <button
                        type="button"
                        role="tab"
                        aria-selected={active}
                        aria-label={label}
                        key={kind}
                        className={active ? 'active' : ''}
                        onClick={() => selectPersonaFile(selectedScope, kind)}
                      >
                        {label}
                        {injectable && <span className="persona-dot" aria-hidden="true" />}
                      </button>
                    );
                  })}
                </div>
                <div
                  className="persona-segmented persona-segmented-scope"
                  role="tablist"
                  aria-label="文件范围"
                >
                  {PERSONA_SCOPES.map(({ scope, label }) => {
                    const active = selectedScope === scope;
                    const injectable = files.some(
                      (file) =>
                        file.scope === scope && file.kind === selectedKind && file.injectable,
                    );
                    return (
                      <button
                        type="button"
                        role="tab"
                        aria-selected={active}
                        aria-label={label}
                        key={scope}
                        className={active ? 'active' : ''}
                        onClick={() => selectPersonaFile(scope, selectedKind)}
                      >
                        {label}
                        {injectable && <span className="persona-dot" aria-hidden="true" />}
                      </button>
                    );
                  })}
                </div>
              </div>
              {current && (
                <div className="settings-card">
                  <div className="setting-description">
                    <h3>
                      {current.label}（{current.filename}）
                      <Badge tone={current.injectable ? 'green' : 'gray'}>
                        {current.injectable ? '发送时注入' : '空白不注入'}
                      </Badge>
                    </h3>
                    <p>
                      {current.path} · {current.bytes} 字节 · 更新于{' '}
                      {new Date(current.updatedAt).toLocaleString()}
                    </p>
                  </div>
                  <textarea
                    aria-label={`编辑${current.label}`}
                    className="text-input form-textarea persona-editor"
                    value={draft}
                    onChange={(event) => {
                      setDraft(event.target.value);
                      setDirty(true);
                    }}
                    rows={14}
                  />
                  <div className="modal-actions">
                    {current.hasDefault && !current.isDefault && (
                      <button
                        type="button"
                        className="button button-secondary"
                        disabled={saving}
                        onClick={() => void restoreDefault()}
                      >
                        {confirmRestore ? '确认恢复默认？覆盖当前编辑' : '恢复默认'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="button button-primary"
                      disabled={!dirty || saving}
                      onClick={() => void save()}
                    >
                      <Save size={15} />
                      {saving ? '保存中…' : '保存'}
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}
      {taskForm && (
        <Modal
          title={taskForm.id ? '编辑定时任务' : '新建定时任务'}
          subtitle="到点自动开新会话运行，结果落在项目会话里。无人值守时需要审批的工具会自动拒绝。"
          onClose={() => setTaskForm(null)}
        >
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void saveTask();
            }}
          >
            <label className="field-label" htmlFor="scheduled-name">
              任务名称
            </label>
            <input
              id="scheduled-name"
              className="text-input"
              required
              maxLength={80}
              data-autofocus
              value={taskForm.name}
              onChange={(event) => setTaskForm({ ...taskForm, name: event.target.value })}
              placeholder="例如 每日签到"
            />
            <label className="field-label" htmlFor="scheduled-prompt">
              任务提示词
            </label>
            <textarea
              id="scheduled-prompt"
              className="text-input form-textarea"
              required
              maxLength={4000}
              value={taskForm.prompt}
              onChange={(event) => setTaskForm({ ...taskForm, prompt: event.target.value })}
              placeholder="到点时发给 AI 的话，例如：去星驰API签到并汇报余额"
            />
            <label className="field-label" htmlFor="scheduled-type">
              定时方式
            </label>
            <select
              id="scheduled-type"
              className="text-input"
              value={taskForm.scheduleType}
              onChange={(event) =>
                setTaskForm({
                  ...taskForm,
                  scheduleType: event.target.value as Schedule['type'],
                })
              }
            >
              <option value="daily">每天几点</option>
              <option value="interval">间隔分钟</option>
              <option value="cron">cron 表达式</option>
            </select>
            {taskForm.scheduleType === 'daily' && (
              <>
                <label className="field-label" htmlFor="scheduled-time">
                  每天时间（本机时区）
                </label>
                <input
                  id="scheduled-time"
                  className="text-input"
                  type="time"
                  required
                  value={taskForm.time}
                  onChange={(event) => setTaskForm({ ...taskForm, time: event.target.value })}
                />
              </>
            )}
            {taskForm.scheduleType === 'interval' && (
              <>
                <label className="field-label" htmlFor="scheduled-minutes">
                  间隔（分钟）
                </label>
                <input
                  id="scheduled-minutes"
                  className="text-input"
                  type="number"
                  min={1}
                  max={43200}
                  required
                  value={taskForm.minutes}
                  onChange={(event) => setTaskForm({ ...taskForm, minutes: event.target.value })}
                />
              </>
            )}
            {taskForm.scheduleType === 'cron' && (
              <>
                <label className="field-label" htmlFor="scheduled-cron">
                  cron 表达式（分钟 小时 日 月 星期）
                </label>
                <input
                  id="scheduled-cron"
                  className="text-input"
                  required
                  value={taskForm.expression}
                  onChange={(event) => setTaskForm({ ...taskForm, expression: event.target.value })}
                  placeholder="0 9 * * *"
                />
                <p className="field-hint">
                  支持 *、*/n、a-b、逗号列表；星期 0 或 7 为周日。例如 0 9 * * 1-5 是工作日 9 点。
                </p>
              </>
            )}
            <label className="field-label" htmlFor="scheduled-project">
              项目
            </label>
            <select
              id="scheduled-project"
              className="text-input"
              value={taskForm.projectId}
              onChange={(event) => setTaskForm({ ...taskForm, projectId: event.target.value })}
            >
              {(projects.length ? projects : [{ id: projectId, name: '当前项目' }]).map(
                (project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ),
              )}
            </select>
            <label className="field-label" htmlFor="scheduled-model">
              模型（留空用默认）
            </label>
            <input
              id="scheduled-model"
              className="text-input"
              value={taskForm.model}
              onChange={(event) => setTaskForm({ ...taskForm, model: event.target.value })}
              placeholder="例如 xingchi/gpt-6.1-sol"
            />
            <label className="field-label" htmlFor="scheduled-permission">
              授权档位
            </label>
            <select
              id="scheduled-permission"
              className="text-input"
              value={taskForm.permissionMode}
              onChange={(event) =>
                setTaskForm({
                  ...taskForm,
                  permissionMode: event.target.value as PermissionMode,
                })
              }
            >
              {PERMISSION_OPTIONS.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
            </select>
            {taskForm.permissionMode === 'full' ? (
              <p className="form-error">
                警告：完全权限下写入与命令执行无人值守直接运行，不弹审批，命令不是沙箱。请确认提示词可信再选。
              </p>
            ) : (
              <p className="field-hint">
                默认工作区内修改：项目内写文件自动执行；命令执行等需要审批的工具无人值守时自动拒绝并记录。
              </p>
            )}
            <label className="field-label" htmlFor="scheduled-missed">
              错过执行（关机期间）
            </label>
            <select
              id="scheduled-missed"
              className="text-input"
              value={taskForm.missedPolicy}
              onChange={(event) =>
                setTaskForm({
                  ...taskForm,
                  missedPolicy: event.target.value as 'skip' | 'run-once',
                })
              }
            >
              <option value="skip">跳过并记录（默认）</option>
              <option value="run-once">重启后补跑一次</option>
            </select>
            <div className="scheduled-enabled-row">
              <span>启用</span>
              <Switch
                checked={taskForm.enabled}
                label="启用定时任务"
                onChange={() => setTaskForm({ ...taskForm, enabled: !taskForm.enabled })}
              />
            </div>
            <div className="modal-actions">
              <button
                type="button"
                className="button button-secondary"
                onClick={() => setTaskForm(null)}
              >
                取消
              </button>
              <button type="submit" className="button button-primary" disabled={taskBusy}>
                {taskBusy ? '保存中…' : '保存'}
              </button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}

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
  Save,
  Server,
  ShieldCheck,
  Smartphone,
} from 'lucide-react';
import { Badge, Tabs } from '../components';
import { request } from '../runtime';
import { PERMISSION_LABEL, type PermissionMode } from '../tools-runtime';
import type { StatusTab } from '../domain/types';

// Real status page (no demo data): tasks = in-flight generations +
// tool-call logs, permissions = live permission tier / tool switches /
// DSHA capability state, devices = this host + DSHA bridge, memory =
// the actual SYSTEM/SOUL/MEMORY.md files that get injected on send.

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
interface StatusData {
  tasks: {
    active: { id: string; conversationId: string; model: string | null; startedAt: string }[];
    logs: ToolLog[];
    scheduledNote: string;
  };
  permissions: {
    permissionMode: PermissionMode;
    inferenceChannel: string;
    toolRoundLimit: number | null;
    toolsByKind: Record<string, { total: number; enabled: number }>;
    toolsTotal: number;
    toolsEnabled: number;
    dsha: { baseUrl: string; configured: boolean; tokenConfigured: boolean };
  };
  device: {
    platform: string;
    arch: string;
    node: string;
    version: string;
    uptimeSeconds: number;
    rootDirectory: string;
    dataDirectory: string;
    dsha: {
      configured: boolean;
      reachable: boolean;
      protocol: number | null;
      compatible?: boolean;
      baseUrl?: string;
      message?: string;
    };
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
  dsha: 'DSHA 设备工具',
  skill: '技能工具',
  mcp: 'MCP 工具',
};

function formatUptime(seconds: number) {
  if (seconds < 60) return `${seconds} 秒`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟`;
  return `${Math.floor(seconds / 3600)} 小时 ${Math.floor((seconds % 3600) / 60)} 分钟`;
}

export function StatusPage({
  notify,
  activeTab: tab,
  onTabChange: setTab,
  projectId,
  onOpenSettings,
}: {
  notify: (text: string) => void;
  activeTab: StatusTab;
  onTabChange: (tab: StatusTab) => void;
  projectId: string;
  onOpenSettings: () => void;
}) {
  const [data, setData] = useState<StatusData | null>(null);
  const [error, setError] = useState('');
  const [files, setFiles] = useState<PersonaFile[]>([]);
  const [selected, setSelected] = useState('global:soul');
  const [draft, setDraft] = useState('');
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmRestore, setConfirmRestore] = useState(false);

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
      setError('');
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : '状态加载失败。');
    }
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load]);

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

  const tabs = [
    { id: 'tasks' as const, label: '任务', icon: ListTodo, count: data?.tasks.active.length },
    { id: 'permissions' as const, label: '授权', icon: KeyRound },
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
              <div className="stats-grid">
                {[
                  { label: '进行中生成', value: data.tasks.active.length, icon: Activity },
                  {
                    label: '工具调用记录',
                    value: data.tasks.logs.length,
                    icon: ListTodo,
                  },
                  {
                    label: '调用成功',
                    value: data.tasks.logs.filter((log) => log.status === 'succeeded').length,
                    icon: CheckCircle2,
                  },
                  {
                    label: '失败/拒绝',
                    value: data.tasks.logs.filter((log) =>
                      ['failed', 'denied', 'timeout'].includes(log.status ?? ''),
                    ).length,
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
              {data.tasks.active.length > 0 ? (
                <div className="task-list">
                  {data.tasks.active.map((task) => (
                    <article className="task-card" key={task.id}>
                      <span className="task-symbol purple">
                        <Activity size={21} />
                      </span>
                      <div className="task-content">
                        <div className="task-title">
                          <h3>正在生成回复</h3>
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
              ) : (
                <div className="empty-list">
                  <ListTodo size={28} />
                  <h3>当前没有进行中的生成</h3>
                  <p>在对话页发送消息后，这里会显示真实的进行中任务。</p>
                </div>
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
                          <h3>{log.tool ?? '工具'}</h3>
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
              <div className="subtle-notice">
                <Clock3 size={14} />
                {data.tasks.scheduledNote}
              </div>
            </>
          )}
          {tab === 'permissions' && (
            <>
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
                        {kind === 'dsha'
                          ? data.permissions.dsha.configured
                            ? ' · DSHA 桥已配置'
                            : ' · DSHA 桥未配置，设备工具不可用'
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
                  <Badge>
                    <span className="offline-dot" />
                    预留
                  </Badge>
                </div>
                <span className="card-eyebrow">自有本机桥 · 直连</span>
                <h3>自有桥（待写）</h3>
                <p>
                  目标形态：脱离第三方 Agent，M-Aigent 直连本机、单独写桥。
                  桥层是独立适配模块，换自有桥只换适配层，不动核心。
                </p>
                <div className="capability-tags">
                  <span>状态位预留</span>
                  <span>尚未接入</span>
                </div>
              </article>
              <article className="device-card">
                <div className="card-topline">
                  <span className="device-icon teal">
                    <Smartphone size={25} strokeWidth={1.5} />
                  </span>
                  <Badge tone={data.device.dsha.reachable ? 'green' : 'gray'}>
                    {data.device.dsha.reachable
                      ? '桥已连接'
                      : data.device.dsha.configured
                        ? '已配置未连通'
                        : '未配置'}
                  </Badge>
                </div>
                <span className="card-eyebrow">过渡通道 · 可移除</span>
                <h3>DSHA 设备桥（过渡）</h3>
                <p>
                  {data.device.dsha.message ??
                    (data.device.dsha.reachable
                      ? `协议 BRIDGE_PROTOCOL=${data.device.dsha.protocol ?? '未知'}`
                      : '在设置「工具与审批」填桥地址与 token 后可用。')}
                </p>
                <div className="capability-tags">
                  <span>{data.device.dsha.baseUrl ?? 'http://127.0.0.1:3090'}</span>
                  <span>过渡通道，后续移除</span>
                  <span>
                    协议 {data.device.dsha.protocol ?? '未知'}
                    {data.device.dsha.compatible ? ' · 兼容' : ''}
                  </span>
                </div>
                <button type="button" className="card-footer-button" onClick={onOpenSettings}>
                  去设置配置
                </button>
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
    </div>
  );
}

import { useCallback, useEffect, useState } from 'react';
import {
  ArrowUpRight,
  Brain,
  Code2,
  Folder,
  Globe2,
  History,
  Layers3,
  Plug,
  RefreshCw,
  Search,
  ShieldCheck,
  Terminal,
  TriangleAlert,
  Wrench,
  Smartphone,
} from 'lucide-react';
import { Badge, Modal, Switch, Tabs } from '../components';
import {
  PERMISSION_LABEL,
  RISK_LABEL,
  RISK_TONE,
  TOOL_STEP_STATUS_LABEL,
  formatToolDuration,
  loadCapabilities,
  loadDshaStatus,
  loadOwnBridgeStatus,
  loadToolLogs,
  updateToolSettings,
  type Capabilities,
  type CatalogTool,
  type DshaStatus,
  type OwnBridgeStatus,
  type ToolLogEntry,
} from '../tools-runtime';

type ToolTab = 'builtin' | 'bridge' | 'dsha' | 'mcp' | 'skill' | 'logs';
const tabs = [
  { id: 'builtin' as const, label: '内置', icon: Layers3 },
  { id: 'bridge' as const, label: '自有桥', icon: Smartphone },
  { id: 'dsha' as const, label: 'DSHA（过渡）', icon: Smartphone },
  { id: 'mcp' as const, label: 'MCP', icon: Plug },
  { id: 'skill' as const, label: '技能', icon: Brain },
  { id: 'logs' as const, label: '调用日志', icon: History },
];
const tabNames: Record<ToolTab, string> = {
  builtin: '内置工具',
  bridge: '自有桥工具',
  dsha: 'DSHA 桥工具（过渡）',
  mcp: 'MCP 工具',
  skill: '技能',
  logs: '调用日志',
};

function toolIcon(name: string) {
  if (name.startsWith('android_') || name.startsWith('app_') || name.startsWith('host_'))
    return Smartphone;
  if (name.startsWith('file_') || name.includes('workspace')) return Folder;
  if (name.startsWith('shell') || name.includes('exec')) return Terminal;
  if (name.startsWith('skill')) return Brain;
  if (name.includes('search') || name.includes('web') || name.includes('fetch')) return Globe2;
  if (name.includes('code')) return Code2;
  return Wrench;
}

function formatLogTime(at: string) {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return at || '—';
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

export function ToolsPage({ hints, notify }: { hints: boolean; notify: (text: string) => void }) {
  const [tab, setTab] = useState<ToolTab>('builtin');
  const [query, setQuery] = useState('');
  const [capabilities, setCapabilities] = useState<Capabilities | null>(null);
  const [logs, setLogs] = useState<ToolLogEntry[] | null>(null);
  const [error, setError] = useState('');
  const [logsError, setLogsError] = useState('');
  const [loading, setLoading] = useState(true);
  const [logsLoading, setLogsLoading] = useState(false);
  const [detailKey, setDetailKey] = useState<string | null>(null);
  const [toggling, setToggling] = useState<Set<string>>(new Set());
  const [dshaStatus, setDshaStatus] = useState<DshaStatus | null>(null);
  const [bridgeStatus, setBridgeStatus] = useState<OwnBridgeStatus | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const result = await loadCapabilities();
      setCapabilities(result);
      setError('');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '工具目录读取失败。');
    } finally {
      setLoading(false);
    }
  }, []);
  const loadLogs = useCallback(async () => {
    setLogsLoading(true);
    try {
      setLogs(await loadToolLogs(100));
      setLogsError('');
    } catch (failure) {
      setLogsError(failure instanceof Error ? failure.message : '调用日志读取失败。');
    } finally {
      setLogsLoading(false);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (tab === 'logs' && logs === null && !logsLoading) void loadLogs();
  }, [tab, logs, logsLoading, loadLogs]);
  useEffect(() => {
    // Feature detection: opening the DSHA tab probes /app/version.
    if (tab === 'dsha')
      loadDshaStatus(true)
        .then(setDshaStatus)
        .catch(() => setDshaStatus(null));
    if (tab === 'bridge')
      loadOwnBridgeStatus(true)
        .then(setBridgeStatus)
        .catch(() => setBridgeStatus(null));
  }, [tab]);

  const tools = capabilities?.tools ?? [];
  const skills = capabilities?.skills.skills ?? [];
  const detail = tools.find((tool) => tool.key === detailKey) ?? null;
  const matches = (text: string) => text.toLowerCase().includes(query.trim().toLowerCase());
  const selectedTools =
    tab === 'builtin' || tab === 'bridge' || tab === 'dsha' || tab === 'mcp'
      ? tools.filter((tool) => tool.kind === tab && matches(`${tool.name}${tool.description}`))
      : [];
  // Skill-kind tools (skill.load / skill.resource.read) belong with the
  // skill list; they keep their enable switches there.
  const skillTools = tools.filter((tool) => tool.kind === 'skill');
  const selectedSkills = skills.filter((skill) => matches(`${skill.name}${skill.description}`));
  const counts: Record<ToolTab, number | undefined> = {
    builtin: capabilities ? tools.filter((tool) => tool.kind === 'builtin').length : undefined,
    bridge: capabilities ? tools.filter((tool) => tool.kind === 'bridge').length : undefined,
    dsha: capabilities ? tools.filter((tool) => tool.kind === 'dsha').length : undefined,
    mcp: capabilities ? tools.filter((tool) => tool.kind === 'mcp').length : undefined,
    skill: capabilities ? skills.length : undefined,
    logs: logs ? logs.length : undefined,
  };

  async function toggleTool(tool: CatalogTool) {
    if (toggling.has(tool.key)) return;
    const nextEnabled = !(tool.enabledPreference ?? tool.enabled);
    setToggling((current) => new Set(current).add(tool.key));
    // Optimistic flip; roll back and say so if the backend rejects it.
    setCapabilities((current) =>
      current
        ? {
            ...current,
            tools: current.tools.map((item) =>
              item.key === tool.key
                ? {
                    ...item,
                    enabledPreference: nextEnabled,
                    enabled: nextEnabled && item.available !== false,
                  }
                : item,
            ),
          }
        : current,
    );
    try {
      const settings = await updateToolSettings({
        tools: { [tool.key]: { enabled: nextEnabled } },
      });
      const saved = settings.tools[tool.key]?.enabled ?? nextEnabled;
      setCapabilities((current) =>
        current
          ? {
              ...current,
              approvalMode: settings.approvalMode,
              toolsEnabledDefault: settings.toolsEnabledDefault,
              tools: current.tools.map((item) =>
                item.key === tool.key
                  ? {
                      ...item,
                      enabledPreference: saved,
                      enabled: saved && item.available !== false,
                    }
                  : item,
              ),
            }
          : current,
      );
      notify(`工具 ${tool.name} 已${saved ? '启用' : '停用'}，设置已保存到后端。`);
    } catch (failure) {
      setCapabilities((current) =>
        current
          ? {
              ...current,
              tools: current.tools.map((item) =>
                item.key === tool.key
                  ? { ...item, enabled: tool.enabled, enabledPreference: tool.enabledPreference }
                  : item,
              ),
            }
          : current,
      );
      notify(
        `工具 ${tool.name} 启停保存失败，已恢复原状态：${
          failure instanceof Error ? failure.message : '请重试。'
        }`,
      );
    } finally {
      setToggling((current) => {
        const next = new Set(current);
        next.delete(tool.key);
        return next;
      });
    }
  }

  function toolCard(tool: CatalogTool, index: number) {
    const Icon = toolIcon(tool.name);
    return (
      <article className={`tool-card${tool.enabled ? '' : ' tool-card-disabled'}`} key={tool.key}>
        <div className="card-topline">
          <span className={`tool-icon ${['purple', 'teal', 'amber', 'blue'][index % 4]}`}>
            <Icon size={25} strokeWidth={1.5} />
          </span>
          <Badge tone={RISK_TONE[tool.risk]}>{RISK_LABEL[tool.risk]}</Badge>
        </div>
        <h3 className="monospace">{tool.name}</h3>
        {hints && <p>{tool.description || '后端未提供说明。'}</p>}
        <div className="tool-detail">
          <ShieldCheck size={12} />
          <span>
            {tool.available === false
              ? (tool.unavailableReason ?? '不可用')
              : tool.enabled
                ? '已启用'
                : '已停用'}{' '}
            · 副作用 {tool.sideEffects}
            {tool.requiresApproval ? ' · 需审批' : ''}
          </span>
        </div>
        <div className="tool-card-footer">
          <Switch
            checked={tool.enabledPreference ?? tool.enabled}
            disabled={toggling.has(tool.key)}
            label={`${(tool.enabledPreference ?? tool.enabled) ? '停用' : '启用'}工具 ${tool.name}`}
            onChange={() => void toggleTool(tool)}
          />
          <button
            type="button"
            aria-label={`查看工具详情 ${tool.name}`}
            onClick={() => setDetailKey(tool.key)}
          >
            参数与说明
            <ArrowUpRight size={14} />
          </button>
        </div>
      </article>
    );
  }

  return (
    <div className="page-container tools-page">
      <h1 className="sr-only">工具</h1>
      <div className="page-toolbar">
        <Tabs
          items={tabs.map((item) => ({ ...item, count: counts[item.id] }))}
          active={tab}
          onChange={(next) => {
            setTab(next);
            setQuery('');
          }}
          label="工具分类"
        />
        {tab === 'logs' ? (
          <button
            className="button button-secondary button-small"
            type="button"
            disabled={logsLoading}
            onClick={() => void loadLogs()}
          >
            <RefreshCw size={14} />
            {logsLoading ? '刷新中…' : '刷新日志'}
          </button>
        ) : (
          <button
            className="button button-secondary button-small"
            type="button"
            disabled={loading}
            onClick={() => void load()}
          >
            <RefreshCw size={14} />
            {loading ? '读取中…' : '刷新目录'}
          </button>
        )}
      </div>
      <div className="tab-panel" role="tabpanel" aria-label={tabNames[tab]}>
        {error && tab !== 'logs' ? (
          <div className="empty-list tools-error" role="alert">
            <TriangleAlert size={28} />
            <h3>工具目录读取失败</h3>
            <p>{error}</p>
            <button
              type="button"
              className="button button-primary button-small"
              onClick={() => void load()}
            >
              重试
            </button>
          </div>
        ) : tab === 'logs' ? (
          <>
            <div className="list-toolbar">
              <div className="section-counter">
                <h2>调用日志</h2>
                <span>{logs ? `${logs.length} 条 · 最近在前 · 参数摘要已脱敏` : '读取中…'}</span>
              </div>
            </div>
            {logsError ? (
              <div className="empty-list tools-error" role="alert">
                <TriangleAlert size={28} />
                <h3>调用日志读取失败</h3>
                <p>{logsError}</p>
                <button
                  type="button"
                  className="button button-primary button-small"
                  onClick={() => void loadLogs()}
                >
                  重试
                </button>
              </div>
            ) : logs && logs.length === 0 ? (
              <div className="empty-list">
                <History size={28} />
                <h3>还没有工具调用记录</h3>
                <p>在对话里开启工具并让助手调用后，记录会出现在这里。</p>
              </div>
            ) : (
              <div className="tool-log-list">
                {(logs ?? []).map((log) => (
                  <article className="tool-log-row" key={log.id}>
                    <div className="tool-log-main">
                      <span className="tool-log-name monospace">{log.tool}</span>
                      <Badge
                        tone={
                          log.status === 'succeeded'
                            ? 'green'
                            : log.status === 'denied' || log.status === 'timeout'
                              ? 'amber'
                              : 'purple'
                        }
                      >
                        {TOOL_STEP_STATUS_LABEL[log.status] ?? log.status}
                      </Badge>
                      <span className="tool-log-time">{formatLogTime(log.at)}</span>
                      <span className="tool-log-duration">
                        {formatToolDuration(log.durationMs)}
                      </span>
                    </div>
                    {log.argumentsSummary && (
                      <p className="tool-log-args monospace">{log.argumentsSummary}</p>
                    )}
                    {log.summary && <p className="tool-log-summary">{log.summary}</p>}
                  </article>
                ))}
              </div>
            )}
          </>
        ) : (
          <>
            <p className="panel-note">
              {loading && !capabilities
                ? '正在从后端读取真实工具目录…'
                : `真实后端目录 · 授权档位：${PERMISSION_LABEL[capabilities?.permissionMode ?? 'auto-review']}${capabilities?.agentLoopConnected ? ' · Agent 工具循环已连接' : ''}`}
            </p>
            <div className="list-toolbar">
              <div className="section-counter">
                <h2>{tabNames[tab]}</h2>
                <span>
                  {tab === 'skill'
                    ? `${selectedSkills.length} 个技能`
                    : `${selectedTools.length} 个工具`}
                </span>
              </div>
              <label className="search-input tools-search">
                <Search size={15} />
                <input
                  aria-label="搜索工具"
                  placeholder="搜索工具…"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
              </label>
            </div>
            {tab === 'dsha' && (
              <div className="empty-list">
                <Smartphone size={28} />
                <h3>
                  {!dshaStatus
                    ? '正在检测 DSHA 桥…'
                    : !dshaStatus.configured
                      ? 'DSHA 桥未配置'
                      : dshaStatus.reachable && dshaStatus.compatible
                        ? 'DSHA 桥已连接'
                        : 'DSHA 桥不可用'}
                </h3>
                <p>
                  {dshaStatus
                    ? `${dshaStatus.message}（${dshaStatus.baseUrl}${dshaStatus.protocol !== null ? ` · BRIDGE_PROTOCOL=${dshaStatus.protocol}` : ''}）在设置「工具与审批」填写桥地址与 token；只读工具默认开启，动作类需审批。`
                    : '通过 /app/version 做特性检测。'}
                </p>
              </div>
            )}
            {tab === 'bridge' && (
              <div className="empty-list">
                <Smartphone size={28} />
                <h3>
                  {!bridgeStatus
                    ? '正在检测自有桥…'
                    : bridgeStatus.reachable && bridgeStatus.compatible
                      ? '自有桥宿主已连接'
                      : '自有桥宿主待接入'}
                </h3>
                <p>
                  {bridgeStatus
                    ? `${bridgeStatus.message}（${bridgeStatus.baseUrl}）服务守护：${
                        bridgeStatus.service?.guardian.running
                          ? `运行中（进程 ${bridgeStatus.service.guardian.pid}），服务被杀会自动拉回`
                          : '未运行，可在状态页设备页签开启'
                      }。真机能力（截屏/点击等）待宿主 App 接入，接入前工具如实不可用；DSHA 为过渡通道。`
                    : '通过 /bridge/v1/health 做特性检测。'}
                </p>
              </div>
            )}
            {tab === 'mcp' && capabilities && capabilities.mcpConnections.length === 0 && (
              <div className="empty-list">
                <Plug size={28} />
                <h3>尚未连接 MCP 服务</h3>
                <p>
                  MCP
                  连接来自可信本机配置（MAIGENT_CAPABILITIES_CONFIG），不在页面里填写启动命令。配置并重启服务后，连接与工具会出现在这里。
                </p>
              </div>
            )}
            {tab === 'mcp' && capabilities && capabilities.mcpConnections.length > 0 && (
              <div className="mcp-connection-list">
                {capabilities.mcpConnections.map((connection) => (
                  <div className="mcp-connection-row" key={connection.id}>
                    <Plug size={14} />
                    <span className="monospace">{connection.label ?? connection.id}</span>
                    <Badge tone={connection.status === 'connected' ? 'green' : 'amber'}>
                      {connection.status ?? '未知状态'}
                    </Badge>
                    <span className="mcp-connection-meta">
                      {connection.transport ?? ''}
                      {typeof connection.toolCount === 'number'
                        ? ` · ${connection.toolCount} 个工具`
                        : ''}
                      {connection.diagnostic?.message ? ` · ${connection.diagnostic.message}` : ''}
                    </span>
                  </div>
                ))}
              </div>
            )}
            {tab === 'skill' ? (
              <>
                {selectedSkills.length === 0 && !loading ? (
                  <div className="empty-list">
                    <Brain size={28} />
                    <h3>{query ? '还没有找到这个技能' : '还没有发现技能'}</h3>
                    <p>
                      {query
                        ? '试试另一个关键词。'
                        : '技能来自可信本机配置的技能目录，放入 SKILL.md 后刷新目录即可看到。'}
                    </p>
                  </div>
                ) : (
                  <div className="tool-grid">
                    {selectedSkills.map((skill, index) => (
                      <article className="tool-card" key={`${skill.sourceId}:${skill.name}`}>
                        <div className="card-topline">
                          <span
                            className={`tool-icon ${['purple', 'teal', 'amber', 'blue'][index % 4]}`}
                          >
                            <Brain size={25} strokeWidth={1.5} />
                          </span>
                          <Badge tone="purple">技能</Badge>
                        </div>
                        <h3>{skill.name}</h3>
                        {hints && <p>{skill.description || '后端未提供说明。'}</p>}
                        <div className="tool-detail">
                          <ShieldCheck size={12} />
                          <span>来源 {skill.sourceId || '未知'}</span>
                        </div>
                      </article>
                    ))}
                  </div>
                )}
                {skillTools.length > 0 && (
                  <>
                    <div className="list-toolbar tool-subheading">
                      <div className="section-counter">
                        <h2>技能工具</h2>
                        <span>助手加载技能时调用，可单独启停</span>
                      </div>
                    </div>
                    <div className="tool-grid">{skillTools.map(toolCard)}</div>
                  </>
                )}
              </>
            ) : selectedTools.length === 0 && !loading ? (
              <div className="empty-list">
                <Search size={28} />
                <h3>{query ? '还没有找到这个工具' : '这一类还没有工具'}</h3>
                <p>{query ? '试试另一个关键词。' : '后端目录里暂时没有这类工具。'}</p>
              </div>
            ) : (
              <div className="tool-grid">{selectedTools.map(toolCard)}</div>
            )}
            <div className="subtle-notice">
              <ShieldCheck size={14} />
              启停与授权档位保存在后端；授权规则在「设置 · 工具与审批」或对话输入框盾牌菜单里调整。
            </div>
          </>
        )}
      </div>
      {detail && (
        <Modal
          title={detail.name}
          subtitle={`${tabNames[detail.kind]} · ${RISK_LABEL[detail.risk]} · ${detail.enabled ? '已启用' : '已停用'}`}
          onClose={() => setDetailKey(null)}
        >
          <p className="detail-text">{detail.description || '后端未提供说明。'}</p>
          <div className="setting-row">
            <div className="setting-description">
              <h3>启用此工具</h3>
              <p>停用后助手在对话里将看不到也调不到它；设置保存在后端。</p>
            </div>
            <Switch
              checked={detail.enabled}
              disabled={toggling.has(detail.key)}
              label={`${detail.enabled ? '停用' : '启用'}工具 ${detail.name}`}
              onChange={() => void toggleTool(detail)}
            />
          </div>
          <h3 className="tool-schema-title">参数 Schema</h3>
          <pre className="tool-schema monospace" aria-label={`${detail.name} 参数 schema`}>
            {JSON.stringify(detail.inputSchema, null, 2)}
          </pre>
          <p className="field-hint">
            副作用：{detail.sideEffects} · 风险等级：{RISK_LABEL[detail.risk]}
            {detail.risk !== 'read'
              ? '。授权档位决定它自动执行、弹审批卡还是被拒绝。'
              : '。只读工具自动执行，不需要批准。'}
          </p>
          <button
            type="button"
            className="button button-primary full-width"
            onClick={() => setDetailKey(null)}
          >
            完成
          </button>
        </Modal>
      )}
    </div>
  );
}

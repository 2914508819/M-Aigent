import { useEffect, useState } from 'react';
import {
  Check,
  Download,
  Folder,
  Laptop,
  Moon,
  Monitor,
  Palette,
  RotateCcw,
  Info,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Sun,
  Wrench,
} from 'lucide-react';
import { Badge, Modal, Switch } from '../components';
import type {
  EnterBehavior,
  Settings,
  Theme,
  UiScale,
  UpdateWorkspace,
  WorkspaceState,
} from '../domain/types';
import { LEGACY_KEY, STORAGE_KEY } from '../store';
import { OUTBOX_KEY } from '../useConversations';
import {
  PERMISSION_OPTIONS,
  loadOwnBridgeStatus,
  loadToolSettings,
  updateToolSettings,
  type InferenceChannel,
  SUBAGENT_LIMIT_OPTIONS,
  SUMMARY_EVERY_OPTIONS,
  SUMMARY_KEEP_OPTIONS,
  TOOL_ROUND_LIMIT_OPTIONS,
  type ToolSettings,
} from '../tools-runtime';

interface AboutInfo {
  app: { name: string; version: string };
  magpie: {
    version: string;
    built: boolean;
    sourceCommit: string | null;
    pinnedVersion: string | null;
    goVersion: string | null;
    target: string;
  };
  node: string;
  platform: string;
  projectDirectory: string;
  dataDirectory: string;
  busy: string | null;
}
interface UpdateStep {
  id: string;
  label: string;
  status: 'running' | 'done' | 'failed' | 'skipped';
  detail?: string;
}
interface UpdateResult {
  kind: string;
  message: string;
  updateAvailable?: boolean;
  updated?: boolean;
  restarting?: boolean;
  bootId?: string;
  steps?: UpdateStep[];
  output?: string;
  info?: AboutInfo;
}

async function aboutRequest<T>(path: string, method: 'GET' | 'POST'): Promise<T> {
  const response = await fetch(path, {
    method,
    cache: 'no-store',
    headers:
      method === 'POST' ? { 'Content-Type': 'application/json', 'X-M-Aigent': '1' } : undefined,
    body: method === 'POST' ? '{}' : undefined,
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || '请求失败，请确认服务已启动。');
  return result as T;
}

async function streamAppUpdate(onStep: (step: UpdateStep) => void): Promise<UpdateResult> {
  const response = await fetch('/api/about/update-app/stream', {
    method: 'POST',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json', 'X-M-Aigent': '1' },
    body: '{}',
  });
  if (!response.ok || !response.body) {
    const result = await response.json().catch(() => ({}));
    throw new Error(result.error || '更新请求失败，请确认服务已启动。');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let done: UpdateResult | null = null;
  for (;;) {
    const { value, done: finished } = await reader.read();
    if (finished) break;
    buffer += decoder.decode(value, { stream: true });
    let boundary = buffer.indexOf('\n\n');
    while (boundary >= 0) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const event = /^event: (.+)$/m.exec(frame)?.[1];
      const data = /^data: (.+)$/m.exec(frame)?.[1];
      if (event && data) {
        const parsed = JSON.parse(data);
        if (event === 'step') onStep(parsed as UpdateStep);
        else if (event === 'done') done = parsed as UpdateResult;
        else if (event === 'error') throw new Error(parsed.error || '更新失败。');
      }
      boundary = buffer.indexOf('\n\n');
    }
  }
  if (!done) throw new Error('更新连接中断，请查看服务日志后重试。');
  return done;
}

async function waitForRestart(previousBootId?: string): Promise<boolean> {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    try {
      const response = await fetch('/api/health', { cache: 'no-store' });
      if (!response.ok) continue;
      const health = await response.json().catch(() => null);
      if (health?.service === 'm-aigent' && health.bootId && health.bootId !== previousBootId)
        return true;
    } catch {
      /* server is restarting; keep polling */
    }
  }
  return false;
}

const UPDATE_OVERLAY_STEPS: Array<{ id: string; label: string }> = [
  { id: 'check', label: '检查更新' },
  { id: 'pull', label: '拉取最新代码' },
  { id: 'deps', label: '安装依赖' },
  { id: 'build', label: '构建前端' },
  { id: 'restart', label: '重启服务' },
  { id: 'wait', label: '等待服务恢复' },
];
const RESTART_OVERLAY_STEPS: Array<{ id: string; label: string }> = [
  { id: 'restart', label: '重启服务' },
  { id: 'wait', label: '等待服务恢复' },
];
type OverlayPhase = 'running' | 'failed' | 'done' | 'countdown';
interface UpdateOverlay {
  kind: 'update' | 'restart';
  phase: OverlayPhase;
  message: string;
  countdown: number;
}

function AboutSection({ notify }: { notify: (text: string) => void }) {
  const [info, setInfo] = useState<AboutInfo | null>(null);
  const [busy, setBusy] = useState('');
  const [result, setResult] = useState<UpdateResult | null>(null);
  const [error, setError] = useState('');
  const [steps, setSteps] = useState<UpdateStep[]>([]);
  const [overlay, setOverlay] = useState<UpdateOverlay | null>(null);
  useEffect(() => {
    if (overlay?.phase !== 'countdown') return;
    if (overlay.countdown <= 0) {
      try {
        window.location.reload();
      } catch {
        /* reload unavailable (tests); countdown text already shown */
      }
      return;
    }
    const timer = setTimeout(
      () =>
        setOverlay((current) =>
          current?.phase === 'countdown'
            ? { ...current, countdown: current.countdown - 1 }
            : current,
        ),
      1000,
    );
    return () => clearTimeout(timer);
  }, [overlay?.phase, overlay?.countdown]);
  useEffect(() => {
    let cancelled = false;
    aboutRequest<AboutInfo>('/api/about', 'GET')
      .then((value) => {
        if (!cancelled) setInfo(value);
      })
      .catch((failure) => {
        if (!cancelled) setError(failure instanceof Error ? failure.message : '版本信息读取失败。');
      });
    return () => {
      cancelled = true;
    };
  }, []);
  async function afterRestart(value: UpdateResult, kind: 'update' | 'restart') {
    setResult({
      ...value,
      message: '服务正在自动重启，正在等待恢复，恢复后页面将自动刷新…',
    });
    setSteps((current) => {
      const base =
        kind === 'restart'
          ? [
              { id: 'restart', label: '重启服务', status: 'done' as const },
              { id: 'wait', label: '等待服务恢复', status: 'running' as const },
            ]
          : [
              ...current.filter((item) => item.id !== 'wait'),
              { id: 'wait', label: '等待服务恢复', status: 'running' as const },
            ];
      return base;
    });
    setOverlay({
      kind,
      phase: 'running',
      message: '正在等待服务恢复…',
      countdown: 2,
    });
    const recovered = await waitForRestart(value.bootId);
    if (recovered) {
      setSteps((current) =>
        current.map((item) => (item.id === 'wait' ? { ...item, status: 'done' as const } : item)),
      );
      setOverlay({ kind, phase: 'countdown', message: value.message, countdown: 2 });
    } else {
      const message =
        '服务 120 秒内未恢复。请查看数据目录 logs/server.log，或手动运行启动脚本（start.sh / start.bat）。';
      setSteps((current) =>
        current.map((item) => (item.id === 'wait' ? { ...item, status: 'failed' as const } : item)),
      );
      setError(message);
      setOverlay({ kind, phase: 'failed', message, countdown: 2 });
    }
  }
  async function run(action: string, path: string) {
    setBusy(action);
    setError('');
    if (action === 'restart') {
      setSteps([{ id: 'restart', label: '重启服务', status: 'running' }]);
      setOverlay({ kind: 'restart', phase: 'running', message: '正在重启服务…', countdown: 2 });
    }
    try {
      const value = await aboutRequest<UpdateResult>(path, 'POST');
      setResult(value);
      if (value.info) setInfo(value.info);
      notify(value.message);
      if (value.restarting) await afterRestart(value, 'restart');
      else if (action === 'restart')
        setOverlay({ kind: 'restart', phase: 'done', message: value.message, countdown: 2 });
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : '操作失败。';
      setError(message);
      if (action === 'restart') {
        setSteps([{ id: 'restart', label: '重启服务', status: 'failed' }]);
        setOverlay({ kind: 'restart', phase: 'failed', message, countdown: 2 });
      }
    } finally {
      setBusy('');
    }
  }
  async function runUpdate() {
    setBusy('app');
    setError('');
    setSteps([{ id: 'check', label: '检查更新', status: 'running' }]);
    setOverlay({ kind: 'update', phase: 'running', message: '正在更新…', countdown: 2 });
    try {
      const value = await streamAppUpdate((entry) =>
        setSteps((current) => {
          const index = current.findIndex((item) => item.id === entry.id);
          if (index < 0) return [...current, entry];
          const next = [...current];
          next[index] = entry;
          return next;
        }),
      );
      if (value.steps) setSteps(value.steps);
      setResult(value);
      notify(value.message);
      if (value.restarting) await afterRestart(value, 'update');
      else if (value.updated)
        setOverlay({ kind: 'update', phase: 'done', message: value.message, countdown: 2 });
      else
        setOverlay({
          kind: 'update',
          phase: value.steps?.some((item) => item.status === 'failed') ? 'failed' : 'done',
          message: value.message,
          countdown: 2,
        });
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : '更新失败。';
      setError(message);
      setOverlay({ kind: 'update', phase: 'failed', message, countdown: 2 });
    } finally {
      setBusy('');
    }
  }
  const rows: Array<[string, string]> = info
    ? [
        ['M-Aigent 版本', info.app.version],
        [
          '内嵌 Magpie 版本',
          info.magpie.built ? info.magpie.version : `${info.magpie.version}（尚未构建）`,
        ],
        ['Magpie 固定源码提交', info.magpie.sourceCommit?.slice(0, 12) ?? '未知'],
        ['Magpie 构建 Go 版本', info.magpie.goVersion ?? '未知'],
        ['Node 版本', info.node],
        ['运行平台', info.platform],
        ['项目目录', info.projectDirectory],
        ['数据目录', info.dataDirectory],
      ]
    : [];
  const overlaySteps = overlay
    ? (overlay.kind === 'update' ? UPDATE_OVERLAY_STEPS : RESTART_OVERLAY_STEPS).map((base) => {
        const live = steps.find((item) => item.id === base.id);
        return live
          ? { ...live, label: live.label || base.label }
          : { ...base, status: 'pending' as const };
      })
    : [];
  const overlayProgress = overlay
    ? overlay.phase === 'countdown' || overlay.phase === 'done'
      ? 100
      : Math.round(
          (overlaySteps.reduce(
            (sum, item) =>
              sum +
              (item.status === 'done' || item.status === 'skipped'
                ? 1
                : item.status === 'running'
                  ? 0.5
                  : 0),
            0,
          ) /
            Math.max(overlaySteps.length, 1)) *
            100,
        )
    : 0;
  const overlayCurrent =
    overlaySteps.find((item) => item.status === 'running')?.label ??
    overlaySteps.find((item) => item.status === 'failed')?.label ??
    '';
  return (
    <section className="settings-section">
      {overlay && (
        <div
          className="update-overlay"
          role="dialog"
          aria-modal="true"
          aria-label={overlay.kind === 'update' ? '正在更新' : '正在重启服务'}
        >
          <div className="update-overlay-card">
            <h2>
              {overlay.phase === 'failed'
                ? overlay.kind === 'update'
                  ? '更新失败'
                  : '重启失败'
                : overlay.phase === 'countdown'
                  ? overlay.kind === 'update'
                    ? '更新完成'
                    : '重启完成'
                  : overlay.phase === 'done'
                    ? '已完成'
                    : overlay.kind === 'update'
                      ? '正在更新'
                      : '正在重启服务'}
            </h2>
            {overlay.phase === 'countdown' ? (
              <p className="update-overlay-message" role="status">
                {overlay.kind === 'update' ? '更新完成' : '重启完成'}，{overlay.countdown}{' '}
                秒后自动刷新
              </p>
            ) : (
              <p
                className="update-overlay-message"
                role={overlay.phase === 'failed' ? 'alert' : 'status'}
              >
                {overlay.phase === 'running' && overlayCurrent
                  ? `当前步骤：${overlayCurrent}`
                  : overlay.message}
              </p>
            )}
            <div
              className="update-progress"
              role="progressbar"
              aria-label="更新进度（按步骤估算）"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={overlayProgress}
            >
              <div className="update-progress-bar" style={{ width: `${overlayProgress}%` }} />
            </div>
            <p className="update-progress-note">进度按步骤估算 · {overlayProgress}%</p>
            <ol className="update-steps">
              {overlaySteps.map((entry) => (
                <li key={entry.id} data-status={entry.status}>
                  <span className="update-step-mark">
                    {entry.status === 'done'
                      ? '✓'
                      : entry.status === 'failed'
                        ? '✕'
                        : entry.status === 'skipped'
                          ? '–'
                          : entry.status === 'running'
                            ? '…'
                            : '·'}
                  </span>
                  {entry.label}
                  {'detail' in entry && entry.detail ? (
                    <span className="update-step-detail">{entry.detail}</span>
                  ) : null}
                </li>
              ))}
            </ol>
            {(overlay.phase === 'failed' || overlay.phase === 'done') && (
              <button
                type="button"
                className="button button-primary"
                onClick={() => setOverlay(null)}
              >
                关闭
              </button>
            )}
            {overlay.phase === 'countdown' && (
              <button
                type="button"
                className="button button-primary"
                onClick={() => {
                  try {
                    window.location.reload();
                  } catch {
                    /* ignore */
                  }
                }}
              >
                立即刷新
              </button>
            )}
          </div>
        </div>
      )}
      <div className="settings-section-heading">
        <span>
          <Info size={19} />
        </span>
        <div>
          <h2>关于与更新</h2>
        </div>
        {info && <Badge>v{info.app.version}</Badge>}
      </div>
      <div className="settings-card">
        {rows.map(([label, value]) => (
          <div className="setting-row about-row" key={label}>
            <div className="setting-description">
              <h3>{label}</h3>
            </div>
            <span className="about-value monospace">{value}</span>
          </div>
        ))}
        {!info && !error && (
          <div className="setting-row">
            <div className="setting-description">
              <p>正在读取版本信息…</p>
            </div>
          </div>
        )}
        <div className="setting-row about-update-row">
          <div className="setting-description">
            <h3>M-Aigent 更新</h3>
            <p>
              git
              仓库安装一键全自动更新：拉取代码、按需安装依赖、构建前端并自动重启，页面自动刷新；解压包安装请到仓库拉取最新包。
            </p>
          </div>
          <div className="about-actions">
            <button
              type="button"
              className="button button-secondary button-small"
              disabled={Boolean(busy)}
              onClick={() => void run('check', '/api/about/check-app-update')}
            >
              <RefreshCw size={14} />
              {busy === 'check' ? '正在检查…' : '检查更新'}
            </button>
            <button
              type="button"
              className="button button-secondary button-small"
              disabled={Boolean(busy)}
              onClick={() => void run('restart', '/api/about/restart')}
            >
              <RotateCcw size={14} />
              {busy === 'restart' ? '正在重启…' : '重启服务'}
            </button>
            {result?.updateAvailable && (
              <button
                type="button"
                className="button button-primary button-small"
                disabled={Boolean(busy)}
                onClick={() => void runUpdate()}
              >
                {busy === 'app' ? '正在全自动更新…' : '一键更新并自动重启'}
              </button>
            )}
          </div>
        </div>
        <div className="setting-row about-update-row">
          <div className="setting-description">
            <h3>内嵌 Magpie 更新</h3>
            <p>
              内嵌版不在 Magpie 界面里自更新。这里会按固定源码重建 Magpie
              二进制并重启它，需要本机有固定版 Go 工具链。
            </p>
          </div>
          <div className="about-actions">
            <button
              type="button"
              className="button button-secondary button-small"
              disabled={Boolean(busy)}
              onClick={() => void run('magpie', '/api/about/update-magpie')}
            >
              <RefreshCw size={14} />
              {busy === 'magpie' ? '正在构建 Magpie…' : '重建并更新 Magpie'}
            </button>
          </div>
        </div>
        {(result || error) && (
          <div className="platform-note about-result" role="status">
            <span>{error || result?.message}</span>
          </div>
        )}
      </div>
    </section>
  );
}

const CHANNEL_OPTIONS: Array<{ id: InferenceChannel; label: string; hint: string }> = [
  {
    id: 'direct',
    label: '直连',
    hint: '直连：请求直接打供应商，快；Magpie 只管供应商与模型，路由页看不到路由过程。',
  },
  {
    id: 'gateway',
    label: 'Magpie 代理',
    hint: 'Magpie 代理：请求走 Magpie 网关，路由页能看路由过程与调用记录；较慢，部分供应商可能失败，工具与图片按网关能力。',
  },
];

function ToolApprovalSection({ notify }: { notify: (text: string) => void }) {
  const [settings, setSettings] = useState<ToolSettings | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [bridgeUrl, setBridgeUrl] = useState('');
  const [bridgeToken, setBridgeToken] = useState('');
  const [bridgeTokenFile, setBridgeTokenFile] = useState('');
  const [bridgeMessage, setBridgeMessage] = useState('');
  const [connectorConfig, setConnectorConfig] = useState<Record<string, string>>({});
  const [connectorSecret, setConnectorSecret] = useState<Record<string, string>>({});
  useEffect(() => {
    if (settings) setBridgeUrl(settings.ownBridge.baseUrl);
  }, [settings?.ownBridge.baseUrl]);
  useEffect(() => {
    if (settings) setBridgeTokenFile(settings.ownBridge.tokenFile ?? '');
  }, [settings?.ownBridge.tokenFile]);
  const load = () => {
    setError('');
    loadToolSettings()
      .then(setSettings)
      .catch((failure) =>
        setError(failure instanceof Error ? failure.message : '工具设置读取失败。'),
      );
  };
  useEffect(load, []);
  async function save(patch: Parameters<typeof updateToolSettings>[0], label: string) {
    if (!settings || saving) return;
    const previous = settings;
    setSettings({
      ...settings,
      ...patch,
      ownBridge: settings.ownBridge,
      connectors: settings.connectors,
    });
    setSaving(true);
    try {
      const saved = await updateToolSettings(patch);
      setSettings(saved);
      setError('');
      notify(`${label}已保存到后端。`);
    } catch (failure) {
      setSettings(previous);
      const message = failure instanceof Error ? failure.message : '请重试。';
      setError(`${label}保存失败，已恢复原设置：${message}`);
      notify(`${label}保存失败，已恢复原设置。`);
    } finally {
      setSaving(false);
    }
  }
  return (
    <section className="settings-section">
      <div className="settings-section-heading">
        <span>
          <Wrench size={19} />
        </span>
        <div>
          <h2>工具与审批</h2>
        </div>
        <Badge>保存在后端</Badge>
      </div>
      <div className="settings-card">
        {error && !settings ? (
          <div className="setting-row">
            <div className="setting-description">
              <h3>工具设置读取失败</h3>
              <p role="alert">{error}</p>
            </div>
            <button type="button" className="button button-secondary button-small" onClick={load}>
              重试
            </button>
          </div>
        ) : !settings ? (
          <div className="setting-row">
            <div className="setting-description">
              <p>正在从后端读取工具设置…</p>
            </div>
          </div>
        ) : (
          <>
            <div className="setting-row approval-mode-row">
              <div className="setting-description">
                <h3>推理通道</h3>
                <p>
                  直连快，但 Magpie 路由页看不到路由过程；Magpie
                  代理走网关，路由页能看路由过程，较慢且部分供应商可能失败。切换即时生效，不用重启。
                </p>
              </div>
              <div className="ui-scale-options" role="radiogroup" aria-label="推理通道">
                {CHANNEL_OPTIONS.map(({ id, label }) => (
                  <button
                    type="button"
                    key={id}
                    role="radio"
                    aria-checked={settings.inferenceChannel === id}
                    disabled={saving}
                    className={`ui-scale-option ${settings.inferenceChannel === id ? 'selected' : ''}`}
                    onClick={() => void save({ inferenceChannel: id }, `推理通道「${label}」`)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            <div className="platform-note">
              <ShieldCheck size={16} />
              <span>
                {CHANNEL_OPTIONS.find((option) => option.id === settings.inferenceChannel)?.hint}
              </span>
            </div>
            <div className="setting-row approval-mode-row">
              <div className="setting-description">
                <h3>工具轮次上限</h3>
                <p>
                  每轮对话最多执行多少轮工具调用，默认 50
                  轮。防无限循环主要靠重复检测：同一工具相同参数连续调用、或工具连续失败会提前停止并说明；接近上限时会提示
                  AI 收尾。「不限」只去掉次数上限，重复检测仍然生效。
                </p>
              </div>
              <div className="ui-scale-options" role="radiogroup" aria-label="工具轮次上限">
                {TOOL_ROUND_LIMIT_OPTIONS.map(({ id, label }) => (
                  <button
                    type="button"
                    key={label}
                    role="radio"
                    aria-checked={settings.toolRoundLimit === id}
                    disabled={saving}
                    className={`ui-scale-option ${settings.toolRoundLimit === id ? 'selected' : ''}`}
                    onClick={() => void save({ toolRoundLimit: id }, `工具轮次上限「${label}」`)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            <div className="setting-row approval-mode-row">
              <div className="setting-description">
                <h3>子代理并发上限</h3>
                <p>
                  主对话可派子代理在后台并行干活，完成后交接回主对话。默认同时 3
                  个，子代理不能再派子代理（深度上限 1），授权档位直接继承主对话。
                </p>
              </div>
              <div className="ui-scale-options" role="radiogroup" aria-label="子代理并发上限">
                {SUBAGENT_LIMIT_OPTIONS.map(({ id, label }) => (
                  <button
                    type="button"
                    key={label}
                    role="radio"
                    aria-checked={settings.subagentLimit === id}
                    disabled={saving}
                    className={`ui-scale-option ${settings.subagentLimit === id ? 'selected' : ''}`}
                    onClick={() => void save({ subagentLimit: id }, `子代理并发上限「${label}」`)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            <div className="setting-row approval-mode-row">
              <div className="setting-description">
                <h3>滚动摘要</h3>
                <p>
                  每满若干轮把旧对话压成一段摘要（决定/事实/待办/纠正），最近几轮永远原文携带，原文不删、点提示可看可撤销。未摘要内容超
                  3 万字会提前压。
                </p>
              </div>
              <div className="ui-scale-options" role="radiogroup" aria-label="每几轮总结">
                {SUMMARY_EVERY_OPTIONS.map(({ id, label }) => (
                  <button
                    type="button"
                    key={label}
                    role="radio"
                    aria-checked={settings.summaryEveryRounds === id}
                    disabled={saving}
                    className={`ui-scale-option ${settings.summaryEveryRounds === id ? 'selected' : ''}`}
                    onClick={() => void save({ summaryEveryRounds: id }, `每 ${label}总结`)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div className="ui-scale-options" role="radiogroup" aria-label="保留最近几轮原文">
                {SUMMARY_KEEP_OPTIONS.map(({ id, label }) => (
                  <button
                    type="button"
                    key={label}
                    role="radio"
                    aria-checked={settings.summaryKeepRecentRounds === id}
                    disabled={saving}
                    className={`ui-scale-option ${settings.summaryKeepRecentRounds === id ? 'selected' : ''}`}
                    onClick={() =>
                      void save({ summaryKeepRecentRounds: id }, `保留最近 ${label}原文`)
                    }
                  >
                    留{label}
                  </button>
                ))}
              </div>
            </div>
            <div className="setting-row">
              <div className="setting-description">
                <h3>任务结束通知</h3>
                <p>
                  后台子代理任务完成或失败、且 App
                  不在前台时，发一条系统通知（点开定位到对应主对话）；App
                  正在前台时不弹。审批申请不受影响，仍在应用内弹出。默认开。
                </p>
              </div>
              <Switch
                checked={settings.taskEndNotification}
                disabled={saving}
                label="任务结束通知"
                onChange={() =>
                  void save(
                    { taskEndNotification: !settings.taskEndNotification },
                    `任务结束通知「${settings.taskEndNotification ? '关' : '开'}」`,
                  )
                }
              />
            </div>
            <div className="setting-row">
              <div className="setting-description">
                <h3>回复完成通知</h3>
                <p>
                  对话回复完成、且 App
                  不在前台时，发一条系统通知（标题「当前有一个对话已完成回复」，正文截取回复最后一条，点开定位到该对话，也可直接在通知里回复）；App
                  正在前台时不弹。默认开。
                </p>
              </div>
              <Switch
                checked={settings.replyDoneNotification}
                disabled={saving}
                label="回复完成通知"
                onChange={() =>
                  void save(
                    { replyDoneNotification: !settings.replyDoneNotification },
                    `回复完成通知「${settings.replyDoneNotification ? '关' : '开'}」`,
                  )
                }
              />
            </div>
            <div className="setting-row approval-mode-row">
              <div className="setting-description">
                <h3>授权档位</h3>
                <p>
                  与对话输入框的盾牌菜单同一套：仅可查看 / 工作区内修改 / 完全权限 / Auto review /
                  关闭工具。这里改的是全局默认，每个对话可在输入框单独覆盖。命令不是沙箱，会以当前用户权限在本机运行，「完全权限」请谨慎。
                </p>
              </div>
              <div className="ui-scale-options" role="radiogroup" aria-label="授权档位">
                {PERMISSION_OPTIONS.map(({ id, label, exp }) => (
                  <button
                    type="button"
                    key={id}
                    role="radio"
                    aria-checked={settings.permissionMode === id}
                    disabled={saving}
                    className={`ui-scale-option ${settings.permissionMode === id ? 'selected' : ''}`}
                    onClick={() => void save({ permissionMode: id }, `授权档位「${label}」`)}
                  >
                    {label}
                    {exp ? ' EXP' : ''}
                  </button>
                ))}
              </div>
            </div>
            <div className="platform-note">
              <ShieldCheck size={16} />
              <span>
                {PERMISSION_OPTIONS.find((option) => option.id === settings.permissionMode)?.hint}
                审批超时 120 秒默认拒绝。
              </span>
            </div>
            <div className="setting-row">
              <div className="setting-description">
                <h3>自有桥宿主</h3>
                <p>
                  M-Aigent 自有桥的宿主 App 地址（只走本机回环，默认 http://127.0.0.1:3190）与
                  token（只存后端私有文件、不回显，凭据只走 header 或本地 token 文件，不进
                  URL）。保存后自动检测 /bridge/v1/health；宿主 App
                  尚未接入前真机能力如实不可用，服务守护在状态页设备页签操作。
                  {settings.ownBridge.configured
                    ? ` 当前已配置${settings.ownBridge.tokenConfigured ? '（token 已保存）' : '（无 token）'}。`
                    : ' 当前未配置。'}
                </p>
              </div>
            </div>
            <div className="setting-row bridge-fields-row">
              <label className="setting-description">
                <h3>宿主地址</h3>
                <input
                  className="text-input"
                  aria-label="自有桥宿主地址"
                  placeholder="http://127.0.0.1:3190"
                  value={bridgeUrl}
                  onChange={(event) => setBridgeUrl(event.target.value)}
                />
              </label>
              <label className="setting-description">
                <h3>宿主 token</h3>
                <input
                  className="text-input"
                  aria-label="自有桥宿主 token"
                  type="password"
                  autoComplete="off"
                  placeholder={settings.ownBridge.tokenConfigured ? '已保存，留空不改' : 'token'}
                  value={bridgeToken}
                  onChange={(event) => setBridgeToken(event.target.value)}
                />
              </label>
              <label className="setting-description">
                <h3>token 文件（可选）</h3>
                <input
                  className="text-input"
                  aria-label="自有桥 token 文件路径"
                  placeholder="/root/.m-aigent/bridge_token"
                  value={bridgeTokenFile}
                  onChange={(event) => setBridgeTokenFile(event.target.value)}
                />
              </label>
            </div>
            <div className="setting-row bridge-actions-row">
              <div className="setting-description">
                {bridgeMessage && <p role="status">{bridgeMessage}</p>}
              </div>
              <button
                type="button"
                className="button button-secondary button-small"
                disabled={saving}
                onClick={() => {
                  void (async () => {
                    await save(
                      {
                        ownBridge: {
                          baseUrl: bridgeUrl,
                          token: bridgeToken,
                          tokenFile: bridgeTokenFile,
                        },
                      },
                      '自有桥宿主配置',
                    );
                    setBridgeToken('');
                    try {
                      const status = await loadOwnBridgeStatus(true);
                      setBridgeMessage(status.message);
                    } catch {
                      setBridgeMessage('自有桥状态检测失败。');
                    }
                  })();
                }}
              >
                保存并检测自有桥
              </button>
              {settings.ownBridge.tokenConfigured && (
                <button
                  type="button"
                  className="button button-secondary button-small"
                  disabled={saving}
                  onClick={() => void save({ ownBridge: { token: null } }, '自有桥 token 清除')}
                >
                  清除 token
                </button>
              )}
            </div>
            {settings.connectors.map((connector) => (
              <div key={connector.id}>
                <div className="setting-row">
                  <div className="setting-description">
                    <h3>连接器 · {connector.name}</h3>
                    <p>
                      {connector.description}
                      {connector.configured
                        ? ' 当前已连接（凭据已保存，不回显）。'
                        : ' 当前未连接。'}
                      开关默认关，关时其工具一律拒绝，AI 不能自己打开；活动岛上强制可见。
                    </p>
                  </div>
                  <Switch
                    checked={connector.enabled}
                    disabled={saving}
                    label={`${connector.name} 连接器开关`}
                    onChange={() =>
                      void save(
                        { connectors: { [connector.id]: { enabled: !connector.enabled } } },
                        `${connector.name} 连接器开关`,
                      )
                    }
                  />
                </div>
                <div className="setting-row bridge-fields-row">
                  {connector.configFields.map((field) => (
                    <label className="setting-description" key={field.key}>
                      <h3>{field.label}</h3>
                      <input
                        className="text-input"
                        aria-label={`${connector.name} ${field.label}`}
                        placeholder={field.default}
                        value={
                          connectorConfig[`${connector.id}:${field.key}`] ??
                          connector.config[field.key] ??
                          ''
                        }
                        onChange={(event) =>
                          setConnectorConfig({
                            ...connectorConfig,
                            [`${connector.id}:${field.key}`]: event.target.value,
                          })
                        }
                      />
                    </label>
                  ))}
                  {connector.credentialFields.map((field) => (
                    <label className="setting-description" key={field.key}>
                      <h3>{field.label}</h3>
                      <input
                        className="text-input"
                        aria-label={`${connector.name} ${field.label}`}
                        type="password"
                        autoComplete="off"
                        placeholder={field.configured ? '已保存，留空不改' : field.label}
                        value={connectorSecret[`${connector.id}:${field.key}`] ?? ''}
                        onChange={(event) =>
                          setConnectorSecret({
                            ...connectorSecret,
                            [`${connector.id}:${field.key}`]: event.target.value,
                          })
                        }
                      />
                    </label>
                  ))}
                </div>
                <div className="setting-row bridge-actions-row">
                  <div className="setting-description" />
                  <button
                    type="button"
                    className="button button-secondary button-small"
                    disabled={saving}
                    onClick={() => {
                      const config: Record<string, string> = {};
                      for (const field of connector.configFields)
                        config[field.key] =
                          connectorConfig[`${connector.id}:${field.key}`] ??
                          connector.config[field.key] ??
                          '';
                      const credentials: Record<string, string> = {};
                      for (const field of connector.credentialFields) {
                        const value = connectorSecret[`${connector.id}:${field.key}`];
                        if (value) credentials[field.key] = value;
                      }
                      void save(
                        { connectors: { [connector.id]: { config, credentials } } },
                        `${connector.name} 连接器配置`,
                      ).then(() => setConnectorSecret({}));
                    }}
                  >
                    保存{connector.name}连接器
                  </button>
                  {connector.configured && (
                    <button
                      type="button"
                      className="button button-secondary button-small"
                      disabled={saving}
                      onClick={() =>
                        void save(
                          {
                            connectors: {
                              [connector.id]: {
                                credentials: Object.fromEntries(
                                  connector.credentialFields.map((field) => [field.key, null]),
                                ),
                              },
                            },
                          },
                          `${connector.name} 凭据清除`,
                        )
                      }
                    >
                      清除凭据
                    </button>
                  )}
                </div>
              </div>
            ))}
            {error && (
              <div className="platform-note" role="alert">
                <span>{error}</span>
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}

export function SettingsPage({
  state,
  update,
  notify,
  rootDirectory,
  connected,
  onReset,
  legacyCount,
  migrationComplete,
  migrationBusy,
  onMigrate,
}: {
  state: WorkspaceState;
  update: UpdateWorkspace;
  notify: (text: string) => void;
  rootDirectory: string;
  connected: boolean;
  onReset: () => void;
  legacyCount: number;
  migrationComplete: boolean;
  migrationBusy: boolean;
  onMigrate: () => Promise<boolean>;
}) {
  const [migrationOpen, setMigrationOpen] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  function setSetting<K extends keyof Settings>(key: K, value: Settings[K]) {
    update((current) => ({ ...current, settings: { ...current.settings, [key]: value } }));
  }
  function exportData() {
    try {
      const bundle = {
        ...state,
        exportedAt: new Date().toISOString(),
        // Retain the exact cache too, including an old record whose backup write failed.
        browserCacheOriginal: localStorage.getItem(STORAGE_KEY),
        legacyArchive: localStorage.getItem(LEGACY_KEY),
        messageOutbox: localStorage.getItem(OUTBOX_KEY),
      };
      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'm-aigent-ui-preview.json';
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      notify('已导出当前会话快照、浏览器缓存原文、旧版备份与待发送记录。');
    } catch (error) {
      notify(
        `导出未完成：${error instanceof Error ? error.message : '请检查浏览器存储访问权限。'}`,
      );
    }
  }
  return (
    <div className="page-container settings-page">
      <h1 className="sr-only">设置</h1>
      <section className="settings-section">
        <div className="settings-section-heading">
          <span>
            <Palette size={19} />
          </span>
          <div>
            <h2>外观与体验</h2>
          </div>
          <Badge>偏好保存在此浏览器</Badge>
        </div>
        <div className="settings-card">
          <div className="theme-section">
            <div className="setting-description">
              <h3>界面主题</h3>
              <p>选择喜欢的明暗，或随设备一起变化。</p>
            </div>
            <div className="theme-grid" role="radiogroup" aria-label="界面主题">
              {[
                { id: 'light' as Theme, label: '明亮', icon: Sun },
                { id: 'dark' as Theme, label: '深色', icon: Moon },
                { id: 'system' as Theme, label: '跟随系统', icon: Laptop },
              ].map(({ id, label, icon: Icon }) => (
                <button
                  type="button"
                  key={id}
                  className={`theme-option ${state.settings.theme === id ? 'selected' : ''}`}
                  role="radio"
                  aria-checked={state.settings.theme === id}
                  onClick={() => setSetting('theme', id)}
                >
                  <span className={`theme-preview theme-preview-${id}`}>
                    <i className="theme-preview-sidebar" />
                    <i className="theme-preview-line one" />
                    <i className="theme-preview-line two" />
                    <i className="theme-preview-bubble" />
                  </span>
                  <span className="theme-option-label">
                    <Icon size={15} />
                    {label}
                    {state.settings.theme === id && <Check size={14} />}
                  </span>
                </button>
              ))}
            </div>
          </div>
          <div className="setting-row">
            <div className="setting-description">
              <h3>界面缩放</h3>
              <p>调节整体字号与间距密度，默认小一档；选择会保存在此浏览器。</p>
            </div>
            <div className="ui-scale-options" role="radiogroup" aria-label="界面缩放">
              {(
                [
                  { id: 'small', label: '小' },
                  { id: 'standard', label: '标准' },
                  { id: 'large', label: '大' },
                ] as Array<{ id: UiScale; label: string }>
              ).map(({ id, label }) => (
                <button
                  type="button"
                  key={id}
                  role="radio"
                  aria-checked={(state.settings.uiScale ?? 'small') === id}
                  className={`ui-scale-option ${(state.settings.uiScale ?? 'small') === id ? 'selected' : ''}`}
                  onClick={() => setSetting('uiScale', id)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className="setting-row">
            <div className="setting-description">
              <h3>回车行为</h3>
              <p>
                自动：电脑回车发送、Shift + 回车换行；手机回车只换行，点发送按钮发送。Ctrl +
                回车始终发送。
              </p>
            </div>
            <div className="ui-scale-options" role="radiogroup" aria-label="回车行为">
              {(
                [
                  { id: 'auto', label: '自动（按设备）' },
                  { id: 'send', label: '回车发送' },
                  { id: 'newline', label: '回车换行' },
                ] as Array<{ id: EnterBehavior; label: string }>
              ).map(({ id, label }) => (
                <button
                  type="button"
                  key={id}
                  role="radio"
                  aria-checked={(state.settings.enterBehavior ?? 'auto') === id}
                  className={`ui-scale-option ${(state.settings.enterBehavior ?? 'auto') === id ? 'selected' : ''}`}
                  onClick={() => setSetting('enterBehavior', id)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className="setting-row">
            <div className="setting-description">
              <h3>紧凑布局</h3>
              <p>减少一些间距，让同一个窗口容纳更多内容。</p>
            </div>
            <Switch
              checked={state.settings.compact}
              label="紧凑布局"
              onChange={() => setSetting('compact', !state.settings.compact)}
            />
          </div>
          <div className="setting-row">
            <div className="setting-description">
              <h3>显示辅助说明</h3>
              <p>在开始建议与工具卡片中显示更多提示。</p>
            </div>
            <Switch
              checked={state.settings.hints}
              label="显示辅助说明"
              onChange={() => setSetting('hints', !state.settings.hints)}
            />
          </div>
        </div>
      </section>
      <ToolApprovalSection notify={notify} />
      <section className="settings-section">
        <div className="settings-section-heading">
          <span>
            <Folder size={19} />
          </span>
          <div>
            <h2>项目与工作空间</h2>
          </div>
        </div>
        <div className="settings-card">
          <div className="setting-row workspace-setting">
            <div className="setting-description">
              <h3>
                默认工作根目录<Badge>{connected ? '服务端实际值' : '待核对'}</Badge>
              </h3>
              <p>
                新建会话默认使用此目录；新项目在其下创建独立文件夹。由 Node.js
                服务配置，不移动已有目录。
              </p>
            </div>
            <div className="directory-setting-form">
              <input
                className="text-input monospace"
                aria-label="默认工作根目录"
                readOnly
                value={rootDirectory}
              />
            </div>
          </div>
          <div className="platform-note">
            <Monitor size={16} />
            <span>
              同一套 Web 界面，面向 Android、Linux、Windows 与
              macOS；各平台实际运行与设备适配将在后续验证。
            </span>
          </div>
        </div>
      </section>
      <section className="settings-section">
        <div className="settings-section-heading">
          <span>
            <SlidersHorizontal size={19} />
          </span>
          <div>
            <h2>数据与原型</h2>
          </div>
        </div>
        <div className="settings-card">
          <div className="setting-row">
            <div className="setting-description">
              <h3>
                旧浏览器对话迁移{' '}
                <Badge>{migrationComplete ? '迁移已确认' : `${legacyCount} 段待迁移`}</Badge>
              </h3>
              <p>
                确认后上传旧对话；非登记项目归入 root 并标记来源。原始备份保留，不创建或接管目录。
              </p>
            </div>
            <button
              type="button"
              className="button button-secondary button-small"
              disabled={!legacyCount || !connected || migrationBusy}
              onClick={() => setMigrationOpen(true)}
            >
              迁移旧对话
            </button>
          </div>
          <div className="setting-row">
            <div className="setting-description">
              <h3>导出当前记录</h3>
              <p>导出当前已加载的会话快照、配置示例、偏好，以及保留的旧版备份和待发送记录。</p>
            </div>
            <button
              type="button"
              className="button button-secondary button-small"
              onClick={exportData}
            >
              <Download size={14} />
              导出数据
            </button>
          </div>
          <div className="setting-row">
            <div className="setting-description">
              <h3>重置本地演示</h3>
              <p>仅恢复浏览器偏好与演示配置；服务端会话、项目目录、旧版备份和待发送记录均保留。</p>
            </div>
            <button
              type="button"
              className="button button-quiet button-small"
              onClick={() => setResetOpen(true)}
            >
              <RotateCcw size={14} />
              重置演示
            </button>
          </div>
        </div>
      </section>
      <AboutSection notify={notify} />
      <div className="settings-footer">
        <span className="footer-wordmark">
          M·Aigent <Badge>UI 0.1</Badge>
        </span>
        <span>
          <ShieldCheck size={13} />
          已接入目录与会话存储，不操作其他本地应用
        </span>
      </div>
      {migrationOpen && (
        <Modal
          title="迁移旧对话到服务端？"
          subtitle="原始浏览器备份会继续保留。"
          onClose={() => {
            if (!migrationBusy) setMigrationOpen(false);
          }}
        >
          <p className="detail-text">
            将 {legacyCount} 段旧对话保存到当前 Node
            主脑。真实登记项目保持关联；旧示例与未登记项目归入 root
            并标记原项目名称。此操作不创建目录，也不调用模型。沿用同一迁移编号核对，重复确认不会重复导入。
          </p>
          <div className="modal-actions">
            <button
              type="button"
              className="button button-secondary"
              disabled={migrationBusy}
              onClick={() => setMigrationOpen(false)}
            >
              暂不迁移
            </button>
            <button
              type="button"
              className="button button-primary"
              disabled={migrationBusy}
              onClick={() => {
                void onMigrate().then((success) => {
                  if (success) setMigrationOpen(false);
                });
              }}
            >
              {migrationBusy ? '正在核对迁移…' : '确认迁移'}
            </button>
          </div>
        </Modal>
      )}
      {resetOpen && (
        <Modal
          title="重新从初始示例开始？"
          subtitle="只影响这个原型在当前浏览器中保存的数据。"
          onClose={() => setResetOpen(false)}
        >
          <p className="detail-text">
            浏览器中的工具示例、记忆示例和偏好会恢复初始状态；服务端会话、真实项目目录、旧版备份与待发送记录会保留。系统文件、真实设备与
            其他应用数据都不会改变。
          </p>
          <div className="modal-actions">
            <button
              type="button"
              className="button button-secondary"
              onClick={() => setResetOpen(false)}
            >
              保留修改
            </button>
            <button
              type="button"
              className="button button-danger"
              onClick={() => {
                onReset();
                setResetOpen(false);
                notify('本地演示已恢复为初始状态。');
              }}
            >
              确认重置演示
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

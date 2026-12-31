import {
  lazy,
  memo,
  Suspense,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Camera,
  Image as ImageIcon,
  Video,
  Ban,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  Copy,
  FileText,
  Folder,
  Gauge,
  Database,
  GitBranch,
  MoreHorizontal,
  Pencil,
  Trash2,
  Square,
  Paperclip,
  Plus,
  RotateCcw,
  Server,
  Shield,
  ShieldCheck,
  ShieldHalf,
  ShieldOff,
  ChevronUp,
  Smartphone,
  ShieldAlert,
  Sparkles,
  Wrench,
  Zap,
  X,
} from 'lucide-react';
import { Badge, IconButton } from '../components';
import type {
  AttachmentRef,
  ChatMessage,
  Conversation,
  EnterBehavior,
  MessageAttachment,
  PermissionMode,
  Project,
  ReplySegment,
  ToolStepSummary,
} from '../domain/types';
import { attachmentUrl, uploadAttachment, type ReasoningEffort } from '../conversation-runtime';
import { normalizeAttachmentFile } from '../attachment-files';
import { WebpageCard } from '../link-open';
import { modelGatewayClient, type GatewayModel } from '../gateway-runtime';
import type { PendingApproval, StreamingState, UsageStats } from '../useConversations';
import {
  PERMISSION_LABEL,
  PERMISSION_OPTIONS,
  RISK_LABEL,
  RISK_TONE,
  TOOL_STEP_STATUS_LABEL,
  formatToolDuration,
  decideToolApproval,
  loadPendingApprovals,
  loadToolSettings,
  storedPermissionMode,
  type PendingToolApproval,
  storePermissionMode,
  updateToolSettings,
} from '../tools-runtime';
import { splitStreamingBlocks } from '../stream-smoother';
import {
  hidePartialMessageBreak,
  splitBubbleParts,
  splitMessageBubbles,
  stripMessageBreaks,
} from '../message-bubbles';
import { toolDisplayName } from '../tool-names';
import { request } from '../runtime';
import {
  loadComposerAttachments,
  loadComposerDraft,
  saveComposerAttachments,
  saveComposerDraft,
} from '../composer-draft';
const MarkdownMessage = lazy(() =>
  import('../Markdown').then((module) => ({ default: module.MarkdownMessage })),
);
const FilePreviewCard = lazy(() =>
  import('../Markdown').then((module) => ({ default: module.FilePreviewCard })),
);
const FilePreview = lazy(() =>
  import('../Markdown').then((module) => ({ default: module.FilePreview })),
);
const ImageLightbox = lazy(() =>
  import('../Markdown').then((module) => ({ default: module.ImageLightbox })),
);

export const SELECTED_MODEL_KEY = 'm-aigent.selected-model';
export const SELECTED_MODEL_NAME_KEY = 'm-aigent.selected-model-name';

// Composer pill shows the model name only, never the provider
// prefix of the id (lvluo/deepseek-…): the model list loads async,
// so falling back to the raw id flashed the provider name and then
// shrank the pill when the real name arrived (3.0.5). The chosen
// model's display name is cached next to its id, so the pill is
// stable from the first frame; without a cache the id's provider
// segment is stripped instead of shown.
export function modelDisplayName(id: string, name?: string | null): string {
  if (name) return name;
  if (!id) return '未选择模型';
  const slash = id.indexOf('/');
  return slash >= 0 ? id.slice(slash + 1) || id : id;
}

function loadCachedModelName(id: string): string {
  try {
    const raw = localStorage.getItem(SELECTED_MODEL_NAME_KEY) ?? '';
    const split = raw.indexOf('\n');
    if (split < 0 || raw.slice(0, split) !== id) return '';
    return raw.slice(split + 1);
  } catch {
    return '';
  }
}

function cacheModelName(id: string, name?: string | null) {
  try {
    if (id && name) localStorage.setItem(SELECTED_MODEL_NAME_KEY, `${id}\n${name}`);
    else localStorage.removeItem(SELECTED_MODEL_NAME_KEY);
  } catch {}
}
export const REASONING_EFFORT_KEY = 'm-aigent.reasoning-effort';
export const FAST_MODE_KEY = 'm-aigent.fast-mode';

// Thinking levels (Codex model picker, 3.0.0; reordered 3.0.2):
// six slider stops 关 / Auto / 低 / 中 / 高 / MAX. auto sends no
// parameter (upstream default); the rest map server-side to reasoning_effort /
// reasoning.effort (max -> xhigh, off -> none). The lightning toggle
// is separate: Codex fast mode, sent as service_tier="priority".
export const EFFORT_OPTIONS: Array<{
  id: ReasoningEffort;
  label: string;
  en: string;
  color: string;
  filled: boolean;
}> = [
  { id: 'off', label: '关', en: 'Off', color: '#ef4444', filled: true },
  { id: 'auto', label: 'Auto', en: 'Auto', color: '#22c55e', filled: true },
  { id: 'low', label: '低', en: 'Low', color: '#38bdf8', filled: true },
  { id: 'medium', label: '中', en: 'Medium', color: '#3b82f6', filled: true },
  { id: 'high', label: '高', en: 'High', color: '#8b5cf6', filled: true },
  { id: 'max', label: 'MAX', en: 'MAX', color: '#a855f7', filled: true },
];

// Slider stops: all six levels left to right, 关 first (3.0.2).
export const EFFORT_STOPS = EFFORT_OPTIONS;

function messageTime(message: ChatMessage) {
  if (!message.createdAt) return '';
  const date = new Date(message.createdAt);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

// dsh-style stat formatting: 10.6M tok in the pill, thousands separators
// in the popover, durations as X分Y秒.
export function formatCompactTokens(value: number) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  return `${Math.round(value)}`;
}
export function formatDurationMs(ms: number) {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}分 ${seconds % 60}秒`;
  return `${Math.floor(minutes / 60)}时 ${minutes % 60}分`;
}
export function formatFileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, '')} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1).replace(/\.0$/, '')} MB`;
}
const formatCount = (value: number) => Math.round(value).toLocaleString('en-US');

// Token estimate (3.4.2): module-level + bounded cache. It used to be
// re-created per ChatPage render and re-scan every message character
// by character on every streaming frame; history texts now hit the
// cache, and a miss is one native regex pass instead of per-char tests.
const estimateCache = new Map<string, number>();
let estimateCacheChars = 0;
export function estimateTokens(text: string): number {
  const hit = estimateCache.get(text);
  if (hit !== undefined) return hit;
  const cjk = text.match(/[\u3400-\u9fff\uf900-\ufaff]/g)?.length ?? 0;
  const value = Math.ceil(cjk + (text.length - cjk) / 4);
  if (text.length <= 2_000_000) {
    estimateCache.set(text, value);
    estimateCacheChars += text.length;
    while (estimateCacheChars > 2_000_000 && estimateCache.size > 1) {
      const oldest = estimateCache.keys().next().value as string;
      estimateCache.delete(oldest);
      estimateCacheChars -= oldest.length;
    }
  }
  return value;
}

/** Copy one message's text; clipboard API with a textarea fallback for
 * non-secure contexts (plain http on the phone). */
const CopyMessageButton = memo(CopyMessageButtonImpl);
function CopyMessageButtonImpl({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  if (!text) return null;
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const area = document.createElement('textarea');
      area.value = text;
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      area.remove();
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  }
  return (
    <button type="button" className="message-copy" aria-label={label} onClick={() => void copy()}>
      {copied ? <Check size={12} /> : <Copy size={12} />}
      {copied ? '已复制' : '复制'}
    </button>
  );
}

/** Compact duration for the stats pill: 14s, then X分Y秒. */
function formatPillDuration(ms: number) {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return formatDurationMs(ms);
}

/** Output data under an assistant reply as a pill after 重写 / 复制:
 * the pill shows only the duration (耗时 14s); tapping it pops a card
 * UPWARD as an overlay above the pill (never expanding the layout
 * downward, no bounce animation), with model / token usage / cache /
 * tool steps. Tapping again, tapping outside, or Esc closes it. A
 * text estimate stands in only when the upstream reported no usage. */
const MessageStatsPill = memo(MessageStatsPillImpl);
function MessageStatsPillImpl({
  message,
  estimateTokens,
}: {
  message: ChatMessage;
  estimateTokens: (text: string) => number;
}) {
  const [open, setOpen] = useState(false);
  // Popover placement is measured against the real container space:
  // the pill sits mid-row (after 重写 / 复制), so a fixed-width card
  // anchored to its left edge runs off the right of the screen. On
  // open (and on resize while open) measure the space on both sides,
  // flip to right-alignment when the right side is too narrow, and
  // clamp the card width to the space actually available.
  const [placement, setPlacement] = useState<{ align: 'left' | 'right'; width: number }>({
    align: 'left',
    width: 320,
  });
  const wrapRef = useRef<HTMLSpanElement>(null);
  const measurePlacement = () => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const rect = wrap.getBoundingClientRect();
    const viewport = document.documentElement.clientWidth || window.innerWidth;
    const margin = 12;
    const desired = 320;
    const spaceRight = Math.max(0, viewport - margin - rect.left);
    const spaceLeft = Math.max(0, rect.right - margin);
    if (spaceRight >= desired || spaceRight >= spaceLeft) {
      setPlacement({ align: 'left', width: Math.min(desired, spaceRight) });
    } else {
      setPlacement({ align: 'right', width: Math.min(desired, spaceLeft) });
    }
  };
  useEffect(() => {
    if (!open) return;
    measurePlacement();
    window.addEventListener('resize', measurePlacement);
    window.visualViewport?.addEventListener('resize', measurePlacement);
    const onPointerDown = (event: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('resize', measurePlacement);
      window.visualViewport?.removeEventListener('resize', measurePlacement);
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);
  const stats = message.stats;
  const toolCount = message.toolSteps?.length ?? 0;
  const rows: Array<[string, string]> = [];
  if (stats?.model) rows.push(['模型', stats.model]);
  if (stats?.durationMs != null) rows.push(['耗时', formatDurationMs(stats.durationMs)]);
  if (stats?.promptTokens != null) rows.push(['输入', `${formatCount(stats.promptTokens)} tok`]);
  if (stats?.completionTokens != null)
    rows.push(['输出', `${formatCount(stats.completionTokens)} tok`]);
  if (stats?.totalTokens != null) rows.push(['总计', `${formatCount(stats.totalTokens)} tok`]);
  else if (stats?.promptTokens == null && stats?.completionTokens == null && message.text)
    rows.push(['约', `${formatCount(estimateTokens(message.text))} tok（估算）`]);
  if (stats?.cachedTokens) rows.push(['缓存', `${formatCount(stats.cachedTokens)} tok`]);
  if (toolCount) rows.push(['工具', `${toolCount} 步`]);
  if (!rows.length) return null;
  const label =
    stats?.durationMs != null
      ? `耗时 ${formatPillDuration(stats.durationMs)}`
      : stats?.totalTokens != null
        ? `${formatCount(stats.totalTokens)} tok`
        : message.text
          ? `约 ${formatCount(estimateTokens(message.text))} tok`
          : '输出数据';
  return (
    <span className="message-stats-popover-wrap" ref={wrapRef}>
      <button
        type="button"
        className="message-stats-pill"
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={open ? '收起输出数据' : '展开输出数据'}
        onClick={() => {
          if (!open) measurePlacement();
          setOpen((value) => !value);
        }}
      >
        <Clock size={12} aria-hidden="true" />
        {label}
        {open ? <ChevronDown size={12} /> : <ChevronUp size={12} />}
      </button>
      {open && (
        <dl
          className={`message-stats-card align-${placement.align}`}
          data-align={placement.align}
          style={{ width: placement.width }}
          role="dialog"
          aria-label="输出数据详情"
        >
          {rows.map(([name, value]) => (
            <div key={name} className="message-stats-row">
              <dt>{name}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
    </span>
  );
}

export interface DisplayToolStep {
  name: string;
  status: string;
  durationMs?: number;
  summary?: string;
  argumentsSummary?: string;
  risk?: 'read' | 'write' | 'execute';
  progress?: string;
}

function ToolStepIcon({ status }: { status: string }) {
  if (status === 'running') return <span className="tool-step-spinner" aria-hidden="true" />;
  if (status === 'awaiting_approval') return <Clock size={13} aria-hidden="true" />;
  if (status === 'succeeded') return <Check size={13} aria-hidden="true" />;
  if (status === 'denied') return <Ban size={13} aria-hidden="true" />;
  return <X size={13} aria-hidden="true" />;
}

/** Collapsible tool-process area (turn-process style), shared by the
 * live stream and persisted history steps. */
export const ToolStepsDetails = memo(ToolStepsDetailsImpl);
function ToolStepsDetailsImpl({
  steps,
  live = false,
}: {
  steps: DisplayToolStep[];
  live?: boolean;
}) {
  // Default collapsed even while live (3.2.3): the expanded step
  // list flooded the chat page; the summary line + secondary bar
  // carry the live state, tap to expand the steps.
  const [open, setOpen] = useState(false);
  if (!steps.length) return null;
  const running = steps.some(
    (step) => step.status === 'running' || step.status === 'awaiting_approval',
  );
  const failed = steps.some((step) => ['failed', 'denied', 'timeout'].includes(step.status));
  return (
    <div className="turn-process tool-steps" data-state={running ? 'running' : 'done'} data-live={live || undefined}>
      <button
        type="button"
        className="tool-steps-summary"
        aria-expanded={open}
        aria-label={`工具调用 ${steps.length} 步`}
        onClick={() => setOpen((value) => !value)}
      >
        <Wrench size={12} aria-hidden="true" />
        {running
          ? (steps.find((step) => step.status === 'running' && step.progress)?.progress ??
            '正在调用工具…')
          : `工具调用 · ${steps.length} 步`}
        {failed && !running ? <span className="tool-steps-failed-note">含失败/拒绝</span> : null}
        <ChevronDown
          size={12}
          className={open ? 'tool-steps-chevron open' : 'tool-steps-chevron'}
        />
      </button>
      {open && (
        <ol className="tool-step-list">
          {steps.map((step, index) => (
            <li
              key={`${step.name}-${index}`}
              className={`tool-step tool-step-${step.status}`}
              data-status={step.status}
            >
              <span className="tool-step-icon">
                <ToolStepIcon status={step.status} />
              </span>
              <span className="tool-step-body">
                <span className="tool-step-head">
                  <span className="tool-step-name" title={step.name}>
                    {toolDisplayName(step.name)}
                  </span>
                  {step.risk && <Badge tone={RISK_TONE[step.risk]}>{RISK_LABEL[step.risk]}</Badge>}
                  <span className="tool-step-status">
                    {TOOL_STEP_STATUS_LABEL[step.status] ?? step.status}
                  </span>
                  {step.durationMs != null && (
                    <span className="tool-step-duration">
                      {formatToolDuration(step.durationMs)}
                    </span>
                  )}
                </span>
                {step.argumentsSummary && (
                  <span className="tool-step-args monospace">{step.argumentsSummary}</span>
                )}
                {step.progress && step.status === 'running' && (
                  <span className="tool-step-result">{step.progress}</span>
                )}
                {step.summary && <span className="tool-step-result">{step.summary}</span>}
              </span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

/** Settled approval status badge: approve green, deny red, timeout gray. */
export function ApprovalStatusBadge({ decision }: { decision?: 'approve' | 'deny' | 'timeout' }) {
  if (decision === 'approve') return <Badge tone="green">已允许</Badge>;
  if (decision === 'deny') return <Badge tone="red">拒绝</Badge>;
  if (decision === 'timeout') return <Badge tone="gray">已超时</Badge>;
  return <Badge tone="gray">已申请</Badge>;
}

export function ApprovalCard({
  approval,
  onDecide,
}: {
  approval: PendingApproval;
  onDecide: (approvalId: string, decision: 'approve' | 'deny') => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  const [expanded, setExpanded] = useState(false);
  const settled = !!approval.decision;
  useEffect(() => {
    if (settled) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [settled]);
  const expiresAt = Date.parse(approval.expiresAt);
  const remainingMs = Number.isNaN(expiresAt) ? null : expiresAt - now;
  const expired = !settled && remainingMs != null && remainingMs <= 0;
  const done = settled || expired;
  const decision = approval.decision ?? (expired ? 'timeout' : undefined);
  const disabled = settled || !!approval.deciding || expired;
  // Waiting: expanded so the user can decide. Settled/expired: collapse
  // to one compact line (tool name + status badge), click to re-expand.
  const showDetails = !done || expanded;
  return (
    <div
      className={`approval-card${done ? ' approval-card-settled' : ''}`}
      role={done ? 'group' : 'alertdialog'}
      aria-label={`工具审批 ${approval.name}`}
    >
      <div className="approval-card-head">
        {decision === 'deny' ? (
          <Ban size={16} aria-hidden="true" />
        ) : decision === 'approve' ? (
          <ShieldCheck size={16} aria-hidden="true" />
        ) : (
          <ShieldAlert size={16} aria-hidden="true" />
        )}
        <strong>
          {done ? '权限申请 ' : '请求执行工具 '}
          <span title={approval.name}>{toolDisplayName(approval.name)}</span>
        </strong>
        {approval.subagent && <Badge tone="purple">子代理「{approval.subagent}」</Badge>}
        {done ? (
          <ApprovalStatusBadge decision={decision} />
        ) : (
          <Badge tone={RISK_TONE[approval.risk]}>{RISK_LABEL[approval.risk]}</Badge>
        )}
        {done && (
          <button
            type="button"
            className="approval-toggle"
            aria-expanded={expanded}
            aria-label={`${expanded ? '收起' : '展开'}权限申请 ${approval.name}`}
            onClick={() => setExpanded((value) => !value)}
          >
            <ChevronDown
              size={14}
              className={expanded ? 'tool-steps-chevron open' : 'tool-steps-chevron'}
              aria-hidden="true"
            />
          </button>
        )}
      </div>
      {showDetails && (
        <>
          {approval.approvalPrompt && <p className="approval-summary">{approval.approvalPrompt}</p>}
          {approval.summary && <p className="approval-summary monospace">{approval.summary}</p>}
          <pre className="approval-arguments monospace" aria-label="工具参数">
            {JSON.stringify(approval.arguments ?? {}, null, 2)}
          </pre>
          <p className="approval-note">
            {approval.risk === 'execute'
              ? '命令不是沙箱，会以当前用户权限在本机运行。'
              : '批准后才会真正执行；拒绝或超时都不会执行。'}
            {!settled && remainingMs != null && !expired
              ? ` ${Math.ceil(remainingMs / 1000)} 秒后自动拒绝。`
              : ''}
          </p>
          {approval.error && (
            <p className="approval-error" role="alert">
              {approval.error}
            </p>
          )}
          {settled ? (
            <p className="approval-settled" role="status">
              {approval.decision === 'approve' ? '已允许，正在执行…' : '已拒绝，未执行。'}
            </p>
          ) : expired ? (
            <p className="approval-settled" role="status">
              审批已超时，默认拒绝，未执行。
            </p>
          ) : (
            <div className="approval-actions">
              <button
                type="button"
                className="button button-primary button-small"
                disabled={disabled}
                aria-label={`允许执行 ${approval.name}`}
                onClick={() => onDecide(approval.approvalId, 'approve')}
              >
                {approval.deciding ? '提交中…' : '允许执行'}
              </button>
              <button
                type="button"
                className="button button-secondary button-small"
                disabled={disabled}
                aria-label={`拒绝执行 ${approval.name}`}
                onClick={() => onDecide(approval.approvalId, 'deny')}
              >
                拒绝
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** Settled approval in history: compact line with status badge,
 * click to expand the request summary. */
const ApprovalHistoryLine = memo(ApprovalHistoryLineImpl);
function ApprovalHistoryLineImpl({
  segment,
}: {
  segment: Extract<ReplySegment, { type: 'approval' }>;
}) {
  const [expanded, setExpanded] = useState(false);
  const hasDetails = !!(segment.summary || segment.approvalPrompt || segment.risk);
  return (
    <div className="approval-history" role="status">
      <button
        type="button"
        className="approval-history-toggle"
        aria-expanded={expanded}
        aria-label={`${expanded ? '收起' : '展开'}权限申请 ${segment.name}`}
        onClick={() => setExpanded((value) => !value)}
      >
        {segment.decision === 'deny' ? (
          <Ban size={13} aria-hidden="true" />
        ) : (
          <ShieldCheck size={13} aria-hidden="true" />
        )}
        <span>
          权限申请 <span title={segment.name}>{toolDisplayName(segment.name)}</span>
          {segment.subagent ? ` · 子代理「${segment.subagent}」` : ''}
        </span>
        <ApprovalStatusBadge decision={segment.decision} />
        {hasDetails && (
          <ChevronDown
            size={13}
            className={expanded ? 'tool-steps-chevron open' : 'tool-steps-chevron'}
            aria-hidden="true"
          />
        )}
      </button>
      {expanded && hasDetails && (
        <div className="approval-history-details">
          {segment.risk && (
            <p>
              风险：<Badge tone={RISK_TONE[segment.risk]}>{RISK_LABEL[segment.risk]}</Badge>
            </p>
          )}
          {segment.approvalPrompt && <p>{segment.approvalPrompt}</p>}
          {segment.summary && <p className="monospace">{segment.summary}</p>}
        </div>
      )}
    </div>
  );
}

/** One bubble's pieces: text inside a bubble, file/media cards sent
 * separately outside any bubble (2.7.2). */
export const AssistantBubbleParts = memo(AssistantBubblePartsImpl);
function AssistantBubblePartsImpl({
  text,
  conversationId,
}: {
  text: string;
  conversationId: string;
}) {
  return (
    <>
      {splitBubbleParts(text).map((part, index) =>
        part.type === 'file' ? (
          <div className="assistant-file" key={index}>
            <Suspense fallback={null}>
              <MarkdownMessage text={part.text} conversationId={conversationId} />
            </Suspense>
          </div>
        ) : (
          <div className="assistant-bubble" key={index}>
            <Suspense fallback={<p className="streaming-plain">{part.text}</p>}>
              <MarkdownMessage text={part.text} conversationId={conversationId} />
            </Suspense>
          </div>
        ),
      )}
    </>
  );
}

/** History reply pieces in occurrence order: text, tool steps and
 * approval lines interleaved as they happened. Consecutive tool
 * segments share one collapsible steps area. */
/** Breakpoint user bubble: a mid-generation append rendered inside
 * the reply at the point it arrived (right-aligned like a user
 * message), instead of floating before the whole reply. */

/** Rolling-summary note (3.3.8): tap to read the segment, undo to
 * bring its rounds back verbatim on the next send. */
export const SummaryNote = memo(SummaryNoteImpl);
function SummaryNoteImpl({
  text,
  detail,
  rolling,
  conversationId,
}: {
  text: string;
  detail?: string;
  rolling?: boolean;
  conversationId: string;
}) {
  const [open, setOpen] = useState(false);
  const [undone, setUndone] = useState(false);
  const [busy, setBusy] = useState(false);
  async function undo() {
    if (busy || undone) return;
    setBusy(true);
    try {
      await request(`/api/conversations/${encodeURIComponent(conversationId)}/rolling-summary/undo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-M-Aigent': '1' },
        body: '{}',
      });
      setUndone(true);
    } catch {
      // Leave the note as-is; the segment is still in place.
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="tools-fallback-note summary-note" role="status">
      <span>{undone ? `${text}（已撤销，下轮带回原文）` : text}</span>
      {detail && (
        <button type="button" className="summary-note-btn" onClick={() => setOpen(!open)}>
          {open ? '收起摘要' : '看摘要'}
        </button>
      )}
      {rolling && detail && !undone && (
        <button type="button" className="summary-note-btn" disabled={busy} onClick={() => void undo()}>
          撤销
        </button>
      )}
      {open && detail && <pre className="summary-note-detail">{detail}</pre>}
    </div>
  );
}

export const AppendBubble = memo(AppendBubbleImpl);
function AppendBubbleImpl({
  text,
  attachments,
  conversationId,
}: {
  text: string;
  attachments?: MessageAttachment[];
  conversationId: string;
}) {
  return (
    <div className="append-bubble" data-append-bubble="true">
      {attachments?.length ? (
        <div className="message-attachments">
          {attachments.map((entry, index) =>
            typeof entry === 'string' ? (
              <div className="message-attachment" key={`${entry}-${index}`}>
                <Paperclip size={13} />
                {entry}
                <small>仅名称</small>
              </div>
            ) : (
              <Suspense key={entry.id} fallback={null}>
                <FilePreviewCard
                  target={{
                    name: entry.name,
                    url: attachmentUrl(conversationId, entry.id),
                    downloadUrl: attachmentUrl(conversationId, entry.id, true),
                    size: entry.size,
                    kind: entry.kind,
                  }}
                  conversationId={conversationId}
                />
              </Suspense>
            ),
          )}
        </div>
      ) : null}
      {text ? <p className="user-message-text">{text}</p> : null}
    </div>
  );
}

export const HistorySegments = memo(HistorySegmentsImpl);
function HistorySegmentsImpl({
  segments,
  conversationId,
  includeText = true,
  hideTaskFlow = false,
}: {
  segments: ReplySegment[];
  conversationId: string;
  includeText?: boolean;
  // Background silent mode （完全权限， 2.9.6): the task flow does
  // not render in the conversation at all — the secondary bar
  // shows the tool name, the status page holds the full record.
  hideTaskFlow?: boolean;
}) {
  const nodes: React.ReactNode[] = [];
  let toolRun: DisplayToolStep[] = [];
  const flushTools = (key: string) => {
    if (!toolRun.length) return;
    nodes.push(<ToolStepsDetails key={key} steps={toolRun} />);
    toolRun = [];
  };
  segments.forEach((segment, index) => {
    if (segment.type === 'tool') {
      if (!hideTaskFlow) toolRun.push(segment);
      return;
    }
    flushTools(`tools-${index}`);
    if (segment.type === 'approval' && hideTaskFlow) return;
    if (segment.type === 'approval')
      nodes.push(<ApprovalHistoryLine key={`approval-${index}`} segment={segment} />);
    else if (segment.type === 'webpage')
      nodes.push(
        <WebpageCard
          key={`webpage-${index}`}
          url={segment.url}
          title={segment.title}
          message={segment.message}
          thumbnail={segment.thumbnail}
        />,
      );
    else if (segment.type === 'append')
      nodes.push(
        <AppendBubble
          key={`append-${index}`}
          text={segment.text}
          attachments={segment.attachments}
          conversationId={conversationId}
        />,
      );
    else if (includeText && segment.text.trim())
      splitMessageBubbles(segment.text).forEach((bubble, bubbleIndex) =>
        nodes.push(
          <AssistantBubbleParts
            key={`text-${index}-${bubbleIndex}`}
            text={bubble}
            conversationId={conversationId}
          />,
        ),
      );
  });
  flushTools('tools-end');
  return <>{nodes}</>;
}

/** One finished streaming block: rendered as Markdown once and memoized
 * by content, so later characters never re-parse or re-layout it. */
const StableStreamBlock = memo(function StableStreamBlock({
  text,
  conversationId,
}: {
  text: string;
  conversationId: string;
}) {
  return (
    <Suspense fallback={<p className="streaming-plain">{text}</p>}>
      <MarkdownMessage text={text} conversationId={conversationId} />
    </Suspense>
  );
});

/** Streaming reply text: finished blocks are stable Markdown, only the
 * in-progress tail is plain text. Code/table tails use monospace pre
 * blocks with row-like line height so converting to the real code
 * block/table at completion does not jump. */
export function StreamingText({ text, conversationId }: { text: string; conversationId: string }) {
  // Multi-bubble output: each <message_break/>-separated block is its
  // own bubble, appearing as the stream reaches it. A trailing partial
  // marker is hidden so it never flashes before the split lands.
  const bubbles = splitMessageBubbles(hidePartialMessageBreak(text));
  return (
    <div className="streaming-text" data-streaming="text">
      {bubbles.map((bubble, bubbleIndex) => {
        // A completed file/media link leaves the bubble and is sent
        // separately, same as history rendering.
        if (splitBubbleParts(bubble).some((part) => part.type === 'file'))
          return (
            <AssistantBubbleParts key={bubbleIndex} text={bubble} conversationId={conversationId} />
          );
        const { stable, tail } = splitStreamingBlocks(bubble);
        const tailClass = /^\s*(```|~~~)/.test(tail)
          ? 'streaming-code'
          : /^\s*\|/.test(tail)
            ? 'streaming-table'
            : 'streaming-plain';
        return (
          <div className="assistant-bubble" key={bubbleIndex}>
            {stable.map((block, index) => (
              <StableStreamBlock key={index} text={block} conversationId={conversationId} />
            ))}
            {tail &&
              (tailClass === 'streaming-plain' ? (
                <p className={tailClass}>{tail}</p>
              ) : (
                <pre className={tailClass}>{tail}</pre>
              ))}
          </div>
        );
      })}
    </div>
  );
}

export function ChatPage({
  project,
  conversation,
  subagentView = false,
  searchFocus,
  notify,
  hints,
  connected,
  chatReady,
  sending,
  streaming,
  usageStats,
  stopStreaming,
  decideApproval,
  sendMessage,
  appendMessage,
  retryMessage,
  regenerateMessage,
  selectMessageVersion,
  branchMessage,
  rollbackMessage,
  editMessage,
  onPermissionModeChange,
  openMigration,
  openStatus,
  enterBehavior = 'auto',
}: {
  project: Project;
  conversation: Conversation;
  // Viewing a subagent's own （二级） conversation: its workflow
  // (tool steps) shows even under 完全权限 silent mode (2.9.7).
  subagentView?: boolean;
  searchFocus?: { conversationId: string; messageId: string; nonce: number } | null;
  notify: (text: string) => void;
  hints: boolean;
  connected: boolean;
  chatReady: boolean;
  sending: boolean;
  streaming?: StreamingState;
  usageStats?: UsageStats;
  stopStreaming?: () => void;
  decideApproval?: (approvalId: string, decision: 'approve' | 'deny') => void;
  sendMessage: (
    project: Project,
    conversation: Conversation,
    text: string,
    attachments: MessageAttachment[],
    model?: string,
    permissionMode?: PermissionMode,
    reasoningEffort?: ReasoningEffort,
    fastMode?: boolean,
  ) => Promise<boolean>;
  // Mid-generation append (纠偏) while the AI is working.
  // 'ended' = generation finished first; caller sends normally.
  appendMessage?: (
    conversation: Conversation,
    text: string,
    attachments: MessageAttachment[],
    model?: string,
    permissionMode?: PermissionMode,
    reasoningEffort?: ReasoningEffort,
    fastMode?: boolean,
  ) => Promise<boolean | 'ended'>;
  retryMessage: (id: string) => void;
  regenerateMessage?: (
    messageId: string,
    model?: string,
    permissionMode?: PermissionMode,
    reasoningEffort?: ReasoningEffort,
    fastMode?: boolean,
  ) => void;
  selectMessageVersion?: (messageId: string, index: number) => void;
  // Long-press user message menu: 分支 / 编辑 / 删除（回退）.
  branchMessage?: (messageId: string) => Promise<boolean>;
  rollbackMessage?: (messageId: string) => Promise<boolean>;
  editMessage?: (
    messageId: string,
    text: string,
    attachments: MessageAttachment[],
    model?: string,
    permissionMode?: PermissionMode,
    reasoningEffort?: ReasoningEffort,
    fastMode?: boolean,
  ) => Promise<boolean>;
  // Reports the effective permission tier up so the secondary bar
  // can go silent under 完全权限 (tool name + risk only).
  onPermissionModeChange?: (mode: PermissionMode) => void;
  openMigration: () => void;
  openStatus: () => void;
  enterBehavior?: EnterBehavior;
}) {
  // Draft text persists per conversation (localStorage): switching
  // conversations/pages or reloading restores each conversation's own
  // unfinished text. Writes happen synchronously in setDraft, keyed by
  // the conversation the visible draft belongs to (draftOwner), never
  // in an effect — an effect would briefly see the previous
  // conversation's text under the new conversation's id and cross-save
  // it. Clearing stays at the existing call sites, so a draft is only
  // dropped once the server has the message (send/append), and a
  // failed send/edit keeps or restores it exactly as before.
  const [draft, setDraftState] = useState(() => loadComposerDraft(conversation.id));
  const draftOwner = useRef(conversation.id);
  const draftRef = useRef(draft);
  const setDraft = (text: string) => {
    draftRef.current = text;
    setDraftState(text);
    saveComposerDraft(draftOwner.current, text);
  };
  // Belt and braces for page switches / app backgrounding: flush
  // whatever the textarea currently holds (IME composition may not
  // have fired onChange yet) when the page hides or unmounts.
  const composerTextarea = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => {
    const flush = () => {
      const text = composerTextarea.current?.value ?? draftRef.current;
      draftRef.current = text;
      saveComposerDraft(draftOwner.current, text);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', flush);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', flush);
      flush();
    };
  }, []);
  // Async send/append/edit completions land after the user may have
  // switched conversations or typed something new. Only the exact
  // text that was sent is cleared, and only from its own
  // conversation; newer typing (here or stored) is never wiped.
  const clearSentDraft = (conversationId: string, sentText: string) => {
    if (draftOwner.current === conversationId) {
      if (draftRef.current === sentText) setDraft('');
    } else if (loadComposerDraft(conversationId) === sentText) {
      saveComposerDraft(conversationId, '');
    }
  };
  // Failed edit-send puts the edited text back, unless the user has
  // already started a different draft in the meantime.
  const restoreDraft = (conversationId: string, text: string) => {
    if (draftOwner.current === conversationId) {
      if (!draftRef.current) setDraft(text);
    } else if (!loadComposerDraft(conversationId)) {
      saveComposerDraft(conversationId, text);
    }
  };
  const [appendedNotes, setAppendedNotes] = useState<string[]>([]);
  useEffect(() => {
    if (!sending) setAppendedNotes([]);
  }, [sending]);
  const [openStat, setOpenStat] = useState<'session' | 'usage' | null>(null);
  // Carried attachments persist per conversation like the draft
  // text (refs only), so switching pages / backgrounding the app
  // does not drop files the user already attached.
  const [attachments, setAttachmentsState] = useState<
    Array<{ ref: AttachmentRef; preview?: string }>
  >(() => loadComposerAttachments(conversation.id).map((ref) => ({ ref })));
  const attachmentsOwner = useRef(conversation.id);
  const attachmentsRef = useRef(attachments);
  const setAttachments = (
    next:
      | Array<{ ref: AttachmentRef; preview?: string }>
      | ((
          items: Array<{ ref: AttachmentRef; preview?: string }>,
        ) => Array<{ ref: AttachmentRef; preview?: string }>),
  ) => {
    const value = typeof next === 'function' ? next(attachmentsRef.current) : next;
    attachmentsRef.current = value;
    setAttachmentsState(value);
    saveComposerAttachments(
      attachmentsOwner.current,
      value.map((item) => item.ref),
    );
  };
  const [previewAttachment, setPreviewAttachment] = useState<AttachmentRef | null>(null);
  const [uploading, setUploading] = useState(false);
  // Model selection comes straight from Magpie's service interface
  // (/v1/models via the gateway client); the choice persists locally.
  const [models, setModels] = useState<GatewayModel[] | null>(null);
  const [modelError, setModelError] = useState('');
  const [selectedModel, setSelectedModel] = useState(
    () => localStorage.getItem(SELECTED_MODEL_KEY) ?? '',
  );
  const [cachedModelName, setCachedModelName] = useState(() =>
    loadCachedModelName(localStorage.getItem(SELECTED_MODEL_KEY) ?? ''),
  );
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>(() => {
    const stored = localStorage.getItem(REASONING_EFFORT_KEY);
    return EFFORT_OPTIONS.some((option) => option.id === stored)
      ? (stored as ReasoningEffort)
      : 'auto';
  });
  const chooseEffort = (id: ReasoningEffort) => {
    setReasoningEffort(id);
    localStorage.setItem(REASONING_EFFORT_KEY, id);
  };
  // Codex fast mode (lightning): independent of the effort level,
  // persisted, sent as service_tier="priority" when on.
  const [fastMode, setFastMode] = useState(() => localStorage.getItem(FAST_MODE_KEY) === '1');
  const chooseFastMode = (on: boolean) => {
    setFastMode(on);
    localStorage.setItem(FAST_MODE_KEY, on ? '1' : '0');
  };
  // One composer popover at a time: merged model+effort card / context
  // ring. Inside the card, modelList swaps the slider for the list.
  const [composerMenu, setComposerMenu] = useState<'model' | 'context' | null>(null);
  const [modelListOpen, setModelListOpen] = useState(false);
  useEffect(() => {
    setComposerMenu(null);
    setModelListOpen(false);
  }, [conversation.id]);
  useEffect(() => {
    if (!composerMenu) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setComposerMenu(null);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [composerMenu]);
  // System/tool context sizes come from the server estimate (real
  // persona text + enabled tool definitions); dialogue is estimated
  // locally from the visible messages. All labelled 约 in the UI.
  const [contextEstimate, setContextEstimate] = useState<{
    systemTokens: number;
    toolTokens: number;
  } | null>(null);
  useEffect(() => {
    let alive = true;
    fetch(`/api/context-estimate?projectId=${encodeURIComponent(project.id)}`, {
      cache: 'no-store',
    })
      .then((response) => (response.ok ? response.json() : null))
      .then((result) => {
        if (alive && result && typeof result.systemTokens === 'number')
          setContextEstimate({
            systemTokens: result.systemTokens,
            toolTokens: result.toolTokens ?? 0,
          });
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [project.id, conversation.id]);
  useEffect(() => {
    let alive = true;
    modelGatewayClient
      .models()
      .then((result) => {
        if (!alive) return;
        setModels(result.models);
        setModelError('');
        setSelectedModel((current) => {
          const kept =
            current && result.models.some((model) => model.id === current)
              ? current
              : (result.models[0]?.id ?? '');
          if (kept) localStorage.setItem(SELECTED_MODEL_KEY, kept);
          const name = result.models.find((model) => model.id === kept)?.name ?? '';
          cacheModelName(kept, name);
          setCachedModelName(name);
          return kept;
        });
      })
      .catch((error: unknown) => {
        if (!alive) return;
        setModels([]);
        setModelError(error instanceof Error ? error.message : '模型列表读取失败。');
      });
    return () => {
      alive = false;
    };
  }, []);
  // DSH-style permission menu: conversation override (local) wins,
  // otherwise the global backend default. Choosing also saves the
  // global default so new conversations start from the last choice.
  const [permissionChoice, setPermissionChoice] = useState<PermissionMode | null>(() =>
    storedPermissionMode(conversation.id),
  );
  const [permissionDefault, setPermissionDefault] = useState<PermissionMode | null>(null);
  const [permissionMenuOpen, setPermissionMenuOpen] = useState(false);
  useEffect(() => {
    setPermissionChoice(storedPermissionMode(conversation.id));
    setPermissionMenuOpen(false);
  }, [conversation.id]);
  useEffect(() => {
    let alive = true;
    loadToolSettings()
      .then((settings) => {
        if (alive) setPermissionDefault(settings.permissionMode);
      })
      .catch(() => {
        if (alive) setPermissionDefault('auto-review');
      });
    return () => {
      alive = false;
    };
  }, []);
  useEffect(() => {
    if (!permissionMenuOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPermissionMenuOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [permissionMenuOpen]);
  // Approvals raised without a live stream (background subagents,
  // browser-handover wake turns): poll the pending list and render
  // the cards here. Cards already in the live stream are filtered
  // out by approvalId at render.
  const [pendingApprovals, setPendingApprovals] = useState<PendingToolApproval[]>([]);
  useEffect(() => {
    let alive = true;
    const load = () =>
      loadPendingApprovals()
        .then((items) => {
          if (!alive) return;
          const next = items.filter(
            (item) => item.subagent || item.conversationId === conversation.id,
          );
          // Keep the same array when nothing changed: a fresh array every
          // 3s re-rendered the whole chat and remounted open previews.
          setPendingApprovals((previous) =>
            previous.length === next.length &&
            previous.every((item, index) => item.approvalId === next[index]?.approvalId)
              ? previous
              : next,
          );
        })
        .catch(() => {});
    void load();
    const timer = setInterval(load, 3000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [conversation.id]);
  const decidePendingApproval = (approvalId: string, decision: 'approve' | 'deny') => {
    setPendingApprovals((items) => items.filter((item) => item.approvalId !== approvalId));
    void decideToolApproval(approvalId, decision).catch(() => {});
  };
  const permissionMode = permissionChoice ?? permissionDefault ?? 'auto-review';
  useEffect(() => {
    onPermissionModeChange?.(permissionMode);
  }, [permissionMode, onPermissionModeChange]);
  // A waiting approval always pops up as an in-app notification
  // over the chat (2.9.5, all tiers since 2.9.6) instead of
  // sitting inline in the message flow where it is easy to miss
  // while the main agent keeps chatting / a subagent works in the
  // background. It is NOT a system notification — the user is
  // inside the app, so the popup is rendered here. Under 完全权限
  // nothing should wait (children inherit the tier); if something
  // still does, it pops up the same way instead of burying itself
  // in the conversation. Settled approvals stay inline as record.
  const approvalPopupMode = true;
  // Background silent mode: task flow stays out of the main chat.
  // Inside a subagent's own conversation the workflow IS the
  // content, so it always shows there (2.9.7).
  const hideTaskFlow = permissionMode === 'full' && !subagentView;
  const [approvalNow, setApprovalNow] = useState(() => Date.now());
  const waitingApprovals = [
    ...(streaming?.approvals ?? [])
      .filter((approval) => !approval.decision)
      .map((approval) => ({
        approval,
        decide: (approvalId: string, decision: 'approve' | 'deny') =>
          decideApproval?.(approvalId, decision),
      })),
    ...pendingApprovals
      .filter((item) => !streaming?.approvals?.some((live) => live.approvalId === item.approvalId))
      .map((approval) => ({ approval, decide: decidePendingApproval })),
  ].filter(({ approval }) => {
    const expiresAt = Date.parse(approval.expiresAt);
    // Keep an expired popup briefly so the timeout is seen, then drop.
    return Number.isNaN(expiresAt) || expiresAt > approvalNow - 5000;
  });
  useEffect(() => {
    if (!waitingApprovals.length) return;
    const timer = setInterval(() => setApprovalNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [waitingApprovals.length]);
  const choosePermission = (mode: PermissionMode) => {
    setPermissionChoice(mode);
    setPermissionDefault(mode);
    setPermissionMenuOpen(false);
    storePermissionMode(conversation.id, mode);
    void updateToolSettings({ permissionMode: mode }).catch(() => {});
    const option = PERMISSION_OPTIONS.find((item) => item.id === mode);
    notify(`授权已切换为「${option?.label ?? mode}」：${option?.hint ?? ''}`);
  };
  // Enter behavior: auto = desktop Enter sends / Shift+Enter newline,
  // touch (coarse pointer) Enter only inserts a newline and sending is
  // the send button. Settings can force either behavior.
  const [coarsePointer, setCoarsePointer] = useState(
    () => typeof matchMedia !== 'undefined' && matchMedia('(pointer: coarse)').matches,
  );
  useEffect(() => {
    if (typeof matchMedia === 'undefined') return;
    const media = matchMedia('(pointer: coarse)');
    const onChange = () => setCoarsePointer(media.matches);
    onChange();
    media.addEventListener?.('change', onChange);
    return () => media.removeEventListener?.('change', onChange);
  }, []);
  const enterSends = enterBehavior === 'send' || (enterBehavior === 'auto' && !coarsePointer);
  const chooseModel = (id: string, name?: string | null) => {
    setSelectedModel(id);
    if (id) localStorage.setItem(SELECTED_MODEL_KEY, id);
    else localStorage.removeItem(SELECTED_MODEL_KEY);
    cacheModelName(id, name);
    setCachedModelName(name ?? '');
  };
  const textarea = useRef<HTMLTextAreaElement>(null);
  const cameraInput = useRef<HTMLInputElement>(null);
  const photoInput = useRef<HTMLInputElement>(null);
  const videoInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const effortSliderWrap = useRef<HTMLSpanElement>(null);
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  useEffect(() => {
    if (!attachMenuOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setAttachMenuOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [attachMenuOpen]);
  const messageEnd = useRef<HTMLDivElement>(null);
  const scrollBody = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const composerAreaRef = useRef<HTMLDivElement>(null);
  // Stick-to-bottom only while the user is at (or near) the bottom.
  // Scrolling up during output releases the pin immediately and shows
  // a jump-to-bottom button instead of dragging the view back down.
  const pinnedToBottom = useRef(true);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);
  // Stop is destructive and easy to fat-finger next to send: one tap
  // asks first, only the dialog's confirm actually stops generation.
  const [confirmStop, setConfirmStop] = useState(false);
  useEffect(() => {
    if (!sending) setConfirmStop(false);
  }, [sending]);
  // Long-press (touch) / right-click / hover-button menu on a user
  // message: 分支 / 编辑 / 删除（回退到上一轮）. Each asks first with
  // the impact spelled out; 编辑 refills the composer and only
  // truncates when the edited message is actually sent.
  const [messageMenu, setMessageMenu] = useState<{
    message: ChatMessage;
    left: number;
    top: number;
  } | null>(null);
  const [confirmMessageAction, setConfirmMessageAction] = useState<{
    action: 'branch' | 'edit' | 'delete';
    message: ChatMessage;
  } | null>(null);
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  // Rewrite covers the old reply in place: while generating, the
  // switcher already shows <2/2> and < lets the user peek at the old
  // version (1/2) without stopping generation; > returns to the
  // in-progress new version.
  const [regenViewOld, setRegenViewOld] = useState(false);
  useEffect(() => {
    setRegenViewOld(false);
  }, [streaming?.regeneratingMessageId, streaming?.editingMessageId]);
  const [messageActionBusy, setMessageActionBusy] = useState(false);
  const longPressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    setMessageMenu(null);
    setConfirmMessageAction(null);
    setEditingMessageId(null);
  }, [conversation.id]);
  useEffect(() => {
    if (!messageMenu && !confirmMessageAction) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMessageMenu(null);
        setConfirmMessageAction(null);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [messageMenu, confirmMessageAction]);
  // Scroll bookkeeping that tells a real user scroll-up apart from the
  // layout shifts that used to release the pin by accident: the soft
  // keyboard opening shrinks clientHeight (distance to bottom grows
  // without the user scrolling), and our own follow/jump scrolls fire
  // scroll events too. Only a genuine scroll-up releases the pin; a
  // keyboard resize while pinned re-glues to the latest line instead
  // of showing the jump-to-bottom button.
  const lastScrollTop = useRef(0);
  const lastClientHeight = useRef<number | null>(null);
  const suppressScrollUntil = useRef(0);
  const scrollToBottom = (behavior: ScrollBehavior = 'auto') => {
    const body = scrollBody.current;
    if (!body) return;
    if (behavior === 'smooth' && typeof body.scrollTo === 'function') {
      // Intermediate positions of the animated jump must not be read
      // as the user scrolling away.
      suppressScrollUntil.current = Date.now() + 800;
      body.scrollTo({ top: body.scrollHeight, behavior });
    } else body.scrollTop = body.scrollHeight;
    lastScrollTop.current = body.scrollTop;
  };
  // Measure the real composer block (input box + stats pills + the
  // floating-nav clearance its bottom padding reserves) and publish it
  // as --composer-height on the panel. The message scroller is a flex
  // sibling above the composer (never covered by it), and the scroll
  // padding / end spacer use this so the last line keeps a constant
  // gap above the composer even when it grows (attachments, multiline
  // draft, soft keyboard).
  useEffect(() => {
    const area = composerAreaRef.current;
    const panel = panelRef.current;
    if (!area || !panel) return;
    const publish = () => {
      panel.style.setProperty('--composer-height', `${area.offsetHeight}px`);
      if (pinnedToBottom.current) scrollToBottom();
    };
    publish();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(publish);
    observer.observe(area);
    return () => observer.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const onScrollBody = () => {
    const body = scrollBody.current;
    if (!body) return;
    const distance = body.scrollHeight - body.scrollTop - body.clientHeight;
    const clientHeightChanged =
      lastClientHeight.current !== null &&
      Math.abs(body.clientHeight - lastClientHeight.current) > 1;
    const scrolledUp = body.scrollTop < lastScrollTop.current - 4;
    lastScrollTop.current = body.scrollTop;
    lastClientHeight.current = body.clientHeight;
    if (distance <= 32) {
      pinnedToBottom.current = true;
      setShowJumpToBottom(false);
      return;
    }
    if (Date.now() < suppressScrollUntil.current) return;
    if (clientHeightChanged) {
      // Keyboard opened/closed (or rotation): not a user scroll. Keep
      // following the latest line while pinned; never pop the button.
      if (pinnedToBottom.current) scrollToBottom();
      return;
    }
    // Any remaining scroll event this far from the bottom is the user
    // moving away (content growth fires no scroll event, keyboard and
    // programmatic scrolls are handled above).
    if (distance > 160) {
      pinnedToBottom.current = false;
      setShowJumpToBottom(true);
    } else if (scrolledUp) pinnedToBottom.current = false;
  };
  // Soft-keyboard / viewport resizes: while pinned, stay glued to the
  // latest line once the keyboard settles; never treat it as scrolling.
  useEffect(() => {
    const onResize = () => {
      if (pinnedToBottom.current) scrollToBottom();
    };
    window.addEventListener('resize', onResize);
    window.visualViewport?.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      window.visualViewport?.removeEventListener('resize', onResize);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    // Conversation switch: show that conversation's own saved draft
    // (the previous one is already persisted under its own key).
    draftOwner.current = conversation.id;
    draftRef.current = loadComposerDraft(conversation.id);
    setDraftState(draftRef.current);
    attachmentsOwner.current = conversation.id;
    attachmentsRef.current = loadComposerAttachments(conversation.id).map((ref) => ({ ref }));
    setAttachmentsState(attachmentsRef.current);
    setPreviewAttachment(null);
    setOpenStat(null);
    pinnedToBottom.current = true;
    setShowJumpToBottom(false);
    scrollToBottom();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversation.id]);
  // Search jump: scroll the matched message into view and highlight
  // it briefly. Runs after the conversation switch render; unpins
  // stick-to-bottom so the view stays on the hit.
  const [searchHitId, setSearchHitId] = useState<string | null>(null);
  useEffect(() => {
    if (!searchFocus || searchFocus.conversationId !== conversation.id) return;
    const frame = window.requestAnimationFrame(() => {
      const escaped =
        typeof CSS !== 'undefined' && CSS.escape
          ? CSS.escape(searchFocus.messageId)
          : searchFocus.messageId.replace(/["\\]/g, '\\$&');
      const element = scrollBody.current?.querySelector(`[data-message-id="${escaped}"]`);
      if (!element) return;
      pinnedToBottom.current = false;
      element.scrollIntoView({ block: 'center' });
      setSearchHitId(searchFocus.messageId);
    });
    const timer = setTimeout(() => setSearchHitId(null), 4000);
    return () => {
      window.cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [searchFocus, conversation.id, conversation.messages.length]);
  useEffect(() => {
    if (!openStat) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpenStat(null);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [openStat]);
  // Follow new output only while pinned (untouched screen = glued to
  // the latest line; the user scrolling up releases it for this reply).
  // Instant scrollTop (not smooth scrollIntoView) so per-frame
  // character growth stays glued without animation lag, and the
  // messages bottom padding stays visible as the constant gap above
  // the composer. While unpinned, surface the jump button once the
  // output has grown clearly past the reading position.
  useEffect(() => {
    if (pinnedToBottom.current) {
      const frame = window.requestAnimationFrame(() => {
        if (pinnedToBottom.current) scrollToBottom();
      });
      return () => window.cancelAnimationFrame(frame);
    }
    const body = scrollBody.current;
    if (body && body.scrollHeight - body.scrollTop - body.clientHeight > 160)
      setShowJumpToBottom(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    conversation.messages.length,
    sending,
    streaming?.text,
    streaming?.reasoning,
    streaming?.toolSteps?.length,
    streaming?.approvals?.length,
    streaming?.timeline?.length,
  ]);

  const isRoot = project.kind === 'root';
  const isProject = project.kind === 'project';
  const sendLock = useRef(false);
  // No forced project creation: the root/default project is a normal
  // place to chat. Creating a project is an optional entry, not a gate.
  const writable = (isRoot || isProject) && conversation.storage === 'server' && chatReady;

  async function deliver(text: string, files: MessageAttachment[]) {
    if (sendLock.current || sending || !writable || (!text.trim() && files.length === 0))
      return false;
    sendLock.current = true;
    try {
      return await sendMessage(
        project,
        conversation,
        text.trim(),
        files,
        selectedModel || undefined,
        permissionMode,
        reasoningEffort,
        fastMode,
      );
    } finally {
      sendLock.current = false;
    }
  }
  async function send(event?: FormEvent) {
    event?.preventDefault();
    pinnedToBottom.current = true;
    setShowJumpToBottom(false);
    // AI is working and the composer has content: this is an append
    // (纠偏), not a new turn and not a stop. Queued into the live
    // run; draft clears only once the server has it.
    if (sending && appendMessage && !editingMessageId) {
      if (sendLock.current || !writable || (!draft.trim() && attachments.length === 0)) return;
      sendLock.current = true;
      const appendDraft = draft;
      const appendText = draft.trim();
      const appendFiles = attachments;
      try {
        const ok = await appendMessage(
          conversation,
          appendText,
          appendFiles.map((item) => item.ref),
          selectedModel || undefined,
          permissionMode,
          reasoningEffort,
          fastMode,
        );
        if (ok === 'ended') {
          // Append raced the finish line: send as the next message.
          const sent = await sendMessage(
            project,
            conversation,
            appendText,
            appendFiles.map((item) => item.ref),
            selectedModel || undefined,
            permissionMode,
            reasoningEffort,
            fastMode,
          );
          if (sent) {
            clearSentDraft(conversation.id, appendDraft);
            if (draftOwner.current === conversation.id) {
              setAttachments([]);
              textarea.current?.focus();
            }
          }
        } else if (ok) {
          clearSentDraft(conversation.id, appendDraft);
          if (draftOwner.current === conversation.id) {
            setAppendedNotes((notes) => [...notes, appendText || '附件']);
            setAttachments([]);
            textarea.current?.focus();
          }
        }
      } finally {
        sendLock.current = false;
      }
      return;
    }
    // Editing a past user message: sending rewrites it, truncates
    // everything after its reply and regenerates from there.
    if (editingMessageId && editMessage) {
      if (sendLock.current || sending || !writable || (!draft.trim() && attachments.length === 0))
        return;
      sendLock.current = true;
      const editingId = editingMessageId;
      const editingDraft = draft;
      const editingFiles = attachments;
      // Cover in place immediately: banner/composer clear now, the
      // edited text + generating reply take over the original rows.
      setEditingMessageId(null);
      setDraft('');
      setAttachments([]);
      try {
        const ok = await editMessage(
          editingId,
          editingDraft.trim(),
          editingFiles.map((item) => item.ref),
          selectedModel || undefined,
          permissionMode,
          reasoningEffort,
          fastMode,
        );
        if (ok) {
          if (draftOwner.current === conversation.id) textarea.current?.focus();
        } else {
          restoreDraft(conversation.id, editingDraft);
          if (draftOwner.current === conversation.id) {
            setEditingMessageId(editingId);
            setAttachments(editingFiles);
          }
        }
      } finally {
        sendLock.current = false;
      }
      return;
    }
    const sentDraft = draft;
    if (
      await deliver(
        draft,
        attachments.map((item) => item.ref),
      )
    ) {
      clearSentDraft(conversation.id, sentDraft);
      if (draftOwner.current === conversation.id) {
        setAttachments([]);
        textarea.current?.focus();
      }
    }
  }
  const messageMenuEnabled = (message: ChatMessage) =>
    message.role === 'user' &&
    message.status === 'completed' &&
    conversation.storage === 'server' &&
    writable &&
    !sending;
  const openMessageMenu = (message: ChatMessage, anchor: HTMLElement) => {
    if (!messageMenuEnabled(message)) return;
    const rect = anchor.getBoundingClientRect();
    const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
    const viewportHeight = document.documentElement.clientHeight || window.innerHeight;
    const menuWidth = 240;
    const menuHeight = 176;
    setMessageMenu({
      message,
      left: Math.max(12, Math.min(rect.right - menuWidth, viewportWidth - menuWidth - 12)),
      top:
        rect.bottom + menuHeight + 12 <= viewportHeight
          ? rect.bottom + 6
          : Math.max(12, rect.top - menuHeight - 6),
    });
  };
  const startLongPress = (message: ChatMessage, event: ReactPointerEvent<HTMLElement>) => {
    if (!messageMenuEnabled(message) || event.button !== 0) return;
    if ((event.target as HTMLElement).closest('button, a, video, audio')) return;
    const anchor = event.currentTarget;
    cancelLongPress();
    longPressTimer.current = setTimeout(() => openMessageMenu(message, anchor), 500);
  };
  const cancelLongPress = () => {
    if (longPressTimer.current) clearTimeout(longPressTimer.current);
    longPressTimer.current = null;
  };
  async function runMessageAction() {
    if (!confirmMessageAction || messageActionBusy) return;
    const { action, message } = confirmMessageAction;
    if (action === 'edit') {
      setConfirmMessageAction(null);
      setEditingMessageId(message.id);
      setDraft(message.text);
      setAttachments(
        (message.attachments ?? [])
          .filter((entry): entry is AttachmentRef => typeof entry === 'object' && entry !== null)
          .map((ref) => ({ ref })),
      );
      textarea.current?.focus();
      return;
    }
    setMessageActionBusy(true);
    try {
      const ok =
        action === 'branch'
          ? await branchMessage?.(message.id)
          : await rollbackMessage?.(message.id);
      if (ok) setConfirmMessageAction(null);
    } finally {
      setMessageActionBusy(false);
    }
  }
  // Retry/regenerate never sends a new user turn: it streams a new
  // version of this assistant reply, switchable with <1/2>.
  function regenerate(message: ChatMessage) {
    if (sending || !writable) return;
    regenerateMessage?.(
      message.id,
      selectedModel || undefined,
      permissionMode,
      reasoningEffort,
      fastMode,
    );
  }

  async function addFiles(files: FileList | File[]) {
    const list = Array.from(files);
    if (!list.length || !writable) return;
    if (attachments.length + list.length > 6) {
      notify('附件最多 6 个。');
      return;
    }
    setUploading(true);
    try {
      for (const picked of list) {
        try {
          // Pictures go out as pictures: HEIC/AVIF/BMP/TIFF and
          // extension-less camera files become JPEG first.
          const file = await normalizeAttachmentFile(picked);
          const ref = await uploadAttachment(conversation.id, file);
          setAttachments((items) => [
            ...items,
            { ref, preview: ref.kind === 'image' ? URL.createObjectURL(file) : undefined },
          ]);
        } catch (error) {
          notify(error instanceof Error ? error.message : '附件上传失败。');
        }
      }
    } finally {
      setUploading(false);
    }
  }

  // dsh-style session/usage stat pills under the composer. Turns are
  // user rounds, steps are assistant messages (tool steps join later),
  // TPS = output tokens / cumulative model time, TTFT is averaged from
  // the server-measured first-delta time. Cache rows only appear when
  // the upstream actually reported cached tokens.
  // History aggregates (3.4.2): one pass, memoized on the messages
  // array. Streaming frames re-render ChatPage constantly; they must
  // not re-filter/re-estimate the whole history each frame. Live tool
  // steps join the step count via the length dep only.
  const liveToolSteps = sending ? (streaming?.toolSteps?.length ?? 0) : 0;
  const { turns, steps, estimatedInput, estimatedOutput, dialogueTokens } = useMemo(() => {
    let turns = 0;
    let steps = liveToolSteps;
    let estimatedInput = 0;
    let estimatedOutput = 0;
    let dialogueTokens = 0;
    for (const m of conversation.messages) {
      if (m.kind === 'receipt' || m.hidden) continue;
      const tokens = estimateTokens(m.text ?? '');
      dialogueTokens += tokens;
      steps += m.toolSteps?.length ?? 0;
      if (m.role === 'user') {
        turns += 1;
        estimatedInput += tokens;
      } else if (m.role === 'assistant') {
        steps += 1;
        estimatedOutput += tokens;
      }
    }
    return { turns, steps, estimatedInput, estimatedOutput, dialogueTokens };
  }, [conversation.messages, liveToolSteps]);
  const reported = !!usageStats?.reported;
  const inputTokens = reported ? usageStats.promptTokens : estimatedInput;
  const outputTokens = reported ? usageStats.completionTokens : estimatedOutput;
  const totalTokens = reported ? usageStats.totalTokens : estimatedInput + estimatedOutput;
  const cachedTokens = usageStats?.cachedTokens ?? 0;
  const cacheReported = !!usageStats?.cacheReported;
  const cacheHit =
    cacheReported && inputTokens > 0 ? Math.round((cachedTokens / inputTokens) * 100) : null;
  const modelMs = usageStats?.modelMs ?? 0;
  const tps = modelMs > 0 && outputTokens > 0 ? outputTokens / (modelMs / 1000) : null;
  const ttftAvgMs =
    usageStats && usageStats.ttftCount > 0 ? usageStats.ttftTotalMs / usageStats.ttftCount : null;
  // Context-window ring: dialogue estimated from visible messages,
  // system/tools from the server estimate; window from the selected
  // model's declared contextWindow (unknown -> ring shows usage only).
  const systemTokens = contextEstimate?.systemTokens ?? 0;
  const toolTokens = permissionMode === 'off' ? 0 : (contextEstimate?.toolTokens ?? 0);
  const contextUsed = systemTokens + toolTokens + dialogueTokens;
  const contextWindow = models?.find((model) => model.id === selectedModel)?.contextWindow ?? null;
  const contextPercent =
    contextWindow && contextWindow > 0
      ? Math.min(100, Math.round((contextUsed / contextWindow) * 100))
      : null;
  const effortOption =
    EFFORT_OPTIONS.find((option) => option.id === reasoningEffort) ??
    EFFORT_OPTIONS.find((option) => option.id === 'auto')!;
  const selectedModelName = modelDisplayName(
    selectedModel,
    models?.find((model) => model.id === selectedModel)?.name || cachedModelName,
  );
  const effortStopIndex = Math.max(
    0,
    EFFORT_STOPS.findIndex((option) => option.id === reasoningEffort),
  );
  const isMaxEffort = reasoningEffort === 'max';
  // Fast mode speeds up only the MAX galaxy slider + its stars.
  // playbackRate keeps the current phase, so toggling fast does not
  // make the loop jump; the MAX labels live outside the wrap and
  // keep their normal speed.
  useLayoutEffect(() => {
    const wrap = effortSliderWrap.current;
    if (!wrap || typeof wrap.getAnimations !== 'function') return;
    const rate = fastMode ? 3.5 : 1;
    for (const animation of wrap.getAnimations({ subtree: true })) {
      animation.playbackRate = rate;
    }
  }, [fastMode, isMaxEffort, composerMenu, modelListOpen]);

  // Streaming reply body (reasoning fold + interleaved timeline),
  // shared by the bottom streaming article for a fresh send and by
  // the in-place rewrite cover over the old reply.
  // Tool calls are work, not replying: 工作中 while any tool runs
  // (or waits on approval), 正在回复 only once reply text streams.
  const streamingStatus = streaming?.toolSteps?.some(
    (step) => step.status === 'running' || step.status === 'awaiting_approval',
  )
    ? '工作中'
    : streaming?.text
      ? '正在回复'
      : streaming?.toolSteps?.length || streaming?.approvals?.length
        ? '工作中'
        : '正在思考';
  const renderStreamingBody = () => (
    <>
      {streaming?.reasoning ? (
        <details className="turn-process" data-state="reasoning">
          <summary aria-expanded="false">{streaming.text ? '思考过程' : '正在思考…'}</summary>
          <p className="streaming-reasoning">{streaming.reasoning}</p>
        </details>
      ) : null}
      {(() => {
        // Render in occurrence order: [approval] text [approval]
        // text. Approvals still waiting must not let later text jump
        // above them, and text already shown stays above the next
        // approval card.
        const timeline = streaming?.timeline?.length
          ? streaming.timeline
          : [
              ...(streaming?.toolSteps ?? []).map((step) => ({
                kind: 'tool' as const,
                callId: step.callId,
              })),
              ...(streaming?.approvals ?? []).map((approval) => ({
                kind: 'approval' as const,
                approvalId: approval.approvalId,
              })),
              ...(streaming?.toolsFallback
                ? [{ kind: 'note' as const, text: streaming.toolsFallback }]
                : []),
              ...(streaming?.text ? [{ kind: 'text' as const, text: streaming.text }] : []),
            ];
        const nodes: React.ReactNode[] = [];
        let toolRun: DisplayToolStep[] = [];
        const flushTools = (key: string) => {
          if (!toolRun.length) return;
          nodes.push(<ToolStepsDetails key={key} steps={toolRun} live />);
          toolRun = [];
        };
        timeline.forEach((item, index) => {
          if (item.kind === 'tool') {
            const step = streaming?.toolSteps.find((entry) => entry.callId === item.callId);
            if (step && !hideTaskFlow) toolRun.push(step);
            return;
          }
          flushTools(`tools-${index}`);
          if (item.kind === 'approval') {
            const approval = streaming?.approvals.find(
              (entry) => entry.approvalId === item.approvalId,
            );
            // Waiting approvals pop up as in-app notifications;
            // only settled ones stay inline as the record.
            if (approval && approval.decision && !hideTaskFlow)
              nodes.push(
                <ApprovalCard
                  key={approval.approvalId}
                  approval={approval}
                  onDecide={(approvalId, decision) => decideApproval?.(approvalId, decision)}
                />,
              );
          } else if (item.kind === 'webpage') {
            nodes.push(
              <WebpageCard
                key={`webpage-${index}`}
                url={item.url}
                title={item.title}
                message={item.message}
                thumbnail={item.thumbnail}
              />,
            );
          } else if (item.kind === 'append') {
            nodes.push(
              <AppendBubble
                key={`append-${index}`}
                text={item.text}
                attachments={item.attachments}
                conversationId={conversation.id}
              />,
            );
          } else if (item.kind === 'note') {
            nodes.push(
              <SummaryNote
                key={`note-${index}`}
                text={item.text}
                detail={item.detail}
                rolling={item.rolling}
                conversationId={conversation.id}
              />,
            );
          } else if (item.text) {
            nodes.push(
              <StreamingText
                key={`text-${index}`}
                text={item.text}
                conversationId={conversation.id}
              />,
            );
          }
        });
        flushTools('tools-end');
        return nodes;
      })()}
    </>
  );

  // Hoisted out of the message map (3.4.2): these used to re-scan the
  // whole history for every message on every streaming frame.
  const editAnchorIndex = streaming?.editingMessageId
    ? conversation.messages.findIndex((entry) => entry.id === streaming.editingMessageId)
    : -1;
  const editKeepThrough =
    editAnchorIndex >= 0
      ? conversation.messages[editAnchorIndex + 1]?.role === 'assistant' &&
        conversation.messages[editAnchorIndex + 1]?.kind !== 'receipt'
        ? editAnchorIndex + 1
        : editAnchorIndex
      : -1;
  const appendSegmentIds = useMemo(() => {
    const ids = new Set<string>();
    for (const entry of conversation.messages)
      for (const segment of entry.segments ?? [])
        if (segment.type === 'append' && segment.messageId) ids.add(segment.messageId);
    return ids;
  }, [conversation.messages]);

  return (
    <div className="chat-layout">
      {approvalPopupMode && waitingApprovals.length > 0 && (
        <div className="approval-notifications" aria-label="权限申请通知">
          {waitingApprovals.map(({ approval, decide }) => (
            <ApprovalCard key={approval.approvalId} approval={approval} onDecide={decide} />
          ))}
        </div>
      )}
      <section className="conversation-panel" aria-label="项目对话" ref={panelRef}>
        <div className="conversation-body has-messages" ref={scrollBody} onScroll={onScrollBody}>
          <div className="messages" aria-live="polite">
            {isRoot && conversation.messages.length === 0 && (
              <div className="chat-empty">
                <span className="chat-empty-icon">
                  <Sparkles size={20} />
                </span>
                <strong>直接开始对话</strong>
                {hints && <span>下面输入就能聊，对话保存在默认项目里；想分开管理可创建项目。</span>}
              </div>
            )}
            {isProject && conversation.messages.length === 0 && (
              <div className="chat-empty">
                <span className="chat-empty-icon">
                  <Sparkles size={20} />
                </span>
                <strong>在「{project.name}」开始对话</strong>
                {hints && <span>消息会保存在这个项目里，下面输入就能聊。</span>}
              </div>
            )}
            {conversation.messages.map((message, messageIndex) => {
              // Quiet system-to-model notes (browser takeover etc.)
              // live in history for the model only, never rendered.
              if (message.hidden) return null;
              // Edit in flight covers in place: everything after the
              // anchor's reply is being truncated server-side, so hide
              // it now instead of leaving it under the generating row.
              if (editAnchorIndex >= 0 && messageIndex > editKeepThrough) return null;
              // Breakpoint appends render inside the reply (segments /
              // live timeline); hide the standalone row so the bubble
              // sits at the insertion point, not before the reply.
              // While sending, hide even before the SSE bubble lands;
              // if generation ends without a segment, sending flips
              // false and the row reappears (never lost).
              if (
                message.role === 'user' &&
                message.append &&
                (sending || appendSegmentIds.has(message.id))
              )
                return null;
              const isEditingAnchor = sending && streaming?.editingMessageId === message.id;
              const failedAssistant = message.role === 'assistant' && message.status === 'failed';
              const receipt = message.role === 'assistant' && message.kind === 'receipt';
              // Rewrite in place: the old reply is covered immediately
              // by the generating new version (<2/2>), peekable back
              // to the old one (<1/2>) while generation continues.
              const isRegenerating = sending && streaming?.regeneratingMessageId === message.id;
              const regenCover = isRegenerating && !regenViewOld;
              // Edit generation shares the rewrite switcher: the same
              // <2/2> under the user message and under its reply, one
              // regenViewOld state, so peeking moves both together.
              const editReply =
                isEditingAnchor ||
                (message.role === 'user' &&
                  sending &&
                  conversation.messages[messageIndex + 1]?.id === streaming?.regeneratingMessageId)
                  ? conversation.messages[messageIndex + 1]
                  : undefined;
              const isRegenAnchor = !!editReply && !isEditingAnchor;
              const regenTotal = (message.versionCount ?? editReply?.versionCount ?? 1) + 1;
              const regenSwitcher =
                isRegenerating || isEditingAnchor || isRegenAnchor ? (
                  <span className="version-switcher" aria-label="回复版本">
                    <button
                      type="button"
                      aria-label="上一个版本"
                      disabled={regenViewOld}
                      onClick={() => setRegenViewOld(true)}
                    >
                      <ChevronLeft size={13} />
                    </button>
                    <span className="version-position">
                      {regenViewOld
                        ? (message.versionIndex ?? editReply?.versionIndex ?? 0) + 1
                        : regenTotal}
                      /{regenTotal}
                    </span>
                    <button
                      type="button"
                      aria-label="下一个版本"
                      disabled={!regenViewOld}
                      onClick={() => setRegenViewOld(false)}
                    >
                      <ChevronRight size={13} />
                    </button>
                  </span>
                ) : null;
              return (
                <article
                  key={message.id}
                  data-message-id={message.id}
                  className={`message message-${message.role}${failedAssistant ? ' message-failed' : ''}${receipt ? ' message-receipt' : ''}${editingMessageId === message.id ? ' message-editing' : ''}${searchHitId === message.id ? ' message-search-hit' : ''}`}
                  onPointerDown={
                    message.role === 'user' ? (event) => startLongPress(message, event) : undefined
                  }
                  onPointerUp={message.role === 'user' ? cancelLongPress : undefined}
                  onPointerLeave={message.role === 'user' ? cancelLongPress : undefined}
                  onPointerCancel={message.role === 'user' ? cancelLongPress : undefined}
                  onContextMenu={
                    message.role === 'user'
                      ? (event) => {
                          if (!messageMenuEnabled(message)) return;
                          event.preventDefault();
                          cancelLongPress();
                          openMessageMenu(message, event.currentTarget);
                        }
                      : undefined
                  }
                >
                  {message.role === 'assistant' && !receipt && (
                    <span className="message-avatar assistant-avatar" aria-hidden="true">
                      <Sparkles size={15} />
                    </span>
                  )}
                  <div className="message-content">
                    {message.role === 'assistant' &&
                      !receipt &&
                      (!failedAssistant || isRegenerating) && (
                        <div className="message-author">
                          M·Aigent
                          {regenCover && (
                            <span className="streaming-status">
                              {streamingStatus}
                              <span className="streaming-dots" aria-hidden="true" />
                            </span>
                          )}
                          {message.kind === 'legacy' && <Badge>旧版记录</Badge>}
                          {messageTime(message) && (
                            <time className="message-time">{messageTime(message)}</time>
                          )}
                        </div>
                      )}
                    {message.role === 'assistant' &&
                    !receipt &&
                    !regenCover &&
                    !hideTaskFlow &&
                    !message.segments?.length &&
                    message.toolSteps?.length ? (
                      <ToolStepsDetails steps={message.toolSteps as ToolStepSummary[]} />
                    ) : null}
                    {message.role === 'assistant' &&
                    !receipt &&
                    !regenCover &&
                    message.segments?.length ? (
                      <HistorySegments
                        segments={message.segments}
                        conversationId={conversation.id}
                        includeText={!failedAssistant}
                        hideTaskFlow={hideTaskFlow}
                      />
                    ) : null}
                    {/* Attachments sit above the text bubble, not dangling below it. */}
                    {!regenCover &&
                    (isEditingAnchor && !regenViewOld
                      ? streaming?.editingAttachments
                      : message.attachments
                    )?.length ? (
                      <div className="message-attachments">
                        {(isEditingAnchor && !regenViewOld
                          ? streaming?.editingAttachments
                          : message.attachments
                        )?.map((entry, attachmentIndex) =>
                          typeof entry === 'string' ? (
                            <div className="message-attachment" key={`${entry}-${attachmentIndex}`}>
                              <Paperclip size={13} />
                              {entry}
                              <small>仅名称</small>
                            </div>
                          ) : (
                            <Suspense key={entry.id} fallback={null}>
                              <FilePreviewCard
                                target={{
                                  name: entry.name,
                                  url: attachmentUrl(conversation.id, entry.id),
                                  downloadUrl: attachmentUrl(conversation.id, entry.id, true),
                                  size: entry.size,
                                  kind: entry.kind,
                                }}
                                conversationId={conversation.id}
                              />
                            </Suspense>
                          ),
                        )}
                      </div>
                    ) : null}
                    {regenCover ? (
                      renderStreamingBody()
                    ) : failedAssistant ? (
                      <div className="message-error" role="alert">
                        <AlertTriangle size={16} aria-hidden="true" />
                        <div className="message-error-text">
                          <strong>模型调用失败</strong>
                          <span>
                            {message.text.replace(/^模型调用失败[：:]/, '') || '上游没有返回。'}
                          </span>
                        </div>
                        {(isProject || isRoot) && (
                          <button
                            type="button"
                            className="message-retry"
                            aria-label="重试这条消息"
                            disabled={sending}
                            onClick={() => regenerate(message)}
                          >
                            <RotateCcw size={13} />
                            重试
                          </button>
                        )}
                      </div>
                    ) : receipt ? (
                      <p className="message-receipt-text">
                        <span>存储回执</span>
                        {message.text}
                      </p>
                    ) : message.role === 'assistant' ? (
                      !message.segments?.length &&
                      message.text &&
                      splitMessageBubbles(message.text).map((bubble, bubbleIndex) => (
                        <AssistantBubbleParts
                          key={bubbleIndex}
                          text={bubble}
                          conversationId={conversation.id}
                        />
                      ))
                    ) : (
                      (isEditingAnchor && !regenViewOld
                        ? streaming?.editingText
                        : message.text) && (
                        <p className="user-message-text">
                          {isEditingAnchor && !regenViewOld ? streaming?.editingText : message.text}
                        </p>
                      )
                    )}
                    {message.role === 'assistant' && !receipt && !regenCover && message.note && (
                      <p className="tools-fallback-note" role="status">
                        {message.note}
                      </p>
                    )}
                    {message.role === 'assistant' &&
                      !receipt &&
                      (message.text || isRegenerating) && (
                        <div className="message-actions">
                          {isRegenerating ? (
                            regenSwitcher
                          ) : (
                            <>
                              {message.kind !== 'legacy' &&
                                conversation.storage === 'server' &&
                                !failedAssistant &&
                                (isProject || isRoot) && (
                                  <button
                                    type="button"
                                    className="message-regenerate"
                                    aria-label="重写这条回复"
                                    disabled={sending || !writable}
                                    onClick={() => regenerate(message)}
                                  >
                                    <RotateCcw size={12} />
                                    重写
                                  </button>
                                )}
                              <CopyMessageButton
                                text={stripMessageBreaks(message.text)}
                                label="复制回复"
                              />
                              <MessageStatsPill message={message} estimateTokens={estimateTokens} />
                              {message.kind !== 'legacy' && conversation.storage === 'server' && (
                                <>
                                  {(message.versionCount ?? 1) > 1 && (
                                    <span className="version-switcher" aria-label="回复版本">
                                      <button
                                        type="button"
                                        aria-label="上一个版本"
                                        disabled={sending || (message.versionIndex ?? 0) <= 0}
                                        onClick={() =>
                                          selectMessageVersion?.(
                                            message.id,
                                            (message.versionIndex ?? 0) - 1,
                                          )
                                        }
                                      >
                                        <ChevronLeft size={13} />
                                      </button>
                                      <span className="version-position">
                                        {(message.versionIndex ?? 0) + 1}/{message.versionCount}
                                      </span>
                                      <button
                                        type="button"
                                        aria-label="下一个版本"
                                        disabled={
                                          sending ||
                                          (message.versionIndex ?? 0) >=
                                            (message.versionCount ?? 1) - 1
                                        }
                                        onClick={() =>
                                          selectMessageVersion?.(
                                            message.id,
                                            (message.versionIndex ?? 0) + 1,
                                          )
                                        }
                                      >
                                        <ChevronRight size={13} />
                                      </button>
                                    </span>
                                  )}
                                </>
                              )}
                            </>
                          )}
                        </div>
                      )}
                    {message.role === 'user' && (
                      <div className="message-meta">
                        {messageTime(message) && (
                          <time className="message-time">{messageTime(message)}</time>
                        )}
                        {message.status === 'sending' && <span>发送中…</span>}
                        {message.status === 'completed' && conversation.storage === 'server' && (
                          <span className="message-saved" aria-label="已保存">
                            <Check size={11} />
                          </span>
                        )}
                        <CopyMessageButton
                          text={
                            isEditingAnchor && !regenViewOld
                              ? (streaming?.editingText ?? message.text)
                              : message.text
                          }
                          label="复制我的消息"
                        />
                        {isEditingAnchor || isRegenAnchor ? (
                          regenSwitcher
                        ) : (message.versionCount ?? 1) > 1 && conversation.storage === 'server' ? (
                          <span className="version-switcher" aria-label="消息版本">
                            <button
                              type="button"
                              aria-label="上一个版本"
                              disabled={sending || (message.versionIndex ?? 0) <= 0}
                              onClick={() =>
                                selectMessageVersion?.(message.id, (message.versionIndex ?? 0) - 1)
                              }
                            >
                              <ChevronLeft size={13} />
                            </button>
                            <span className="version-position">
                              {(message.versionIndex ?? 0) + 1}/{message.versionCount}
                            </span>
                            <button
                              type="button"
                              aria-label="下一个版本"
                              disabled={
                                sending ||
                                (message.versionIndex ?? 0) >= (message.versionCount ?? 1) - 1
                              }
                              onClick={() =>
                                selectMessageVersion?.(message.id, (message.versionIndex ?? 0) + 1)
                              }
                            >
                              <ChevronRight size={13} />
                            </button>
                          </span>
                        ) : null}
                        {messageMenuEnabled(message) && (
                          <button
                            type="button"
                            className="message-menu-button"
                            aria-label="消息菜单"
                            aria-haspopup="menu"
                            onClick={(event) => openMessageMenu(message, event.currentTarget)}
                          >
                            <MoreHorizontal size={13} aria-hidden="true" />
                          </button>
                        )}
                      </div>
                    )}
                    {message.role === 'user' && message.status === 'failed' && (
                      <div className="message-error" role="alert">
                        <AlertTriangle size={16} aria-hidden="true" />
                        <div className="message-error-text">
                          <strong>{message.outcomeUnknown ? '发送结果待核对' : '发送失败'}</strong>
                          {message.error && <span>{message.error}</span>}
                        </div>
                        <button
                          type="button"
                          className="message-retry"
                          aria-label="核对并重试消息"
                          onClick={() => retryMessage(message.id)}
                        >
                          <RotateCcw size={13} />
                          核对并重试
                        </button>
                      </div>
                    )}
                  </div>
                </article>
              );
            })}
            {sending && !streaming?.regeneratingMessageId && (
              <article className="message message-assistant message-streaming" aria-live="polite">
                <span className="message-avatar assistant-avatar" aria-hidden="true">
                  <Sparkles size={15} />
                </span>
                <div className="message-content">
                  <div className="message-author">
                    M·Aigent
                    <span className="streaming-status">
                      {streamingStatus}
                      <span className="streaming-dots" aria-hidden="true" />
                    </span>
                  </div>
                  {renderStreamingBody()}
                </div>
              </article>
            )}
            {!approvalPopupMode &&
              pendingApprovals
                .filter(
                  (item) =>
                    !streaming?.approvals?.some((live) => live.approvalId === item.approvalId),
                )
                .map((item) => (
                  <ApprovalCard
                    key={item.approvalId}
                    approval={item}
                    onDecide={decidePendingApproval}
                  />
                ))}
            <div ref={messageEnd} />
            {/* Real end spacer inside the scroll content: padding on a
                stretched flex child is eaten by the overflow, an actual
                box is not. Keeps the last line off the composer. */}
            <div className="messages-end-spacer" aria-hidden="true" />
          </div>
        </div>
        <div className="composer-area" ref={composerAreaRef}>
          {showJumpToBottom && (
            <button
              type="button"
              className="jump-to-bottom"
              aria-label="回到底部"
              onClick={() => {
                pinnedToBottom.current = true;
                setShowJumpToBottom(false);
                scrollToBottom('smooth');
              }}
            >
              <ArrowDown size={14} aria-hidden="true" />
              回到底部
            </button>
          )}
          {appendedNotes.length > 0 && (
            <div className="appended-notes" role="status">
              {appendedNotes.map((note, index) => (
                <span key={index} className="appended-note">
                  <Check size={12} aria-hidden="true" />
                  已追加：{note}
                </span>
              ))}
            </div>
          )}
          <form
            className="composer"
            onSubmit={send}
            onDragOver={(event) => event.preventDefault()}
            onDrop={(event) => {
              event.preventDefault();
              void addFiles(event.dataTransfer.files);
            }}
          >
            {editingMessageId && (
              <div className="editing-banner" role="status">
                <Pencil size={13} aria-hidden="true" />
                <span>
                  正在编辑这条消息：发送后删除其后的对话并重新生成（旧回复保留为版本，后续对话保留在「编辑前」分支）。
                </span>
                <button
                  type="button"
                  aria-label="取消编辑"
                  onClick={() => {
                    setEditingMessageId(null);
                    setDraft('');
                    setAttachments([]);
                  }}
                >
                  取消编辑
                </button>
              </div>
            )}
            {attachments.length > 0 && (
              <div className="attachment-list">
                {attachments.map((item, index) => (
                  <span
                    className={`attachment-chip${item.ref.kind === 'image' ? ' attachment-chip-image' : ''}`}
                    key={item.ref.id}
                  >
                    <button
                      type="button"
                      className="attachment-chip-preview"
                      aria-label={`预览附件 ${item.ref.name}`}
                      onClick={() => setPreviewAttachment(item.ref)}
                    >
                      {item.ref.kind === 'image' ? (
                        // Thumbnail so several picked images can be told
                        // apart at a glance; click opens the fullscreen
                        // preview. Filename is never shown (3.0.6).
                        <img
                          className="attachment-thumb"
                          src={attachmentUrl(conversation.id, item.ref.id)}
                          alt=""
                          draggable={false}
                          onError={(event) => {
                            event.currentTarget.style.display = 'none';
                            event.currentTarget.nextElementSibling?.removeAttribute('hidden');
                          }}
                        />
                      ) : null}
                      <span hidden={item.ref.kind === 'image'}>
                        <FileText size={13} aria-hidden="true" />
                        {item.ref.kind === 'image'
                          ? '图片'
                          : item.ref.kind === 'video'
                            ? '视频'
                            : item.ref.kind === 'audio'
                              ? '音频'
                              : '文件'}
                        {' · 点开预览'}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="attachment-chip-remove"
                      aria-label={`移除附件 ${item.ref.name}`}
                      onClick={() => setAttachments((items) => items.filter((_, i) => i !== index))}
                    >
                      <X size={12} />
                    </button>
                  </span>
                ))}
                {uploading && <span className="attachment-uploading">上传中…</span>}
              </div>
            )}
            {previewAttachment && (
              <Suspense fallback={null}>
                {previewAttachment.kind === 'image' ? (
                  // Images go straight to the image lightbox, not
                  // the file/text preview page (3.0.8).
                  <ImageLightbox
                    src={attachmentUrl(conversation.id, previewAttachment.id)}
                    onClose={() => setPreviewAttachment(null)}
                  />
                ) : (
                  <FilePreview
                    target={{
                      name: previewAttachment.name,
                      url: attachmentUrl(conversation.id, previewAttachment.id),
                      downloadUrl: attachmentUrl(conversation.id, previewAttachment.id, true),
                      size: previewAttachment.size,
                      kind: previewAttachment.kind,
                    }}
                    conversationId={conversation.id}
                    onClose={() => setPreviewAttachment(null)}
                  />
                )}
              </Suspense>
            )}
            <textarea
              ref={(element) => {
                textarea.current = element;
                composerTextarea.current = element;
              }}
              aria-label="消息内容"
              placeholder={
                sending
                  ? 'AI 干活中，可追加纠偏…'
                  : isRoot
                    ? '直接输入，开始对话…'
                    : `在「${project.name}」里聊聊…`
              }
              data-enter-sends={enterSends ? 'true' : 'false'}
              maxLength={4000}
              disabled={!writable}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onCompositionEnd={(event) => setDraft(event.currentTarget.value)}
              onFocus={() => {
                if (pinnedToBottom.current)
                  setTimeout(() => {
                    if (pinnedToBottom.current) scrollToBottom();
                  }, 300);
              }}
              onPaste={(event) => {
                const files = Array.from(event.clipboardData.files);
                if (files.length) {
                  event.preventDefault();
                  void addFiles(files);
                }
              }}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                // Ctrl/Cmd+Enter always sends; plain Enter follows the
                // behavior setting (touch: newline only, send button
                // sends; desktop: Enter sends, Shift+Enter newline).
                if (event.ctrlKey || event.metaKey) {
                  event.preventDefault();
                  send();
                } else if (enterSends && !event.shiftKey) {
                  event.preventDefault();
                  send();
                }
              }}
            />
            <div className="composer-toolbar">
              <div className="composer-tools">
                <span className="attach-menu-wrap">
                  {attachMenuOpen && (
                    <>
                      <button
                        type="button"
                        className="permission-menu-backdrop"
                        aria-label="关闭附件菜单"
                        onClick={() => setAttachMenuOpen(false)}
                      />
                      <span className="attach-menu" role="menu" aria-label="附件菜单">
                        <button
                          type="button"
                          role="menuitem"
                          className="attach-menu-item"
                          onClick={() => {
                            setAttachMenuOpen(false);
                            cameraInput.current?.click();
                          }}
                        >
                          <Camera size={22} aria-hidden="true" />
                          相机
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          className="attach-menu-item"
                          onClick={() => {
                            setAttachMenuOpen(false);
                            photoInput.current?.click();
                          }}
                        >
                          <ImageIcon size={22} aria-hidden="true" />
                          照片
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          className="attach-menu-item"
                          onClick={() => {
                            setAttachMenuOpen(false);
                            videoInput.current?.click();
                          }}
                        >
                          <Video size={22} aria-hidden="true" />
                          视频
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          className="attach-menu-item"
                          onClick={() => {
                            setAttachMenuOpen(false);
                            fileInput.current?.click();
                          }}
                        >
                          <Paperclip size={22} aria-hidden="true" />
                          文件
                        </button>
                      </span>
                    </>
                  )}
                  <IconButton
                    icon={Plus}
                    label="添加附件"
                    disabled={!writable}
                    onClick={() => setAttachMenuOpen((open) => !open)}
                  />
                </span>
                <input
                  ref={cameraInput}
                  type="file"
                  hidden
                  aria-label="相机拍摄"
                  accept="image/*"
                  capture="environment"
                  onChange={(event) => {
                    void addFiles(event.target.files ?? []);
                    event.target.value = '';
                  }}
                />
                <input
                  ref={photoInput}
                  type="file"
                  multiple
                  hidden
                  aria-label="照片选择"
                  accept="image/*,.heic,.heif,.avif,.bmp,.tif,.tiff,.jfif"
                  onChange={(event) => {
                    void addFiles(event.target.files ?? []);
                    event.target.value = '';
                  }}
                />
                <input
                  ref={videoInput}
                  type="file"
                  multiple
                  hidden
                  aria-label="视频选择"
                  accept="video/*,.mp4,.webm,.mov,.mkv"
                  onChange={(event) => {
                    void addFiles(event.target.files ?? []);
                    event.target.value = '';
                  }}
                />
                <input
                  ref={fileInput}
                  type="file"
                  multiple
                  hidden
                  aria-label="附件选择"
                  // */* on purpose: an extension list makes Android's
                  // picker grey out everything whose extension has no
                  // system MIME mapping (.md, .apk, code files...),
                  // leaving only e.g. PDF selectable. The server
                  // classifies by extension and stores unknown types
                  // as generic files.
                  accept="*/*"
                  onChange={(event) => {
                    void addFiles(event.target.files ?? []);
                    event.target.value = '';
                  }}
                />
                <span className="permission-menu-wrap">
                  {permissionMenuOpen && (
                    <>
                      <button
                        type="button"
                        className="permission-menu-backdrop"
                        aria-label="关闭授权菜单"
                        onClick={() => setPermissionMenuOpen(false)}
                      />
                      <span className="permission-menu" role="menu" aria-label="授权菜单">
                        {PERMISSION_OPTIONS.map((option) => (
                          <button
                            type="button"
                            key={option.id}
                            role="menuitemradio"
                            aria-checked={permissionMode === option.id}
                            className={`permission-menu-item${permissionMode === option.id ? ' selected' : ''}${option.danger ? ' danger' : ''}${option.id === 'off' ? ' permission-menu-off' : ''}`}
                            title={option.hint}
                            onClick={() => choosePermission(option.id)}
                          >
                            {option.id === 'read-only' ? (
                              <ShieldCheck size={17} aria-hidden="true" />
                            ) : option.id === 'workspace' ? (
                              <ShieldHalf size={17} aria-hidden="true" />
                            ) : option.id === 'full' ? (
                              <ShieldAlert size={17} aria-hidden="true" />
                            ) : option.id === 'off' ? (
                              <ShieldOff size={17} aria-hidden="true" />
                            ) : (
                              <Shield size={17} aria-hidden="true" />
                            )}
                            <span className="permission-menu-label">
                              {option.label}
                              {option.exp && <small className="permission-exp">EXP</small>}
                              {option.danger && <small className="permission-danger">高风险</small>}
                            </span>
                            {permissionMode === option.id && (
                              <Check size={17} aria-hidden="true" className="permission-check" />
                            )}
                          </button>
                        ))}
                      </span>
                    </>
                  )}
                  <button
                    type="button"
                    aria-haspopup="menu"
                    aria-expanded={permissionMenuOpen}
                    aria-label={`授权菜单，当前${PERMISSION_LABEL[permissionMode]}`}
                    title={`当前授权：${PERMISSION_LABEL[permissionMode]}。${PERMISSION_OPTIONS.find((option) => option.id === permissionMode)?.hint ?? ''}`}
                    className={`permission-button permission-${permissionMode}`}
                    disabled={!writable}
                    onClick={() => setPermissionMenuOpen((open) => !open)}
                  >
                    {permissionMode === 'full' ? (
                      <ShieldAlert size={13} aria-hidden="true" />
                    ) : permissionMode === 'off' ? (
                      <ShieldOff size={13} aria-hidden="true" />
                    ) : permissionMode === 'read-only' ? (
                      <ShieldCheck size={13} aria-hidden="true" />
                    ) : (
                      <Shield size={13} aria-hidden="true" />
                    )}
                    <span className="permission-button-label">
                      {PERMISSION_LABEL[permissionMode]}
                    </span>
                    <ChevronUp size={11} aria-hidden="true" />
                  </button>
                </span>
              </div>
              <div className="composer-actions">
                {composerMenu && (
                  <button
                    type="button"
                    className="composer-menu-backdrop"
                    aria-label="关闭菜单"
                    onClick={() => setComposerMenu(null)}
                  />
                )}
                <span className="composer-menu-wrap">
                  {composerMenu === 'model' && (
                    <span
                      className="composer-menu composer-menu-model-card"
                      role="dialog"
                      aria-label="模型与推理等级"
                    >
                      {modelListOpen ? (
                        <>
                          <span className="composer-menu-head">
                            <button
                              type="button"
                              className="model-card-back"
                              aria-label="返回推理等级"
                              onClick={() => setModelListOpen(false)}
                            >
                              <ChevronLeft size={16} aria-hidden="true" />
                              模型
                            </button>
                            <small>{selectedModelName}</small>
                          </span>
                          {models === null ? (
                            <span className="composer-menu-note">读取模型中…</span>
                          ) : models.length === 0 ? (
                            <span className="composer-menu-note">
                              {modelError ? '模型列表不可用' : '尚无可用模型'}
                              <a href="/magpie/" target="_blank" rel="noreferrer">
                                去 Magpie 添加供应商
                              </a>
                            </span>
                          ) : (
                            models.map((model) => (
                              <button
                                type="button"
                                key={model.id}
                                role="menuitemradio"
                                aria-checked={selectedModel === model.id}
                                className={`composer-menu-item${selectedModel === model.id ? ' selected' : ''}`}
                                onClick={() => {
                                  chooseModel(model.id, model.name);
                                  setModelListOpen(false);
                                }}
                              >
                                <span className="composer-menu-item-main">
                                  <span className="composer-menu-item-name">
                                    {modelDisplayName(model.id, model.name)}
                                  </span>
                                  <small>
                                    {model.id}
                                    {model.contextWindow
                                      ? ` · ${formatCompactTokens(model.contextWindow)} 上下文`
                                      : ''}
                                  </small>
                                </span>
                                {selectedModel === model.id && (
                                  <Check size={17} aria-hidden="true" />
                                )}
                              </button>
                            ))
                          )}
                        </>
                      ) : (
                        <>
                          <span className="model-card-top">
                            <button
                              type="button"
                              className={`model-card-fast${fastMode ? ' selected' : ''}`}
                              aria-pressed={fastMode}
                              aria-label="快速思考"
                              title="快速思考（Codex Fast，service_tier=priority）"
                              onClick={() => chooseFastMode(!fastMode)}
                            >
                              <Zap
                                size={15}
                                aria-hidden="true"
                                fill={fastMode ? 'currentColor' : 'none'}
                              />
                            </button>
                            <span
                              className={`model-card-effort${isMaxEffort ? ' is-max' : ''}`}
                              style={isMaxEffort ? undefined : { color: effortOption.color }}
                            >
                              {effortOption.label}
                            </span>
                            <button
                              type="button"
                              className="model-card-reset"
                              aria-label="重置推理等级与快速思考"
                              title="重置（Auto，关快速思考）"
                              onClick={() => {
                                chooseEffort('auto');
                                chooseFastMode(false);
                              }}
                            >
                              <RotateCcw size={14} aria-hidden="true" />
                            </button>
                          </span>
                          <button
                            type="button"
                            className="model-card-model"
                            aria-label={`切换模型，当前${selectedModel || '未选择'}`}
                            onClick={() => setModelListOpen(true)}
                          >
                            <span>{selectedModelName}</span>
                            <ChevronRight size={14} aria-hidden="true" />
                          </button>
                          <span
                            ref={effortSliderWrap}
                            className={`effort-slider-wrap${isMaxEffort ? ' is-max' : ''}${fastMode ? ' is-fast' : ''}`}
                          >
                            {isMaxEffort && (
                              <span className="effort-slider-sparkles" aria-hidden="true">
                                <i />
                                <i />
                                <i />
                                <i />
                                <i />
                                <i />
                                <i />
                                <i />
                              </span>
                            )}
                            <span className="effort-slider-dots" aria-hidden="true">
                              {EFFORT_STOPS.map((option) => (
                                <i key={option.id} />
                              ))}
                            </span>
                            <input
                              type="range"
                              className={`effort-slider${isMaxEffort ? ' is-max' : ''}${fastMode ? ' is-fast' : ''}`}
                              min={0}
                              max={EFFORT_STOPS.length - 1}
                              step={1}
                              value={effortStopIndex}
                              aria-label={`推理等级，当前${effortOption.label}`}
                              style={
                                {
                                  // Fill ends at the thumb centre (50% of the
                                  // 28px white thumb): thumb centre travels
                                  // 14px .. width-14px across the stops.
                                  '--effort-fill': `calc(14px + ${effortStopIndex / (EFFORT_STOPS.length - 1)} * (100% - 28px))`,
                                } as React.CSSProperties
                              }
                              onChange={(event) =>
                                chooseEffort(EFFORT_STOPS[Number(event.target.value)].id)
                              }
                            />
                          </span>
                          <span className="effort-slider-labels" aria-hidden="true">
                            {EFFORT_STOPS.map((option) => (
                              <span
                                key={option.id}
                                className={`${reasoningEffort === option.id ? 'selected' : ''}${option.id === 'max' && isMaxEffort ? ' is-max' : ''}`}
                                style={
                                  reasoningEffort === option.id && option.id !== 'max'
                                    ? { color: option.color }
                                    : undefined
                                }
                              >
                                {option.label}
                              </span>
                            ))}
                          </span>
                        </>
                      )}
                    </span>
                  )}
                  <button
                    type="button"
                    className="composer-icon-button model-pill"
                    aria-haspopup="dialog"
                    aria-expanded={composerMenu === 'model'}
                    aria-label={`选择模型，当前${selectedModel || '未选择'}，推理等级${effortOption.label}${fastMode ? '，快速思考开' : ''}`}
                    title={`模型：${selectedModel || '未选择'} · 推理等级：${effortOption.label}${fastMode ? ' · 快速思考' : ''}`}
                    onClick={() => {
                      setModelListOpen(false);
                      setComposerMenu(composerMenu === 'model' ? null : 'model');
                    }}
                  >
                    {fastMode && (
                      <Zap
                        size={13}
                        aria-hidden="true"
                        className="model-pill-fast"
                        fill="currentColor"
                      />
                    )}
                    <span className="model-pill-name">{selectedModelName}</span>
                    <span
                      className={`model-pill-effort${isMaxEffort ? ' is-max' : ''}`}
                      style={isMaxEffort ? undefined : { color: effortOption.color }}
                    >
                      {effortOption.label}
                    </span>
                  </button>
                </span>
                <span className="composer-menu-wrap">
                  {composerMenu === 'context' && (
                    <span
                      className="composer-menu composer-menu-context"
                      role="dialog"
                      aria-label="上下文用量"
                    >
                      <span className="context-head">
                        <span>
                          上下文已用{' '}
                          <strong>{contextPercent != null ? `${contextPercent}%` : '—'}</strong>
                        </span>
                        <span>
                          ~{formatCompactTokens(contextUsed)}
                          {contextWindow ? ` / ${formatCompactTokens(contextWindow)}` : ''}
                        </span>
                      </span>
                      <span className="context-bar" aria-hidden="true">
                        <span
                          className="context-bar-system"
                          style={{
                            width: `${contextWindow ? Math.min(100, (systemTokens / contextWindow) * 100) : 0}%`,
                          }}
                        />
                        <span
                          className="context-bar-tools"
                          style={{
                            width: `${contextWindow ? Math.min(100, (toolTokens / contextWindow) * 100) : 0}%`,
                          }}
                        />
                        <span
                          className="context-bar-dialogue"
                          style={{
                            width: `${contextWindow ? Math.min(100, (dialogueTokens / contextWindow) * 100) : 0}%`,
                          }}
                        />
                      </span>
                      <span className="context-row">
                        <i className="context-dot context-dot-system" />
                        系统提示词
                        <strong>~{formatCompactTokens(systemTokens)}</strong>
                      </span>
                      <span className="context-row">
                        <i className="context-dot context-dot-tools" />
                        工具定义
                        <strong>~{formatCompactTokens(toolTokens)}</strong>
                      </span>
                      <span className="context-row">
                        <i className="context-dot context-dot-dialogue" />
                        对话消息
                        <strong>~{formatCompactTokens(dialogueTokens)}</strong>
                      </span>
                      <span className="composer-menu-note">
                        按文本估算{contextWindow ? '' : '；当前模型未声明上下文窗口'}。
                      </span>
                    </span>
                  )}
                  <button
                    type="button"
                    className="composer-icon-button context-ring-button"
                    aria-haspopup="dialog"
                    aria-expanded={composerMenu === 'context'}
                    aria-label={`上下文用量${contextPercent != null ? ` ${contextPercent}%` : ''}`}
                    title="上下文用量"
                    onClick={() => setComposerMenu(composerMenu === 'context' ? null : 'context')}
                  >
                    <svg viewBox="0 0 36 36" className="context-ring" aria-hidden="true">
                      <circle className="context-ring-track" cx="18" cy="18" r="15.5" />
                      <circle
                        className="context-ring-value"
                        cx="18"
                        cy="18"
                        r="15.5"
                        strokeDasharray={`${((contextPercent ?? 0) / 100) * 97.4} 97.4`}
                      />
                    </svg>
                  </button>
                </span>
                {sending ? (
                  <span className="composer-send-actions">
                    <button
                      type="button"
                      className="send-button stop-button"
                      aria-label="停止生成"
                      // Keep the textarea focused: blurring closes the soft
                      // keyboard, the composer jumps, and the tap can miss.
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => setConfirmStop(true)}
                    >
                      <Square size={15} strokeWidth={2} />
                    </button>
                    {(draft.trim() || attachments.length > 0) && (
                      <button
                        type="submit"
                        className="send-button append-send-button"
                        disabled={!writable || uploading}
                        aria-label="追加发送"
                        title="追加纠偏：模型下一轮看到，不用暂停"
                        onMouseDown={(event) => event.preventDefault()}
                      >
                        <ArrowUp size={19} strokeWidth={2} />
                      </button>
                    )}
                  </span>
                ) : (
                  <button
                    type="submit"
                    className="send-button"
                    disabled={!writable || uploading || (!draft.trim() && attachments.length === 0)}
                    aria-label="发送消息"
                    // One tap must send: without this, tapping send first
                    // blurs the textarea, the keyboard closes and the
                    // composer moves before the click lands, so the first
                    // tap only dismisses the keyboard.
                    onMouseDown={(event) => event.preventDefault()}
                  >
                    <ArrowUp size={19} strokeWidth={2} />
                  </button>
                )}
              </div>
            </div>
          </form>
          <div className="composer-footnote">
            {conversation.storage === 'server' ? (
              <div className="composer-stats" data-composer-stats>
                {openStat && (
                  <button
                    type="button"
                    className="stat-popover-backdrop"
                    aria-label="关闭统计"
                    onClick={() => setOpenStat(null)}
                  />
                )}
                <button
                  type="button"
                  className={`stat-pill${openStat === 'session' ? ' active' : ''}`}
                  aria-label="会话统计"
                  aria-expanded={openStat === 'session'}
                  onClick={() => setOpenStat(openStat === 'session' ? null : 'session')}
                >
                  <Gauge size={15} aria-hidden="true" />
                  {turns} 轮 {steps} 步 · {tps != null ? Math.round(tps) : '—'} tok/s
                </button>
                <button
                  type="button"
                  className={`stat-pill${openStat === 'usage' ? ' active' : ''}`}
                  aria-label="Token 用量"
                  aria-expanded={openStat === 'usage'}
                  onClick={() => setOpenStat(openStat === 'usage' ? null : 'usage')}
                >
                  <Database size={15} aria-hidden="true" />
                  {reported ? '' : '约 '}
                  {formatCompactTokens(totalTokens)} tok
                  {cacheHit != null ? ` · 缓存命中 ${cacheHit}%` : ''}
                </button>
                {openStat === 'session' && (
                  <div
                    className="stat-popover stat-popover-left"
                    role="dialog"
                    aria-label="会话统计详情"
                  >
                    <div className="stat-popover-title">
                      <Gauge size={18} aria-hidden="true" />
                      会话统计
                    </div>
                    <div className="stat-rows">
                      <div className="stat-row">
                        <span>模型用时</span>
                        <strong>{modelMs > 0 ? formatDurationMs(modelMs) : '—'}</strong>
                      </div>
                      <div className="stat-row">
                        <span>工具调用用时</span>
                        <strong>
                          {usageStats?.toolMs ? formatDurationMs(usageStats.toolMs) : '0 秒'}
                        </strong>
                      </div>
                      <div className="stat-row">
                        <span>首 token 平均（TTFT）</span>
                        <strong>
                          {ttftAvgMs != null ? `${(ttftAvgMs / 1000).toFixed(1)} 秒` : '—'}
                        </strong>
                      </div>
                      <div className="stat-row">
                        <span>输出速度（TPS）</span>
                        <strong>{tps != null ? `${Math.round(tps)} tok/s` : '—'}</strong>
                      </div>
                    </div>
                  </div>
                )}
                {openStat === 'usage' && (
                  <div
                    className="stat-popover stat-popover-right"
                    role="dialog"
                    aria-label="Token 用量详情"
                  >
                    <div className="stat-popover-title">
                      <span className="stat-popover-title-main">
                        <Database size={18} aria-hidden="true" />
                        Token 用量
                      </span>
                      <strong>
                        {reported ? '' : '约 '}
                        {formatCount(totalTokens)} tok
                      </strong>
                    </div>
                    <div className="stat-rows">
                      {cacheReported ? (
                        <>
                          <div className="stat-row">
                            <span>缓存命中</span>
                            <strong>{cacheHit != null ? `${cacheHit}%` : '—'}</strong>
                          </div>
                          <div className="stat-row">
                            <span>未缓存输入</span>
                            <strong>
                              {formatCount(Math.max(0, inputTokens - cachedTokens))} tok
                            </strong>
                          </div>
                          <div className="stat-row">
                            <span>缓存读取</span>
                            <strong>{formatCount(cachedTokens)} tok</strong>
                          </div>
                        </>
                      ) : (
                        <div className="stat-row">
                          <span>{reported ? '输入' : '输入（估算）'}</span>
                          <strong>{formatCount(inputTokens)} tok</strong>
                        </div>
                      )}
                      <div className="stat-row">
                        <span>{reported ? '输出' : '输出（估算）'}</span>
                        <strong>{formatCount(outputTokens)} tok</strong>
                      </div>
                    </div>
                    {!cacheReported && (
                      <p className="stat-popover-note">
                        {reported ? '上游未返回缓存数据。' : '上游未返回用量，按文本估算。'}
                      </p>
                    )}
                  </div>
                )}
              </div>
            ) : (
              <>
                <ShieldCheck size={12} />
                <button
                  type="button"
                  className="composer-history-link"
                  aria-label="在设置中管理旧会话"
                  title="旧记录保持只读，可在设置中迁移后继续发送"
                  onClick={openMigration}
                >
                  只读记录
                </button>
              </>
            )}
          </div>
        </div>
        {confirmStop && (
          <div className="stop-confirm-backdrop">
            <div className="stop-confirm" role="alertdialog" aria-label="是否暂停生成">
              <strong>是否暂停生成？</strong>
              <p>已生成的内容会保留。</p>
              <div className="stop-confirm-actions">
                <button
                  type="button"
                  className="stop-confirm-cancel"
                  onClick={() => setConfirmStop(false)}
                >
                  继续生成
                </button>
                <button
                  type="button"
                  className="stop-confirm-ok"
                  onClick={() => {
                    setConfirmStop(false);
                    stopStreaming?.();
                  }}
                >
                  暂停
                </button>
              </div>
            </div>
          </div>
        )}
        {messageMenu && (
          <>
            <button
              type="button"
              className="message-menu-backdrop"
              aria-label="关闭消息菜单"
              onClick={() => setMessageMenu(null)}
            />
            <div
              className="message-menu"
              role="menu"
              aria-label="消息菜单"
              style={{ left: messageMenu.left, top: messageMenu.top }}
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setConfirmMessageAction({ action: 'branch', message: messageMenu.message });
                  setMessageMenu(null);
                }}
              >
                <GitBranch size={15} aria-hidden="true" />
                <span>
                  分支
                  <small>新会话只保留到这条为止</small>
                </span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setConfirmMessageAction({ action: 'edit', message: messageMenu.message });
                  setMessageMenu(null);
                }}
              >
                <Pencil size={15} aria-hidden="true" />
                <span>
                  编辑
                  <small>改这条，删除其后的对话重新生成</small>
                </span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="message-menu-danger"
                onClick={() => {
                  setConfirmMessageAction({ action: 'delete', message: messageMenu.message });
                  setMessageMenu(null);
                }}
              >
                <Trash2 size={15} aria-hidden="true" />
                <span>
                  删除
                  <small>回退到上一轮对话</small>
                </span>
              </button>
            </div>
          </>
        )}
        {confirmMessageAction && (
          <div className="stop-confirm-backdrop">
            <div
              className="stop-confirm"
              role="alertdialog"
              aria-label={
                confirmMessageAction.action === 'branch'
                  ? '确认分支'
                  : confirmMessageAction.action === 'edit'
                    ? '确认编辑'
                    : '确认删除'
              }
            >
              <strong>
                {confirmMessageAction.action === 'branch'
                  ? '从这条消息分支？'
                  : confirmMessageAction.action === 'edit'
                    ? '编辑这条消息？'
                    : '删除并回退到上一轮？'}
              </strong>
              <p>
                {confirmMessageAction.action === 'branch'
                  ? '将新建一个分支会话，只保留这条消息及之前的对话，其后的对话不会带过去；原会话不受影响。'
                  : confirmMessageAction.action === 'edit'
                    ? '这条消息会回填到输入框。发送后，其后的对话将被删除并从这里重新生成；旧回复保留为可切换版本，后续对话会先保留在「编辑前」分支会话里。取消编辑则什么都不改。'
                    : '这条消息和其后的全部对话将被删除，对话回退到上一轮回复。此操作不可恢复。'}
              </p>
              <div className="stop-confirm-actions">
                <button
                  type="button"
                  className="stop-confirm-cancel"
                  disabled={messageActionBusy}
                  onClick={() => setConfirmMessageAction(null)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="stop-confirm-ok"
                  disabled={messageActionBusy}
                  onClick={() => void runMessageAction()}
                >
                  {messageActionBusy
                    ? '处理中…'
                    : confirmMessageAction.action === 'branch'
                      ? '分支'
                      : confirmMessageAction.action === 'edit'
                        ? '开始编辑'
                        : '删除'}
                </button>
              </div>
            </div>
          </div>
        )}
      </section>
      <aside className="project-context" aria-label="项目概览">
        <div className="context-section">
          <div className="context-heading">
            <h3>项目空间</h3>
            <span className="tiny-dot" />
          </div>
          <div className="context-project-icon">
            <Folder size={25} strokeWidth={1.5} />
            <span>
              <Check size={11} />
            </span>
          </div>
          <h4>{project.name}</h4>
          <p className="context-description">
            {isRoot ? '默认项目，直接开聊；创建项目可分开管理。' : '一个项目，一个独立文件夹。'}
            <br />
            {conversation.storage === 'server'
              ? '会话和消息由 Node 主脑保存。'
              : '旧版记录保存在当前浏览器。'}
          </p>
          {
            <div className="context-directory">
              <Folder size={13} />
              <code>{project.directory}</code>
            </div>
          }
          <span className="directory-note">
            {isRoot
              ? '默认项目 · 直接开聊'
              : project.directoryStatus === 'ready'
                ? '真实项目目录 · 已就绪'
                : project.directoryStatus === 'missing'
                  ? '目录已缺失 · 继续前需检查'
                  : '目录待核对 · 等待 Node.js 服务'}
          </span>
        </div>
        <div className="context-section">
          <div className="context-heading">
            <h3>空间概览</h3>
          </div>
          <div className="context-stat">
            <span>项目对话</span>
            <strong>{project.conversations.length.toString().padStart(2, '0')}</strong>
          </div>
          <div className="context-stat">
            <span>对话消息</span>
            <strong>
              {project.conversations
                .reduce((sum, chat) => sum + chat.messages.length, 0)
                .toString()
                .padStart(2, '0')}
            </strong>
          </div>
        </div>
        <div className="context-section">
          <div className="context-heading">
            <h3>工作环境</h3>
            <button type="button" onClick={openStatus} aria-label="查看设备状态">
              查看
            </button>
          </div>
          <div className="environment-row">
            <span className="environment-icon">
              <Server size={17} />
            </span>
            <div>
              Node.js 主脑
              <small>
                {connected && chatReady
                  ? '目录与会话存储已接入'
                  : connected
                    ? '目录已接入 · 会话连接中'
                    : '等待 Node.js 服务连接'}
              </small>
            </div>
            <span className={connected ? 'online-dot' : 'offline-dot'} />
          </div>
          <div className="environment-row">
            <span className="environment-icon">
              <Smartphone size={17} />
            </span>
            <div>
              Android 设备<small>等待设备适配</small>
            </div>
            <span className="offline-dot" />
          </div>
        </div>
      </aside>
    </div>
  );
}

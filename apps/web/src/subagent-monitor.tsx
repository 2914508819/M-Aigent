// Subagent monitor for the chat secondary bar (2.9.5, background
// mode): replaces the turn timer at the right end of the bar. A ring
// sits there always; while any subagent is running the ring spins
// (loading ring), idle it is a plain ring. Clicking opens a popover
// under the bar listing subagent conversation items (running first,
// then recent); clicking an item opens that subagent's conversation.
// Data is the real /api/subagents list, polled — never invented.
// The scheduling UI proper lands on the status page later; this is
// only the at-a-glance monitor + entry into each child's chat.
import { useEffect, useRef, useState } from 'react';

export interface SubagentMonitorItem {
  id: string;
  label: string;
  kind?: string;
  task: string;
  status: string;
  projectId: string;
  conversationId: string | null;
  result: string | null;
  error: string | null;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
}

export const SUBAGENT_STATUS_LABEL: Record<string, string> = {
  running: '运行中',
  completed: '已完成',
  failed: '失败',
  stopped: '已停止',
  interrupted: '已中断',
};

/** Running first (oldest first, they are the live work), then the
 *  most recent finished ones. Input arrives newest-first. */
export function orderMonitorItems(items: SubagentMonitorItem[]): SubagentMonitorItem[] {
  const running = items.filter((item) => item.status === 'running').reverse();
  const finished = items.filter((item) => item.status !== 'running');
  return [...running, ...finished].slice(0, 8);
}

function formatDuration(ms: number | null): string | undefined {
  if (ms == null || !Number.isFinite(ms)) return undefined;
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

export function SubagentMonitor({
  onOpenConversation,
}: {
  onOpenConversation: (projectId: string, conversationId: string) => void;
}) {
  const [items, setItems] = useState<SubagentMonitorItem[]>([]);
  const [runningCount, setRunningCount] = useState(0);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    let alive = true;
    const load = () =>
      fetch('/api/subagents', { cache: 'no-store' })
        .then((response) => (response.ok ? response.json() : null))
        .then((data) => {
          if (!alive || !data) return;
          const list = Array.isArray(data.subagents) ? data.subagents : [];
          setItems((previous) =>
            previous.length === list.length &&
            previous.every(
              (item, index) =>
                item.id === list[index]?.id && item.status === list[index]?.status,
            )
              ? previous
              : list,
          );
          setRunningCount(
            typeof data.runningCount === 'number'
              ? data.runningCount
              : list.filter((item: SubagentMonitorItem) => item.status === 'running').length,
          );
        })
        .catch(() => {});
    void load();
    const timer = window.setInterval(load, 3000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const ordered = orderMonitorItems(items);
  return (
    <span className="subagent-monitor" ref={rootRef}>
      <button
        type="button"
        className="subagent-monitor-button"
        aria-label={
          runningCount > 0
            ? `子代理监视器，${runningCount} 个子代理运行中`
            : '子代理监视器，没有子代理在运行'
        }
        aria-haspopup="dialog"
        aria-expanded={open}
        title={runningCount > 0 ? `${runningCount} 个子代理运行中` : '子代理监视器'}
        onClick={() => setOpen((value) => !value)}
      >
        <span
          className={`subagent-monitor-ring${runningCount > 0 ? ' spinning' : ''}`}
          aria-hidden="true"
        />
        {runningCount > 0 && (
          <span className="subagent-monitor-count" aria-hidden="true">
            {runningCount}
          </span>
        )}
      </button>
      {open && (
        <span className="subagent-monitor-popover" role="dialog" aria-label="子代理对话">
          <span className="subagent-monitor-title">
            子代理{runningCount > 0 ? ` · ${runningCount} 个运行中` : ''}
          </span>
          {ordered.length === 0 ? (
            <span className="subagent-monitor-empty">
              还没有子会话或运行中的子代理。一次性子代理跑完即丢弃；子会话会留在这里。
            </span>
          ) : (
            ordered.map((item) => {
              const duration = formatDuration(item.durationMs);
              const openable = Boolean(item.conversationId);
              return (
                <button
                  type="button"
                  key={item.id}
                  className="subagent-monitor-item"
                  disabled={!openable}
                  title={openable ? '打开子代理对话' : '子代理对话尚未建立'}
                  onClick={() => {
                    if (!item.conversationId) return;
                    setOpen(false);
                    onOpenConversation(item.projectId, item.conversationId);
                  }}
                >
                  <span
                    className={`subagent-monitor-item-ring${item.status === 'running' ? ' spinning' : ''} status-${item.status}`}
                    aria-hidden="true"
                  />
                  <span className="subagent-monitor-item-body">
                    <span className="subagent-monitor-item-label">{item.label}</span>
                    <span className="subagent-monitor-item-meta">
                      {item.kind === 'session' ? '子会话 · ' : '子代理 · '}
                      {SUBAGENT_STATUS_LABEL[item.status] ?? item.status}
                      {duration ? ` · ${duration}` : ''}
                      {item.error ? ` · ${item.error}` : ''}
                    </span>
                  </span>
                </button>
              );
            })
          )}
        </span>
      )}
    </span>
  );
}

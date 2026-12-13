import { useEffect, useRef, useState } from 'react';
import { Globe, X } from 'lucide-react';

// Chat links and pushed webpage cards open in the 内建浏览器 by
// default (2.7.17): no 内建/外部 chooser. External browser lives in
// the built-in browser's own top-right menu. The open goes to the
// host through /api/browser/open; outside the Android host (desktop
// browser) it falls back to a plain new tab, and a real host failure
// surfaces as a small toast instead of silently doing nothing.
const ERROR_EVENT = 'm-aigent:open-link-error';

async function openInternal(
  url: string,
  keepCurrent = false,
): Promise<string | null> {
  try {
    const response = await fetch('/api/browser/open', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-M-Aigent': '1' },
      // keepCurrent (webpage card, 2.9.0): the card is a window
      // into the built-in browser as it stands — bring that
      // browser forward, do NOT navigate it back to the card's
      // (possibly stale) url. The url rides along only as the
      // fallback for a browser with no page yet / no host.
      body: JSON.stringify({
        url,
        mode: 'internal',
        ...(keepCurrent ? { keepCurrent: true } : {}),
      }),
    });
    const result = await response.json().catch(() => null);
    if (response.ok && result?.ok) return null;
    return (
      result?.output ||
      result?.error?.message ||
      result?.error ||
      '打开失败，宿主浏览器可能未接入。'
    );
  } catch {
    return '打开失败，服务连接中断。';
  }
}

export function requestOpenLink(
  url: string,
  options: { keepCurrent?: boolean } = {},
) {
  if (!/^https?:\/\//i.test(url)) return;
  void openInternal(url, options.keepCurrent === true).then((failure) => {
    if (!failure) return;
    if (/未接入|HOST_PENDING|CAPABILITY/.test(failure)) {
      // No Android host (desktop browser): a new tab is the browser
      // there.
      window.open(url, '_blank', 'noopener,noreferrer');
      return;
    }
    window.dispatchEvent(
      new window.CustomEvent(ERROR_EVENT, { detail: { message: failure } }),
    );
  });
}

/** Toast for a failed default-internal open; renders nothing else. */
export function LinkOpenDialog() {
  const [error, setError] = useState('');
  useEffect(() => {
    const onError = (event: Event) => {
      const detail = (event as CustomEvent<{ message?: string }>).detail;
      if (typeof detail?.message === 'string') setError(detail.message);
    };
    window.addEventListener(ERROR_EVENT, onError);
    return () => window.removeEventListener(ERROR_EVENT, onError);
  }, []);
  useEffect(() => {
    if (!error) return;
    const timer = setTimeout(() => setError(''), 5000);
    return () => clearTimeout(timer);
  }, [error]);
  if (!error) return null;
  return (
    <div className="link-open-toast" role="alert">
      <span>{error}</span>
      <button type="button" aria-label="关闭提示" onClick={() => setError('')}>
        <X size={14} />
      </button>
    </div>
  );
}

// Live preview window (2.7.19): the card is a small window into
// the built-in browser, not a static screenshot. Visible cards
// share ONE poller (many cards in history must not multiply host
// captures): it fetches a small frame from /api/browser/preview
// about once a second while any card is on screen and the page is
// visible, backing off when the host has no page / is absent. The
// pushed thumbnail stays as the first paint and the fallback when
// no live frame is available.
interface LiveFrame {
  image: string;
  url: string;
  title: string;
  loading: boolean;
  userControl: boolean;
  at: number;
}
const liveListeners = new Set<(frame: LiveFrame | null) => void>();
let liveFrame: LiveFrame | null = null;
let liveTimer: ReturnType<typeof setTimeout> | null = null;
let liveFetching = false;

async function fetchLiveFrame() {
  if (liveFetching) return;
  liveFetching = true;
  let delay = 1200;
  try {
    const response = await fetch('/api/browser/preview', { cache: 'no-store' });
    const result = await response.json().catch(() => null);
    const value = result?.value;
    if (response.ok && result?.ok && typeof value?.image === 'string' && value.image) {
      liveFrame = {
        image: value.image,
        url: typeof value.url === 'string' ? value.url : '',
        title: typeof value.title === 'string' ? value.title : '',
        loading: value.loading === true,
        userControl: value.userControl === true,
        at: Date.now(),
      };
    } else {
      // No page / no host: drop the stale frame, poll slower.
      if (liveFrame && Date.now() - liveFrame.at > 6000) liveFrame = null;
      delay = 4000;
    }
  } catch {
    if (liveFrame && Date.now() - liveFrame.at > 6000) liveFrame = null;
    delay = 4000;
  } finally {
    liveFetching = false;
    for (const listener of liveListeners) listener(liveFrame);
    if (liveListeners.size > 0) {
      liveTimer = setTimeout(() => {
        if (document.visibilityState === 'visible') void fetchLiveFrame();
        else if (liveListeners.size > 0)
          liveTimer = setTimeout(() => void fetchLiveFrame(), 2000);
      }, delay);
    }
  }
}

function subscribeLiveFrame(listener: (frame: LiveFrame | null) => void) {
  liveListeners.add(listener);
  listener(liveFrame);
  if (liveListeners.size === 1 && !liveTimer) void fetchLiveFrame();
  return () => {
    liveListeners.delete(listener);
    if (liveListeners.size === 0 && liveTimer) {
      clearTimeout(liveTimer);
      liveTimer = null;
    }
  };
}

/** Webpage card pushed into the conversation by browser_push:
 * head （浏览器 / 状态 · 提示）, a live window into the built-in
 * browser (real frames while visible; pushed thumbnail as first
 * paint/fallback), current page title/url, and a full-width
 * 打开浏览器 button. Tapping anywhere opens the built-in browser
 * directly. */
export function WebpageCard({
  url,
  title,
  message,
  thumbnail,
}: {
  url: string;
  title?: string;
  message?: string;
  thumbnail?: string;
}) {
  const cardRef = useRef<HTMLDivElement>(null);
  const [frame, setFrame] = useState<LiveFrame | null>(null);
  const [onScreen, setOnScreen] = useState(false);
  useEffect(() => {
    const node = cardRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') {
      setOnScreen(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => setOnScreen(entries.some((entry) => entry.isIntersecting)),
      { threshold: 0.05 },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!onScreen) return;
    return subscribeLiveFrame(setFrame);
  }, [onScreen]);
  const live = frame && Date.now() - frame.at < 8000 ? frame : null;
  const shownUrl = live?.url || url;
  const shownTitle = live?.title || title;
  let host = shownUrl;
  try {
    host = new URL(shownUrl).hostname;
  } catch {
    // Keep the raw url as the host line.
  }
  const open = () => requestOpenLink(url, { keepCurrent: true });
  const status = live
    ? live.userControl
      ? '你正在操作'
      : live.loading
        ? '加载中'
        : '实时预览'
    : '已完成';
  return (
    <div className="webpage-card" data-webpage-card="true" ref={cardRef}>
      <div className="webpage-card-head">
        <span className="webpage-card-icon">
          <Globe size={20} />
        </span>
        <span className="webpage-card-body">
          <span className="webpage-card-title">浏览器</span>
          <span className="webpage-card-message">
            {status} · {message || '推送网页链接'}
          </span>
        </span>
      </div>
      <button
        type="button"
        className="webpage-card-preview"
        onClick={open}
        aria-label={`打开网页 ${shownTitle || shownUrl}`}
      >
        {live || thumbnail ? (
          <img
            src={`data:image/jpeg;base64,${live?.image || thumbnail}`}
            alt={shownTitle || host}
            loading="lazy"
          />
        ) : (
          <span className="webpage-card-placeholder">
            <Globe size={36} />
            <span>{host}</span>
          </span>
        )}
        {live ? <span className="webpage-card-live">● 实时</span> : null}
      </button>
      <div className="webpage-card-meta">
        <span className="webpage-card-page-title">{shownTitle || host}</span>
        <span className="webpage-card-url">{shownUrl}</span>
      </div>
      <button type="button" className="webpage-card-open" onClick={open}>
        打开浏览器
      </button>
    </div>
  );
}

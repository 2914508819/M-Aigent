import { useEffect, useState } from 'react';
import { Globe, X } from 'lucide-react';

// Chat links and pushed webpage cards open in the 内建浏览器 by
// default (2.7.17): no 内建/外部 chooser. External browser lives in
// the built-in browser's own top-right menu. The open goes to the
// host through /api/browser/open; outside the Android host (desktop
// browser) it falls back to a plain new tab, and a real host failure
// surfaces as a small toast instead of silently doing nothing.
const ERROR_EVENT = 'm-aigent:open-link-error';

async function openInternal(url: string): Promise<string | null> {
  try {
    const response = await fetch('/api/browser/open', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-M-Aigent': '1' },
      body: JSON.stringify({ url, mode: 'internal' }),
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

export function requestOpenLink(url: string) {
  if (!/^https?:\/\//i.test(url)) return;
  void openInternal(url).then((failure) => {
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

/** Webpage card pushed into the conversation by browser_push:
 * head （浏览器 / 已完成 · 提示）, real page preview (or an honest
 * placeholder when the host could not confirm a screenshot), and a
 * full-width 打开浏览器 button. Tapping anywhere opens the built-in
 * browser directly. */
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
  let host = url;
  try {
    host = new URL(url).hostname;
  } catch {
    // Keep the raw url as the host line.
  }
  const open = () => requestOpenLink(url);
  return (
    <div className="webpage-card" data-webpage-card="true">
      <div className="webpage-card-head">
        <span className="webpage-card-icon">
          <Globe size={20} />
        </span>
        <span className="webpage-card-body">
          <span className="webpage-card-title">浏览器</span>
          <span className="webpage-card-message">
            已完成 · {message || '推送网页链接'}
          </span>
        </span>
      </div>
      <button
        type="button"
        className="webpage-card-preview"
        onClick={open}
        aria-label={`打开网页 ${title || url}`}
      >
        {thumbnail ? (
          <img
            src={`data:image/jpeg;base64,${thumbnail}`}
            alt={title || host}
            loading="lazy"
          />
        ) : (
          <span className="webpage-card-placeholder">
            <Globe size={36} />
            <span>{host}</span>
          </span>
        )}
      </button>
      <div className="webpage-card-meta">
        <span className="webpage-card-page-title">{title || host}</span>
        <span className="webpage-card-url">{url}</span>
      </div>
      <button type="button" className="webpage-card-open" onClick={open}>
        打开浏览器
      </button>
    </div>
  );
}

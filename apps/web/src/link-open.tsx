import { useEffect, useState } from 'react';
import { Globe, ExternalLink, X } from 'lucide-react';

// Chat link chooser: tapping an external link or a pushed webpage
// card asks 内建浏览器 / 外部浏览器 instead of navigating the
// workbench WebView itself (which used to load the page over the
// conversation and end in 对话页加载失败）. The choice goes to the
// host through /api/browser/open; outside the Android host (desktop
// browser) it falls back to a plain new tab.
const EVENT = 'm-aigent:open-link';

export function requestOpenLink(url: string) {
  if (!/^https?:\/\//i.test(url)) return;
  window.dispatchEvent(new window.CustomEvent(EVENT, { detail: { url } }));
}

async function openLink(url: string, mode: 'internal' | 'external'): Promise<string | null> {
  try {
    const response = await fetch('/api/browser/open', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-M-Aigent': '1' },
      body: JSON.stringify({ url, mode }),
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

export function LinkOpenDialog() {
  const [url, setUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const onRequest = (event: Event) => {
      const detail = (event as CustomEvent<{ url?: string }>).detail;
      if (typeof detail?.url === 'string') {
        setUrl(detail.url);
        setError('');
        setBusy(false);
      }
    };
    window.addEventListener(EVENT, onRequest);
    return () => window.removeEventListener(EVENT, onRequest);
  }, []);
  if (!url) return null;
  const choose = async (mode: 'internal' | 'external') => {
    if (busy) return;
    setBusy(true);
    setError('');
    const failure = await openLink(url, mode);
    setBusy(false);
    if (!failure) setUrl(null);
    else if (mode === 'external' && /未接入|HOST_PENDING|CAPABILITY/.test(failure)) {
      // No Android host (desktop browser): a new tab is the external
      // browser there.
      window.open(url, '_blank', 'noopener,noreferrer');
      setUrl(null);
    } else setError(failure);
  };
  return (
    <div className="link-open-backdrop" role="presentation" onClick={() => !busy && setUrl(null)}>
      <div
        className="link-open-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="打开链接"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="link-open-head">
          <strong>打开链接</strong>
          <button
            type="button"
            className="link-open-close"
            aria-label="取消"
            onClick={() => !busy && setUrl(null)}
          >
            <X size={16} />
          </button>
        </div>
        <p className="link-open-url">{url}</p>
        {error ? (
          <p className="link-open-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="link-open-actions">
          <button type="button" disabled={busy} onClick={() => void choose('internal')}>
            <Globe size={16} /> 内建浏览器
          </button>
          <button type="button" disabled={busy} onClick={() => void choose('external')}>
            <ExternalLink size={16} /> 外部浏览器
          </button>
        </div>
      </div>
    </div>
  );
}

/** Webpage card pushed into the conversation by browser_push. */
export function WebpageCard({
  url,
  title,
  message,
}: {
  url: string;
  title?: string;
  message?: string;
}) {
  let host = url;
  try {
    host = new URL(url).hostname;
  } catch {
    // Keep the raw url as the host line.
  }
  return (
    <button
      type="button"
      className="webpage-card"
      data-webpage-card="true"
      onClick={() => requestOpenLink(url)}
      aria-label={`打开网页 ${title || url}`}
    >
      <span className="webpage-card-icon">
        <Globe size={20} />
      </span>
      <span className="webpage-card-body">
        <span className="webpage-card-title">{title || host}</span>
        {message ? <span className="webpage-card-message">{message}</span> : null}
        <span className="webpage-card-url">{url}</span>
      </span>
      <span className="webpage-card-open">打开</span>
    </button>
  );
}

import { Children, memo, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useHistoryBackClose } from './history-back';
import { requestOpenLink } from './link-open';
import {
  Check,
  ChevronDown,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Hash,
  ImageOff,
  Link2,
  X,
} from 'lucide-react';

// Assistant replies render as Markdown (GFM + footnotes, lazy KaTeX math).
// react-markdown never renders raw HTML and defaultUrlTransform strips
// javascript:/data:text/html etc., so model output cannot inject markup.
// User messages stay plain text. This whole module is lazy-loaded from
// Chat.tsx, and the math plugins + KaTeX CSS load only when a message
// actually contains $...$ / $$...$$, keeping the common path light.
const KEYWORDS =
  /\b(const|let|var|function|return|if|else|for|while|class|extends|new|await|async|import|from|export|default|try|catch|throw|switch|case|break|continue|typeof|instanceof|def|print|None|True|False|lambda|with|as|pass|raise|yield|public|private|static|void|int|bool|fn|mut|impl|struct|enum|match|go|defer|chan|package|func|nil|true|false|null|undefined|this|self|in|of|not|and|or|is)\b/;

function highlightLine(line: string, keyPrefix: string): ReactNode[] {
  const pattern =
    /(\/\/.*$|#.*$|--.*$)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)|\b(\d+(?:\.\d+)?)\b/g;
  const nodes: ReactNode[] = [];
  let last = 0;
  let match: RegExpExecArray | null;
  let index = 0;
  const pushPlain = (text: string) => {
    if (!text) return;
    const parts = text.split(KEYWORDS);
    parts.forEach((part, partIndex) => {
      if (!part) return;
      if (partIndex % 2 === 1)
        nodes.push(
          <span className="tok-keyword" key={`${keyPrefix}-k${index++}`}>
            {part}
          </span>,
        );
      else nodes.push(part);
    });
  };
  while ((match = pattern.exec(line))) {
    pushPlain(line.slice(last, match.index));
    const className = match[1] ? 'tok-comment' : match[2] ? 'tok-string' : 'tok-number';
    nodes.push(
      <span className={className} key={`${keyPrefix}-t${index++}`}>
        {match[0]}
      </span>,
    );
    last = match.index + match[0].length;
  }
  pushPlain(line.slice(last));
  return nodes;
}

function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node && typeof node === 'object' && 'props' in node)
    return textOf((node as { props: { children?: ReactNode } }).props.children);
  return '';
}

const CODE_FOLD_LINES = 18;
const CODE_FOLD_PREVIEW = 12;

function CodeBlock({ language, code }: { language: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const [lineNumbers, setLineNumbers] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const lines = code.replace(/\n$/, '').split('\n');
  const isDiff = language === 'diff' || language === 'patch';
  const foldable = lines.length > CODE_FOLD_LINES;
  const visible = foldable && !expanded ? lines.slice(0, CODE_FOLD_PREVIEW) : lines;
  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
    } catch {
      const area = document.createElement('textarea');
      area.value = code;
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      area.remove();
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  }
  return (
    <div className="md-codeblock" data-language={language || 'text'}>
      <div className="md-codeblock-head">
        <span>
          {language || 'text'}
          {lines.length > 1 ? ` · ${lines.length} 行` : ''}
        </span>
        <span className="md-codeblock-actions">
          <button
            type="button"
            className={`md-copy${lineNumbers ? ' active' : ''}`}
            aria-label="切换行号"
            aria-pressed={lineNumbers}
            onClick={() => setLineNumbers((value) => !value)}
          >
            <Hash size={13} />
            行号
          </button>
          <button
            type="button"
            className="md-copy"
            aria-label="复制代码"
            onClick={() => void copy()}
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
            {copied ? '已复制' : '复制'}
          </button>
        </span>
      </div>
      <pre>
        <code>
          {visible.map((line, index) => {
            const diffClass = isDiff
              ? line.startsWith('+') && !line.startsWith('+++')
                ? ' md-diff-add'
                : line.startsWith('-') && !line.startsWith('---')
                  ? ' md-diff-del'
                  : line.startsWith('@@')
                    ? ' md-diff-hunk'
                    : ''
              : '';
            return (
              <span className={`md-code-line${diffClass}`} key={index}>
                {lineNumbers && <span className="md-line-number">{index + 1}</span>}
                {isDiff ? line || ' ' : highlightLine(line, `l${index}`)}
                {'\n'}
              </span>
            );
          })}
        </code>
      </pre>
      {foldable && (
        <button
          type="button"
          className="md-code-fold"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          <ChevronDown size={14} className={expanded ? 'flipped' : undefined} />
          {expanded ? '收起代码' : `展开全部 ${lines.length} 行`}
        </button>
      )}
    </div>
  );
}

/** Fullscreen image preview (3.0.8): just the picture on a dark
 * backdrop — no file-preview page with name / 只读预览 / download
 * header. Mounted only while open; system back, Esc, tapping
 * anywhere or the close button all dismiss it. */
export function ImageLightbox({
  src,
  alt,
  onClose,
}: {
  src: string;
  alt?: string;
  onClose: () => void;
}) {
  useHistoryBackClose(true, onClose);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <span
      className="md-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={alt || '图片预览'}
      onClick={onClose}
    >
      <img src={src} alt={alt ?? ''} />
      <button
        type="button"
        className="md-lightbox-close"
        aria-label="关闭图片预览"
        onClick={onClose}
      >
        <X size={18} />
      </button>
    </span>
  );
}

function MarkdownImage({ src, alt }: { src?: string; alt?: string }) {
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  if (!src || failed)
    return (
      <span className="md-image-failed" role="img" aria-label={alt || '图片加载失败'}>
        <ImageOff size={16} />
        图片加载失败{alt ? `：${alt}` : ''}
      </span>
    );
  return (
    <span className="md-figure">
      <button
        type="button"
        className="md-image-button"
        aria-label={`放大图片${alt ? `：${alt}` : ''}`}
        onClick={() => setOpen(true)}
      >
        <img src={src} alt={alt ?? ''} loading="lazy" onError={() => setFailed(true)} />
      </button>
      {alt ? <span className="md-figcaption">{alt}</span> : null}
      {open && <ImageLightbox src={src} alt={alt} onClose={() => setOpen(false)} />}
    </span>
  );
}

function slugify(text: string): string {
  return (
    text
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, '-')
      .replace(/^-+|-+$/g, '') || 'section'
  );
}

type Heading = { level: number; text: string; id: string };

function collectHeadings(text: string, prefix: string): Heading[] {
  const headings: Heading[] = [];
  const seen = new Map<string, number>();
  let inFence = false;
  for (const line of text.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    if (inFence) continue;
    const match = /^(#{1,4})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!match) continue;
    const label = match[2].replace(/[*_`~[\]()]/g, '').trim();
    if (!label) continue;
    const base = slugify(label);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    headings.push({
      level: match[1].length,
      text: label,
      id: `${prefix}-${base}${count ? `-${count}` : ''}`,
    });
  }
  return headings;
}

// Models often emit \(...\) / \[...\] instead of $...$ / $$...$$; normalize
// outside code fences so remark-math picks them up.
function normalizeMathDelimiters(text: string): string {
  if (!text.includes('\\(') && !text.includes('\\[')) return text;
  return text
    .split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/g)
    .map((part) =>
      part.startsWith('`')
        ? part
        : part
            .replace(/\\\[([\s\S]+?)\\\]/g, (_all, body: string) => `\n$$\n${body.trim()}\n$$\n`)
            .replace(/\\\((.+?)\\\)/g, (_all, body: string) => `$${body.trim()}$`),
    )
    .join('');
}

const HAS_MATH = /\$\$[\s\S]+?\$\$|\$[^$\n]+\$/;

const VIDEO_EXT = /\.(mp4|webm|mov)(\?|#|$)/i;
const AUDIO_EXT = /\.(mp3|wav|ogg|m4a)(\?|#|$)/i;
const FILE_EXT =
  /\.(tar\.gz|tar\.bz2|tar\.xz|pdf|txt|md|markdown|json|csv|zip|gz|tgz|tar|bz2|xz|7z|rar|patch|diff|apk|docx|xlsx|pptx|epub|js|mjs|cjs|ts|tsx|jsx|py|html|htm|css|java|c|h|cpp|hpp|go|rs|sh|yml|yaml|toml|xml|sql|log|ini|svg)(\?|#|$)/i;
// Assistant media convention: ![说明](相对路径) for project media,
// [文件名](相对路径) for a download card. Relative paths resolve
// through /api/media (project directory only, server-enforced).
const MEDIA_FILE_EXT =
  /\.(tar\.gz|tar\.bz2|tar\.xz|pdf|txt|md|markdown|json|csv|zip|gz|tgz|tar|bz2|xz|7z|rar|patch|diff|apk|docx|xlsx|pptx|epub|png|jpe?g|jfif|gif|webp|avif|heic|heif|bmp|tiff?|svg|mp4|webm|mov|mp3|wav|ogg|m4a|js|mjs|cjs|ts|tsx|jsx|py|html|htm|css|java|c|h|cpp|hpp|go|rs|sh|yml|yaml|toml|xml|sql|log|ini)(\?|#|$)/i;

export function mediaUrl(src: string, conversationId?: string, download = false): string {
  if (/^(https?:|data:|blob:|#)/i.test(src)) return src;
  // Site-absolute app paths stay as-is; an absolute filesystem path to a
  // media/file (models often emit one) goes through /api/media, where
  // the server confines it to the project directory.
  if (src.startsWith('/') && !MEDIA_FILE_EXT.test(src)) return src;
  if (src.startsWith('/api/')) return src;
  if (!conversationId) return src;
  // react-markdown percent-encodes non-ASCII destinations (Chinese file
  // names arrive as %E4%BC%98...). Decode once before re-encoding, or
  // the server receives a double-encoded path and 404s the excerpt.
  let decoded = src;
  try {
    decoded = decodeURIComponent(src);
  } catch {
    // Not valid percent-encoding; use as-is.
  }
  const relative = decoded.replace(/^\.\//, '');
  return `/api/media?conversationId=${encodeURIComponent(conversationId)}&path=${encodeURIComponent(relative)}${download ? '&download=1' : ''}`;
}

export interface FilePreviewTarget {
  name: string;
  url: string;
  downloadUrl: string;
  size?: number;
  /** Attachment kind when known: an image opens the lightbox even
   * if its name carries no image extension. */
  kind?: 'image' | 'video' | 'audio' | 'file';
}

const PREVIEW_TEXT_EXT =
  /\.(txt|md|markdown|json|csv|patch|diff|js|mjs|cjs|ts|tsx|jsx|py|html|htm|css|java|c|h|cpp|hpp|go|rs|sh|yml|yaml|toml|xml|sql|log|ini)$/i;
const PREVIEW_IMAGE_EXT = /\.(png|jpe?g|jfif|gif|webp|svg|avif|heic|heif|bmp|tiff?)$/i;
const PREVIEW_MAX_CHARS = 200_000;

function previewLanguage(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  return (
    (
      {
        js: 'javascript',
        mjs: 'javascript',
        cjs: 'javascript',
        ts: 'typescript',
        tsx: 'tsx',
        jsx: 'jsx',
        py: 'python',
        sh: 'bash',
        yml: 'yaml',
        h: 'c',
        hpp: 'cpp',
        rs: 'rust',
        md: 'markdown',
      } as Record<string, string>
    )[ext] ?? ext
  );
}

/** Read-only file preview overlay: Markdown rendered, text/code
 * highlighted, image large, audio/video playable, PDF embedded when
 * the browser can, everything else offers download. Fullscreen on
 * mobile. Content comes only from /api/media or the attachment
 * endpoint (server-confined); nothing here is editable. */
export function FilePreview({
  target,
  conversationId,
  onClose,
}: {
  target: FilePreviewTarget;
  conversationId?: string;
  onClose: () => void;
}) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState('');
  const name = target.name;
  const isMarkdown = /\.(md|markdown)$/i.test(name);
  const isText = PREVIEW_TEXT_EXT.test(name);
  const isImage = PREVIEW_IMAGE_EXT.test(name);
  const isVideo = VIDEO_EXT.test(name);
  const isAudio = AUDIO_EXT.test(name);
  const isPdf = /\.pdf$/i.test(name);
  // Mounted only while open: system back closes the preview instead
  // of leaving the page; UI/Esc close consumes the history entry.
  useHistoryBackClose(true, onClose);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  useEffect(() => {
    if (!isText) return;
    let alive = true;
    fetch(target.url)
      .then(async (response) => {
        if (!response.ok) throw new Error(`读取失败（${response.status}）`);
        return response.text();
      })
      .then((body) => {
        if (alive) setText(body);
      })
      .catch((failure: unknown) => {
        if (alive) setError(failure instanceof Error ? failure.message : '读取失败。');
      });
    return () => {
      alive = false;
    };
  }, [isText, target.url]);
  const shown = text === null ? null : text.slice(0, PREVIEW_MAX_CHARS);
  const truncated = text !== null && text.length > PREVIEW_MAX_CHARS;
  let jsonPretty: string | null = null;
  if (shown !== null && /\.json$/i.test(name)) {
    try {
      jsonPretty = JSON.stringify(JSON.parse(shown), null, 2);
    } catch {
      jsonPretty = null;
    }
  }
  return (
    <div
      className="file-preview-backdrop"
      onClick={(event) => {
        // Only an explicit click on the backdrop itself closes; clicks
        // bubbling from content (or synthetic click-through) must not.
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="file-preview"
        role="dialog"
        aria-modal="true"
        aria-label={`预览 ${name}`}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="file-preview-head">
          <FileText size={16} aria-hidden="true" />
          <span className="file-preview-name" title={name}>
            {name}
          </span>
          <span className="file-preview-readonly">只读预览</span>
          <a className="file-preview-download" href={target.downloadUrl} download={name}>
            <Download size={14} aria-hidden="true" />
            下载
          </a>
          <button
            type="button"
            className="file-preview-close"
            aria-label="关闭预览"
            onClick={onClose}
          >
            <X size={17} />
          </button>
        </div>
        <div className="file-preview-body">
          {isImage ? (
            <img className="file-preview-image" src={target.url} alt={name} />
          ) : isVideo ? (
            <video className="file-preview-video" src={target.url} controls preload="metadata" />
          ) : isAudio ? (
            <audio className="file-preview-audio" src={target.url} controls preload="metadata" />
          ) : isPdf ? (
            <>
              <iframe className="file-preview-pdf" src={target.url} title={name} />
              <p className="file-preview-note">
                若 PDF 没有显示（浏览器不支持内嵌），请点右上角下载后查看。
              </p>
            </>
          ) : isText ? (
            error ? (
              <p className="file-preview-note" role="alert">
                {error} 可点右上角下载后查看。
              </p>
            ) : shown === null ? (
              <p className="file-preview-note">读取中…</p>
            ) : (
              <>
                {isMarkdown ? (
                  <MarkdownMessage text={shown} conversationId={conversationId} />
                ) : (
                  <CodeBlock language={previewLanguage(name)} code={jsonPretty ?? shown} />
                )}
                {truncated && (
                  <p className="file-preview-note">
                    内容较长，仅预览前 {PREVIEW_MAX_CHARS.toLocaleString()} 字，完整内容请下载。
                  </p>
                )}
              </>
            )
          ) : (
            <p className="file-preview-note">该类型暂不支持预览，请点右上角下载后查看。</p>
          )}
        </div>
      </div>
    </div>
  );
}

const excerptCache = new Map<string, { at: number; promise: Promise<string> }>();

function fetchExcerpt(url: string): Promise<string> {
  const cached = excerptCache.get(url);
  let pending = cached && Date.now() - cached.at < 30_000 ? cached.promise : undefined;
  if (!pending) {
    pending = fetch(url, { headers: { Range: 'bytes=0-24575' } }).then(async (response) => {
      if (!response.ok && response.status !== 206)
        throw new Error(`读取失败（${response.status}）`);
      return response.text();
    });
    // Do not cache failures forever; a later render may retry.
    pending.catch(() => excerptCache.delete(url));
    excerptCache.set(url, { at: Date.now(), promise: pending });
  }
  return pending;
}

function formatCardSize(bytes?: number): string {
  if (bytes === undefined) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, '')} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1).replace(/\.0$/, '')} MB`;
}

/** Inline content excerpt shown inside the card (Claude-style): the
 * first lines of Markdown/text/code rendered, image thumbnail,
 * audio/video player, placeholder for other types. */
function FileCardExcerpt({
  target,
  conversationId,
}: {
  target: FilePreviewTarget;
  conversationId?: string;
}) {
  const name = target.name;
  const isMarkdown = /\.(md|markdown)$/i.test(name);
  const isText = PREVIEW_TEXT_EXT.test(name);
  const [text, setText] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!isText) return;
    let alive = true;
    fetchExcerpt(target.url)
      .then((body) => {
        if (alive) setText(body);
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
    };
  }, [isText, target.url]);
  if (PREVIEW_IMAGE_EXT.test(name))
    return <img className="file-card-thumb" src={target.url} alt="" loading="lazy" />;
  if (VIDEO_EXT.test(name))
    return (
      <video
        className="file-card-video"
        src={target.url}
        controls
        preload="metadata"
        aria-label={name}
        onClick={(event) => event.stopPropagation()}
      />
    );
  if (AUDIO_EXT.test(name))
    return (
      <span className="file-card-audio-wrap">
        <audio
          className="file-card-audio"
          src={target.url}
          controls
          preload="metadata"
          aria-label={name}
          onClick={(event) => event.stopPropagation()}
        />
      </span>
    );
  if (!isText)
    return (
      <span className="file-card-placeholder">
        <FileText size={34} aria-hidden="true" />
        <span>{/\.pdf$/i.test(name) ? 'PDF 文档' : '文件'} · 点开预览</span>
      </span>
    );
  if (failed) return <span className="file-card-placeholder">无法读取内容节选，点开预览</span>;
  if (text === null)
    return (
      <span className="file-card-skeleton" aria-hidden="true">
        <span />
        <span />
        <span />
        <span />
      </span>
    );
  const excerpt = isMarkdown
    ? text.length > 1400
      ? text.slice(0, 1400).replace(/\n[^\n]*$/, '')
      : text
    : text.split('\n').slice(0, 14).join('\n');
  return (
    <span className="file-card-excerpt-text">
      {isMarkdown ? (
        <MarkdownMessage text={excerpt} conversationId={conversationId} excerpt />
      ) : (
        <pre className="file-card-code">{excerpt}</pre>
      )}
    </span>
  );
}

/** Claude-style file card: content excerpt embedded on top, file name
 * + type below; clicking the card opens the fullscreen read-only
 * preview. The open state lives here, so this component must not be
 * remounted by parent re-renders (see memo/stable components below). */
export function FilePreviewCard({
  target,
  conversationId,
}: {
  target: FilePreviewTarget;
  conversationId?: string;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  // Images are just images: no file card, no name/meta row, and tap
  // goes straight to the image lightbox — never the file/text
  // preview page (3.0.8).
  if (target.kind === 'image' || PREVIEW_IMAGE_EXT.test(target.name))
    return (
      <span className="image-only">
        <button
          type="button"
          className="image-only-open"
          aria-label="查看图片"
          onClick={(event) => {
            event.stopPropagation();
            setOpen(true);
          }}
        >
          <img src={target.url} alt="" loading="lazy" />
        </button>
        {open &&
          createPortal(
            <ImageLightbox src={target.url} onClose={() => setOpen(false)} />,
            document.body,
          )}
      </span>
    );
  const compound = /\.(tar\.(?:gz|bz2|xz))$/i.exec(target.name)?.[1];
  const ext = (compound ?? target.name.split('.').pop() ?? '').toUpperCase();
  const meta = [ext, formatCardSize(target.size), '点开预览'].filter(Boolean).join(' · ');
  const openPreview = () => setOpen(true);
  const isMedia = VIDEO_EXT.test(target.name) || AUDIO_EXT.test(target.name);
  return (
    <span className="file-card">
      {isMedia && (
        <span className="file-card-excerpt">
          <FileCardExcerpt target={target} conversationId={conversationId} />
        </span>
      )}
      <span
        className="file-card-open"
        role="button"
        tabIndex={0}
        aria-label={`预览 ${target.name}`}
        onClick={(event) => {
          event.stopPropagation();
          openPreview();
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            openPreview();
          }
        }}
      >
        {!isMedia && (
          <span className="file-card-excerpt" aria-hidden="true">
            <FileCardExcerpt target={target} conversationId={conversationId} />
          </span>
        )}
        <span className="file-card-meta">
          <span className="file-card-icon">
            <FileText size={18} aria-hidden="true" />
          </span>
          <span className="file-card-meta-text">
            <span className="file-card-name" title={target.name}>
              {target.name}
            </span>
            <small>{meta}</small>
          </span>
          <a
            className="file-card-download"
            href={target.downloadUrl}
            download={target.name}
            aria-label={`下载 ${target.name}`}
            title="下载"
            onClick={(event) => event.stopPropagation()}
          >
            <Download size={16} aria-hidden="true" />
          </a>
        </span>
      </span>
      {open &&
        createPortal(
          <FilePreview
            target={target}
            conversationId={conversationId}
            onClose={() => setOpen(false)}
          />,
          document.body,
        )}
    </span>
  );
}

// Memoized: parent re-renders (e.g. the 3s pending-approval poll in
// Chat) must not re-render settled messages. Before this, every poll
// recreated the react-markdown `components` functions below, React
// treated them as new component types and remounted the subtree —
// an open file preview (state inside FilePreviewCard) closed itself
// 2-3 seconds after opening with no user input.
export const MarkdownMessage = memo(function MarkdownMessage({
  text,
  conversationId,
  excerpt = false,
}: {
  text: string;
  conversationId?: string;
  excerpt?: boolean;
}) {
  const rawId = useId().replace(/[^a-zA-Z0-9]/g, '');
  const normalized = useMemo(() => normalizeMathDelimiters(text), [text]);
  const headings = useMemo(() => collectHeadings(normalized, `md${rawId}`), [normalized, rawId]);
  const [mathPlugins, setMathPlugins] = useState<{
    remark: unknown;
    rehype: unknown;
  } | null>(null);
  const needsMath = HAS_MATH.test(normalized);
  useEffect(() => {
    if (!needsMath || mathPlugins) return;
    let cancelled = false;
    void (async () => {
      const [remarkMath, rehypeKatex] = await Promise.all([
        import('remark-math'),
        import('rehype-katex'),
      ]);
      // KaTeX stylesheet (with its fonts) is a separate lazy chunk; failure
      // only loses pretty math fonts, the MathML still renders.
      await import('katex/dist/katex.min.css').catch(() => undefined);
      if (!cancelled) setMathPlugins({ remark: remarkMath.default, rehype: rehypeKatex.default });
    })().catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [needsMath, mathPlugins]);

  const headingIndexRef = useRef(0);
  headingIndexRef.current = 0;
  const headingsKey = headings.map((item) => `${item.id}:${item.text}`).join('|');
  // Stable component identities across re-renders: recreating these
  // functions remounts the whole Markdown subtree (and any open file
  // preview inside it). Keyed by content, not array identity.
  const components = useMemo<Components>(() => {
    const heading =
      (level: number) =>
      ({ children }: { children?: ReactNode }) => {
        const meta = headings[headingIndexRef.current++];
        const Tag = `h${level}` as 'h1' | 'h2' | 'h3' | 'h4';
        return (
          <Tag id={meta?.id} className="md-heading">
            {children}
            {meta && (
              <a
                className="md-heading-anchor"
                href={`#${meta.id}`}
                aria-label={`跳转到「${meta.text}」`}
                onClick={(event) => {
                  event.preventDefault();
                  document
                    .getElementById(meta.id)
                    ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                }}
              >
                <Link2 size={13} />
              </a>
            )}
          </Tag>
        );
      };
    return {
      h1: heading(1),
      h2: heading(2),
      h3: heading(3),
      h4: heading(4),
      // A paragraph containing a file card must not stay a <p>: the card
      // embeds block excerpt content (headings/lists), invalid inside p.
      p: ({ children }) => {
        const hasFileCard = Children.toArray(children).some((child) => {
          const href =
            child && typeof child === 'object' && 'props' in child
              ? String((child as { props: { href?: string } }).props.href ?? '')
              : '';
          return !!href && !/^https?:\/\//i.test(href) && FILE_EXT.test(href);
        });
        return hasFileCard ? <div className="md-file-para">{children}</div> : <p>{children}</p>;
      },
      a: ({ href, children }) => {
        if (!href) return <span className="md-link-blocked">{children}</span>;
        // In-page anchors (footnotes, heading links) stay in place.
        if (href.startsWith('#'))
          return (
            <a className="md-anchor-link" href={href}>
              {children}
            </a>
          );
        const external = /^https?:\/\//i.test(href);
        if (!external && FILE_EXT.test(href)) {
          const rawName = href.split(/[?#]/)[0].split('/').pop() ?? href;
          let fileName = rawName;
          try {
            fileName = decodeURIComponent(rawName);
          } catch {
            // Keep the raw name.
          }
          return (
            <FilePreviewCard
              target={{
                name: fileName,
                url: mediaUrl(href, conversationId),
                downloadUrl: mediaUrl(href, conversationId, true),
              }}
              conversationId={conversationId}
            >
              {children}
              <small>点开预览</small>
            </FilePreviewCard>
          );
        }
        if (external)
          // Never navigate the workbench WebView to an external page:
          // open in the 内建浏览器 by default (2.7.17).
          return (
            <a
              href={href}
              onClick={(event) => {
                event.preventDefault();
                requestOpenLink(href);
              }}
            >
              {children}
              <ExternalLink size={11} className="md-external-icon" aria-hidden />
            </a>
          );
        return (
          <a href={mediaUrl(href, conversationId)} target="_blank" rel="noreferrer noopener">
            {children}
          </a>
        );
      },
      img: ({ src, alt }) => {
        const raw = typeof src === 'string' ? src : '';
        const url = raw ? mediaUrl(raw, conversationId) : undefined;
        if (raw && VIDEO_EXT.test(raw))
          return (
            <span className="md-figure">
              <video className="md-video" src={url} controls preload="metadata" />
              {alt ? <span className="md-figcaption">{alt}</span> : null}
            </span>
          );
        if (raw && AUDIO_EXT.test(raw))
          return (
            <span className="md-figure">
              <audio className="md-audio" src={url} controls preload="metadata" />
              {alt ? <span className="md-figcaption">{alt}</span> : null}
            </span>
          );
        return <MarkdownImage src={url} alt={alt} />;
      },
      pre: ({ children }) => {
        const child = Array.isArray(children) ? children[0] : children;
        const className =
          child && typeof child === 'object' && 'props' in child
            ? String((child as { props: { className?: string } }).props.className ?? '')
            : '';
        const language = /language-([\w-]+)/.exec(className)?.[1] ?? '';
        return <CodeBlock language={language} code={textOf(children)} />;
      },
      code: ({ className, children }) =>
        className ? (
          <code className={className}>{children}</code>
        ) : (
          <code className="md-inline-code">{children}</code>
        ),
      table: ({ children }) => (
        <div className="md-table-wrap">
          <table>{children}</table>
        </div>
      ),
      li: ({ children }) => {
        const items = Array.isArray(children) ? children : [children];
        const checkbox = items.find(
          (item) =>
            item &&
            typeof item === 'object' &&
            'props' in item &&
            (item as { props: { type?: string } }).props.type === 'checkbox',
        ) as { props: { checked?: boolean } } | undefined;
        if (!checkbox) return <li>{children}</li>;
        const rest = items.filter((item) => item !== checkbox);
        return (
          <li className={`md-task${checkbox.props.checked ? ' md-task-done' : ''}`}>
            <input
              type="checkbox"
              checked={!!checkbox.props.checked}
              disabled
              readOnly
              aria-hidden="true"
            />
            <span className="md-task-text">{rest}</span>
          </li>
        );
      },
      input: ({ checked }) => (
        <input type="checkbox" checked={!!checked} disabled readOnly aria-hidden="true" />
      ),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationId, excerpt, headingsKey]);

  return (
    <div className="markdown-body">
      {!excerpt && headings.length >= 3 && (
        <details className="md-toc">
          <summary>目录</summary>
          <ul>
            {headings.map((item) => (
              <li key={item.id} style={{ paddingLeft: `${(item.level - 1) * 14}px` }}>
                <a
                  href={`#${item.id}`}
                  onClick={(event) => {
                    event.preventDefault();
                    document
                      .getElementById(item.id)
                      ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                  }}
                >
                  {item.text}
                </a>
              </li>
            ))}
          </ul>
        </details>
      )}
      <ReactMarkdown
        remarkPlugins={mathPlugins ? [remarkGfm, mathPlugins.remark as never] : [remarkGfm]}
        rehypePlugins={mathPlugins ? [mathPlugins.rehype as never] : []}
        skipHtml
        urlTransform={(url, key) => {
          // Images may be data:image/* (model/attachment previews); links may not be data:.
          if (key === 'src' && /^data:image\//i.test(url)) return url;
          const safe = defaultUrlTransform(url);
          if (!safe) return '';
          if (/^(javascript|vbscript|data):/i.test(safe)) return '';
          return safe;
        }}
        components={components}
      >
        {normalized}
      </ReactMarkdown>
    </div>
  );
});

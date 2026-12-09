import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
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

function MarkdownImage({ src, alt }: { src?: string; alt?: string }) {
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open]);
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
      {open && (
        <span
          className="md-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label={alt || '图片预览'}
          onClick={() => setOpen(false)}
        >
          <img src={src} alt={alt ?? ''} />
          <button
            type="button"
            className="md-lightbox-close"
            aria-label="关闭图片预览"
            onClick={() => setOpen(false)}
          >
            <X size={18} />
          </button>
        </span>
      )}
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
const FILE_EXT = /\.(pdf|txt|md|json|csv|zip)(\?|#|$)/i;
// Assistant media convention: ![说明](相对路径) for project media,
// [文件名](相对路径) for a download card. Relative paths resolve
// through /api/media (project directory only, server-enforced).
export function mediaUrl(src: string, conversationId?: string, download = false): string {
  if (/^(https?:|data:|blob:|#|\/)/i.test(src)) return src;
  if (!conversationId) return src;
  return `/api/media?conversationId=${encodeURIComponent(conversationId)}&path=${encodeURIComponent(src)}${download ? '&download=1' : ''}`;
}

export function MarkdownMessage({
  text,
  conversationId,
}: {
  text: string;
  conversationId?: string;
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

  let headingIndex = 0;
  const heading =
    (level: number) =>
    ({ children }: { children?: ReactNode }) => {
      const meta = headings[headingIndex++];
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

  return (
    <div className="markdown-body">
      {headings.length >= 3 && (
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
        components={{
          h1: heading(1),
          h2: heading(2),
          h3: heading(3),
          h4: heading(4),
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
            if (!external && FILE_EXT.test(href))
              return (
                <a
                  className="md-download-card"
                  href={mediaUrl(href, conversationId, true)}
                  download
                >
                  <FileText size={16} aria-hidden="true" />
                  <span>{children}</span>
                  <Download size={14} aria-hidden="true" />
                </a>
              );
            return (
              <a href={mediaUrl(href, conversationId)} target="_blank" rel="noreferrer noopener">
                {children}
                {external && <ExternalLink size={11} className="md-external-icon" aria-hidden />}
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
        }}
      >
        {normalized}
      </ReactMarkdown>
    </div>
  );
}

import { useEffect, useState, type ReactNode } from 'react';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Check, Copy, ImageOff, X } from 'lucide-react';

// Assistant replies render as Markdown (GFM). react-markdown never renders
// raw HTML and defaultUrlTransform strips javascript:/data:text/html etc.,
// so model output cannot inject markup. User messages stay plain text.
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

function CodeBlock({ language, code }: { language: string; code: string }) {
  const [copied, setCopied] = useState(false);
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
        <span>{language || 'text'}</span>
        <button type="button" className="md-copy" aria-label="复制代码" onClick={() => void copy()}>
          {copied ? <Check size={13} /> : <Copy size={13} />}
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <pre>
        <code>
          {code
            .replace(/\n$/, '')
            .split('\n')
            .map((line, index) => (
              <span className="md-code-line" key={index}>
                {highlightLine(line, `l${index}`)}
                {'\n'}
              </span>
            ))}
        </code>
      </pre>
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
    <>
      <button
        type="button"
        className="md-image-button"
        aria-label={`放大图片${alt ? `：${alt}` : ''}`}
        onClick={() => setOpen(true)}
      >
        <img src={src} alt={alt ?? ''} loading="lazy" onError={() => setFailed(true)} />
      </button>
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
    </>
  );
}

export function MarkdownMessage({ text }: { text: string }) {
  return (
    <div className="markdown-body">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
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
          a: ({ href, children }) =>
            href ? (
              <a href={href} target="_blank" rel="noreferrer noopener">
                {children}
              </a>
            ) : (
              <span className="md-link-blocked">{children}</span>
            ),
          img: ({ src, alt }) => (
            <MarkdownImage src={typeof src === 'string' ? src : undefined} alt={alt} />
          ),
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
          input: ({ checked }) => (
            <input type="checkbox" checked={!!checked} disabled readOnly aria-hidden="true" />
          ),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}

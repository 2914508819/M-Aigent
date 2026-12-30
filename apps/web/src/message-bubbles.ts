// Assistant output bubbles (2.7.1, file cards split out in 2.7.2): one reply may carry several
// information blocks, separated by <message_break/> in the model text
// (the bundled SYSTEM.md/SOUL.md instruct the model to emit it between
// distinct points). The frontend renders each block as its own chat
// bubble, pushed one after another as the stream arrives, instead of
// one wall of text. The marker itself is never displayed.
//
// Splitting is code-fence aware: a marker quoted inside a fenced code
// block stays literal, so discussing the marker does not split.

const markerRe = () => /<message_break\s*\/?>/gi;

// Bounded result cache (3.4.2): history messages re-render on every
// streaming frame, and re-splitting every bubble each frame made
// long conversations jank while a reply streamed. Same text -> same
// array reference, so memoized bubble components skip re-rendering.
// Bounded by total key characters (streaming intermediate texts are
// inserted too and must not accumulate); oldest entries evict first.
// Callers must not mutate the returned arrays.
const CACHE_CHAR_BUDGET = 2_000_000;
function makeTextCache<T>() {
  const map = new Map<string, T>();
  let chars = 0;
  return (text: string, compute: () => T): T => {
    const hit = map.get(text);
    if (hit !== undefined) {
      // Refresh recency: history stays hot across a long stream.
      map.delete(text);
      map.set(text, hit);
      return hit;
    }
    const value = compute();
    if (text.length <= CACHE_CHAR_BUDGET) {
      map.set(text, value);
      chars += text.length;
      while (chars > CACHE_CHAR_BUDGET && map.size > 1) {
        const oldest = map.keys().next().value as string;
        map.delete(oldest);
        chars -= oldest.length;
      }
    }
    return value;
  };
}
const bubblesCache = makeTextCache<string[]>();
const partsCache = makeTextCache<BubblePart[]>();

export function splitMessageBubbles(text: string): string[] {
  return bubblesCache(text, () => splitMessageBubblesUncached(text));
}

function splitMessageBubblesUncached(text: string): string[] {
  if (!text) return [];
  const bubbles: string[] = [];
  let current: string[] = [];
  let inFence = false;
  const flush = () => {
    const joined = current.join('\n').trim();
    if (joined) bubbles.push(joined);
    current = [];
  };
  for (const line of text.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      current.push(line);
      continue;
    }
    if (inFence || !markerRe().test(line)) {
      current.push(line);
      continue;
    }
    const parts = line.split(markerRe());
    parts.forEach((part, index) => {
      if (index > 0) flush();
      if (part) current.push(part);
    });
  }
  flush();
  return bubbles;
}

/** Copy/search-friendly plain text: bubbles joined by a blank line,
 * marker removed (fenced quotes of the marker stay literal). */
export function stripMessageBreaks(text: string): string {
  return splitMessageBubbles(text).join('\n\n');
}

const MARKER_TEXT = '<message_break/>';

/** While streaming, the marker arrives character by character; hide a
 * trailing partial marker so "<message_br" never flashes in a bubble
 * before the completed marker splits it. Only a suffix that is a
 * proper prefix of the marker (and not inside a code fence) is cut. */
export function hidePartialMessageBreak(text: string): string {
  const fenceCount = (text.match(/^\s*(```|~~~)/gm) ?? []).length;
  if (fenceCount % 2 === 1) return text;
  for (let length = Math.min(MARKER_TEXT.length - 1, text.length); length > 0; length--) {
    if (text.endsWith(MARKER_TEXT.slice(0, length)))
      return text.slice(0, text.length - length);
  }
  return text;
}

/** One renderable piece of a bubble: plain Markdown text stays inside
 * a bubble; a file/media link is sent on its own, outside any bubble,
 * so the file card is not wrapped in bubble padding/background. */
export type BubblePart = { type: 'text' | 'file'; text: string };

// Mirrors Markdown.tsx: [name](relative/path.ext) renders a file card,
// ![alt](path) renders image/video/audio. External http(s) links and
// anchors stay inline text.
const FILE_LINK_EXT =
  /\.(pdf|txt|md|markdown|json|csv|zip|png|jpe?g|jfif|gif|webp|avif|heic|heif|bmp|tiff?|svg|mp4|webm|mov|mp3|wav|ogg|m4a|js|mjs|cjs|ts|tsx|jsx|py|html|htm|css|java|c|h|cpp|hpp|go|rs|sh|yml|yaml|toml|xml|sql|log|ini)(\?|#|$)/i;
const FILE_LINK_RE =
  /!?\[[^\]\n]*\]\(\s*(<[^>\n]+>|[^\s)]+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;

function isFileLink(href: string): boolean {
  const clean = href.replace(/^<|>$/g, '');
  if (/^(https?:|data:|blob:|#|mailto:)/i.test(clean)) return false;
  return FILE_LINK_EXT.test(clean);
}

/** Split one bubble's Markdown around file/media links. Fenced code
 * and inline code spans are left literal (a quoted example link does
 * not become a card). Surrounding text keeps its order; empty text
 * pieces are dropped. */
export function splitBubbleParts(text: string): BubblePart[] {
  return partsCache(text, () => splitBubblePartsUncached(text));
}

function splitBubblePartsUncached(text: string): BubblePart[] {
  if (!text.trim()) return [];
  const parts: BubblePart[] = [];
  const pushText = (chunk: string) => {
    const trimmed = chunk.trim();
    if (trimmed) parts.push({ type: 'text', text: trimmed });
  };
  // Walk fence-delimited chunks; only non-fence chunks are scanned.
  const lines = text.split('\n');
  let buffer: string[] = [];
  let inFence = false;
  const scan = (chunk: string) => {
    // Mask inline code spans so example links inside `...` stay text.
    const masked = chunk.replace(/`[^`\n]*`/g, (span) => ' '.repeat(span.length));
    let last = 0;
    for (const match of masked.matchAll(FILE_LINK_RE)) {
      if (!isFileLink(match[1])) continue;
      pushText(chunk.slice(last, match.index));
      parts.push({ type: 'file', text: chunk.slice(match.index, match.index + match[0].length) });
      last = match.index + match[0].length;
    }
    pushText(chunk.slice(last));
  };
  const flush = () => {
    if (!buffer.length) return;
    const chunk = buffer.join('\n');
    buffer = [];
    if (inFence) pushText(chunk);
    else scan(chunk);
  };
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) {
      if (inFence) {
        buffer.push(line);
        flush();
        inFence = false;
      } else {
        flush();
        inFence = true;
        buffer.push(line);
      }
      continue;
    }
    buffer.push(line);
  }
  flush();
  if (!parts.length) return [{ type: 'text', text: text.trim() }];
  // No file card to split out: hand the whole bubble to Markdown
  // untouched. Splitting at code fences anyway broke constructs
  // that span the fence (footnote reference before a code block,
  // its definition after it rendered as literal [^1] on both sides).
  if (!parts.some((part) => part.type === 'file'))
    return [{ type: 'text', text: text.trim() }];
  // With file cards present, still merge neighbouring text pieces
  // (fence chunks) so Markdown sees them as one document per side.
  const merged: BubblePart[] = [];
  for (const part of parts) {
    const last = merged[merged.length - 1];
    if (part.type === 'text' && last?.type === 'text') last.text += `\n\n${part.text}`;
    else merged.push({ ...part });
  }
  return merged;
}

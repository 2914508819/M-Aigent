// Assistant output bubbles (2.7.1): one reply may carry several
// information blocks, separated by <message_break/> in the model text
// (the bundled SYSTEM.md/SOUL.md instruct the model to emit it between
// distinct points). The frontend renders each block as its own chat
// bubble, pushed one after another as the stream arrives, instead of
// one wall of text. The marker itself is never displayed.
//
// Splitting is code-fence aware: a marker quoted inside a fenced code
// block stays literal, so discussing the marker does not split.

const markerRe = () => /<message_break\s*\/?>/gi;

export function splitMessageBubbles(text: string): string[] {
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

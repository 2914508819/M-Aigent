// Smooth streaming output: upstream deltas arrive in 300-1000ms batches,
// so received text is queued and released a few characters per animation
// frame instead of jumping into the DOM a batch at a time.
//
// Release pacing (acceptance: at ~30 tok/s, DOM text growth at least
// every 50ms and at most 5 new characters per frame):
// - The per-frame rate adapts to the backlog so a batch drains over
//   roughly 24 frames (~400ms) instead of all at once or stalling.
// - The floor rate is 0.5 chars/frame, i.e. visible growth at least
//   every other frame (~33ms at 60Hz), never a long freeze while text
//   is still queued.
// - The ceiling is 5 chars/frame even when catching up or finishing.
// Tool/approval events travel through the same queue as barriers, so
// [approval] text [approval] text order is preserved exactly; a barrier
// right behind queued text accelerates the drain so approval cards are
// not held back by the pacing.

export type StreamTextKind = 'text' | 'reasoning';

type QueueItem =
  { kind: StreamTextKind; chars: string[]; offset: number } | { kind: 'event'; apply: () => void };

export const MAX_CHARS_PER_FRAME = 5;
const MIN_CHARS_PER_FRAME = 0.5;
// A batch should drain over about this many frames: long enough to look
// like continuous typing, short enough to stay close behind upstream.
const DRAIN_FRAMES = 24;

export class StreamSmoother {
  private queue: QueueItem[] = [];
  private credit = 0;
  private frame: number | null = null;
  private finishing = false;
  private drainWaiters: Array<() => void> = [];
  private readonly emit: (kind: StreamTextKind, text: string) => void;
  private readonly requestFrame: (callback: () => void) => number;
  private readonly cancelFrame: (id: number) => void;

  constructor(
    emit: (kind: StreamTextKind, text: string) => void,
    requestFrame: (callback: () => void) => number = (callback) =>
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(callback)
        : (setTimeout(callback, 16) as unknown as number),
    cancelFrame: (id: number) => void = (id) => {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id);
      else clearTimeout(id);
    },
  ) {
    this.emit = emit;
    this.requestFrame = requestFrame;
    this.cancelFrame = cancelFrame;
  }

  get pendingChars(): number {
    let total = 0;
    for (const item of this.queue)
      if (item.kind !== 'event') total += item.chars.length - item.offset;
    return total;
  }

  pushText(kind: StreamTextKind, text: string) {
    if (!text) return;
    const last = this.queue[this.queue.length - 1];
    const chars = Array.from(text);
    if (last && last.kind === kind) last.chars.push(...chars);
    else this.queue.push({ kind, chars, offset: 0 });
    this.schedule();
  }

  /** Barrier event (tool step, approval card, note): applied in order,
   * after every character queued before it has been released. */
  pushEvent(apply: () => void) {
    this.queue.push({ kind: 'event', apply });
    this.schedule();
  }

  /** Drop queued-but-unreleased text (tools fallback discards the
   * rejected attempt). Barrier events stay queued. */
  clearText(kind: StreamTextKind = 'text') {
    this.queue = this.queue.filter((item) => item.kind !== kind);
  }

  /** Accelerate to the per-frame ceiling and resolve once the queue is
   * empty, so the finished message can replace the streaming one
   * without a visible jump. */
  finish(): Promise<void> {
    this.finishing = true;
    if (!this.queue.length) return Promise.resolve();
    this.schedule();
    return new Promise((resolve) => this.drainWaiters.push(resolve));
  }

  cancel() {
    this.queue = [];
    this.credit = 0;
    this.finishing = false;
    if (this.frame !== null) {
      this.cancelFrame(this.frame);
      this.frame = null;
    }
    this.resolveDrain();
  }

  private resolveDrain() {
    const waiters = this.drainWaiters;
    this.drainWaiters = [];
    for (const resolve of waiters) resolve();
  }

  private schedule() {
    if (this.frame !== null) return;
    this.frame = this.requestFrame(() => {
      this.frame = null;
      this.tick();
    });
  }

  private tick() {
    // Barrier events at the head apply immediately, in order.
    while (this.queue[0]?.kind === 'event') {
      const item = this.queue.shift() as { kind: 'event'; apply: () => void };
      item.apply();
    }
    const head = this.queue[0] as QueueItem | undefined;
    if (!head || head.kind === 'event') {
      this.afterTick();
      return;
    }
    const backlog = this.pendingChars;
    const barrierNext = this.queue[1]?.kind === 'event';
    // The 5-char ceiling holds for normal streaming (~30 tok/s). A
    // whole-reply dump (gateway fallback) or the final drain must not
    // take tens of seconds, so a huge backlog raises the ceiling just
    // enough to drain within about a second (finishing: half a second).
    const ceiling = this.finishing
      ? Math.max(MAX_CHARS_PER_FRAME, Math.ceil(backlog / 30))
      : Math.max(MAX_CHARS_PER_FRAME, Math.ceil(backlog / 60));
    const rate =
      this.finishing || barrierNext
        ? ceiling
        : Math.min(ceiling, Math.max(MIN_CHARS_PER_FRAME, backlog / DRAIN_FRAMES));
    this.credit = Math.min(this.credit + rate, ceiling);
    const release = Math.min(Math.floor(this.credit), head.chars.length - head.offset);
    if (release > 0) {
      this.credit -= release;
      const text = head.chars.slice(head.offset, head.offset + release).join('');
      head.offset += release;
      if (head.offset >= head.chars.length) this.queue.shift();
      this.emit(head.kind, text);
    }
    this.afterTick();
  }

  private afterTick() {
    if (this.queue.length) {
      this.schedule();
      return;
    }
    this.credit = 0;
    this.finishing = false;
    this.resolveDrain();
  }
}

// Split streaming Markdown into finished blocks and the in-progress tail.
// Finished blocks (separated by a blank line outside a code fence, or a
// completed heading line) render as Markdown once and never re-layout;
// only the tail stays plain text, so the whole reply is not re-parsed
// and re-painted every frame, and the final message only converts the
// last block instead of reflowing everything.
export function splitStreamingBlocks(text: string): { stable: string[]; tail: string } {
  const stable: string[] = [];
  const lines = text.split('\n');
  let block: string[] = [];
  let inFence = false;
  const flush = () => {
    const joined = block.join('\n').trim();
    if (joined) stable.push(joined);
    block = [];
  };
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const isLast = index === lines.length - 1;
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    if (!inFence && line.trim() === '') {
      // A blank line ends the current block; it is finished for good.
      flush();
      continue;
    }
    block.push(line);
    // A heading line is complete as soon as its newline arrives.
    if (!inFence && !isLast && /^#{1,6}\s/.test(line)) flush();
  }
  return { stable, tail: block.join('\n') };
}

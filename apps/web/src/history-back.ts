import { useEffect, useRef } from 'react';

// Fullscreen overlays (file preview, image lightbox, modals) push a
// history entry while open, so the system back key / browser back
// closes the overlay instead of leaving the page. Closing through
// the UI (close button, Esc, backdrop, unmount) consumes that entry
// again, so no empty back step is left behind.
//
// Overlays form a stack: back closes only the topmost one. The
// popstate caused by our own programmatic history.back() during
// cleanup is recognized and ignored, otherwise it would close the
// overlay below as well.

interface OverlayEntry {
  id: number;
  active: boolean;
  close: () => void;
}

const STATE_KEY = '__maigentOverlay';
let sequence = 0;
const stack: OverlayEntry[] = [];
// Entries removed without consuming their history step (a lower
// overlay closed while a higher one was open). Landing on one of
// these via back must chain straight through, not swallow a press.
const deadIds = new Set<number>();
// Landing state ids of popstates we caused ourselves via cleanup.
const ignoredLandings: Array<number | undefined> = [];
let listening = false;

function markerOf(state: unknown): number | undefined {
  if (state && typeof state === 'object') {
    const value = (state as Record<string, unknown>)[STATE_KEY];
    if (typeof value === 'number') return value;
  }
  return undefined;
}

function chainThroughDead(landing: number | undefined) {
  if (landing !== undefined && deadIds.delete(landing)) {
    // This history step belongs to an overlay that is already gone;
    // skip it so the user never hits an empty back.
    ignoredLandings.push(undefined);
    window.history.back();
  }
}

function onPopState(event: PopStateEvent) {
  const landing = markerOf(event.state);
  // History traversals are queued in order, so the first popstate
  // after our own history.back() is the one we caused.
  if (ignoredLandings.length) {
    ignoredLandings.shift();
    chainThroughDead(landing);
    return;
  }
  const top = stack[stack.length - 1];
  if (!top) return;
  stack.pop();
  top.active = false;
  top.close();
  chainThroughDead(landing);
}

function ensureListening() {
  if (listening || typeof window === 'undefined') return;
  listening = true;
  window.addEventListener('popstate', onPopState);
}

/** While `open`, back closes via `onClose` instead of navigating. */
export function useHistoryBackClose(open: boolean, onClose: () => void) {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    ensureListening();
    const entry: OverlayEntry = {
      id: ++sequence,
      active: true,
      close: () => closeRef.current(),
    };
    stack.push(entry);
    try {
      const previous =
        window.history.state && typeof window.history.state === 'object'
          ? (window.history.state as Record<string, unknown>)
          : {};
      window.history.pushState({ ...previous, [STATE_KEY]: entry.id }, '');
    } catch {
      // History unavailable (rare embedded webviews): overlay still
      // works, back just behaves as before.
    }
    return () => {
      const index = stack.indexOf(entry);
      if (index >= 0) stack.splice(index, 1);
      if (!entry.active) return; // already closed by back itself
      entry.active = false;
      if (markerOf(window.history.state) === entry.id) {
        // Closed via UI/Esc/unmount while our entry is current:
        // consume it so the next back press is not an empty step.
        // The landing state is whatever sits below us in the stack.
        ignoredLandings.push(stack[stack.length - 1]?.id);
        window.history.back();
      } else {
        // A higher overlay owns the current history step; ours is
        // buried below it and gets chained through when reached.
        deadIds.add(entry.id);
      }
    };
  }, [open]);
}

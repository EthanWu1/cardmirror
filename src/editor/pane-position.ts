/**
 * Exact viewport restore for a document that leaves and re-enters a pane
 * (tab switch, slot-stack switch, send-to-slot).
 *
 * Why the old restore shifted. The pane remembered `scrollTop` plus one
 * on-screen position, re-applied `scrollTop` on mount and nudged until the
 * position measured where it was. Three things broke that:
 *
 *  1. It stopped at the first measurement within 1px. `coordsAtPos`
 *     forces a synchronous layout, so that first pass always "converged" —
 *     but cards are `content-visibility: auto`. Cards near the new
 *     viewport only materialize at the next rendering update, and every
 *     card above the anchor that swaps its 200px / 40px placeholder for
 *     its real height moves the anchor afterwards. Nothing was watching
 *     any more, so the page settled a few lines (or a card) off.
 *  2. Later passes ran on 16ms timers, i.e. after a paint: the user saw
 *     the wrong spot, then a jump.
 *  3. The anchor was dropped whenever the document changed while the tab
 *     was in the background (a co-editor typing, a speech send), and the
 *     raw `scrollTop` — measured against different content — was used.
 *
 * This module fixes all three: the anchor is a {@link DocRef} (heading id
 * + offset, so background edits re-resolve it), the correction keeps
 * running across a short settle window and stops only after several
 * stable frames, and corrections run before paint (requestAnimationFrame,
 * plus a ResizeObserver on the content, whose callbacks run after layout
 * and before paint) so materialization never shows as a jump. Any user
 * scroll gesture ends the restore immediately — the user always wins.
 *
 * Geometry is injected ({@link PaneGeometry}) so the settle logic is
 * tested against a simulated lazy layout; {@link domPaneGeometry} is the
 * real one.
 */
import type { Node as PMNode } from 'prosemirror-model';
import type { EditorView } from 'prosemirror-view';
import { makeDocRef, resolveDocRef, type DocRef } from './doc-anchor.js';

/** What the restore needs from the pane. All offsets are pixels from the
 *  pane's top edge (the scroller's visible top). */
export interface PaneGeometry {
  getScrollTop(): number;
  setScrollTop(value: number): void;
  /** Top of the line holding `pos`, relative to the pane top; null when it
   *  can't be measured. Forces layout of whatever holds `pos`. */
  measure(pos: number): number | null;
  /** The document position drawn `dy` pixels below the pane top, or null
   *  (a gutter, no layout). */
  posAtOffset(dy: number): number | null;
}

export interface PanePosition {
  ref: DocRef;
  /** Where `ref.pos`'s line sat, relative to the pane top. */
  topBefore: number;
  /** Raw scroll offset — the first guess before measuring. */
  scrollTop: number;
}

/** Depths probed for a capturable position. The first can land in a
 *  card's gutter (no text there) and return null. */
const PROBE_OFFSETS = [4, 24, 64, 140, 260];

/** Capture the document position at the top of the pane. Null when the
 *  pane has no measurable content (detached, no layout). */
export function capturePanePosition(doc: PMNode, geom: PaneGeometry): PanePosition | null {
  for (const dy of PROBE_OFFSETS) {
    const pos = geom.posAtOffset(dy);
    if (pos === null) continue;
    const topBefore = geom.measure(pos);
    if (topBefore === null) return null;
    return { ref: makeDocRef(doc, pos), topBefore, scrollTop: geom.getScrollTop() };
  }
  return null;
}

/** Hooks the settle loop runs on. Defaults are the browser's; tests pass
 *  a simulated clock. */
export interface RestoreScheduler {
  /** Run `cb` before the next paint (or soon, in a hidden window). */
  frame(cb: () => void): () => void;
  /** Call `cb` whenever the content's size changes (after layout, before
   *  paint). Returns the unsubscribe. */
  observeResize?(cb: () => void): () => void;
  /** Call `cb` on a user scroll gesture. Returns the unsubscribe. */
  observeUserScroll?(cb: () => void): () => void;
}

export interface RestoreOptions {
  /** False once something else owns the pane (another tab mounted, the
   *  doc closed). Checked before every write. */
  isCurrent(): boolean;
  scheduler?: RestoreScheduler;
}

/** Corrections within this many pixels count as settled. */
const TOLERANCE_PX = 0.5;
/** Consecutive settled frames before the restore lets go. Card
 *  materialization lands one rendering update after the scroll that
 *  exposed it, and may expose further cards in turn. */
const STABLE_FRAMES = 4;
/** Hard cap on the settle window (frames). */
const MAX_FRAMES = 60;
/** Synchronous passes on mount: each `measure` forces layout, so a
 *  couple of passes converge on the estimated layout before first paint. */
const SYNC_PASSES = 3;

/** Handle for an in-flight restore. */
export interface RestoreHandle {
  cancel(): void;
  /** True once the restore stopped (settled, cancelled, or superseded). */
  readonly done: boolean;
}

/**
 * Put `position` back: set the raw scroll offset, then correct until the
 * anchored text sits exactly where it sat at capture. The first passes run
 * synchronously (the caller mounts and restores in one task, so the first
 * paint is already right); the rest run before each following paint until
 * the layout stops moving.
 */
export function restorePanePosition(
  position: PanePosition,
  doc: PMNode,
  geom: PaneGeometry,
  opts: RestoreOptions,
): RestoreHandle {
  const scheduler = opts.scheduler ?? defaultScheduler();
  const pos = resolveDocRef(position.ref, doc);
  let done = false;
  let stable = 0;
  let frames = 0;
  let cancelFrame: (() => void) | null = null;
  const cleanups: Array<() => void> = [];

  const finish = (): void => {
    if (done) return;
    done = true;
    cancelFrame?.();
    cancelFrame = null;
    for (const c of cleanups.splice(0)) c();
  };

  /** One measurement + correction. True when already in place. */
  const correct = (): boolean => {
    if (done || !opts.isCurrent()) {
      finish();
      return true;
    }
    const y = geom.measure(pos);
    if (y === null) return true;
    const delta = y - position.topBefore;
    if (Math.abs(delta) <= TOLERANCE_PX) return true;
    geom.setScrollTop(geom.getScrollTop() + delta);
    return false;
  };

  geom.setScrollTop(position.scrollTop);
  for (let i = 0; i < SYNC_PASSES; i++) {
    if (correct()) break;
  }
  if (done) return handle();

  const tick = (): void => {
    cancelFrame = null;
    if (done) return;
    frames++;
    stable = correct() ? stable + 1 : 0;
    if (done) return;
    if (stable >= STABLE_FRAMES || frames >= MAX_FRAMES) {
      finish();
      return;
    }
    cancelFrame = scheduler.frame(tick);
  };
  cancelFrame = scheduler.frame(tick);
  if (scheduler.observeResize) {
    cleanups.push(
      scheduler.observeResize(() => {
        if (done) return;
        // Content changed size (cards materialized): correct now, before
        // this frame paints, and restart the stability count.
        if (!correct()) stable = 0;
      }),
    );
  }
  if (scheduler.observeUserScroll) cleanups.push(scheduler.observeUserScroll(finish));
  return handle();

  function handle(): RestoreHandle {
    return {
      cancel: finish,
      get done() {
        return done;
      },
    };
  }
}

/** rAF before paint when the window is visible; timers otherwise (rAF is
 *  throttled to a halt in a backgrounded window). */
function defaultFrame(cb: () => void): () => void {
  if (typeof document !== 'undefined' && document.visibilityState === 'visible' && typeof requestAnimationFrame === 'function') {
    const id = requestAnimationFrame(() => cb());
    return () => cancelAnimationFrame(id);
  }
  const id = setTimeout(cb, 16);
  return () => clearTimeout(id);
}

function defaultScheduler(): RestoreScheduler {
  return { frame: defaultFrame };
}

/** The real scheduler for a pane: frames, a ResizeObserver on the
 *  document's root (card materialization changes its height), and the
 *  user's scroll gestures on the scroller. A programmatic `scrollTop`
 *  write fires `scroll` too, so `scroll` itself is not a user signal —
 *  wheel, touch, pointer-down (scrollbar drag) and navigation keys are. */
export function domRestoreScheduler(content: HTMLElement, scroller: HTMLElement): RestoreScheduler {
  return {
    frame: defaultFrame,
    observeResize(cb) {
      if (typeof ResizeObserver !== 'function') return () => {};
      let first = true;
      const ro = new ResizeObserver(() => {
        // The initial observation reports the current size; not a change.
        if (first) {
          first = false;
          return;
        }
        cb();
      });
      ro.observe(content);
      return () => ro.disconnect();
    },
    observeUserScroll(cb) {
      const onKey = (e: KeyboardEvent): void => {
        if (SCROLL_KEYS.has(e.key)) cb();
      };
      const opts = { capture: true, passive: true } as const;
      scroller.addEventListener('wheel', cb, opts);
      scroller.addEventListener('touchstart', cb, opts);
      scroller.addEventListener('pointerdown', cb, opts);
      window.addEventListener('keydown', onKey, opts);
      return () => {
        scroller.removeEventListener('wheel', cb, opts);
        scroller.removeEventListener('touchstart', cb, opts);
        scroller.removeEventListener('pointerdown', cb, opts);
        window.removeEventListener('keydown', onKey, opts);
      };
    },
  };
}

const SCROLL_KEYS = new Set([
  'PageUp',
  'PageDown',
  'Home',
  'End',
  'ArrowUp',
  'ArrowDown',
  ' ',
]);

/** Geometry of `view` inside the pane scroller `scroller`. Probes at the
 *  editor's horizontal middle, where text is. */
export function domPaneGeometry(view: EditorView, scroller: HTMLElement): PaneGeometry {
  const paneTop = (): number => scroller.getBoundingClientRect().top;
  return {
    getScrollTop: () => scroller.scrollTop,
    setScrollTop: (v) => {
      scroller.scrollTop = v;
    },
    measure(pos) {
      if (!(view.dom as HTMLElement).isConnected) return null;
      try {
        return view.coordsAtPos(pos).top - paneTop();
      } catch {
        return null;
      }
    },
    posAtOffset(dy) {
      const dom = view.dom as HTMLElement;
      if (!dom.isConnected) return null;
      const rect = dom.getBoundingClientRect();
      if (rect.width <= 0) return null;
      try {
        return view.posAtCoords({ left: rect.left + rect.width / 2, top: paneTop() + dy })?.pos ?? null;
      } catch {
        return null;
      }
    },
  };
}

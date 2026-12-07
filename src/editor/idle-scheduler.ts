/**
 * Idle-callback scheduler with a setTimeout fallback for browsers
 * that don't support `requestIdleCallback`.
 *
 * Used by the editor and multi-pane shell to push per-pause "heavy"
 * work (nav rebuild, word count, comments GC, comments column
 * render) to a frame where the browser actually has idle time. That
 * way the burst of O(doc) work doesn't cause a single-frame spike
 * mid-typing the moment the user pauses for 200ms — the browser
 * waits until a frame has spare budget before invoking the callback.
 *
 * The `timeout` argument caps how long the work can be deferred past
 * the scheduled moment. requestIdleCallback honors it natively; the
 * setTimeout fallback uses it as the run delay.
 *
 * `scheduleIdle` alone is NOT a debounce: an idle period opens about a
 * frame after each keystroke's render, so cancelling and rescheduling
 * per keystroke still runs the callback between every pair of keys.
 * Per-edit work goes through `scheduleIdleAfterQuiet`, which waits for
 * a real pause first (or, in an edit stream with no pause, a bounded
 * maximum).
 */

export type IdleHandle =
  | { kind: 'idle'; id: number }
  | { kind: 'timeout'; id: ReturnType<typeof setTimeout> }
  | {
      kind: 'debounced';
      timer: ReturnType<typeof setTimeout> | null;
      inner: IdleHandle | null;
      /** Date.now() by which the burst's quiet wait ends regardless. */
      deadline: number;
    };

export function scheduleIdle(
  callback: () => void,
  timeout = 200,
): IdleHandle {
  if (typeof requestIdleCallback === 'function') {
    // `timeout: Infinity` means NO cap: run only on a genuinely idle
    // frame, however long that takes. Callers whose work is a
    // monolithic main-thread block (the palette's file parses) use it
    // so the work can never be forced into an active typing burst.
    return {
      kind: 'idle',
      // The IdleDeadline arg is unused — our heavy callbacks run to
      // completion regardless of how much budget the browser advertised.
      id: Number.isFinite(timeout)
        ? requestIdleCallback(() => callback(), { timeout })
        : requestIdleCallback(() => callback()),
    };
  }
  // The fallback can't observe idleness; a capped run-anyway delay is
  // the only option (1s approximates "probably between bursts" for the
  // no-cap case).
  return {
    kind: 'timeout',
    id: setTimeout(callback, Number.isFinite(timeout) ? timeout : 1000),
  };
}

/** Trailing debounce, then idle: run `callback` once `quietMs` pass with
 *  no reschedule (callers cancel the previous handle on every edit), on
 *  the first idle frame after that (capped at `idleTimeout`). A burst of
 *  keystrokes coalesces into one run after the burst. Without
 *  requestIdleCallback the quiet timer alone is the delay.
 *
 *  `prev` is the handle this call replaces: passing it keeps that burst's
 *  deadline, so an edit stream with no `quietMs` gap (a partner's batches
 *  arrive every 120ms) still runs the callback `maxWaitMs` after its
 *  first edit, and at most `idleTimeout` later even when the browser is
 *  never idle. A caller that nulls its handle when the callback runs
 *  starts each burst's deadline afresh. */
export function scheduleIdleAfterQuiet(
  callback: () => void,
  quietMs = 200,
  prev: IdleHandle | null = null,
  idleTimeout = 1000,
  maxWaitMs = 1000,
): IdleHandle {
  const now = Date.now();
  const deadline = prev?.kind === 'debounced' ? prev.deadline : now + maxWaitMs;
  const handle: Extract<IdleHandle, { kind: 'debounced' }> = {
    kind: 'debounced',
    timer: null,
    inner: null,
    deadline,
  };
  handle.timer = setTimeout(() => {
    handle.timer = null;
    // Rescheduled past the deadline, the idle wait shrinks too (each
    // reschedule would otherwise restart its timeout).
    const left = deadline + idleTimeout - Date.now();
    if (typeof requestIdleCallback !== 'function' || left <= 0) {
      callback();
      return;
    }
    handle.inner = scheduleIdle(() => {
      handle.inner = null;
      callback();
    }, Math.min(idleTimeout, left));
  }, Math.max(0, Math.min(quietMs, deadline - now)));
  return handle;
}

export function cancelIdle(handle: IdleHandle): void {
  if (handle.kind === 'debounced') {
    if (handle.timer !== null) clearTimeout(handle.timer);
    if (handle.inner !== null) cancelIdle(handle.inner);
    handle.timer = null;
    handle.inner = null;
    return;
  }
  if (handle.kind === 'idle') {
    if (typeof cancelIdleCallback === 'function') cancelIdleCallback(handle.id);
  } else {
    clearTimeout(handle.id);
  }
}

/**
 * `scheduleIdleAfterQuiet` — the per-edit "heavy update" scheduler (nav
 * rebuild, whole-doc word count, comments GC / column render). It must be a
 * real trailing debounce: a bare requestIdleCallback runs in the idle gap
 * after every keystroke, so cancel-and-reschedule per keystroke never
 * coalesced anything and those O(doc) walks ran between every pair of keys.
 * And it must be bounded: a partner's co-edit batches arrive every 120ms with
 * no 200ms gap, and the outline may not stay stale for as long as they type.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cancelIdle, scheduleIdleAfterQuiet, type IdleHandle } from '../../src/editor/idle-scheduler.js';

describe('scheduleIdleAfterQuiet', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /** A browser that is idle right after every frame: requestIdleCallback
   *  runs its callback on the next tick (the case that defeated the old
   *  rIC-only "debounce"). */
  function stubEagerIdle(): { pending: () => number } {
    const queued = new Map<number, () => void>();
    let next = 1;
    vi.stubGlobal('requestIdleCallback', (cb: () => void) => {
      const id = next++;
      queued.set(id, cb);
      setTimeout(() => {
        const run = queued.get(id);
        queued.delete(id);
        run?.();
      }, 0);
      return id;
    });
    vi.stubGlobal('cancelIdleCallback', (id: number) => {
      queued.delete(id);
    });
    return { pending: () => queued.size };
  }

  /** Mimic a dispatchTransaction caller: cancel the previous handle, schedule
   *  a fresh one passing the old, per keystroke; null it when the run lands. */
  function typer(cb: () => void): () => void {
    let handle: IdleHandle | null = null;
    return () => {
      if (handle !== null) cancelIdle(handle);
      handle = scheduleIdleAfterQuiet(() => {
        handle = null;
        cb();
      }, 200, handle);
    };
  }

  it('coalesces a typing burst into one run after the pause, even when idle frames are plentiful', () => {
    stubEagerIdle();
    const run = vi.fn();
    const keystroke = typer(run);
    // 6 keys, 120ms apart — every gap has idle time, none is a 200ms pause.
    for (let i = 0; i < 6; i++) {
      keystroke();
      vi.advanceTimersByTime(120);
    }
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100); // 220ms since the last key
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('runs a burst longer than the max wait at its deadline, then debounces afresh', () => {
    stubEagerIdle();
    const run = vi.fn();
    const keystroke = typer(run);
    // Keys at 0, 120, … 960 — never a 200ms gap.
    for (let i = 0; i < 9; i++) {
      keystroke();
      vi.advanceTimersByTime(i < 8 ? 120 : 39);
    }
    expect(run).not.toHaveBeenCalled(); // t = 999
    vi.advanceTimersByTime(2); // the first key's 1000ms deadline, plus the idle tick
    expect(run).toHaveBeenCalledTimes(1);
    // The run nulled the handle, so the next keys start a fresh deadline
    // (the spent one would run them at once) and wait for the pause.
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(120);
      keystroke(); // t = 1121, 1241, 1361
    }
    vi.advanceTimersByTime(190);
    expect(run).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(20); // 200ms after the last key
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('keeps the bound when the browser is never idle', () => {
    // requestIdleCallback that only ever fires at its timeout.
    vi.stubGlobal('requestIdleCallback', (cb: () => void, opts?: { timeout?: number }) =>
      setTimeout(cb, opts?.timeout ?? 1e9),
    );
    vi.stubGlobal('cancelIdleCallback', (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
    const run = vi.fn();
    const keystroke = typer(run);
    // Keys every 120ms for 3s: each one cancels the pending idle wait.
    for (let t = 0; t < 1999; t += 120) {
      keystroke();
      vi.advanceTimersByTime(Math.min(120, 1999 - t));
    }
    expect(run).not.toHaveBeenCalled(); // t = 1999
    vi.advanceTimersByTime(1); // max wait + idle timeout
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('cancels during the idle wait too', () => {
    const idle = stubEagerIdle();
    const run = vi.fn();
    const handle = scheduleIdleAfterQuiet(run, 200);
    vi.advanceTimersByTime(200); // quiet period over, idle callback queued
    expect(idle.pending()).toBe(1);
    cancelIdle(handle);
    vi.advanceTimersByTime(1000);
    expect(run).not.toHaveBeenCalled();
  });

  it('runs after the quiet period alone without requestIdleCallback', () => {
    vi.stubGlobal('requestIdleCallback', undefined);
    const run = vi.fn();
    scheduleIdleAfterQuiet(run, 200);
    vi.advanceTimersByTime(199);
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledTimes(1);
  });
});

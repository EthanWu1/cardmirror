/**
 * `scheduleIdleAfterQuiet` — the per-edit "heavy update" scheduler (nav
 * rebuild, whole-doc word count, comments GC / column render). It must be a
 * real trailing debounce: a bare requestIdleCallback runs in the idle gap
 * after every keystroke, so cancel-and-reschedule per keystroke never
 * coalesced anything and those O(doc) walks ran between every pair of keys.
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
   *  a fresh one, per keystroke. */
  function typer(cb: () => void): () => void {
    let handle: IdleHandle | null = null;
    return () => {
      if (handle !== null) cancelIdle(handle);
      handle = scheduleIdleAfterQuiet(() => {
        handle = null;
        cb();
      }, 200);
    };
  }

  it('coalesces a typing burst into one run after the pause, even when idle frames are plentiful', () => {
    stubEagerIdle();
    const run = vi.fn();
    const keystroke = typer(run);
    // 10 keys, 120ms apart — every gap has idle time, none is a 200ms pause.
    for (let i = 0; i < 10; i++) {
      keystroke();
      vi.advanceTimersByTime(120);
    }
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100); // 220ms since the last key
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

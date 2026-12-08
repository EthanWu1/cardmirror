/**
 * Home outline preview loading: waits before reading, aborts the read for a
 * row the user has moved past, never shows a late answer for an old row,
 * and caches per file version.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { OutlineEntry } from '../../src/editor/home-outline.js';
import { OutlinePreview, type PreviewTarget } from '../../src/editor/home-preview.js';

const A: PreviewTarget = { path: 'C:\\a.docx', stamp: 1 };
const B: PreviewTarget = { path: 'C:\\b.docx', stamp: 1 };
const outline = (t: string): OutlineEntry[] => [{ level: 1, text: t }];

describe('OutlinePreview', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('reads only after the delay, so a quick sweep reads nothing', async () => {
    const load = vi.fn(async (p: string) => outline(p));
    const shown: Array<string | null> = [];
    const preview = new OutlinePreview(load, (t, o) => shown.push(t && o ? o[0]!.text : null), 100);
    preview.request(A);
    vi.advanceTimersByTime(50);
    preview.request(B);
    vi.advanceTimersByTime(50);
    expect(load).not.toHaveBeenCalled();
    vi.advanceTimersByTime(50);
    expect(load).toHaveBeenCalledTimes(1);
    expect(load.mock.calls[0]![0]).toBe(B.path);
    await vi.runAllTimersAsync();
    expect(shown.at(-1)).toBe(B.path);
  });

  it('aborts the read for a row moved past and drops its late answer', async () => {
    const resolvers = new Map<string, (o: OutlineEntry[]) => void>();
    const signals = new Map<string, AbortSignal>();
    const load = vi.fn(
      (p: string, signal: AbortSignal) =>
        new Promise<OutlineEntry[] | null>((resolve) => {
          resolvers.set(p, resolve);
          signals.set(p, signal);
        }),
    );
    const onChange = vi.fn();
    const preview = new OutlinePreview(load, onChange, 10);
    preview.request(A);
    vi.advanceTimersByTime(10);
    preview.request(B);
    expect(signals.get(A.path)!.aborted).toBe(true);
    vi.advanceTimersByTime(10);
    resolvers.get(A.path)!(outline('late A'));
    resolvers.get(B.path)!(outline('B'));
    await vi.runAllTimersAsync();
    const shownTexts = onChange.mock.calls.filter(([, o]) => o).map(([, o]) => o[0].text);
    expect(shownTexts).toEqual(['B']);
  });

  it('cancel aborts the read and clears; nothing shows afterwards', async () => {
    let signal: AbortSignal | null = null;
    let resolve: (o: OutlineEntry[]) => void = () => {};
    const load = vi.fn((_p: string, s: AbortSignal) => {
      signal = s;
      return new Promise<OutlineEntry[] | null>((r) => (resolve = r));
    });
    const onChange = vi.fn();
    const preview = new OutlinePreview(load, onChange, 0);
    preview.request(A);
    vi.advanceTimersByTime(0);
    preview.cancel();
    expect(signal!.aborted).toBe(true);
    expect(onChange).toHaveBeenLastCalledWith(null, null);
    resolve(outline('A'));
    await vi.runAllTimersAsync();
    expect(onChange).toHaveBeenLastCalledWith(null, null);
  });

  it('caches per file version and treats a failed read as no outline', async () => {
    const load = vi
      .fn<(p: string, s: AbortSignal) => Promise<OutlineEntry[] | null>>()
      .mockResolvedValueOnce(outline('v1'))
      .mockRejectedValueOnce(new Error('gone'))
      .mockResolvedValueOnce(outline('v2'));
    const onChange = vi.fn();
    const preview = new OutlinePreview(load, onChange, 0);
    preview.request(A);
    await vi.runAllTimersAsync();
    preview.request(B); // fails
    await vi.runAllTimersAsync();
    expect(onChange).toHaveBeenLastCalledWith(B, null);
    preview.request(A); // cached: shown at once, no read
    expect(onChange).toHaveBeenLastCalledWith(A, outline('v1'));
    expect(load).toHaveBeenCalledTimes(2);
    preview.request({ ...A, stamp: 2 }); // reopened since: read again
    await vi.runAllTimersAsync();
    expect(load).toHaveBeenCalledTimes(3);
    expect(onChange).toHaveBeenLastCalledWith({ ...A, stamp: 2 }, outline('v2'));
  });

  it('a failed or timed-out read (null) is tried again; an empty outline is kept', async () => {
    const load = vi
      .fn<(p: string, s: AbortSignal) => Promise<OutlineEntry[] | null>>()
      .mockResolvedValueOnce(null) // A: failed
      .mockResolvedValueOnce([]) // B: no headings
      .mockResolvedValueOnce(outline('later')); // A again
    const preview = new OutlinePreview(load, vi.fn(), 0);
    preview.request(A);
    await vi.runAllTimersAsync();
    preview.request(B);
    await vi.runAllTimersAsync();
    preview.request(A);
    await vi.runAllTimersAsync();
    expect(load).toHaveBeenCalledTimes(3); // A again; B got []
    preview.request(B);
    preview.request(A);
    expect(load).toHaveBeenCalledTimes(3); // both cached now
  });
});

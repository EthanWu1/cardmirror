/**
 * ThumbnailStore: the home cards' previews are cached per file version
 * (path + mtime + size), a new batch or cancel aborts the old one and drops
 * its answers, a failed read is not cached, and at most `concurrency` files
 * are read at once.
 */

import { describe, it, expect, vi } from 'vitest';
import { ThumbnailStore, type FileStamp, type PreviewSource } from '../../src/editor/home-preview.js';
import type { FilePreview } from '../../src/editor/home-thumbnail.js';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
};

const doc = (text: string): FilePreview => ({ kind: 'doc', blocks: [{ kind: 'tag', runs: [{ text }] }] });

function source(stamps: Map<string, FileStamp | null> = new Map()) {
  const stat = vi.fn(async (path: string) => (stamps.has(path) ? stamps.get(path)! : { mtimeMs: 1, size: 1 }));
  const load = vi.fn(async (path: string, _stamp: FileStamp, _signal: AbortSignal): Promise<FilePreview | null> => doc(path));
  return { stat, load, src: { stat, load } as PreviewSource };
}

describe('ThumbnailStore', () => {
  it('reports each file once, and caches per path + mtime + size', async () => {
    const stamps = new Map<string, FileStamp | null>();
    const { load, src } = source(stamps);
    const store = new ThumbnailStore(src);
    const got: Array<[string, FilePreview | null]> = [];
    store.load(['a', 'b'], (p, v) => got.push([p, v]));
    await flush();
    expect(got.map(([p]) => p).sort()).toEqual(['a', 'b']);
    expect(load).toHaveBeenCalledTimes(2);
    expect(store.peek('a')).toEqual(doc('a'));

    // Same version: answered from the cache, nothing read.
    got.length = 0;
    store.load(['a', 'b'], (p, v) => got.push([p, v]));
    await flush();
    expect(load).toHaveBeenCalledTimes(2);
    expect(got).toHaveLength(2);

    // A new mtime or a new size is a new version.
    stamps.set('a', { mtimeMs: 2, size: 1 });
    stamps.set('b', { mtimeMs: 1, size: 2 });
    store.load(['a', 'b'], () => {});
    await flush();
    expect(load).toHaveBeenCalledTimes(4);
  });

  it('a missing file reports null, is not read, and drops its old picture', async () => {
    const stamps = new Map<string, FileStamp | null>();
    const { load, src } = source(stamps);
    const store = new ThumbnailStore(src);
    store.load(['a'], () => {});
    await flush();
    expect(store.peek('a')).toBeDefined();
    stamps.set('a', null);
    const got: Array<FilePreview | null> = [];
    store.load(['a'], (_p, v) => got.push(v));
    await flush();
    expect(got).toEqual([null]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(store.peek('a')).toBeUndefined();
  });

  it('a failed read (null or a throw) is not cached and is tried again; none is kept', async () => {
    const { load, src } = source();
    load.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('locked')).mockResolvedValueOnce({ kind: 'none' });
    const store = new ThumbnailStore(src, 1);
    const got: Array<FilePreview | null> = [];
    store.load(['a'], (_p, v) => got.push(v));
    await flush();
    store.load(['a'], (_p, v) => got.push(v));
    await flush();
    store.load(['a'], (_p, v) => got.push(v));
    await flush();
    store.load(['a'], (_p, v) => got.push(v));
    await flush();
    expect(got).toEqual([null, null, { kind: 'none' }, { kind: 'none' }]);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('a new batch aborts the old one and drops its late answers', async () => {
    const { load, src } = source();
    const releases: Array<() => void> = [];
    const signals: AbortSignal[] = [];
    load.mockImplementation((path: string, _s: FileStamp, signal: AbortSignal) => {
      signals.push(signal);
      return new Promise((r) => releases.push(() => r(doc(path))));
    });
    const store = new ThumbnailStore(src);
    const first: string[] = [];
    store.load(['a'], (p) => first.push(p));
    await flush();
    const second: string[] = [];
    store.load(['b'], (p) => second.push(p));
    expect(signals[0]!.aborted).toBe(true);
    await flush();
    releases.forEach((r) => r());
    await flush();
    expect(first).toEqual([]);
    expect(second).toEqual(['b']);
    // The aborted answer was not cached either.
    expect(store.peek('a')).toBeUndefined();
  });

  it('cancel stops everything; nothing is reported afterwards', async () => {
    const { src } = source();
    const store = new ThumbnailStore(src);
    const got: string[] = [];
    store.load(['a', 'b', 'c'], (p) => got.push(p));
    expect(store.busy()).toBe(true);
    store.cancel();
    expect(store.busy()).toBe(false);
    await flush();
    expect(got).toEqual([]);
  });

  it('a listener that throws does not stall the rest of the batch', async () => {
    const { src } = source();
    const store = new ThumbnailStore(src, 1);
    const got: string[] = [];
    const onUnhandled = vi.fn();
    process.on('unhandledRejection', onUnhandled);
    store.load(['a', 'b'], (p) => {
      got.push(p);
      if (p === 'a') throw new Error('paint failed');
    });
    await flush();
    process.off('unhandledRejection', onUnhandled);
    expect(got).toEqual(['a', 'b']);
    expect(store.busy()).toBe(false);
  });

  it('reads at most `concurrency` files at once', async () => {
    const { load, src } = source();
    let running = 0;
    let most = 0;
    load.mockImplementation(async (path: string) => {
      running++;
      most = Math.max(most, running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
      return doc(path);
    });
    const store = new ThumbnailStore(src, 2);
    const got: string[] = [];
    store.load(['a', 'b', 'c', 'd', 'e'], (p) => got.push(p));
    await new Promise((r) => setTimeout(r, 80));
    expect(got).toHaveLength(5);
    expect(most).toBe(2);
  });
});

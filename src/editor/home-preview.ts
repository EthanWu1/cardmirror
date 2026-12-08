/**
 * Loads the outline preview for the recent file under the pointer (or the
 * keyboard) on the home screen, lazily and without ever blocking:
 *
 *   - a request waits `delayMs` first, so sweeping the pointer down the list
 *     reads nothing;
 *   - a newer request (or `cancel`) aborts the one in flight, and a late
 *     answer for an old file is dropped, never shown;
 *   - answers are cached per file version (path + last-opened time), so
 *     going back to a row shows its outline at once.
 */

import type { OutlineEntry } from './home-outline.js';

/** Resolves the file's headings ([] when it has none), or null when it could
 *  not be read this time (not cached; a rejection counts as null). */
export type OutlineLoader = (path: string, signal: AbortSignal) => Promise<OutlineEntry[] | null>;

export interface PreviewTarget {
  /** Absolute path to read. */
  path: string;
  /** Changes when the file was opened (and maybe saved) again. */
  stamp: number;
  /** Display name (not part of the cache key). */
  name?: string;
}

/** Called with the outline to show, or null to show none. */
export type PreviewListener = (target: PreviewTarget | null, outline: OutlineEntry[] | null) => void;

const CACHE_MAX = 24;

export class OutlinePreview {
  private cache = new Map<string, OutlineEntry[]>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inflight: AbortController | null = null;
  private currentKey: string | null = null;

  constructor(
    private readonly load: OutlineLoader,
    private readonly onChange: PreviewListener,
    private readonly delayMs = 160,
  ) {}

  /** Show the outline of `target` (null: show none). */
  request(target: PreviewTarget | null): void {
    const key = target ? keyOf(target) : null;
    if (key === this.currentKey) return;
    this.stop();
    this.currentKey = key;
    if (!target || key === null) {
      this.onChange(null, null);
      return;
    }
    if (this.cache.has(key)) {
      this.onChange(target, this.cache.get(key) ?? null);
      return;
    }
    // Nothing for the new file yet: clear the old one rather than leave the
    // wrong outline beside the row.
    this.onChange(null, null);
    this.timer = setTimeout(() => {
      this.timer = null;
      const ctrl = new AbortController();
      this.inflight = ctrl;
      let result: Promise<OutlineEntry[] | null>;
      try {
        result = this.load(target.path, ctrl.signal);
      } catch {
        result = Promise.resolve(null);
      }
      void result
        .catch(() => null)
        .then((outline) => {
          if (ctrl.signal.aborted || this.currentKey !== key) return;
          this.inflight = null;
          // Only a real answer is kept ([] included). null is a failed or
          // timed-out read (a busy disk, a locked file): try again next time.
          if (outline) this.remember(key, outline);
          this.onChange(target, outline);
        });
    }, this.delayMs);
  }

  /** Abort any pending or running read and show nothing. */
  cancel(): void {
    this.stop();
    if (this.currentKey !== null) {
      this.currentKey = null;
      this.onChange(null, null);
    }
  }

  private stop(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.inflight?.abort();
    this.inflight = null;
  }

  private remember(key: string, outline: OutlineEntry[]): void {
    this.cache.delete(key);
    this.cache.set(key, outline);
    while (this.cache.size > CACHE_MAX) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }
}

function keyOf(t: PreviewTarget): string {
  return `${t.path}\n${t.stamp}`;
}

/**
 * Loads the previews for the home screen's cards (the most recent files),
 * lazily and without ever blocking:
 *
 *   - each file is stat'ed first; its preview is cached per file version
 *     (path + mtime + size), so showing home again reads nothing unless a
 *     file changed on disk;
 *   - at most `concurrency` files are read at once;
 *   - a new batch (or `cancel`) aborts the one in flight, and its late
 *     answers are dropped, never shown;
 *   - `peek` gives the last preview of a path whatever its version, so the
 *     cards can paint at once and be corrected when the stat answers.
 */

import type { FilePreview } from './home-thumbnail.js';

export interface FileStamp {
  mtimeMs: number;
  size: number;
}

export interface PreviewSource {
  /** The file's version, or null when it is missing / unreadable. */
  stat(path: string): Promise<FileStamp | null>;
  /** Read and extract the preview. null: the read failed this time (not
   *  cached, tried again on the next batch). `{ kind: 'none' }` is a real
   *  answer (a file with nothing to draw) and is cached. */
  load(path: string, stamp: FileStamp, signal: AbortSignal): Promise<FilePreview | null>;
}

/** Called once per path of a batch: the preview, or null for a missing or
 *  unreadable file (draw a quiet placeholder). */
export type PreviewResult = (path: string, preview: FilePreview | null) => void;

const CACHE_MAX = 24;

export class ThumbnailStore {
  private cache = new Map<string, { version: string; preview: FilePreview }>();
  private batch: AbortController | null = null;

  constructor(
    private readonly source: PreviewSource,
    private readonly concurrency = 2,
  ) {}

  /** The last preview read for `path` (any version), if any. */
  peek(path: string): FilePreview | undefined {
    return this.cache.get(path)?.preview;
  }

  /** Load previews for `paths` in order, reporting each through
   *  `onResult`. Cancels the previous batch. */
  load(paths: readonly string[], onResult: PreviewResult): void {
    this.cancel();
    const ctrl = new AbortController();
    this.batch = ctrl;
    const queue = [...new Set(paths)];
    let running = 0;
    const pump = (): void => {
      while (running < this.concurrency && queue.length > 0 && !ctrl.signal.aborted) {
        const path = queue.shift()!;
        running++;
        void this.one(path, ctrl.signal).then((preview) => {
          running--;
          if (ctrl.signal.aborted) return;
          try {
            onResult(path, preview);
          } catch {
            // A card that failed to paint keeps its skeleton; the rest of
            // the batch still loads.
          }
          pump();
        });
      }
      if (running === 0 && queue.length === 0 && this.batch === ctrl) this.batch = null;
    };
    pump();
  }

  /** Abort the batch in flight; none of its answers will be reported. */
  cancel(): void {
    this.batch?.abort();
    this.batch = null;
  }

  /** True while a batch is still reading. */
  busy(): boolean {
    return this.batch !== null;
  }

  private async one(path: string, signal: AbortSignal): Promise<FilePreview | null> {
    let stamp: FileStamp | null;
    try {
      stamp = await this.source.stat(path);
    } catch {
      stamp = null;
    }
    if (signal.aborted) return null;
    if (!stamp) {
      // Gone (moved, deleted, a drive not mounted): forget the old picture.
      this.cache.delete(path);
      return null;
    }
    const version = `${stamp.mtimeMs}:${stamp.size}`;
    const hit = this.cache.get(path);
    if (hit && hit.version === version) {
      this.cache.delete(path);
      this.cache.set(path, hit);
      return hit.preview;
    }
    let preview: FilePreview | null;
    try {
      preview = await this.source.load(path, stamp, signal);
    } catch {
      preview = null;
    }
    if (signal.aborted) return null;
    if (preview) this.remember(path, version, preview);
    // A failed read keeps showing the last good picture, if there is one.
    return preview ?? hit?.preview ?? null;
  }

  private remember(path: string, version: string, preview: FilePreview): void {
    this.cache.delete(path);
    this.cache.set(path, { version, preview });
    while (this.cache.size > CACHE_MAX) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }
}

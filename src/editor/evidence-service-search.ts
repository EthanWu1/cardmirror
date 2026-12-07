/**
 * Search Evidence's live query loop against the desktop evidence index
 * service: what the palette calls on every keystroke.
 *
 *   - Keystrokes are coalesced to at most one query per animation frame
 *     (the latest text wins; nothing is sent for text already superseded).
 *   - Every query carries a fresh qid; a reply for anything but the latest
 *     qid is dropped, so results never arrive out of order. The service
 *     itself cancels a running older query when a newer qid lands.
 *   - Only the displayed page lives here: the first page comes with the
 *     reply, further pages are fetched on demand ("show more").
 */

import type { EvidenceIndexClient } from './evidence-search-client.js';
import type {
  EvidenceHit,
  EvidenceIndexStatus,
  EvidenceQueryResult,
} from './evidence-index-protocol.js';

export interface EvidenceServiceResults {
  query: string;
  qid: number;
  hits: EvidenceHit[];
  total: number;
  status: EvidenceIndexStatus;
  /** Re-run caused by an index change, not by typing. */
  background: boolean;
  tookMs: number;
}

export interface EvidenceServiceSearchHooks {
  onResults(results: EvidenceServiceResults): void;
  /** The service failed (died, timed out): the caller falls back. */
  onError(err: unknown): void;
  onStatus?(status: EvidenceIndexStatus): void;
  /** The index changed; the caller usually calls `rerun()`. */
  onIndexChanged?(): void;
}

/** One frame (or a 16 ms timer where rAF is missing, e.g. tests). */
type FrameScheduler = (cb: () => void) => () => void;

const defaultFrame: FrameScheduler = (cb) => {
  if (typeof requestAnimationFrame === 'function') {
    const id = requestAnimationFrame(() => cb());
    return () => cancelAnimationFrame(id);
  }
  const t = setTimeout(cb, 16);
  return () => clearTimeout(t);
};

/** qids increase across every controller in this window (they share one
 *  service session per window). */
let qidCounter = 0;

export class EvidenceServiceSearch {
  private pending: { query: string; background: boolean } | null = null;
  private cancelFrame: (() => void) | null = null;
  private latestQid = 0;
  private lastQuery: string | null = null;
  private resultQid = 0;
  private limit = 50;
  private disposed = false;
  private readonly unsubs: Array<() => void> = [];

  constructor(
    private readonly client: EvidenceIndexClient,
    private readonly hooks: EvidenceServiceSearchHooks,
    private readonly frame: FrameScheduler = defaultFrame,
  ) {
    this.unsubs.push(client.onChanged(() => this.hooks.onIndexChanged?.()));
    if (hooks.onStatus) this.unsubs.push(client.onStatus((s) => this.hooks.onStatus?.(s)));
  }

  /** Ask for `query`, sent on the next frame (repeat calls within a frame
   *  collapse to the last). `limit` = rows in the first page. */
  request(query: string, background = false, limit = 50): void {
    if (this.disposed) return;
    // A user keystroke outranks a pending background re-run.
    const bg = background && (this.pending?.background ?? true);
    this.pending = { query, background: bg };
    this.limit = limit;
    if (this.cancelFrame) return;
    this.cancelFrame = this.frame(() => {
      this.cancelFrame = null;
      this.flush();
    });
  }

  /** Re-run the last query (index changed); keeps the shown rows until
   *  the reply replaces them. */
  rerun(): void {
    if (this.lastQuery !== null) this.request(this.lastQuery, true, this.limit);
  }

  private flush(): void {
    const next = this.pending;
    this.pending = null;
    if (!next || this.disposed) return;
    const qid = ++qidCounter;
    this.latestQid = qid;
    this.lastQuery = next.query;
    this.client
      .query({ qid, query: next.query, limit: this.limit })
      .then((res: EvidenceQueryResult) => {
        if (this.disposed || qid !== this.latestQid || res.cancelled) return;
        this.resultQid = qid;
        this.hooks.onResults({
          query: next.query,
          qid,
          hits: res.hits,
          total: res.total,
          status: res.status,
          background: next.background,
          tookMs: res.tookMs,
        });
      })
      .catch((err: unknown) => {
        if (this.disposed || qid !== this.latestQid) return;
        this.hooks.onError(err);
      });
  }

  /** Rows [offset, offset + limit) of the CURRENT result; null when it is
   *  gone (a newer query, or the service dropped it) — re-run instead. */
  async more(offset: number, limit: number): Promise<EvidenceHit[] | null> {
    const qid = this.resultQid;
    if (!qid || this.disposed) return null;
    try {
      const res = await this.client.page({ qid, offset, limit });
      if (this.disposed || qid !== this.resultQid || res.cancelled) return null;
      return res.hits;
    } catch {
      return null;
    }
  }

  /** Stop: drop any pending frame, cancel the service-side query and its
   *  cached result, and ignore every reply still in flight. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelFrame?.();
    this.cancelFrame = null;
    this.pending = null;
    if (this.latestQid) this.client.cancel(this.latestQid);
    for (const u of this.unsubs) u();
  }
}

/**
 * Search Evidence's live query loop against the desktop evidence index
 * service: what the palette calls on every keystroke.
 *
 *   - At most ONE query is in flight. Keystrokes while it runs collapse
 *     into the next query (the latest text wins), sent the moment the
 *     reply lands. The old loop sent a query every frame and let each one
 *     cancel the last, so on a large library (40-300 ms a query) a person
 *     typing at speed saw nothing at all until they stopped. Now every
 *     reply is shown — one that a newer text is already waiting behind is
 *     marked `interim` — so the list keeps up with typing.
 *   - The first query of a burst goes out on the next animation frame
 *     (repeat calls within a frame collapse to the last).
 *   - Every query carries a fresh qid; a reply for anything but the query
 *     in flight (or one sent before `clear`) is dropped.
 *   - Keyword hits come first; when the service says a Meaning-search
 *     refinement may follow (`semanticPending`), it is fetched with `fuse`
 *     and shown as a background update — unless the text moved on.
 *   - Only the displayed page lives here: further pages are fetched on
 *     demand ("show more").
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
  /** Re-run caused by an index change (or a Meaning-search refinement),
   *  not by typing: keep the selection. */
  background: boolean;
  /** A newer text is already queued behind this reply: show it, but it is
   *  not the answer for what is in the box now. */
  interim: boolean;
  /** Keyword + Meaning-search fusion of the query's first page. */
  fused: boolean;
  tookMs: number;
}

export interface EvidenceServiceSearchHooks {
  onResults(results: EvidenceServiceResults): void;
  /** The service failed (died, timed out): the caller reconnects or falls back. */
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
  private inFlight: { qid: number; gen: number } | null = null;
  private cancelFrame: (() => void) | null = null;
  /** qid of the last query sent. */
  private latestQid = 0;
  private lastQuery: string | null = null;
  private resultQid = 0;
  private limit = 50;
  /** Bumped by `clear`: replies to anything sent before are dropped. */
  private gen = 0;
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

  /** Ask for `query`: sent on the next frame, or — while a query is in
   *  flight — as soon as its reply lands (repeat calls collapse to the
   *  last). `limit` = rows in the first page. */
  request(query: string, background = false, limit = 50): void {
    if (this.disposed) return;
    // A user keystroke outranks a pending background re-run.
    const bg = background && (this.pending?.background ?? true);
    this.pending = { query, background: bg };
    this.limit = limit;
    if (this.inFlight || this.cancelFrame) return;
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

  /** The box no longer holds a query (cleared, or too short): drop what is
   *  queued and ignore whatever is still in flight. */
  clear(): void {
    if (this.disposed) return;
    this.gen++;
    this.pending = null;
    this.cancelFrame?.();
    this.cancelFrame = null;
    this.lastQuery = null;
    this.resultQid = 0;
    if (this.inFlight) this.client.cancel(this.inFlight.qid);
  }

  /** Is a query in flight? (Tests.) */
  get busy(): boolean {
    return this.inFlight !== null;
  }

  private flush(): void {
    const next = this.pending;
    if (!next || this.disposed || this.inFlight) return;
    this.pending = null;
    const qid = ++qidCounter;
    const gen = this.gen;
    this.inFlight = { qid, gen };
    this.latestQid = qid;
    this.lastQuery = next.query;
    const limit = this.limit;
    this.client
      .query({ qid, query: next.query, limit })
      .then((res: EvidenceQueryResult) => {
        if (this.inFlight?.qid === qid) this.inFlight = null;
        if (this.disposed || gen !== this.gen || res.cancelled) {
          this.flush();
          return;
        }
        this.resultQid = qid;
        const interim = this.pending !== null;
        const keyword: EvidenceServiceResults = {
          query: next.query,
          qid,
          hits: res.hits,
          total: res.total,
          status: res.status,
          background: next.background,
          interim,
          fused: false,
          tookMs: res.tookMs,
        };
        // A background re-run of the text already on screen (the index
        // changed) that Meaning search will refine: show only the final,
        // fused order, or the list would flip keyword -> fused every re-run.
        if (next.background && !interim && res.semanticPending && this.client.fuse) {
          this.fetchFused(qid, gen, next.query, limit, keyword);
          return;
        }
        this.hooks.onResults(keyword);
        if (this.pending) this.flush();
        else if (res.semanticPending) this.fetchFused(qid, gen, next.query, limit);
      })
      .catch((err: unknown) => {
        if (this.inFlight?.qid === qid) this.inFlight = null;
        if (this.disposed || gen !== this.gen) {
          this.flush();
          return;
        }
        this.pending = null;
        this.hooks.onError(err);
      });
  }

  /** The Meaning-search refinement of query `qid`, shown only if nothing
   *  newer was asked meanwhile. A failure just keeps the keyword page —
   *  or shows `heldBack`, the keyword page a background re-run withheld. */
  private fetchFused(qid: number, gen: number, query: string, limit: number, heldBack?: EvidenceServiceResults): void {
    if (!this.client.fuse) return;
    const stale = (): boolean =>
      this.disposed || gen !== this.gen || qid !== this.latestQid || this.inFlight !== null || this.pending !== null;
    const fallback = (): void => {
      if (heldBack && !stale()) this.hooks.onResults(heldBack);
    };
    this.client
      .fuse({ qid, limit })
      .then((res) => {
        if (stale()) return;
        if (res.cancelled || !res.fused) {
          fallback();
          return;
        }
        this.resultQid = qid;
        this.hooks.onResults({
          query,
          qid,
          hits: res.hits,
          total: res.total,
          status: res.status,
          background: true,
          interim: false,
          fused: true,
          tookMs: res.tookMs,
        });
      })
      .catch(() => {
        // An older service without `fuse`, or a dropped refinement.
        fallback();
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

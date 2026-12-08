/**
 * Meaning search engine — lives in the evidence index service next to the
 * keyword core (core.ts), which owns it through the SemanticHook below.
 *
 * Lifecycle (configure({ enabled })):
 *   off -> downloading (the pinned model, verified) -> loading (model +
 *   vector store) -> indexing (background embedding) -> ready.
 *   Any failure -> error; queries then simply stay keyword-only. Turning
 *   it off stops everything; the model and vectors stay on disk.
 *
 * Indexing: every live card (cards.ts) needs the vector of its text's
 * content key; vectors already in the store are reused, the rest are
 * embedded in small, throttled background batches (paused around
 * queries) and appended to the store, so progress survives a restart.
 *
 * Queries: the query text is embedded at high priority, the search
 * worker returns the best slots above the threshold, and each slot maps
 * back to every live card using that text.
 */

import * as os from 'node:os';
import * as path from 'node:path';
import * as fsp from 'node:fs/promises';
import type { Segment } from '../segment.js';
import { cardText, segmentCards, type SegCards } from './cards.js';
import { ensureModel, type FetchLike } from './download.js';
import { DEFAULT_SEMANTIC_MODEL, modelKey, type SemanticModelSpec } from './model-spec.js';
import { VectorStore } from './vector-store.js';
import type { EmbedHandle, Searcher } from './workers.js';
import type { SemHit } from './hybrid.js';
import {
  EMBED_MAX_CHARS,
  EMBED_MAX_TEXTS,
  type EvidenceEmbedParams,
  type EvidenceEmbedResult,
  type SemanticStatus,
} from '../../../../../src/editor/evidence-index-protocol.js';

/** Cosine floor for a semantic hit (all-MiniLM-L6-v2). Tuned on
 *  tests/desktop/fixtures/semantic-threshold.json: paraphrased cards
 *  scored 0.40–0.65, cards on other topics -0.02–0.39 (the top one an
 *  adjacent "extinction" argument). Precision over recall: a meaning
 *  match the user did not want costs more than one they never saw. */
export const DEFAULT_MIN_SCORE = 0.4;
/** Distinct card texts asked of the search worker per query. */
export const DEFAULT_TOP_K = 100;
/** Card rows returned per query (duplicates of one text across files). */
const MAX_HIT_ROWS = 300;

export interface SemanticHook {
  /** The segments or tombstones changed. */
  invalidate(): void;
  /** Semantic hits for `query`, or null (not ready / not worth it / failed). */
  search(query: string, aborted: () => boolean): Promise<SemHit[] | null>;
  /** Would `search` try this query now (engine up, query worth it)? The
   *  core tells the client a refinement may follow only when it would.
   *  Absent: assume yes. */
  wants?(query: string): boolean;
  /** Vectors of short texts (Flow argument recognition), or null while
   *  the model is not up. See EvidenceEmbedParams. */
  embed?(params: EvidenceEmbedParams): Promise<EvidenceEmbedResult | null>;
  status(): SemanticStatus;
  configure(cfg: { enabled: boolean }): Promise<SemanticStatus>;
  /** Resolves when nothing is downloading, loading or waiting to embed. */
  idle(): Promise<void>;
  close(): Promise<void>;
}

export interface SemanticEngineOptions {
  dataDir: string;
  spec?: SemanticModelSpec;
  getSegments(): readonly Segment[];
  /** Status changed (progress, state). */
  onStatus(): void;
  /** Results may differ now (new vectors, ready). */
  onChanged(): void;
  /** False when this build / install cannot run it (Lite, no runtime). */
  available: boolean;
  /** Absent: the model must already be installed. */
  fetch?: FetchLike;
  /** Start the model in `modelDir` (the embed worker in the service). */
  startEmbedder(
    modelDir: string,
    spec: SemanticModelSpec,
    onDead: (err: Error) => void,
  ): Promise<EmbedHandle>;
  startSearcher(): Searcher;
  yieldNow(): Promise<void>;
  /** Background pacing. */
  batch?: number;
  /** Rest after each batch = its run time × restRatio (min 20 ms). */
  restRatio?: number;
  /** Background work waits this long after the last query. */
  quietAfterQueryMs?: number;
  minScore?: number;
  topK?: number;
  /** Rewrite the vector file once at load when this share is garbage. */
  compactGarbageRatio?: number;
}

type State = SemanticStatus['state'];

export function wantsSemantic(query: string): boolean {
  const q = query.trim();
  return q.length >= 4 && /\p{L}/u.test(q);
}

export function defaultEmbedThreads(): number {
  return os.cpus().length >= 6 ? 2 : 1;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function createSemanticEngine(opts: SemanticEngineOptions): SemanticHook {
  const spec = opts.spec ?? DEFAULT_SEMANTIC_MODEL;
  const batchSize = Math.max(1, opts.batch ?? 16);
  const restRatio = opts.restRatio ?? 1;
  const quietMs = opts.quietAfterQueryMs ?? 1500;
  const minScore = opts.minScore ?? DEFAULT_MIN_SCORE;
  const k = opts.topK ?? DEFAULT_TOP_K;
  const garbageRatio = opts.compactGarbageRatio ?? 0.5;
  const storeDir = path.join(opts.dataDir, 'evidence-index', 'semantic', modelKey(spec));

  let enabled = false;
  let state: State = opts.available ? 'off' : 'unavailable';
  let error: string | undefined;
  let downloadPct = 0;
  let run = 0; // bumps on every (re)start / stop: stale async work bails
  let abort: AbortController | null = null;
  let embedder: EmbedHandle | null = null;
  let searcher: Searcher | null = null;
  let store: VectorStore | null = null;
  let compactedOnce = false;

  // Card bookkeeping (rebuilt by refresh()).
  let dirty = true;
  let cardSeg: Segment[] = [];
  let cardRow = new Uint32Array(0);
  let cardFile = new Uint32Array(0);
  let cardSlot = new Int32Array(0);
  /** slot -> first card index (-1), and card -> next card of the same slot. */
  let slotHead = new Int32Array(0);
  let cardNext = new Int32Array(0);
  /** Missing vectors: content key -> card indices waiting for it. */
  let missing = new Map<string, number[]>();
  let embedded = 0;
  let liveCards = 0;
  let lastQueryAt = 0;
  let sinceChanged = 0;
  let wake: (() => void) | null = null;
  const idleWaiters: Array<() => void> = [];
  /** The run whose index loop is active (0 = none). */
  let loopRun = 0;
  /** Bumps whenever slot numbers or the card tables change: a search that
   *  started under an older generation is discarded. */
  let generation = 0;
  /** Compaction is renumbering slots: no semantic answers meanwhile. */
  let remapping = false;
  /** configure() calls run one after another (no overlapping start/stop). */
  let lifecycle: Promise<void> = Promise.resolve();
  const queryCache = new Map<string, Float32Array>();

  function setState(s: State, err?: string): void {
    state = s;
    error = err;
    opts.onStatus();
    checkIdle();
  }

  function isIdle(): boolean {
    if (state === 'downloading' || state === 'loading') return false;
    return !(embedder && (dirty || missing.size > 0));
  }

  function checkIdle(): void {
    if (!isIdle()) return;
    while (idleWaiters.length) idleWaiters.shift()!();
  }

  function status(): SemanticStatus {
    return {
      state,
      enabled,
      downloadPct,
      embedded,
      cards: liveCards,
      indexPct: liveCards > 0 ? Math.floor((embedded / liveCards) * 100) : state === 'ready' ? 100 : 0,
      modelMB: Math.round((spec.model.bytes + spec.vocab.bytes) / 1e6),
      ...(error ? { error } : {}),
    };
  }

  // ── card bookkeeping ─────────────────────────────────────────────────

  async function refresh(myRun: number): Promise<void> {
    dirty = false;
    const segs = opts.getSegments();
    const lists: Array<{ seg: Segment; cards: SegCards }> = [];
    for (const seg of segs) {
      const cards = await segmentCards(seg, opts.yieldNow);
      if (myRun !== run) return;
      lists.push({ seg, cards });
    }
    const st = store!;
    let n = 0;
    for (const { seg, cards } of lists) {
      for (let i = 0; i < cards.rows.length; i++) if (!seg.dead[cards.files[i]!]) n++;
    }
    const segArr: Segment[] = new Array(n);
    const rows = new Uint32Array(n);
    const files = new Uint32Array(n);
    const slots = new Int32Array(n);
    const keys: string[] = new Array(n);
    let c = 0;
    for (const { seg, cards } of lists) {
      for (let i = 0; i < cards.rows.length; i++) {
        const fi = cards.files[i]!;
        if (seg.dead[fi]) continue;
        segArr[c] = seg;
        rows[c] = cards.rows[i]!;
        files[c] = fi;
        keys[c] = cards.keys[i]!;
        slots[c] = st.get(cards.keys[i]!);
        c++;
      }
    }
    // Once per load: drop vectors no live card uses when they dominate.
    if (!compactedOnce) {
      compactedOnce = true;
      const used = new Uint8Array(st.size);
      let liveSlots = 0;
      for (let i = 0; i < n; i++) {
        const s = slots[i]!;
        if (s >= 0 && !used[s]) {
          used[s] = 1;
          liveSlots++;
        }
      }
      if (st.size > 1000 && st.size - liveSlots > st.size * garbageRatio) {
        remapping = true;
        generation++;
        let map: Int32Array;
        try {
          map = await st.compact((s) => used[s] === 1);
        } finally {
          remapping = false;
        }
        if (myRun !== run) {
          dirty = true;
          return;
        }
        for (let i = 0; i < n; i++) if (slots[i]! >= 0) slots[i] = map[slots[i]!]!;
      }
    }
    cardSeg = segArr;
    cardRow = rows;
    cardFile = files;
    cardSlot = slots;
    cardNext = new Int32Array(n).fill(-1);
    slotHead = new Int32Array(Math.max(st.size, 1)).fill(-1);
    missing = new Map();
    embedded = 0;
    const live = new Uint8Array(st.arena.live.length);
    for (let i = 0; i < n; i++) {
      const s = slots[i]!;
      if (s >= 0) {
        link(i, s);
        live[s] = 1;
        embedded++;
      } else {
        const waiting = missing.get(keys[i]!);
        if (waiting) waiting.push(i);
        else missing.set(keys[i]!, [i]);
      }
    }
    st.arena.live.set(live);
    liveCards = n;
    generation++;
    opts.onStatus();
  }

  function link(card: number, slot: number): void {
    if (slot >= slotHead.length) {
      const grown = new Int32Array(Math.max(slot + 1, slotHead.length * 2)).fill(-1);
      grown.set(slotHead);
      slotHead = grown;
    }
    cardNext[card] = slotHead[slot]!;
    slotHead[slot] = card;
  }

  // ── background embedding ─────────────────────────────────────────────

  /** Run the loop for `myRun`; any throw stops Meaning search (error
   *  state), never the service. An older run's loop may still be winding
   *  down (asleep, or mid-embed): it exits at its next check. */
  function startLoop(myRun: number): void {
    indexLoop(myRun).catch(async (err: unknown) => {
      if (myRun !== run) return;
      run++;
      await shutdownWorkers();
      setState('error', `Meaning index stopped: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  async function indexLoop(myRun: number): Promise<void> {
    if (loopRun === myRun) return;
    loopRun = myRun;
    try {
      while (myRun === run && embedder && store) {
        if (dirty) {
          await refresh(myRun);
          continue;
        }
        if (missing.size === 0) {
          if (state !== 'ready') {
            setState('ready');
            opts.onChanged();
          }
          checkIdle();
          await new Promise<void>((r) => (wake = r));
          wake = null;
          continue;
        }
        if (state !== 'indexing') setState('indexing');
        // Stay out of the way of someone typing.
        const sinceQuery = Date.now() - lastQueryAt;
        if (sinceQuery < quietMs) {
          await sleep(quietMs - sinceQuery);
          continue;
        }
        const segs = new Set(opts.getSegments());
        const batch: Array<{ key: string; text: string }> = [];
        for (const [key, cards] of missing) {
          const i = cards[0]!;
          const seg = cardSeg[i]!;
          if (!segs.has(seg)) {
            dirty = true; // a retired segment: the card list is stale
            break;
          }
          batch.push({ key, text: cardText(seg, cardRow[i]!, seg.files[cardFile[i]!]!.rowEnd) });
          if (batch.length >= batchSize) break;
        }
        if (dirty) continue;
        const t0 = performance.now();
        let vecs: Float32Array[];
        try {
          vecs = await embedder.embed(
            batch.map((b) => b.text),
            0,
          );
        } catch (err) {
          if (myRun !== run) return;
          await shutdownWorkers();
          setState('error', `Meaning index stopped: ${err instanceof Error ? err.message : String(err)}`);
          return;
        }
        if (myRun !== run) return;
        const st = store;
        batch.forEach((b, j) => {
          const slot = st.add(b.key, vecs[j]!);
          st.arena.live[slot] = 1;
          for (const card of missing.get(b.key) ?? []) {
            cardSlot[card] = slot;
            link(card, slot);
            embedded++;
          }
          missing.delete(b.key);
        });
        void st.flush();
        sinceChanged += batch.length;
        if (sinceChanged >= 500) {
          sinceChanged = 0;
          opts.onChanged();
        }
        opts.onStatus();
        await sleep(Math.max(20, (performance.now() - t0) * restRatio));
      }
    } finally {
      if (loopRun === myRun) loopRun = 0;
      checkIdle();
    }
  }

  // ── lifecycle ────────────────────────────────────────────────────────

  async function shutdownWorkers(): Promise<void> {
    const e = embedder;
    const s = searcher;
    embedder = null;
    searcher = null;
    if (store) store.onArena = null;
    await Promise.all([e?.close(), s?.close()]).catch(() => {});
    if (store) await store.flush();
  }

  async function start(): Promise<void> {
    const myRun = ++run;
    abort?.abort();
    abort = new AbortController();
    const signal = abort.signal;
    try {
      setState('downloading');
      downloadPct = 0;
      let lastPct = -1;
      const dir = await ensureModel(
        opts.dataDir,
        spec,
        opts.fetch ??
          (() => {
            throw new Error('the model is not installed and cannot be downloaded here');
          }),
        (p) => {
          const pct = p.total > 0 ? Math.floor((p.received / p.total) * 100) : 0;
          if (pct !== lastPct) {
            lastPct = pct;
            downloadPct = pct;
            opts.onStatus();
          }
        },
        signal,
      );
      if (myRun !== run) return;
      downloadPct = 100;
      setState('loading');
      store ??= await VectorStore.open(storeDir, spec.dim);
      const emb = await opts.startEmbedder(dir, spec, (err) => {
        // The worker died after it started: say so instead of looking ready.
        if (myRun !== run) return;
        run++;
        void shutdownWorkers().then(() => setState('error', `Meaning search stopped: ${err.message}`));
      });
      if (myRun !== run) {
        await emb.close();
        return;
      }
      embedder = emb;
      const srch = opts.startSearcher();
      searcher = srch;
      srch.setArena(store.arena);
      store.onArena = (a) => srch.setArena(a);
      dirty = true;
      compactedOnce = false;
      setState('indexing');
      startLoop(myRun);
    } catch (err) {
      if (myRun !== run) return;
      await shutdownWorkers();
      setState('error', err instanceof Error ? err.message : String(err));
    }
  }

  async function stop(): Promise<void> {
    await shutdownWorkers();
    queryCache.clear();
    if (!enabled) setState(opts.available ? 'off' : 'unavailable');
  }

  async function search(query: string, aborted: () => boolean): Promise<SemHit[] | null> {
    if (!embedder || !searcher || !store || remapping) return null;
    if (state !== 'indexing' && state !== 'ready') return null;
    const gen = generation;
    if (!wantsSemantic(query)) return null;
    lastQueryAt = Date.now();
    const key = query.trim().toLowerCase();
    let qv = queryCache.get(key);
    if (!qv) {
      try {
        qv = (await embedder.embed([query.trim()], 1))[0]!;
      } catch {
        return null;
      }
      queryCache.set(key, qv);
      if (queryCache.size > 32) queryCache.delete(queryCache.keys().next().value!);
    }
    if (aborted() || !searcher || !store) return null;
    let top;
    try {
      top = await searcher.search(qv, store.size, k, minScore);
    } catch {
      return null;
    }
    // Slots renumbered (compaction) or tables rebuilt meanwhile: the slot
    // numbers no longer mean what they did.
    if (!top || aborted() || gen !== generation) return null;
    const segs = new Set(opts.getSegments());
    const out: SemHit[] = [];
    for (let i = 0; i < top.slots.length && out.length < MAX_HIT_ROWS; i++) {
      const slot = top.slots[i]!;
      for (let c = slot < slotHead.length ? slotHead[slot]! : -1; c >= 0; c = cardNext[c]!) {
        const seg = cardSeg[c]!;
        if (!segs.has(seg) || seg.dead[cardFile[c]!]) continue;
        out.push({ seg, row: cardRow[c]!, score: top.scores[i]! });
      }
    }
    return out;
  }

  // ── short texts (Flow argument recognition) ──────────────────────────

  const textCacheDir = path.join(storeDir, 'texts');

  function vectorsOf(buf: Float32Array, n: number): Float32Array[] {
    const out: Float32Array[] = [];
    for (let i = 0; i < n; i++) out.push(buf.slice(i * spec.dim, (i + 1) * spec.dim));
    return out;
  }

  async function readTextCache(file: string, n: number): Promise<Float32Array[] | null> {
    try {
      const bytes = await fsp.readFile(file);
      if (bytes.byteLength !== n * spec.dim * 4) return null;
      const buf = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
      return vectorsOf(buf, n);
    } catch {
      return null;
    }
  }

  async function writeTextCache(file: string, vectors: readonly Float32Array[]): Promise<void> {
    const buf = new Float32Array(vectors.length * spec.dim);
    vectors.forEach((v, i) => buf.set(v.subarray(0, spec.dim), i * spec.dim));
    const tmp = `${file}.tmp`;
    try {
      await fsp.mkdir(textCacheDir, { recursive: true });
      await fsp.writeFile(tmp, new Uint8Array(buf.buffer));
      await fsp.rename(tmp, file);
    } catch {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      return;
    }
    await pruneTextCache(file);
  }

  /** Delete older versions of the same cache: names are `<family>-<hash>`
   *  (e.g. arg-lib-1a2b3c4d), so a new hash replaces the old file. */
  async function pruneTextCache(keep: string): Promise<void> {
    const base = path.basename(keep);
    const family = base.replace(/-[0-9a-f]+-\d+\.f32$/, '');
    if (family === base || !family) return;
    const names = await fsp.readdir(textCacheDir).catch(() => [] as string[]);
    for (const n of names) {
      if (n === base || !n.startsWith(`${family}-`) || !/^[a-z0-9-]+\.f32$/.test(n)) continue;
      if (n.slice(family.length + 1).replace(/-\d+\.f32$/, '').includes('-')) continue; // another family
      await fsp.rm(path.join(textCacheDir, n), { force: true }).catch(() => {});
    }
  }

  let warnedTooMany = false;

  async function embedTexts(params: EvidenceEmbedParams): Promise<EvidenceEmbedResult | null> {
    const raw = Array.isArray(params?.texts) ? params.texts : [];
    if (raw.length === 0) return null;
    if (raw.length > EMBED_MAX_TEXTS) {
      if (!warnedTooMany) {
        warnedTooMany = true;
        console.warn(`[evidence-index] embed: ${raw.length} texts is over the limit of ${EMBED_MAX_TEXTS}; ignored`);
      }
      return null;
    }
    const texts = raw.map((t) => String(t ?? '').slice(0, EMBED_MAX_CHARS));
    const result = (vectors: Float32Array[]): EvidenceEmbedResult => ({ model: modelKey(spec), dim: spec.dim, vectors });
    const name = typeof params.cache === 'string' && /^[a-z0-9-]{1,64}$/.test(params.cache) ? params.cache : null;
    const file = name ? path.join(textCacheDir, `${name}-${texts.length}.f32`) : null;
    if (file) {
      const cached = await readTextCache(file, texts.length);
      if (cached) return result(cached);
    }
    const emb = embedder;
    if (!emb || (state !== 'indexing' && state !== 'ready')) return null;
    const prio = params.prio === 1 ? 1 : 0;
    // Someone is waiting on it: background indexing stays out of the way.
    if (prio === 1) lastQueryAt = Date.now();
    let vectors: Float32Array[];
    try {
      vectors = await emb.embed(texts, prio);
    } catch {
      return null;
    }
    if (file) await writeTextCache(file, vectors);
    return result(vectors);
  }

  return {
    invalidate() {
      dirty = true;
      wake?.();
    },
    search,
    embed: embedTexts,
    wants: (query) =>
      !!embedder && !!searcher && !!store && !remapping && (state === 'indexing' || state === 'ready') && wantsSemantic(query),
    status,
    async configure(cfg) {
      const want = !!cfg.enabled;
      if (!opts.available) {
        enabled = want;
        return status();
      }
      if (want && (!enabled || state === 'error' || state === 'off')) {
        enabled = true;
        // After any stop still winding down (it waits for us below).
        lifecycle = lifecycle.then(() => (enabled ? start() : undefined)).catch(() => {});
      } else if (!want && enabled) {
        enabled = false;
        // Stale work bails at once; the download stops at its next chunk.
        run++;
        abort?.abort();
        abort = null;
        wake?.();
        lifecycle = lifecycle.then(stop).catch(() => {});
        await lifecycle;
      }
      return status();
    },
    idle: () =>
      new Promise<void>((resolve) => {
        idleWaiters.push(resolve);
        checkIdle();
      }),
    async close() {
      run++;
      abort?.abort();
      wake?.();
      await shutdownWorkers();
    },
  };
}

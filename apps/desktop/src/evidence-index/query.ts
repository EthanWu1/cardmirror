/**
 * Evidence query engine over index segments.
 *
 * Semantics are the renderer's `searchEvidenceRows`, exactly:
 *   - a row matches when EVERY query token is a substring of its text,
 *     label, file name or folder (tokens hold no whitespace, so "substring
 *     of a field" == "substring of one whitespace-split word of it" — the
 *     dictionary scan below finds every such word, prefix-of-last-token
 *     included as a special case);
 *   - its tier is `matchTierLower` on the lowercase text (shared module;
 *     `tierOf` below derives the same value from dictionary facts).
 * Within a tier the order is NEW: field boost (tags and headings over
 * bodies, a label that holds the whole query) plus BM25 over the text,
 * then newest file, then document position.
 *
 * Per segment: the longest token is matched through the dictionary (and
 * cached, so typing one more letter reuses every earlier token's matches);
 * each further token is either intersected the same way or, when it is
 * short (the half-typed last word) or few candidates are left, verified
 * directly on the surviving rows — a one-letter token never unions the
 * postings of half the dictionary. The caller supplies an abort check and
 * a yield; the engine yields between segments, so a newer keystroke
 * cancels a broad query mid-flight.
 */

import {
  EVIDENCE_TIER_COUNT,
  startsAtWordBoundary,
  tokenizeQuery,
} from '../../../../src/editor/evidence-tier.js';
import {
  EVIDENCE_KINDS,
  FLAG_LABEL,
  FLAG_WORD_START,
  labelLower,
  rowLower,
  type Segment,
  type TokenRows,
} from './segment.js';
import type { EvidenceRowKind } from '../../../../src/editor/file-search.js';

const TOKEN_CACHE_MAX = 48;
const BM25_K1 = 1.2;
const BM25_B = 0.75;
/** A token this short (usually the half-typed last word) is verified on
 *  the surviving candidates instead of unioning the postings of every
 *  dictionary word that contains it — unless its matches are cached. It
 *  scores by presence with an assumed-common document frequency on EVERY
 *  path, so the order of results never depends on what happened to be
 *  cached. */
const VERIFY_MAX_TOKEN_LEN = 2;
const isShort = (t: string): boolean => t.length <= VERIFY_MAX_TOKEN_LEN;
const shortDf = (seg: Segment): number => Math.ceil(seg.rowCount / 2);
function presence(tf: Uint16Array): Uint16Array {
  const out = new Uint16Array(tf.length);
  for (let i = 0; i < tf.length; i++) out[i] = tf[i]! > 0 ? 1 : 0;
  return out;
}

/** Field boost by row kind, added to the BM25 score. Tags are what people
 *  search for; headings and analytics next; bodies rank on BM25 alone. */
const KIND_BOOST: Record<EvidenceRowKind, number> = {
  tag: 2,
  analytic: 1.5,
  block: 1.5,
  hat: 1.5,
  pocket: 1.5,
  cite: 1,
  undertag: 0.5,
  body: 0,
  paragraph: 0,
};
const KIND_BOOST_BY_CODE = Float64Array.from(EVIDENCE_KINDS.map((k) => KIND_BOOST[k]));
/** Extra boost when the row's structural label holds every token. */
const LABEL_BOOST = 1;

export interface QueryControl {
  aborted(): boolean;
  /** Called between segments when the slice ran long. */
  yieldNow(): Promise<void>;
}

/** One tier's matches, in typed growable arrays (a broad query can put
 *  100k+ rows in one tier). */
class TierBucket {
  segIdx = new Uint16Array(256);
  row = new Uint32Array(256);
  score = new Float64Array(256);
  /** Per entry extra byte (the pending bucket keeps the fallback tier). */
  aux = new Uint8Array(256);
  size = 0;
  /** Indices best first, valid for the first `sorted` entries. */
  order: Uint32Array = new Uint32Array(0);
  sorted = 0;
  /** Entries were appended in rank order (no sort needed). */
  inOrder = false;

  push(segIdx: number, row: number, score: number, aux = 0): void {
    if (this.size === this.row.length) {
      const cap = this.size * 2;
      const s = new Uint16Array(cap);
      s.set(this.segIdx);
      this.segIdx = s;
      const r = new Uint32Array(cap);
      r.set(this.row);
      this.row = r;
      const sc = new Float64Array(cap);
      sc.set(this.score);
      this.score = sc;
      const a = new Uint8Array(cap);
      a.set(this.aux);
      this.aux = a;
    }
    this.segIdx[this.size] = segIdx;
    this.row[this.size] = row;
    this.score[this.size] = score;
    this.aux[this.size] = aux;
    this.size++;
  }
}

/** Multi-token rows whose tier hinges on the phrase test (2/3 when the
 *  text holds the query as a phrase, else their fallback 4/5). Resolved
 *  lazily, best score first, only as far as a page needs: a query whose
 *  every row contains "the" must not phrase-scan 200k texts to show 50. */
interface PendingPhrase {
  bucket: TierBucket;
  /** Max-heap (best first) of unresolved bucket indices. */
  heap: Uint32Array | null;
  heapSize: number;
  /** Every entry has been classified. */
  done: boolean;
  /** A full classification was cut short (preparePage aborted): the
   *  classified rows are no longer the best ones, so a partial answer is
   *  off — the next page classifies the rest. */
  mustAll: boolean;
}

/** Phrase pops tried before giving up on a partial answer. */
const MAX_PARTIAL_POPS = 4096;

export interface QueryResult {
  query: string;
  tokens: string[];
  /** Joined tokens (the phrase). */
  q: string;
  total: number;
  segments: readonly Segment[];
  tiers: TierBucket[];
  pending: PendingPhrase | null;
}

export interface QueryRef {
  seg: Segment;
  row: number;
  tier: number;
  score: number;
}

function upperBound(arr: Uint32Array, v: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid]! <= v) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function scratchU32(seg: Segment): Uint32Array {
  return (seg.scratchMark ??= new Uint32Array(seg.rowCount));
}

function nextStamp(seg: Segment): number {
  const mark = scratchU32(seg);
  if (seg.markStamp >= 0xfffffff0) {
    mark.fill(0);
    seg.markStamp = 0;
  }
  return ++seg.markStamp;
}

/** Rows of `seg` matching one token in ANY field, with text tf and flags,
 *  through the dictionaries. Cached per segment. */
export function tokenRows(seg: Segment, t: string): TokenRows {
  const cached = seg.tokenCache.get(t);
  if (cached) {
    seg.tokenCache.delete(t);
    seg.tokenCache.set(t, cached);
    return cached;
  }
  const n = seg.rowCount;
  const mark = scratchU32(seg);
  const tfAcc = (seg.scratchTf ??= new Uint16Array(n));
  const flagAcc = (seg.scratchFlags ??= new Uint8Array(n));
  const stamp = nextStamp(seg);
  let list = new Uint32Array(64);
  let len = 0;
  const add = (r: number): void => {
    if (len === list.length) {
      const b = new Uint32Array(len * 2);
      b.set(list);
      list = b;
    }
    list[len++] = r;
  };

  // Text: every dictionary word containing the token.
  const { termBlob, termOff, postOff, postRows, postTf } = seg;
  let pos = termBlob.indexOf(t);
  while (pos >= 0) {
    const i = upperBound(termOff, pos) - 1;
    const termEnd = termOff[i + 1]! - 1;
    // Does the token start a word inside this term? (Same test as
    // startsAtWordBoundary: at the term's start — after a space — or after
    // a non-alphanumeric character.) Decided once per TERM, not per row.
    let wordStart = 0;
    for (let at = pos; at >= 0 && at + t.length <= termEnd; at = termBlob.indexOf(t, at + 1)) {
      if (at === termOff[i] || !/[a-z0-9]/.test(termBlob[at - 1]!)) {
        wordStart = FLAG_WORD_START;
        break;
      }
    }
    for (let p = postOff[i]!, end = postOff[i + 1]!; p < end; p++) {
      const r = postRows[p]!;
      if (mark[r] !== stamp) {
        mark[r] = stamp;
        tfAcc[r] = 0;
        flagAcc[r] = 0;
        add(r);
      }
      tfAcc[r] = Math.min(0xffff, tfAcc[r]! + postTf[p]!);
      flagAcc[r]! |= wordStart;
    }
    pos = termBlob.indexOf(t, termOff[i + 1]!);
  }
  const textDf = len;

  // Label (secondary field).
  const { labelBlob, labelOff, labelRowOff, labelRows } = seg;
  pos = labelBlob.indexOf(t);
  while (pos >= 0) {
    const j = upperBound(labelOff, pos) - 1;
    for (let p = labelRowOff[j]!, end = labelRowOff[j + 1]!; p < end; p++) {
      const r = labelRows[p]!;
      if (mark[r] !== stamp) {
        mark[r] = stamp;
        tfAcc[r] = 0;
        flagAcc[r] = 0;
        add(r);
      }
      flagAcc[r]! |= FLAG_LABEL;
    }
    pos = labelBlob.indexOf(t, labelOff[j + 1]!);
  }

  // File name / folder (secondary fields): whole files at once.
  for (const f of seg.files) {
    if (f.rowEnd === f.rowStart) continue;
    if (!f.nameLower.includes(t) && !f.dirLower.includes(t)) continue;
    for (let r = f.rowStart; r < f.rowEnd; r++) {
      if (mark[r] !== stamp) {
        mark[r] = stamp;
        tfAcc[r] = 0;
        flagAcc[r] = 0;
        add(r);
      }
    }
  }

  const rows = list.slice(0, len);
  const tf = new Uint16Array(len);
  const flags = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    tf[i] = tfAcc[rows[i]!]!;
    flags[i] = flagAcc[rows[i]!]!;
  }
  const out: TokenRows = { rows, tf, flags, textDf };
  seg.tokenCache.set(t, out);
  if (seg.tokenCache.size > TOKEN_CACHE_MAX) {
    const oldest = seg.tokenCache.keys().next().value;
    if (oldest !== undefined) seg.tokenCache.delete(oldest);
  }
  return out;
}

/** Match one token against one row's fields directly. Returns false when
 *  it is in none of them; else sets `out.tf` to 1 when it is in the text
 *  (presence only: a verified token is the short, half-typed one, where
 *  counting occurrences costs more than it tells), and the flags (the
 *  word-start bit only when `needWordStart` — tiers read it for the FIRST
 *  query token alone). */
function verifyToken(
  seg: Segment,
  r: number,
  t: string,
  needWordStart: boolean,
  out: { tf: number; flags: number },
): boolean {
  const p = rowLower(seg, r);
  const tf = p.includes(t) ? 1 : 0;
  let flags = 0;
  if (tf > 0 && needWordStart && startsAtWordBoundary(p, t)) flags |= FLAG_WORD_START;
  if (labelLower(seg, seg.rowLabel[r]!).includes(t)) flags |= FLAG_LABEL;
  if (tf === 0 && !(flags & FLAG_LABEL)) {
    const f = seg.files[seg.rowFile[r]!]!;
    if (!f.nameLower.includes(t) && !f.dirLower.includes(t)) return false;
  }
  out.tf = tf;
  out.flags = flags;
  return true;
}

/** One segment's candidates after every token, with per-token tf/flags
 *  aligned to `rows`. */
interface SegCandidates {
  rows: Uint32Array;
  tf: Uint16Array[];
  flags: Uint8Array[];
  /** Text document frequency per token (estimated for verified tokens). */
  df: number[];
}

function segmentCandidates(seg: Segment, tokens: readonly string[]): SegCandidates {
  const nT = tokens.length;
  const order = tokens.map((_t, k) => k).sort((a, b) => tokens[b]!.length - tokens[a]!.length || a - b);
  const df = new Array<number>(nT).fill(0);
  const tf: Uint16Array[] = new Array(nT);
  const flags: Uint8Array[] = new Array(nT);
  const k0 = order[0]!;
  const first = tokenRows(seg, tokens[k0]!);
  df[k0] = isShort(tokens[k0]!) ? shortDf(seg) : first.textDf;
  // Drop dead rows up front.
  let rows: Uint32Array;
  {
    const { dead, rowFile } = seg;
    const keep: number[] = [];
    for (let i = 0; i < first.rows.length; i++) if (!dead[rowFile[first.rows[i]!]!]) keep.push(i);
    if (keep.length === first.rows.length) {
      rows = first.rows;
      tf[k0] = isShort(tokens[k0]!) ? presence(first.tf) : first.tf;
      flags[k0] = first.flags;
    } else {
      rows = new Uint32Array(keep.length);
      tf[k0] = new Uint16Array(keep.length);
      flags[k0] = new Uint8Array(keep.length);
      keep.forEach((i, j) => {
        rows[j] = first.rows[i]!;
        tf[k0]![j] = isShort(tokens[k0]!) ? Math.min(1, first.tf[i]!) : first.tf[i]!;
        flags[k0]![j] = first.flags[i]!;
      });
    }
  }
  const done = [k0];
  const scratch = { tf: 0, flags: 0 };
  for (let o = 1; o < nT && rows.length > 0; o++) {
    const k = order[o]!;
    const t = tokens[k]!;
    const n = rows.length;
    const keepIdx = new Uint32Array(n);
    const kTf = new Uint16Array(n);
    const kFl = new Uint8Array(n);
    let kept = 0;
    const short = isShort(t);
    if (short && !seg.tokenCache.has(t)) {
      for (let i = 0; i < n; i++) {
        if (!verifyToken(seg, rows[i]!, t, k === 0, scratch)) continue;
        keepIdx[kept] = i;
        kTf[kept] = scratch.tf;
        kFl[kept] = scratch.flags;
        kept++;
      }
      df[k] = shortDf(seg);
    } else {
      const lst = tokenRows(seg, t);
      df[k] = short ? shortDf(seg) : lst.textDf;
      const mark = scratchU32(seg);
      const stamp = nextStamp(seg);
      const at = (seg.scratchTf ??= new Uint16Array(seg.rowCount));
      const fl = (seg.scratchFlags ??= new Uint8Array(seg.rowCount));
      for (let i = 0; i < lst.rows.length; i++) {
        const r = lst.rows[i]!;
        mark[r] = stamp;
        at[r] = lst.tf[i]!;
        fl[r] = lst.flags[i]!;
      }
      for (let i = 0; i < n; i++) {
        const r = rows[i]!;
        if (mark[r] !== stamp) continue;
        keepIdx[kept] = i;
        kTf[kept] = short ? Math.min(1, at[r]!) : at[r]!;
        kFl[kept] = fl[r]!;
        kept++;
      }
    }
    // Compact the candidates and every finished token's arrays.
    const nextRows = new Uint32Array(kept);
    for (let j = 0; j < kept; j++) nextRows[j] = rows[keepIdx[j]!]!;
    for (const d of done) {
      const a = tf[d]!;
      const b = flags[d]!;
      const na = new Uint16Array(kept);
      const nb = new Uint8Array(kept);
      for (let j = 0; j < kept; j++) {
        na[j] = a[keepIdx[j]!]!;
        nb[j] = b[keepIdx[j]!]!;
      }
      tf[d] = na;
      flags[d] = nb;
    }
    tf[k] = kTf.slice(0, kept);
    flags[k] = kFl.slice(0, kept);
    done.push(k);
    rows = nextRows;
  }
  if (rows.length === 0) {
    for (let k = 0; k < nT; k++) {
      tf[k] ??= new Uint16Array(0);
      flags[k] ??= new Uint8Array(0);
    }
  }
  return { rows, tf, flags, df };
}

/** matchTierLower, computed with what the dictionary already told us:
 *  `allInText` (every token occurs in the row's text) and `wordStart0`
 *  (startsAtWordBoundary(text, t0)). Identical results, but a row that
 *  only matched through its label/file/folder never touches its text,
 *  and a one-token query never scans for the phrase. Returns PENDING for
 *  a multi-token row that needs the phrase test (see PendingPhrase). */
const PENDING = -1;
function quickTier(
  seg: Segment,
  r: number,
  allInText: boolean,
  wordStart0: boolean,
  oneToken: boolean,
  q: string,
): number {
  if (!allInText) return 6;
  const start = seg.lowerOff[r]!;
  const len = seg.lowerOff[r + 1]! - start;
  if (len >= q.length && seg.lowerBlob.startsWith(q, start)) return len === q.length ? 0 : 1;
  if (oneToken) return wordStart0 ? 2 : 3; // the text contains q (= t0)
  return PENDING;
}

/** The phrase test for one pending row: 2/3, or its fallback 4/5. */
function phraseTier(seg: Segment, r: number, q: string, fallback: number): number {
  const p = rowLower(seg, r);
  if (p.includes(q)) return startsAtWordBoundary(p, q) ? 2 : 3;
  return fallback;
}

/** Run a query over `segments`. Null when aborted. */
export async function runQuery(
  segments: readonly Segment[],
  query: string,
  ctl: QueryControl,
): Promise<QueryResult | null> {
  const tokens = tokenizeQuery(query);
  const tiers = Array.from({ length: EVIDENCE_TIER_COUNT }, () => new TierBucket());
  const segs = [...segments];
  const q = tokens.join(' ');
  if (tokens.length === 0 || segs.length === 0) {
    return { query, tokens, q, total: 0, segments: segs, tiers, pending: null };
  }
  const nT = tokens.length;
  let slice = performance.now();
  const maybeYield = async (): Promise<boolean> => {
    if (performance.now() - slice > 4) {
      await ctl.yieldNow();
      slice = performance.now();
    }
    return !ctl.aborted();
  };

  // Phase 1: candidates per segment, and global statistics.
  let liveRows = 0;
  let allRows = 0;
  let totalLen = 0;
  const perSeg: SegCandidates[] = [];
  const df = new Array<number>(nT).fill(0);
  for (const seg of segs) {
    if (!(await maybeYield())) return null;
    const c = segmentCandidates(seg, tokens);
    perSeg.push(c);
    for (let k = 0; k < nT; k++) df[k]! += c.df[k]!;
    liveRows += seg.rowCount - seg.deadRows;
    allRows += seg.rowCount;
    totalLen += seg.totalLen;
  }
  const N = Math.max(1, liveRows);
  const avgdl = Math.max(1, totalLen / Math.max(1, allRows));
  const idf = df.map((d) => Math.log(1 + Math.max(0, N - d + 0.5) / (d + 0.5)));
  const norm0 = BM25_K1 * (1 - BM25_B);
  const normL = (BM25_K1 * BM25_B) / avgdl;

  // Phase 2: score and tier.
  const pendingBucket = new TierBucket();
  for (let si = 0; si < segs.length; si++) {
    if (!(await maybeYield())) return null;
    const seg = segs[si]!;
    const { rows, tf, flags } = perSeg[si]!;
    const { rowLen, rowKind } = seg;
    const f0 = flags[0]!;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]!;
      const lenNorm = norm0 + normL * rowLen[r]!;
      let score = KIND_BOOST_BY_CODE[rowKind[r]!]!;
      let inText = 0;
      let inLabel = 0;
      for (let k = 0; k < nT; k++) {
        const f = tf[k]![i]!;
        if (flags[k]![i]! & FLAG_LABEL) inLabel++;
        if (f === 0) continue;
        inText++;
        score += (idf[k]! * f * (BM25_K1 + 1)) / (f + lenNorm);
      }
      if (inLabel === nT) score += LABEL_BOOST;
      const wordStart0 = (f0[i]! & FLAG_WORD_START) !== 0;
      const tier = quickTier(seg, r, inText === nT, wordStart0, nT === 1, q);
      if (tier === PENDING) pendingBucket.push(si, r, score, wordStart0 ? 4 : 5);
      else tiers[tier]!.push(si, r, score);
    }
  }
  const total = tiers.reduce((a, b) => a + b.size, 0) + pendingBucket.size;
  const pending: PendingPhrase | null =
    pendingBucket.size > 0 ? { bucket: pendingBucket, heap: null, heapSize: 0, done: false, mustAll: false } : null;
  if (pending) for (let t = 2; t <= 5; t++) tiers[t]!.inOrder = true;
  return { query, tokens, q, total, segments: segs, tiers, pending };
}

/** Classify every remaining pending row (rows land unordered). */
function resolveAllPending(res: QueryResult): void {
  const pend = res.pending;
  if (!pend || pend.done) return;
  const b = pend.bucket;
  const take = (at: number): void => {
    const seg = res.segments[b.segIdx[at]!]!;
    const tier = phraseTier(seg, b.row[at]!, res.q, b.aux[at]!);
    res.tiers[tier]!.push(b.segIdx[at]!, b.row[at]!, b.score[at]!);
  };
  if (pend.heap) for (let i = 0; i < pend.heapSize; i++) take(pend.heap[i]!);
  else for (let i = 0; i < b.size; i++) take(i);
  pend.done = true;
  pend.heap = null;
  pend.heapSize = 0;
  for (let t = 2; t <= 5; t++) {
    const bucket = res.tiers[t]!;
    bucket.inOrder = false;
    bucket.sorted = 0;
  }
}

/** Does the pending-phrase work `pageRefs(res, offset, limit)` would do,
 *  in slices that yield (and check `ctl.aborted`) as they go, so the
 *  synchronous pageRefs that follows finds it done and returns at once.
 *  A query of common words can leave 50k+ rows needing the phrase test;
 *  doing that inside pageRefs stalled the service thread for 100-200 ms,
 *  uncancellable. Same plan, same order, same result. False = aborted. */
export async function preparePage(res: QueryResult, offset: number, limit: number, ctl: QueryControl): Promise<boolean> {
  const pend = res.pending;
  if (!pend || pend.done) return true;
  const need = Math.max(0, offset) + limit;
  let slice = performance.now();
  let n = 0;
  const tick = async (): Promise<boolean> => {
    if ((++n & 63) !== 0) return true;
    if (performance.now() - slice > 4) {
      await ctl.yieldNow();
      slice = performance.now();
    }
    return !ctl.aborted();
  };
  const b = pend.bucket;
  // resolvePendingFor, sliced.
  const cmp = compareIn(res, b);
  const better = (i: number, j: number): boolean => cmp(i, j) < 0;
  if (!pend.heap) {
    const heap = new Uint32Array(b.size);
    for (let i = 0; i < b.size; i++) heap[i] = i;
    for (let i = (b.size >> 1) - 1; i >= 0; i--) {
      siftDown(heap, b.size, i, better);
      if (!(await tick())) return false;
    }
    pend.heap = heap;
    pend.heapSize = b.size;
  }
  const heap = pend.heap;
  const base = res.tiers[0]!.size + res.tiers[1]!.size;
  let pops = 0;
  let tooMany = pend.mustAll;
  while (!tooMany && base + res.tiers[2]!.size < need && pend.heapSize > 0) {
    if (++pops > MAX_PARTIAL_POPS) {
      tooMany = true;
      break;
    }
    const at = heap[0]!;
    pend.heapSize--;
    heap[0] = heap[pend.heapSize]!;
    siftDown(heap, pend.heapSize, 0, better);
    const seg = res.segments[b.segIdx[at]!]!;
    const tier = phraseTier(seg, b.row[at]!, res.q, b.aux[at]!);
    res.tiers[tier]!.push(b.segIdx[at]!, b.row[at]!, b.score[at]!);
    if (!(await tick())) return false;
  }
  if (pend.heapSize === 0) {
    pend.done = true;
    pend.heap = null;
  }
  const within = res.tiers[0]!.size + res.tiers[1]!.size + res.tiers[2]!.size;
  if (!tooMany && (pend.done || within >= need)) return true;
  // resolveAllPending, sliced (the heap's remaining entries, in heap order).
  if (pend.heap) {
    for (let i = 0; i < pend.heapSize; i++) {
      const at = pend.heap[i]!;
      const seg = res.segments[b.segIdx[at]!]!;
      const tier = phraseTier(seg, b.row[at]!, res.q, b.aux[at]!);
      res.tiers[tier]!.push(b.segIdx[at]!, b.row[at]!, b.score[at]!);
      if (!(await tick())) {
        // Stay consistent: the classified prefix leaves the heap, and the
        // next page must classify the rest before answering.
        pend.heap.copyWithin(0, i + 1, pend.heapSize);
        pend.heapSize -= i + 1;
        pend.mustAll = true;
        return false;
      }
    }
  }
  pend.done = true;
  pend.heap = null;
  pend.heapSize = 0;
  for (let t = 2; t <= 5; t++) {
    const bucket = res.tiers[t]!;
    bucket.inOrder = false;
    bucket.sorted = 0;
  }
  return true;
}

/** Resolve pending rows best-first until tiers 0..2 hold `need` entries.
 *  False when that would take too many pops (the caller resolves all). */
function resolvePendingFor(res: QueryResult, need: number): boolean {
  const pend = res.pending!;
  if (pend.mustAll) return false;
  const b = pend.bucket;
  const cmp = compareIn(res, b);
  const better = (i: number, j: number): boolean => cmp(i, j) < 0;
  if (!pend.heap) {
    const heap = new Uint32Array(b.size);
    for (let i = 0; i < b.size; i++) heap[i] = i;
    pend.heap = heap;
    pend.heapSize = b.size;
    for (let i = (b.size >> 1) - 1; i >= 0; i--) siftDown(heap, b.size, i, better);
  }
  const heap = pend.heap;
  const base = res.tiers[0]!.size + res.tiers[1]!.size;
  let pops = 0;
  while (base + res.tiers[2]!.size < need && pend.heapSize > 0) {
    if (++pops > MAX_PARTIAL_POPS) return false;
    const at = heap[0]!;
    pend.heapSize--;
    heap[0] = heap[pend.heapSize]!;
    siftDown(heap, pend.heapSize, 0, better);
    const seg = res.segments[b.segIdx[at]!]!;
    const tier = phraseTier(seg, b.row[at]!, res.q, b.aux[at]!);
    res.tiers[tier]!.push(b.segIdx[at]!, b.row[at]!, b.score[at]!);
  }
  if (pend.heapSize === 0) {
    pend.done = true;
    pend.heap = null;
  }
  return true;
}

function siftDown(heap: Uint32Array, size: number, at: number, better: (i: number, j: number) => boolean): void {
  for (;;) {
    const l = at * 2 + 1;
    const r = l + 1;
    let m = at;
    if (l < size && better(heap[l]!, heap[m]!)) m = l;
    if (r < size && better(heap[r]!, heap[m]!)) m = r;
    if (m === at) return;
    const t = heap[at]!;
    heap[at] = heap[m]!;
    heap[m] = t;
    at = m;
  }
}

function compareIn(res: QueryResult, b: TierBucket): (i: number, j: number) => number {
  const segs = res.segments;
  return (i, j) => {
    const ds = b.score[j]! - b.score[i]!;
    if (ds !== 0) return ds;
    const si = segs[b.segIdx[i]!]!;
    const sj = segs[b.segIdx[j]!]!;
    const ri = b.row[i]!;
    const rj = b.row[j]!;
    const dm = sj.files[sj.rowFile[rj]!]!.mtimeMs - si.files[si.rowFile[ri]!]!.mtimeMs;
    if (dm !== 0) return dm;
    return si.rowFrom[ri]! - sj.rowFrom[rj]! || b.segIdx[i]! - b.segIdx[j]! || ri - rj;
  };
}

/** Make sure the best `need` entries of a tier are ordered. Small tiers
 *  sort fully; a huge tier (a one-letter query) selects the top entries
 *  with a bounded heap instead of sorting 100k+ rows per keystroke. */
function ensureSorted(res: QueryResult, b: TierBucket, need: number): void {
  const size = b.size;
  const want = Math.min(size, need);
  if (b.inOrder || b.sorted >= want) return;
  const cmp = compareIn(res, b);
  if (size <= 4096 || want * 4 >= size) {
    const idx = Array.from({ length: size }, (_u, i) => i);
    idx.sort(cmp);
    b.order = Uint32Array.from(idx);
    b.sorted = size;
    return;
  }
  const k = Math.min(size, Math.max(want * 2, 256));
  // Heap whose root is the WORST kept entry.
  const heap: number[] = [];
  const worse = (i: number, j: number): boolean => cmp(i, j) > 0;
  const up = (at: number): void => {
    while (at > 0) {
      const p = (at - 1) >> 1;
      if (!worse(heap[at]!, heap[p]!)) break;
      [heap[at], heap[p]] = [heap[p]!, heap[at]!];
      at = p;
    }
  };
  const down = (at: number): void => {
    for (;;) {
      const l = at * 2 + 1;
      const r = l + 1;
      let m = at;
      if (l < heap.length && worse(heap[l]!, heap[m]!)) m = l;
      if (r < heap.length && worse(heap[r]!, heap[m]!)) m = r;
      if (m === at) break;
      [heap[at], heap[m]] = [heap[m]!, heap[at]!];
      at = m;
    }
  };
  for (let i = 0; i < size; i++) {
    if (heap.length < k) {
      heap.push(i);
      up(heap.length - 1);
    } else if (cmp(i, heap[0]!) < 0) {
      heap[0] = i;
      down(0);
    }
  }
  heap.sort(cmp);
  b.order = Uint32Array.from(heap);
  b.sorted = heap.length;
}

/** The ranked entries [offset, offset + limit) of a result. */
export function pageRefs(res: QueryResult, offset: number, limit: number): QueryRef[] {
  const out: QueryRef[] = [];
  let skip = Math.max(0, offset);
  if (res.pending && !res.pending.done) {
    // A page that ends inside tiers 0..2 can be answered from the best
    // pending rows; anything deeper needs every row classified.
    if (!resolvePendingFor(res, skip + limit)) resolveAllPending(res);
    const within = res.tiers[0]!.size + res.tiers[1]!.size + res.tiers[2]!.size;
    if (!res.pending.done && within < skip + limit) resolveAllPending(res);
  }
  for (let tier = 0; tier < res.tiers.length && out.length < limit; tier++) {
    const b = res.tiers[tier]!;
    const size = b.size;
    if (skip >= size) {
      skip -= size;
      continue;
    }
    const need = skip + (limit - out.length);
    ensureSorted(res, b, need);
    for (let i = skip; i < Math.min(size, need); i++) {
      const at = b.inOrder ? i : b.order[i]!;
      out.push({ seg: res.segments[b.segIdx[at]!]!, row: b.row[at]!, tier, score: b.score[at]! });
    }
    skip = 0;
  }
  return out;
}

/** Tiers 0..STRONG_TIER_MAX (exact, prefix, phrase) are the STRONG keyword
 *  matches Meaning search never outranks. */
export const STRONG_TIER_MAX = 3;

/** How many rows of `res` are strong matches, classifying pending phrase
 *  rows first; null when that would mean phrase-testing more than
 *  `maxPending` rows (a query of common words — no fusion then). */
export function strongCount(res: QueryResult, maxPending: number): number | null {
  if (res.pending && !res.pending.done) {
    const left = res.pending.heap ? res.pending.heapSize : res.pending.bucket.size;
    if (left > maxPending) return null;
    resolveAllPending(res);
  }
  let n = 0;
  for (let t = 0; t <= STRONG_TIER_MAX; t++) n += res.tiers[t]!.size;
  return n;
}

/** Does row `r` match every token (text, label, file name or folder) —
 *  i.e. is it somewhere in the keyword result? */
export function rowMatchesTokens(seg: Segment, r: number, tokens: readonly string[]): boolean {
  const out = { tf: 0, flags: 0 };
  for (const t of tokens) if (!verifyToken(seg, r, t, false, out)) return false;
  return true;
}

/** The best `max` rows of a result whose kind passes `kindOk`, by score
 *  (tiers ignored: the caller re-ranks). Reads every bucket, the pending
 *  phrase rows included, without classifying or sorting the rest — a
 *  heading-only lookup must not pay for ordering 10k body rows. */
export function topRefsByKind(res: QueryResult, kindOk: (kindCode: number) => boolean, max: number): QueryRef[] {
  const picked: QueryRef[] = [];
  const buckets: Array<{ b: TierBucket; tier: number }> = res.tiers.map((b, tier) => ({ b, tier }));
  if (res.pending && !res.pending.done) buckets.push({ b: res.pending.bucket, tier: -1 });
  for (const { b, tier } of buckets) {
    for (let i = 0; i < b.size; i++) {
      const seg = res.segments[b.segIdx[i]!]!;
      const row = b.row[i]!;
      if (!kindOk(seg.rowKind[row]!)) continue;
      picked.push({ seg, row, tier: tier < 0 ? b.aux[i]! : tier, score: b.score[i]! });
    }
  }
  picked.sort((x, y) => y.score - x.score || x.tier - y.tier);
  return picked.slice(0, Math.max(0, max));
}

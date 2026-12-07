/**
 * Hybrid ranking: keyword result + Meaning-search hits.
 *
 *   1. STRONG keyword rows (tiers 0..3: exact, prefix, phrase) first, in
 *      their keyword order — a meaning match never pushes one down.
 *   2. Then reciprocal-rank fusion (RRF, k = 60) of the first WEAK_WINDOW
 *      weak keyword rows (scattered words, label / file-name matches) and
 *      the semantic hits above the cosine threshold. A row in both lists
 *      sums both terms; a semantic-only row is flagged 'only' (the
 *      palette badges it "meaning match").
 *   3. Then the rest of the keyword rows, in keyword order.
 *
 * A semantic hit that is already a strong row, or a weak keyword row past
 * the fused window, keeps its keyword place (never listed twice). When
 * the strong set is huge or cannot be counted cheaply (common words) the
 * caller falls back to the plain keyword result.
 */

import {
  pageRefs,
  rowMatchesTokens,
  strongCount,
  type QueryRef,
  type QueryResult,
} from '../query.js';
import { EVIDENCE_TIER_COUNT } from '../../../../../src/editor/evidence-tier.js';
import type { Segment } from '../segment.js';

export const RRF_K = 60;
export const WEAK_WINDOW = 300;
/** Past this many strong rows a fused block would sit below anything a
 *  person scrolls to: no fusion. */
export const STRONG_MAX = 2000;
/** Pending phrase rows we are willing to classify to count strong rows. */
export const MAX_PENDING_FOR_FUSION = 50_000;
/** Tier reported for a semantic-only row. */
export const SEMANTIC_TIER = EVIDENCE_TIER_COUNT;

export interface SemHit {
  seg: Segment;
  row: number;
  /** Cosine similarity. */
  score: number;
}

export interface HybridRef extends QueryRef {
  semantic?: 'only' | 'both';
}

export interface HybridResult {
  kw: QueryResult;
  head: HybridRef[];
  /** Keyword position where the tail (after the head) resumes. */
  tailStart: number;
  total: number;
  /** Segments any head ref points into (for retirement checks). */
  segments: readonly Segment[];
}

const keyOf = (seg: Segment, row: number): string => `${seg.id}:${row}`;

export function buildHybrid(kw: QueryResult, hits: readonly SemHit[]): HybridResult | null {
  if (!hits.length) return null;
  const strong = strongCount(kw, MAX_PENDING_FOR_FUSION);
  if (strong === null || strong > STRONG_MAX) return null;
  const head: HybridRef[] = pageRefs(kw, 0, strong);
  const strongKeys = new Set(head.map((r) => keyOf(r.seg, r.row)));
  const weak = pageRefs(kw, strong, WEAK_WINDOW);
  const weakRank = new Map<string, number>();
  weak.forEach((r, i) => weakRank.set(keyOf(r.seg, r.row), i));

  interface Fused {
    ref: HybridRef;
    rrf: number;
    kwRank: number;
    sem: number;
  }
  const fused = new Map<string, Fused>();
  weak.forEach((r, i) => {
    fused.set(keyOf(r.seg, r.row), { ref: { ...r }, rrf: 1 / (RRF_K + i + 1), kwRank: i, sem: -1 });
  });
  const segs = new Set<Segment>(kw.segments);
  let semRank = 0;
  for (const h of hits) {
    const key = keyOf(h.seg, h.row);
    if (strongKeys.has(key)) continue;
    const term = 1 / (RRF_K + semRank + 1);
    const f = fused.get(key);
    if (f) {
      if (f.sem >= 0) continue; // duplicate hit
      f.rrf += term;
      f.sem = h.score;
      f.ref.semantic = 'both';
      semRank++;
      continue;
    }
    // A keyword row past the fused window: it keeps its keyword place.
    if (kw.tokens.length > 0 && rowMatchesTokens(h.seg, h.row, kw.tokens)) continue;
    fused.set(key, {
      ref: { seg: h.seg, row: h.row, tier: SEMANTIC_TIER, score: h.score, semantic: 'only' },
      rrf: term,
      kwRank: Number.POSITIVE_INFINITY,
      sem: h.score,
    });
    segs.add(h.seg);
    semRank++;
  }
  const ordered = [...fused.values()].sort(
    (a, b) => b.rrf - a.rrf || a.kwRank - b.kwRank || b.sem - a.sem,
  );
  for (const f of ordered) head.push(f.ref);
  const tailStart = strong + weak.length;
  return {
    kw,
    head,
    tailStart,
    total: head.length + Math.max(0, kw.total - tailStart),
    segments: [...segs],
  };
}

/** Ranked refs [offset, offset + limit) of a hybrid result. */
export function pageHybrid(h: HybridResult, offset: number, limit: number): HybridRef[] {
  const out: HybridRef[] = [];
  let off = Math.max(0, offset);
  if (off < h.head.length) {
    out.push(...h.head.slice(off, off + limit));
    off = h.head.length;
  }
  const left = limit - out.length;
  if (left > 0) out.push(...pageRefs(h.kw, h.tailStart + (off - h.head.length), left));
  return out;
}

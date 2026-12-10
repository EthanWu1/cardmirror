/**
 * Near-copy detection for the card library. Two cuts of the same article
 * (different highlighting, a sentence more or less, a typo fixed) have
 * different exact body hashes but the same author-year short cite and
 * mostly the same 5-word shingles. Each card stores a MinHash signature
 * of its body's shingles (SIG_K 16-bit values) and an author-year key;
 * cards with the same key whose signatures agree on at least
 * NEAR_DUP_MIN_MATCH of SIG_K values (estimated Jaccard >= 0.75) form one
 * group, shown once.
 */

import { foldName, expandTwoDigitYear } from '../../../../src/editor/cite-parse.js';
import type { CardLibraryCiteFields } from '../../../../src/editor/card-library-protocol.js';

/** MinHash values per signature. */
export const SIG_K = 24;
/** Agreeing values needed to call two bodies near copies (18/24 = 0.75). */
export const NEAR_DUP_MIN_MATCH = 18;
/** Bytes per card in sigs.bin: author-year key (u32) + SIG_K u16. */
export const SIG_BYTES = 4 + SIG_K * 2;
/** Shingle width in words. */
export const SHINGLE = 5;

const EMPTY = 0xffff;

function fnv(s: string, seed: number): number {
  let h = (0x811c9dc5 ^ seed) >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** A 32-bit mix of `x` for hash function `k`. */
function mix(x: number, k: number): number {
  let h = (x ^ Math.imul(k + 1, 0x9e3779b1)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

/** Words of a body for shingling (case, punctuation and spacing ignored). */
export function shingleWords(body: string): string[] {
  return body
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
}

/** The MinHash signature of the body's 5-word shingles (all EMPTY for a
 *  body too short to shingle). */
export function minhashOf(body: string): Uint16Array {
  const words = shingleWords(body);
  const sig = new Uint16Array(SIG_K).fill(EMPTY);
  if (words.length < SHINGLE) return sig;
  const mins = new Uint32Array(SIG_K).fill(0xffffffff);
  for (let i = 0; i + SHINGLE <= words.length; i++) {
    const h = fnv(words.slice(i, i + SHINGLE).join(' '), 0);
    for (let k = 0; k < SIG_K; k++) {
      const v = mix(h, k);
      if (v < mins[k]!) mins[k] = v;
    }
  }
  // 16 bits of each minimum ("b-bit MinHash"); EMPTY is never produced.
  for (let k = 0; k < SIG_K; k++) sig[k] = Math.min(0xfffe, mins[k]! >>> 16);
  return sig;
}

/** Agreeing values between two signatures (0 when either is empty). */
export function sigMatches(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a[0] === EMPTY || b[0] === EMPTY) return 0;
  let n = 0;
  for (let k = 0; k < SIG_K; k++) if (a[k] === b[k]) n++;
  return n;
}

/** Fewest agreeing values for the containment test (8/24: Jaccard ~0.33). */
export const CONTAIN_MIN_MATCH = 8;
/** Share of the shorter body's shingles that must be in the longer one. */
export const CONTAIN_MIN = 0.8;

/**
 * Two bodies are near copies when their shingle sets mostly agree, or when
 * one body is mostly inside the other: a longer cut of the same article,
 * or a copy with the cite pasted into its first lines. Containment comes
 * from the Jaccard estimate (matches / SIG_K) and the two sizes:
 * |A ∩ B| = J (|A| + |B|) / (1 + J), over the smaller set. `wordsA` and
 * `wordsB` are the bodies' word counts (0: unknown, Jaccard only).
 */
export function nearCopyByMatches(matches: number, wordsA = 0, wordsB = 0): boolean {
  if (matches >= NEAR_DUP_MIN_MATCH) return true;
  if (matches < CONTAIN_MIN_MATCH || wordsA <= 0 || wordsB <= 0) return false;
  const j = matches / SIG_K;
  const a = Math.max(1, wordsA - SHINGLE + 1);
  const b = Math.max(1, wordsB - SHINGLE + 1);
  const inter = (j * (a + b)) / (1 + j);
  return inter / Math.min(a, b) >= CONTAIN_MIN;
}

export const isNearCopy = (a: ArrayLike<number>, b: ArrayLike<number>, wordsA = 0, wordsB = 0): boolean =>
  nearCopyByMatches(sigMatches(a, b), wordsA, wordsB);

/** Exact Jaccard of two bodies' shingle sets (tests and tuning). */
export function shingleJaccard(a: string, b: string): number {
  const set = (s: string): Set<string> => {
    const w = shingleWords(s);
    const out = new Set<string>();
    for (let i = 0; i + SHINGLE <= w.length; i++) out.add(w.slice(i, i + SHINGLE).join(' '));
    return out;
  };
  const x = set(a);
  const y = set(b);
  let inter = 0;
  for (const s of x) if (y.has(s)) inter++;
  const union = x.size + y.size - inter;
  return union === 0 ? 0 : inter / union;
}

/** "starr|2014": the first author's last name and the year, from the cite
 *  fields, else from the short cite ("Starr 14", "STARR ’14"); '' when
 *  either is missing. */
export function authorYearText(fields: CardLibraryCiteFields | null, shortCite: string, nowYear = new Date().getFullYear()): string {
  let last = '';
  let year = fields?.y ?? 0;
  const first = fields?.a[0]?.n;
  if (first) last = first.split(/\s+/).pop() ?? '';
  const m = /^\s*([\p{L}][\p{L}'’\-]*)(?:[^\d]*?)['’]?(\d{4}|\d{2})\b/u.exec(shortCite);
  if (!last && m) last = m[1]!;
  if (!year && m) year = m[2]!.length === 2 ? expandTwoDigitYear(Number(m[2]), nowYear) : Number(m[2]);
  last = foldName(last).replace(/[^a-z]/g, '');
  return last && year ? `${last}|${year}` : '';
}

/** The author-year key as stored (0 = none). */
export function authorYearKey(text: string): number {
  if (!text) return 0;
  return fnv(text, 0) || 1;
}

/** Write one card's key and signature into a sigs.bin record. */
export function writeSig(view: DataView, offset: number, key: number, sig: ArrayLike<number>): void {
  view.setUint32(offset, key >>> 0, true);
  for (let k = 0; k < SIG_K; k++) view.setUint16(offset + 4 + k * 2, sig[k] ?? EMPTY, true);
}

/**
 * Fuzzy answer matching. A guess and every accepted form are reduced to
 * the same key (case, accents, punctuation, spacing, a leading article,
 * a plural s and common debate abbreviations all fall away), then
 * compared exactly, and failing that within a small typo budget that
 * grows with the answer's length. Short keys must match exactly, so a
 * two- or three-letter wrong answer never slides onto a real one.
 */

import type { Answer, Prompt } from './types.js';

/** Token rewrites applied to guesses and answers alike, so either side
 *  may use the short form. */
const ABBREVIATIONS: Record<string, string> = {
  cp: 'counterplan',
  cps: 'counterplan',
  k: 'kritik',
  ks: 'kritik',
  krit: 'kritik',
  critique: 'kritik',
  critik: 'kritik',
  da: 'disadvantage',
  das: 'disadvantage',
  disad: 'disadvantage',
  disads: 'disadvantage',
  t: 'topicality',
  fw: 'framework',
  perm: 'permutation',
  perms: 'permutation',
  condo: 'conditionality',
  us: 'united states',
  usa: 'united states',
  america: 'united states',
  uk: 'united kingdom',
  britain: 'united kingdom',
  un: 'united nations',
  eu: 'european union',
  v: 'versus',
  vs: 'versus',
  dept: 'department',
  govt: 'government',
  gov: 'government',
  intl: 'international',
  natl: 'national',
  '&': 'and',
  first: '1',
  '1st': '1',
  second: '2',
  '2nd': '2',
  third: '3',
  '3rd': '3',
  fourth: '4',
  '4th': '4',
  fifth: '5',
  '5th': '5',
  sixth: '6',
  '6th': '6',
  seventh: '7',
  '7th': '7',
  eighth: '8',
  '8th': '8',
  ninth: '9',
  '9th': '9',
  tenth: '10',
  '10th': '10',
};

const ARTICLES = new Set(['the', 'a', 'an']);

/** A rough singular. It only has to treat a guess and an answer the same
 *  way, so "counterplans" meets "counterplan"; it need not be English. */
function singular(tok: string): string {
  if (tok.length <= 3 || /\d/.test(tok)) return tok;
  if (tok.endsWith('ss') || tok.endsWith('us') || tok.endsWith('is')) return tok;
  if (tok.endsWith('ies') && tok.length > 4) return `${tok.slice(0, -3)}y`;
  if (tok.endsWith('s')) return tok.slice(0, -1);
  return tok;
}

/** The comparable form of an answer or a guess: lower case, no accents
 *  or punctuation, abbreviations spelled out, no spaces. */
export function normalizeAnswer(raw: string): string {
  const base = raw
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['‘’ʼ`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  if (!base) return '';
  let toks = base.split(' ');
  if (toks.length > 1 && ARTICLES.has(toks[0]!)) toks = toks.slice(1);
  const out: string[] = [];
  for (const t of toks) {
    // Own keys only: "constructor" must not find Object.prototype's.
    const full = Object.prototype.hasOwnProperty.call(ABBREVIATIONS, t) ? ABBREVIATIONS[t]! : t;
    for (const piece of full.split(' ')) out.push(singular(piece));
  }
  return out.join('');
}

/** How many single-character edits a match to a key of this length may
 *  absorb. Keys of four characters or fewer must match exactly. */
export function typoBudget(keyLength: number): number {
  if (keyLength <= 4) return 0;
  if (keyLength <= 7) return 1;
  return 2;
}

/** Optimal string alignment distance (Levenshtein plus adjacent swaps),
 *  giving up early once it is known to exceed `max`. */
export function editDistance(a: string, b: string, max = Infinity): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const n = b.length;
  let prev2 = new Array<number>(n + 1).fill(0);
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  let cur = new Array<number>(n + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    let rowMin = cur[0];
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2]! + 1);
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    [prev2, prev, cur] = [prev, cur, prev2];
  }
  return prev[n]!;
}

/** Every accepted key for an answer (its text and its aliases). */
export function answerKeys(answer: Answer): string[] {
  const keys = [answer.text, ...answer.aliases].map(normalizeAnswer).filter((k) => k.length > 0);
  return [...new Set(keys)];
}

const keyCache = new WeakMap<Prompt, { answer: Answer; key: string }[]>();

function keysOf(prompt: Prompt): { answer: Answer; key: string }[] {
  let keys = keyCache.get(prompt);
  if (!keys) {
    keys = prompt.answers.flatMap((answer) => answerKeys(answer).map((key) => ({ answer, key })));
    keyCache.set(prompt, keys);
  }
  return keys;
}

export interface MatchResult {
  answer: Answer;
  /** 0 for an exact (normalized) match. */
  distance: number;
}

/** The accepted answer a guess names, or null. An exact match always
 *  wins; otherwise the closest key within its typo budget, earlier
 *  answers winning ties. Two edits are allowed only when the lengths
 *  differ by at most one. */
export function matchAnswer(prompt: Prompt, guess: string): MatchResult | null {
  const g = normalizeAnswer(guess);
  if (!g) return null;
  const keys = keysOf(prompt);
  for (const k of keys) if (k.key === g) return { answer: k.answer, distance: 0 };
  // Short guesses must be exact: "cap" must not become "cat".
  if (g.length < 4) return null;
  let best: MatchResult | null = null;
  for (const k of keys) {
    // Two edits only between near-equal lengths, so a dropped prefix or
    // suffix ("ontology" for "deontology") is not taken as a typo.
    const budget = Math.min(typoBudget(k.key.length), typoBudget(g.length), Math.abs(k.key.length - g.length) >= 2 ? 1 : 2);
    if (budget === 0) continue;
    const d = editDistance(g, k.key, budget);
    if (d <= budget && (!best || d < best.distance)) best = { answer: k.answer, distance: d };
  }
  return best;
}

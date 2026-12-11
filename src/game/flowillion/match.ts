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
  if (keyLength <= 12) return 2;
  return 3;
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

/** Words that never identify an answer on their own. */
const STOPWORDS = new Set(['the', 'of', 'and', 'a', 'an', 'in', 'on', 'for', 'to', 'de', 'du', 'von', 'van', 'der', 'la', 'le', 'act', 'theory', 'united', 'states', 'department', 'national', 'secretary', 'office']);

/** The words of an answer (text and aliases), each normalized, that are
 *  long and specific enough to name it alone ("sartre" for "Jean-Paul Sartre"). */
function tokensOf(answer: Answer): string[] {
  const out = new Set<string>();
  for (const form of [answer.text, ...answer.aliases]) {
    for (const word of form.split(/[^A-Za-z0-9À-ž]+/)) {
      if (!word || STOPWORDS.has(word.toLowerCase())) continue;
      const t = normalizeAnswer(word);
      if (t.length >= 4) out.add(t);
    }
  }
  return [...out];
}

/** The initials of each multi-word form ("epa" for "Environmental Protection Agency"). */
function initialsOf(answer: Answer): string[] {
  const out = new Set<string>();
  for (const form of [answer.text, ...answer.aliases]) {
    const words = form.split(/[^A-Za-z0-9]+/).filter(Boolean);
    if (words.length < 2) continue;
    out.add(words.map((w) => w[0]!.toLowerCase()).join(''));
    const content = words.filter((w) => !STOPWORDS.has(w.toLowerCase()) || /^[A-Z]/.test(w));
    if (content.length >= 2) out.add(content.map((w) => w[0]!.toLowerCase()).join(''));
  }
  return [...out];
}

/** The single answer among `hits`, or null when they name two answers. */
function unique(hits: Answer[]): Answer | null {
  const set = new Set(hits);
  return set.size === 1 ? hits[0]! : null;
}

/** The accepted answer a guess names, or null. In order:
 *  1. an exact match of any form;
 *  2. the closest form within its typo budget (earlier answers win ties;
 *     big length gaps get one edit, so "ontology" is not "deontology");
 *  3. initials ("epa", "omb"), if they name one answer;
 *  4. one distinctive word of an answer ("sartre", "korsgaard"), exactly
 *     or with one typo, if it names one answer;
 *  5. the start of a form ("deontolog", "categorical imp"), at least five
 *     letters and half the form, if it names one answer;
 *  6. a guess that contains a whole form ("kants categorical imperative"),
 *     if it names one answer.
 *  Anything past step 1 has distance > 0, so the game shows it as a correction first. */
export function matchAnswer(prompt: Prompt, guess: string): MatchResult | null {
  const g = normalizeAnswer(guess);
  if (!g) return null;
  const keys = keysOf(prompt);
  for (const k of keys) if (k.key === g) return { answer: k.answer, distance: 0 };

  const raw = guess.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (raw.length >= 2 && raw.length <= 6) {
    // Whole initials, or (from three letters) their start: "epa" for
    // "Environmental Protection Agency Administrator".
    const hit = unique(prompt.answers.filter((a) => initialsOf(a).some((i) => i === raw || (raw.length >= 3 && i.startsWith(raw)))));
    if (hit) return { answer: hit, distance: 1 };
  }

  // Short guesses must otherwise be exact: "cap" must not become "cat".
  if (g.length < 4) return null;
  let best: MatchResult | null = null;
  for (const k of keys) {
    // A guess that is a clipped piece of the form ("ontology" in
    // "deontology") gets one edit at most; real typos get the full budget.
    const [short, long] = g.length <= k.key.length ? [g, k.key] : [k.key, g];
    const clipped = long.length - short.length >= 2 && long.includes(short);
    const budget = Math.min(typoBudget(k.key.length), typoBudget(g.length), clipped ? 1 : 3);
    if (budget === 0) continue;
    const d = editDistance(g, k.key, budget);
    if (d <= budget && (!best || d < best.distance)) best = { answer: k.answer, distance: d };
  }
  if (best) return best;

  const tokenHits = prompt.answers.filter((a) => tokensOf(a).some((t) => t === g || (t.length >= 6 && g.length >= 6 && editDistance(g, t, 1) <= 1)));
  const byToken = unique(tokenHits);
  if (byToken) return { answer: byToken, distance: 1 };

  // One distinctive word of a longer guess names an answer
  // ("the elections link" for Elections, "kant stuff" for Kant).
  const guessWords = guess.split(/[^A-Za-z0-9À-ž]+/).filter((w) => w.length >= 4 && !STOPWORDS.has(w.toLowerCase())).map(normalizeAnswer);
  if (guessWords.length > 1) {
    const wordHits = prompt.answers.filter((a) => {
      const own = new Set([...tokensOf(a), ...answerKeys(a)]);
      return guessWords.some((w) => own.has(w));
    });
    const byWord = unique(wordHits);
    if (byWord) return { answer: byWord, distance: 1 };
  }

  if (g.length >= 5) {
    const prefixHits = keys.filter((k) => k.key.startsWith(g) && g.length * 2 >= k.key.length).map((k) => k.answer);
    const byPrefix = unique(prefixHits);
    if (byPrefix) return { answer: byPrefix, distance: 1 };
    const inside = keys.filter((k) => k.key.length >= 5 && g.includes(k.key)).sort((x, y) => y.key.length - x.key.length);
    if (inside.length && unique(inside.filter((k) => k.key.length === inside[0]!.key.length).map((k) => k.answer))) {
      return { answer: inside[0]!.answer, distance: 1 };
    }
  }
  return generous(prompt, g);
}

/** Can `g` be spelled by taking the start of each word in order
 *  ("setcol" from settler colonialism, "natsec" from national security)?
 *  Words after the last one used may be left out. */
function wordPrefixes(g: string, words: readonly string[]): boolean {
  const memo = new Map<string, boolean>();
  const go = (i: number, j: number): boolean => {
    if (i === g.length) return j > 0;
    if (j >= words.length) return false;
    const id = `${i},${j}`;
    const hit = memo.get(id);
    if (hit !== undefined) return hit;
    const w = words[j]!;
    let ok = false;
    for (let n = Math.min(w.length, g.length - i); n >= 1 && !ok; n--) {
      if (g.startsWith(w.slice(0, n), i)) ok = go(i + n, j + 1);
    }
    if (!ok && j > 0 && STOPWORDS.has(w)) ok = go(i, j + 1);
    memo.set(id, ok);
    return ok;
  };
  return go(0, 0);
}

/** `g`'s letters appear in order in `key`, starting with its first letter. */
function subsequence(g: string, key: string): boolean {
  if (g[0] !== key[0]) return false;
  let i = 0;
  for (const ch of key) if (ch === g[i]) i++;
  return i === g.length;
}

/**
 * The last, generous pass, so short forms and sloppy typing still land:
 * shorthand built from word starts, the start of any form, the letters of
 * a form in order, or a looser typo budget (about a third of the length).
 * The cheapest reading wins; ties go to the earlier answer.
 */
function generous(prompt: Prompt, g: string): MatchResult | null {
  if (g.length < 3) return null;
  let best: { answer: Answer; cost: number } | null = null;
  const offer = (answer: Answer, cost: number): void => {
    if (!best || cost < best.cost) best = { answer, cost };
  };
  for (const answer of prompt.answers) {
    for (const form of [answer.text, ...answer.aliases]) {
      const key = normalizeAnswer(form);
      if (!key) continue;
      const words = form.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map((w) => normalizeAnswer(w) || w);
      if (words.length >= 2 && wordPrefixes(g, words)) offer(answer, 2);
      if (key.startsWith(g)) offer(answer, 3 + (key.length - g.length) / 100);
      if (g.length >= 4 && g.length * 10 >= key.length * 3 && subsequence(g, key)) offer(answer, 5 + (key.length - g.length) / 100);
      const allow = Math.max(1, Math.round(Math.max(g.length, key.length) * 0.25));
      if (g.length >= 5 && g[0] === key[0] && Math.abs(key.length - g.length) <= allow) {
        const d = editDistance(g, key, allow);
        if (d <= allow) offer(answer, 6 + d);
      }
    }
  }
  const pick = best as { answer: Answer; cost: number } | null;
  if (pick) return { answer: pick.answer, distance: Math.ceil(pick.cost) };
  return lucky(prompt, g);
}

/**
 * The lucky pass: a guess that is at least half like some form, or shares
 * a long word or word start with it, lands on that answer. It is meant to
 * be loose (a near guess sometimes sneaks onto the list; that is part of
 * the fun), but it has to be close to a real word or abbreviation.
 */
function lucky(prompt: Prompt, g: string): MatchResult | null {
  if (g.length < 5) return null;
  let best: { answer: Answer; score: number } | null = null;
  for (const answer of prompt.answers) {
    for (const form of [answer.text, ...answer.aliases]) {
      const key = normalizeAnswer(form);
      if (key.length < 5) continue;
      const longer = Math.max(key.length, g.length);
      let score = 1 - editDistance(g, key, longer) / longer;
      // A shared run of five or more letters counts for a lot.
      for (let n = Math.min(g.length, key.length); n >= 5; n--) {
        let found = false;
        for (let i = 0; i + n <= g.length && !found; i++) found = key.includes(g.slice(i, i + n));
        if (found) {
          if (n * 10 >= g.length * 6) score = Math.max(score, 0.45 + n / (longer * 2));
          break;
        }
      }
      if (!best || score > best.score) best = { answer, score };
    }
  }
  const pick = best as { answer: Answer; score: number } | null;
  return pick && pick.score >= 0.55 ? { answer: pick.answer, distance: 9 } : null;
}

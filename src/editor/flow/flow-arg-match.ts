/**
 * Recognise common debate arguments in a Flow entry. Pure: the library is
 * indexed once (buildArgIndex) and each entry is scored against it.
 *
 * Score for one pattern, before context:
 *   - trigger hits in the entry (whole tokens, after normalising case,
 *     punctuation, plurals and common abbreviations: "counterplan" = "cp",
 *     "politics" = "ptx"...). Phrases weigh more than single words; short
 *     words and words shared by several patterns weigh less.
 *   - TF-IDF cosine similarity with the pattern's example entries.
 * Then context:
 *   - the sheet's name names this argument's kind (+), or another kind (x0.7)
 *   - who made the entry: an argument usually made by the other side is
 *     unlikely (x0.55)
 *   - what it answers (the parent chain) is about the same kind (+), or is
 *     an argument this one usually answers (+)
 *   - other entries on the sheet are about the same kind (+)
 *
 * Confidence = 1 - e^(-1.4 * score). Only matches at or above
 * ARG_SHOW_THRESHOLD are returned: precision over recall, so a common word
 * alone ("limits" on a case sheet, a bare "perm") does not trigger.
 */
import type { ArgFamily, ArgPattern } from './arg-library/types.js';

export type ArgMatchSide = 'aff' | 'neg';

export interface ArgMatchContext {
  /** The entry's text. */
  text: string;
  /** Name of the sheet the entry is on. */
  sheetName?: string;
  /** Who made the entry (the side giving its speech). */
  side?: ArgMatchSide;
  /** Texts of what the entry answers, nearest first, up to the root. */
  parents?: readonly string[];
  /** Kinds of argument the sheet's other entries are about
   *  (sheetFamilyCounts); cache it per sheet version. */
  sheetFamilies?: ReadonlyMap<ArgFamily, number>;
}

export interface ArgMatch {
  pattern: ArgPattern;
  /** 0..1 */
  confidence: number;
  /** Triggers found in the entry (canonical form). */
  hits: string[];
}

export interface ArgMatchOptions {
  /** Lowest confidence returned (default ARG_SHOW_THRESHOLD). */
  minConfidence?: number;
  /** Most matches returned (default 3). */
  limit?: number;
}

/** Shown as a chip at or above this. */
export const ARG_SHOW_THRESHOLD = 0.55;
/** Offered as ghost text while answering at or above this. */
export const ARG_GHOST_THRESHOLD = 0.8;

// ── normalising ─────────────────────────────────────────────────────────

/** Spellings that mean the same thing on a flow, to one canonical token. */
const ALIASES: Readonly<Record<string, string>> = {
  counterplan: 'cp',
  cps: 'cp',
  disad: 'da',
  disadvantage: 'da',
  das: 'da',
  kritik: 'k',
  critique: 'k',
  ks: 'k',
  topicality: 't',
  alternative: 'alt',
  framework: 'fw',
  uniqueness: 'uq',
  conditionality: 'condo',
  conditional: 'condo',
  evidence: 'ev',
  permutation: 'perm',
  interpretation: 'interp',
  violation: 'vio',
  vi: 'vio',
  impx: 'impact',
  affirmative: 'aff',
  negative: 'neg',
  politics: 'ptx',
  political: 'ptx',
  advantage: 'adv',
  squo: 'sq',
  skepticism: 'skep',
  nonunique: 'nuq',
  extinction: 'extinct',
  because: 'bc',
};

const STOPWORDS = new Set(
  (
    'a an the of to in on for and or but is are was were be been being it its this that these those with as at by from ' +
    'we our us they their them you your he she his her not no do does did can will would should could have has had so if ' +
    'then than there here which who what when why how all any some more most very just also into about up out over ' +
    'under bc b c w vs v one two only even still just me my i'
  ).split(' '),
);

function stem(token: string): string {
  if (token.length > 4 && token.endsWith('ies')) return `${token.slice(0, -3)}y`;
  if (token.length > 3 && token.endsWith('s') && !token.endsWith('ss') && !token.endsWith('us') && !token.endsWith('is')) {
    return token.slice(0, -1);
  }
  return token;
}

function canonical(raw: string): string {
  const direct = ALIASES[raw];
  if (direct) return direct;
  const stemmed = stem(raw);
  return ALIASES[stemmed] ?? stemmed;
}

/** Lower-case canonical tokens of `text`, in order. */
export function argTokens(text: string): string[] {
  const lower = String(text ?? '')
    .toLowerCase()
    .replace(/[’'`]/g, '')
    // c.p. -> cp, but keep "1.5" apart from words around it
    .replace(/([a-z])\.(?=[a-z]\b|[a-z]\.)/g, '$1')
    // non-unique -> nonunique, over-limits -> overlimits
    .replace(/([a-z])-(?=[a-z])/g, '$1');
  const out: string[] = [];
  for (const raw of lower.split(/[^a-z0-9]+/)) {
    if (raw) out.push(canonical(raw));
  }
  return out;
}

function isContent(token: string): boolean {
  return !STOPWORDS.has(token) && !/^\d+$/.test(token);
}

// ── index ───────────────────────────────────────────────────────────────

interface TriggerRef {
  pattern: number;
  tokens: string[];
  key: string;
  weight: number;
}

interface HintRef {
  pattern: number;
  tokens: string[];
}

export interface ArgIndex {
  readonly patterns: readonly ArgPattern[];
  /** First token -> triggers starting with it. */
  readonly triggers: ReadonlyMap<string, readonly TriggerRef[]>;
  /** First token -> sheet hints starting with it. */
  readonly hints: ReadonlyMap<string, readonly HintRef[]>;
  /** Token -> idf over the examples. */
  readonly idf: ReadonlyMap<string, number>;
  /** Token -> postings (pattern, example, weight) over normalised example vectors. */
  readonly postings: ReadonlyMap<string, readonly { pattern: number; example: number; weight: number }[]>;
  readonly byId: ReadonlyMap<string, number>;
}

function triggerWeight(tokens: readonly string[], sharedBy: number): number {
  const content = tokens.filter(isContent);
  let weight: number;
  if (tokens.length >= 2) weight = 0.7 + 0.15 * Math.min(3, Math.max(1, content.length));
  else {
    const word = tokens[0] ?? '';
    // A lone word, however distinctive, stays under the threshold (0.5 ->
    // 0.50) until the sheet, side, parent or wording backs it up.
    weight = word.length >= 5 ? 0.5 : word.length >= 3 ? 0.4 : 0.28;
  }
  return weight / Math.sqrt(Math.max(1, sharedBy));
}

export function buildArgIndex(patterns: readonly ArgPattern[]): ArgIndex {
  // How many patterns share each canonical trigger.
  const shared = new Map<string, Set<number>>();
  const triggerTokens: { pattern: number; tokens: string[]; key: string }[] = [];
  patterns.forEach((pattern, p) => {
    const seen = new Set<string>();
    for (const trigger of pattern.triggers ?? []) {
      const tokens = argTokens(trigger);
      const key = tokens.join(' ');
      if (!key || seen.has(key)) continue;
      seen.add(key);
      triggerTokens.push({ pattern: p, tokens, key });
      let set = shared.get(key);
      if (!set) shared.set(key, (set = new Set()));
      set.add(p);
    }
  });
  const triggers = new Map<string, TriggerRef[]>();
  for (const t of triggerTokens) {
    const ref: TriggerRef = { ...t, weight: triggerWeight(t.tokens, shared.get(t.key)?.size ?? 1) };
    const first = t.tokens[0]!;
    const list = triggers.get(first);
    if (list) list.push(ref);
    else triggers.set(first, [ref]);
  }

  const hints = new Map<string, HintRef[]>();
  patterns.forEach((pattern, p) => {
    for (const hint of pattern.sheetHints ?? []) {
      const tokens = argTokens(hint);
      if (tokens.length === 0) continue;
      const list = hints.get(tokens[0]!);
      if (list) list.push({ pattern: p, tokens });
      else hints.set(tokens[0]!, [{ pattern: p, tokens }]);
    }
  });

  // TF-IDF over every example entry.
  const docs: { pattern: number; example: number; tf: Map<string, number> }[] = [];
  patterns.forEach((pattern, p) => {
    (pattern.examples ?? []).forEach((example, e) => {
      const tf = new Map<string, number>();
      for (const token of argTokens(example)) if (isContent(token)) tf.set(token, (tf.get(token) ?? 0) + 1);
      if (tf.size > 0) docs.push({ pattern: p, example: e, tf });
    });
  });
  const df = new Map<string, number>();
  for (const doc of docs) for (const token of doc.tf.keys()) df.set(token, (df.get(token) ?? 0) + 1);
  const idf = new Map<string, number>();
  for (const [token, count] of df) idf.set(token, Math.log((docs.length + 1) / (count + 1)) + 1);
  const postings = new Map<string, { pattern: number; example: number; weight: number }[]>();
  for (const doc of docs) {
    let norm = 0;
    const weights = new Map<string, number>();
    for (const [token, count] of doc.tf) {
      const w = (1 + Math.log(count)) * (idf.get(token) ?? 1);
      weights.set(token, w);
      norm += w * w;
    }
    norm = Math.sqrt(norm) || 1;
    for (const [token, w] of weights) {
      const list = postings.get(token);
      const posting = { pattern: doc.pattern, example: doc.example, weight: w / norm };
      if (list) list.push(posting);
      else postings.set(token, [posting]);
    }
  }

  const byId = new Map<string, number>();
  patterns.forEach((pattern, p) => byId.set(pattern.id, p));
  return { patterns, triggers, hints, idf, postings, byId };
}

// ── scoring ─────────────────────────────────────────────────────────────

interface TriggerHits {
  /** pattern -> weights of its distinct hits */
  weights: Map<number, number[]>;
  keys: Map<number, string[]>;
  /** pattern -> it has a phrase (2+ token) hit */
  phrase: Set<number>;
}

function findTriggers(index: ArgIndex, tokens: readonly string[]): TriggerHits {
  const weights = new Map<number, number[]>();
  const keys = new Map<number, string[]>();
  const phrase = new Set<number>();
  for (let i = 0; i < tokens.length; i += 1) {
    const refs = index.triggers.get(tokens[i]!);
    if (!refs) continue;
    for (const ref of refs) {
      const n = ref.tokens.length;
      if (i + n > tokens.length) continue;
      let ok = true;
      for (let k = 1; k < n; k += 1) {
        if (tokens[i + k] !== ref.tokens[k]) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      const seen = keys.get(ref.pattern);
      if (seen?.includes(ref.key)) continue;
      if (seen) seen.push(ref.key);
      else keys.set(ref.pattern, [ref.key]);
      const list = weights.get(ref.pattern);
      if (list) list.push(ref.weight);
      else weights.set(ref.pattern, [ref.weight]);
      if (n >= 2) phrase.add(ref.pattern);
    }
  }
  return { weights, keys, phrase };
}

/** Best hit plus a share of the others; a phrase that contains a single
 *  word hit ("perm do both" and "perm") counts mostly once. */
function combine(weights: readonly number[]): number {
  const sorted = [...weights].sort((a, b) => b - a);
  let total = sorted[0] ?? 0;
  for (let i = 1; i < sorted.length; i += 1) total += 0.3 * sorted[i]!;
  return Math.min(1.6, total);
}

function patternsHinted(index: ArgIndex, tokens: readonly string[]): Set<number> {
  const out = new Set<number>();
  for (let i = 0; i < tokens.length; i += 1) {
    for (const ref of index.hints.get(tokens[i]!) ?? []) {
      const n = ref.tokens.length;
      let ok = i + n <= tokens.length;
      for (let k = 1; ok && k < n; k += 1) ok = tokens[i + k] === ref.tokens[k];
      if (ok) out.add(ref.pattern);
    }
  }
  return out;
}

function similarities(index: ArgIndex, tokens: readonly string[]): Map<number, number> {
  const tf = new Map<string, number>();
  for (const token of tokens) if (isContent(token) && index.idf.has(token)) tf.set(token, (tf.get(token) ?? 0) + 1);
  const best = new Map<number, number>();
  if (tf.size === 0) return best;
  let norm = 0;
  const query = new Map<string, number>();
  for (const [token, count] of tf) {
    const w = (1 + Math.log(count)) * index.idf.get(token)!;
    query.set(token, w);
    norm += w * w;
  }
  // Content words the library has never seen still dilute the match.
  for (const token of tokens) if (isContent(token) && !index.idf.has(token)) norm += 1;
  norm = Math.sqrt(norm) || 1;
  const dots = new Map<string, { dot: number; shared: number }>();
  for (const [token, w] of query) {
    for (const posting of index.postings.get(token) ?? []) {
      const key = `${posting.pattern}:${posting.example}`;
      const hit = dots.get(key);
      if (hit) {
        hit.dot += (w / norm) * posting.weight;
        hit.shared += 1;
      } else dots.set(key, { dot: (w / norm) * posting.weight, shared: 1 });
    }
  }
  // One shared word is the trigger's job; similarity needs two or more.
  for (const [key, { dot, shared }] of dots) {
    if (shared < 2) continue;
    const p = Number(key.slice(0, key.indexOf(':')));
    if (dot > (best.get(p) ?? 0)) best.set(p, dot);
  }
  return best;
}

/** Kinds of argument the given texts are about (by trigger hits), for
 *  ArgMatchContext.sheetFamilies. */
export function sheetFamilyCounts(index: ArgIndex, texts: Iterable<string>, max = 120): Map<ArgFamily, number> {
  const counts = new Map<ArgFamily, number>();
  let n = 0;
  for (const text of texts) {
    if (n++ >= max) break;
    const hits = findTriggers(index, argTokens(text));
    const families = new Set<ArgFamily>();
    for (const [p, weights] of hits.weights) if (combine(weights) >= 0.45) families.add(index.patterns[p]!.family);
    for (const family of families) counts.set(family, (counts.get(family) ?? 0) + 1);
  }
  return counts;
}

export function matchArguments(index: ArgIndex, ctx: ArgMatchContext, options: ArgMatchOptions = {}): ArgMatch[] {
  const minConfidence = options.minConfidence ?? ARG_SHOW_THRESHOLD;
  const limit = options.limit ?? 3;
  const tokens = argTokens(ctx.text);
  if (tokens.length === 0 || index.patterns.length === 0) return [];

  const hits = findTriggers(index, tokens);
  const sims = similarities(index, tokens);

  const candidates = new Set<number>(hits.weights.keys());
  for (const [p, sim] of sims) if (sim >= 0.5) candidates.add(p);
  if (candidates.size === 0) return [];

  const sheetTokens = ctx.sheetName ? argTokens(ctx.sheetName) : [];
  const hinted = sheetTokens.length > 0 ? patternsHinted(index, sheetTokens) : new Set<number>();
  const hintedFamilies = new Set<ArgFamily>();
  for (const p of hinted) hintedFamilies.add(index.patterns[p]!.family);

  // What the entry answers: kinds and arguments found up the chain.
  const parentFamilies = new Set<ArgFamily>();
  const parentIds = new Set<string>();
  for (const parent of (ctx.parents ?? []).slice(0, 4)) {
    const parentHits = findTriggers(index, argTokens(parent));
    for (const [p, weights] of parentHits.weights) {
      if (combine(weights) < 0.45) continue;
      parentFamilies.add(index.patterns[p]!.family);
      parentIds.add(index.patterns[p]!.id);
    }
  }

  const scored: { p: number; score: number; phrase: boolean }[] = [];
  for (const p of candidates) {
    const pattern = index.patterns[p]!;
    const trigger = combine(hits.weights.get(p) ?? []);
    const sim = sims.get(p) ?? 0;
    let score = trigger + (sim >= 0.25 ? 0.7 * sim : 0);
    if (trigger === 0) score = 0.7 * sim; // examples alone: needs a close match

    if (hinted.has(p)) score += 0.2;
    if (parentFamilies.has(pattern.family)) score += 0.1;
    if (pattern.relatedIds?.some((id) => parentIds.has(id))) score += 0.15;
    else {
      for (const id of parentIds) {
        const q = index.byId.get(id);
        if (q !== undefined && index.patterns[q]!.relatedIds?.includes(pattern.id)) {
          score += 0.15;
          break;
        }
      }
    }
    if ((ctx.sheetFamilies?.get(pattern.family) ?? 0) >= 2) score += 0.08;

    if (hintedFamilies.size > 0 && !hinted.has(p) && !hintedFamilies.has(pattern.family)) score *= 0.7;
    if (ctx.side && pattern.side !== 'either' && pattern.side !== ctx.side) score *= 0.55;

    scored.push({ p, score, phrase: hits.phrase.has(p) });
  }
  scored.sort((a, b) => b.score - a.score);

  // Two patterns of a kind tied on the same bare word ("perm"): say nothing.
  const [first, second] = scored;
  if (
    first &&
    second &&
    !first.phrase &&
    first.score - second.score < 0.05 &&
    index.patterns[first.p]!.family === index.patterns[second.p]!.family
  ) {
    return [];
  }

  const out: ArgMatch[] = [];
  for (const { p, score } of scored) {
    const confidence = 1 - Math.exp(-1.4 * score);
    if (confidence < minConfidence) break;
    out.push({ pattern: index.patterns[p]!, confidence, hits: [...(hits.keys.get(p) ?? [])] });
    if (out.length >= limit) break;
  }
  return out;
}

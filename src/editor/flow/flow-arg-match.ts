/**
 * Recognise common debate arguments in a Flow entry. Pure: the library is
 * indexed once (buildArgIndex) and each entry is scored against it.
 *
 * Text is normalised the way debaters write: case, punctuation, plurals,
 * abbreviations ("counterplan" = "cp", "n/l" = "no link", "k2" = "key
 * to"), arrows, a trailing card cite ("– Royal 10") and near-misspellings
 * of library words.
 *
 * Score for one pattern, before context:
 *   - trigger hits in the entry (the library's triggers plus aliases.ts).
 *     Phrases and debate jargon ("pdcp", "tva") weigh more than single
 *     words; short words and words shared by several patterns weigh less.
 *   - TF-IDF cosine similarity with the pattern's example entries.
 *   - optional: meaning (cosine of sentence embeddings, see
 *     flow-arg-meaning.ts), which can confirm a weak keyword match or
 *     find one with no keyword at all, only when it is close.
 * Then context:
 *   - the kind of sheet (T, framework, a K, a CP, a DA, case, theory...)
 *     matches this argument's kind (+), or is another kind (x)
 *   - who made the entry: an argument usually made by the other side is
 *     unlikely (x)
 *   - what it answers (the parent chain) is about the same kind (+), or is
 *     an argument this one usually answers (+)
 *   - other entries on the sheet are about the same kind (+)
 *   - long entries mostly made of words the library never uses (a card
 *     tag, a case claim) count less (x)
 *
 * Confidence = 1 - e^(-1.4 * score). Only matches at or above
 * ARG_SHOW_THRESHOLD are returned: precision over recall, so a common word
 * alone ("limits" on a case sheet, a bare "perm") does not trigger.
 */
import type { ArgFamily, ArgPattern } from './arg-library/types.js';
import { ARG_ALIASES, type ArgAlias } from './arg-library/aliases.js';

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
  /** Meaning similarity of the entry to each pattern (id -> cosine), from
   *  argMeaningScores. Absent: keywords only. */
  meaning?: ReadonlyMap<string, number>;
}

/** Shown as a chip at or above this. */
export const ARG_SHOW_THRESHOLD = 0.62;
/** Offered as ghost text while answering at or above this. */
export const ARG_GHOST_THRESHOLD = 0.8;

// ── normalising ─────────────────────────────────────────────────────────

/** Spellings that mean the same thing on a flow, to one canonical token. */
const ALIASES: Readonly<Record<string, string>> = {
  counterplan: 'cp',
  counterplans: 'cp',
  cps: 'cp',
  disad: 'da',
  disadvantage: 'da',
  das: 'da',
  kritik: 'k',
  kritic: 'k',
  critique: 'k',
  ks: 'k',
  topicality: 't',
  topicalty: 't',
  alternative: 'alt',
  framework: 'fw',
  framwork: 'fw',
  uniqueness: 'uq',
  uniq: 'uq',
  unique: 'uq',
  conditionality: 'condo',
  conditional: 'condo',
  conditionally: 'condo',
  dispositional: 'dispo',
  dispositionality: 'dispo',
  evidence: 'ev',
  evid: 'ev',
  evi: 'ev',
  permutation: 'perm',
  interpretation: 'interp',
  violation: 'vio',
  vi: 'vio',
  impx: 'impact',
  imp: 'impact',
  affirmative: 'aff',
  negative: 'neg',
  politics: 'ptx',
  political: 'ptx',
  advantage: 'adv',
  squo: 'sq',
  skepticism: 'skep',
  skeptic: 'skep',
  nonunique: 'nuq',
  nu: 'nuq',
  nonuq: 'nuq',
  extinction: 'extinct',
  because: 'bc',
  gd: 'good',
  bd: 'bad',
  cuz: 'bc',
  bcuz: 'bc',
  reas: 'reasonability',
  reasonabilty: 'reasonability',
  reasonibility: 'reasonability',
  reasonablity: 'reasonability',
  edu: 'education',
  educational: 'education',
  pred: 'predictability',
  predictable: 'predictability',
  lim: 'limit',
  limiting: 'limit',
  solv: 'solvency',
  sol: 'solvency',
  argument: 'arg',
  theo: 'theory',
  outweighs: 'outweigh',
  outweighed: 'outweigh',
  severance: 'sever',
  severence: 'sever',
  severing: 'sever',
  intrinsicness: 'intrinsic',
  economy: 'econ',
  economic: 'econ',
  hegemony: 'heg',
  utilitarianism: 'util',
  utilitarian: 'util',
  government: 'govt',
  gov: 'govt',
  capitalism: 'cap',
  capitalist: 'cap',
  neoliberalism: 'neolib',
  neoliberal: 'neolib',
  securitization: 'securitize',
  antiblackness: 'afropess',
  afropessimism: 'afropess',
  psychoanalysis: 'psycho',
  anthropocentrism: 'anthro',
  ontological: 'ontology',
  epistemological: 'epistemology',
  epistemic: 'epistemology',
  deontological: 'deontology',
  consequentialist: 'consequentialism',
  // Shorthand and typos seen in real flowing (tests/editor/fixtures/arg-eval/realistic.ts).
  elex: 'election',
  elec: 'election',
  cond: 'condo',
  grnd: 'ground',
  nuke: 'nuclear',
  nuc: 'nuclear',
  prob: 'probability',
  mag: 'magnitude',
  spnding: 'spending',
  spend: 'spending',
  bth: 'both',
  topicallity: 't',
  conditionalty: 'condo',
  ableist: 'ableism',
  ablism: 'ableism',
};

/** Shorthand that stands for a phrase: expanded so it hits the phrase. */
const EXPANSIONS: Readonly<Record<string, readonly string[]>> = {
  k2: ['key', 'to'],
  kt: ['key', 'to'],
  key2: ['key', 'to'],
  pdb: ['perm', 'do', 'both'],
  pdcp: ['perm', 'do', 'cp'],
  dbth: ['do', 'both'],
  pdbth: ['perm', 'do', 'both'],
  setcol: ['set', 'col'],
  nl: ['no', 'link'],
  lt: ['link', 'turn'],
  ni: ['no', 'impact'],
  wm: ['we', 'meet'],
  tc: ['turn', 'case'],
  ww: ['winners', 'win'],
  dtd: ['drop', 'the', 'debater'],
  dta: ['drop', 'the', 'arg'],
  rta: ['reject', 'the', 'arg'],
  ow: ['outweigh'],
  tod: ['try', 'or', 'die'],
  jk: ['judge', 'kick'],
  ssd: ['switch', 'side'],
  rob: ['role', 'of', 'the', 'ballot'],
  rotb: ['role', 'of', 'the', 'ballot'],
  roj: ['role', 'of', 'the', 'judge'],
  vtl: ['value', 'to', 'life'],
  aoi: ['all', 'other', 'instances'],
  cow: ['case', 'outweigh'],
  ptiv: ['plan', 'text', 'in', 'a', 'vacuum'],
  perfcon: ['perf', 'con'],
  xrisk: ['existential', 'risk'],
  cba: ['cost', 'benefit'],
};

/** "x/y" shorthand on a flow (before the slash splits it). */
const SLASHES: Readonly<Record<string, string>> = {
  'n/u': 'nonunique',
  'n/q': 'nonunique',
  'u/q': 'uq',
  'n/l': 'no link',
  'l/t': 'link turn',
  'i/t': 'impact turn',
  'n/i': 'no impact',
  'w/m': 'we meet',
  'c/i': 'counter interp',
  'o/w': 'outweigh',
  't/c': 'turn case',
  'a/c': 'alt cause',
  'v/c': 'value criterion',
  'l/u': 'link uniqueness',
  'o/d': 'offense defense',
  's/o': 'solvency takeout',
  'b/c': 'bc',
  'w/o': 'without',
  'd/t': 'double turn',
};

const STOPWORDS = new Set(
  (
    'a an the of to in on for and or but is are was were be been being it its this that these those with as at by from ' +
    'we our us they their them you your he she his her not no do does did can will would should could have has had so if ' +
    'then than there here which who what when why how all any some more most very just also into about up out over ' +
    'under bc b c w vs v one two only even still just me my i without'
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

/** Author-date card cites flowed after a tag: "– Royal 10", "- Smith and
 *  Lee 19", "(Kim '21)", "Mearsheimer 2014". */
const CITE_TAIL =
  /(?:\s*[-–—:,(]\s*|\s+)[A-Z][A-Za-z'’.]+(?:\s+(?:et\s+al\.?|and|&)\s*(?:[A-Z][A-Za-z'’.]+)?)?\s*,?\s*(?:['’]?(?:19|20)?\d{2}|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)\)?\s*$/;

/** The entry text without a trailing card cite. */
const CITE_SCAN = 120;

export function stripCite(text: string): string {
  const s = String(text ?? '');
  // Only the last CITE_SCAN chars can hold a cite: scanning a bounded tail
  // keeps the regex linear on long whitespace runs.
  const end = s.trimEnd();
  const from = Math.max(0, end.length - CITE_SCAN);
  const m = CITE_TAIL.exec(end.slice(from));
  if (!m) return s;
  const at = from + m.index;
  // Keep a bare "Smith 19" entry (a cite alone has nothing else to match).
  if (at === 0 || !/[A-Za-z]/.test(s.slice(0, at))) return s;
  return s.slice(0, at);
}

/** The entry ends in a card cite: it is a card's tag (their own evidence),
 *  rarely a stock argument. */
export function hasCite(text: string): boolean {
  return stripCite(text) !== String(text ?? '');
}

/** Words of a note about the round rather than an argument ("2AC read 3
 *  we meets", "they conceded the value", "ask: who enforces"). */
const META_WORDS = new Set([
  '1nc', '2nc', '1nr', '2nr', '1ac', '2ac', '1ar', '2ar', 'conceded', 'concede', 'concession', 'dropped', 'drop',
  'ask', 'asked', 'read', 'extend', 'extended', 'cx', 'cross', 'summary', 'speech', 'speeches', 'flow',
]);

/** Kind words inside an entry ("fw: util"). */
const ENTRY_KIND_WORDS: Readonly<Record<string, ArgFamily>> = {
  fw: 'framework',
  k: 'kritik',
  cp: 'counterplan',
  da: 'disad',
  theory: 'theory',
};

/** Words that make a theory entry about a practice being good or bad. */
const VERDICT_WORDS = new Set([
  'bad', 'good', 'gd', 'legit', 'illegit', 'illegitimate', 'abusive', 'abuse', 'cheat', 'cheating', 'voter', 'theory',
  'reject', 'unfair', 'fair', 'ok', 'fine',
]);

/** Lower-case canonical tokens of `text`, in order. */
export function argTokens(text: string): string[] {
  const lower = stripCite(text)
    .toLowerCase()
    .replace(/[’'`]/g, '')
    // arrows and comparisons separate words ("condo -> skew", "reas>ci")
    .replace(/-+>|=+>|→|⇒|<-+|[<>=+~]/g, ' ')
    // n/u, l/t, w/m ... before the slash splits them
    .replace(/\b([a-z])\/([a-z])\b/g, (whole: string) => ` ${SLASHES[whole] ?? whole.replace('/', ' ')} `)
    .replace(/\bw\//g, ' ')
    // c.p. -> cp, but keep "1.5" apart from words around it
    .replace(/([a-z])\.(?=[a-z]\b|[a-z]\.)/g, '$1')
    // non-unique -> nonunique, over-limits -> overlimits; "t-subs" and
    // "k-aff" stay two words (a one-letter kind before the hyphen)
    .replace(/\b([a-z]{2,})-(?=[a-z])/g, '$1');
  const out: string[] = [];
  for (const raw of lower.split(/[^a-z0-9]+/)) {
    if (!raw) continue;
    const expanded = EXPANSIONS[raw] ?? EXPANSIONS[stem(raw)];
    if (expanded) {
      for (const token of expanded) out.push(canonical(token));
      continue;
    }
    out.push(canonical(raw));
  }
  return out;
}

function isContent(token: string): boolean {
  return !STOPWORDS.has(token) && !/^\d+$/.test(token);
}

// ── sheets ──────────────────────────────────────────────────────────────

/** Words in a sheet name that say what kind of argument the sheet holds. */
const SHEET_WORDS: ReadonlyArray<readonly [ArgFamily, readonly string[]]> = [
  ['topicality', ['t', 'topicality']],
  ['framework', ['fw', 'usfg']],
  ['theory', ['theory', 'condo', 'dispo', 'aspec', 'ospec', 'spec', 'disclosure', 'shell', 'perfcon']],
  [
    'kritik',
    ['k', 'cap', 'security', 'setcol', 'afropess', 'biopower', 'biopolitic', 'psycho', 'baudrillard', 'neolib', 'anthro', 'militarism', 'fem', 'queer', 'decol'],
  ],
  ['counterplan', ['cp', 'pic', 'pik', 'consult', 'lopez']],
  ['disad', ['da', 'ptx', 'elections', 'election', 'midterm', 'spending', 'fedism', 'federalism', 'tradeoff', 'rider', 'bizcon']],
  ['case', ['case', 'adv', '1ac', 'solvency', 'inherency', 'harm', 'contention', 'aff']],
  ['ld', ['value', 'criterion', 'nc', 'ac', 'standard', 'vc']],
  ['pf', ['pro', 'con', 'summary', 'rebuttal', 'ff']],
];

/** Kinds of argument a sheet named this way holds (empty: no idea). A
 *  kind word ("DA", "CP", "K", "Adv") decides over topic words. */
export function sheetKinds(sheetName: string): Set<ArgFamily> {
  const tokens = new Set(argTokens(sheetName));
  const out = new Set<ArgFamily>();
  for (const [family, words] of SHEET_WORDS) if (words.some((w) => tokens.has(w))) out.add(family);
  // "Econ DA" is a DA, not the econ advantage; "States CP" is a CP.
  if (out.has('disad') || out.has('counterplan') || out.has('kritik')) out.delete('case');
  return out;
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
  /** Every token the library uses (spelling fixes snap to these). */
  readonly vocab: ReadonlySet<string>;
  /** Per pattern: its examples, aliases included (meaning texts). */
  readonly examples: readonly (readonly string[])[];
  /** Misspelt token -> fixed token (or '' for none); filled lazily. */
  readonly spelling: Map<string, string>;
}

export interface ArgIndexOptions {
  /** Extra triggers and examples by id (default ARG_ALIASES). */
  aliases?: Readonly<Record<string, ArgAlias>>;
}

function triggerWeight(tokens: readonly string[], sharedBy: number, strong: boolean): number {
  const content = tokens.filter(isContent);
  let weight: number;
  if (strong) weight = tokens.length >= 2 ? 1.05 : 0.9;
  else if (tokens.length >= 2) weight = 0.7 + 0.15 * Math.min(3, Math.max(1, content.length));
  else {
    const word = tokens[0] ?? '';
    // A lone word, however distinctive, stays under the threshold (0.5 ->
    // 0.50) until the sheet, side, parent or wording backs it up.
    weight = word.length >= 5 ? 0.5 : word.length >= 3 ? 0.4 : 0.28;
  }
  return weight / Math.sqrt(Math.max(1, sharedBy));
}

export function buildArgIndex(patterns: readonly ArgPattern[], options: ArgIndexOptions = {}): ArgIndex {
  const aliases = options.aliases ?? ARG_ALIASES;
  // Long spellings that canonicalise to short ones ("conditionality" ->
  // "condo") are spelling targets too.
  const vocab = new Set<string>(Object.keys(ALIASES).filter((w) => w.length >= 5));
  const addVocab = (tokens: readonly string[]): void => {
    for (const t of tokens) if (isContent(t) && t.length >= 3) vocab.add(t);
  };
  // How many patterns share each canonical trigger.
  const shared = new Map<string, Set<number>>();
  const triggerTokens: { pattern: number; tokens: string[]; key: string; strong: boolean }[] = [];
  const allExamples: string[][] = [];
  patterns.forEach((pattern, p) => {
    const alias = aliases[pattern.id] ?? {};
    const strongKeys = new Set((alias.strong ?? []).map((s) => argTokens(s).join(' ')));
    const seen = new Set<string>();
    for (const trigger of [...(pattern.triggers ?? []), ...(alias.triggers ?? []), ...(alias.strong ?? [])]) {
      const tokens = argTokens(trigger);
      const key = tokens.join(' ');
      if (!key || seen.has(key)) continue;
      seen.add(key);
      addVocab(tokens);
      triggerTokens.push({ pattern: p, tokens, key, strong: strongKeys.has(key) });
      let set = shared.get(key);
      if (!set) shared.set(key, (set = new Set()));
      set.add(p);
    }
    allExamples.push([...(pattern.examples ?? []), ...(alias.examples ?? [])]);
    addVocab(argTokens(pattern.name));
  });
  const triggers = new Map<string, TriggerRef[]>();
  for (const t of triggerTokens) {
    const ref: TriggerRef = { pattern: t.pattern, tokens: t.tokens, key: t.key, weight: triggerWeight(t.tokens, shared.get(t.key)?.size ?? 1, t.strong) };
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
  allExamples.forEach((examples, p) => {
    examples.forEach((example, e) => {
      const tf = new Map<string, number>();
      const tokens = argTokens(example);
      addVocab(tokens);
      for (const token of tokens) if (isContent(token)) tf.set(token, (tf.get(token) ?? 0) + 1);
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
  return { patterns, triggers, hints, idf, postings, byId, vocab, examples: allExamples, spelling: new Map() };
}

// ── spelling ────────────────────────────────────────────────────────────

/** Edit distance (with transpositions), stopping early above `max`. */
function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const prev2 = new Array<number>(b.length + 1).fill(0);
  let prev = Array.from({ length: b.length + 1 }, (_x, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    const cur = new Array<number>(b.length + 1);
    cur[0] = i;
    let rowMin = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2]! + 1);
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    for (let j = 0; j <= b.length; j += 1) prev2[j] = prev[j]!;
    prev = cur;
  }
  return prev[b.length]!;
}

/** A misspelt library word ("condtionality", "reasonablity") to the word;
 *  only long words, only one clear nearest word. */
function fixSpelling(index: ArgIndex, token: string): string {
  if (token.length < 6 || index.vocab.has(token) || !isContent(token) || /\d/.test(token)) return token;
  const cached = index.spelling.get(token);
  if (cached !== undefined) return cached || token;
  const max = token.length >= 9 ? 2 : 1;
  let best = '';
  let bestD = max + 1;
  let tie = false;
  for (const word of index.vocab) {
    if (word.length < 5 || Math.abs(word.length - token.length) > max) continue;
    const d = editDistance(token, word, max);
    if (d < bestD) {
      bestD = d;
      best = word;
      tie = false;
    } else if (d === bestD) tie = true;
  }
  const fixed = bestD <= max && !tie ? best : '';
  if (index.spelling.size > 5000) index.spelling.clear();
  index.spelling.set(token, fixed);
  return fixed || token;
}

/** argTokens plus spelling fixes against the library's words. */
export function entryTokens(index: ArgIndex, text: string): string[] {
  const tokens = argTokens(text);
  // Spelling fixes scan the vocabulary: only for flow-sized entries, and
  // only their first SPELL_MAX_TOKENS words.
  if (String(text ?? '').length > SPELL_MAX_CHARS) return tokens;
  return tokens.map((t, i) => (i < SPELL_MAX_TOKENS ? canonical(fixSpelling(index, t)) : t));
}

const SPELL_MAX_CHARS = 600;
const SPELL_MAX_TOKENS = 80;

// ── scoring ─────────────────────────────────────────────────────────────

interface TriggerHits {
  /** pattern -> weights of its distinct hits */
  weights: Map<number, number[]>;
  keys: Map<number, string[]>;
  /** pattern -> it has a phrase (2+ token) or jargon hit */
  phrase: Set<number>;
  /** token positions covered by any hit */
  covered: Set<number>;
}

function findTriggers(index: ArgIndex, tokens: readonly string[]): TriggerHits {
  const weights = new Map<number, number[]>();
  const keys = new Map<number, string[]>();
  const phrase = new Set<number>();
  const covered = new Set<number>();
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
      for (let k = 0; k < n; k += 1) covered.add(i + k);
      const seen = keys.get(ref.pattern);
      if (seen?.includes(ref.key)) continue;
      if (seen) seen.push(ref.key);
      else keys.set(ref.pattern, [ref.key]);
      const list = weights.get(ref.pattern);
      if (list) list.push(ref.weight);
      else weights.set(ref.pattern, [ref.weight]);
      if (n >= 2 || ref.weight >= 0.6) phrase.add(ref.pattern);
    }
  }
  return { weights, keys, phrase, covered };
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

/** Scoring constants (exported for the calibration tests). */
export const ARG_TUNING = {
  /** Meaning cosine below this adds nothing to a keyword match. */
  meaningFloor: 0.7,
  /** Score added per unit of cosine above the floor. */
  meaningWeight: 0.6,
  /** A pattern with no keyword evidence needs this cosine to be ranked. */
  meaningAlone: 0.55,
  meaningOnlyFloor: 0.45,
  meaningOnlyWeight: 2,
  /** Score cap for a meaning-only match (confidence ~0.43, under the chip). */
  meaningOnlyCap: 0.4,
  sheetKind: 0.25,
  sheetHint: 0.1,
  sheetOther: 0.6,
  entryKind: 0.15,
  wrongSide: 0.55,
  noVerdict: 0.5,
  cite: 0.4,
  meta: 0.55,
  /** Per content word the library never uses (floor unknownFloor). */
  unknownStep: 0.12,
  unknownFloor: 0.45,
};

export function matchArguments(index: ArgIndex, ctx: ArgMatchContext, options: ArgMatchOptions = {}): ArgMatch[] {
  const minConfidence = options.minConfidence ?? ARG_SHOW_THRESHOLD;
  const limit = options.limit ?? 3;
  const tuning = ARG_TUNING;
  const tokens = entryTokens(index, ctx.text);
  if (tokens.length === 0 || index.patterns.length === 0) return [];

  const hits = findTriggers(index, tokens);
  const sims = similarities(index, tokens);
  const meaning = options.meaning;

  const candidates = new Set<number>(hits.weights.keys());
  for (const [p, sim] of sims) if (sim >= 0.5) candidates.add(p);
  if (meaning) {
    for (const [id, cos] of meaning) {
      const p = index.byId.get(id);
      if (p !== undefined && cos >= tuning.meaningAlone) candidates.add(p);
    }
  }
  if (candidates.size === 0) return [];

  const sheetTokens = ctx.sheetName ? argTokens(ctx.sheetName) : [];
  const hinted = sheetTokens.length > 0 ? patternsHinted(index, sheetTokens) : new Set<number>();
  const kinds = ctx.sheetName ? sheetKinds(ctx.sheetName) : new Set<ArgFamily>();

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

  // Share of the entry's content words that the library explains.
  let content = 0;
  let known = 0;
  tokens.forEach((token, i) => {
    if (!isContent(token)) return;
    content += 1;
    if (hits.covered.has(i) || index.idf.has(token)) known += 1;
  });
  const unknown = content - known;
  const cite = hasCite(ctx.text);
  // A meta word no trigger explains ("2AC read...", "conceded").
  const meta = tokens.some((token, i) => META_WORDS.has(token) && !hits.covered.has(i));
  const verdict = tokens.some((token) => VERDICT_WORDS.has(token));
  const entryKinds = new Set<ArgFamily>();
  for (const token of tokens) {
    const kind = ENTRY_KIND_WORDS[token];
    if (kind) entryKinds.add(kind);
  }

  const scored: { p: number; score: number; phrase: boolean }[] = [];
  for (const p of candidates) {
    const pattern = index.patterns[p]!;
    const trigger = combine(hits.weights.get(p) ?? []);
    const sim = sims.get(p) ?? 0;
    let score = trigger + (sim >= 0.25 ? 0.7 * sim : 0);
    if (trigger === 0) score = 0.7 * sim; // examples alone: needs a close match
    const cos = meaning?.get(pattern.id);
    const keywordless = trigger === 0 && sim < 0.5;
    if (cos !== undefined && keywordless) {
      // Meaning alone ranks (the answer list) but never makes a chip: the
      // small model is not precise enough on debate shorthand.
      score = Math.min(tuning.meaningOnlyCap, tuning.meaningOnlyWeight * Math.max(0, cos - tuning.meaningOnlyFloor));
    } else if (cos !== undefined && cos > tuning.meaningFloor) score += tuning.meaningWeight * (cos - tuning.meaningFloor);

    if (kinds.size > 0) {
      if (kinds.has(pattern.family)) score += tuning.sheetKind;
      // Theory is argued on any sheet (PICs bad on the PIC sheet), and
      // framework on a K sheet.
      else if (!((pattern.family === 'theory' || pattern.family === 'framework') && hinted.has(p))) {
        score *= tuning.sheetOther;
      }
    }
    // The entry names its kind ("fw: util", "K - ...", "CP solves").
    if (entryKinds.has(pattern.family)) score += tuning.entryKind;
    // "Consult CPs bad" is about the practice: "consult NATO" is the CP.
    if (/ (bad|good)\b/i.test(pattern.name) && pattern.family === 'theory' && !verdict) score *= tuning.noVerdict;
    if (cite) score *= tuning.cite;
    if (meta) score *= tuning.meta;
    if (hinted.has(p)) score += tuning.sheetHint;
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

    if (ctx.side && pattern.side !== 'either' && pattern.side !== ctx.side) score *= tuning.wrongSide;
    // A card tag or case claim: mostly words no argument here uses.
    if (unknown >= 2) score *= Math.max(tuning.unknownFloor, 1 - tuning.unknownStep * unknown);
    if (cos !== undefined && keywordless) score = Math.min(tuning.meaningOnlyCap, score);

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

/**
 * "From your files": the user's own answer blocks and cards for the
 * selected Flow entry, from the desktop evidence index (headings only).
 *
 * Debaters keep blocks titled like "AT: Condo Bad", "A2 Reasonability",
 * "2AC - Politics DA" or "Condo Good - 2NC", with tagged cards under them.
 * Those beat any generic list, but only when they are the RIGHT blocks: a
 * loose hit ("Condo Bad - 2AC" when the other team just read condo bad) is
 * worse than nothing. So:
 *
 *   1. plan      what to ask the index: the recognised argument's name and
 *                short forms, or the entry's own words (stop-words and the
 *                card cite removed) when nothing was recognised.
 *   2. rank      parse each heading for answer markers (AT, A2, vs,
 *                answers to), speech labels (2AC, 1NC ...) and good/bad,
 *                and keep only rows that ANSWER the entry: answer-style
 *                headings first, then blocks for the answering side, then
 *                single cards whose tag answers it.
 *   3. lookup    one `headings` request to the service, after the hint's
 *                rest delay, superseded requests cancelled, nothing at all
 *                without the service (web, Lite) or with an empty index.
 *
 * Pure parts (plan, rank) are exported for tests; the lookup is a small
 * module singleton because the service's qid line is per window.
 */
import type { ArgPattern } from './arg-library/types.js';
import type { ArgMatchSide } from './flow-arg-match.js';
import type { AnchorDescriptor } from '../learn-anchor.js';
import type { EvidenceRowKind } from '../file-search.js';
import type { EvidenceHeadingHit } from '../evidence-headings-protocol.js';
import { existingEvidenceIndexClient, type EvidenceIndexClient } from '../evidence-search-client.js';

// ── words ──────────────────────────────────────────────────────────────

/** One spelling per idea, so "Conditionality" meets "condo" and "CPs"
 *  meets "counterplan". Applied to both the argument and the heading. */
// Prototype-free: a word like "constructor" must not find Object.prototype.
const ALIASES: Record<string, string | undefined> = {
  conditionality: 'condo',
  conditional: 'condo',
  conditionally: 'condo',
  permutation: 'perm',
  permutations: 'perm',
  counterplan: 'cp',
  counterplans: 'cp',
  disadvantage: 'da',
  disadvantages: 'da',
  disad: 'da',
  disads: 'da',
  kritik: 'k',
  kritiks: 'k',
  critique: 'k',
  critiques: 'k',
  topicality: 't',
  dispositionality: 'dispo',
  dispositional: 'dispo',
  reasonable: 'reasonability',
  reas: 'reasonability',
  nonunique: 'nu',
  dbth: 'both',
  econ: 'economy',
  economic: 'economy',
  heg: 'hegemony',
  util: 'utilitarianism',
  utilitarian: 'utilitarianism',
  fw: 'framework',
  interp: 'interpretation',
  interps: 'interpretation',
  ptx: 'politics',
  alternate: 'alt',
  alternative: 'alt',
};

/** Short forms worth sending to the index alongside the canonical token
 *  (the index matches substrings, so "conditional" also finds
 *  "conditionality"). */
const SURFACES: Record<string, string[] | undefined> = {
  condo: ['condo', 'conditional'],
  perm: ['perm'],
  cp: ['cp', 'counterplan'],
  da: ['da', 'disad'],
  k: ['kritik'],
  t: ['topicality'],
  dispo: ['dispo'],
  reasonability: ['reasonab', 'reas'],
  economy: ['econ'],
  hegemony: ['heg'],
  utilitarianism: ['util'],
  framework: ['framework', 'fw'],
  politics: ['politics', 'ptx'],
  nu: ['non-unique', 'nonunique'],
  ci: ['competing'],
};

// Own keys only: a word like "constructor" must not find Object.prototype.
const aliasOf = (w: string): string | undefined => (Object.hasOwn(ALIASES, w) ? ALIASES[w] : undefined);
const surfacesOf = (w: string): string[] | undefined => (Object.hasOwn(SURFACES, w) ? SURFACES[w] : undefined);

const STOP = new Set([
  'a', 'an', 'the', 'of', 'to', 'in', 'on', 'for', 'and', 'or', 'is', 'are', 'was', 'be', 'it', 'its',
  'that', 'this', 'with', 'by', 'as', 'from', 'their', 'they', 'our', 'we', 'you', 'your', 'i', 'so',
  'than', 'then', 'will', 'would', 'should', 'has', 'have', 'into', 'via', 'about', 'there', 'here',
  'just', 'also', 'more', 'most', 'very', 'any', 'all', 'some', 'one', 'two', 'ev', 'card', 'cards',
  'arg', 'args', 'argument', 'arguments', 'block', 'blocks', 'ext', 'extend', 'extension', 'extensions',
  'shell', 'frontline', 'v', 'vs', 'x', 'at',
]);

/** Words that make a heading or tag push back on what it names. */
const ANSWER_CUES = new Set([
  'no', 'not', 'non', 'nu', 'doesnt', 'dont', 'didnt', 'isnt', 'arent', 'cant', 'cannot', 'wont', 'never',
  'fails', 'fail', 'false', 'wrong', 'turn', 'turns', 'thumper', 'thumpers', 'deficit', 'answers',
  'overwhelms', 'outweighs', 'solves', 'defense', 'myth', 'unlikely', 'inevitable', 'checks', 'check',
]);

/** Kind-of-argument words: part of a name, never enough on their own. */
const FAMILY = new Set(['da', 'cp', 'k', 't', 'adv', 'advantage']);

const AFF_SPEECHES = new Set(['1ac', '2ac', '1ar', '2ar']);
const NEG_SPEECHES = new Set(['1nc', '2nc', '1nr', '2nr']);

/** Abbreviations that read as plurals: "CPs", "Ks", "DAs", "PICs". */
const PLURAL_ABBR = new Set(['cps', 'ks', 'das', 'pics', 'ts', 'cis']);

function stem(word: string): string {
  if (PLURAL_ABBR.has(word)) return word.slice(0, -1);
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss') && !word.endsWith('us') && !word.endsWith('is')) {
    return word.slice(0, -1);
  }
  return word;
}

/** Lowercase word tokens, aliased and stemmed ("A/T" -> "at",
 *  "doesn't" -> "doesnt"). */
export function fileWords(text: string): string[] {
  const out: string[] = [];
  const lower = String(text ?? '')
    .toLowerCase()
    .replace(/[’']/g, '')
    .replace(/\ba\s*\/\s*t\b/g, ' at ')
    .replace(/\ba2\b/g, ' at ')
    .replace(/\bn\s*\/\s*u\b/g, ' nu ')
    .replace(/\bnon[\s-]+unique\b/g, ' nu ')
    .replace(/\bcompeting\s+interp(?:retation)?s?\b/g, ' ci ')
    .replace(/\bl\s*\/\s*t\b/g, ' link turn ')
    .replace(/\bi\s*\/\s*t\b/g, ' impact turn ');
  for (const raw of lower.split(/[^a-z0-9]+/)) {
    if (!raw) continue;
    const base = aliasOf(raw) ?? raw;
    out.push(aliasOf(stem(base)) ?? stem(base));
  }
  return out;
}

// ── heading parse ──────────────────────────────────────────────────────

export interface ParsedHeading {
  /** "AT", "A2", "A/T", "answers to", "vs", "responses to". */
  answer: boolean;
  /** Sides named by speech labels in it (2AC -> aff, 1NC -> neg). */
  speech: Set<ArgMatchSide>;
  polarity: 'good' | 'bad' | null;
  /** Content words: no markers, speech labels, polarity or stop-words. */
  content: string[];
  /** Words that push back ("no", "not", "turn", "fails" ...). */
  cues: string[];
}

export function parseHeading(text: string): ParsedHeading {
  const words = fileWords(text);
  const speech = new Set<ArgMatchSide>();
  let answer = false;
  let polarity: 'good' | 'bad' | null = null;
  const cues: string[] = [];
  const content: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    const lead = content.length === 0; // nothing but labels before it
    if (AFF_SPEECHES.has(w)) {
      speech.add('aff');
      continue;
    }
    if (NEG_SPEECHES.has(w)) {
      speech.add('neg');
      continue;
    }
    if (lead && (w === 'at' || w === 'vs' || w === 'versus')) {
      answer = true;
      continue;
    }
    if (lead && (w === 'answer' || w === 'response' || w === 'answers' || w === 'responses') && words[i + 1] === 'to') {
      answer = true;
      i++;
      continue;
    }
    if (lead && w === 'they' && words[i + 1] === 'say') {
      answer = true;
      i++;
      continue;
    }
    if (w === 'good' || w === 'bad') {
      polarity ??= w;
      continue;
    }
    if (ANSWER_CUES.has(w)) cues.push(w);
    if (STOP.has(w)) continue;
    content.push(w);
  }
  return { answer, speech, polarity, content, cues };
}

// ── plan ───────────────────────────────────────────────────────────────

export interface FileSubject {
  /** Ways to name the argument, each a list of content words. */
  phrases: string[][];
  polarity: 'good' | 'bad' | null;
  /** Who made the entry (the side being answered), when known. */
  side: ArgMatchSide | null;
  /** From a recognised library argument (else: the entry's own words). */
  stock: boolean;
  /** Sheet title words (a small boost for "Politics - AT: No Link"). */
  sheet: string[];
}

export interface FilePlan {
  subject: FileSubject;
  /** Keyword queries for the service (every token must occur). */
  queries: string[];
  /** Cache key. */
  key: string;
}

/** Strip a card cite from an entry: "Econ decline causes war - Royal 10",
 *  "(Smith '19)", "Jones et al 2021". */
export function stripCite(text: string): string {
  let s = String(text ?? '').replace(/\s+/g, ' ').trim();
  s = s.replace(/\([^)]*\b(?:'?\d{2}|\d{4})\b[^)]*\)\s*$/, '');
  s = s.replace(/\s+[-–—:,]\s*[A-Z][\w.'-]*(?:\s+(?:et\s+al\.?|and\s+[A-Z][\w'-]*|&\s*[A-Z][\w'-]*))?\s*(?:'?\d{2}|\d{4})\b.*$/, '');
  s = s.replace(/\s+[A-Z][a-z][\w'-]*(?:\s+et\s+al\.?)?\s+(?:'\d{2}|\d{2}|\d{4})\s*$/, '');
  return s.trim();
}

const MAX_QUERIES = 6;
const PER_QUERY = 20;

function surfaceQueries(phrase: readonly string[]): string[] {
  // Index tokens of 1-2 letters match nearly everything: query the long
  // ones (the ranker re-checks the whole phrase on what comes back).
  const longest = phrase.filter((w) => w.length >= 3 || surfacesOf(w));
  if (longest.length === 0) return [];
  const options = longest.slice(0, 3).map((w) => (surfacesOf(w) ?? [w]).filter((s) => s.length >= 3 || /\d/.test(s)));
  if (options.some((o) => o.length === 0)) return [];
  let out: string[][] = [[]];
  for (const o of options) out = out.flatMap((prefix) => o.slice(0, 2).map((s) => [...prefix, s]));
  return out.map((q) => q.join(' '));
}

function phrasesOf(text: string): { phrases: string[][]; polarity: 'good' | 'bad' | null } {
  const phrases: string[][] = [];
  let polarity: 'good' | 'bad' | null = null;
  for (const part of text.split(/[/()]|\bor\b/i)) {
    const h = parseHeading(part.replace(/:/g, ' '));
    polarity ??= h.polarity;
    if (h.content.length > 0 && h.content.length <= 4) phrases.push(h.content);
  }
  return { phrases, polarity };
}

/** What to look for. `pattern` = the recognised argument, if any. */
export function planFileQuery(input: {
  pattern: ArgPattern | null;
  text: string;
  side?: ArgMatchSide | null;
  sheetName?: string;
}): FilePlan | null {
  const side = input.side ?? null;
  const sheet = parseHeading(input.sheetName ?? '').content.filter((w) => w.length >= 3);
  let subject: FileSubject;
  if (input.pattern) {
    const { phrases, polarity } = phrasesOf(input.pattern.name);
    // Triggers that are just another name for it ("condo", "2 condo").
    const nameWords = new Set(phrases.flat());
    // A trigger shorter than the name ("perm" for "Perm: do both") would
    // also find answers to every other perm.
    const minWords = Math.min(2, Math.max(0, ...phrases.map((p) => p.length)));
    for (const trig of input.pattern.triggers) {
      const h = parseHeading(trig);
      if (h.polarity && polarity && h.polarity !== polarity) continue;
      if (h.content.length === 0 || h.content.length > 3) continue;
      if (!h.content.every((w) => nameWords.has(w) || /^\d+$/.test(w))) continue;
      const words = h.content.filter((w) => !/^\d+$/.test(w));
      if (words.length >= Math.max(1, minWords)) phrases.push(words);
    }
    subject = { phrases: dedupePhrases(phrases), polarity, side, stock: true, sheet };
  } else {
    const h = parseHeading(stripCite(input.text));
    const core = [...new Set(h.content.filter((w) => w.length >= 3 && !/^\d+$/.test(w) && !FAMILY.has(w)))];
    const family = [...new Set(h.content.filter((w) => FAMILY.has(w)))];
    // Too little to go on ("ext 1", "no"): stay quiet.
    if (core.length < 2 && !(core.length === 1 && family.length > 0)) return null;
    subject = { phrases: [[...core.slice(0, 6), ...family]], polarity: h.polarity, side, stock: false, sheet };
  }
  if (subject.phrases.length === 0) return null;
  const queries: string[] = [];
  const add = (q: string): void => {
    if (q && !queries.includes(q) && queries.length < MAX_QUERIES) queries.push(q);
  };
  if (subject.stock) {
    for (const phrase of subject.phrases) for (const q of surfaceQueries(phrase)) add(q);
  } else {
    // The entry's words, longest (most telling) first: all three, then
    // two, in the spelling the files use ("economy" -> "econ").
    const byLength = subject.phrases[0]!
      .filter((w) => !FAMILY.has(w))
      .sort((a, b) => b.length - a.length)
      .map((w) => surfacesOf(w)?.[0] ?? w);
    add(byLength.slice(0, 3).join(' '));
    add(byLength.slice(0, 2).join(' '));
  }
  if (queries.length === 0) return null;
  const key = `${subject.stock ? 'p' : 't'}|${side ?? ''}|${subject.polarity ?? ''}|${subject.phrases.map((p) => p.join(' ')).join(',')}|${sheet.join(' ')}`;
  return { subject, queries, key };
}

function dedupePhrases(phrases: string[][]): string[][] {
  const seen = new Set<string>();
  const out: string[][] = [];
  // Shorter first: "condo" covers "condo bad"'s rows anyway.
  for (const p of [...phrases].sort((a, b) => a.length - b.length)) {
    const k = p.join(' ');
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(p);
  }
  return out.slice(0, 4);
}

// ── rank ───────────────────────────────────────────────────────────────

export interface FileRow {
  kind: EvidenceRowKind;
  text: string;
  fileName: string;
  filePath: string;
  relPath?: string;
  anchor?: AnchorDescriptor;
  /** Block heading above a tag (from the service). */
  parent?: string;
}

export interface FileAnswer {
  kind: EvidenceRowKind;
  /** The heading or tag, as written. */
  text: string;
  fileName: string;
  filePath: string;
  anchor?: AnchorDescriptor;
  score: number;
  /** A block (pocket / hat / block heading) rather than a single card. */
  block: boolean;
  /** A card's block heading (from the service). */
  parent?: string;
  /** Why it ranks where it does (tests, tooltips). */
  reason: 'answer-heading' | 'answer-block' | 'card-in-answer-block' | 'answer-card';
}

const BLOCK_KINDS = new Set<EvidenceRowKind>(['pocket', 'hat', 'block']);
/** Shown when there is no library match only at or above this. */
export const FILE_STRONG_SCORE = 150;
/** Most hits shown. */
export const FILE_ANSWER_LIMIT = 5;

const opposite = (p: 'good' | 'bad'): 'good' | 'bad' => (p === 'good' ? 'bad' : 'good');
const otherSide = (s: ArgMatchSide): ArgMatchSide => (s === 'aff' ? 'neg' : 'aff');

/** How well the heading's words name the subject: 0 = not at all. */
function subjectFit(subject: FileSubject, words: readonly string[]): { fit: number; extra: number } {
  const have = new Set(words);
  if (subject.stock) {
    let best: { fit: number; extra: number } = { fit: 0, extra: 0 };
    for (const phrase of subject.phrases) {
      if (!phrase.every((w) => have.has(w))) continue;
      const extra = words.filter((w) => !phrase.includes(w) && !subject.sheet.includes(w)).length;
      const fit = 1 + phrase.length;
      if (fit > best.fit || (fit === best.fit && extra < best.extra)) best = { fit, extra };
    }
    return best;
  }
  // The entry's own words: most of the telling ones must be there; kind
  // words ("DA", "CP") neither count nor cost.
  const phrase = subject.phrases[0]!;
  const core = phrase.filter((w) => !FAMILY.has(w));
  const matched = core.filter((w) => have.has(w)).length;
  const need = core.length <= 2 ? core.length : Math.max(2, Math.ceil(core.length * 0.5));
  if (matched === 0 || matched < need) return { fit: 0, extra: 0 };
  return { fit: matched, extra: words.filter((w) => !phrase.includes(w)).length };
}

type Verdict = { kind: 'answer-heading' | 'answer-block' } | { kind: 'same' } | { kind: 'unclear' };

/** Push-back words that are not part of the argument's own name ("No
 *  link" names an argument; "Politics - no link" under it answers one). */
function extraCue(subject: FileSubject, h: ParsedHeading): boolean {
  const own = new Set(subject.phrases.flat());
  return h.cues.some((c) => !own.has(c));
}

/** The heading holds every telling word of the subject. */
function namesAll(subject: FileSubject, h: ParsedHeading): boolean {
  if (subject.stock) return true; // subjectFit already asked for a whole name
  const have = new Set(h.content);
  return subject.phrases[0]!.filter((w) => !FAMILY.has(w)).every((w) => have.has(w));
}

/** Does this heading answer the subject (the other side's argument)? */
function judgeHeading(subject: FileSubject, h: ParsedHeading): Verdict {
  const cue = extraCue(subject, h);
  const side = subject.side;
  // A label for the side that MADE the argument: their own shell.
  if (side && h.speech.has(side) && !h.speech.has(otherSide(side))) return { kind: 'same' };
  // A label for the answering side ('2AC - Politics DA') answers the
  // entry only when the heading names all of it: 'Econ Decline DA - 1NC'
  // is a neg position of its own, not an answer to 'econ decline -> war'.
  const answeringLabel = side ? h.speech.has(otherSide(side)) && namesAll(subject, h) : false;
  if (subject.polarity) {
    if (h.answer) return h.polarity === opposite(subject.polarity) ? { kind: 'same' } : { kind: 'answer-heading' };
    if (h.polarity === opposite(subject.polarity)) return { kind: 'answer-block' };
    if (h.polarity === subject.polarity) return { kind: 'same' };
    return answeringLabel || cue ? { kind: 'answer-block' } : { kind: 'unclear' };
  }
  if (h.answer) return h.polarity ? { kind: 'unclear' } : { kind: 'answer-heading' };
  if (answeringLabel || cue) return { kind: 'answer-block' };
  return { kind: 'unclear' };
}

/** Rank service rows for a plan: answers only, best first, deduplicated. */
export function rankFileAnswers(plan: FilePlan, rows: readonly FileRow[], limit = FILE_ANSWER_LIMIT): FileAnswer[] {
  const { subject } = plan;
  const scored: FileAnswer[] = [];
  for (const row of rows) {
    const text = String(row.text ?? '').trim();
    if (!text) continue;
    // A file (or folder) for the side that MADE the argument holds their
    // shells and their answers to our answers, not ours.
    if (subject.side && fileSideOf(row) === subject.side) continue;
    const h = parseHeading(text);
    const isBlock = BLOCK_KINDS.has(row.kind);
    const { fit, extra } = subjectFit(subject, h.content);
    const sheetBoost = subject.sheet.some((w) => h.content.includes(w)) ? 4 : 0;
    if (isBlock) {
      if (fit === 0 || h.content.length > 10) continue;
      // A heading that is mostly about something else just mentions it.
      if (extra > (subject.stock ? 4 : 3)) continue;
      const v = judgeHeading(subject, h);
      if (v.kind !== 'answer-heading' && v.kind !== 'answer-block') continue;
      const base = v.kind === 'answer-heading' ? 300 : 200;
      const kindBonus = row.kind === 'block' ? 3 : row.kind === 'hat' ? 2 : 1;
      scored.push(answerOf(row, text, base + fit * 4 - extra * 6 + kindBonus + sheetBoost, true, v.kind));
      continue;
    }
    // A single card (tag) or analytic.
    if (h.content.length > 28) continue;
    const parent = row.parent ? parseHeading(row.parent) : null;
    const parentFit = parent ? subjectFit(subject, parent.content) : { fit: 0, extra: 0 };
    const parentVerdict = parent && parentFit.fit > 0 ? judgeHeading(subject, parent) : null;
    if (parentVerdict?.kind === 'same') continue; // a card in their own shell
    if (parentVerdict && (parentVerdict.kind === 'answer-heading' || parentVerdict.kind === 'answer-block') && parentFit.extra <= 4) {
      // A card filed under an answer block: good, but the block is better.
      if (fit === 0) continue;
      scored.push(answerOf(row, text, 150 + parentFit.fit * 2 - Math.min(extra, 10) + sheetBoost, false, 'card-in-answer-block'));
      continue;
    }
    if (fit === 0) continue;
    let answers = false;
    if (subject.polarity && h.polarity === opposite(subject.polarity)) answers = true;
    else if (subject.polarity && h.polarity === subject.polarity) answers = false;
    else if (extraCue(subject, h)) answers = true;
    if (!answers) continue;
    scored.push(answerOf(row, text, 100 + fit * 3 - Math.min(extra, 12) + sheetBoost, false, 'answer-card'));
  }
  scored.sort((a, b) => b.score - a.score || a.text.length - b.text.length);
  // One per heading text (the same block lives in several files), and a
  // card only when its block is not already listed.
  const out: FileAnswer[] = [];
  const seen = new Set<string>();
  const blocksShown = new Set<string>();
  for (const a of scored) {
    const norm = fileWords(a.text).join(' ');
    if (seen.has(norm)) continue;
    if (!a.block && a.parent && blocksShown.has(`${a.filePath}\u0001${a.parent.trim()}`)) continue;
    seen.add(norm);
    if (a.block) blocksShown.add(`${a.filePath}\u0001${a.text}`);
    out.push(a);
    if (out.length >= limit) break;
  }
  return out;
}

/** "Aff Answers - Politics", "Neg/Theory/...": the side a file is for, when
 *  its name or folder says so (and says only one). */
export function fileSideOf(row: Pick<FileRow, 'fileName' | 'relPath'>): ArgMatchSide | null {
  const words = fileWords(`${row.relPath ?? ''} ${row.fileName}`);
  const aff = words.some((w) => w === 'aff' || w === 'affirmative' || AFF_SPEECHES.has(w));
  const neg = words.some((w) => w === 'neg' || w === 'negative' || NEG_SPEECHES.has(w));
  return aff === neg ? null : aff ? 'aff' : 'neg';
}

function answerOf(row: FileRow, text: string, score: number, block: boolean, reason: FileAnswer['reason']): FileAnswer {
  return {
    kind: row.kind,
    text,
    fileName: row.fileName,
    filePath: row.filePath,
    ...(row.anchor ? { anchor: row.anchor } : {}),
    ...(row.parent ? { parent: row.parent } : {}),
    score,
    block,
    reason,
  };
}

/** Worth a chip of its own (no library match)? */
export function strongFileAnswers(answers: readonly FileAnswer[]): FileAnswer[] {
  return answers.filter((a) => a.score >= FILE_STRONG_SCORE);
}

/** "2 blocks", "1 card", "3 answers". */
export function fileAnswerCount(answers: readonly FileAnswer[]): string {
  const n = answers.length;
  const blocks = answers.filter((a) => a.block).length;
  const noun = blocks === n ? 'block' : blocks === 0 ? 'card' : 'answer';
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

// ── lookup (the service) ───────────────────────────────────────────────

let opener: ((path: string, name: string, anchor: AnchorDescriptor) => void) | null = null;

/** How a file answer opens in the document (the app's "go to card"). */
export function setArgFileOpener(fn: ((path: string, name: string, anchor: AnchorDescriptor) => void) | null): void {
  opener = fn;
}

export function canOpenFileAnswer(answer: FileAnswer): boolean {
  return Boolean(opener && answer.anchor && answer.filePath);
}

export function openFileAnswer(answer: FileAnswer): boolean {
  if (!opener || !answer.anchor) return false;
  opener(answer.filePath, answer.fileName, answer.anchor);
  return true;
}

type ClientSource = () => Promise<EvidenceIndexClient | null> | null;

class FileLookup {
  private qid = 0;
  /** qid of the request on the wire (0 = none). */
  private inFlight = 0;
  /** Bumped by every index change: a lookup that straddles one is not cached. */
  private generation = 0;
  private readonly cache = new Map<string, FileAnswer[]>();
  /** Live rows in the index; null = not known yet. */
  private rows: number | null = null;
  private unsupported = false;
  private wired: EvidenceIndexClient | null = null;
  source: ClientSource = existingEvidenceIndexClient;

  /** Answers for `plan`, or null (superseded, no service, empty index). */
  async lookup(plan: FilePlan): Promise<FileAnswer[] | null> {
    const cached = this.cache.get(plan.key);
    if (cached) return cached;
    const qid = ++this.qid;
    const pending = this.source();
    if (!pending || this.unsupported) return null; // web / Lite / no search folders
    const client = await pending.catch(() => null);
    if (!client?.headings || qid !== this.qid) return null;
    this.wire(client);
    if (this.rows === 0) return null; // nothing indexed: no work
    const generation = this.generation;
    this.inFlight = qid;
    try {
      const res = await client.headings({ qid, queries: plan.queries, limit: PER_QUERY });
      if (res.cancelled || qid !== this.qid) return null;
      this.rows = res.rows;
      const answers = rankFileAnswers(plan, res.hits.map(rowOf));
      // The index changed while this ran: show it, but do not keep it.
      if (generation === this.generation) {
        if (this.cache.size > 200) this.cache.clear();
        this.cache.set(plan.key, answers);
      }
      return answers;
    } catch (err) {
      if (err instanceof Error && /unknown op/.test(err.message)) this.unsupported = true;
      return null;
    } finally {
      if (this.inFlight === qid) this.inFlight = 0;
    }
  }

  /** Drop any lookup in flight (the cursor moved, editing started). */
  cancel(): void {
    const running = this.inFlight !== 0 && this.inFlight === this.qid;
    const qid = ++this.qid;
    if (!running) return;
    this.inFlight = 0;
    // A newer qid stops the old one on the service side.
    const pending = this.source();
    void pending
      ?.then((client) => client?.headings?.({ qid, queries: [], limit: 0 }))
      .catch(() => {});
  }

  private wire(client: EvidenceIndexClient): void {
    if (this.wired === client) return;
    this.wired = client;
    this.rows = null;
    this.cache.clear();
    client.onChanged(() => {
      this.generation++;
      this.cache.clear();
      this.rows = null;
    });
    // Only the empty-index gate reads this; 'changed' handles the cache.
    client.onStatus((status) => {
      this.rows = status.rows;
    });
  }

  reset(): void {
    this.qid++;
    this.generation++;
    this.inFlight = 0;
    this.cache.clear();
    this.rows = null;
    this.unsupported = false;
    this.wired = null;
    this.source = existingEvidenceIndexClient;
  }
}

function rowOf(hit: EvidenceHeadingHit): FileRow {
  return {
    kind: hit.kind,
    text: hit.text,
    fileName: hit.fileName,
    filePath: hit.filePath,
    relPath: hit.relPath,
    anchor: hit.anchor,
    ...(hit.parent ? { parent: hit.parent } : {}),
  };
}

export const fileLookup = new FileLookup();

/** Tests: where the client comes from (null = back to the window's). */
export function setFileLookupSourceForTests(source: ClientSource | null): void {
  fileLookup.reset();
  if (source) fileLookup.source = source;
}

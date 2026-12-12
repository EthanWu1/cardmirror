/**
 * Read and cut: the card a reader selection becomes. No DOM here (the
 * panel is source-reader-ui.ts), so tests can build cards directly.
 *
 * The card is built the way Card from URL builds one:
 *   - the tag is empty (the caret lands there for typing);
 *   - the cite comes from the shared cite builder in the user's style
 *     (`citeFor`, the same one browser-extension cards use);
 *   - the body keeps the source's paragraphs one for one: every paragraph
 *     the selection touches goes in whole, so the words around the
 *     selected lines travel along as context, as in a debate card.
 *
 * Marks the user made in the reader (underline, highlight) are carried
 * into the body as the app's own marks (`underline_mark`, `highlight`).
 * Nothing is marked automatically: cutting stays the debater's job.
 */

import type { Mark, Node as PMNode } from 'prosemirror-model';
import { Fragment } from 'prosemirror-model';
import { schema } from '../schema/index.js';
import type { ArticleMeta } from './article-extract.js';
import { omitFigureCaption } from './article-text.js';
import { buildCard } from './card-from-url.js';
import { citeFor, type CardBuildOptions } from './browser-ext/ext-card.js';

/** A run of characters in one paragraph: [from, to). */
export interface Span {
  from: number;
  to: number;
}

/** What the user marked in one reader paragraph. */
export interface ParaMarks {
  underline: Span[];
  highlight: Span[];
}

export type MarkKind = keyof ParaMarks;

/** Marks by paragraph index. */
export type ReaderMarks = Map<number, ParaMarks>;

export interface ReaderPoint {
  para: number;
  offset: number;
}

/** A selection in the reader, in paragraph + character terms. */
export interface ReaderRange {
  start: ReaderPoint;
  end: ReaderPoint;
}

const tidy = (s: string): string => s.replace(/\s+/g, ' ').trim();

/**
 * The paragraphs the reader shows (and offsets refer to): figure captions
 * the extractor dropped read "<<Figure N Omitted>>", whitespace is
 * collapsed, and the header lines the extractor already read into the
 * cite (`skip`, e.g. "By Ann Lee" at the top of a paste) are left out.
 */
export function readerParagraphs(paragraphs: readonly string[], skip: readonly number[] = []): string[] {
  const drop = new Set(skip);
  const out: string[] = [];
  paragraphs.forEach((p, i) => {
    if (drop.has(i)) return;
    const t = tidy(omitFigureCaption(p));
    if (t) out.push(t);
  });
  return out;
}

const before = (a: ReaderPoint, b: ReaderPoint): boolean => a.para < b.para || (a.para === b.para && a.offset < b.offset);

/** The range with start before end (a backward drag reads the same). */
export function orderedRange(r: ReaderRange): ReaderRange {
  return before(r.end, r.start) ? { start: r.end, end: r.start } : r;
}

/** True when the range covers no characters. */
export function isEmptyRange(r: ReaderRange, paragraphs: readonly string[]): boolean {
  return pieces(paragraphs, r).every((p) => p.to <= p.from);
}

/** The range cut into one span per paragraph it touches. */
export function pieces(paragraphs: readonly string[], range: ReaderRange): Array<Span & { para: number }> {
  const r = orderedRange(range);
  const out: Array<Span & { para: number }> = [];
  const last = Math.min(r.end.para, paragraphs.length - 1);
  for (let i = Math.max(0, r.start.para); i <= last; i++) {
    const len = paragraphs[i]!.length;
    const from = i === r.start.para ? clamp(r.start.offset, 0, len) : 0;
    const to = i === r.end.para ? clamp(r.end.offset, 0, len) : len;
    out.push({ para: i, from, to: Math.max(from, to) });
  }
  return out;
}

const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));

/** Spans sorted and merged (touching spans join). */
export function normalizeSpans(spans: readonly Span[]): Span[] {
  const sorted = spans.filter((s) => s.to > s.from).sort((a, b) => a.from - b.from);
  const out: Span[] = [];
  for (const s of sorted) {
    const prev = out[out.length - 1];
    if (prev && s.from <= prev.to) prev.to = Math.max(prev.to, s.to);
    else out.push({ from: s.from, to: s.to });
  }
  return out;
}

export function addSpan(spans: readonly Span[], s: Span): Span[] {
  return normalizeSpans([...spans, s]);
}

export function removeSpan(spans: readonly Span[], s: Span): Span[] {
  const out: Span[] = [];
  for (const x of spans) {
    if (x.to <= s.from || x.from >= s.to) out.push({ ...x });
    else {
      if (x.from < s.from) out.push({ from: x.from, to: s.from });
      if (x.to > s.to) out.push({ from: s.to, to: x.to });
    }
  }
  return normalizeSpans(out);
}

/** True when `spans` cover every character of `s`. */
export function coversSpan(spans: readonly Span[], s: Span): boolean {
  if (s.to <= s.from) return true;
  return normalizeSpans(spans).some((x) => x.from <= s.from && x.to >= s.to);
}

/**
 * Underline or highlight the range, like a toggle: when every selected
 * character already has the mark it comes off, otherwise the range gets
 * it. Returns a new map (the input is not changed).
 */
export function toggleMark(marks: ReaderMarks, kind: MarkKind, paragraphs: readonly string[], range: ReaderRange): ReaderMarks {
  const ps = pieces(paragraphs, range).filter((p) => p.to > p.from);
  if (ps.length === 0) return marks;
  const allOn = ps.every((p) => coversSpan(marks.get(p.para)?.[kind] ?? [], p));
  const next: ReaderMarks = new Map(marks);
  for (const p of ps) {
    const cur = next.get(p.para) ?? { underline: [], highlight: [] };
    const spans = allOn ? removeSpan(cur[kind], p) : addSpan(cur[kind], p);
    const updated = { ...cur, [kind]: spans };
    if (updated.underline.length === 0 && updated.highlight.length === 0) next.delete(p.para);
    else next.set(p.para, updated);
  }
  return next;
}

/** Remove both marks from the range. */
export function clearMarks(marks: ReaderMarks, paragraphs: readonly string[], range: ReaderRange): ReaderMarks {
  const next: ReaderMarks = new Map(marks);
  for (const p of pieces(paragraphs, range)) {
    const cur = next.get(p.para);
    if (!cur) continue;
    const updated = { underline: removeSpan(cur.underline, p), highlight: removeSpan(cur.highlight, p) };
    if (updated.underline.length === 0 && updated.highlight.length === 0) next.delete(p.para);
    else next.set(p.para, updated);
  }
  return next;
}

export interface Segment {
  text: string;
  underline: boolean;
  highlight: boolean;
  /** Only when `cut` spans were given: the run went into a card already. */
  cut?: boolean;
}

const inside = (spans: readonly Span[], at: number): boolean => spans.some((s) => s.from <= at && at < s.to);

/** A paragraph cut at every mark boundary: one segment per run of the
 *  same marks (what the reader renders and the body is built from).
 *  `cut`: spans already inserted as cards (the reader tints them). */
export function segments(text: string, marks: ParaMarks | undefined, cut?: readonly Span[]): Segment[] {
  const ul = marks?.underline ?? [];
  const hl = marks?.highlight ?? [];
  const cs = cut ?? [];
  if (ul.length === 0 && hl.length === 0 && cs.length === 0) return text ? [{ text, underline: false, highlight: false, ...(cut ? { cut: false } : {}) }] : [];
  const cuts = new Set<number>([0, text.length]);
  for (const s of [...ul, ...hl, ...cs]) {
    cuts.add(clamp(s.from, 0, text.length));
    cuts.add(clamp(s.to, 0, text.length));
  }
  const sorted = [...cuts].sort((a, b) => a - b);
  const out: Segment[] = [];
  for (let i = 0; i + 1 < sorted.length; i++) {
    const a = sorted[i]!;
    const b = sorted[i + 1]!;
    if (b <= a) continue;
    const seg: Segment = { text: text.slice(a, b), underline: inside(ul, a), highlight: inside(hl, a) };
    if (cut) seg.cut = inside(cs, a);
    const prev = out[out.length - 1];
    if (prev && prev.underline === seg.underline && prev.highlight === seg.highlight && prev.cut === seg.cut) prev.text += seg.text;
    else out.push(seg);
  }
  return out;
}

// ------------------------------------------------------------ sentences

/** Abbreviations a period does not end a sentence after. */
const ABBREV = /(?:^|[\s(“"'‘])(?:mr|mrs|ms|dr|prof|sr|jr|st|mt|gen|col|lt|sgt|capt|gov|sen|rep|rev|hon|pres|inc|ltd|co|corp|no|vol|pp|p|fig|figs|eq|al|etc|e\.g|i\.e|cf|vs|v|approx|est|dept|univ|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|u\.s|u\.k|u\.n|d\.c|[a-z])\.$/i;

/**
 * The sentences of a paragraph as spans [from, to): each runs from its
 * first character to its end punctuation (closing quotes and brackets
 * included); the spaces between sentences belong to none. A period after
 * a title, an initial or a common abbreviation ("Dr.", "J.", "U.S.") does
 * not end one; a sentence must be followed by a capital, digit, quote or
 * bracket to end.
 */
export function sentenceSpans(text: string): Span[] {
  const out: Span[] = [];
  const re = /[.!?…]+["”’')\]]*(?=\s+["“‘'(\[]?[\p{Lu}\d])/gu;
  let start = 0;
  while (start < text.length && /\s/.test(text[start]!)) start++;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const end = m.index + m[0].length;
    if (m[0].startsWith('.') && m[0].length === 1 && ABBREV.test(text.slice(Math.max(start, m.index - 12), m.index + 1))) continue;
    if (end > start) out.push({ from: start, to: end });
    start = end;
    while (start < text.length && /\s/.test(text[start]!)) start++;
  }
  let end = text.length;
  while (end > start && /\s/.test(text[end - 1]!)) end--;
  if (end > start) out.push({ from: start, to: end });
  return out;
}

/** What "Insert" puts in the card: every touched paragraph whole, or
 *  only the marked sentences with one sentence of context each side. */
export type InsertMode = 'paragraphs' | 'context';

export const ELLIPSIS = '…';

/** A run of a trimmed paragraph: source text [from, to), or an ellipsis
 *  where text was left out (from = to = the cut point). */
export interface Piece {
  from: number;
  to: number;
  ellipsis?: boolean;
}

/**
 * The parts of a paragraph to keep for "Marked text + context": every
 * sentence touching one of `keep` (marks or the selection), plus one
 * sentence before and after each, in order. Left-out text becomes an
 * ellipsis piece: before the first kept sentence, between kept groups,
 * after the last. A paragraph whose every sentence is kept comes back
 * whole (one piece). Empty when nothing is kept.
 */
export function contextPieces(text: string, keep: readonly Span[]): Piece[] {
  const spans = sentenceSpans(text);
  const want = normalizeSpans(keep);
  if (spans.length === 0 || want.length === 0) return [];
  const hit = spans.map((s) => want.some((k) => k.from < s.to && k.to > s.from));
  const kept = spans.map((_s, i) => hit[i] || hit[i - 1] === true || hit[i + 1] === true);
  if (!kept.some(Boolean)) return [];
  if (kept.every(Boolean)) return [{ from: 0, to: text.length }];
  const out: Piece[] = [];
  let i = 0;
  while (i < spans.length) {
    if (!kept[i]) {
      const at = spans[i]!.from;
      if (out[out.length - 1]?.ellipsis !== true) out.push({ from: at, to: at, ellipsis: true });
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < spans.length && kept[j + 1]) j++;
    // Keep the text between the group's sentences (their spaces) as is.
    out.push({ from: spans[i]!.from, to: spans[j]!.to });
    i = j + 1;
  }
  return out;
}

/** The plain text of trimmed pieces: kept runs joined with an ellipsis
 *  (and a space either side) where text was left out. */
export function piecesText(text: string, pieces: readonly Piece[]): string {
  return pieces.map((p, i) => (p.ellipsis ? `${i > 0 ? ' ' : ''}${ELLIPSIS}${i < pieces.length - 1 ? ' ' : ''}` : text.slice(p.from, p.to))).join('');
}

/** The marks of [from, to) of a paragraph, shifted to start at 0. */
function sliceMarks(marks: ParaMarks | undefined, from: number, to: number): ParaMarks | undefined {
  if (!marks) return undefined;
  const cut = (spans: readonly Span[]): Span[] =>
    spans.filter((s) => s.to > from && s.from < to).map((s) => ({ from: Math.max(s.from, from) - from, to: Math.min(s.to, to) - from }));
  return { underline: cut(marks.underline), highlight: cut(marks.highlight) };
}

/** One body paragraph with the reader's marks as the app's marks. With
 *  `parts`, only those runs of the text, ellipses where text was left
 *  out; the marks stay exactly on the characters they covered. */
export function bodyParagraph(text: string, marks: ParaMarks | undefined, highlightColor: string, parts?: readonly Piece[]): PMNode {
  const underline = schema.marks['underline_mark']!.create();
  const highlight = schema.marks['highlight']!.create({ color: highlightColor });
  const toNodes = (t: string, m0: ParaMarks | undefined): PMNode[] =>
    segments(t, m0).map((s) => {
      const m: Mark[] = [];
      if (s.underline) m.push(underline);
      if (s.highlight) m.push(highlight);
      return schema.text(s.text, m);
    });
  if (!parts) return schema.nodes['card_body']!.create(null, toNodes(text, marks));
  const runs: PMNode[] = [];
  parts.forEach((p, i) => {
    if (p.ellipsis) runs.push(schema.text(`${i > 0 ? ' ' : ''}${ELLIPSIS}${i < parts.length - 1 ? ' ' : ''}`));
    else if (p.to > p.from) runs.push(...toNodes(text.slice(p.from, p.to), sliceMarks(marks, p.from, p.to)));
  });
  return schema.nodes['card_body']!.create(null, runs);
}

export interface ReaderCardInput {
  meta: ArticleMeta;
  /** The reader's paragraphs (`readerParagraphs`). */
  paragraphs: readonly string[];
  range: ReaderRange;
  marks: ReaderMarks;
  /** Cite style and the title-line setting, as for Card from URL. */
  opts: CardBuildOptions;
  /** The highlight color reader highlights become (the last one used). */
  highlightColor: string;
  /** Default 'paragraphs' (every touched paragraph whole). */
  mode?: InsertMode;
}

/** One paragraph of a planned card: its index, and the runs it keeps
 *  (null: the whole paragraph). */
export interface PlannedPara {
  para: number;
  parts: Piece[] | null;
}

/** Every paragraph that has a mark of either kind. */
function markedIndices(marks: ReaderMarks): number[] {
  return [...marks.entries()]
    .filter(([, m]) => m.underline.length > 0 || m.highlight.length > 0)
    .map(([i]) => i)
    .sort((a, b) => a - b);
}

/**
 * What a card takes from the reader.
 *  - 'paragraphs': every paragraph the range covers, whole.
 *  - 'context': of the paragraphs the range covers, those with marks
 *    (or, when none of them has any, the ones the range covers), each
 *    trimmed to the sentences with marks (or the range) plus one
 *    sentence either side, with ellipses where text was cut.
 */
export function planReaderCard(paragraphs: readonly string[], range: ReaderRange, marks: ReaderMarks, mode: InsertMode = 'paragraphs'): PlannedPara[] {
  if (isEmptyRange(range, paragraphs)) return [];
  const covered = pieces(paragraphs, range).filter((p) => p.to > p.from);
  if (mode === 'paragraphs') return covered.map((p) => ({ para: p.para, parts: null }));
  const marked = new Set(markedIndices(marks));
  const withMarks = covered.filter((p) => marked.has(p.para));
  const out: PlannedPara[] = [];
  if (withMarks.length > 0) {
    for (const p of withMarks) {
      const m = marks.get(p.para)!;
      const parts = contextPieces(paragraphs[p.para]!, [...m.underline, ...m.highlight]);
      if (parts.length) out.push({ para: p.para, parts });
    }
    return out;
  }
  for (const p of covered) {
    const parts = contextPieces(paragraphs[p.para]!, [{ from: p.from, to: p.to }]);
    if (parts.length) out.push({ para: p.para, parts });
  }
  return out;
}

/** The whole article as a range (Insert with marks but no selection). */
export function wholeRange(paragraphs: readonly string[]): ReaderRange {
  const last = Math.max(0, paragraphs.length - 1);
  return { start: { para: 0, offset: 0 }, end: { para: last, offset: paragraphs[last]?.length ?? 0 } };
}

/** True when some paragraph has a mark. */
export function hasMarks(marks: ReaderMarks): boolean {
  return markedIndices(marks).length > 0;
}

/** The source spans a plan puts in the card, per paragraph (what the
 *  reader tints as cut). */
export function plannedSpans(paragraphs: readonly string[], plan: readonly PlannedPara[]): Map<number, Span[]> {
  const out = new Map<number, Span[]>();
  for (const p of plan) {
    const spans = p.parts ? p.parts.filter((x) => !x.ellipsis && x.to > x.from).map((x) => ({ from: x.from, to: x.to })) : [{ from: 0, to: paragraphs[p.para]!.length }];
    out.set(p.para, normalizeSpans([...(out.get(p.para) ?? []), ...spans]));
  }
  return out;
}

/** The paragraph indices the card's body takes: every one the selection
 *  covers at least one character of (a triple-click that ends at the start
 *  of the next paragraph does not take that paragraph). */
export function bodyIndices(paragraphs: readonly string[], range: ReaderRange): number[] {
  return pieces(paragraphs, range)
    .filter((p) => p.to > p.from)
    .map((p) => p.para);
}

/** The card for a reader selection, or null when nothing is selected. */
export function buildReaderCard(input: ReaderCardInput): PMNode | null {
  return buildPlannedCard(input, planReaderCard(input.paragraphs, input.range, input.marks, input.mode));
}

/** The card for a plan (`planReaderCard`), or null for an empty plan. */
export function buildPlannedCard(input: Omit<ReaderCardInput, 'range'>, plan: readonly PlannedPara[]): PMNode | null {
  const { meta, paragraphs, marks, opts } = input;
  if (plan.length === 0) return null;
  const head = buildCard('', citeFor(meta, opts), meta.url, [], opts.titleLine ? { title: meta.title } : {});
  const bodies = plan.map((p) => bodyParagraph(paragraphs[p.para]!, marks.get(p.para), input.highlightColor, p.parts ?? undefined));
  return schema.nodes['card']!.createChecked(head.attrs, head.content.append(Fragment.fromArray(bodies)));
}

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
}

const inside = (spans: readonly Span[], at: number): boolean => spans.some((s) => s.from <= at && at < s.to);

/** A paragraph cut at every mark boundary: one segment per run of the
 *  same marks (what the reader renders and the body is built from). */
export function segments(text: string, marks: ParaMarks | undefined): Segment[] {
  if (!marks || (marks.underline.length === 0 && marks.highlight.length === 0)) return text ? [{ text, underline: false, highlight: false }] : [];
  const cuts = new Set<number>([0, text.length]);
  for (const s of [...marks.underline, ...marks.highlight]) {
    cuts.add(clamp(s.from, 0, text.length));
    cuts.add(clamp(s.to, 0, text.length));
  }
  const sorted = [...cuts].sort((a, b) => a - b);
  const out: Segment[] = [];
  for (let i = 0; i + 1 < sorted.length; i++) {
    const a = sorted[i]!;
    const b = sorted[i + 1]!;
    if (b <= a) continue;
    const seg = { text: text.slice(a, b), underline: inside(marks.underline, a), highlight: inside(marks.highlight, a) };
    const prev = out[out.length - 1];
    if (prev && prev.underline === seg.underline && prev.highlight === seg.highlight) prev.text += seg.text;
    else out.push(seg);
  }
  return out;
}

/** One body paragraph with the reader's marks as the app's marks. */
export function bodyParagraph(text: string, marks: ParaMarks | undefined, highlightColor: string): PMNode {
  const underline = schema.marks['underline_mark']!.create();
  const highlight = schema.marks['highlight']!.create({ color: highlightColor });
  const runs = segments(text, marks).map((s) => {
    const m: Mark[] = [];
    if (s.underline) m.push(underline);
    if (s.highlight) m.push(highlight);
    return schema.text(s.text, m);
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
  const { meta, paragraphs, range, marks, opts } = input;
  if (isEmptyRange(range, paragraphs)) return null;
  const head = buildCard('', citeFor(meta, opts), meta.url, [], opts.titleLine ? { title: meta.title } : {});
  const bodies = bodyIndices(paragraphs, range).map((i) => bodyParagraph(paragraphs[i]!, marks.get(i), input.highlightColor));
  return schema.nodes['card']!.createChecked(head.attrs, head.content.append(Fragment.fromArray(bodies)));
}

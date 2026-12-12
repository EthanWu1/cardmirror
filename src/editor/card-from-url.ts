/**
 * Card from URL / text: the cite line and the card itself. No model is
 * involved anywhere: the cite comes from the fields the user saw and could
 * edit, and the body is inserted plain — cutting (underlining,
 * highlighting) is the debater's job.
 *
 *   classic (the default):
 *   Smith & Jones 24 [John Smith, Professor of Law at Yale, and Ann Jones,
 *   "Title," Publication, 3-5-2024, https://…, accessed 12-8-2026]
 *
 *   standard (cite-format.ts):
 *   John Smith ’24. Professor of Law at Yale. Ann Jones. “Title.”
 *   Publication. March 5, 2024. https://….
 *
 * The caller picks the style (and, for classic, the two-digit, four-digit
 * or apostrophe year and the date form). The oral / short cite carries
 * the cite mark; the URL (always sanitized, cite-url.ts) keeps a link mark.
 *
 * The body keeps the source's paragraphs one for one (never merged or
 * split). Figures the extractor dropped stand as "<<Figure N Omitted>>";
 * the title can lead the body as "<<Title>> Title of Article.".
 */

import { Fragment, type Mark, type Node as PMNode } from 'prosemirror-model';
import type { EditorState, Transaction } from 'prosemirror-state';
import { TextSelection } from 'prosemirror-state';
import { schema } from '../schema/index.js';
import { newHeadingId } from '../schema/ids.js';
import {
  authorLastNames,
  formatCiteDate,
  formatShortYear,
  formatToday,
  joinShortNames,
  type CiteDateFormat,
  type ShortCiteFormat,
} from './cite-parse.js';
import { insertAtCursorPos } from './insert-position.js';
import { buildStandardCite, trimQual, type CiteFormat, type CiteStyle } from './cite-format.js';
import { sanitizeCiteUrl } from './cite-url.js';
import { extractUrlMeta, outletFromUrl } from './source-meta.js';
import {
  extractArticle,
  splitNames,
  type ArticleAuthor,
  type ArticleDate,
  type ArticleMeta,
  type ExtractedArticle,
} from './article-extract.js';
import { cleanPastedText } from './article-text.js';

/** One http(s) address and nothing else. */
export function isSingleUrl(s: string): boolean {
  return /^https?:\/\/[^\s<>"]+$/i.test(s.trim());
}

export interface SourceInput {
  /** Plain text (the textarea, or the clipboard's text flavour). */
  text: string;
  /** The clipboard's HTML flavour, or a fetched page; null for plain text. */
  html: string | null;
  /** The page address when known ('' otherwise). */
  url: string;
}

/**
 * Read a pasted / fetched source into metadata + paragraphs. HTML goes
 * through the page extractor; plain text through the PDF-aware cleanup.
 * When the source carries its own header lines ("Title / By X / March 3,
 * 2024" at the top of a paste), they fill missing fields and come back in
 * `unchecked` so the dialog leaves them out of the body by default.
 */
export function readSource(src: SourceInput, now: Date = new Date()): ExtractedArticle & { unchecked: number[] } {
  let text = src.text;
  let url = src.url.trim();
  // A paste whose first line is the address: take it for the URL field.
  const firstLine = /^\s*(\S+)\s*\n/.exec(text);
  if (firstLine && isSingleUrl(firstLine[1]!)) {
    url = firstLine[1]!;
    text = text.slice(firstLine[0].length);
  }
  let article: ExtractedArticle;
  if (src.html) {
    article = extractArticle(src.html, url, now);
    if (article.paragraphs.length === 0 && text.trim()) article = { ...article, paragraphs: cleanPastedText(text) };
  } else {
    article = {
      meta: { authors: [], date: null, title: '', publication: url ? outletFromUrl(url) ?? '' : '', url },
      paragraphs: cleanPastedText(text),
    };
  }
  const meta = { ...article.meta, authors: [...article.meta.authors] };
  if (!meta.url && url) meta.url = url;
  const unchecked: number[] = [];
  if (meta.authors.length === 0 || !meta.date) {
    const head = extractUrlMeta(article.paragraphs.slice(0, 6), url || 'https://unknown.invalid', now);
    if (head) {
      if (meta.authors.length === 0 && head.author) meta.authors = splitNames(head.author).map((name) => ({ name, qual: '' }));
      if (!meta.date && head.date?.year) meta.date = { year: head.date.year, month: head.date.month, day: head.date.day };
      if (!meta.title && head.title) meta.title = head.title;
      unchecked.push(...head.consumed);
    }
  }
  return { meta, paragraphs: article.paragraphs, unchecked };
}

export interface CiteFields {
  authors: ArticleAuthor[];
  date: ArticleDate | null;
  title: string;
  publication: string;
  url: string;
}

export interface CiteFormatOptions {
  shortFormat: ShortCiteFormat;
  dateFormat: CiteDateFormat;
  now: Date;
  /** Default classic (the shape these options describe). */
  style?: CiteStyle;
  /** The standard style's layout; DEFAULT_CITE_FORMAT when absent. */
  format?: CiteFormat;
}

export interface BuiltCite {
  text: string;
  /** The oral / short cite gets the cite mark: [markFrom, markTo).
   *  Classic cites lead with it (markFrom 0); standard cites start with the
   *  first name, so the mark begins at the last name. */
  markFrom: number;
  markTo: number;
  /** = markTo (older callers read the classic lead short cite). */
  shortLength: number;
  /** Where the URL sits in `text`, or -1. */
  urlAt: number;
  /** The URL as written into the cite (sanitized; '' when none). */
  url: string;
}

const tidy = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** "A", "A and B", "A, B, and C" — each name followed by its qual when given. */
function authorBlock(authors: readonly ArticleAuthor[]): string {
  const people = authors.filter((a) => tidy(a.name));
  const withQual = people.map((a) => (tidy(a.qual) ? `${tidy(a.name)}, ${tidy(a.qual)}` : tidy(a.name)));
  if (withQual.length <= 1) return withQual[0] ?? '';
  const anyQual = people.some((a) => tidy(a.qual));
  if (withQual.length === 2) return anyQual ? `${withQual[0]}, and ${withQual[1]}` : `${withQual[0]} and ${withQual[1]}`;
  return `${withQual.slice(0, -1).join(', ')}, and ${withQual[withQual.length - 1]}`;
}

/** The short cite's name part: last names, or the publication when no author. */
export function shortName(fields: CiteFields): string {
  const last = fields.authors.flatMap((a) => (tidy(a.name) ? authorLastNames(tidy(a.name)).slice(0, 1) : []));
  if (last.length > 0) return joinShortNames(last, last.length > 2);
  return tidy(fields.publication);
}

export function buildCite(fields: CiteFields, opts: CiteFormatOptions): BuiltCite {
  if (opts.style === 'standard') {
    const c = buildStandardCite(
      { authors: fields.authors, date: fields.date, title: fields.title, publication: fields.publication, url: fields.url },
      opts.now,
      opts.format,
    );
    return { text: c.text, markFrom: c.markFrom, markTo: c.markTo, shortLength: c.markTo, urlAt: c.urlAt, url: c.url };
  }
  const nowYear = opts.now.getFullYear();
  const name = shortName(fields);
  const year = fields.date ? formatShortYear(fields.date.year, opts.shortFormat, nowYear) : 'n.d.';
  const short = name ? `${name} ${year}` : year;
  const pieces: string[] = [];
  const block = authorBlock(fields.authors);
  if (block) pieces.push(block);
  const title = tidy(fields.title).replace(/[,.]$/, '');
  if (title) pieces.push(`"${title},"`);
  const pub = tidy(fields.publication);
  if (pub && pub !== block) pieces.push(pub);
  if (fields.date) pieces.push(formatCiteDate(fields.date, opts.dateFormat));
  const url = sanitizeCiteUrl(tidy(fields.url));
  if (url) {
    pieces.push(url);
    pieces.push(`accessed ${formatToday(opts.now, opts.dateFormat)}`);
  }
  const long = pieces.join(', ').replace(/,", /g, '," ').replace(/,"$/, '"');
  const text = long ? `${short} [${long}]` : short;
  return { text, markFrom: 0, markTo: short.length, shortLength: short.length, urlAt: url ? text.indexOf(url, short.length) : -1, url };
}

/** The cite paragraph: cite mark on the oral / short cite, link mark on
 *  the URL (`cite.url`, the sanitized address; `url` is the fallback for
 *  older callers). Nothing else in the cite is formatted. */
export function citeParagraph(cite: BuiltCite, url: string): PMNode {
  const citeMark = schema.marks['cite_mark']!.create();
  const u = cite.url || tidy(url);
  const linked = cite.urlAt >= cite.markTo && /^https?:\/\//i.test(u) && cite.text.startsWith(u, cite.urlAt);
  const link: Mark | null = linked ? schema.marks['link']!.create({ href: u }) : null;
  const cuts = [...new Set([0, cite.markFrom, cite.markTo, ...(linked ? [cite.urlAt, cite.urlAt + u.length] : []), cite.text.length])]
    .filter((n) => n >= 0 && n <= cite.text.length)
    .sort((a, b) => a - b);
  const parts: PMNode[] = [];
  for (let i = 0; i + 1 < cuts.length; i++) {
    const a = cuts[i]!;
    const b = cuts[i + 1]!;
    if (b <= a) continue;
    const marks = a >= cite.markFrom && b <= cite.markTo ? [citeMark] : link && a === cite.urlAt ? [link] : [];
    parts.push(schema.text(cite.text.slice(a, b), marks));
  }
  return schema.nodes['cite_paragraph']!.create(null, parts);
}

/** The title line: "<<Title>> Title of Article." */
export function titleLine(title: string): string {
  const t = tidy(title).replace(/^["“]+|["”]+$/g, '');
  if (!t) return '';
  return `<<Title>> ${/[.?!]$/.test(t) ? t : `${t}.`}`;
}

export interface BuildCardOptions {
  /** Lead the body with "<<Title>> …". */
  title?: string;
}

/** tag + cite + plain body paragraphs, as one card node. Each source
 *  paragraph stays one paragraph (never merged or split). */
export function buildCard(tag: string, cite: BuiltCite, url: string, paragraphs: readonly string[], opts: BuildCardOptions = {}): PMNode {
  const t = tidy(tag);
  const children: PMNode[] = [schema.nodes['tag']!.create({ id: newHeadingId() }, t ? schema.text(t) : null)];
  children.push(citeParagraph(cite, url));
  const head = opts.title ? titleLine(opts.title) : '';
  if (head) children.push(schema.nodes['card_body']!.create(null, schema.text(head)));
  for (const p of paragraphs) {
    const text = tidy(p);
    if (text) children.push(schema.nodes['card_body']!.create(null, schema.text(text)));
  }
  return schema.nodes['card']!.createChecked(null, children);
}

export interface CardBuildOptions extends CiteFormatOptions {
  /** Lead the body with "<<Title>> …". */
  titleLine?: boolean;
}

/** An article's cite in the given style (standard-style qualifications
 *  trimmed to the style's limit). */
export function citeFor(meta: ArticleMeta, opts: CardBuildOptions): BuiltCite {
  const authors = opts.style === 'standard' ? meta.authors.map((a) => ({ ...a, qual: trimQual(a.qual, opts.format?.qualMax) })) : meta.authors;
  return buildCite({ authors, date: meta.date, title: meta.title, publication: meta.publication, url: meta.url }, opts);
}

/** Insert the card at the nearest card slot to the cursor; caret goes to
 *  the end of the tag (so an empty tag can be typed straight away). */
export function insertCardTransaction(state: EditorState, card: PMNode): Transaction {
  const content = Fragment.from(card);
  const at = insertAtCursorPos(state.doc, state.selection.head, content);
  const tr = state.tr.insert(at, content);
  const tagEnd = at + 1 + card.child(0).nodeSize - 1;
  tr.setSelection(TextSelection.create(tr.doc, tagEnd));
  return tr.scrollIntoView();
}

/**
 * Smart Cite Help — the cite checker. Pure: a ProseMirror doc in, a list
 * of per-card reports out. Offline and deterministic (cite-parse.ts does
 * the reading).
 *
 * What a card's cite is:
 *   - its first `cite_paragraph` plus any cite paragraphs right after it
 *     (a cite split over two lines is one cite), or
 *   - when it has none, the first paragraph under the tag/undertags if
 *     that paragraph READS as a cite (short cite + date/URL/title, or a
 *     bare URL) — an "unstyled" cite the F8 mark never reached.
 *
 * Incremental: a card's own findings depend only on the card node and
 * the options, and ProseMirror keeps unchanged nodes identical across
 * transactions — so `CiteCheckCache` keys them by node identity and a
 * re-check after a keystroke only re-reads the card that changed. The
 * cross-card findings (duplicate cards, one short cite for two sources)
 * are a cheap map pass over the cached results.
 */
import type { Node as PMNode } from 'prosemirror-model';
import { QUAL_PLACEHOLDER, formatHasPlace, shortFormatOf, type CiteFormat } from './cite-format.js';
import {
  OBJ,
  REPORTER_RE,
  formatShortYear,
  isStandardCite,
  joinShortNames,
  parseCite,
  titleCaseName,
  type ParsedCite,
  type ShortCiteFormat,
} from './cite-parse.js';
import { normalizeCiteText } from './copy-matching-cite.js';
import { ARCHIVE_URL, sanitizeCiteUrl } from './cite-url.js';

export type CiteIssueKind =
  | 'no-cite'
  | 'url-only'
  | 'missing-author'
  | 'missing-date'
  | 'unstyled'
  | 'missing-source'
  | 'missing-url'
  | 'no-short'
  | 'short-only'
  | 'nd'
  | 'year-range'
  | 'year-mismatch'
  | 'dup-cite'
  | 'dup-card'
  | 'short-collision'
  | 'short-format'
  | 'short-unstyled'
  | 'spacing'
  | 'access-date'
  | 'missing-qual'
  | 'cite-formatted'
  | 'url-tracking';

export type CiteSeverity = 'error' | 'warn' | 'info';

export interface CiteIssue {
  kind: CiteIssueKind;
  severity: CiteSeverity;
  message: string;
}

export interface CiteCheckOptions {
  shortFormat: ShortCiteFormat;
  requireUrl: boolean;
  now: Date;
  /** The user's cite format, while they write the standard style: Check
   *  Cites then also accepts its year form and Cite-mark placement, asks
   *  for no access date, and asks for a URL only when the format has one. */
  format?: CiteFormat;
}

export const SEVERITY: Record<CiteIssueKind, CiteSeverity> = {
  'no-cite': 'error',
  'url-only': 'error',
  'missing-author': 'error',
  'missing-date': 'error',
  unstyled: 'warn',
  'missing-source': 'warn',
  'missing-url': 'warn',
  'no-short': 'warn',
  'short-only': 'warn',
  nd: 'warn',
  'year-range': 'warn',
  'year-mismatch': 'warn',
  'dup-cite': 'warn',
  'dup-card': 'info',
  'short-collision': 'info',
  'short-format': 'info',
  'short-unstyled': 'info',
  spacing: 'info',
  'access-date': 'info',
  'missing-qual': 'warn',
  'cite-formatted': 'warn',
  'url-tracking': 'info',
};

/** Marks the guide keeps out of a cite: it stays plain but for the Cite
 *  style on the oral cite (bold is fine only under that style). */
const CITE_FORMAT_MARKS = new Set(['underline_mark', 'underline_direct', 'emphasis_mark', 'highlight']);

/** Whether the cite paragraphs carry underline, emphasis, highlight, or
 *  bold outside the Cite style. */
export function citeHasFormatting(card: PMNode, indices: readonly number[]): boolean {
  for (const idx of indices) {
    let found = false;
    card.child(idx).forEach((child) => {
      if (found || !child.isText) return;
      const names = child.marks.map((m) => m.type.name);
      if (names.some((n) => CITE_FORMAT_MARKS.has(n))) found = true;
      else if (names.includes('bold') && !names.includes('cite_mark') && (child.text ?? '').trim()) found = true;
    });
    if (found) return true;
  }
  return false;
}

/** URLs in the cite that still carry tracking codes or text fragments. */
export function trackedUrls(p: ParsedCite): Array<{ from: number; to: number; clean: string }> {
  const out: Array<{ from: number; to: number; clean: string }> = [];
  for (const u of p.urls) {
    // An archive link holds the archived page's own address, which must
    // stay exactly as captured.
    if (ARCHIVE_URL.test(u.text)) continue;
    const clean = sanitizeCiteUrl(u.text);
    if (clean && clean !== u.text) out.push({ from: u.from, to: u.to, clean });
  }
  return out;
}

const SEVERITY_RANK: Record<CiteSeverity, number> = { error: 0, warn: 1, info: 2 };

// ---------------------------------------------------------------- text maps

/** A run of the cite's joined text that lives in one paragraph. */
export interface CiteSegment {
  /** Offset of the run in the joined text. */
  start: number;
  /** Length of the run (the paragraph's inline content size). */
  length: number;
  /** Paragraph index inside the card. */
  index: number;
}

/** The cite of one card, as text with a map back to the card. */
export interface CardCite {
  /** Child indices of the cite paragraphs (consecutive). */
  indices: number[];
  /** Joined text, one space between paragraphs, U+FFFC for inline objects. */
  text: string;
  segments: CiteSegment[];
  /** Offsets in `text` that are paragraph joins (never edit across them). */
  joins: number[];
  /** Cite-marked runs, in `text` offsets. */
  marked: Array<[number, number]>;
  /** False when the cite is a body paragraph that only reads like one. */
  styled: boolean;
  parsed: ParsedCite;
}

/** The paragraph's inline content as text: 1 char per position. */
export function inlineText(node: PMNode): string {
  let s = '';
  node.forEach((child) => {
    s += child.isText ? child.text ?? '' : OBJ.repeat(child.nodeSize);
  });
  return s;
}

function markedRuns(node: PMNode, base: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let off = 0;
  node.forEach((child) => {
    const end = off + child.nodeSize;
    if (child.isText && child.marks.some((m) => m.type.name === 'cite_mark')) {
      const last = out[out.length - 1];
      if (last && last[1] === base + off) last[1] = base + end;
      else out.push([base + off, base + end]);
    }
    off = end;
  });
  return out;
}

const BODY_TYPES = new Set(['card_body', 'cite_paragraph']);

/** Read a card's cite (see the module comment), or null. */
export function readCardCite(card: PMNode, now: Date): CardCite | null {
  let first = -1;
  for (let i = 1; i < card.childCount; i++) {
    if (card.child(i).type.name === 'cite_paragraph') {
      first = i;
      break;
    }
  }
  let styled = true;
  if (first < 0) {
    // The slot right under the tag and its undertags.
    let i = 1;
    while (i < card.childCount && card.child(i).type.name === 'undertag') i++;
    if (i >= card.childCount || card.child(i).type.name !== 'card_body') return null;
    first = i;
    styled = false;
  }
  const indices = [first];
  if (styled) {
    for (let i = first + 1; i < card.childCount && card.child(i).type.name === 'cite_paragraph'; i++) indices.push(i);
  }
  let text = '';
  const segments: CiteSegment[] = [];
  const joins: number[] = [];
  const marked: Array<[number, number]> = [];
  for (const idx of indices) {
    if (text.length > 0) {
      joins.push(text.length);
      text += ' ';
    }
    const para = card.child(idx);
    const t = inlineText(para);
    segments.push({ start: text.length, length: t.length, index: idx });
    marked.push(...markedRuns(para, text.length));
    text += t;
  }
  const parsed = parseCite(text, { marked, now });
  if (!styled && !looksLikeCite(parsed)) return null;
  return { indices, text, segments, joins, marked, styled, parsed };
}

/** An unmarked body paragraph reads as a cite when it opens with a short
 *  cite and carries a date, URL or quoted title — or is a bare URL. */
export function looksLikeCite(p: ParsedCite): boolean {
  if (p.urlOnly) return true;
  if (!p.short) return false;
  if (p.text.length > 900) return false;
  // "Smith 20" on its own: a short cite waiting for its long cite.
  if (p.text.trim() === p.short.text) return true;
  return p.urls.length > 0 || p.pubDate !== null || p.title !== null || /^[[(]/.test(p.long);
}

// ---------------------------------------------------------------- per card

/** What one card contributes, independent of its position and neighbours. */
export interface CardLocal {
  tagText: string;
  /** Child index of the first cite paragraph, or -1. */
  citeIndex: number;
  issues: CiteIssue[];
  /** Normalized whole-card text (tag + cite + body) for duplicate cards. */
  cardKey: string;
  /** Normalized short cite ("smith 20"), or ''. */
  shortKey: string;
  /** Normalized source identity (URL, else title, else long cite), or ''. */
  sourceKey: string;
  /** Has body content beyond the tag (a bare tag isn't a card yet). */
  hasContent: boolean;
}

function issue(kind: CiteIssueKind, message: string): CiteIssue {
  return { kind, severity: SEVERITY[kind], message };
}

/** The normalized short cite text for this cite under `fmt`, or null when
 *  it can't be built (no names, or no year and no month/day token). */
export function normalizedShortText(p: ParsedCite, fmt: ShortCiteFormat, nowYear: number, holdStandard = true): string | null {
  const s = p.short;
  if (!s) return null;
  const tok = s.date.text;
  // A standard-shaped cite ("Quill ’25. Quals…") is held to the standard year
  // whatever the classic setting says, so both styles stay valid.
  if (holdStandard && isStandardCite(p)) fmt = 'standard';
  let date: string;
  if (/^n\.\s?d\.?$/i.test(tok)) date = 'n.d.';
  else if (tok.includes('/')) date = tok;
  else if (/^['’]\d{1,2}-\d{1,2}$/.test(tok)) date = fmt === 'standard' ? `’${tok.slice(1)}` : tok;
  else if (s.year !== null) date = formatShortYear(s.year, fmt, nowYear);
  else return null;
  if (s.inline) {
    // Inline cites keep their names; only the date and connectors change.
    const names = p.text
      .slice(s.namesFrom, s.namesTo)
      .replace(/\s+and\s+/g, ' & ')
      .replace(/\s+et\.?\s*al\.?$/i, ' et al.');
    return `${names} ${date}`;
  }
  const allCaps = s.authors.every((a) => a === a.toUpperCase() && /\p{Lu}{2}/u.test(a));
  const authors = s.authors.map((a) => {
    // Capitals become title case only when the long cite spells the
    // name in mixed case ("SMITH 20 [John Smith…]") — CBO stays CBO.
    if (allCaps && a.length > 1 && p.long.includes(titleCaseName(a))) return titleCaseName(a);
    if (a === a.toLowerCase() && /^\p{Ll}/u.test(a)) return a.charAt(0).toUpperCase() + a.slice(1);
    return a;
  });
  return `${joinShortNames(authors, s.etAl)} ${date}`;
}

/** Spacing / punctuation edits on a cite's text, outside URLs and joins.
 *  Each edit replaces [from, to) with `insert`. Non-overlapping, sorted. */
export function spacingEdits(text: string, protect: Array<{ from: number; to: number }>, joins: readonly number[] = []): Array<{ from: number; to: number; insert: string }> {
  const edits: Array<{ from: number; to: number; insert: string }> = [];
  // Per-character masks keep every check O(edit length), so a pasted
  // line of thousands of commas or spaces stays linear.
  const locked = new Uint8Array(text.length + 1); // URLs, joins, inline objects
  for (const p of protect) locked.fill(1, Math.max(0, p.from), Math.min(text.length, p.to));
  for (const j of joins) if (j >= 0 && j < text.length) locked[j] = 1;
  for (let i = text.indexOf(OBJ); i >= 0; i = text.indexOf(OBJ, i + 1)) locked[i] = 1;
  const used = new Uint8Array(text.length + 1); // chars an edit already replaces
  const inserts = new Set<number>();
  const hit = (mask: Uint8Array, from: number, to: number): boolean => {
    if (from === to) return from > 0 && mask[from - 1] === 1 && mask[from] === 1; // strictly inside
    for (let i = from; i < to; i++) if (mask[i]) return true;
    return false;
  };
  const add = (from: number, to: number, insert: string): void => {
    if (hit(locked, from, to) || hit(used, from, to)) return;
    if (from === to) {
      if (inserts.has(from)) return;
      inserts.add(from);
    } else used.fill(1, from, to);
    edits.push({ from, to, insert });
  };
  const run = (re: RegExp, fn: (m: RegExpExecArray) => void): void => {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) fn(m);
  };
  // Leading / trailing spaces.
  const lead = /^[ \t]+/.exec(text);
  if (lead) add(0, lead[0].length, '');
  // The (?<![ \t]) anchors make each space run start one match attempt,
  // not one per space — linear on a long run of spaces.
  const trail = /(?<![ \t])[ \t]+$/.exec(text);
  if (trail && trail.index > 0) add(trail.index, text.length, '');
  // Space before , ; : ) ]
  run(/(?<![ \t])[ \t]+(?=[,;:)\]])/g, (m) => {
    if (m.index === 0) return;
    add(m.index, m.index + m[0].length, '');
  });
  // Doubled commas, and ", ," runs.
  run(/,(?:[ \t]*,)+/g, (m) => add(m.index, m.index + m[0].length, ','));
  // Runs of spaces.
  run(/ {2,}/g, (m) => {
    if (m.index === 0 || m.index + m[0].length === text.length) return;
    add(m.index, m.index + m[0].length, ' ');
  });
  // Space after an opening bracket.
  run(/([([])[ \t]+/g, (m) => add(m.index + 1, m.index + m[0].length, ''));
  // Missing space after , or ; before a letter, quote or bracket (not 1,000).
  run(/[,;](?=[\p{L}"“[(])/gu, (m) => {
    // A straight quote after the comma may be the CLOSING quote of
    // `"Title,"` — an odd count of quotes before it says so.
    if (text[m.index + 1] === '"' && (text.slice(0, m.index + 1).match(/"/g)?.length ?? 0) % 2 === 1) return;
    add(m.index + 1, m.index + 1, ' ');
  });
  return edits.sort((a, b) => a.from - b.from);
}

/** Positions a short cite should be cite-marked over, in cite text
 *  offsets, after normalization. */
export function expectedMarks(p: ParsedCite): Array<[number, number]> {
  return p.short ? p.short.markRanges : [];
}

/** The short cite's mark is one of the accepted placements. */
export function shortMarkOk(p: ParsedCite, marked: Array<[number, number]>, text: string, format?: CiteFormat): boolean {
  const s = p.short;
  if (!s) return true;
  if (markStyleMatches(s.markRanges, marked, text)) return true;
  if (s.altMarkRanges && markStyleMatches(s.altMarkRanges, marked, text)) return true;
  if (!format || !s.inline) return false;
  // The user's own placement: the last name only, or the whole name.
  let namesTo = s.namesTo;
  while (namesTo > s.namesFrom && (text[namesTo - 1] ?? '').trim() === '') namesTo--;
  const lastFrom = s.authorStarts[0] ?? s.namesFrom;
  if (format.markScope === 'last') return markStyleMatches([[lastFrom, namesTo]], marked, text);
  if (format.markScope === 'name') return markStyleMatches([[s.namesFrom, s.to]], marked, text);
  // "Quill & Vance ’25" marked as one run (co-authors in the oral cite).
  return format.coauthors === 'short' && markStyleMatches([[lastFrom, s.to]], marked, text);
}

/** The short cite as it should read, or null when it already reads right:
 *  the short-cite setting's form, a standard cite's ’YY, or (with a
 *  format) the format's own year form. */
export function shortTextFix(p: ParsedCite, opts: CiteCheckOptions): string | null {
  const s = p.short;
  if (!s) return null;
  const nowYear = opts.now.getFullYear();
  const norm = normalizedShortText(p, opts.shortFormat, nowYear);
  if (norm === null || norm === s.text) return null;
  if (opts.format && normalizedShortText(p, shortFormatOf(opts.format), nowYear, false) === s.text) return null;
  return norm;
}

/** A standard cite needs no URL when its place in print stands in: a book's
 *  "Ch. 4" / "p. 65-67", a journal's volume, a court reporter. */
export function hasPrintPlace(p: ParsedCite): boolean {
  return isStandardCite(p) && (/\b(?:Ch\.\s*\w|pp?\.\s*\d|vol\.\s*\d)/.test(p.long) || REPORTER_RE.test(p.long));
}

/** The cite mark sits exactly on the short cite (Verbatim convention):
 *  every visible character of `want` is marked and nothing visible outside
 *  it is. Whitespace is ignored either way — a mark over a neighbouring
 *  space is harmless. Shared by the checker and the style fix, so a card
 *  the list calls fine is never restyled. */
export function markStyleMatches(want: Array<[number, number]>, marked: Array<[number, number]>, text: string): boolean {
  const mask = new Uint8Array(text.length);
  for (const [x, y] of marked) mask.fill(1, Math.max(0, x), Math.min(text.length, y));
  const inWant = new Uint8Array(text.length);
  for (const [a, b] of want) inWant.fill(1, Math.max(0, a), Math.min(text.length, b));
  for (let i = 0; i < text.length; i++) {
    if (/\s/.test(text[i]!)) continue;
    if (mask[i] !== inWant[i]) return false;
  }
  return true;
}

/** A short cite alone: no long cite worth the name after it. */
export function isShortOnly(p: ParsedCite): boolean {
  if (!p.short && !p.author) return false;
  const rest = p.long.replace(/[\s[\]().,;:–—-]/g, '');
  if (!p.short) {
    // "John Smith" and nothing else.
    return p.text.trim() === (p.author ?? '').trim();
  }
  return rest.length < 12 && p.urls.length === 0 && p.title === null;
}

export function checkCardLocal(card: PMNode, opts: CiteCheckOptions): CardLocal {
  const tag = card.child(0);
  const tagText = tag.textContent.trim();
  const nowYear = opts.now.getFullYear();
  let hasContent = false;
  for (let i = 1; i < card.childCount; i++) {
    const c = card.child(i);
    if (c.type.name !== 'undertag' && c.textContent.trim()) hasContent = true;
  }
  const issues: CiteIssue[] = [];
  const cite = readCardCite(card, opts.now);
  const cardKey = normalizeCiteText(card.textBetween(0, card.content.size, ' ', ' '));
  if (!cite) {
    if (hasContent) issues.push(issue('no-cite', 'No cite under this tag'));
    return { tagText, citeIndex: -1, issues, cardKey, shortKey: '', sourceKey: '', hasContent };
  }
  const p = cite.parsed;
  const s = p.short;

  if (!cite.styled) issues.push(issue('unstyled', 'Cite is not in cite style'));

  // Duplicate cite paragraphs inside the card.
  const seen = new Set<string>();
  for (let i = 1; i < card.childCount; i++) {
    const c = card.child(i);
    if (c.type.name !== 'cite_paragraph') continue;
    const k = normalizeCiteText(c.textContent);
    if (!k) continue;
    if (seen.has(k)) {
      issues.push(issue('dup-cite', 'The same cite appears twice in this card'));
      break;
    }
    seen.add(k);
  }

  if (p.urlOnly) {
    issues.push(issue('url-only', 'Cite is only a URL'));
  } else if (isShortOnly(p)) {
    issues.push(issue('short-only', 'Short cite only — no full citation'));
  } else {
    const hasYear = (s?.year ?? null) !== null || p.dates.some((d) => d.year !== null);
    if (!s && !p.author) issues.push(issue('missing-author', 'No author'));
    if (p.noDate) issues.push(issue('nd', 'Dated "n.d." — no publication date'));
    else if (!hasYear) issues.push(issue('missing-date', 'No year or date'));
    if (!p.title && !p.source && p.urls.length === 0) issues.push(issue('missing-source', 'No title or source'));
    if (opts.requireUrl && (!opts.format || formatHasPlace(opts.format)) && p.urls.length === 0 && !hasPrintPlace(p)) issues.push(issue('missing-url', 'No URL'));
    if (!s && (p.author || hasYear)) issues.push(issue('no-short', 'No short cite (Lastname YY) before the full cite'));
  }

  // Years.
  const years = [s?.year ?? null, p.pubDate?.year ?? null].filter((y): y is number => y !== null);
  const bad = years.find((y) => y > nowYear + 1 || y < 1500);
  if (bad !== undefined) issues.push(issue('year-range', `Year ${bad} is out of range`));
  else if (s && s.year !== null && p.pubDate?.year != null && s.year !== p.pubDate.year && !/[/-]/.test(s.date.text)) {
    issues.push(issue('year-mismatch', `Short cite says ${s.date.text}, the date says ${p.pubDate.year}`));
  }

  if (s) {
    const norm = shortTextFix(p, opts);
    if (norm !== null) issues.push(issue('short-format', `Short cite should read "${norm}"`));
    if (cite.styled && !shortMarkOk(p, cite.marked, cite.text, opts.format)) {
      issues.push(issue('short-unstyled', 'Cite style is not on the short cite alone'));
    }
  }
  if (spacingEdits(cite.text, p.urls, cite.joins).length > 0) issues.push(issue('spacing', 'Spacing or punctuation'));
  // standard cites carry no access date.
  if (p.urls.length > 0 && !p.accessDate && !p.urlOnly && !isStandardCite(p) && !(opts.format && p.short?.inline)) issues.push(issue('access-date', 'No access date'));
  if (cite.text.includes(QUAL_PLACEHOLDER)) issues.push(issue('missing-qual', 'Qualifications not filled in'));
  // The guide's rule, for the Default style only (classic cites keep theirs).
  if (opts.format && cite.styled && citeHasFormatting(card, cite.indices)) issues.push(issue('cite-formatted', 'Underline, highlight or bold in the cite (only the oral cite is styled)'));
  if ((!opts.format || opts.format.sanitizeUrls) && trackedUrls(p).length > 0) issues.push(issue('url-tracking', 'URL carries tracking codes'));

  const shortKey = s ? normalizeCiteText(`${p.lastNames.join(' ')} ${s.date.text.replace(/^['’]/, '')}`) : '';
  const sourceKey = p.urls[0]
    ? p.urls[0].text.toLowerCase().replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '')
    : p.title
      ? normalizeCiteText(p.title.text)
      : normalizeCiteText(p.long);
  return { tagText, citeIndex: cite.indices[0]!, issues, cardKey, shortKey, sourceKey, hasContent };
}

// ---------------------------------------------------------------- whole doc

export interface CardCiteReport {
  /** Position of the card node. */
  pos: number;
  /** Position just after the card node. */
  end: number;
  /** Position of the cite paragraph, or -1 when there's none. */
  citePos: number;
  tagText: string;
  issues: CiteIssue[];
  /** Worst severity among the issues (null when clean). */
  worst: CiteSeverity | null;
}

/** The option set a cached finding depends on, as a string. */
export function citeCacheSig(opts: CiteCheckOptions): string {
  const now = opts.now;
  return `${opts.shortFormat}|${opts.requireUrl}|${opts.format ? JSON.stringify(opts.format) : ''}|${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`;
}

/** Remembers per-card findings by node identity, per option set. */
export class CiteCheckCache {
  private sig = '';
  private map = new WeakMap<PMNode, CardLocal>();
  /** `sig` is `citeCacheSig(opts)`; a caller looking up many cards with
   *  the same options computes it once and passes it in. */
  get(card: PMNode, opts: CiteCheckOptions, sig: string = citeCacheSig(opts)): CardLocal {
    if (sig !== this.sig) {
      this.sig = sig;
      this.map = new WeakMap();
    }
    let local = this.map.get(card);
    if (!local) {
      local = checkCardLocal(card, opts);
      this.map.set(card, local);
    }
    return local;
  }
}

export function worstOf(issues: readonly CiteIssue[]): CiteSeverity | null {
  let w: CiteSeverity | null = null;
  for (const i of issues) if (w === null || SEVERITY_RANK[i.severity] < SEVERITY_RANK[w]) w = i.severity;
  return w;
}

/**
 * Check every card in `doc` (cards are top-level: the outline headings are
 * flat textblocks). `range` limits the report to cards that touch it; the
 * cross-card checks still see the whole document.
 */
export function checkCites(
  doc: PMNode,
  opts: CiteCheckOptions,
  cache: CiteCheckCache = new CiteCheckCache(),
  range?: { from: number; to: number },
): CardCiteReport[] {
  const cards: Array<{ pos: number; node: PMNode; local: CardLocal }> = [];
  const sig = citeCacheSig(opts);
  doc.forEach((node, pos) => {
    if (node.type.name !== 'card') return;
    cards.push({ pos, node, local: cache.get(node, opts, sig) });
  });

  const seenCards = new Set<string>();
  const sourcesByShort = new Map<string, Set<string>>();
  for (const c of cards) {
    const { shortKey, sourceKey } = c.local;
    if (!shortKey || !sourceKey) continue;
    let set = sourcesByShort.get(shortKey);
    if (!set) sourcesByShort.set(shortKey, (set = new Set()));
    set.add(sourceKey);
  }

  const out: CardCiteReport[] = [];
  for (const c of cards) {
    const issues = [...c.local.issues];
    if (c.local.hasContent && c.local.cardKey) {
      if (seenCards.has(c.local.cardKey)) issues.push(issue('dup-card', 'Same card appears earlier in the document'));
      seenCards.add(c.local.cardKey);
    }
    const shortSources = c.local.shortKey ? sourcesByShort.get(c.local.shortKey) : undefined;
    if (shortSources && shortSources.size > 1) {
      issues.push(issue('short-collision', 'Another card uses this short cite for a different source'));
    }
    if (range && (c.pos + c.node.nodeSize <= range.from || c.pos >= range.to)) continue;
    let citePos = -1;
    if (c.local.citeIndex >= 0) {
      citePos = c.pos + 1;
      for (let i = 0; i < c.local.citeIndex; i++) citePos += c.node.child(i).nodeSize;
    }
    issues.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);
    out.push({ pos: c.pos, end: c.pos + c.node.nodeSize, citePos, tagText: c.local.tagText, issues, worst: worstOf(issues) });
  }
  return out;
}

/** A one-line summary for toasts: "3 cards need attention (1 error)". */
export function summarizeReports(reports: readonly CardCiteReport[]): string {
  const flagged = reports.filter((r) => r.worst === 'error' || r.worst === 'warn');
  const errors = reports.filter((r) => r.worst === 'error').length;
  const tips = reports.filter((r) => r.worst === 'info').length;
  if (reports.length === 0) return 'No cards to check.';
  if (flagged.length === 0 && tips === 0) return `All ${reports.length} cites look good.`;
  const parts: string[] = [];
  if (flagged.length > 0) parts.push(`${flagged.length} card${flagged.length === 1 ? '' : 's'} need${flagged.length === 1 ? 's' : ''} attention${errors ? ` (${errors} with errors)` : ''}`);
  if (tips > 0) parts.push(`${tips} with small fixes`);
  return `Cites: ${parts.join(', ')}.`;
}

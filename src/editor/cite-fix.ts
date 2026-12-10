/**
 * Smart Cite Help — one-key cite fixes. Offline and deterministic.
 *
 * `fixCard` runs every fix that applies to one card's cite into the
 * transaction it is handed; the commands build ONE transaction (and close
 * the history group first) so a fix — at the cursor or across the whole
 * document — is a single undo step.
 *
 * The fixes, in order:
 *   dedupe   a cite paragraph repeated inside the card is removed
 *   split    a URL-only cite becomes a full cite when the lines under it
 *            carry a byline / date / title (those lines are folded in)
 *   copy     a short-cite-only cite ("Smith 20") takes the full cite of
 *            the nearest card above whose author matches
 *   short    a missing short cite is built from the author and year
 *   normalize the short cite reads "Lastname YY" (Settings → Cites)
 *   spacing  doubled / missing spaces and stray punctuation (never in URLs)
 *   access   ", accessed <today>" after the URL when there's none
 *   style    the cite mark sits on the short cite only (Verbatim's F8
 *            convention) and an unstyled cite becomes a cite paragraph
 */
import type { Node as PMNode, Mark } from 'prosemirror-model';
import type { Command, EditorState, Transaction } from 'prosemirror-state';
import { closeHistory } from 'prosemirror-history';
import { schema } from '../schema/index.js';
import {
  authorLastNames,
  findDates,
  foldName,
  formatCiteDate,
  formatShortYear,
  formatToday,
  joinShortNames,
  type CiteDateFormat,
  type DateHit,
} from './cite-parse.js';
import {
  isShortOnly,
  normalizedShortText,
  shortTextFix,
  readCardCite,
  shortMarkOk,
  spacingEdits,
  citeHasFormatting,
  trackedUrls,
  type CardCite,
  type CiteCheckOptions,
} from './cite-check.js';
import { isStandardCite } from './cite-parse.js';
import { buildStandardCite, oralDateToken, type CiteStyle } from './cite-format.js';
import { sanitizeCiteUrl } from './cite-url.js';
import { normalizeCiteText } from './copy-matching-cite.js';

export interface CiteFixOptions extends CiteCheckOptions {
  dateFormat: CiteDateFormat;
  /** The style cites the fixes BUILD are written in (Settings → Cites).
   *  Existing cites keep their own style either way. Default classic. */
  style?: CiteStyle;
}

export type CiteFixKind = 'dedupe' | 'split' | 'copy' | 'short' | 'normalize' | 'spacing' | 'access' | 'style' | 'sanitize' | 'unformat';

export const FIX_LABELS: Record<CiteFixKind, string> = {
  dedupe: 'removed a repeated cite',
  split: 'built the cite from the URL and byline',
  copy: 'copied the cite from the card above',
  short: 'added the short cite',
  normalize: 'normalized the short cite',
  spacing: 'fixed spacing',
  access: 'added the access date',
  style: 'styled the short cite',
  sanitize: 'cleaned tracking codes out of the URL',
  unformat: 'took underline / highlight / bold out of the cite',
};

interface TextEdit {
  from: number;
  to: number;
  insert: string;
}

// ---------------------------------------------------------------- positions

function childPos(card: PMNode, cardPos: number, index: number): number {
  let pos = cardPos + 1;
  for (let i = 0; i < index; i++) pos += card.child(i).nodeSize;
  return pos;
}

/** Document position of cite-text offset `o`. An offset on a join maps to
 *  the end of the paragraph before it. */
function posOf(card: PMNode, cardPos: number, cite: CardCite, o: number): number {
  let seg = cite.segments[0]!;
  for (const s of cite.segments) {
    if (o >= s.start) seg = s;
  }
  const inSeg = Math.min(Math.max(o - seg.start, 0), seg.length);
  return childPos(card, cardPos, seg.index) + 1 + inSeg;
}

function cardAt(tr: Transaction, cardPos: number): PMNode | null {
  const node = tr.doc.nodeAt(cardPos);
  return node && node.type.name === 'card' ? node : null;
}

/** Marks an inserted run should carry: its neighbour's, minus the link and
 *  the cite mark (the style step places that). */
function insertMarks(tr: Transaction, pos: number): readonly Mark[] {
  return tr.doc.resolve(pos).marks().filter((m) => m.type.name !== 'link' && m.type.name !== 'cite_mark');
}

function applyEdits(tr: Transaction, cardPos: number, edits: TextEdit[], now: Date): boolean {
  if (edits.length === 0) return false;
  const card = cardAt(tr, cardPos);
  if (!card) return false;
  const cite = readCardCite(card, now);
  if (!cite) return false;
  // Positions are computed up front against this doc, then applied from
  // the end backwards so earlier positions stay valid.
  const placed = edits
    .map((e) => ({ a: posOf(card, cardPos, cite, e.from), b: posOf(card, cardPos, cite, e.to), insert: e.insert }))
    // Back to front; at a tie the range replace goes before the zero-width
    // insert, so the replace never swallows the inserted text.
    .sort((x, y) => y.a - x.a || (y.b - y.a) - (x.b - x.a));
  for (const { a, b, insert } of placed) {
    if (insert) tr.replaceWith(a, b, schema.text(insert, insertMarks(tr, a)));
    else if (b > a) tr.delete(a, b);
  }
  return true;
}

// ---------------------------------------------------------------- fixes

function fixDedupe(tr: Transaction, cardPos: number): boolean {
  const card = cardAt(tr, cardPos);
  if (!card) return false;
  const seen = new Set<string>();
  const drop: number[] = [];
  for (let i = 1; i < card.childCount; i++) {
    const c = card.child(i);
    if (c.type.name !== 'cite_paragraph') continue;
    const k = normalizeCiteText(c.textContent);
    if (!k) continue;
    if (seen.has(k)) drop.push(i);
    else seen.add(k);
  }
  for (const i of drop.reverse()) {
    const at = childPos(card, cardPos, i);
    tr.delete(at, at + card.child(i).nodeSize);
  }
  return drop.length > 0;
}

/** Well-known outlets, for a URL-only cite with no byline. */
const OUTLETS: Record<string, string> = {
  'nytimes.com': 'New York Times',
  'washingtonpost.com': 'Washington Post',
  'wsj.com': 'Wall Street Journal',
  'theguardian.com': 'The Guardian',
  'foreignaffairs.com': 'Foreign Affairs',
  'foreignpolicy.com': 'Foreign Policy',
  'brookings.edu': 'Brookings Institution',
  'rand.org': 'RAND Corporation',
  'politico.com': 'Politico',
  'reuters.com': 'Reuters',
  'apnews.com': 'Associated Press',
  'bbc.com': 'BBC',
  'bbc.co.uk': 'BBC',
  'cnn.com': 'CNN',
  'bloomberg.com': 'Bloomberg',
  'economist.com': 'The Economist',
  'theatlantic.com': 'The Atlantic',
  'vox.com': 'Vox',
  'npr.org': 'NPR',
  'axios.com': 'Axios',
  'ft.com': 'Financial Times',
  'nature.com': 'Nature',
  'science.org': 'Science',
  'warontherocks.com': 'War on the Rocks',
  'lawfaremedia.org': 'Lawfare',
  'cfr.org': 'Council on Foreign Relations',
  'csis.org': 'CSIS',
  // Think tanks and government sources the Research panel searches or links
  // (their PDFs carry no page meta, so the host names the publication).
  'heritage.org': 'Heritage Foundation',
  'cato.org': 'Cato Institute',
  'carnegieendowment.org': 'Carnegie Endowment for International Peace',
  'hoover.org': 'Hoover Institution',
  'aei.org': 'American Enterprise Institute',
  'belfercenter.org': 'Belfer Center',
  'atlanticcouncil.org': 'Atlantic Council',
  'americanprogress.org': 'Center for American Progress',
  'urban.org': 'Urban Institute',
  'niskanencenter.org': 'Niskanen Center',
  'thirdway.org': 'Third Way',
  'lowyinstitute.org': 'Lowy Institute',
  'chathamhouse.org': 'Chatham House',
  'crsreports.congress.gov': 'Congressional Research Service',
  'everycrsreport.com': 'Congressional Research Service',
  'gao.gov': 'Government Accountability Office',
  'cbo.gov': 'Congressional Budget Office',
  'federalregister.gov': 'Federal Register',
  'osti.gov': 'Office of Scientific and Technical Information',
  'thehill.com': 'The Hill',
  'nbcnews.com': 'NBC News',
  'cbsnews.com': 'CBS News',
  'abcnews.go.com': 'ABC News',
  'aljazeera.com': 'Al Jazeera',
  'forbes.com': 'Forbes',
  'wired.com': 'Wired',
  'newyorker.com': 'The New Yorker',
  'time.com': 'Time',
};

export function outletFromUrl(url: string): string | null {
  const m = /^(?:https?:\/\/)?(?:www\.)?([^/?#:]+)/i.exec(url.trim());
  if (!m) return null;
  const host = m[1]!.toLowerCase();
  for (const [domain, name] of Object.entries(OUTLETS)) {
    if (host === domain || host.endsWith(`.${domain}`)) return name;
  }
  return host;
}

export interface UrlMeta {
  author: string | null;
  title: string | null;
  publication: string | null;
  date: DateHit | null;
  /** Indices (into the lines handed in) that were read as metadata. */
  consumed: number[];
}

const BYLINE_RE = /^\s*(?:by|written by|authors?:?)\s+(.+)$/i;
const DATE_FILLER = /\b(?:published|updated|posted|last|modified|on|at|am|pm|et|est|edt|pt|gmt|utc|monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun)\b|\d{1,2}:\d{2}|[|•·,–—-]/gi;

/** A byline's names: "Ann Smith and Bo Jones", stopping at a separator. */
function bylineNames(rest: string): { names: string; tail: string } | null {
  const cut = /\s*(?:[|•·]|\s[–—-]\s|,\s*(?=(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec|\d))|\s+(?:on|updated|published)\s)/i.exec(rest);
  const names = (cut ? rest.slice(0, cut.index) : rest).trim().replace(/[.,]$/, '');
  const tail = cut ? rest.slice(cut.index + cut[0].length) : '';
  if (!names || names.length > 80 || !/^\p{Lu}/u.test(names) || authorLastNames(names).length === 0) return null;
  return { names, tail };
}

/**
 * Read a byline, a date and a title out of the lines under a URL-only
 * cite (a pasted article header). Stops at the first line that is plain
 * body text. Null when there's no date or no author/outlet to cite.
 */
export function extractUrlMeta(lines: readonly string[], url: string, now: Date): UrlMeta | null {
  const nowYear = now.getFullYear();
  let author: string | null = null;
  let title: string | null = null;
  let date: DateHit | null = null;
  const consumed: number[] = [];
  for (let i = 0; i < lines.length && i < 6; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    if (line.length > 200) break;
    const by = BYLINE_RE.exec(line);
    if (by && !author) {
      const names = bylineNames(by[1]!);
      if (names) {
        author = names.names;
        const d = findDates(names.tail, [], nowYear).find((h) => h.year !== null);
        if (d && !date) date = d;
        consumed.push(i);
        continue;
      }
    }
    const dates = findDates(line, [], nowYear).filter((h) => h.year !== null);
    if (dates.length > 0 && !date) {
      let rest = line;
      for (const d of [...dates].reverse()) rest = rest.slice(0, d.from) + rest.slice(d.to);
      const leftover = rest.replace(DATE_FILLER, ' ').trim().split(/\s+/).filter(Boolean);
      if (leftover.length <= 1) {
        date = dates[0]!;
        consumed.push(i);
        continue;
      }
    }
    const words = line.split(/\s+/).length;
    const reads = /^[\p{Lu}"“'‘\d]/u.test(line) && words >= 2 && words <= 30 && !/[.]$/.test(line);
    if (!title && !author && !date && reads) {
      title = line.replace(/^["“]|["”]$/g, '');
      consumed.push(i);
      continue;
    }
    break;
  }
  const publication = outletFromUrl(url);
  if (!date || (!author && !publication)) return null;
  return { author, title, publication, date, consumed };
}

/** The cite text a URL-only cite becomes, and where its oral cite (the
 *  Cite-marked span) sits: [markFrom, markTo). `shortLength` = markTo
 *  for a classic cite, whose short cite leads. */
export function buildCiteFromMeta(meta: UrlMeta, url: string, opts: CiteFixOptions, accessText: string | null): { text: string; shortLength: number; markFrom: number; markTo: number } {
  const nowYear = opts.now.getFullYear();
  const year = meta.date!.year!;
  if (opts.style !== 'standard' || !opts.format || opts.format.sanitizeUrls) url = sanitizeCiteUrl(url);
  if (opts.style === 'standard') {
    const names = meta.author ? splitAuthorNames(meta.author) : [];
    const built = buildStandardCite(
      {
        authors: names.map((name) => ({ name, qual: '' })),
        date: { year, month: meta.date!.month, day: meta.date!.day },
        title: meta.title ?? '',
        publication: meta.publication ?? '',
        url,
      },
      opts.now,
      opts.format,
    );
    return { text: built.text, shortLength: built.markTo, markFrom: built.markFrom, markTo: built.markTo };
  }
  const last = meta.author ? authorLastNames(meta.author) : [];
  const name = last.length > 0 ? joinShortNames(last, last.length > 2) : meta.publication!;
  const short = `${name} ${formatShortYear(year, opts.shortFormat, nowYear)}`;
  const pieces: string[] = [];
  if (meta.author) pieces.push(meta.author);
  if (meta.title) pieces.push(`"${meta.title.replace(/[,.]$/, '')},"`);
  if (meta.publication) pieces.push(meta.publication);
  pieces.push(formatCiteDate({ year, month: meta.date!.month, day: meta.date!.day }, opts.dateFormat));
  pieces.push(url);
  pieces.push(accessText ?? `accessed ${formatToday(opts.now, opts.dateFormat)}`);
  const long = pieces.join(', ').replace(/,", /g, '," ');
  return { text: `${short} [${long}]`, shortLength: short.length, markFrom: 0, markTo: short.length };
}

/** "Ann Smith and Bo Jones" / "Ann Smith, Bo Jones & Cy Lee" → each name. */
function splitAuthorNames(author: string): string[] {
  return author
    .split(/\s*(?:,\s*(?:and\s+|&\s*)?|\s&\s|\sand\s)\s*/)
    .map((n) => n.trim())
    .filter((n) => n && !/^et\.?\s*al\.?$/i.test(n));
}

function fixSplit(tr: Transaction, cardPos: number, opts: CiteFixOptions): boolean {
  const card = cardAt(tr, cardPos);
  if (!card) return false;
  const cite = readCardCite(card, opts.now);
  if (!cite || !cite.parsed.urlOnly) return false;
  const url = cite.parsed.urls[0]!;
  const lastIdx = cite.indices[cite.indices.length - 1]!;
  const lineIdx: number[] = [];
  const lines: string[] = [];
  for (let i = lastIdx + 1; i < card.childCount && lines.length < 6; i++) {
    const c = card.child(i);
    if (c.type.name !== 'card_body') break;
    lineIdx.push(i);
    lines.push(c.textContent);
  }
  const meta = extractUrlMeta(lines, url.text, opts.now);
  if (!meta) return false;
  const built = buildCiteFromMeta(meta, url.text, opts, cite.parsed.accessDate?.text ?? null);

  // Carry the URL's link over to the new text.
  let link: Mark | null = null;
  const firstPara = card.child(cite.indices[0]!);
  firstPara.forEach((child) => {
    const l = child.marks.find((m) => m.type.name === 'link');
    if (l && !link) link = l;
  });
  const citeMark = schema.marks['cite_mark']!.create();
  const cleanUrl = sanitizeCiteUrl(url.text);
  const urlAt = cleanUrl ? built.text.lastIndexOf(cleanUrl) : -1;
  const linkMark: Mark | null = link && urlAt >= built.markTo ? (link as Mark).type.create({ ...(link as Mark).attrs, href: cleanUrl }) : null;
  const cuts = [...new Set([0, built.markFrom, built.markTo, ...(linkMark ? [urlAt, urlAt + cleanUrl.length] : []), built.text.length])].sort((a, b) => a - b);
  const parts: PMNode[] = [];
  for (let i = 0; i + 1 < cuts.length; i++) {
    const a = cuts[i]!;
    const b = cuts[i + 1]!;
    if (b <= a) continue;
    const marks = a >= built.markFrom && b <= built.markTo ? [citeMark] : linkMark && a === urlAt ? [linkMark] : [];
    parts.push(schema.text(built.text.slice(a, b), marks));
  }
  const para = schema.nodes['cite_paragraph']!.create(firstPara.attrs, parts);

  // Consumed lines first (they sit after the cite), then the cite itself.
  for (const k of [...meta.consumed].reverse()) {
    const idx = lineIdx[k]!;
    const at = childPos(card, cardPos, idx);
    tr.delete(at, at + card.child(idx).nodeSize);
  }
  const from = childPos(card, cardPos, cite.indices[0]!);
  const to = childPos(card, cardPos, lastIdx) + card.child(lastIdx).nodeSize;
  tr.replaceWith(from, to, para);
  return true;
}

/**
 * The card above whose complete cite names the same author AND year, among
 * the 40 cards before this one. Deliberately cautious, since the copy
 * replaces the user's cite: no year (n.d., month/day only) means no copy,
 * and two different sources that both fit ("Smith 20" for two Smiths)
 * mean no copy either.
 */
export function findCiteAbove(doc: PMNode, cardPos: number, lastName: string, year: number | null, now: Date): { node: PMNode; indices: number[] } | null {
  if (year === null) return null;
  const before: PMNode[] = [];
  doc.forEach((node, pos) => {
    if (pos < cardPos && node.type.name === 'card') before.push(node);
  });
  const want = foldName(lastName);
  let found: { node: PMNode; indices: number[]; key: string } | null = null;
  for (let i = before.length - 1, n = 0; i >= 0 && n < 40; i--, n++) {
    const node = before[i]!;
    const cite = readCardCite(node, now);
    if (!cite || !cite.styled || cite.parsed.urlOnly || isShortOnly(cite.parsed)) continue;
    const names = cite.parsed.lastNames.map(foldName);
    if (names[0] !== want) continue;
    const theirYears = [cite.parsed.short?.year ?? null, cite.parsed.pubDate?.year ?? null];
    if (!theirYears.includes(year)) continue;
    const key = normalizeCiteText(cite.text);
    if (!found) found = { node, indices: cite.indices, key };
    else if (found.key !== key) return null; // two sources fit: ambiguous
  }
  return found ? { node: found.node, indices: found.indices } : null;
}

function fixCopyAbove(tr: Transaction, cardPos: number, opts: CiteFixOptions): boolean {
  const card = cardAt(tr, cardPos);
  if (!card) return false;
  const cite = readCardCite(card, opts.now);
  if (!cite || !isShortOnly(cite.parsed)) return false;
  const name = cite.parsed.lastNames[0];
  if (!name) return false;
  const found = findCiteAbove(tr.doc, cardPos, name, cite.parsed.short?.year ?? null, opts.now);
  if (!found) return false;
  const copies = found.indices.map((i) => {
    const src = found.node.child(i);
    return src.type.create(src.attrs, src.content, src.marks);
  });
  const from = childPos(card, cardPos, cite.indices[0]!);
  const lastIdx = cite.indices[cite.indices.length - 1]!;
  const to = childPos(card, cardPos, lastIdx) + card.child(lastIdx).nodeSize;
  tr.replaceWith(from, to, copies);
  return true;
}

function bestYear(cite: CardCite): number | null {
  const p = cite.parsed;
  return p.short?.year ?? p.pubDate?.year ?? p.dates.find((d) => d.year !== null)?.year ?? null;
}

function fixInsertShort(tr: Transaction, cardPos: number, opts: CiteFixOptions): boolean {
  const card = cardAt(tr, cardPos);
  if (!card) return false;
  const cite = readCardCite(card, opts.now);
  if (!cite) return false;
  const p = cite.parsed;
  if (p.short || !p.author || p.urlOnly || isShortOnly(p)) return false;
  const year = bestYear(cite);
  if (year === null) return false;
  const last = authorLastNames(p.author);
  if (last.length === 0) return false;
  // standard: the oral cite is the first author's name + "’YY", in place:
  // "John Smith. Professor…" → "John Smith ’20. Professor…". Only for a
  // standard-shaped cite (it opens with the name and goes on with a period); a
  // classic cite ("[John Smith, …", "John Smith, …, accessed …") gets the
  // classic short cite below, so the two styles are never mixed.
  const first = splitAuthorNames(p.author)[0] ?? p.author;
  const at = p.text.indexOf(first);
  const sepRe = opts.format?.separator === 'comma' ? /^\s*[.,](?:\s|$)/ : /^\s*\.(?:\s|$)/;
  const standardShaped = at >= 0 && p.text.slice(0, at).trim() === '' && sepRe.test(p.text.slice(at + first.length)) && !p.accessDate;
  if (opts.style === 'standard' && standardShaped) {
    const date = p.pubDate ?? p.dates.find((d) => d.year !== null) ?? null;
    const token = oralDateToken({ year, month: date?.year === year ? date.month : null, day: date?.year === year ? date.day : null }, opts.now, opts.format);
    const end = at + first.length;
    return applyEdits(tr, cardPos, [{ from: end, to: end, insert: ` ${token}` }], opts.now);
  }
  const short =`${joinShortNames(last, last.length > 2 || /et\.?\s*al/i.test(p.author))} ${formatShortYear(year, opts.shortFormat, opts.now.getFullYear())}`;
  const start = p.longFrom;
  const edits: TextEdit[] = [];
  if (/^[[(]/.test(p.text.slice(start))) {
    edits.push({ from: start, to: start, insert: `${short} ` });
  } else {
    edits.push({ from: start, to: start, insert: `${short} [` });
    let end = p.signature ? p.signature.from : p.text.length;
    while (end > start && /\s/.test(p.text[end - 1]!)) end--;
    edits.push({ from: end, to: end, insert: ']' });
  }
  return applyEdits(tr, cardPos, edits, opts.now);
}

function fixNormalize(tr: Transaction, cardPos: number, opts: CiteFixOptions): boolean {
  const card = cardAt(tr, cardPos);
  if (!card) return false;
  const cite = readCardCite(card, opts.now);
  const s = cite?.parsed.short;
  if (!cite || !s) return false;
  const norm = shortTextFix(cite.parsed, opts) ?? s.text;
  const glued = !s.inline && /^[[(]/.test(cite.text.slice(s.to));
  if (norm === s.text && !glued) return false;
  return applyEdits(tr, cardPos, [{ from: s.from, to: s.to, insert: glued ? `${norm} ` : norm }], opts.now);
}

function fixSpacing(tr: Transaction, cardPos: number, opts: CiteFixOptions): boolean {
  const card = cardAt(tr, cardPos);
  if (!card) return false;
  const cite = readCardCite(card, opts.now);
  if (!cite) return false;
  return applyEdits(tr, cardPos, spacingEdits(cite.text, cite.parsed.urls, cite.joins), opts.now);
}

function fixAccessDate(tr: Transaction, cardPos: number, opts: CiteFixOptions): boolean {
  const card = cardAt(tr, cardPos);
  if (!card) return false;
  const cite = readCardCite(card, opts.now);
  if (!cite) return false;
  const p = cite.parsed;
  // standard cites carry no access date.
  if (p.urls.length === 0 || p.accessDate || p.urlOnly || isStandardCite(p) || (opts.format && p.short?.inline)) return false;
  const text = p.text;
  const end = p.signature ? p.signature.from : text.length;
  const lastUrl = p.urls[p.urls.length - 1]!;
  let at: number;
  if (/^[\s.,;]*[\])]?[\s.]*$/.test(text.slice(lastUrl.to, end))) at = lastUrl.to;
  else {
    let e = end;
    while (e > 0 && /\s/.test(text[e - 1]!)) e--;
    at = /[\])]/.test(text[e - 1] ?? '') ? e - 1 : e;
    while (at > 0 && /[\s.]/.test(text[at - 1]!)) at--;
  }
  const before = text.slice(0, at).trimEnd();
  const sep = before.endsWith(',') ? ' ' : ', ';
  return applyEdits(tr, cardPos, [{ from: at, to: at, insert: `${sep}accessed ${formatToday(opts.now, opts.dateFormat)}` }], opts.now);
}

function fixStyle(tr: Transaction, cardPos: number, opts: CiteFixOptions): boolean {
  const card = cardAt(tr, cardPos);
  if (!card) return false;
  const cite = readCardCite(card, opts.now);
  const s = cite?.parsed.short;
  if (!cite || !s) return false;
  const want = s.markRanges.map(([a, b]) => [a, b] as [number, number]);
  // Same rule as the checker's "short-unstyled": a card the list calls
  // fine is never restyled.
  if (cite.styled && shortMarkOk(cite.parsed, cite.marked, cite.text, opts.format)) return false;
  const citeType = schema.marks['cite_mark']!;
  for (const idx of cite.indices) {
    const at = childPos(card, cardPos, idx);
    tr.removeMark(at + 1, at + 1 + card.child(idx).content.size, citeType);
  }
  for (const [a, b] of want) {
    const pa = posOf(card, cardPos, cite, a);
    const pb = posOf(card, cardPos, cite, b);
    if (pb > pa) tr.addMark(pa, pb, citeType.create());
  }
  if (!cite.styled) {
    // The classifier would do this on dispatch; doing it here keeps the
    // fix whole wherever the transaction is applied.
    const at = childPos(card, cardPos, cite.indices[0]!);
    tr.setNodeMarkup(at, schema.nodes['cite_paragraph']!);
  }
  return true;
}

/** URLs in the cite lose their tracking codes; a link on the URL follows. */
function fixSanitize(tr: Transaction, cardPos: number, opts: CiteFixOptions): boolean {
  if (opts.format && !opts.format.sanitizeUrls) return false;
  const card = cardAt(tr, cardPos);
  if (!card) return false;
  const cite = readCardCite(card, opts.now);
  if (!cite) return false;
  const edits = trackedUrls(cite.parsed);
  if (edits.length === 0) return false;
  const linkType = schema.marks['link']!;
  const placed = edits
    .map((e) => ({ a: posOf(card, cardPos, cite, e.from), b: posOf(card, cardPos, cite, e.to), clean: e.clean }))
    .sort((x, y) => y.a - x.a);
  for (const { a, b, clean } of placed) {
    const $a = tr.doc.resolve(a);
    const had = tr.doc.rangeHasMark(a, b, linkType);
    const marks = $a.marksAcross(tr.doc.resolve(b)) ?? $a.marks();
    const keep = marks.filter((m) => m.type !== linkType);
    tr.replaceWith(a, b, schema.text(clean, had ? [...keep, linkType.create({ href: clean })] : keep));
  }
  return true;
}

/** The cite stays plain but for the Cite style (the guide): underline,
 *  emphasis, highlight, and bold outside the oral cite come off. */
function fixUnformat(tr: Transaction, cardPos: number, opts: CiteFixOptions): boolean {
  const card = cardAt(tr, cardPos);
  if (!card) return false;
  const cite = readCardCite(card, opts.now);
  if (opts.style !== 'standard' || !cite || !cite.styled || !citeHasFormatting(card, cite.indices)) return false;
  for (const idx of cite.indices) {
    const at = childPos(card, cardPos, idx) + 1;
    const para = card.child(idx);
    for (const name of ['underline_mark', 'underline_direct', 'emphasis_mark', 'highlight']) {
      const t = schema.marks[name];
      if (t) tr.removeMark(at, at + para.content.size, t);
    }
    const bold = schema.marks['bold'];
    if (bold) {
      para.forEach((child, offset) => {
        if (child.isText && bold.isInSet(child.marks) && !child.marks.some((m) => m.type.name === 'cite_mark')) {
          tr.removeMark(at + offset, at + offset + child.nodeSize, bold);
        }
      });
    }
  }
  return true;
}

// ---------------------------------------------------------------- entry points

/** Run every applicable fix on the card at `cardPos`. Returns what ran. */
export function fixCard(tr: Transaction, cardPos: number, opts: CiteFixOptions): CiteFixKind[] {
  const done: CiteFixKind[] = [];
  const step = (kind: CiteFixKind, fn: () => boolean): boolean => {
    let ok = false;
    const mark = tr.steps.length;
    try {
      ok = fn();
    } catch (err) {
      // A fix with no legal result is skipped, never thrown into the key
      // handler; the others still run. Whatever it already did is undone,
      // so a half-applied fix (lines deleted, cite not rebuilt) never lands.
      for (let i = tr.steps.length - 1; i >= mark; i--) tr.step(tr.steps[i]!.invert(tr.docs[i]!));
      ok = false;
      console.warn(`[cite-fix] ${kind} skipped:`, err);
    }
    if (ok) done.push(kind);
    return ok;
  };
  step('dedupe', () => fixDedupe(tr, cardPos));
  step('split', () => fixSplit(tr, cardPos, opts));
  if (step('copy', () => fixCopyAbove(tr, cardPos, opts))) return done;
  step('short', () => fixInsertShort(tr, cardPos, opts));
  step('normalize', () => fixNormalize(tr, cardPos, opts));
  step('spacing', () => fixSpacing(tr, cardPos, opts));
  step('access', () => fixAccessDate(tr, cardPos, opts));
  step('sanitize', () => fixSanitize(tr, cardPos, opts));
  step('unformat', () => fixUnformat(tr, cardPos, opts));
  step('style', () => fixStyle(tr, cardPos, opts));
  return done;
}

/** Positions of the cards a selection touches (the caret's card when empty). */
export function cardsInSelection(state: EditorState): number[] {
  const { from, to } = state.selection;
  const out: number[] = [];
  state.doc.forEach((node, pos) => {
    if (node.type.name !== 'card') return;
    const end = pos + node.nodeSize;
    if (from === to ? from > pos && from < end : pos < to && end > from) out.push(pos);
  });
  return out;
}

export function allCards(doc: PMNode): number[] {
  const out: number[] = [];
  doc.forEach((node, pos) => {
    if (node.type.name === 'card') out.push(pos);
  });
  return out;
}

export interface FixResult {
  tr: Transaction;
  fixedCards: number;
  kinds: Set<CiteFixKind>;
}

/** Fix the given cards in one transaction (last card first, so earlier
 *  positions hold). Null when nothing changed. */
export function buildFixTransaction(state: EditorState, cardPositions: readonly number[], opts: CiteFixOptions): FixResult | null {
  const tr = state.tr;
  let fixedCards = 0;
  const kinds = new Set<CiteFixKind>();
  for (const pos of [...cardPositions].sort((a, b) => b - a)) {
    const done = fixCard(tr, pos, opts);
    if (done.length > 0) fixedCards++;
    for (const k of done) kinds.add(k);
  }
  if (!tr.docChanged) return null;
  closeHistory(tr);
  return { tr, fixedCards, kinds };
}

/** A command that fixes the cards `pick` chooses; `report` hears the result. */
export function fixCitesCommand(
  pick: (state: EditorState) => number[],
  getOpts: () => CiteFixOptions,
  report: (result: FixResult | null, cards: number) => void,
): Command {
  return (state, dispatch) => {
    const cards = pick(state);
    if (cards.length === 0) {
      if (dispatch) report(null, 0);
      return dispatch ? true : false;
    }
    if (!dispatch) return true;
    const result = buildFixTransaction(state, cards, getOpts());
    if (result) dispatch(result.tr.scrollIntoView());
    report(result, cards.length);
    return true;
  };
}

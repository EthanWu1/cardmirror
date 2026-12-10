/**
 * The standard cite style (the team formatting guide), and the user's own
 * variations of it. Pure: fields + format in, cite text and the span the
 * Cite mark covers out.
 *
 * The default format writes
 *
 *   First Last ’YY. Qualifications. “Title.” Publication. Date. URL.
 *
 *   - Only the oral cite, "Last ’YY", carries the Cite mark; the first
 *     name and everything else are plain.
 *   - More authors follow the first author's qualifications as
 *     "First Last. Quals." each, three at most; "et. al." after the third
 *     author's qualifications when there are more.
 *   - A source dated within the previous two months uses month-day in the
 *     oral cite: "Last ’5-9".
 *   - Date element: "April 28, 2025." / "March 2021." / "2023.".
 *   - Journal: the publication carries "vol. 35, no. 2, p. 324–333"; the
 *     URL is the DOI link when there is one.
 *   - Book: the chapter is the quoted title, the book (or publisher) the
 *     publication, and "Ch. 4" / "p. 65-67" replaces the URL.
 *   - Court case: the judge is the author (the court when no judge), the
 *     case name the (unquoted) title, "reporter, court" the publication.
 *   - Missing pieces are dropped. The one exception: an author with no
 *     qualifications gets "[Qualifications]" (an option), which Check
 *     Cites flags until it is filled; nothing is invented in its place.
 *     With no author the publication is the oral cite.
 *   - URLs are sanitized (cite-url.ts).
 *
 * `CiteFormat` (Settings → Cites → Cite format) changes each of these: the
 * order and presence of the elements after the oral cite, the year form,
 * the month-day window, the date form, the separator, title quotes, how
 * many authors are listed, how co-authors appear, what the Cite mark
 * covers, URL sanitizing and the qualifications limit. The oral cite
 * always comes first: it is what is read aloud and what Check Cites finds.
 */

import { authorLastNames, expandTwoDigitYear, type ShortCiteFormat } from './cite-parse.js';
import { sanitizeCiteUrl } from './cite-url.js';

export type CiteStyle = 'standard' | 'classic';
export type SourceKind = 'article' | 'journal' | 'book' | 'court';

export interface CiteAuthor {
  name: string;
  qual: string;
}

export interface CiteDate {
  year: number;
  month: number | null;
  day: number | null;
}

export interface CiteFields {
  kind?: SourceKind;
  authors: readonly CiteAuthor[];
  /** More authors exist than `authors` lists ("et. al." even with few). */
  moreAuthors?: boolean;
  date: CiteDate | null;
  /** Article or chapter title; for a court case, the case name. */
  title: string;
  /** Outlet, journal name, book title / publisher. */
  publication: string;
  url: string;
  /** Journal. */
  volume?: string;
  issue?: string;
  pages?: string;
  doi?: string;
  /** Book: "4" → "Ch. 4"; pages "65-67" → "p. 65-67". */
  chapter?: string;
  bookPages?: string;
  /** Court case: "351 U.S. 570" and "Supreme Court of the United States". */
  reporter?: string;
  court?: string;
}

export interface BuiltStandardCite {
  text: string;
  /** The oral cite ("Quill ’25"): [markFrom, markTo) gets the Cite mark. */
  markFrom: number;
  markTo: number;
  /** Where the (sanitized) URL sits in `text`, or -1. */
  urlAt: number;
  /** The URL as written into the cite ('' when none). */
  url: string;
}

// ------------------------------------------------------------ the format

/** The elements after the oral cite, each one that can be moved or hidden.
 *  `place` is the URL / DOI link, or a book's "Ch. N" / "p. X". */
export type CiteElement = 'quals' | 'title' | 'publication' | 'date' | 'place';
export const CITE_ELEMENTS: readonly CiteElement[] = ['quals', 'title', 'publication', 'date', 'place'];
export const CITE_ELEMENT_LABELS: Record<CiteElement, string> = {
  quals: 'Qualifications (and co-authors)',
  title: 'Title',
  publication: 'Publication (with vol. / no. for journals)',
  date: 'Date',
  place: 'URL or DOI (Ch. / p. for books)',
};

export interface CiteFormat {
  /** The elements after the oral cite, in order, each on or off. */
  elements: Array<{ key: CiteElement; on: boolean }>;
  /** Write the first author's first name before the last ("Mara Quill"). */
  firstName: boolean;
  /** ’25 (apostrophe), 25, or 2025. */
  yearForm: 'apos' | 'yy' | 'yyyy';
  /** Month-day ("’5-9") for a source dated within `monthDayWindow` months. */
  monthDay: boolean;
  monthDayWindow: number;
  /** April 28, 2025 / 4-28-2025 / 2025-04-28 / 2025. */
  dateForm: 'long' | 'mdy-dash' | 'iso' | 'year';
  /** What ends each element: ". " or ", " (the cite still ends with "."). */
  separator: 'period' | 'comma';
  titleQuotes: 'curly' | 'straight' | 'none';
  /** Authors listed before the "et. al." text. */
  maxAuthors: number;
  etAl: string;
  /** Co-authors listed with their qualifications, or in the oral cite as
   *  "Quill & Pike ’25" ("Quill et. al. ’25" past two). */
  coauthors: 'listed' | 'short';
  /** What the Cite mark covers: Last ’YY, Last only, Last + four-digit
   *  year, or the whole author name with the year. */
  markScope: 'last-year' | 'last' | 'last-fullyear' | 'name';
  sanitizeUrls: boolean;
  /** Qualifications longer than this are cut at a comma; 0 = no limit. */
  qualMax: number;
  /** An author the source gives no qualifications for: write the
   *  placeholder (`QUAL_PLACEHOLDER`, which Check Cites flags until it is
   *  filled in) or leave the qualifications out. */
  missingQual: 'placeholder' | 'omit';
}

/** Stands where an author's qualifications go until the user fills them
 *  in. Nothing is ever invented in its place. */
export const QUAL_PLACEHOLDER = '[Qualifications]';

export const DEFAULT_CITE_FORMAT: Readonly<CiteFormat> = Object.freeze({
  elements: CITE_ELEMENTS.map((key) => ({ key, on: true })),
  firstName: true,
  yearForm: 'apos',
  monthDay: true,
  monthDayWindow: 2,
  dateForm: 'long',
  separator: 'period',
  titleQuotes: 'curly',
  maxAuthors: 3,
  etAl: 'et. al.',
  coauthors: 'listed',
  markScope: 'last-year',
  sanitizeUrls: true,
  qualMax: 160,
  // Leave missing qualifications out by default; the placeholder is still
  // one setting away.
  missingQual: 'omit',
}) as Readonly<CiteFormat>;

/** A fresh, editable copy of the default format. */
export function defaultCiteFormat(): CiteFormat {
  return { ...DEFAULT_CITE_FORMAT, elements: DEFAULT_CITE_FORMAT.elements.map((e) => ({ ...e })) };
}

const oneOf = <T extends string>(v: unknown, allowed: readonly T[], d: T): T => (allowed.includes(v as T) ? (v as T) : d);
const intIn = (v: unknown, lo: number, hi: number, d: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : d;

/** Any stored value → a valid format: unknown fields dropped, enums and
 *  numbers bounded, every element present exactly once. */
export function sanitizeCiteFormat(raw: unknown): CiteFormat {
  const d = DEFAULT_CITE_FORMAT;
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const seen = new Set<CiteElement>();
  const elements: CiteFormat['elements'] = [];
  if (Array.isArray(r['elements'])) {
    for (const e of r['elements'].slice(0, 20)) {
      const key = e && typeof e === 'object' ? (e as { key?: unknown }).key : undefined;
      if (!CITE_ELEMENTS.includes(key as CiteElement) || seen.has(key as CiteElement)) continue;
      seen.add(key as CiteElement);
      elements.push({ key: key as CiteElement, on: (e as { on?: unknown }).on !== false });
    }
  }
  for (const key of CITE_ELEMENTS) if (!seen.has(key)) elements.push({ key, on: true });
  const etAl = typeof r['etAl'] === 'string' ? r['etAl'].replace(/\s+/g, ' ').trim().slice(0, 20) : d.etAl;
  return {
    elements,
    firstName: typeof r['firstName'] === 'boolean' ? r['firstName'] : d.firstName,
    yearForm: oneOf(r['yearForm'], ['apos', 'yy', 'yyyy'] as const, d.yearForm),
    monthDay: typeof r['monthDay'] === 'boolean' ? r['monthDay'] : d.monthDay,
    monthDayWindow: intIn(r['monthDayWindow'], 1, 12, d.monthDayWindow),
    dateForm: oneOf(r['dateForm'], ['long', 'mdy-dash', 'iso', 'year'] as const, d.dateForm),
    separator: oneOf(r['separator'], ['period', 'comma'] as const, d.separator),
    titleQuotes: oneOf(r['titleQuotes'], ['curly', 'straight', 'none'] as const, d.titleQuotes),
    maxAuthors: intIn(r['maxAuthors'], 1, 10, d.maxAuthors),
    etAl: etAl || d.etAl,
    coauthors: oneOf(r['coauthors'], ['listed', 'short'] as const, d.coauthors),
    markScope: oneOf(r['markScope'], ['last-year', 'last', 'last-fullyear', 'name'] as const, d.markScope),
    sanitizeUrls: typeof r['sanitizeUrls'] === 'boolean' ? r['sanitizeUrls'] : d.sanitizeUrls,
    qualMax: r['qualMax'] === 0 ? 0 : intIn(r['qualMax'], 20, 400, d.qualMax),
    missingQual: oneOf(r['missingQual'], ['placeholder', 'omit'] as const, d.missingQual),
  };
}

/** Whether two formats write the same cites. */
export function sameCiteFormat(a: CiteFormat, b: CiteFormat): boolean {
  return JSON.stringify(sanitizeCiteFormat(a)) === JSON.stringify(sanitizeCiteFormat(b));
}

/** The short-cite year form Check Cites holds a cite in this format to. */
export function shortFormatOf(fmt: CiteFormat): ShortCiteFormat {
  if (fmt.markScope === 'last-fullyear' || fmt.yearForm === 'yyyy') return 'yyyy';
  return fmt.yearForm === 'yy' ? 'yy' : 'standard';
}

/** Whether the format writes a URL / place element (Check Cites asks for
 *  a URL only then). */
export function formatHasPlace(fmt: CiteFormat): boolean {
  return fmt.elements.some((e) => e.key === 'place' && e.on);
}

// ------------------------------------------------------------ pieces

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** Authors listed before "et. al." in the default format. */
export const MAX_LISTED_AUTHORS = DEFAULT_CITE_FORMAT.maxAuthors;

const tidy = (s: string | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim();

/** "April 28, 2025" / "March 2021" / "2023". */
export function longDateText(d: CiteDate): string {
  if (d.month === null || d.month < 1 || d.month > 12) return String(d.year);
  const m = MONTHS[d.month - 1]!;
  return d.day === null ? `${m} ${d.year}` : `${m} ${d.day}, ${d.year}`;
}

/** The date element in the format's date form. */
export function formatDateText(d: CiteDate, form: CiteFormat['dateForm']): string {
  const month = d.month !== null && d.month >= 1 && d.month <= 12 ? d.month : null;
  const day = month !== null ? d.day : null;
  const pad = (n: number): string => String(n).padStart(2, '0');
  switch (form) {
    case 'year':
      return String(d.year);
    case 'mdy-dash':
      return month === null ? String(d.year) : day === null ? `${month}-${d.year}` : `${month}-${day}-${d.year}`;
    case 'iso':
      return month === null ? String(d.year) : day === null ? `${d.year}-${pad(month)}` : `${d.year}-${pad(month)}-${pad(day)}`;
    default:
      return longDateText(d);
  }
}

/** Whether a dated source is time sensitive: within the previous `months`
 *  months of `now` (a full date, not in the future beyond today). */
export function isTimeSensitive(d: CiteDate | null, now: Date, months = 2): boolean {
  if (!d || d.month === null || d.day === null) return false;
  const when = new Date(d.year, d.month - 1, d.day);
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  // `months` back, the day clamped to that month's length (April 30, two
  // months → February 28/29, not March 2).
  const lastDay = new Date(now.getFullYear(), now.getMonth() - months + 1, 0).getDate();
  const from = new Date(now.getFullYear(), now.getMonth() - months, Math.min(now.getDate(), lastDay));
  return when >= from && when <= today;
}

/** The oral cite's date token: "’25", "’5-9" (time sensitive), or the
 *  four-digit year when two digits would read as another century; in a
 *  custom format "25" / "2025". Month-day is always written "’M-D", the
 *  one month-day shape Check Cites reads as a date. */
export function oralDateToken(d: CiteDate, now: Date, fmt: CiteFormat = DEFAULT_CITE_FORMAT): string {
  const fullYear = fmt.yearForm === 'yyyy' || fmt.markScope === 'last-fullyear';
  if (fmt.monthDay && isTimeSensitive(d, now, fmt.monthDayWindow)) return `’${d.month}-${d.day}`;
  if (fullYear || expandTwoDigitYear(d.year % 100, now.getFullYear()) !== d.year) return String(d.year);
  const yy = String(d.year % 100).padStart(2, '0');
  return fmt.yearForm === 'apos' ? `’${yy}` : yy;
}

/**
 * Qualifications, kept succinct: the first two roles of a list separated
 * by ";" or "|", and at most `max` characters (cut at a comma); `max` 0
 * keeps them whole.
 */
export function trimQual(q: string, max = 160): string {
  let t = tidy(q).replace(/[.;,]+$/, '');
  if (max <= 0) return t;
  // A list of publications is not a qualification (the guide): "…, author
  // of X and Y" goes when a role is left.
  const noBooks = t
    .replace(/(?:,\s*|\s+and\s+)(?:the\s+)?(?:co-?)?author of\b.*$/i, '')
    .replace(/[.;,]?\s+(?:his|her|their)\s+(?:latest|new|newest|most recent|forthcoming|recent)\s+books?\b.*$/i, '')
    .trim();
  if (noBooks.length >= 8) t = noBooks;
  const roles = t.split(/\s*[;|]\s*/).filter(Boolean);
  if (roles.length > 2) t = roles.slice(0, 2).join(', ');
  return limitLength(t, max);
}

function limitLength(t: string, max: number): string {
  if (max <= 0 || t.length <= max) return t;
  const cut = t.lastIndexOf(', ', max);
  return cut > Math.min(40, max / 2) ? t.slice(0, cut) : t.slice(0, max).replace(/\s+\S*$/, '');
}

/** "Journal, vol. 35, no. 2, p. 324–333" from the parts that are known. */
export function journalPublication(journal: string, volume?: string, issue?: string, pages?: string): string {
  const j = tidy(journal);
  if (!j) return '';
  if (/\bvol\.\s/i.test(j)) return j;
  const parts = [j];
  if (tidy(volume)) parts.push(`vol. ${tidy(volume)}`);
  if (tidy(issue)) parts.push(`no. ${tidy(issue)}`);
  if (tidy(pages)) parts.push(`p. ${tidy(pages).replace(/^pp?\.\s*/i, '').replace(/\s*-\s*/, '–')}`);
  return parts.join(', ');
}

/** The book's place marker that replaces its URL. */
function bookPlace(f: CiteFields): string {
  const ch = tidy(f.chapter).replace(/^ch(?:apter|\.)?\s*/i, '');
  if (ch) return `Ch. ${ch}`;
  const p = tidy(f.bookPages).replace(/^pp?\.\s*/i, '');
  return p ? `p. ${p}` : '';
}

/** One element of the cite before it is joined: its text, and whether it is
 *  a quoted title (a comma separator then goes inside the quotes). */
interface Piece {
  text: string;
  quote?: 'curly' | 'straight';
  url?: boolean;
}

/** Join the pieces with the format's separator; the cite ends with ".". */
function joinPieces(pieces: Piece[], sep: CiteFormat['separator']): string {
  const out: string[] = [];
  pieces.forEach((p, i) => {
    const last = i === pieces.length - 1;
    const end = sep === 'comma' && !last ? ',' : '.';
    let t = p.text.replace(/[,;:]+$/, '');
    if (p.url) {
      out.push(`${t}${end}`);
      return;
    }
    if (sep === 'comma' && !last && /\.$/.test(t) && !/\b(?:al|Co|Inc|Jr|Sr|U\.S)\.$/.test(t)) t = t.slice(0, -1);
    if (p.quote) {
      const [open, close] = p.quote === 'curly' ? ['“', '”'] : ['"', '"'];
      const inner = t.replace(/^["“”]+|["“”]+$/g, '');
      // “Why?” keeps its own mark; otherwise the separator goes inside.
      out.push(/[.?!]$/.test(inner) ? `${open}${inner}${close}` : `${open}${inner}${end}${close}`);
      return;
    }
    // "Why?" keeps its mark; an abbreviation's dot ("et. al.") stays and
    // still takes the comma; anything else takes the separator.
    if (/[?!]$/.test(t)) out.push(t);
    else if (/\.$/.test(t)) out.push(sep === 'comma' && !last ? `${t},` : t);
    else out.push(`${t}${end}`);
  });
  return out.join(' ');
}

// ------------------------------------------------------------ builder

/** Build a cite in the standard style, or in the user's variation of it. */
export function buildStandardCite(f: CiteFields, now: Date, fmt: CiteFormat = DEFAULT_CITE_FORMAT): BuiltStandardCite {
  const kind = f.kind ?? 'article';
  const people = f.authors.filter((a) => tidy(a.name));
  const listed = people.slice(0, fmt.maxAuthors);
  const etAl = !!f.moreAuthors || people.length > fmt.maxAuthors;
  const court = tidy(f.court);

  let publication = tidy(f.publication);
  if (kind === 'journal') publication = journalPublication(publication, f.volume, f.issue, f.pages);
  if (kind === 'court') publication = [tidy(f.reporter), court].filter(Boolean).join(', ') || publication;

  const dateToken = f.date ? oralDateToken(f.date, now, fmt) : '';
  let markFrom = 0;
  let markTo = 0;
  let head = '';
  let usedPublicationAsName = false;
  const quals: Piece[] = [];

  const first = listed[0];
  if (first) {
    const name = tidy(first.name);
    const last = authorLastNames(name)[0] ?? name.split(' ').pop() ?? name;
    const lastAt = Math.max(0, name.lastIndexOf(last));
    let names = fmt.firstName ? name : name.slice(lastAt);
    const nameLastAt = fmt.firstName ? lastAt : 0;
    if (fmt.coauthors === 'short' && people.length > 1) {
      // "Quill & Pike ’25"; past two (or more than are known), "Quill et. al. ’25".
      const second = tidy(people[1]!.name);
      const secondLast = authorLastNames(second)[0] ?? second.split(' ').pop() ?? second;
      names = people.length === 2 && !f.moreAuthors ? `${names} & ${secondLast}` : `${names} ${fmt.etAl}`;
    } else if (fmt.coauthors === 'short' && f.moreAuthors) {
      names = `${names} ${fmt.etAl}`;
    }
    head = dateToken ? `${names} ${dateToken}` : names;
    switch (fmt.markScope) {
      case 'last':
        markFrom = nameLastAt;
        markTo = names.length;
        break;
      case 'name':
        markFrom = 0;
        markTo = head.length;
        break;
      default:
        markFrom = nameLastAt;
        markTo = head.length;
    }
    const qualPiece = (q: string): void => {
      if (tidy(q)) quals.push({ text: limitLength(tidy(q).replace(/[.;,]+$/, ''), fmt.qualMax) });
      else if (fmt.missingQual === 'placeholder') quals.push({ text: QUAL_PLACEHOLDER });
    };
    qualPiece(first.qual);
    if (fmt.coauthors === 'listed') {
      for (const a of listed.slice(1)) {
        quals.push({ text: tidy(a.name) });
        qualPiece(a.qual);
      }
      if (etAl) quals.push({ text: fmt.etAl });
    }
  } else {
    // No author: the court (court cases), else the publication, else the
    // site, is the oral cite.
    const oralName = kind === 'court' && court ? court : publication || hostName(f.url);
    usedPublicationAsName = !!oralName && oralName === publication && kind !== 'court';
    head = [oralName, dateToken].filter(Boolean).join(' ');
    markFrom = 0;
    markTo = fmt.markScope === 'last' && oralName ? oralName.length : head.length;
  }

  let url = '';
  const parts: Record<CiteElement, Piece[]> = { quals, title: [], publication: [], date: [], place: [] };
  if (kind === 'court') {
    const caseName = tidy(f.title).replace(/^["“]+|["”]+$/g, '');
    if (caseName) parts.title.push({ text: caseName });
  } else {
    const t = tidy(f.title).replace(/^["“”]+|["“”]+$/g, '');
    if (t) parts.title.push(fmt.titleQuotes === 'none' ? { text: t } : { text: t, quote: fmt.titleQuotes });
  }
  if (publication && !usedPublicationAsName) parts.publication.push({ text: publication });
  if (f.date) parts.date.push({ text: formatDateText(f.date, fmt.dateForm) });
  const place = kind === 'book' ? bookPlace(f) : '';
  if (place) parts.place.push({ text: place });
  else {
    const doi = tidy(f.doi);
    const raw = doi ? `https://doi.org/${doi.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')}` : tidy(f.url);
    url = fmt.sanitizeUrls ? sanitizeCiteUrl(raw) : raw;
    if (url) parts.place.push({ text: url, url: /^https?:\/\//i.test(url) });
  }

  const pieces: Piece[] = head ? [{ text: head }] : [];
  for (const e of fmt.elements) if (e.on) pieces.push(...parts[e.key]);
  if (!fmt.elements.some((e) => e.key === 'place' && e.on)) url = '';
  const text = joinPieces(pieces, fmt.separator);
  // The URL's own place, searched after the oral cite and the title (a
  // title may quote the address).
  const urlAt = url && /^https?:\/\//i.test(url) ? text.lastIndexOf(url) : -1;
  return { text, markFrom, markTo, urlAt, url };
}

function hostName(url: string): string {
  const m = /^(?:https?:\/\/)?(?:www\.)?([^/?#:\s]+)/i.exec(tidy(url));
  return m && /\./.test(m[1]!) ? m[1]! : '';
}

// ------------------------------------------------------------ presets

/** The sample the Settings preview shows (invented). */
export const SAMPLE_CITE: CiteFields = {
  authors: [
    { name: 'Mara Quill', qual: 'Professor of Energy Policy at Fenwick University' },
    { name: 'Teo Vance', qual: 'Analyst at the Grid Lab' },
  ],
  date: { year: 2025, month: 4, day: 28 },
  title: 'Grid Operators Brace for a Record Summer',
  publication: 'The Lantern',
  url: 'https://lantern.example/grid-summer?utm_source=newsletter',
};

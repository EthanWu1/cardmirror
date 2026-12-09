/**
 * The "CME" cite style (the team formatting guide). Pure: fields in, cite
 * text and the span the Cite mark covers out.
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
 *   - Missing pieces are dropped, never written as placeholders. With no
 *     author the publication is the oral cite.
 *   - URLs are sanitized (cite-url.ts).
 */

import { authorLastNames, expandTwoDigitYear } from './cite-parse.js';
import { sanitizeCiteUrl } from './cite-url.js';

export type CiteStyle = 'cme' | 'classic';
export type CmeKind = 'article' | 'journal' | 'book' | 'court';

export interface CmeAuthor {
  name: string;
  qual: string;
}

export interface CmeDate {
  year: number;
  month: number | null;
  day: number | null;
}

export interface CmeFields {
  kind?: CmeKind;
  authors: readonly CmeAuthor[];
  /** More authors exist than `authors` lists ("et. al." even with ≤ 3). */
  moreAuthors?: boolean;
  date: CmeDate | null;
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

export interface BuiltCmeCite {
  text: string;
  /** The oral cite ("Quill ’25"): [markFrom, markTo) gets the Cite mark. */
  markFrom: number;
  markTo: number;
  /** Where the (sanitized) URL sits in `text`, or -1. */
  urlAt: number;
  /** The URL as written into the cite ('' when none). */
  url: string;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** Authors listed before "et. al.". */
export const CME_MAX_AUTHORS = 3;

const tidy = (s: string | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim();

/** An element with its closing period ("NYU" → "NYU.", "Why?" stays). */
function sentence(s: string): string {
  const t = tidy(s).replace(/[,;:]+$/, '');
  if (!t) return '';
  return /[.?!]$/.test(t) ? t : `${t}.`;
}

/** “Title.” — the period inside the quotes; a ? or ! takes its place. */
function quotedTitle(title: string): string {
  const t = tidy(title).replace(/^["“”]+|["“”]+$/g, '').replace(/[,;:]+$/, '');
  if (!t) return '';
  return /[.?!]$/.test(t) ? `“${t}”` : `“${t}.”`;
}

/** "April 28, 2025" / "March 2021" / "2023". */
export function cmeDateText(d: CmeDate): string {
  if (d.month === null || d.month < 1 || d.month > 12) return String(d.year);
  const m = MONTHS[d.month - 1]!;
  return d.day === null ? `${m} ${d.year}` : `${m} ${d.day}, ${d.year}`;
}

/** Whether a dated source is time sensitive: within the previous two
 *  months of `now` (a full date, not in the future beyond today). */
export function isTimeSensitive(d: CmeDate | null, now: Date): boolean {
  if (!d || d.month === null || d.day === null) return false;
  const when = new Date(d.year, d.month - 1, d.day);
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  // Two months back, the day clamped to that month's length (April 30 →
  // February 28/29, not March 2).
  const lastDay = new Date(now.getFullYear(), now.getMonth() - 1, 0).getDate();
  const from = new Date(now.getFullYear(), now.getMonth() - 2, Math.min(now.getDate(), lastDay));
  return when >= from && when <= today;
}

/** The oral cite's date token: "’25", "’5-9" (time sensitive), or the
 *  four-digit year when two digits would read as another century. */
export function cmeDateToken(d: CmeDate, now: Date): string {
  if (isTimeSensitive(d, now)) return `’${d.month}-${d.day}`;
  if (expandTwoDigitYear(d.year % 100, now.getFullYear()) !== d.year) return String(d.year);
  return `’${String(d.year % 100).padStart(2, '0')}`;
}

/**
 * Qualifications, kept succinct: the first two roles of a list separated
 * by ";" or "|", and at most ~160 characters (cut at a comma).
 */
export function trimQual(q: string): string {
  let t = tidy(q).replace(/[.;,]+$/, '');
  const roles = t.split(/\s*[;|]\s*/).filter(Boolean);
  if (roles.length > 2) t = roles.slice(0, 2).join(', ');
  if (t.length > 160) {
    const cut = t.lastIndexOf(', ', 160);
    t = cut > 40 ? t.slice(0, cut) : t.slice(0, 160).replace(/\s+\S*$/, '');
  }
  return t;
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
function bookPlace(f: CmeFields): string {
  const ch = tidy(f.chapter).replace(/^ch(?:apter|\.)?\s*/i, '');
  if (ch) return `Ch. ${ch}`;
  const p = tidy(f.bookPages).replace(/^pp?\.\s*/i, '');
  return p ? `p. ${p}` : '';
}

/** Build a CME cite. */
export function buildCmeCite(f: CmeFields, now: Date): BuiltCmeCite {
  const kind = f.kind ?? 'article';
  const people = f.authors.filter((a) => tidy(a.name));
  const listed = people.slice(0, CME_MAX_AUTHORS);
  const etAl = !!f.moreAuthors || people.length > CME_MAX_AUTHORS;
  const court = tidy(f.court);

  let publication = tidy(f.publication);
  if (kind === 'journal') publication = journalPublication(publication, f.volume, f.issue, f.pages);
  if (kind === 'court') publication = [tidy(f.reporter), court].filter(Boolean).join(', ') || publication;

  const dateToken = f.date ? cmeDateToken(f.date, now) : '';
  const pieces: string[] = [];
  let markFrom = 0;
  let markTo = 0;
  let oralName = '';
  let usedPublicationAsName = false;

  const first = listed[0];
  if (first) {
    const name = tidy(first.name);
    const last = authorLastNames(name)[0] ?? name.split(' ').pop() ?? name;
    const at = Math.max(0, name.lastIndexOf(last));
    const head = dateToken ? `${name} ${dateToken}` : name;
    markFrom = at;
    markTo = head.length;
    pieces.push(sentence(head));
    if (tidy(first.qual)) pieces.push(sentence(first.qual));
    for (const a of listed.slice(1)) {
      pieces.push(sentence(a.name));
      if (tidy(a.qual)) pieces.push(sentence(a.qual));
    }
    if (etAl) pieces.push('et. al.');
  } else {
    // No author: the court (court cases), else the publication, else the
    // site, is the oral cite.
    oralName = kind === 'court' && court ? court : publication || hostName(f.url);
    usedPublicationAsName = !!oralName && oralName === publication && kind !== 'court';
    const head = [oralName, dateToken].filter(Boolean).join(' ');
    markFrom = 0;
    markTo = head.length;
    if (head) pieces.push(sentence(head));
  }

  if (kind === 'court') {
    const caseName = tidy(f.title).replace(/^["“]+|["”]+$/g, '');
    if (caseName) pieces.push(sentence(caseName));
  } else {
    const t = quotedTitle(f.title);
    if (t) pieces.push(t);
  }
  if (publication && !usedPublicationAsName) pieces.push(sentence(publication));
  if (f.date) pieces.push(sentence(cmeDateText(f.date)));

  let url = '';
  let place = '';
  if (kind === 'book') place = bookPlace(f);
  if (place) pieces.push(sentence(place));
  else {
    const doi = tidy(f.doi);
    url = sanitizeCiteUrl(doi ? `https://doi.org/${doi.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')}` : tidy(f.url));
    if (url) pieces.push(/^https?:\/\//i.test(url) ? `${url}.` : sentence(url));
  }

  const text = pieces.join(' ');
  // The URL's own place, searched after the oral cite and the title (a
  // title may quote the address).
  const urlAt = url && /^https?:\/\//i.test(url) ? text.lastIndexOf(url) : -1;
  return { text, markFrom, markTo, urlAt, url };
}

function hostName(url: string): string {
  const m = /^(?:https?:\/\/)?(?:www\.)?([^/?#:\s]+)/i.exec(tidy(url));
  return m && /\./.test(m[1]!) ? m[1]! : '';
}

/**
 * Library cite normalization. A cite as teams wrote it —
 *
 *   Starr 14 [Steven Starr, Director of …, "Nuclear War: …", Ratical,
 *   3-1-2014, https://…, accessed 7-10-2019] //zayd 🥬
 *
 * — is read into the cite fields the app's own cite builder takes
 * (cite-format.ts: authors with their qualifications, date, title,
 * publication, URL), with the junk stripped first: team or debater
 * signatures and emojis, "accessed <date>", "//" notes, card-cutter notes,
 * a second copy of the URL and empty "[ ]". The renderer then writes the
 * cite in the user's own cite style (Default: "Steven Starr ’14. Quals.
 * “Title.” Publication. Date. URL."), with the Cite mark on "Starr ’14".
 *
 * Nothing is invented: a cite with no qualifications gets none (never the
 * "[Qualifications]" placeholder). The original cite text is always kept
 * next to the fields.
 */

import { parseCite, titleCaseName, findUrls, findDates } from '../../../../src/editor/cite-parse.js';
import { buildStandardCite, DEFAULT_CITE_FORMAT, type CiteFields, type CiteFormat } from '../../../../src/editor/cite-format.js';
import type { CardLibraryCiteFields } from '../../../../src/editor/card-library-protocol.js';

const EMOJI = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}️‍⃣]/gu;
const MONTH = '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\.?';
const DATE_ANY = `(?:\\d{1,2}[/.\\-]\\d{1,2}[/.\\-]\\d{2,4}|\\d{4}-\\d{1,2}-\\d{1,2}|${MONTH}\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{4}|\\d{1,2}\\s+${MONTH},?\\s+\\d{4}|${MONTH},?\\s+\\d{4}|\\d{1,2}[/.\\-]\\d{1,2})`;
const ACCESSED = new RegExp(
  `[,;.]?\\s*[([]?\\s*\\b(?:date\\s+(?:last\\s+)?accessed|last\\s+accessed|accessed(?:\\s+on)?|access(?:ed)?\\s+date|retrieved(?:\\s+on)?|DOA|DA)\\b\\s*:?\\s*(?:${DATE_ANY})?\\s*[)\\]]?`,
  'gi',
);
const CUTTER = /[([]?\s*\b(?:card\s+)?(?:cut|carded|re-?cut|recarded)\s+by\b[^)\]]{0,60}[)\]]?/gi;

/** The cite with team signatures, emojis, access dates, cutter notes and
 *  empty brackets removed; nothing else changes. */
export function stripCiteJunk(raw: string): string {
  let t = (raw ?? '').replace(/[​­﻿]/g, '').replace(EMOJI, ' ').replace(/\s+/g, ' ').trim();
  // "//EW", "// zayd": a note after "//" (not the "//" of a URL).
  t = t.replace(/(^|[^:/])\/\/(?!\/)[^/]{0,60}$/u, '$1');
  t = t.replace(ACCESSED, '');
  t = t.replace(CUTTER, '');
  // Short trailing text after the long cite's closing bracket: a signature.
  const close = /^(.*[\])])\s*([^\])]{1,40})$/su.exec(t);
  if (close && !/https?:|www\.|\b(?:19|20)\d{2}\b/i.test(close[2]!)) t = close[1]!;
  // A second copy of the same URL.
  const kept = new Set<string>();
  const drop: Array<{ from: number; to: number }> = [];
  for (const u of findUrls(t)) {
    const key = u.text.replace(/[).,;]+$/, '').replace(/^https?:\/\/(?:www\.)?/i, '').replace(/\/$/, '').toLowerCase();
    if (kept.has(key)) drop.push(u);
    kept.add(key);
  }
  for (const u of drop.reverse()) t = t.slice(0, u.from) + t.slice(u.to);
  t = t
    .replace(/\[\s*[,;.]*\s*\]|\(\s*[,;.]*\s*\)/g, ' ')
    .replace(/\s+([,;.\])])/g, '$1')
    .replace(/([[(])\s+/g, '$1')
    .replace(/([,;])(?:\s*[,;])+/g, '$1')
    .replace(/[,;]\s*([\])])/g, '$1')
    .replace(/\s+/g, ' ')
    .replace(/[\s,;:]+$/, '')
    .trim();
  return t;
}

const tidy = (s: string | null | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim();
const trimPunct = (s: string): string => s.replace(/^[\s,;:.\-–—|[(]+|[\s,;:\-–—|\])]+$/g, '').trim();

/** "STARR" -> "Starr"; mixed-case names are left as written. */
function fixCaps(name: string): string {
  return name
    .split(/\s+/)
    .map((w) => (w.length > 1 && /^[\p{Lu}'’.\-]+$/u.test(w) && /\p{Lu}{2}/u.test(w) ? titleCaseName(w) : w))
    .join(' ');
}

/** Split "Alan Robock and Lili Xia" / "A, B & C" into names. */
function splitAuthors(author: string): { names: string[]; etAl: boolean } {
  let a = author;
  let etAl = false;
  const et = /\s*,?\s+et\.?\s*al\.?$/i.exec(a);
  if (et) {
    etAl = true;
    a = a.slice(0, et.index);
  }
  const names = a
    .split(/\s*(?:,\s*(?:and\s+|&\s*)?|&|\band\b)\s*/)
    .map((n) => tidy(n))
    .filter((n) => /\p{L}/u.test(n));
  return { names, etAl };
}

const PERSONISH = /^(?:(?:Dr|Prof|Professor)\.?\s+)?\p{Lu}[\p{L}'’.\-]*(?:\s+(?:\p{Lu}\.|\p{Lu}[\p{L}'’\-]*|van|von|de|del|der|da|di|la|le|bin|al-?\p{Lu}[\p{L}]*)){0,4}$/u;

/** Is the text a qualification rather than a title, date or URL? */
function qualLike(s: string): boolean {
  if (!/\p{L}{3}/u.test(s)) return false;
  if (/^https?:|^www\./i.test(s)) return false;
  return true;
}

/**
 * Read a library cite into cite fields. Null when nothing is recognizable
 * as an author or a date (the cleaned text is then used as it is).
 */
export function parseLibraryCite(raw: string, now: Date = new Date()): CardLibraryCiteFields | null {
  const text = stripCiteJunk(raw);
  if (!text) return null;
  const p = parseCite(text, { now });
  const short = p.short;
  const nowYear = now.getFullYear();

  // ---- authors
  let names: string[] = [];
  let etAl = false;
  if (p.author && !/\d/.test(p.author)) ({ names, etAl } = splitAuthors(p.author));
  if (short?.etAl) etAl = true;
  // "Kroenig ’21 [Matthew; 2021. …": a lone first name before the long cite.
  const longBody = p.long.replace(/^[[(]\s*/, '');
  if (short && short.authors.length === 1 && names.length <= 1) {
    const last = short.authors[0]!;
    const firstSeg = /^([\p{Lu}][\p{L}'’.\-]*(?:\s+[\p{Lu}][\p{L}'’.\-]*)?)\s*[;,.]/u.exec(longBody)?.[1];
    if (names.length === 0 && firstSeg && !firstSeg.includes(last) && firstSeg.split(/\s+/).length <= 2 && !/\d/.test(firstSeg)) {
      names = [`${firstSeg} ${last}`];
    }
  }
  if (names.length === 0 && short) names = short.authors.slice();
  names = names.map(fixCaps).filter((n) => n.length <= 60);

  // ---- date: the publication date when it agrees with the short cite's
  // year, else the short cite's year.
  let date: { year: number; month: number | null; day: number | null } | null = null;
  const pd = p.pubDate;
  const shortYear = short?.year ?? null;
  if (pd?.year && (shortYear === null || pd.year === shortYear)) date = { year: pd.year, month: pd.month, day: pd.day };
  else if (shortYear) date = { year: shortYear, month: null, day: null };
  else if (pd?.year) date = { year: pd.year, month: pd.month, day: pd.day };
  if (date && (date.year < 1500 || date.year > nowYear + 1)) date = null;

  if (names.length === 0 && !date) return null;

  // ---- title, publication, URL
  const title = p.title ? tidy(p.title.text).replace(/[,.:;]+$/, '') : '';
  const url = p.urls[0] ? p.urls[0].text.replace(/[).,;\]]+$/, '') : '';
  let publication = p.source ? trimPunct(tidy(p.source)) : '';
  if (publication && (/^https?:|^www\./i.test(publication) || publication.length > 120)) publication = '';

  // ---- qualifications: what sits between the author's name and the
  // title / publication / date / URL.
  let quals = '';
  {
    const longFrom = p.longFrom + (p.long.length - p.long.replace(/^[[(]\s*/, '').length);
    let from = longFrom;
    const firstName = names[0];
    if (short?.inline) from = Math.max(from, short.to);
    else if (firstName) {
      // Skip the author's name (as written, any case) at the start.
      const lead = text.slice(from, from + 200);
      const lastWord = firstName.split(/\s+/).pop()!;
      const at = lead.toLowerCase().indexOf(lastWord.toLowerCase());
      if (at >= 0 && at < 60) {
        let end = from + at + lastWord.length;
        // A co-author list right after: "Alan Robock … and Lili Xia".
        if (names.length > 1 && !short?.inline) {
          const lastName = names[names.length - 1]!.split(/\s+/).pop()!;
          const at2 = text.toLowerCase().indexOf(lastName.toLowerCase(), end);
          if (at2 >= 0 && at2 - end < 30) end = at2 + lastName.length;
        }
        from = end;
      }
    }
    const stops = [p.title?.from, p.urls[0]?.from, text.length].filter((x): x is number => typeof x === 'number' && x >= from);
    if (publication) {
      const at = text.indexOf(publication, from);
      if (at >= 0) stops.push(at);
    }
    const to = Math.min(...stops);
    let q = text.slice(from, to);
    // Dates inside the window (publication dates written early) are not quals.
    for (const d of findDates(q, [], nowYear).sort((a, b) => b.from - a.from)) q = q.slice(0, d.from) + ' ' + q.slice(d.to);
    q = q.replace(/["“”]/g, '').replace(/\s+/g, ' ');
    q = trimPunct(q).replace(/^(?:is|was)\s+(?:an?|the)\s+/i, '');
    // A lone first name or the author again is not a qualification.
    if (q && !PERSONISH.test(q) && qualLike(q) && q.length >= 4) quals = q;
  }
  if (quals && publication && quals === publication) publication = '';

  const authors = names.map((n, i) => ({ n, q: i === 0 ? quals : '' }));
  const out: CardLibraryCiteFields = { a: authors };
  if (etAl) out.m = 1;
  if (date) {
    out.y = date.year;
    if (date.month) out.mo = date.month;
    if (date.month && date.day) out.d = date.day;
  }
  if (title) out.t = title;
  if (publication) out.p = publication;
  if (url) out.u = url;
  return out;
}

/** Cite fields as the cite builder takes them. */
export function citeFieldsOf(f: CardLibraryCiteFields): CiteFields {
  return {
    authors: f.a.map((x) => ({ name: x.n, qual: x.q })),
    ...(f.m ? { moreAuthors: true } : {}),
    date: f.y ? { year: f.y, month: f.mo ?? null, day: f.mo && f.d ? f.d : null } : null,
    title: f.t ?? '',
    publication: f.p ?? '',
    url: f.u ?? '',
  };
}

/** The format library cites are written in: the user's (or the default),
 *  never with the qualifications placeholder. */
export function libraryCiteFormat(fmt: CiteFormat = DEFAULT_CITE_FORMAT): CiteFormat {
  return { ...fmt, elements: fmt.elements.map((e) => ({ ...e })), missingQual: 'omit' };
}

export interface NormalizedCite {
  text: string;
  /** The oral cite ("Starr ’14"): [markFrom, markTo) gets the Cite mark. */
  markFrom: number;
  markTo: number;
}

/** The cite written in `fmt` (default: the Default style), or the cleaned
 *  original when it could not be read. */
export function normalizeLibraryCite(
  raw: string,
  fields: CardLibraryCiteFields | null,
  shortCite = '',
  now: Date = new Date(),
  fmt: CiteFormat = DEFAULT_CITE_FORMAT,
): NormalizedCite {
  if (fields && (fields.a.length > 0 || fields.y)) {
    const built = buildStandardCite(citeFieldsOf(fields), now, libraryCiteFormat(fmt));
    if (built.text) return { text: built.text, markFrom: built.markFrom, markTo: built.markTo };
  }
  const text = stripCiteJunk(raw);
  const s = tidy(shortCite);
  const at = s ? text.indexOf(s) : -1;
  return at === 0 ? { text, markFrom: 0, markTo: s.length } : { text, markFrom: 0, markTo: 0 };
}

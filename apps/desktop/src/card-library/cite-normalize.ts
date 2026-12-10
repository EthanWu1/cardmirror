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
import { buildStandardCite, DEFAULT_CITE_FORMAT, type CiteFormat } from '../../../../src/editor/cite-format.js';
import { citeFieldsOf, libraryCiteFormat } from '../../../../src/editor/card-library-cite.js';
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
  // A second copy of the same URL (first, so a note after it can go too).
  const kept = new Set<string>();
  const drop: Array<{ from: number; to: number }> = [];
  for (const u of findUrls(t)) {
    const key = u.text.replace(/[).,;\]]+$/, '').replace(/^https?:\/\/(?:www\.)?/i, '').replace(/\/$/, '').toLowerCase();
    if (kept.has(key)) drop.push(u);
    kept.add(key);
  }
  for (const u of drop.reverse()) t = `${t.slice(0, u.from)} ${t.slice(u.to)}`;
  t = t.replace(ACCESSED, ' ');
  t = t.replace(CUTTER, ' ');
  // "//EW", "// zayd": a note after "//" (not the "//" of a URL).
  t = t.replace(/(^|[^:/])\/\/(?!\/)[^/]{0,60}$/u, '$1');
  // Short trailing text after the long cite's closing bracket: a signature.
  const close = /^(.*[\])])\s*([^\])]{1,40})$/su.exec(t);
  if (close && !/https?:|www\.|\b(?:19|20)\d{2}\b/i.test(close[2]!)) t = close[1]!;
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
    // The parser took the lone first name as the whole author ("Matthew").
    if (names.length === 1 && !/\s/.test(names[0]!) && names[0]!.toLowerCase() !== last.toLowerCase()) names = [`${names[0]} ${last}`];
    const firstSeg = /^([\p{Lu}][\p{L}'’.\-]*(?:\s+[\p{Lu}][\p{L}'’.\-]*)?)\s*[;,.]/u.exec(longBody)?.[1];
    if (names.length === 0 && firstSeg && !firstSeg.includes(last) && firstSeg.split(/\s+/).length <= 2 && !/\d/.test(firstSeg)) {
      names = [`${firstSeg} ${last}`];
    }
  }
  // "Robock & Xia 25 [Alan Robock, …, and Lili Xia, …": each short-cite
  // surname's full name from the long cite.
  if (short && short.authors.length > 1 && names.length < short.authors.length) {
    const full = short.authors.map((last) => {
      const esc = last.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const m = new RegExp(`(\\p{Lu}[\\p{L}'’\\-]*\\.?(?:\\s+\\p{Lu}\\.)*\\s+)${esc}\\b`, 'u').exec(longBody);
      return m && !/\d/.test(m[0]) ? `${m[1]!.trim()} ${last}` : last;
    });
    names = full;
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
  // A piece of the author list or of a qualification is not a publication
  // ("and Ian Dunlop", "at the Department of Chemistry").
  if (publication && /^(?:and|at|of|in|for|from|with|&)\s/i.test(publication)) publication = '';
  if (publication && names.some((n) => publication.toLowerCase().includes(n.toLowerCase()))) publication = '';

  // ---- qualifications: what sits between the author's name and the
  // title / publication / date / URL.
  const quals: string[] = names.map(() => '');
  {
    const longFrom = p.longFrom + (p.long.length - p.long.replace(/^[[(]\s*/, '').length);
    let from = longFrom;
    const stopsFrom = (at: number): number => {
      const stops = [p.title?.from, p.urls[0]?.from, text.length].filter((x): x is number => typeof x === 'number' && x >= at);
      if (publication) {
        const pa = text.indexOf(publication, at);
        if (pa >= 0) stops.push(pa);
      }
      return Math.min(...stops);
    };
    const cleanQual = (raw: string): string => {
      let q = raw;
      // Dates inside the window (publication dates written early) are not quals.
      for (const d of findDates(q, [], nowYear).sort((a, b) => b.from - a.from)) q = q.slice(0, d.from) + ' ' + q.slice(d.to);
      q = q.replace(/["“”]/g, '').replace(/\s+/g, ' ');
      q = trimPunct(q)
        .replace(/[\s,;:]+\.$/, '')
        .replace(/^(?:and|&)\s+/i, '')
        .replace(/,?\s+(?:and|&)$/i, '')
        .replace(/^(?:is|was)\s+(?:an?|the)\s+/i, '');
      q = trimPunct(q);
      // A sentence-ending period (the cite style adds its own), not one
      // ending an abbreviation ("Ph.D.", "Inc.", "D.").
      q = q.replace(/(\s[\p{L}]{4,})\.$/u, (m, w: string) => (w.includes('.') ? m : w));
      // A lone first name or the author again is not a qualification.
      return q && !PERSONISH.test(q) && qualLike(q) && q.length >= 4 ? q : '';
    };
    if (short?.inline) {
      from = Math.max(from, short.to);
      quals[0] = cleanQual(text.slice(from, stopsFrom(from)));
    } else if (names.length > 0) {
      // Each author's name as written (any case), then what follows it up
      // to the next author's name: that author's qualifications.
      const lower = text.toLowerCase();
      const spans: Array<{ start: number; end: number }> = [];
      let at = from;
      for (const [i, n] of names.entries()) {
        const parts = n.split(/\s+/);
        let last = parts[parts.length - 1]!.toLowerCase();
        let hit = lower.indexOf(last, at);
        // "Kroenig ’21 [Matthew; 2021. …": only the first name is written.
        if ((hit < 0 || hit - at > 60) && i === 0 && parts.length > 1) {
          last = parts[0]!.toLowerCase();
          hit = lower.indexOf(last, at);
        }
        if (hit < 0 || hit - at > (i === 0 ? 60 : 400)) break;
        const first = parts.length > 1 ? lower.lastIndexOf(parts[0]!.toLowerCase(), hit) : -1;
        spans.push({ start: first >= at && hit - first < 40 ? first : hit, end: hit + last.length });
        at = hit + last.length;
      }
      spans.forEach((s, i) => {
        const next = spans[i + 1];
        const end = next ? next.start : stopsFrom(s.end);
        quals[i] = cleanQual(text.slice(s.end, Math.min(end, stopsFrom(s.end))));
      });
      // The name is not written out in the long cite: its start is the window.
      if (spans.length === 0) quals[0] = cleanQual(text.slice(from, stopsFrom(from)));
    }
  }
  if (quals[0] && publication && quals[0] === publication) publication = '';

  const authors = names.map((n, i) => ({ n, q: quals[i] ?? '' }));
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

export { citeFieldsOf, libraryCiteFormat };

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
  return dashCite(normalizeCiteText(raw, fields, shortCite, now, fmt));
}

/** Every dash in the cite as "---", with the oral cite's range moved to match. */
function dashCite(c: NormalizedCite): NormalizedCite {
  // Private-use markers hold the mark's ends while the dashes change.
  const FROM = '';
  const TO = '';
  const marked = c.markTo > c.markFrom;
  const src = marked ? c.text.slice(0, c.markFrom) + FROM + c.text.slice(c.markFrom, c.markTo) + TO + c.text.slice(c.markTo) : c.text;
  const out = src.replace(/\s*(?:[—–―]|(?<![-<!])-{2,3}(?!-))\s*/g, '---').replace(/(?:---)+/g, '---');
  if (!marked) return { text: out, markFrom: 0, markTo: 0 };
  const from = out.indexOf(FROM);
  const to = out.indexOf(TO) - 1;
  return { text: out.replace(FROM, '').replace(TO, ''), markFrom: from, markTo: to };
}

function normalizeCiteText(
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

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

import { parseCite, titleCaseName, findUrls, findDates, expandTwoDigitYear } from '../../../../src/editor/cite-parse.js';
import { buildStandardCite, DEFAULT_CITE_FORMAT, type CiteFormat } from '../../../../src/editor/cite-format.js';
import { citeFieldsOf, dashCite, libraryCiteFormat } from '../../../../src/editor/card-library-cite.js';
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
/** Punctuation trimmed from both ends; a closing bracket at the end stays
 *  when it closes one in the text ("61(2)"). */
const trimPunct = (s: string): string => {
  let t = s.replace(/^[\s,;:.\-–—|[(]+|[\s,;:\-–—|]+$/g, '');
  for (let guard = 0; guard < 8 && /[\])]$/.test(t); guard++) {
    if (balanceBrackets(t) === t) break;
    t = t.slice(0, -1).replace(/[\s,;:\-–—|]+$/, '');
  }
  return t.trim();
};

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
  const hadNames = names.length > 0;
  names = fixNames(names, text);
  // Only "names" that are not names ("unrecognizable transformation"): the
  // paragraph is not a cite this can read.
  if (hadNames && names.length === 0) return null;
  // No author, and the text starts like a sentence, not a cite.
  if (names.length === 0 && /^\s*\p{Ll}/u.test(text)) return null;

  // ---- date: the publication date when it agrees with the short cite's
  // year, else the short cite's year.
  let date: { year: number; month: number | null; day: number | null } | null = null;
  const pd = p.pubDate;
  // "Arab Herald, May 2, 2013": the "2" after a month is a day, not ’02.
  const dayNotYear = !!short?.date && new RegExp(`${MONTH}\\s*$`, 'i').test(text.slice(0, short.date.from));
  const shortYear = dayNotYear ? null : (short?.year ?? null);
  if (pd?.year && (shortYear === null || pd.year === shortYear)) date = { year: pd.year, month: pd.month, day: pd.day };
  else if (shortYear) date = { year: shortYear, month: null, day: null };
  else if (pd?.year) date = { year: pd.year, month: pd.month, day: pd.day };
  // The parser missed the short cite ("Gladkov 24’[Sergei …"): its year.
  const lead = leadAuthors(text);
  if (!date && !short && lead.year) {
    const y = Number(lead.year);
    date = { year: lead.year.length === 2 ? expandTwoDigitYear(y, nowYear) : y, month: null, day: null };
  }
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
    // With no short cite found by the parser, the long cite starts after
    // the one read here.
    let from = !short && lead.end > longFrom ? lead.end : longFrom;
    const stopsFrom = (at: number): number => {
      const stops = [p.title?.from, p.urls[0]?.from, text.length].filter((x): x is number => typeof x === 'number' && x >= at);
      if (publication) {
        // Its last place: the same name can sit in the qualifications
        // ("Director at Global Citizen … “Title,” Global Citizen").
        const pa = text.lastIndexOf(publication);
        if (pa >= at) stops.push(pa);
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
        // "Starr 17, senior scientist at X, (Steven, 2017, …": the name opens
        // the bracketed long cite after the quals; the quals are before it.
        const first = parts.length > 1 ? lower.lastIndexOf(parts[0]!.toLowerCase(), hit) : -1;
        const start = first >= at && hit - first < 40 ? first : hit;
        const gap = text.slice(at, start);
        if (i === 0 && /[([]\s*\*{0,2}$/.test(gap) && /\p{L}{3}/u.test(gap)) break;
        spans.push({ start, end: hit + last.length });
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
  return tidyCiteFields(out, now);
}

// ── author names ─────────────────────────────────────────────────────────

/** Titles and degrees that are not part of a name ("Dr.", "PhD"). */
const TITLE_WORD = /^(?:Dr|Prof|Professor|Mr|Mrs|Ms|Sir|PhD|Ph\.?D|MD|M\.?A|B\.?A|JD|J\.?D|MPP|MPH|Esq)\.?,?$/i;
/** Words that make a "name" a qualification, a place or a publication. */
const NOT_NAME =
  /\b(?:professor|director|fellow|advis[eo]r|university|institute|college|school|department|cent(?:er|re)|journal|vol|editor|writer|correspondent|research(?:er)?|scientist|analyst|chair|dean|president|ceo|founder|senior|associate|assistant|lecturer|candidate|student|degree|member|policy|review|news|times|press|foundation|council|program|office|published|accessed|altruism|relations|production)\b|(?:^|\s)(?:the|of|and|for|in|at|is|was|who)(?=\s|$)/i;
/** A one-word "name" that is a qualification's adjective. */
const NOT_NAME_WORD = /^(?:distinguished|emeritus|emerita|adjunct|visiting|chief|deputy|executive|nonresident|non-resident|principal|lead|former|staff|global|national|international|general|special|honorary)$/i;
const NAME_STOP = new Set(['the', 'a', 'an', 'in', 'of', 'at', 'by', 'for', 'and', 'from', 'on', 'to', 'with', 'dear']);
const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const fold = (s: string): string => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/** A name without "*" footnote marks and leading/trailing titles. */
function bareName(n: string): string {
  const words = n
    .replace(/\*+/g, ' ')
    .replace(/['’‘]+(?=\s|$)/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
  while (words.length > 1 && TITLE_WORD.test(words[0]!)) words.shift();
  while (words.length > 1 && TITLE_WORD.test(words[words.length - 1]!)) words.pop();
  return words.join(' ').replace(/,$/, '');
}

/** Could this be a person's (or an organization's) name? */
function nameLike(n: string): boolean {
  return /^\p{Lu}/u.test(n) && !/\d/.test(n) && n.split(/\s+/).length <= 5 && !NOT_NAME.test(n);
}

const NAME_WORD = "[\\p{Lu}][\\p{L}'’.\\-]*\\*{0,3}";
const PARTICLE = '(?:van|von|de|del|der|da|di|la|le|bin|al)';
const ONE_NAME = `${NAME_WORD}(?:\\s+(?:${NAME_WORD}|${PARTICLE}))*`;
/** The cite's own short form at its start: "Larsen 20", "Robock and Xia 25",
 *  "Dr. Charles Fletcher et al 24", "Pueyo ‘18". */
const LEAD = new RegExp(`^\\s*(${ONE_NAME}(?:\\s*(?:,|\\band\\b|&)\\s*${ONE_NAME})*)(?:,?\\s+et\\.?\\s*al\\.?)?\\s*,?\\s*['’‘]?\\s*(\\d{4}|\\d{2})(?![\\d/])['’]?`, 'u');

interface LeadAuthor {
  /** As written, titles and "*" removed ("Charles Fletcher", "Larsen"). */
  name: string;
  surname: string;
}

/** The authors named by the cite's leading short cite, or none, with the
 *  short cite's year as written ("24", "2024"; '' when none). */
export function leadAuthors(text: string): { authors: LeadAuthor[]; end: number; year: string } {
  const m = LEAD.exec(text);
  if (!m) return { authors: [], end: 0, year: '' };
  const authors = m[1]!
    .split(/\s*(?:,|\band\b|&)\s*/)
    .map(bareName)
    .filter((n) => n && !TITLE_WORD.test(n))
    .map((name) => ({ name, surname: name.split(' ').pop()! }));
  return { authors, end: m.index + m[0].length, year: m[2]! };
}

/** The fullest form of `surname` the cite writes ("Tilman A. Ruff"), or a
 *  first name given in brackets ("(Nicklas, 6-25-2020" -> "Nicklas Larsen"),
 *  or the surname alone. */
function fullName(lead: LeadAuthor, text: string, from: number, first: boolean): string {
  if (lead.name.includes(' ')) return lead.name;
  const s = lead.surname;
  const rest = text.slice(from);
  const re = new RegExp(`((?:(?:[\\p{Lu}][\\p{L}'’\\-]*\\.?|[\\p{Lu}]\\.)\\s+){1,3})((?:[\\p{Lu}][\\p{L}'’]*-)?${esc(s)})(?![\\p{L}'’\\-])`, 'gu');
  for (const m of rest.matchAll(re)) {
    const given = m[1]!.trim().split(/\s+/);
    while (given.length > 0 && TITLE_WORD.test(given[0]!)) given.shift();
    if (given.length === 0) continue;
    if (given.some((w) => NAME_STOP.has(w.toLowerCase()) || NOT_NAME.test(w))) continue;
    return `${given.join(' ')} ${m[2]}`;
  }
  // A first name in brackets: "(David, 6-16-2020", "[Kohei; …", "(*Leopold and".
  const br = new RegExp(
    `[\\[(]\\s*\\*{0,2}(?:\\d[\\d/.\\-]*\\s*[,;]\\s*)?([\\p{Lu}][\\p{L}'’\\-]+(?:\\s+[\\p{Lu}]\\.?)*)\\s*(?:[,;]|\\band\\b)`,
    'u',
  ).exec(rest);
  if (first && br && !NOT_NAME.test(br[1]!) && !TITLE_WORD.test(br[1]!) && fold(br[1]!) !== fold(s)) return `${br[1]} ${s}`;
  // A first name right after the short cite: "Pueyo ‘18. Salvador, Department …".
  const after = /^\s*[.;[]\s*([\p{Lu}][\p{L}'’\-]+)\s*[,;]/u.exec(rest);
  if (first && after && !NOT_NAME.test(after[1]!) && !TITLE_WORD.test(after[1]!)) return `${after[1]} ${s}`;
  return s;
}

/**
 * Author names checked against the cite's leading short cite: a "name"
 * that is really a qualification or a publication ("Senior Advisor",
 * "Effective Altruism") or a lone first name ("Charles") is replaced by
 * the short cite's author, written as fully as the cite writes it; titles
 * and degrees go ("PhD Thorstad" -> "David Thorstad").
 */
function fixNames(names: string[], text: string): string[] {
  const { authors: lead, end } = leadAuthors(text);
  let out = names.map(bareName).filter((n) => n);
  // An acronym short cite ("GPP 17") names an organization written out later.
  if (lead.length === 0 || /^\p{Lu}{2,}$/u.test(lead[0]!.surname)) {
    return out.filter((n, i) => (i === 0 ? /^[\p{Lu}\p{N}]/u.test(n) : nameLike(n)));
  }
  lead.forEach((a, i) => {
    const cur = out[i];
    const has = cur !== undefined && fold(cur).includes(fold(a.surname));
    if (cur !== undefined && has && cur.includes(' ') && nameLike(cur)) return;
    if (i > 0 && cur !== undefined && !has && nameLike(cur)) return;
    const full = fullName(a, text, end, i === 0);
    if (cur === undefined) {
      if (i === out.length) out.push(full);
      return;
    }
    // Keep a fuller name the parser found ("Alan Robock" over "Robock").
    out[i] = has && cur.split(' ').length > full.split(' ').length && nameLike(cur) ? cur : full;
  });
  out = out.filter((n, i) => i === 0 || nameLike(n));
  // The same person twice.
  return out.filter((n, i) => out.findIndex((x) => fold(x) === fold(n)) === i);
}

// ── field cleanup ────────────────────────────────────────────────────────

/** Unmatched brackets removed (a matched pair stays: "61(2)"). */
export function balanceBrackets(s: string): string {
  const chars = [...s];
  const stack: number[] = [];
  const drop = new Set<number>();
  const pair: Record<string, string> = { ')': '(', ']': '[' };
  chars.forEach((c, i) => {
    if (c === '(' || c === '[') stack.push(i);
    else if (c === ')' || c === ']') {
      const top = stack[stack.length - 1];
      if (top !== undefined && chars[top] === pair[c]) stack.pop();
      else drop.add(i);
    }
  });
  for (const i of stack) drop.add(i);
  return chars.filter((_c, i) => !drop.has(i)).join('');
}

/** Spaces and punctuation tidied after pieces were cut out. */
function tidyPunct(s: string): string {
  return s
    .replace(/\(\s*[,;.:]*\s*\)|\[\s*[,;.:]*\s*\]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,;.:)\]])/g, '$1')
    .replace(/([([])\s+/g, '$1')
    .replace(/([,;:])(?:\s*[,;:.])+/g, '$1')
    .replace(/\.(?:\s*[,;:])+/g, '.')
    .replace(/^[\s,;:.\-–—|]+|[\s,;:\-–—|]+$/g, '')
    .trim();
}

/** URL with trailing junk removed ("…/page~~/." -> "…/page"). */
export function cleanUrl(u: string): string {
  let t = u.trim();
  for (let guard = 0; guard < 6; guard++) {
    const before = t;
    t = t.replace(/[~*^|`'"”’<>{}.,;:!]+$/, '');
    // A closing bracket the URL did not open.
    if (/[)\]]$/.test(t) && balanceBrackets(t) !== t) t = t.slice(0, -1);
    // A slash left alone after junk ("~~/").
    t = t.replace(/[~*^|`]+\/$/, '');
    if (t === before) break;
  }
  return t;
}

/** One author's qualifications with the cite's leftovers removed. */
function cleanQuals(q: string, name: string, nowYear: number): { q: string; etAl: boolean } {
  let t = q;
  let etAl = false;
  if (/\bet\.?\s*al\b\.?/i.test(t)) {
    etAl = true;
    t = t.replace(/,?\s*\bet\.?\s*al\b\.?/gi, ' ');
  }
  // "*Ph.D. Australian National University**B.A. …": footnote stars.
  // Stars glued between two items separate them; others just go.
  t = t.replace(/(?<=[\p{L}\p{N}.)])\*+(?=[\p{L}\p{N}])/gu, '; ').replace(/\*+/g, ' ');
  // The long cite's own bracket ("… University of Missouri, (Steven, 2017"):
  // cut at a bracket that opens on the author's first name or a date.
  const firstName = name.split(' ')[0] ?? '';
  // A bracket opening on a date counts only when a title or URL follows
  // ("(2002) at Harvard" is a qualification).
  const open = new RegExp(`[([]\\s*\\*{0,2}(?:${firstName.length > 1 ? `${esc(firstName)}(?![\\p{L}])|` : ''}\\d)`, 'u').exec(t);
  if (open && open.index > 0) {
    const after = t.slice(open.index);
    const onName = firstName.length > 1 && new RegExp(`^[([]\\s*\\*{0,2}${esc(firstName)}`, 'u').test(after);
    if (onName || /["“]|https?:|www\./i.test(after) || /^[([][^)\]]*$/.test(after)) t = t.slice(0, open.index);
  }
  t = balanceBrackets(t);
  // The short cite's year left at the start ("’18. Salvador, …", "22. Co-Founder").
  t = t.replace(/^[\s,;:.]*['’‘]?\d{2}(?:\d{2})?['’]?(?![\d/\-])[\s,;:.]*/, '');
  // The author's name again at the start ("von Weizsäcker is a German …",
  // "Salvador, Department of …").
  const parts = name.split(' ');
  for (const cand of [name, parts.slice(-2).join(' '), parts[parts.length - 1]!, parts.length > 1 ? parts[0]! : '']) {
    if (cand.length < 3) continue;
    const m = new RegExp(`^\\s*${esc(cand)}(?![\\p{L}])[\\s,;:]*`, 'iu').exec(t);
    if (m) {
      t = t.slice(m[0].length);
      break;
    }
  }
  t = t.replace(/^(?:(?:he|she|they)\s+)?(?:is|was|are|were)\s+(?:an?\s+|the\s+)?/i, '').replace(/^an?\s+(?=\p{Ll})/u, '');
  // A short date standing alone between separators ("; 08-24 ;").
  t = t.replace(/(^|[;,])\s*\d{1,2}[-/.]\d{2,4}\s*(?=[;,]|$)/g, '$1');
  // A first name left at the end ("… Studies. Nicklas").
  if (firstName.length > 1) t = t.replace(new RegExp(`[\\s,;.]+${esc(firstName)}\\s*$`, 'u'), '');
  // "Published", "Date published:" left before a date that was taken out.
  t = t.replace(/[\s,;]*\b(?:date\s+)?(?:published|accessed|updated|posted)(?:\s+on)?\s*:?\s*$/i, '');
  for (const d of findDates(t, [], nowYear).filter((x) => x.to === t.length || /^[\s,;.)]*$/.test(t.slice(x.to)))) t = t.slice(0, d.from);
  t = tidyPunct(t);
  // A cut-off end ("… Department of Food Studies at").
  for (let guard = 0; guard < 4; guard++) {
    const next = t.replace(/[\s,;:]+(?:at|of|for|in|the|and|with|from|on|by|to|&)$/i, '');
    if (next === t) break;
    t = tidyPunct(next);
  }
  // A sentence-ending period (the cite style adds its own), not one ending
  // an abbreviation ("Ph.D.", "Inc.").
  t = t.replace(/(\s[\p{L}]{4,})\.$/u, (m, w: string) => (w.includes('.') ? m : w));
  return { q: /\p{L}{3}/u.test(t) ? t : '', etAl };
}

/** A title or publication with stray brackets, stars and pieces removed. */
function cleanPiece(s: string): string {
  let t = s.replace(/\*+/g, ' ');
  // An opening bracket cut off before it closed ("Research. 61(2"): it
  // goes with what follows it when that has no words.
  const cut = t.replace(/[([][^()[\]]*$/, (m) => (/\p{L}{2}/u.test(m) ? m : ''));
  // …and a volume number left before it ("Research. 61").
  if (cut !== t) t = cut.replace(/[.,]\s*\d{1,4}\s*$/, '');
  t = balanceBrackets(t).replace(/["“”]/g, '');
  t = tidyPunct(t).replace(/[,;:]+$/, '');
  return /\p{L}{2}/u.test(t) ? t : '';
}

/**
 * The cite fields to show: the cite read again now (today's cleanup), or
 * the stored fields (tidied) only when that reading fails, has no author or
 * has no year. Never for having more authors: an older reading's extra
 * "authors" were often not names ("Yale University", "Distinguished").
 */
export function pickCiteFields(raw: string, stored: CardLibraryCiteFields | null | undefined, now: Date = new Date()): CardLibraryCiteFields | null {
  let fresh: CardLibraryCiteFields | null = null;
  try {
    fresh = parseLibraryCite(raw, now);
  } catch {
    fresh = null;
  }
  let old: CardLibraryCiteFields | null = null;
  if (stored) {
    try {
      old = tidyCiteFields(stored, now);
    } catch {
      old = stored;
    }
  }
  if (!fresh) return old;
  if (!old) return fresh;
  const named = (f: CardLibraryCiteFields): boolean => (f.a ?? []).some((a) => a.n);
  if (!named(fresh) && named(old)) return old;
  if (!fresh.y && old.y) return old;
  return fresh;
}

/**
 * Cite fields with leftovers of the original cite removed: footnote stars,
 * unmatched brackets ("University of Missouri, ("), "et al." inside the
 * qualifications (it becomes the "more authors" flag), the author's name
 * repeated at the start of the qualifications, a publication that is only
 * a date, and junk after a URL ("~~/."). Safe to run more than once, and on
 * fields read by an older CardMirror (query time).
 */
export function tidyCiteFields(f: CardLibraryCiteFields, now: Date = new Date()): CardLibraryCiteFields {
  const nowYear = now.getFullYear();
  const out: CardLibraryCiteFields = { a: [] };
  let etAl = f.m === 1;
  for (const a of f.a) {
    const n = bareName(a.n);
    if (!n) continue;
    const { q, etAl: e } = cleanQuals(a.q ?? '', n, nowYear);
    if (e) etAl = true;
    out.a.push({ n, q });
  }
  // "Authors" an older reading took from the qualifications ("Yale
  // University", "Distinguished") go, unless none would be left.
  const real = out.a.filter((a) => nameLike(a.n) && !NOT_NAME_WORD.test(a.n));
  if (real.length > 0) out.a = real;
  if (etAl) out.m = 1;
  if (f.y) out.y = f.y;
  if (f.mo) out.mo = f.mo;
  if (f.d) out.d = f.d;
  const t = f.t ? cleanPiece(f.t) : '';
  if (t) out.t = t;
  let p = f.p ? cleanPiece(f.p) : '';
  if (p) {
    // A date written before the publication ("2024. Journal of …").
    const lead = findDates(p, [], nowYear).find((d) => d.from === 0);
    if (lead) p = tidyPunct(p.slice(lead.to));
    // …or after it ("Effective Altruism. July 14").
    const tail = findDates(p, [], nowYear).find((d) => d.from > 0 && /^[\s,;.]*$/.test(p.slice(d.to)));
    if (tail) p = tidyPunct(p.slice(0, tail.from));
    p = tidyPunct(p.replace(new RegExp(`[,.;]?\\s*${MONTH}\\s+\\d{1,2}(?:st|nd|rd|th)?\\s*$`, 'i'), ''));
    // Only a date ("March 1"), or a piece of a date.
    const left = findDates(p, [], nowYear).reduce((s, d) => s.replace(d.text, ' '), p);
    if (!/\p{L}{3}/u.test(left.replace(/\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?/gi, ''))) p = '';
    // The sentence's period ("Example Journal."), not an abbreviation's.
    else if (/\p{L}{3,}\.$/u.test(p) && !/\b(?:Inc|Corp|Ltd|Assn|Dept|Univ|Intl|Govt)\.$/i.test(p)) p = p.slice(0, -1);
  }
  if (p) out.p = p;
  const u = f.u ? cleanUrl(f.u) : '';
  if (u) out.u = u;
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


function normalizeCiteText(
  raw: string,
  fields: CardLibraryCiteFields | null,
  shortCite = '',
  now: Date = new Date(),
  fmt: CiteFormat = DEFAULT_CITE_FORMAT,
): NormalizedCite {
  if (fields && (fields.a.length > 0 || fields.y)) {
    const built = buildStandardCite(citeFieldsOf(tidyCiteFields(fields, now)), now, libraryCiteFormat(fmt));
    if (built.text) return { text: built.text, markFrom: built.markFrom, markTo: built.markTo };
  }
  const text = stripCiteJunk(raw);
  const s = tidy(shortCite);
  const at = s ? text.indexOf(s) : -1;
  return at === 0 ? { text, markFrom: 0, markTo: s.length } : { text, markFrom: 0, markTo: 0 };
}

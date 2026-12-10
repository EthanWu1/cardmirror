/**
 * Rule-based tag cleanup for the card library (no AI). Only the form of a
 * tag changes, never its words: debater prefixes and markers go ("1AC —",
 * "Contention 1:", "AT:", "A2:", "[Tag]"), common shorthand is spelled out
 * (w/ → with, b/c → because), every dash becomes "---", a lone "i" becomes
 * "I", the first letter is capitalized and the tag ends with exactly one
 * end mark ("?" and "!" are kept). The original tag is always stored too.
 */

const SPEECH = '(?:[12](?:AC|NC|AR|NR)|1AC|2AC|1NC|2NC|1AR|2AR|1NR|2NR)';
const NUM = '(?:\\d+|[IVX]+|one|two|three|four|five|six|seven|eight|nine|ten)';
const DASH = '[-–—:.]+';

/** Leading markers removed (repeatedly, so "1AC — Contention 1: AT:" goes). */
const PREFIXES: RegExp[] = [
  /^\[\s*tags?\s*\]\s*[-–—:]?\s*/i,
  /^tags?\s*:\s*/i,
  new RegExp(`^${SPEECH}\\b\\s*(?:${DASH})?\\s*`, 'i'),
  new RegExp(`^(?:contention|advantage|adv|disad|da|off|scenario|sub-?point|observation|obs)\\.?\\s*#?${NUM}\\b\\s*(?:${DASH})?\\s*`, 'i'),
  /^(?:AT|A2|A\/T|answers? to)\s*[:\-–—]\s*/i,
  /^(?:AT|A2|A\/T)\s+(?=[A-Z"“])/,
  /^#\s*\d+\s*[:.)\-–—]?\s*/,
  /^\d{1,2}\s*[.)]\s+/,
];

const SHORTHAND: Array<[RegExp, string]> = [
  [/&amp;/gi, 'and'],
  [/\bw\/o(?=$|[\s,.;:!?)])/gi, 'without'],
  [/\bw\/(?=\s|$)/gi, 'with'],
  [/\bb\/c(?=$|[\s,.;:!?)])/gi, 'because'],
  [/\bb4(?=$|[\s,.;:!?)])/gi, 'before'],
];

const CLOSERS = /["”’')\]]+$/;

function stripPrefixes(t: string): string {
  for (let guard = 0; guard < 8; guard++) {
    const before = t;
    for (const re of PREFIXES) {
      const next = t.replace(re, '');
      // Never strip the whole tag away.
      if (next !== t && /\p{L}/u.test(next)) t = next.trimStart();
    }
    if (t === before) break;
  }
  return t;
}

function stripWrappingQuotes(t: string): string {
  for (const [open, close] of [
    ['"', '"'],
    ['“', '”'],
    ["'", "'"],
    ['‘', '’'],
  ] as const) {
    if (t.length > 2 && t.startsWith(open) && t.endsWith(close)) {
      const inner = t.slice(open.length, t.length - close.length);
      if (!inner.includes(open) && !inner.includes(close)) return inner.trim();
    }
  }
  return t;
}

/** Web addresses, which keep their own hyphens and dashes. */
const URL_RE = /\b(?:https?:\/\/|www\.)\S+/gi;

/**
 * Every dash in running text written as "---", URLs left alone: em and en
 * dashes, "--" / "---", and a single hyphen used as a dash (a space on
 * either side: "extinction - even", "extinction- even", "war -even").
 * Hyphens inside words ("US-China", "well-known") stay, and so does a
 * hanging hyphen before "and" / "or" / "to" ("pre- and post-war").
 */
export function dashText(t: string): string {
  const one = (s: string): string =>
    s
      .replace(/\s*(?:[—–―]|(?<![-<!])-{2,3}(?!-))\s*/g, '---')
      // A hyphen with spaces on both sides, between words or numbers.
      .replace(/(?<=\S)\s+-\s+(?=\S)/g, '---')
      // A hyphen with a space on one side only, next to a word.
      .replace(/(?<=[\p{L}\p{N}.,;:!?)\]"”’'])-\s+(?!(?:and|or|to|&)\s)(?=[\p{L}\p{N}"“‘'([])/gu, '---')
      .replace(/(?<=[\p{L}\p{N}.,;:!?)\]"”’'])\s+-(?=[\p{L}"“‘'([])/gu, '---')
      .replace(/(?:---)+/g, '---');
  let out = '';
  let at = 0;
  for (const m of t.matchAll(URL_RE)) {
    out += one(t.slice(at, m.index)) + m[0];
    at = m.index + m[0].length;
  }
  return out + one(t.slice(at));
}

/**
 * Every dash written as "---" (the house style for cards; see dashText),
 * with no spaces around it. A dash left at the very start or end goes.
 */
export function tripleDashes(t: string): string {
  return dashText(t).replace(/^---|---$/g, '');
}

/** End with exactly one end mark: "?" or "!" when the tag used one, else ".". */
function endMark(t: string): string {
  const closers = CLOSERS.exec(t)?.[0] ?? '';
  let core = closers ? t.slice(0, t.length - closers.length) : t;
  // A quote that closes on its own end mark ("… ‘no.’") is left as it is.
  if (closers && /[.?!…]$/.test(core)) return t;
  const tail = /[\s.?!…,;:]+$/.exec(core)?.[0] ?? '';
  core = core.slice(0, core.length - tail.length);
  if (!core) return t;
  const mark = tail.includes('?') ? '?' : tail.includes('!') ? '!' : '.';
  return `${core}${closers}${mark}`;
}

/** The cleaned tag ('' stays ''). */
export function cleanTag(raw: string): string {
  let t = (raw ?? '').replace(/[​­﻿]/g, '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  t = stripPrefixes(t);
  t = stripWrappingQuotes(t);
  for (const [re, to] of SHORTHAND) t = t.replace(re, to);
  t = tripleDashes(t);
  // A lone lowercase "i" (not "i.e."): "i think" -> "I think", "i'm" -> "I'm".
  t = t.replace(/(^|[\s"“(])i(?=$|[\s,;:!?)"”]|['’](?:m|ve|ll|d)\b)/g, '$1I');
  t = t.replace(/\s+/g, ' ').trim();
  // Capital first letter (not "iPhone"-style words).
  t = t.replace(/^([^\p{L}\p{N}]*)(\p{Ll})(?!\p{Lu})/u, (_m, lead: string, c: string) => lead + c.toUpperCase());
  t = endMark(t);
  return t;
}

/** 0–1: how clean a raw tag already is (for the quality score). */
export function tagQuality(raw: string): number {
  const t = (raw ?? '').trim();
  if (!t) return 0;
  const words = t.split(/\s+/).length;
  let q = 1;
  if (words < 3) q -= 0.5;
  else if (words > 40) q -= 0.5;
  else if (words > 25) q -= 0.2;
  // Mostly capitals reads as a heading or a shout, not a claim.
  const letters = t.replace(/[^\p{L}]/gu, '');
  if (letters.length > 12 && letters.replace(/\p{Lu}/gu, '').length < letters.length * 0.2) q -= 0.3;
  if (!/\p{L}{3,}/u.test(t)) q -= 0.5;
  return Math.max(0, Math.min(1, q));
}

/**
 * A library card's quality score, 0–100, computed once when the card is
 * read (worker thread) and stored in its record. Strict mode hides cards
 * below CARD_LIBRARY_MIN_QUALITY; results rank by tag match, then this.
 *
 *   cite        30  author, a 4-digit year, a source (publication/URL/title)
 *   quals       10  the author's qualifications are given
 *   cut         25  underlined/highlighted share (not 0, not ~all) + highlight
 *   length      10  body length in a sane range
 *   spacing     10  no broken words ("Nuc lear weapon s")
 *   encoding     5  no mojibake ("â€™", "Ã©", "�")
 *   tag          5  a tag that reads as a claim
 *   recency      5  lightly: newer evidence scores a little higher
 */

import type { CardLibraryCiteFields } from '../../../../src/editor/card-library-protocol.js';
import { tagQuality } from './tag-clean.js';

export interface QualityInput {
  tag: string;
  cite: string;
  fields: CardLibraryCiteFields | null;
  body: string;
  /** Body characters that are underlined or emphasized (highlighted ones
   *  included), and those that are highlighted. */
  underlined: number;
  highlighted: number;
  /** Year to measure recency from (the current one). */
  nowYear: number;
}

export interface QualityParts {
  cite: number;
  quals: number;
  cut: number;
  length: number;
  spacing: number;
  encoding: number;
  tag: number;
  recency: number;
}

/** Short words that are real words (lowercase); other short lowercase
 *  pieces in a body are a sign of words split by stray spaces. */
const SHORT_WORDS = new Set(
  (
    'a i an as at be by do go he if in is it me my no of on or so to up us we ' +
    'ad ah am aw ax ex hi ho id ma mr ms oh ok ox pa re st vs yo ' +
    'act add ago aid aim air all and any apt arc are arm art ask ate bad bag ban bar bay bed bet bid big bit ' +
    'box boy bus but buy can cap car cut day did die dig due ear eat egg end era etc eve far fed few fit fix ' +
    'fly for fun gap gas get got gun guy had has hat her hey him his hit hot how ice ill its job joy key kid ' +
    'law lay led leg let lie lot low mad man map may men met mix mob net new nor not now nut odd off oil old ' +
    'one our out owe own pay per pet pit pop pot put ran rat raw red rid rip rob rod row run sad saw say sea ' +
    'see set she shy sit six sky son spy sue sum sun tax tea ten the tie tip too top toy try two use via war ' +
    'was way web wet who why win won yes yet you zero cia fbi gdp'
  ).split(/\s+/),
);

/** 0–1: share of body words that look split by stray spaces. */
export function brokenSpacingRatio(body: string): number {
  const words = body.split(/\s+/).filter(Boolean);
  if (words.length < 8) return 0;
  let odd = 0;
  for (const raw of words) {
    const w = raw.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, '');
    if (!w || w.length > 3) continue;
    // Capitals are acronyms or names ("UN", "Xi"); only lowercase counts.
    if (/\p{Lu}/u.test(w)) continue;
    if (!SHORT_WORDS.has(w.toLowerCase())) odd++;
  }
  return odd / words.length;
}

const MOJIBAKE = /Ã[\u0080-¿]|â€|Â[ -¿ ]|�|ï¿½|Ã¢â/g;

/** Mojibake sequences in the text. */
export function mojibakeCount(s: string): number {
  return (s.match(MOJIBAKE) ?? []).length;
}

export function qualityParts(i: QualityInput): QualityParts {
  const f = i.fields;
  const year = f?.y ?? 0;
  const hasAuthor = !!f && f.a.length > 0 && f.a[0]!.n.length > 1;
  const fullName = hasAuthor && /\s/.test(f!.a[0]!.n);
  const hasYear = year >= 1900 && year <= i.nowYear + 1;
  const hasSource = !!f && !!(f.p || f.u || f.t);
  let cite = 0;
  if (hasAuthor) cite += fullName ? 10 : 7;
  if (hasYear) cite += 10;
  if (hasSource) cite += f!.p || f!.u ? 10 : 6;
  if (!f && i.cite.trim().length > 20) cite = 6;
  const quals = f && f.a.some((a) => a.q.trim().length >= 4) ? 10 : 0;

  const chars = Math.max(1, i.body.replace(/\s+/g, '').length);
  const ul = Math.min(1, i.underlined / chars);
  const hl = Math.min(1, i.highlighted / chars);
  let cut = 0;
  if (ul > 0) {
    if (ul >= 0.1 && ul <= 0.85) cut = 18;
    else if (ul < 0.1) cut = 6 + 120 * ul;
    else cut = 18 - 60 * (ul - 0.85); // nearly everything underlined
    if (hl > 0) cut += hl >= 0.02 && hl <= 0.7 ? 7 : 3;
  } else if (hl > 0) cut = hl <= 0.7 ? 15 : 6;
  cut = Math.max(0, Math.min(25, cut));

  const words = i.body.split(/\s+/).filter(Boolean).length;
  const length = words >= 40 && words <= 1000 ? 10 : (words >= 20 && words < 40) || (words > 1000 && words <= 1500) ? 5 : 0;

  const broken = brokenSpacingRatio(i.body);
  const spacing = broken <= 0.03 ? 10 : broken >= 0.12 ? 0 : 10 * (1 - (broken - 0.03) / 0.09);

  const moji = mojibakeCount(i.body) + mojibakeCount(i.tag) + mojibakeCount(i.cite);
  const encoding = moji === 0 ? 5 : moji <= 2 ? 2 : 0;

  const tag = 5 * tagQuality(i.tag);

  let recency = 2;
  if (hasYear) {
    const age = i.nowYear - year;
    recency = age <= 2 ? 5 : age <= 5 ? 4 : age <= 10 ? 3 : age <= 20 ? 2 : 1;
  }
  return { cite, quals, cut, length, spacing, encoding, tag, recency };
}

/** The score, 0–100. */
export function qualityScore(i: QualityInput): number {
  const p = qualityParts(i);
  const sum = p.cite + p.quals + p.cut + p.length + p.spacing + p.encoding + p.tag + p.recency;
  return Math.max(0, Math.min(100, Math.round(sum)));
}

/**
 * A score from what a card record alone holds (used when a card's file
 * can no longer be read to score it properly): cite flags, marked share
 * and length. Never above 60.
 */
export function fallbackQuality(r: { hasCite: boolean; fullCite: boolean; marked: number; words: number }): number {
  let q = 0;
  if (r.fullCite) q += 30;
  else if (r.hasCite) q += 15;
  const share = r.words > 0 ? r.marked / (r.words * 6) : 0;
  q += share > 0 ? (share <= 1.2 ? 15 : 8) : 0;
  q += r.words >= 40 && r.words <= 1000 ? 10 : 3;
  return Math.min(60, q);
}

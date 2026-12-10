/**
 * Cite text that leaked into a card's body. Teams often paste the long
 * cite, the authors' qualifications or a book's section heading as the
 * first paragraphs of the body:
 *
 *   Alan Robock. Distinguished Professor of Climate Science … Owen B. Toon.
 *   *English not native language. Ziva Rozen-Bakher, March 17 2022, …
 *   1.6.2 Nuclear Weapons: The Forgotten Threat68 A nearly …
 *
 * The card library leaves those out of the preview and out of an inserted
 * card. A paragraph is left out only when it matches the card's OWN cite
 * (its words are the cite's words, or it has the cite's URL, or the
 * author's surname with the cite's year and is not a sentence), or is a
 * bare URL; a numbered heading goes only right after such a paragraph. Only
 * paragraphs BEFORE the first underlined or highlighted text are looked
 * at. Anything else is kept: no pattern guesses what "looks like" a cite.
 * No DOM here (shared by the renderer and the desktop card library).
 */

const URL_G = /\bhttps?:\/\/[^\s)\]>"”]+|\bwww\.[^\s)\]>"”]+\.[^\s)\]>"”]+/gi;
/** Words too common to tell a cite from evidence. */
const STOP = new Set(
  'the and for with from that this these those are was were has have had not but its their his her our who whom which what when where why how into onto upon over under about after before between than then also such more most other some any all can could would should will may might must been being did does done per via all one two three new'.split(
    ' ',
  ),
);
const MONTHS = new Set('january february march april may june july august september october november december jan feb mar apr jun jul aug sep sept oct nov dec'.split(' '));

/** What a paragraph is compared with: the card's own cite. */
export interface CiteRef {
  /** Its content words, lowercased. */
  words: Set<string>;
  /** Its URLs, without a trailing slash or punctuation, lowercased. */
  urls: string[];
  /** The surnames of its short cite ("Ruff", "Robock", "Toon"), lowercased. */
  surnames: Set<string>;
  /** Its years as two digits ("25"). */
  years: Set<string>;
}

function normUrl(u: string): string {
  return u
    .toLowerCase()
    .replace(/^https?:\/\/(?:www\.)?|^www\./, '')
    .replace(/[.,;:'"’”)\]]+$/, '')
    .replace(/\/+$/, '');
}

function contentWords(text: string): string[] {
  return (text.replace(URL_G, ' ').toLowerCase().match(/\p{L}[\p{L}'’\-]*\p{L}/gu) ?? [])
    .map((w) => w.replace(/['’]s$/, ''))
    .filter((w) => w.length >= 3 && !STOP.has(w));
}

/** Text scanned for years and cite matches (a cite or lead paragraph is far shorter). */
const MAX_SCAN_CHARS = 4000;

/** Years named in text, as two digits: "2025", "3-10-22", "Ruff ’25", "Ruff 25". */
function yearsOf(text: string): Set<string> {
  const out = new Set<string>();
  // Capped, and the word runs start at a word edge with a bounded length,
  // so a long letter run cannot make the scan quadratic.
  const t = text.slice(0, MAX_SCAN_CHARS).replace(URL_G, ' ');
  for (const m of t.matchAll(/(?<![\d.])(?:19|20)(\d{2})(?![\d.])/g)) out.add(m[1]!);
  for (const m of t.matchAll(/(?<![\d.])\d{1,2}[-/.]\d{1,2}[-/.](\d{2}|\d{4})(?!\d)/g)) out.add(m[1]!.slice(-2));
  for (const m of t.matchAll(/(?<!\p{L})\p{L}{2,40}\.?,?\s*['’‘]\s?(\d{2})(?!\d)|(?<!\p{L})\p{L}{2,40},?\s+(\d{2})(?![\d.,%])/gu)) out.add((m[1] ?? m[2])!);
  return out;
}

/** The card's cite (its cite paragraph's text) to compare paragraphs with. */
export function citeRef(cite: string): CiteRef {
  const words = new Set(contentWords(cite));
  const urls = (cite.match(URL_G) ?? []).map(normUrl).filter((u) => u.length > 4);
  // The short cite: the capitalized words before the first year
  // ("Robock and Toon 10", "Ruff ’25", "Seth Baum, 3-10-22").
  const surnames = new Set<string>();
  const lead = /^[^\d[(]{0,80}?(?=['’‘]?\s?\d)/u.exec(cite.replace(/^\W+/, ''))?.[0] ?? '';
  for (const w of lead.match(/\p{Lu}[\p{L}'’\-]+/gu) ?? []) {
    const l = w.toLowerCase().replace(/['’]s$/, '');
    if (l.length >= 3 && !STOP.has(l) && !MONTHS.has(l)) surnames.add(l);
  }
  return { words, urls, surnames, years: yearsOf(cite) };
}

/** Lowercase words that make a paragraph a sentence of argument. */
const VERB =
  /^(?:is|are|was|were|be|has|have|had|will|would|can|could|may|might|must|should|shall|did|does|do|let|lets|made|makes|said|says|say|shows|showed|found|finds|argues|argued|warned|warns|proved|proves|permits|cost|costs|depends|posted|claims|claimed|means|meant|leads|led|causes|caused|became|becomes|remains|remained|seems|seemed|takes|took|gives|gave|need|needs|\p{Ll}+(?:ed|es))$/u;

/** A sentence: it ends like one and has a lowercase verb-like word. */
function isSentence(t: string): boolean {
  if (!/[.!?]["”’)\]]*$/.test(t)) return false;
  return t.split(/\s+/).some((w) => VERB.test(w.replace(/[^\p{L}]/gu, '')));
}

/** Only a URL, maybe with the cutter's initials ("https://… // asw"). */
function bareUrl(t: string): boolean {
  const rest = t.replace(URL_G, ' ').replace(/\/\/\s*[\p{L}\-]{1,12}\s*$/u, ' ').replace(/[\s\p{P}]/gu, '');
  return rest.length === 0 && new RegExp(URL_G.source, 'i').test(t);
}

/** A numbered section heading: "1.6.2 Nuclear Weapons", "3. Indicators of …", "B. Democracy". */
const HEADING = /^(?:\d+(?:\.\d+)+\.?|\d{1,2}[.)]|[A-H][.)]|[IVX]{1,5}[.)])\s+\p{Lu}/u;

/** Most of these words are capitalized, as in a title. */
function titleLike(s: string, min = 0.6): boolean {
  const ws = s.split(/\s+/).filter((w) => /\p{L}/u.test(w) && w.replace(/\P{L}/gu, '').length > 3);
  if (ws.length === 0) return true;
  return ws.filter((w) => /^["“(]?\p{Lu}/u.test(w)).length / ws.length >= min;
}

/** A short numbered title ("1.6.2 Nuclear Weapons: The Forgotten Threat"). */
export function headingParagraph(text: string): boolean {
  const t = text.replace(/\s+/g, ' ').trim();
  return HEADING.test(t) && t.split(' ').length <= 14 && !t.includes(',') && !/[.!?]["”’]?$/.test(t) && titleLike(t.replace(/^\S+\s+/, ''));
}

/** Is this body paragraph (plain text) the card's own cite text: a bare
 *  URL, or matching the cite? With no cite, only a bare URL is. */
export function citeLikeParagraph(text: string, cite: CiteRef | string = ''): boolean {
  const t = text.replace(/\s+/g, ' ').trim();
  if (!t) return false;
  if (bareUrl(t)) return true;
  const ref = typeof cite === 'string' ? citeRef(cite) : cite;
  if (ref.words.size === 0 && ref.urls.length === 0) return false;
  if (t.length > 1500) return false;
  // (b) Most of its words are the cite's words: an author bio or the long
  // cite pasted again.
  const ws = contentWords(t);
  if (ws.length >= 3 && ref.words.size > 0) {
    const inCite = ws.filter((w) => ref.words.has(w)).length;
    if (inCite / ws.length >= 0.6) return true;
  }
  // (c) The cite's URL, or its author's surname with its year, in a
  // paragraph that is not a sentence.
  if (isSentence(t)) return false;
  const urls = (t.match(URL_G) ?? []).map(normUrl);
  if (urls.some((u) => ref.urls.some((c) => c === u || (c.length > 15 && (c.startsWith(u) || u.startsWith(c)))))) return true;
  if (ref.surnames.size > 0 && ref.years.size > 0) {
    const lower = new Set(contentWords(t));
    const named = [...ref.surnames].some((s) => lower.has(s));
    const dated = [...yearsOf(t)].some((y) => ref.years.has(y));
    if (named && dated) return true;
  }
  return false;
}

/** A section heading run into the first sentence ("1.6.2 Nuclear Weapons:
 *  The Forgotten Threat68 A nearly …"): the characters it takes, or 0.
 *  Only a title (no comma, mostly capitalized words); "2.5 billion people
 *  lack safe water, according to UNICEF12 The …" is evidence. Callers use
 *  it only after a cite paragraph was dropped. */
export function headingPrefix(text: string): number {
  const m = /^(\d+(?:\.\d+)+\.?\s+([^.!?,]{3,120}?\p{L}))(\d{1,3})\s+(?=\p{Lu})/u.exec(text);
  if (!m || !/^\p{Lu}/u.test(m[2]!) || !titleLike(m[2]!, 0.6)) return 0;
  return m[0].length;
}

export interface BodyPara {
  text: string;
  /** Any underlined, emphasized or highlighted text in it. */
  marked: boolean;
}

/** How many leading paragraphs are cite text to leave out: paragraphs of
 *  the card's own cite (and blank ones, and a numbered heading right after
 *  one) before the first marked one. None when that would leave out every
 *  paragraph, or when no paragraph is marked (nothing then shows where the
 *  evidence starts). */
export function leadingCiteParas(paras: readonly BodyPara[], cite: CiteRef | string, markedLater = false): number {
  if (!markedLater && !paras.some((p) => p.marked)) return 0;
  const ref = typeof cite === 'string' ? citeRef(cite) : cite;
  let n = 0;
  let dropped = false;
  while (n < paras.length && !paras[n]!.marked) {
    const t = paras[n]!.text;
    if (!t.trim()) n++;
    else if (citeLikeParagraph(t, ref)) {
      dropped = true;
      n++;
    } else if (dropped && headingParagraph(t)) n++;
    else break;
  }
  // Only blank paragraphs: nothing was cite.
  if (!dropped) return 0;
  // Everything is cite: a cut-off preview shows nothing rather than the
  // cite; a whole body is never emptied.
  if (n >= paras.length) return markedLater ? n : 0;
  return n;
}

/** Marker text ("==hl==", "<u>u</u>", "**<u>e</u>**"; card-preview.ts) as
 *  plain text, and whether it has any marks. */
function markerPara(p: string): BodyPara {
  const marked = /==|<u>/i.test(p);
  const text = p.replace(/==|\*\*|<\/?u>/gi, '').replace(/​/g, '');
  return { text, marked };
}

/**
 * A card library preview (marker text, paragraphs split by a blank line)
 * with the card's own cite text before the first marked text left out
 * (`cite`: the card's cite paragraph), and, after that, a section heading
 * run into the first unmarked paragraph cut off. `markedLater`: the card
 * has underlined or highlighted text somewhere.
 */
export function stripPreviewCite(preview: string, cite: string, markedLater = false): string {
  if (!preview) return preview;
  const paras = preview.split(/\n{2,}/);
  // A cut-off preview ("…") of a card the library knows is underlined or
  // highlighted: its marked text comes after what the preview shows.
  const n = leadingCiteParas(paras.map(markerPara), cite, markedLater && /…$/.test(preview.trimEnd()));
  const rest = paras.slice(n);
  const first = rest[0];
  if (n > 0 && first !== undefined && !markerPara(first).marked) {
    const cut = headingPrefix(first);
    if (cut > 0) rest[0] = first.slice(cut);
  }
  return rest.join('\n\n');
}

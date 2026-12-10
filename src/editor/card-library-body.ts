/**
 * Cite text that leaked into a card's body: near-exact copies of the card's
 * own cite pasted as the first paragraphs, or a bare URL. Only those are
 * left out, and only BEFORE the first underlined or highlighted text:
 *
 *   Insert (and the preview) leave out
 *     (a) a paragraph that is only a URL, maybe with the cutter's initials;
 *     (b) a paragraph with the cite's own URL whose words are (80% or more)
 *         the cite's words.
 *   The preview (display only) also hides
 *     (c) a paragraph whose words are (80% or more) the cite's words and
 *         that names the cite's author and one of its four-digit years.
 *
 * Nothing else: a lead that restates the title, a heading, a sentence that
 * names the author is evidence and is kept. No DOM here (shared by the
 * renderer and the desktop card library).
 */

const URL_G = /\bhttps?:\/\/[^\s)\]>"”]+|\bwww\.[^\s)\]>"”]+\.[^\s)\]>"”]+/gi;
/** Words too common to tell a cite copy from evidence. */
const STOP = new Set(
  'the and for with from that this these those are was were has have had not but its their his her our who whom which what when where why how into onto upon over under about after before between than then also such more most other some any all can could would should will may might must been being did does done per via one two three new'.split(
    ' ',
  ),
);
const MONTHS = new Set('january february march april may june july august september october november december jan feb mar apr jun jul aug sep sept oct nov dec'.split(' '));

/** Text scanned (a cite or a leaked cite paragraph is far shorter). */
const MAX_SCAN_CHARS = 4000;
/** Share of a paragraph's words that must be the cite's words. */
const COPY_SHARE = 0.8;

/** What a paragraph is compared with: the card's own cite. */
export interface CiteRef {
  /** Its content words, lowercased. */
  words: Set<string>;
  /** Its URLs, normalized. */
  urls: string[];
  /** The surnames of its short cite ("Ruff", "Robock"), lowercased. */
  surnames: Set<string>;
  /** Its four-digit years ("2025"). */
  years: Set<string>;
}

function normUrl(u: string): string {
  return u
    .toLowerCase()
    .replace(/^https?:\/\/(?:www\.)?|^www\./, '')
    .replace(/[.,;:'"’”)\]]+$/, '')
    .replace(/\/+$/, '');
}

function urlsOf(text: string): string[] {
  return (text.slice(0, MAX_SCAN_CHARS).match(URL_G) ?? []).map(normUrl).filter((u) => u.length > 4);
}

function contentWords(text: string): string[] {
  return (text.slice(0, MAX_SCAN_CHARS).replace(URL_G, ' ').toLowerCase().match(/\p{L}[\p{L}'’\-]{0,40}\p{L}/gu) ?? [])
    .map((w) => w.replace(/['’]s$/, ''))
    .filter((w) => w.length >= 3 && !STOP.has(w));
}

function fourDigitYears(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.slice(0, MAX_SCAN_CHARS).replace(URL_G, ' ').matchAll(/(?<![\d.])(?:19|20)\d{2}(?![\d.])/g)) out.add(m[0]);
  return out;
}

/** The card's cite (its cite paragraph's text) to compare paragraphs with. */
export function citeRef(cite: string): CiteRef {
  const c = cite.slice(0, MAX_SCAN_CHARS);
  // The short cite: the capitalized words before the first number
  // ("Robock and Toon 10", "Ruff ’25").
  const surnames = new Set<string>();
  const lead = /^[^\d[(]{0,80}?(?=['’‘]?\s?\d)/u.exec(c.replace(/^\W+/, ''))?.[0] ?? '';
  for (const w of lead.match(/\p{Lu}[\p{L}'’\-]{1,40}/gu) ?? []) {
    const l = w.toLowerCase().replace(/['’]s$/, '');
    if (l.length >= 3 && !STOP.has(l) && !MONTHS.has(l)) surnames.add(l);
  }
  return { words: new Set(contentWords(c)), urls: urlsOf(c), surnames, years: fourDigitYears(c) };
}

/** Only a URL, maybe with the cutter's initials ("https://… // asw"). */
function bareUrl(t: string): boolean {
  if (!new RegExp(URL_G.source, 'i').test(t)) return false;
  const rest = t.replace(URL_G, ' ').replace(/\/\/\s*[\p{L}\-]{1,12}\s*$/u, ' ').replace(/[\s\p{P}]/gu, '');
  return rest.length === 0;
}

/** 80% or more of the paragraph's (three or more) words are the cite's. */
function mostlyCiteWords(t: string, ref: CiteRef): boolean {
  const ws = contentWords(t);
  if (ws.length < 3 || ref.words.size === 0) return false;
  return ws.filter((w) => ref.words.has(w)).length / ws.length >= COPY_SHARE;
}

function sameUrl(a: string, b: string): boolean {
  return a === b || (b.length > 15 && (a.startsWith(b) || b.startsWith(a)));
}

function asRef(cite: CiteRef | string): CiteRef {
  return typeof cite === 'string' ? citeRef(cite) : cite;
}

/** Insert leaves this body paragraph out: a bare URL, or a copy of the
 *  card's cite that carries the cite's own URL. */
export function citeLikeParagraph(text: string, cite: CiteRef | string = ''): boolean {
  const t = text.replace(/\s+/g, ' ').trim();
  if (!t || t.length > MAX_SCAN_CHARS) return false;
  if (bareUrl(t)) return true;
  const ref = asRef(cite);
  if (ref.urls.length === 0) return false;
  const urls = urlsOf(t);
  if (!urls.some((u) => ref.urls.some((c) => sameUrl(u, c)))) return false;
  return mostlyCiteWords(t, ref);
}

/** The preview hides this body paragraph: what Insert leaves out, or a copy
 *  of the cite's words naming its author and one of its four-digit years. */
export function previewHidesParagraph(text: string, cite: CiteRef | string = ''): boolean {
  const ref = asRef(cite);
  if (citeLikeParagraph(text, ref)) return true;
  const t = text.replace(/\s+/g, ' ').trim();
  if (!t || t.length > MAX_SCAN_CHARS || ref.surnames.size === 0 || ref.years.size === 0) return false;
  if (!mostlyCiteWords(t, ref)) return false;
  const words = new Set(contentWords(t));
  if (![...ref.surnames].some((s) => words.has(s))) return false;
  return [...fourDigitYears(t)].some((y) => ref.years.has(y));
}

export interface BodyPara {
  text: string;
  /** Any underlined, emphasized or highlighted text in it. */
  marked: boolean;
}

/** How many leading paragraphs to leave out: cite copies (and blank
 *  paragraphs among them) before the first marked one. None when that
 *  would leave out every paragraph, or when no paragraph is marked. */
export function leadingCiteParas(paras: readonly BodyPara[], cite: CiteRef | string, markedLater = false, preview = false): number {
  if (!markedLater && !paras.some((p) => p.marked)) return 0;
  const ref = asRef(cite);
  const drops = preview ? previewHidesParagraph : citeLikeParagraph;
  let n = 0;
  let last = 0;
  while (n < paras.length && !paras[n]!.marked) {
    const t = paras[n]!.text;
    if (!t.trim()) n++;
    else if (drops(t, ref)) last = ++n;
    else break;
  }
  // Only blanks: nothing. (Blanks after the last copy go with it.)
  if (last === 0) return 0;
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
 * with copies of the card's cite (`cite`: its cite paragraph) before the
 * first marked text hidden. `markedLater`: the card has underlined or
 * highlighted text somewhere.
 */
export function stripPreviewCite(preview: string, cite: string, markedLater = false): string {
  if (!preview) return preview;
  const paras = preview.split(/\n{2,}/);
  // A cut-off preview ("…") of a card the library knows is underlined or
  // highlighted: its marked text comes after what the preview shows.
  const n = leadingCiteParas(paras.map(markerPara), cite, markedLater && /…$/.test(preview.trimEnd()), true);
  return paras.slice(n).join('\n\n');
}

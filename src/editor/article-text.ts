/**
 * Card from URL / text: plain-text cleanup. Pure string work, no DOM and
 * no model: whitespace, broken quote characters, footnote markers, line-end
 * hyphenation, and (for text pasted from a PDF) joining hard-wrapped lines,
 * dropping page numbers and running headers.
 *
 * The text a debater quotes must stay the author's words, so every rule
 * here is conservative: it fixes transport damage, never wording.
 */

/** Mojibake left by UTF-8 read as Windows-1252, and odd quote forms. */
const QUOTE_FIXES: Array<[RegExp, string]> = [
  [/â€™/g, '’'],
  [/â€˜/g, '‘'],
  [/â€œ/g, '“'],
  [/â€\u009d|â€”/g, '”'],
  [/â€“/g, '–'],
  [/â€”/g, '—'],
  [/â€¦/g, '…'],
  [/Â(?=[  ])/g, ''],
  // TeX-style and prime quotes from PDFs.
  [/``/g, '“'],
  [/''(?=\s|$|[.,;:!?)])/g, '”'],
  [/[″＂]/g, '"'],
  [/[′‛]/g, '’'],
];

/** Repair quote mojibake; leave straight vs curly quotes as the source had them. */
export function fixQuotes(s: string): string {
  let out = s;
  for (const [re, to] of QUOTE_FIXES) out = out.replace(re, to);
  return out;
}

/** Collapse whitespace runs (NBSP, tabs, zero-widths) to one space; trim. */
export function fixWhitespace(s: string): string {
  return s
    .replace(/[­​‌‍⁠﻿]/g, '')
    .replace(/[\s  -   　]+/g, ' ')
    .replace(/\s+([,.;:!?])(?=\s|$)/g, '$1')
    .trim();
}

/**
 * Strip footnote markers that are plainly markers: bracketed numbers
 * ("[12]", "[citation needed]") and a 1–3 digit run glued to sentence
 * punctuation after a word ("growth.12 The" → "growth. The"). A number
 * after a digit ("3.5") or followed by lower-case text is left alone.
 */
export function stripFootnoteMarkers(s: string): string {
  return s
    .replace(/\s?\[(?:\d{1,3}(?:[,–-]\s?\d{1,3})*|citation needed|note \d{1,3})\]/gi, '')
    .replace(/(\p{Ll}[.,;:!?]["”’']?)\d{1,3}(?=\s+[\p{Lu}“"‘']|$)/gu, '$1')
    .replace(/(\p{Ll}["”’'])\d{1,3}(?=\s+[\p{Lu}“"‘']|$)/gu, '$1')
    .replace(/[*†‡§]+(?=\s|$)/g, (m, off: number, str: string) => (off > 0 && /[.,;:!?"”’]/.test(str[off - 1]!) ? '' : m));
}

/** Prefixes whose line-end hyphen is a real compound hyphen ("self-\ninterest"). */
const KEEP_HYPHEN = new Set([
  'self', 'well', 'non', 'anti', 'pre', 'post', 'multi', 'cross', 'long', 'short', 'high', 'low',
  'co', 'ex', 'full', 'half', 'all', 'semi', 'quasi', 'mid', 'pro', 'neo', 'counter', 'state',
  'so', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety', 'large', 'small',
  'world', 'great', 'cold', 'nuclear', 'first', 'second', 'third', 'one', 'two', 'three', 'four',
]);

/** Join two line fragments, removing a line-end hyphen that splits a word ("eco-" + "nomy"). */
export function joinWrapped(left: string, right: string): string {
  const l = left.replace(/\s+$/, '');
  const r = right.replace(/^\s+/, '');
  if (!l) return r;
  if (!r) return l;
  const m = /(\p{L}+)[-­‐]$/u.exec(l);
  if (m && /^\p{Ll}/u.test(r)) {
    const word = m[1]!;
    if (/^\p{Ll}/u.test(word) || word.length > 1) {
      if (KEEP_HYPHEN.has(word.toLowerCase())) return l.replace(/[­‐]$/, '-') + r;
      return l.slice(0, -1) + r;
    }
  }
  return `${l} ${r}`;
}

/** One paragraph's text, cleaned. */
export function cleanParagraph(s: string): string {
  return fixWhitespace(stripFootnoteMarkers(fixQuotes(s.replace(/­/g, ''))));
}

/** Lines that are only a page number ("12", "Page 3", "- 4 -", "3 of 20"). */
const PAGE_NUMBER_RE = /^\s*(?:[-–—]\s*)?(?:page\s+)?\d{1,4}(?:\s*(?:of|\/)\s*\d{1,4})?(?:\s*[-–—])?\s*$/i;

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

/** Key a line for repeat detection: case-folded, digits collapsed. */
function repeatKey(line: string): string {
  return line.trim().toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ');
}

/**
 * Plain text (typed, or pasted from a PDF / web page) → clean paragraphs.
 *
 *   - page-number lines and lines repeated 3+ times (running headers and
 *     footers, digits ignored so "Page 3 of 9" style lines match) go;
 *   - blank lines always separate paragraphs;
 *   - inside a block, hard-wrapped lines are joined (hyphenated words
 *     re-joined) unless the text is soft-wrapped (long lines, one per
 *     paragraph) or a line ends a sentence well short of the wrap width.
 */
export function cleanPastedText(text: string): string[] {
  const raw = text.replace(/\r\n?/g, '\n').replace(/\f/g, '\n\n').split('\n');
  const counts = new Map<string, number>();
  for (const line of raw) {
    const t = line.trim();
    if (t.length > 0 && t.length < 100) counts.set(repeatKey(t), (counts.get(repeatKey(t)) ?? 0) + 1);
  }
  // Page furniture becomes one PAGE marker per run: a page break ends the
  // paragraph only when the text before it ends a sentence; mid-sentence
  // (or mid-word, "com-" / "mitments") the text joins across it.
  const PAGE = '\u0000page';
  const lines: string[] = [];
  for (const line of raw) {
    const t = line.trim();
    const furniture = !!t && (PAGE_NUMBER_RE.test(t) || (t.length < 100 && (counts.get(repeatKey(t)) ?? 0) >= 3 && raw.length >= 12));
    if (furniture) {
      if (lines[lines.length - 1] !== PAGE) lines.push(PAGE);
      continue;
    }
    lines.push(t ? line.replace(/\s+$/, '') : '');
  }

  const nonEmpty = lines.filter((l) => l.trim() && l !== PAGE).map((l) => l.trim().length);
  const wrapWidth = median(nonEmpty.filter((n) => n >= 25));
  // Long lines = the source wrapped nothing; each line is a paragraph.
  const softWrapped = wrapWidth === 0 || wrapWidth > 140;

  const paras: string[] = [];
  let cur = '';
  let prevLine = '';
  const flush = (): void => {
    const p = cleanParagraph(cur);
    if (p) paras.push(p);
    cur = '';
  };
  for (const line of lines) {
    if (line === PAGE) {
      if (/[.!?"”’)]$/.test(cur)) {
        flush();
        prevLine = '';
      }
      continue;
    }
    const t = line.trim();
    if (!t) {
      flush();
      prevLine = '';
      continue;
    }
    if (!cur) {
      cur = t;
      prevLine = line;
      continue;
    }
    const prevT = prevLine.trim();
    const endsSentence = /[.!?:"”’)]$/.test(prevT);
    const shortLine = prevT.length < wrapWidth * 0.7;
    // A line well under half the wrap width ends a block even without a
    // full stop: a title, byline or date line above the body.
    const veryShort = prevT.length < wrapWidth * 0.5;
    const indented = /^(?:\t| {2,})\S/.test(line) && !/^(?:\t| {2,})/.test(prevLine);
    const bullet = /^\s*(?:[•●▪◦‣-]|\d{1,2}[.)])\s+/.test(line);
    if (softWrapped || (endsSentence && shortLine) || veryShort || indented || bullet) {
      flush();
      cur = t;
    } else {
      cur = joinWrapped(cur, t);
    }
    prevLine = line;
  }
  flush();
  return paras;
}

/** A figure caption paragraph: "Figure 3: …", "Fig. 2. …", "Chart 1 — …". */
const CAPTION_RE = /^(?:Figure|Fig\.|Chart|Graph|Exhibit)\s+(\d{1,3}[A-Za-z]?)(?:\s*[.:|—–-]\s*|\s+(?=\p{Lu}))/u;

/**
 * Figure captions (text pasted from a page or a PDF, where the figure
 * itself is already gone) become the team guide's note,
 * "<<Figure N Omitted>>", keeping the source's own number. One paragraph
 * in, one out, so paragraph indices stay valid; anything that is not a
 * short caption is returned unchanged.
 */
export function omitFigureCaption(p: string): string {
  const m = CAPTION_RE.exec(p.trim());
  if (!m || p.length > 400) return p;
  return `<<Figure ${m[1]!} Omitted>>`;
}

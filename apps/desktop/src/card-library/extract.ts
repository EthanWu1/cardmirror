/**
 * Word bytes -> library cards, with no DOM. The same Word importer the app
 * uses to open a .docx (fromDocx) and Scout's card walk (extractDoc), so a
 * card here is exactly the card the user would see opening the file.
 *
 * A library card keeps only what search and ranking need (tag, cite, a
 * short preview, the body's dedupe hash, its size and how much of it is
 * underlined or highlighted). The body itself with its marks stays in the
 * source file: Insert re-reads it (`cardJsonAt`) by its place in the file.
 */

import type { Node as PMNode } from 'prosemirror-model';
import { fromDocx } from '../../../../src/import/index.js';
import { assertSafeDocxSize, extractDoc, placeableCard } from '../../../../src/editor/caselist/scout-cards.js';
import { cardExtras, type CardExtras } from './enrich.js';
import { cleanTag } from './tag-clean.js';
import { stripLeakedCite } from '../../../../src/editor/card-library-cite.js';

export interface ExtractedCard {
  /** Place among the document's cards (0 = first). */
  idx: number;
  tag: string;
  /** The first cite paragraph, whole ('' when the card has none). */
  cite: string;
  /** "Smith 19": the cite's bolded author-date part, or a guess. */
  shortCite: string;
  /** The body's first characters, plain text. */
  preview: string;
  /** Two 32-bit hashes of the body's normalized text (dedupe key). */
  hashHi: number;
  hashLo: number;
  /** Body words. */
  words: number;
  tagWords: number;
  /** Body characters that are underlined, highlighted or emphasized. */
  marked: number;
  /** The cite is a full one with a 4-digit year. */
  fullCite: boolean;
  /** Quality score, cite fields, near-copy key and signature (enrich.ts). */
  extras?: CardExtras;
  /** Library packs only: the card's own season and source label (a Word
   *  file's cards take both from their source). */
  season?: number;
  source?: string;
}

/** A card asked for by export: its place in the file and body hash. */
export interface ExportWant {
  idx: number;
  hashHi: number;
  hashLo: number;
}

export interface ExportedCard {
  card: ExtractedCard;
  json: unknown;
}

const PREVIEW_CHARS = 320;
const MARK_NAMES = new Set(['underline_mark', 'underline_direct', 'emphasis_mark', 'highlight']);

/** Lowercase letters and digits only, single spaces: the same card cut by
 *  two teams with different highlighting or spacing hashes the same. */
export function normalizeBody(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** FNV-1a and a second multiplicative hash over UTF-16 units. */
export function bodyHash(norm: string): { hi: number; lo: number } {
  let a = 0x811c9dc5;
  let b = 0x9e3779b1;
  for (let i = 0; i < norm.length; i++) {
    const c = norm.charCodeAt(i);
    a ^= c;
    a = Math.imul(a, 0x01000193);
    b = Math.imul(b ^ c, 0x85ebca6b);
    b ^= b >>> 13;
  }
  b = Math.imul(b ^ (b >>> 16), 0xc2b2ae35);
  return { hi: a >>> 0, lo: (b ^ (b >>> 16)) >>> 0 };
}

const countWords = (s: string): number => {
  const t = s.trim();
  return t ? t.split(/\s+/).length : 0;
};

const YEAR4 = /\b(?:19|20)\d{2}\b/;

/** The cite's short form: its cite-marked (bolded) part, else "Name YY". */
export function shortCiteOf(citePara: PMNode | null, cite: string): string {
  let marked = '';
  citePara?.descendants((n) => {
    if (n.isText && n.marks.some((m) => m.type.name === 'cite_mark')) marked += n.text ?? '';
    return true;
  });
  marked = marked.replace(/\s+/g, ' ').trim();
  if (marked) return marked.slice(0, 80);
  const m = /^\s*([\p{Lu}][\p{L}'’.-]*(?:\s+(?:and|&)\s+[\p{Lu}][\p{L}'’.-]*|\s+et\s+al\.?)?)\s*,?\s*['’]?(\d{4}|\d{2})\b/u.exec(cite);
  return m ? `${m[1]} ${m[2]}` : '';
}

/** Marker characters a card's own text must not form: a zero-width space
 *  splits "==", "**", "<u>" and "</u>" so text never reads as a mark. */
const escapeMarkers = (s: string): string =>
  s.replace(/=(?==)/g, '=​').replace(/\*(?=\*)/g, '*​').replace(/<(\/?u>)/gi, '<​$1');

/**
 * The start of a card's body with its marks, in the marker text the Cards
 * tab preview reads (card-preview.ts): ==highlight==, <u>underline</u>,
 * **<u>emphasis</u>**, a blank line between paragraphs. At most `max`
 * characters of text.
 */
export function markedPreview(card: PMNode, max = PREVIEW_CHARS): string {
  let left = max;
  const paras: string[] = [];
  // Cite text pasted into the body's first paragraphs is not previewed.
  let shown = card;
  try {
    shown = stripLeakedCite(card, true);
  } catch {
    shown = card;
  }
  shown.forEach((child) => {
    if (child.type.name !== 'card_body' || left <= 0) return;
    let out = '';
    child.descendants((n) => {
      if (!n.isText || left <= 0) return left > 0;
      let text = (n.text ?? '').replace(/\s+/g, ' ');
      if (text.length > left) text = `${text.slice(0, left - 1)}…`;
      left -= text.length;
      const names = new Set(n.marks.map((m) => m.type.name));
      const lead = /^\s*/.exec(text)![0];
      const trail = /\s*$/.exec(text)![0];
      let core = escapeMarkers(text.trim());
      if (core) {
        if (names.has('emphasis_mark')) core = `**<u>${core}</u>**`;
        else if (names.has('underline_mark') || names.has('underline_direct')) core = `<u>${core}</u>`;
        if (names.has('highlight')) core = `==${core}==`;
      }
      out += lead + core + trail;
      return true;
    });
    if (out.trim()) paras.push(out.trim());
  });
  return paras.join('\n\n');
}

/** Is `cite` a full cite (more than the short form) with a 4-digit year? */
export function isFullCite(cite: string, shortCite: string): boolean {
  return cite.length >= shortCite.length + 25 && YEAR4.test(cite);
}

/** Every card of an imported document, as library cards. */
export function libraryCardsOf(doc: PMNode): ExtractedCard[] {
  const out: ExtractedCard[] = [];
  extractDoc(doc).cards.forEach((c, idx) => {
    if (!c.body) return;
    let citePara = null as PMNode | null;
    let marked = 0;
    c.node.forEach((child) => {
      if (child.type.name === 'cite_paragraph' && !citePara) citePara = child;
      if (child.type.name !== 'card_body') return;
      child.descendants((n) => {
        if (!n.isText) return true;
        // Underlined text counts once and highlighted text once more, so of
        // two equally underlined copies the highlighted one wins.
        const len = n.text?.length ?? 0;
        if (n.marks.some((m) => MARK_NAMES.has(m.type.name) && m.type.name !== 'highlight')) marked += len;
        if (n.marks.some((m) => m.type.name === 'highlight')) marked += len;
        return true;
      });
    });
    const cite = c.cite.replace(/\s+/g, ' ').trim();
    const shortCite = shortCiteOf(citePara, cite);
    const { hi, lo } = bodyHash(normalizeBody(c.body));
    out.push({
      idx,
      tag: c.tag,
      cite,
      shortCite,
      preview: markedPreview(c.node) || (c.body.length > PREVIEW_CHARS ? `${c.body.slice(0, PREVIEW_CHARS - 1)}…` : c.body),
      hashHi: hi,
      hashLo: lo,
      words: countWords(c.body),
      tagWords: countWords(c.tag),
      marked,
      fullCite: isFullCite(cite, shortCite),
      extras: cardExtras(c.node, c.tag, cite, shortCite, c.body),
    });
  });
  return out;
}

/** Word bytes -> library cards (zip-bomb checked first). */
export async function extractLibraryCards(bytes: Uint8Array): Promise<ExtractedCard[]> {
  assertSafeDocxSize(bytes);
  return libraryCardsOf(await fromDocx(bytes));
}

/** Library pack export: the asked-for cards of one Word file, each as a
 *  library card plus its placeable ProseMirror JSON. Each is found by its
 *  place, or (the file changed since it was read) by its body hash; null
 *  when it is gone. One parse per file, however many cards. */
export async function exportCardsAt(bytes: Uint8Array, want: ExportWant[]): Promise<Array<ExportedCard | null>> {
  assertSafeDocxSize(bytes);
  const doc = await fromDocx(bytes);
  const nodes = extractDoc(doc).cards;
  const lib = libraryCardsOf(doc);
  const byIdx = new Map(lib.map((c) => [c.idx, c]));
  return want.map((w) => {
    let c = byIdx.get(w.idx);
    if (!c || c.hashHi !== w.hashHi >>> 0 || c.hashLo !== w.hashLo >>> 0) {
      c = lib.find((x) => x.hashHi === w.hashHi >>> 0 && x.hashLo === w.hashLo >>> 0);
    }
    const node = c ? nodes[c.idx] : undefined;
    return c && node ? { card: c, json: placeableCard(node.node).toJSON() } : null;
  });
}

/** The card at `idx` (or, if the file changed, the first card with this
 *  tag) as placeable ProseMirror JSON: tag, cite and body with every mark,
 *  fresh heading ids, no comment marks. Null when it is not there. */
export async function cardJsonAt(bytes: Uint8Array, idx: number, tag: string): Promise<unknown> {
  assertSafeDocxSize(bytes);
  const cards = extractDoc(await fromDocx(bytes)).cards;
  // The tag as stored, or as the library shows it cleaned (tag-clean.ts).
  const same = (t: string): boolean => t === tag || cleanTag(t) === tag;
  let card = cards[idx];
  if (!card || (tag && !same(card.tag))) card = cards.find((c) => same(c.tag)) ?? (tag ? undefined : card);
  return card ? placeableCard(card.node).toJSON() : null;
}

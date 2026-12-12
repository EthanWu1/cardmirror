/**
 * Word bytes -> library cards, with no DOM. The same Word importer the app
 * uses to open a .docx (fromDocx), so a card here is exactly the card the
 * user would see opening the file.
 *
 * A library card keeps only what search and ranking need (tag, cite, a
 * short styled preview, the body's dedupe hash, its size and how much of it
 * is underlined or highlighted). The body itself stays in the source file:
 * Insert reads it again (`cardJsonAt`) by its place in the file.
 */

import type { Node as PMNode } from 'prosemirror-model';
import { fromDocx } from '../../../../src/import/index.js';
import { assertSafeDocxSize, docCards, placeableCard } from '../../../../src/editor/doc-cards.js';
import {
  PREVIEW_EMPHASIS,
  PREVIEW_HIGHLIGHT,
  PREVIEW_PARAGRAPH,
  PREVIEW_UNDERLINE,
  type CardLibraryPreview,
} from '../../../../src/editor/card-library-protocol.js';

export interface ExtractedCard {
  /** Place among the document's cards (0 = first). */
  idx: number;
  tag: string;
  /** The first cite paragraph, whole ('' when the card has none). */
  cite: string;
  /** "Smith 24": the cite's bolded part, or a guess. */
  shortCite: string;
  preview: CardLibraryPreview;
  /** The body's normalized-text hash (dedupe key), 16 hex digits. */
  hash: string;
  /** Body words. */
  words: number;
  /** Body characters that are underlined or emphasized, plus those highlighted. */
  marked: number;
  highlighted: boolean;
  /** The cite is longer than its short form and has a 4-digit year. */
  fullCite: boolean;
}

/** Characters of body text kept for the preview. */
export const PREVIEW_CHARS = 320;
const UNDERLINES = new Set(['underline_mark', 'underline_direct', 'emphasis_mark']);

/** Lowercase letters and digits only, single spaces: the same card saved
 *  twice with different highlighting or spacing hashes the same. */
export function normalizeBody(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** FNV-1a and a second multiplicative hash over UTF-16 units, as 16 hex digits. */
export function bodyHash(norm: string): string {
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
  const hex = (n: number): string => (n >>> 0).toString(16).padStart(8, '0');
  return hex(a) + hex(b ^ (b >>> 16));
}

const countWords = (s: string): number => {
  const t = s.trim();
  return t ? t.split(/\s+/).length : 0;
};

const YEAR4 = /\b(?:19|20)\d{2}\b/;

/** The cite's short form: its Cite-marked (bold) part, else "Name YY". */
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

/** Is `cite` a full cite (more than the short form) with a 4-digit year? */
export function isFullCite(cite: string, shortCite: string): boolean {
  return cite.length >= shortCite.length + 25 && YEAR4.test(cite);
}

/** The start of a card's body as styled runs (see CardLibraryPreview), at
 *  most `max` characters of text. */
export function previewRuns(card: PMNode, max = PREVIEW_CHARS): CardLibraryPreview {
  let left = max;
  const out: CardLibraryPreview = [];
  card.forEach((child) => {
    if (child.type.name !== 'card_body' || left <= 0 || !child.textContent.trim()) return;
    if (out.length > 0) out.push(['', PREVIEW_PARAGRAPH]);
    child.descendants((n) => {
      if (!n.isText || left <= 0) return left > 0;
      let text = (n.text ?? '').replace(/\s+/g, ' ');
      if (!text) return true;
      if (text.length > left) text = `${text.slice(0, Math.max(0, left - 1))}…`;
      left -= text.length;
      let flags = 0;
      for (const m of n.marks) {
        if (m.type.name === 'emphasis_mark') flags |= PREVIEW_EMPHASIS | PREVIEW_UNDERLINE;
        else if (UNDERLINES.has(m.type.name)) flags |= PREVIEW_UNDERLINE;
        else if (m.type.name === 'highlight') flags |= PREVIEW_HIGHLIGHT;
      }
      const last = out[out.length - 1];
      if (last && last[1] === flags) last[0] += text;
      else out.push([text, flags]);
      return true;
    });
  });
  return out;
}

/** Every card of an imported document, as library cards. Cards with no
 *  body text are left out. */
export function libraryCardsOf(doc: PMNode): ExtractedCard[] {
  const out: ExtractedCard[] = [];
  docCards(doc).forEach((c, idx) => {
    if (!c.body) return;
    let citePara = null as PMNode | null;
    let marked = 0;
    let highlighted = false;
    c.node.forEach((child) => {
      if (child.type.name === 'cite_paragraph' && !citePara) citePara = child;
      if (child.type.name !== 'card_body') return;
      child.descendants((n) => {
        if (!n.isText) return true;
        // Underlined text counts once and highlighted text once more, so of
        // two equally underlined copies the highlighted one wins.
        const len = n.text?.length ?? 0;
        if (n.marks.some((m) => UNDERLINES.has(m.type.name))) marked += len;
        if (n.marks.some((m) => m.type.name === 'highlight')) {
          marked += len;
          highlighted = true;
        }
        return true;
      });
    });
    const cite = c.cite.replace(/\s+/g, ' ').trim();
    const shortCite = shortCiteOf(citePara, cite);
    out.push({
      idx,
      tag: c.tag,
      cite,
      shortCite,
      preview: previewRuns(c.node),
      hash: bodyHash(normalizeBody(c.body)),
      words: countWords(c.body),
      marked,
      highlighted,
      fullCite: isFullCite(cite, shortCite),
    });
  });
  return out;
}

/** Word bytes -> library cards (zip-bomb checked first). */
export async function extractLibraryCards(bytes: Uint8Array): Promise<ExtractedCard[]> {
  assertSafeDocxSize(bytes);
  return libraryCardsOf(await fromDocx(bytes));
}

/** The card at `idx` (or, when the file changed since it was read, the
 *  first card with this tag) as placeable ProseMirror JSON: tag, cite and
 *  body with every mark, fresh heading ids, no comment marks. Null when it
 *  is not there any more. */
export async function cardJsonAt(bytes: Uint8Array, idx: number, tag: string): Promise<unknown> {
  assertSafeDocxSize(bytes);
  const cards = docCards(await fromDocx(bytes));
  let card = cards[idx];
  if (!card || (tag && card.tag !== tag)) card = cards.find((c) => c.tag === tag);
  return card ? placeableCard(card.node).toJSON() : null;
}

/** Several cards of one Word file at once (export reads each file once):
 *  the same lookup as `cardJsonAt`, per wanted card, null when gone. */
export async function cardsJsonAt(bytes: Uint8Array, want: ReadonlyArray<{ idx: number; tag: string }>): Promise<unknown[]> {
  assertSafeDocxSize(bytes);
  const cards = docCards(await fromDocx(bytes));
  return want.map(({ idx, tag }) => {
    let card = cards[idx];
    if (!card || (tag && card.tag !== tag)) card = cards.find((c) => c.tag === tag);
    return card ? placeableCard(card.node).toJSON() : null;
  });
}

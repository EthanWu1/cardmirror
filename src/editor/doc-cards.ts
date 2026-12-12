/**
 * The cards of an imported Word document, with no DOM: tag, cite and body
 * text of every `card` node, in document order, plus the helpers the card
 * library needs to read a document someone else wrote safely and to hand
 * one of its cards to the editor.
 *
 * Pure (schema and fflate only), so the desktop card library service can
 * bundle it without the editor.
 */

import type { Node as PMNode, Mark } from 'prosemirror-model';
import { unzipSync } from 'fflate';
import { newHeadingId } from '../schema/ids.js';

/** A Word file may unzip to at most this many bytes. */
export const MAX_DOCX_UNZIPPED_BYTES = 200 * 1024 * 1024;
/** ...and hold at most this many parts. */
export const MAX_DOCX_ENTRIES = 5000;

/** Throws before parsing when a .docx would unzip too large (a zip bomb).
 *  Reads only the zip's file list: the filter declines every entry, so
 *  nothing is inflated. */
export function assertSafeDocxSize(bytes: Uint8Array | ArrayBuffer): void {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let total = 0;
  let count = 0;
  unzipSync(u8, {
    filter: (f) => {
      total += f.originalSize;
      count += 1;
      return false;
    },
  });
  if (total > MAX_DOCX_UNZIPPED_BYTES || count > MAX_DOCX_ENTRIES) {
    throw new Error('Document too large to read safely');
  }
}

export interface DocCard {
  /** The card node, as imported (`placeableCard` gives it fresh ids). */
  node: PMNode;
  tag: string;
  /** The first cite paragraph, whole ('' when the card has none). */
  cite: string;
  /** Body text, whitespace collapsed. */
  body: string;
}

/**
 * A line that is only a reading or timing note: "Marked", "Card ends
 * here", "Timer 3:00", "2:30 left". Such lines are left out of a card
 * placed from the library.
 */
export function isNoiseLine(s: string): boolean {
  // Noise notes are short; a long line is never one, and capping the
  // length keeps the trim regex below linear on hostile document text.
  if (s.length > 80) return false;
  const t = s
    .replace(/[\s ]+/g, ' ')
    .replace(/^[\s[(*<-]+|[\s\])*>.!:;-]+$/g, '')
    .trim()
    .toLowerCase();
  if (!t) return true;
  return (
    /^(?:marked|mark(?:ed)? (?:here|at|card|it)|marked here|card ends? here|cards? ends?|end(?: of)? (?:the )?card|ends? here|stopped (?:reading )?here|read to here|cut here|they (?:stopped|marked) here)$/.test(t) ||
    /^(?:timer|prep(?: time)?|speech time|time left)\s*[:=-]?\s*(?:\d{1,2}:\d{2}|\d+\s*(?:s|secs?|seconds?|mins?|minutes?))?(?:\s*(?:left|remaining|used))?$/.test(t) ||
    /^time\s*[:=-]\s*\d/.test(t) ||
    /^\d{1,2}:\d{2}\b(?:\s*(?:left|remaining|min(?:utes?)?|prep))?$/.test(t)
  );
}

/** Every card in an imported document, in order. */
export function docCards(doc: PMNode): DocCard[] {
  const cards: DocCard[] = [];
  doc.forEach((node) => {
    if (node.type.name !== 'card') return;
    let cite = '';
    const body: string[] = [];
    node.forEach((child) => {
      if (child.type.name === 'cite_paragraph' && !cite) cite = child.textContent.trim();
      else if (child.type.name === 'card_body') body.push(child.textContent);
    });
    cards.push({
      node,
      tag: node.firstChild?.textContent.replace(/\s+/g, ' ').trim() ?? '',
      cite,
      body: body.join(' ').replace(/\s+/g, ' ').trim(),
    });
  });
  return cards;
}

/** A card ready to place in another document: fresh heading ids, no
 *  comment marks (their threads stay in the source file), and no lines
 *  that are only reading notes ("Marked", "Card ends here"). */
export function placeableCard(card: PMNode): PMNode {
  const strip = (marks: readonly Mark[]): readonly Mark[] => marks.filter((m) => m.type.name !== 'comment_range');
  const clean = (node: PMNode): PMNode => {
    if (node.isText) return node.mark(strip(node.marks));
    const kids: PMNode[] = [];
    node.forEach((k) => kids.push(clean(k)));
    const attrs = 'id' in node.attrs ? { ...node.attrs, id: newHeadingId() } : node.attrs;
    return node.type.create(attrs, kids, strip(node.marks));
  };
  const kids: PMNode[] = [];
  card.forEach((k, _off, i) => {
    // The tag always stays; a later plain line that is only a note goes.
    if (i > 0 && (k.type.name === 'card_body' || k.type.name === 'undertag') && k.textContent.trim() && isNoiseLine(k.textContent)) return;
    kids.push(clean(k));
  });
  return card.type.createChecked(null, kids);
}

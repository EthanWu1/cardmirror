/**
 * Cards for Meaning search, derived from a segment's rows (document order
 * within each file): a TAG row starts a card, and the cite / undertag /
 * body rows after it (up to the next tag, analytic or heading) belong to
 * it. An analytic is a card of its own. The text embedded for a card is
 *   tag · cite (first 30 words) · body (first 60 words)
 * built from the segment's in-memory lowercase text (no disk reads; the
 * model is uncased anyway).
 *
 * Segments are immutable, so a segment's card list is computed once.
 */

import { EVIDENCE_KINDS, rowLower, type Segment } from '../segment.js';
import { cardKey } from './vector-store.js';

export const CARD_CITE_WORDS = 30;
export const CARD_BODY_WORDS = 60;

const code = (k: string): number => EVIDENCE_KINDS.indexOf(k as never);
const TAG = code('tag');
const ANALYTIC = code('analytic');
const CITE = code('cite');
const UNDERTAG = code('undertag');
const BODY = code('body');
const PARAGRAPH = code('paragraph');

export interface SegCards {
  /** Head row of each card (the tag / analytic row). */
  rows: Uint32Array;
  /** File index (in seg.files) of each card. */
  files: Uint32Array;
  /** Content key of each card's text. */
  keys: string[];
}

const cache = new WeakMap<Segment, SegCards>();

function firstWords(s: string, n: number): string {
  let count = 0;
  let i = 0;
  const len = s.length;
  while (i < len) {
    while (i < len && s.charCodeAt(i) === 32) i++;
    if (i >= len) break;
    if (count === n) return s.slice(0, i).trimEnd();
    count++;
    while (i < len && s.charCodeAt(i) !== 32) i++;
  }
  return s;
}

/** The embedded text of the card whose head is `row` (rows of the same
 *  file follow it up to `end`). */
export function cardText(seg: Segment, row: number, end: number): string {
  const head = rowLower(seg, row);
  if (seg.rowKind[row] !== TAG) return head;
  let cite = '';
  let body = '';
  let bodyWords = 0;
  for (let r = row + 1; r < end; r++) {
    const k = seg.rowKind[r]!;
    if (k === CITE || k === UNDERTAG) {
      if (!cite) cite = firstWords(rowLower(seg, r), CARD_CITE_WORDS);
    } else if (k === BODY || k === PARAGRAPH) {
      if (bodyWords < CARD_BODY_WORDS) {
        const words = firstWords(rowLower(seg, r), CARD_BODY_WORDS - bodyWords);
        body = body ? `${body} ${words}` : words;
        bodyWords += words.split(' ').length;
      }
    } else {
      break; // next tag / analytic / heading: the card ended
    }
  }
  return [head, cite, body].filter(Boolean).join('\n');
}

const building = new WeakMap<Segment, Promise<SegCards>>();

/** A segment's cards (cached). `yieldNow` is awaited every few ms so a
 *  big segment never stalls the service's query answering. */
export function segmentCards(seg: Segment, yieldNow?: () => Promise<void>): Promise<SegCards> {
  const hit = cache.get(seg);
  if (hit) return Promise.resolve(hit);
  let p = building.get(seg);
  if (!p) {
    p = build(seg, yieldNow).finally(() => building.delete(seg));
    building.set(seg, p);
  }
  return p;
}

async function build(seg: Segment, yieldNow?: () => Promise<void>): Promise<SegCards> {
  const rows: number[] = [];
  const files: number[] = [];
  const keys: string[] = [];
  let slice = performance.now();
  for (let fi = 0; fi < seg.files.length; fi++) {
    const f = seg.files[fi]!;
    for (let r = f.rowStart; r < f.rowEnd; r++) {
      const k = seg.rowKind[r]!;
      if (k !== TAG && k !== ANALYTIC) continue;
      const text = cardText(seg, r, f.rowEnd);
      // Too short to mean anything ("1nc", "a2:"): left to keywords.
      if (text.length < 8) continue;
      rows.push(r);
      files.push(fi);
      keys.push(cardKey(text));
    }
    if (yieldNow && performance.now() - slice > 8) {
      await yieldNow();
      slice = performance.now();
    }
  }
  const out: SegCards = { rows: Uint32Array.from(rows), files: Uint32Array.from(files), keys };
  cache.set(seg, out);
  return out;
}

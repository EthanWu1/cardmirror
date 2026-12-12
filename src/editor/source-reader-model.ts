/**
 * Read and cut: the reader panel's small pieces of state and arithmetic,
 * kept free of the panel's DOM so tests can drive them directly:
 *
 *   - MarkHistory: the reader's own undo / redo of underline, highlight
 *     and clear (never the document's);
 *   - findMatches: the find bar's matches over the reader's paragraphs;
 *   - placeBarBox: where the floating bar goes beside a selection;
 *   - the remembered preferences (insert mode, text size, column);
 *   - cut tracking: a card's signature, and whether a document still
 *     holds a card with it (an undone insert untints its passage).
 */

import type { Node as PMNode } from 'prosemirror-model';
import type { InsertMode, ReaderMarks, Span } from './source-reader-card.js';

// ------------------------------------------------------------- history

/** Undo / redo for reader marks: snapshots of the (immutable) marks map. */
export class MarkHistory {
  private past: ReaderMarks[] = [];
  private future: ReaderMarks[] = [];

  constructor(private readonly limit = 200) {}

  /** Call before a change, with the marks as they were. */
  record(before: ReaderMarks): void {
    this.past.push(before);
    if (this.past.length > this.limit) this.past.shift();
    this.future = [];
  }

  /** The marks to go back to, or null when there is nothing to undo. */
  undo(current: ReaderMarks): ReaderMarks | null {
    const prev = this.past.pop();
    if (!prev) return null;
    this.future.push(current);
    return prev;
  }

  redo(current: ReaderMarks): ReaderMarks | null {
    const next = this.future.pop();
    if (!next) return null;
    this.past.push(current);
    return next;
  }

  canUndo(): boolean {
    return this.past.length > 0;
  }

  canRedo(): boolean {
    return this.future.length > 0;
  }

  clear(): void {
    this.past = [];
    this.future = [];
  }
}

/** The paragraphs whose marks differ between two maps (to re-render). */
export function changedParas(a: ReaderMarks, b: ReaderMarks): number[] {
  const keys = new Set([...a.keys(), ...b.keys()]);
  return [...keys].filter((k) => JSON.stringify(a.get(k) ?? null) !== JSON.stringify(b.get(k) ?? null)).sort((x, y) => x - y);
}

// ---------------------------------------------------------------- find

export interface FindMatch {
  para: number;
  from: number;
  to: number;
}

/** Every case-insensitive occurrence of `query` (spaces collapsed) in the
 *  paragraphs, in reading order; none for a blank query. */
export function findMatches(paragraphs: readonly string[], query: string, max = 2000): FindMatch[] {
  const q = query.replace(/\s+/g, ' ').trim().toLocaleLowerCase();
  if (!q) return [];
  const out: FindMatch[] = [];
  paragraphs.forEach((p, para) => {
    const hay = p.toLocaleLowerCase();
    // Lower-casing can change a string's length (rare letters): only
    // when it does not are the offsets the paragraph's own.
    if (hay.length !== p.length) return;
    for (let at = hay.indexOf(q); at >= 0 && out.length < max; at = hay.indexOf(q, at + q.length)) out.push({ para, from: at, to: at + q.length });
  });
  return out;
}

/** "3 of 12", "No matches", or '' for a blank query. */
export function matchLabel(count: number, current: number, query: string): string {
  if (!query.trim()) return '';
  if (count === 0) return 'No matches';
  return `${current + 1} of ${count}`;
}

// -------------------------------------------------------- bar placement

export interface Rect {
  top: number;
  left: number;
  right: number;
  bottom: number;
}

export interface BarPlace {
  top: number;
  left: number;
  /** above / below the selection, or 'over' when neither had room (the
   *  selection fills the visible text: the bar sits at the top edge). */
  side: 'above' | 'below' | 'over';
}

/**
 * Where the floating bar goes, all in the panel's coordinates.
 *   - Above the selection's first line, centred on it, when there is room
 *     inside the visible text area (`area`);
 *   - else below its last line, centred on that;
 *   - else (the selection fills the area) at the area's top edge.
 * Never outside the panel's text area horizontally (`margin` from either
 * edge), and never over a selected line when there is room anywhere.
 */
export function placeBarBox(selection: readonly Rect[], area: Rect, bar: { width: number; height: number }, gap = 8, margin = 8): BarPlace {
  const rects = selection.filter((r) => r.bottom > r.top || r.right > r.left);
  const clampLeft = (x: number): number => Math.round(Math.max(area.left + margin, Math.min(x, area.right - bar.width - margin)));
  if (rects.length === 0) return { top: Math.round(area.bottom - bar.height - margin), left: clampLeft(area.left), side: 'over' };
  const top = Math.min(...rects.map((r) => r.top));
  const bottom = Math.max(...rects.map((r) => r.bottom));
  const firstLine = rects.filter((r) => r.top < top + 2);
  const lastLine = rects.filter((r) => r.bottom > bottom - 2);
  const centre = (line: Rect[]): number => {
    const l = Math.min(...line.map((r) => r.left));
    const r = Math.max(...line.map((x) => x.right));
    return (l + r) / 2 - bar.width / 2;
  };
  const above = top - gap - bar.height;
  if (above >= area.top + 4) return { top: Math.round(above), left: clampLeft(centre(firstLine)), side: 'above' };
  const below = bottom + gap;
  if (below + bar.height <= area.bottom - 4) return { top: Math.round(below), left: clampLeft(centre(lastLine)), side: 'below' };
  return { top: Math.round(area.top + 4), left: clampLeft(centre(firstLine)), side: 'over' };
}

// ---------------------------------------------------------- preferences

export const INSERT_MODE_KEY = 'pmd-source-reader-insert';
export const TEXT_SIZE_KEY = 'pmd-source-reader-text-size';
export const COLUMN_KEY = 'pmd-source-reader-column';

/** Text sizes A− / A+ step through (a factor of the Normal size). */
export const TEXT_SIZES = [0.8, 0.9, 1, 1.1, 1.2, 1.35, 1.5, 1.7] as const;
export const DEFAULT_TEXT_SIZE = 1;

export type ColumnWidth = 'narrow' | 'wide';

function readKey(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeKey(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage unavailable: the choice lasts this session */
  }
}

export function readInsertMode(): InsertMode {
  return readKey(INSERT_MODE_KEY) === 'context' ? 'context' : 'paragraphs';
}

export function saveInsertMode(mode: InsertMode): void {
  writeKey(INSERT_MODE_KEY, mode);
}

export function readTextSize(): number {
  const n = Number(readKey(TEXT_SIZE_KEY));
  return (TEXT_SIZES as readonly number[]).includes(n) ? n : DEFAULT_TEXT_SIZE;
}

/** The next size up (+1) or down (-1), staying within the steps. */
export function stepTextSize(current: number, dir: 1 | -1): number {
  const steps = TEXT_SIZES as readonly number[];
  let i = steps.indexOf(current);
  if (i < 0) i = steps.indexOf(DEFAULT_TEXT_SIZE);
  return steps[Math.max(0, Math.min(steps.length - 1, i + dir))]!;
}

export function saveTextSize(size: number): void {
  writeKey(TEXT_SIZE_KEY, String(size));
}

export function readColumn(): ColumnWidth {
  return readKey(COLUMN_KEY) === 'wide' ? 'wide' : 'narrow';
}

export function saveColumn(c: ColumnWidth): void {
  writeKey(COLUMN_KEY, c);
}

// ----------------------------------------------------------- cut cards

const squash = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** The text a card's body holds (its card_body paragraphs, spaces
 *  collapsed): what a cut passage is found by in the document. */
export function cardBodyText(card: PMNode): string {
  const parts: string[] = [];
  card.forEach((c) => {
    if (c.type.name === 'card_body') parts.push(c.textContent);
  });
  return squash(parts.join(' '));
}

/** A short stretch of a card's body that identifies it: the start of its
 *  first real paragraph (after a "<<Title>>" line), up to 80 characters. */
export function cardSignature(card: PMNode): string {
  let first = '';
  card.forEach((c) => {
    if (first || c.type.name !== 'card_body') return;
    const t = squash(c.textContent);
    if (t && !t.startsWith('<<Title>>')) first = t;
  });
  return first.slice(0, 80);
}

/** Which of `signatures` some card in `doc` still carries in its body
 *  (an insert the user undid, or a card they deleted, no longer does). */
export function liveSignatures(doc: PMNode, signatures: readonly string[]): Set<string> {
  const want = new Set(signatures.filter(Boolean));
  const found = new Set<string>();
  if (want.size === 0) return found;
  doc.descendants((n) => {
    if (found.size === want.size) return false;
    if (n.type.name !== 'card') return true;
    const body = cardBodyText(n);
    for (const s of want) if (!found.has(s) && body.includes(s)) found.add(s);
    return false;
  });
  return found;
}

/** A passage inserted as a card: the spans per paragraph, and its card's
 *  signature. `live` is false while the card is gone from the document. */
export interface CutPassage {
  spans: Map<number, Span[]>;
  signature: string;
  live: boolean;
}

/** Each paragraph's cut spans over every live passage. */
export function cutSpansByPara(cuts: readonly CutPassage[]): Map<number, Span[]> {
  const out = new Map<number, Span[]>();
  for (const c of cuts) {
    if (!c.live) continue;
    for (const [para, spans] of c.spans) out.set(para, [...(out.get(para) ?? []), ...spans]);
  }
  return out;
}

/** "1 card cut", "3 cards cut". */
export function cutLabel(n: number): string {
  return `${n} card${n === 1 ? '' : 's'} cut`;
}

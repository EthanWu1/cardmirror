/**
 * Pinned cards — a short, per-document list of headings to jump back to in
 * a round (the 1AC's advantage, the card you'll extend in the 2AC).
 *
 * A pin is a heading's stable id plus the text it had when pinned (shown
 * if the heading is later deleted). Pins are kept per DOCUMENT, in
 * `localStorage` (shared by every window, so a pin shows in each window
 * that has the doc open), keyed by the doc's persistent id when it has
 * one, else its path, else its session uid (an unsaved doc's pins last
 * for the session). The key is resolved by the window
 * ({@link setPinDocKeyResolver}).
 *
 * Distinct from pins-store.ts, which pins FILES for the search palette.
 */
import type { EditorState } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { collectHeadings } from './headings.js';

const STORAGE_KEY = 'pmd-card-pins';
/** Pins kept per document. */
export const MAX_PINS_PER_DOC = 30;
/** Documents remembered; the least recently touched are dropped. */
const MAX_DOCS = 300;

export interface CardPin {
  /** The heading's schema id. */
  id: string;
  /** Heading text when pinned. */
  label: string;
}

interface DocPins {
  pins: CardPin[];
  at: number;
}

type PinsBlob = Record<string, DocPins>;

function read(): PinsBlob {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const out: PinsBlob = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const v = value as Partial<DocPins> | null;
      if (!v || !Array.isArray(v.pins)) continue;
      const pins = v.pins.filter(
        (p): p is CardPin =>
          !!p && typeof (p as CardPin).id === 'string' && typeof (p as CardPin).label === 'string',
      );
      out[key] = { pins, at: typeof v.at === 'number' ? v.at : 0 };
    }
    return out;
  } catch {
    return {};
  }
}

function write(blob: PinsBlob): void {
  const keys = Object.keys(blob);
  if (keys.length > MAX_DOCS) {
    keys
      .sort((a, b) => blob[a]!.at - blob[b]!.at)
      .slice(0, keys.length - MAX_DOCS)
      .forEach((k) => delete blob[k]);
  }
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(blob));
  } catch {
    /* quota / disabled storage — pins just won't persist */
  }
  fire();
}

const listeners = new Set<() => void>();
function fire(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch (err) {
      console.error('card-pins listener error', err);
    }
  }
}

/** Subscribe to pin changes (this window's, and other windows' through the
 *  `storage` event). */
export function subscribeCardPins(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === STORAGE_KEY) fire();
  });
}

/** The pins of document `docKey`, oldest first. */
export function pinsFor(docKey: string): CardPin[] {
  return read()[docKey]?.pins ?? [];
}

export function isPinned(docKey: string, id: string): boolean {
  return pinsFor(docKey).some((p) => p.id === id);
}

/** Pin or unpin heading `id`. Returns the new state (true = pinned). At
 *  the cap, pinning drops the oldest pin. */
export function toggleCardPin(docKey: string, id: string, label: string): boolean {
  const blob = read();
  const entry = blob[docKey] ?? { pins: [], at: 0 };
  const idx = entry.pins.findIndex((p) => p.id === id);
  let pinned: boolean;
  if (idx >= 0) {
    entry.pins.splice(idx, 1);
    pinned = false;
  } else {
    entry.pins.push({ id, label: label.trim().slice(0, 200) });
    if (entry.pins.length > MAX_PINS_PER_DOC) entry.pins.shift();
    pinned = true;
  }
  entry.at = Date.now();
  if (entry.pins.length === 0) delete blob[docKey];
  else blob[docKey] = entry;
  write(blob);
  return pinned;
}

export function unpinCard(docKey: string, id: string): void {
  if (isPinned(docKey, id)) toggleCardPin(docKey, id, '');
}

// ── Which document, which heading ────────────────────────────────────

let docKeyResolver: (view: EditorView) => string | null = () => null;

/** Installed by the window: the persistence key for a view's document. */
export function setPinDocKeyResolver(fn: (view: EditorView) => string | null): void {
  docKeyResolver = fn;
}

/** The key each view last resolved to. A document's key changes when it
 *  gains a path or a persistent id (first save, Save As); its pins move
 *  with it instead of being left behind under the old key. */
const lastKeyFor = new WeakMap<EditorView, string>();

export function pinDocKey(view: EditorView): string | null {
  let key: string | null;
  try {
    key = docKeyResolver(view);
  } catch {
    return null;
  }
  if (!key) return null;
  const prev = lastKeyFor.get(view);
  lastKeyFor.set(view, key);
  // A persistent id never changes for one document; a different id means a
  // different document now shows in this view, whose pins are its own.
  if (prev && prev !== key && !prev.startsWith('id:')) moveCardPins(prev, key);
  return key;
}

/** Move a document's pins from key `from` to `to`, merging. */
export function moveCardPins(from: string, to: string): void {
  if (from === to) return;
  const blob = read();
  const src = blob[from];
  if (!src) return;
  const dst = blob[to] ?? { pins: [], at: 0 };
  for (const p of src.pins) if (!dst.pins.some((q) => q.id === p.id)) dst.pins.push(p);
  dst.pins = dst.pins.slice(-MAX_PINS_PER_DOC);
  dst.at = Date.now();
  delete blob[from];
  blob[to] = dst;
  write(blob);
}

/** Pure: the "current card" for pinning — the heading that names the
 *  caret's place. Inside a card that's its tag; inside an analytic unit,
 *  its analytic; on a heading, that heading; anywhere else, the nearest
 *  heading above the caret. Null when no heading precedes the caret. */
export function headingAtCaret(
  state: EditorState,
): { pos: number; id: string; text: string } | null {
  const { $head } = state.selection;
  for (let d = $head.depth; d >= 1; d--) {
    const node = $head.node(d);
    const type = node.type.name;
    if ((type === 'card' || type === 'analytic_unit') && node.firstChild) {
      const head = node.firstChild;
      const id = head.attrs['id'];
      if (typeof id === 'string' && id) return { pos: $head.before(d) + 1, id, text: head.textContent };
    }
    const own = node.attrs['id'];
    if (node.isTextblock && typeof own === 'string' && own) {
      return { pos: $head.before(d), id: own, text: node.textContent };
    }
  }
  let best: { pos: number; id: string; text: string } | null = null;
  for (const e of collectHeadings(state.doc, { skipCite: true })) {
    if (e.pos > $head.pos) break;
    if (e.id) best = { pos: e.pos, id: e.id, text: e.text };
  }
  return best;
}

/** Map of heading id → current {pos, text} for the ids in `ids`, one walk. */
export function locatePins(
  state: EditorState,
  ids: ReadonlySet<string>,
): Map<string, { pos: number; text: string }> {
  const out = new Map<string, { pos: number; text: string }>();
  if (ids.size === 0) return out;
  state.doc.descendants((node, pos) => {
    if (out.size === ids.size) return false;
    const id = node.attrs['id'];
    if (typeof id === 'string' && ids.has(id)) out.set(id, { pos, text: node.textContent });
    return !node.isTextblock;
  });
  return out;
}

/**
 * Go to Card — the matching and the jump. (The palette is
 * go-to-card-ui.ts.)
 *
 * Matching is fuzzy over heading text (tag / analytic / block / hat /
 * pocket), plus a tag's cite at lower weight, so "nuc war ext" finds
 * "Nuclear war causes extinction" and an author name finds the card it
 * cites. Every query word must match; a word that appears whole scores
 * above one matched letter-by-letter, a match at a word start scores
 * above one mid-word, and shorter headings win ties.
 */
import type { Node as PMNode } from 'prosemirror-model';
import { TextSelection } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { collectHeadings, type HeadingEntry } from './headings.js';
import { activeNavView, revealView, skipNavHistory, withRecordedJump } from './nav-history.js';
import { preciseScrollIntoView, scrollToHeadingId } from './precise-scroll.js';

/** Display name for an open document's view (for results from other
 *  documents). Installed by the window: filenames live with the doc host. */
let docLabeler: (view: EditorView) => string | null = () => null;
export function setGoToCardDocLabeler(fn: (view: EditorView) => string | null): void {
  docLabeler = fn;
}
export function goToCardDocLabel(view: EditorView): string | null {
  try {
    return docLabeler(view);
  } catch {
    return null;
  }
}

function normalize(s: string): string {
  return s.toLowerCase().replace(/\s+/g, ' ').trim();
}

function isWordStart(text: string, i: number): boolean {
  if (i === 0) return true;
  return !/[\p{L}\p{N}]/u.test(text[i - 1]!);
}

/** Score one query word against `text` (both normalized). Null = no match. */
function wordScore(word: string, text: string): number | null {
  // Whole-substring match: best at a word start.
  let best: number | null = null;
  let from = 0;
  for (;;) {
    const i = text.indexOf(word, from);
    if (i < 0) break;
    const s = (isWordStart(text, i) ? 120 : 80) - Math.min(i, 60) * 0.2;
    if (best === null || s > best) best = s;
    from = i + 1;
  }
  if (best !== null) return best;
  // Subsequence: letters in order. Rewards runs and word-start hits.
  let ti = 0;
  let score = 0;
  let run = 0;
  for (const ch of word) {
    const found = text.indexOf(ch, ti);
    if (found < 0) return null;
    run = found === ti ? run + 1 : 0;
    score += 2 + run * 2 + (isWordStart(text, found) ? 4 : 0);
    ti = found + 1;
  }
  return score;
}

/** Fuzzy score of `query` against `text`; null when any query word fails
 *  to match. Higher is better. Pure. */
export function fuzzyScore(query: string, text: string): number | null {
  const q = normalize(query);
  if (q === '') return 0;
  const t = normalize(text);
  if (t === '') return null;
  let total = 0;
  for (const word of q.split(' ')) {
    const s = wordScore(word, t);
    if (s === null) return null;
    total += s;
  }
  // Shorter headings win ties ("Extinction" over a paragraph-long tag).
  return total - Math.min(t.length, 400) * 0.02;
}

export interface CardMatch {
  entry: HeadingEntry;
  score: number;
}

/** Rank `entries` for `query`. Every query word must match the heading
 *  text or (for a tag) its cite; cite-only matches rank below text
 *  matches. An empty query lists the headings in document order. */
export function rankHeadings(query: string, entries: readonly HeadingEntry[], limit = 100): CardMatch[] {
  if (normalize(query) === '') {
    return entries.slice(0, limit).map((entry) => ({ entry, score: 0 }));
  }
  const out: CardMatch[] = [];
  for (const entry of entries) {
    const textScore = fuzzyScore(query, entry.text);
    const citeScore = entry.cite ? fuzzyScore(query, `${entry.text} ${entry.cite}`) : null;
    let score: number | null = textScore;
    if (citeScore !== null) {
      const viaCite = citeScore - 40;
      if (score === null || viaCite > score) score = viaCite;
    }
    if (score === null) continue;
    out.push({ entry, score });
  }
  // Stable: ties keep document order.
  out.sort((a, b) => b.score - a.score || a.entry.pos - b.entry.pos);
  return out.slice(0, limit);
}

/** The headings Go to Card searches: every real heading (live-view
 *  projections have no node of their own and are left out). */
export function cardCandidates(doc: PMNode): HeadingEntry[] {
  return collectHeadings(doc).filter((e) => e.text.trim() !== '');
}

/** Scroll the heading at `pos` (id `id`) to the top of its pane. */
export function scrollHeadingIntoView(view: EditorView, pos: number, id: string | null): void {
  if (id && scrollToHeadingId(view, id)) return;
  let el: Node | null = null;
  try {
    el = view.nodeDOM(pos) ?? view.domAtPos(pos + 1).node;
  } catch {
    return;
  }
  while (el && el.nodeType !== 1) el = el.parentNode;
  if (el instanceof HTMLElement) preciseScrollIntoView(view, el);
}

/** Put the caret at the start of the heading at `pos` in `view` — raising
 *  that document first when it isn't the focused one — and scroll it to
 *  the top, the way a nav-pane click does. Records one Back entry for
 *  where the caret was. False when the view is gone or the position no
 *  longer holds a heading. */
export function jumpToHeading(view: EditorView, pos: number, id: string | null): boolean {
  if (view.isDestroyed) return false;
  return withRecordedJump(() => {
    const at = headingPosFor(view.state.doc, pos, id);
    if (at === null) return false;
    if (activeNavView() !== view && !revealView(view)) return false;
    try {
      view.dispatch(skipNavHistory(view.state.tr.setSelection(TextSelection.create(view.state.doc, at + 1))));
    } catch {
      return false;
    }
    view.focus();
    scrollHeadingIntoView(view, at, id);
    return true;
  });
}

/** Where the heading `id` (last seen at `pos`) is now: `pos` while it still
 *  holds that heading, else wherever the id went. Null when it's gone. */
export function headingPosFor(doc: PMNode, pos: number, id: string | null): number | null {
  const node = pos >= 0 && pos < doc.content.size ? doc.nodeAt(pos) : null;
  if (node && node.isTextblock && (id === null || node.attrs['id'] === id)) return pos;
  if (id === null) return null;
  let found: number | null = null;
  doc.descendants((n, p) => {
    if (found !== null) return false;
    if (n.attrs['id'] === id) {
      found = p;
      return false;
    }
    return !n.isTextblock;
  });
  return found;
}

/**
 * Include a footnote in a card the way the team guide asks: the footnote's
 * paragraph(s) sit between "<<Footnote N Begins>>" and "<<Footnote N
 * Ends>>", right under the paragraph that cites it. N is the footnote's
 * own number when it shows one: "[4]" / "(4)" at its start, or a plain
 * "4 " there that the paragraph above also ends its reference with.
 * Otherwise N is the next number the card has not used ("12 states
 * have…" is text, not footnote 12).
 *
 * Only the two marker paragraphs are added; the user's words are never
 * removed or changed. A footnote is never the card's only text: the
 * selection must leave at least one body paragraph above it (the guide:
 * always include the paragraph the footnote belongs to).
 */
import type { Node as PMNode } from 'prosemirror-model';
import type { Command, EditorState } from 'prosemirror-state';
import { schema } from '../schema/index.js';

export const footnoteBegins = (n: number | string): string => `<<Footnote ${n} Begins>>`;
export const footnoteEnds = (n: number | string): string => `<<Footnote ${n} Ends>>`;

const LEAD_NUMBER = /^\s*(?:\[(\d{1,3})\]|\((\d{1,3})\)|(\d{1,3})(?:\.(?=\s)|\s))\s*/;

/** "4 See, e.g." → { n: 4, cut: 2, bracketed: false }; null when there is no number. */
export function leadingFootnoteNumber(text: string): { n: number; cut: number; bracketed: boolean } | null {
  const m = LEAD_NUMBER.exec(text);
  if (!m) return null;
  const n = Number(m[1] ?? m[2] ?? m[3]);
  return Number.isFinite(n) && n > 0 ? { n, cut: m[0].length, bracketed: m[3] === undefined } : null;
}

/** Whether `above` ends a sentence with reference `n`: "…rose.[4]",
 *  "…rose.4", "…rose.” 4", "…rose (4)". */
export function citesFootnote(above: string, n: number): boolean {
  const t = above.trimEnd();
  return new RegExp(`(?:\\[${n}\\]|\\(${n}\\)|[.,;:!?"”’)]\\s?${n})$`).test(t);
}

/** Footnote numbers a card already marks. */
function usedNumbers(card: PMNode): number[] {
  const out: number[] = [];
  card.forEach((c) => {
    const m = /^<<Footnote (\d+) Begins>>$/.exec(c.textContent.trim());
    if (m) out.push(Number(m[1]));
  });
  return out;
}

interface Target {
  cardPos: number;
  card: PMNode;
  first: number;
  last: number;
}

/** The card and the run of body paragraphs the selection covers, or null. */
function target(state: EditorState): Target | null {
  const { $from, $to } = state.selection;
  let cd = -1;
  for (let d = $from.depth; d > 0; d--) {
    if ($from.node(d).type.name === 'card') {
      cd = d;
      break;
    }
  }
  if (cd < 0) return null;
  const card = $from.node(cd);
  const cardPos = $from.before(cd);
  if (state.selection.to > cardPos + card.nodeSize - 1) return null; // runs past the card
  // The children the selection actually covers: a selection that only
  // touches the start of the next paragraph does not take it in.
  const from = state.selection.from;
  const to = state.selection.to;
  let first = -1;
  let last = -1;
  let pos = cardPos + 1;
  for (let i = 0; i < card.childCount; i++) {
    const start = pos + 1;
    const end = pos + card.child(i).nodeSize - 1;
    const covered = from === to ? from >= start && from <= end : from < end && to > start;
    if (covered) {
      if (first < 0) first = i;
      last = i;
    }
    pos += card.child(i).nodeSize;
  }
  if (first < 0) return null;
  for (let i = first; i <= last; i++) if (card.child(i).type.name !== 'card_body') return null;
  // At least one body paragraph above: the text the footnote belongs to.
  let bodyAbove = false;
  for (let i = 0; i < first; i++) if (card.child(i).type.name === 'card_body' && card.child(i).textContent.trim()) bodyAbove = true;
  if (!bodyAbove) return null;
  return { cardPos, card, first, last };
}

/** Wrap the selected body paragraphs in footnote markers. */
export function insertFootnoteMarkers(): Command {
  return (state, dispatch) => {
    const t = target(state);
    if (!t) return false;
    if (!dispatch) return true;
    const firstPara = t.card.child(t.first);
    const lead = leadingFootnoteNumber(firstPara.textContent);
    const above = t.card.child(t.first - 1).textContent;
    const used = usedNumbers(t.card);
    const own = lead && (lead.bracketed || citesFootnote(above, lead.n)) ? lead.n : null;
    const n = own ?? (used.length > 0 ? Math.max(...used) + 1 : 1);
    const tr = state.tr;
    let pos = t.cardPos + 1;
    for (let i = 0; i < t.first; i++) pos += t.card.child(i).nodeSize;
    const startPos = pos;
    let endPos = pos;
    for (let i = t.first; i <= t.last; i++) endPos += t.card.child(i).nodeSize;
    const para = (text: string): PMNode => schema.nodes['card_body']!.create(null, schema.text(text));
    // Only markers are added; the footnote's words are never touched.
    tr.insert(endPos, para(footnoteEnds(n)));
    tr.insert(startPos, para(footnoteBegins(n)));
    dispatch(tr.scrollIntoView());
    return true;
  };
}

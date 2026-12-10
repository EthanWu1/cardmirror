/**
 * Include a footnote in a card the way the team guide asks: the footnote's
 * paragraph(s) sit between "<<Footnote N Begins>>" and "<<Footnote N
 * Ends>>", right under the paragraph that cites it. The footnote's own
 * leading number ("4 See, e.g." / "[4]" / "4.") becomes N and leaves the
 * text; with no number, N is the next one the card has not used.
 *
 * A footnote is never the card's only text: the selection must leave at
 * least one body paragraph above it (the guide: always include the
 * paragraph the footnote belongs to). Nothing is reworded.
 */
import type { Node as PMNode } from 'prosemirror-model';
import type { Command, EditorState } from 'prosemirror-state';
import { schema } from '../schema/index.js';

export const footnoteBegins = (n: number | string): string => `<<Footnote ${n} Begins>>`;
export const footnoteEnds = (n: number | string): string => `<<Footnote ${n} Ends>>`;

const LEAD_NUMBER = /^\s*(?:\[(\d{1,3})\]|\((\d{1,3})\)|(\d{1,3})(?:\.(?=\s)|\s))\s*/;

/** "4 See, e.g." → { n: 4, rest: "See, e.g." }; null when there is no number. */
export function leadingFootnoteNumber(text: string): { n: number; cut: number } | null {
  const m = LEAD_NUMBER.exec(text);
  if (!m) return null;
  const n = Number(m[1] ?? m[2] ?? m[3]);
  return Number.isFinite(n) && n > 0 ? { n, cut: m[0].length } : null;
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
  if (cd < 0 || $to.depth < cd || $to.node(cd) !== $from.node(cd)) return null;
  const card = $from.node(cd);
  const first = $from.index(cd);
  const last = $to.index(cd);
  for (let i = first; i <= last; i++) if (card.child(i).type.name !== 'card_body') return null;
  // At least one body paragraph above: the text the footnote belongs to.
  let bodyAbove = false;
  for (let i = 0; i < first; i++) if (card.child(i).type.name === 'card_body' && card.child(i).textContent.trim()) bodyAbove = true;
  if (!bodyAbove) return null;
  return { cardPos: $from.before(cd), card, first, last };
}

/** Wrap the selected body paragraphs in footnote markers. */
export function insertFootnoteMarkers(): Command {
  return (state, dispatch) => {
    const t = target(state);
    if (!t) return false;
    if (!dispatch) return true;
    const firstPara = t.card.child(t.first);
    const lead = leadingFootnoteNumber(firstPara.textContent);
    const used = usedNumbers(t.card);
    const n = lead?.n ?? (used.length > 0 ? Math.max(...used) + 1 : 1);
    const tr = state.tr;
    let pos = t.cardPos + 1;
    for (let i = 0; i < t.first; i++) pos += t.card.child(i).nodeSize;
    const startPos = pos;
    let endPos = pos;
    for (let i = t.first; i <= t.last; i++) endPos += t.card.child(i).nodeSize;
    const para = (text: string): PMNode => schema.nodes['card_body']!.create(null, schema.text(text));
    // Back to front: the closing marker, the number, then the opening marker.
    tr.insert(endPos, para(footnoteEnds(n)));
    if (lead) tr.delete(startPos + 1, startPos + 1 + lead.cut);
    tr.insert(startPos, para(footnoteBegins(n)));
    dispatch(tr.scrollIntoView());
    return true;
  };
}

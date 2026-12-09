/**
 * Scout: each position's cards read out of the team's documents and laid
 * out under Scout's one heading vocabulary (scout-sections.ts), so every
 * block of a type has the same sections in the same order whatever each
 * team called them. Their headings and tags decide which section a card
 * goes in. Answers to neg positions found in aff documents ("AT: Cap K")
 * become their own blocks.
 *
 * The schema's heading ladder stops at Block (pocket > hat > block >
 * tag), so a section label is an analytic (an `analytic_unit` holding
 * only the label) with its `section` attribute set. The outline indents
 * the cards under a section label one step; the document stays a plain
 * valid CardMirror doc (no new node type; Word export writes the label
 * as an analytic, and older app versions drop the attribute).
 *
 * The same position in several documents is merged: each card once (the
 * newest document's copy), in document order within its section, newest
 * document first. Noise is dropped: empty headings,
 * tournament and round labels in headings, "Marked" / "Card ends here" /
 * timer lines, and repeated headings.
 */

import type { Node as PMNode } from 'prosemirror-model';
import { schema } from '../../schema/index.js';
import { newHeadingId } from '../../schema/ids.js';
import { displayName, positionKey } from './prep-out.js';
import { cardKey, cleanTitleAll, docFile, isNoiseLine, type HeadingRound, placeableCard, type DocAnalytic, type DocCard, type RoundDoc } from './scout-cards.js';
import { classifyAll, orderSections, type BlockKind, type SectionRef } from './scout-sections.js';

type RoundLike = HeadingRound;

const SPEECH_LEAD = /^(?:[12]\s*)?(?:ac|nc|ar|nr)\s*[-–—:|/]+\s*/i;
const SPEECH_TRAIL = /\s*[-–—:|/(]+\s*(?:[12]\s*)?(?:ac|nc|ar|nr)\s*\)?$/i;
const SPEECH_ONLY = /^(?:[12]\s*)?(?:ac|nc|ar|nr)$/i;
/** Headings that only hold other things: a speech, a side, "Off case". */
const CONTAINER =
  /^(?:aff|neg|affirmative|negative|off|off ?case|on ?case|shells?|1nc shells?|blocks?|extensions?|exts?|cards|evidence|speech docs?|docs?)$/i;
/** A speech after the 1NC: its cards are extensions, not the shell. A
 *  speech name anywhere, or "Block" / "Extensions" alone or before a
 *  separator ("Block Grants CP" is a position's name, not a speech). */
const LATER_SPEECH = /\b(?:2\s*nc|1\s*nr|2\s*nr)\b|^(?:blocks?|extensions?|exts?)(?:$|\s*[-–—:|/])/i;
const SPEECH_NAME = /\b([12])\s*(ac|nc|ar|nr)\b|^(block)s?(?:$|\s*[-–—:|/])/i;

/** A heading of theirs as a sub-heading: tournament, round and opponent
 *  labels off, a leading "2NC –" off; '' when nothing (or only noise) is
 *  left. */
export function cleanHeading(h: string, round?: RoundLike): string {
  let t = cleanTitleAll(h, round);
  // Speech labels sit at the ends of short headings; skip the strip on
  // long text so the unanchored-start trail regex stays cheap.
  if (t.length <= 200) {
    for (let i = 0; i < 2; i++) t = t.replace(SPEECH_LEAD, '').replace(SPEECH_TRAIL, '').trim();
  }
  if (!t || isNoiseLine(t)) return '';
  return t;
}

/** Key for merging headings: "Links" meets "Link". */
const subKey = (s: string): string => positionKey(s).replace(/\b([a-z]{3,})s\b/g, '$1');

const nameKeyOf = (h: string, round?: RoundLike): string => positionKey(displayName(cleanTitleAll(h, round) || h));
const withoutType = (k: string): string => k.replace(/\s+\b(?:k|cp|da|t)\b$/, '').trim();

/** Does this heading name the position (any of its name keys)? */
function namesPosition(h: string, round: RoundLike, keys: Set<string>): boolean {
  const k = nameKeyOf(h, round);
  if (!k) return false;
  // "Advantage 1 – Heg" names the position "Heg".
  const bare = k.replace(/^(?:adv|contention|c)\s*\d+\s*/, '');
  return [k, withoutType(k), bare].some((x) => !!x && keys.has(x));
}

/** The keys a position's name may appear under in a heading. */
export function nameKeys(names: string[]): Set<string> {
  const out = new Set<string>();
  for (const n of names) {
    const k = positionKey(n);
    if (!k) continue;
    out.add(k);
    out.add(withoutType(k));
  }
  out.delete('');
  return out;
}

// ─── Answers in aff documents ─────────────────────────────────────────

const ANSWER_CASED = /^(?:(?:[12]\s*(?:ac|ar|AC|AR))\s*[-–—:|/]*\s*)?(?:AT|A2|A\/T)\b\s*[-–—:|/]*\s*(.+)$/;
const ANSWER_WORDS = /^(?:(?:[12]\s*(?:ac|ar))\s*[-–—:|/]*\s*)?(?:(?:answers?\s+to|a\/t|a2)\b\s*[-–—:|/]*|at\s*[-–—:|/]+)\s*(.+)$/i;

/** "AT: Cap K" / "2AC – A2 States CP" / "Answers to T" → the argument
 *  answered ("Cap K"); null when the heading is not an answer. */
export function answeredBy(h: string, round?: RoundLike): string | null {
  const t = cleanTitleAll(h, round);
  const m = ANSWER_CASED.exec(t) ?? ANSWER_WORDS.exec(t);
  if (!m) return null;
  const target = displayName(cleanHeading(m[1]!, round) || m[1]!.trim());
  return target && !isNoiseLine(target) ? target : null;
}

/** Where an aff card sits under an answer heading: that heading's index
 *  and the argument it answers. */
export function answerAt(headings: string[], round?: RoundLike): { index: number; target: string } | null {
  for (let i = 0; i < headings.length; i++) {
    const target = answeredBy(headings[i]!, round);
    if (target) return { index: i, target };
  }
  return null;
}

// ─── Laying out one block ─────────────────────────────────────────────

/** One card or analytic to lay out, with where it sat in its document. */
export interface BlockItem {
  node: PMNode;
  /** Dedupe key: card tag + body, or the analytic's text. */
  key: string;
  /** Its document's place among those read (0 = newest). */
  rank: number;
  seq: number;
  /** Their sub-headings below the position's own heading, cleaned. */
  sub: string[];
  /** Off-case only: 1NC shell or a later speech; '' on the Aff. */
  stage: 'shell' | 'ext' | '';
  /** "2NC" / "1NR" / "Block" when the item's headings name one. */
  speech: string;
  /** The heading naming the block itself, cleaned ('' when none): on a
   *  1AC it may be the advantage ("Advantage 1 – Heg"). */
  anchorHead: string;
  /** Card tag or analytic text, for sorting into sections by keyword. */
  text: string;
}

/**
 * Sub-headings and stage of an item from its document headings. `anchor`
 * is the index of the heading that names the block (the position, or the
 * argument answered), -1 when none does: then every heading that is not
 * just a speech, a side or noise counts.
 */
export function placeIn(
  headings: string[],
  anchor: number,
  round: RoundLike,
  offCase: boolean,
): Pick<BlockItem, 'sub' | 'stage' | 'speech' | 'anchorHead'> {
  const anchorHead = anchor >= 0 ? cleanHeading(headings[anchor]!, round) : '';
  const sub: string[] = [];
  for (const h of headings.slice(anchor + 1)) {
    const c = cleanHeading(h, round);
    if (!c || SPEECH_ONLY.test(c) || CONTAINER.test(c)) continue;
    if (anchor < 0 && sub.length === 0 && /\b(?:aff|neg)$/i.test(c)) continue;
    if (sub.length > 0 && subKey(sub[sub.length - 1]!) === subKey(c)) continue;
    sub.push(c);
  }
  let speech = '';
  for (const h of headings) {
    const m = SPEECH_NAME.exec(cleanTitleAll(h, round));
    if (m) speech = m[3] ? 'Block' : `${m[1]}${m[2]!.toUpperCase()}`;
  }
  const stage = !offCase ? '' : headings.some((h, i) => i !== anchor && LATER_SPEECH.test(cleanTitleAll(h, round))) ? 'ext' : 'shell';
  return { sub, stage, speech, anchorHead };
}

/** A section label: an analytic marked as a section, so the outline
 *  indents the cards under it one step. */
export const labelNode = (s: string): PMNode =>
  schema.nodes['analytic_unit']!.createChecked(null, [
    schema.nodes['analytic']!.create({ id: newHeadingId(), section: true }, schema.text(s)),
  ]);

/**
 * A block's body from its items, under Scout's one heading vocabulary
 * (scout-sections.ts): each card once (the newest document's copy), each
 * item sorted into its type's standard section, the sections in the
 * type's fixed order, and within a section the 1NC shell first, then
 * document order (newest document first). Empty sections are left out.
 */
export function layoutBlock(items: BlockItem[], kind: BlockKind): PMNode[] {
  const sorted = [...items].sort((a, b) => a.rank - b.rank || a.seq - b.seq);
  // Each card once; an analytic once per place it sits.
  const seen = new Set<string>();
  const unique: BlockItem[] = [];
  for (const it of sorted) {
    const once = it.key.startsWith('a\u0000') ? `${it.key}\u0000${it.sub.map(subKey).join('\u0001')}` : it.key;
    if (seen.has(once)) continue;
    seen.add(once);
    unique.push(it);
  }
  const same = (a: string[], b: string[]): boolean => a.length === b.length && a.every((x, i) => subKey(x) === subKey(b[i]!));
  const refs = classifyAll(
    unique.map((it) => ({
      heads: kind === 'aff' && it.anchorHead ? [it.anchorHead, ...it.sub] : it.sub,
      text: it.text,
      shell: it.stage === 'shell',
    })),
    kind,
    (i) => unique[i]!.rank === unique[i - 1]!.rank && unique[i]!.stage === unique[i - 1]!.stage && same(unique[i]!.sub, unique[i - 1]!.sub),
  );
  const sections = new Map<string, { ref: SectionRef; first: number; items: BlockItem[] }>();
  unique.forEach((it, i) => {
    const ref = refs[i]!;
    let sec = sections.get(ref.key);
    if (!sec) {
      sec = { ref, first: i, items: [] };
      sections.set(ref.key, sec);
    }
    sec.items.push(it);
  });
  const out: PMNode[] = [];
  const labels = new Set<string>();
  for (const sec of orderSections([...sections.values()], kind)) {
    if (sec.items.length === 0) continue;
    // Shell first; otherwise the order they came in (stable sort).
    const nodes = [...sec.items].sort((a, b) => (a.stage === 'ext' ? 1 : 0) - (b.stage === 'ext' ? 1 : 0)).map((it) => it.node);
    if (!labels.has(sec.label)) out.push(labelNode(sec.label));
    labels.add(sec.label);
    out.push(...nodes);
  }
  return out;
}


// ─── Items from documents ─────────────────────────────────────────────

const analyticKey = (a: DocAnalytic): string => `a\u0000${positionKey(a.text)}`;

/** Each read document once (the newest round that disclosed it), ranked. */
export function rankedDocs(docs: RoundDoc[]): Array<{ doc: RoundDoc; rank: number }> {
  const out: Array<{ doc: RoundDoc; rank: number }> = [];
  const files = new Set<string>();
  for (const d of docs) {
    if (d.status !== 'ok' || files.has(docFile(d))) continue;
    files.add(docFile(d));
    out.push({ doc: d, rank: out.length });
  }
  return out;
}

export interface PositionCardsIn {
  /** The position's own cards, as matched (newest document first). */
  cards: Array<{ card: DocCard; from: RoundDoc; rank: number }>;
  /** Names the position goes by in headings (its name, its block name). */
  names: string[];
  offCase: boolean;
  /** Read documents on the position's side, ranked. */
  docs: Array<{ doc: RoundDoc; rank: number }>;
  /** Which block owns each card key (to keep other blocks' analytics out). */
  owner: Map<string, string>;
  /** This block's id in `owner`. */
  id: string;
  /** Leave out analytics under answer headings (aff docs). */
  skipAnswers: boolean;
}

/** The anchor of a heading path: the deepest heading naming the block. */
function anchorOf(headings: string[], round: RoundLike, keys: Set<string>): number {
  for (let i = headings.length - 1; i >= 0; i--) if (namesPosition(headings[i]!, round, keys)) return i;
  return -1;
}

/**
 * A position's block body: its cards in their documents' structure, and
 * the analytics that belong with them (plan texts, their own labels): an
 * analytic under a heading naming the position, or one whose nearest card
 * under the same headings is the position's.
 */
export function positionBody(input: PositionCardsIn, kind: BlockKind): PMNode[] {
  return layoutBlock(positionItems(input), kind);
}

/** The items of `positionBody`, before layout. */
export function positionItems(input: PositionCardsIn): BlockItem[] {
  const keys = nameKeys(input.names);
  const items: BlockItem[] = [];
  for (const { card, from, rank } of input.cards) {
    const anchor = anchorOf(card.headings, from.round, keys);
    items.push({
      node: placeableCard(card.node),
      key: cardKey(card),
      rank,
      seq: card.seq,
      text: card.tag,
      ...placeIn(card.headings, anchor, from.round, input.offCase),
    });
  }
  const sameHeads = (a: string[], b: string[]): boolean => a.length === b.length && a.every((h, i) => h === b[i]);
  for (const { doc, rank } of input.docs) {
    for (const a of doc.analytics ?? []) {
      if (input.skipAnswers && answerAt(a.headings, doc.round)) continue;
      const anchor = anchorOf(a.headings, doc.round, keys);
      let mine = anchor >= 0;
      if (!mine) {
        // The nearest card under the same headings decides.
        let best: DocCard | null = null;
        for (const c of doc.cards) {
          if (!sameHeads(c.headings, a.headings)) continue;
          if (!best || Math.abs(c.seq - a.seq) < Math.abs(best.seq - a.seq)) best = c;
        }
        mine = !!best && input.owner.get(cardKey(best)) === input.id;
      }
      if (!mine) continue;
      items.push({
        node: placeableCard(a.node),
        key: analyticKey(a),
        rank,
        seq: a.seq,
        text: a.text,
        ...placeIn(a.headings, anchor, doc.round, input.offCase),
      });
    }
  }
  return items;
}

export interface AnswerBlock {
  /** The argument answered, as their heading names it ("Cap K"). */
  target: string;
  key: string;
  items: BlockItem[];
  /** Where it first appears, for ordering. */
  rank: number;
  seq: number;
}

/**
 * Answers in aff documents: every card and analytic under an "AT: X"
 * heading, grouped by the argument answered, with the headings below it
 * as sub-headings. Card keys are recorded in `owner` as `answers:<key>`.
 */
export function answerBlocks(docs: Array<{ doc: RoundDoc; rank: number }>, owner: Map<string, string>): AnswerBlock[] {
  const blocks = new Map<string, AnswerBlock>();
  const add = (headings: string[], doc: RoundDoc, rank: number, seq: number, node: PMNode, key: string, isCard: boolean, text: string): void => {
    const at = answerAt(headings, doc.round);
    if (!at) return;
    // "AT: States CP" and "AT: States" are one block.
    const k = withoutType(positionKey(at.target)) || positionKey(at.target);
    let b = blocks.get(k);
    if (!b) {
      b = { target: at.target, key: k, items: [], rank, seq };
      blocks.set(k, b);
    }
    if (isCard && !owner.has(key)) owner.set(key, `answers:${k}`);
    b.items.push({ node: placeableCard(node), key, rank, seq, text, ...placeIn(headings, at.index, doc.round, false) });
  };
  for (const { doc, rank } of docs) {
    for (const c of doc.cards) add(c.headings, doc, rank, c.seq, c.node, cardKey(c), true, c.tag);
    for (const a of doc.analytics ?? []) add(a.headings, doc, rank, a.seq, a.node, analyticKey(a), false, a.text);
  }
  return [...blocks.values()].sort((a, b) => a.rank - b.rank || a.seq - b.seq);
}

/** Does this aff card sit under an answer heading? */
export const isAnswerCard = (c: DocCard, round: RoundLike): boolean => answerAt(c.headings, round) != null;

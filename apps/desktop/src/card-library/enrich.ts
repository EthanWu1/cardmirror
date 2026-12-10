/**
 * What the card library adds to each card when it is read (in the parse
 * worker, with the whole body at hand): the cite read into fields, the
 * quality score, the author-year key and body signature for near-copy
 * grouping, and whether anything is highlighted. extract.ts calls this
 * once per card.
 */

import type { Node as PMNode } from 'prosemirror-model';
import type { CardLibraryCiteFields } from '../../../../src/editor/card-library-protocol.js';
import { schema } from '../../../../src/schema/index.js';
import { parseLibraryCite } from './cite-normalize.js';
import { qualityScore } from './quality.js';
import { authorYearKey, authorYearText, minhashOf } from './near-dup.js';

export interface CardExtras {
  /** Quality 0–100. */
  q: number;
  /** The cite read into fields, or null. */
  f: CardLibraryCiteFields | null;
  /** Author-year key (0 = none). */
  ay: number;
  /** MinHash signature of the body (SIG_K values). */
  sig: number[];
  /** Characters highlighted in the body. */
  hl: number;
}

const UNDERLINE = new Set(['underline_mark', 'underline_direct', 'emphasis_mark']);

/** Underlined (or emphasized) and highlighted body characters. */
export function markedChars(card: PMNode): { underlined: number; highlighted: number } {
  let underlined = 0;
  let highlighted = 0;
  card.forEach((child) => {
    if (child.type.name !== 'card_body') return;
    child.descendants((n) => {
      if (!n.isText) return true;
      const len = (n.text ?? '').replace(/\s+/g, '').length;
      const names = n.marks.map((m) => m.type.name);
      const hl = names.includes('highlight');
      if (hl) highlighted += len;
      if (hl || names.some((x) => UNDERLINE.has(x))) underlined += len;
      return true;
    });
  });
  return { underlined, highlighted };
}

/** Extras for a card stored as ProseMirror JSON (a version 1 library pack
 *  card): null when the JSON is not a readable card. */
export function extrasFromJson(json: unknown, tag: string, cite: string, shortCite: string, now: Date = new Date()): CardExtras | null {
  let node: PMNode;
  try {
    node = schema.nodeFromJSON(json);
  } catch {
    return null;
  }
  const paras: string[] = [];
  node.forEach((child) => {
    if (child.type.name === 'card_body') paras.push(child.textContent);
  });
  return cardExtras(node, tag, cite, shortCite, paras.join(' '), now);
}

export function cardExtras(card: PMNode, tag: string, cite: string, shortCite: string, body: string, now: Date = new Date()): CardExtras {
  let f: CardLibraryCiteFields | null = null;
  try {
    f = parseLibraryCite(cite, now);
  } catch {
    f = null;
  }
  const { underlined, highlighted } = markedChars(card);
  const q = qualityScore({ tag, cite, fields: f, body, underlined, highlighted, nowYear: now.getFullYear() });
  return {
    q,
    f,
    ay: authorYearKey(authorYearText(f, shortCite, now.getFullYear())),
    sig: Array.from(minhashOf(body)),
    hl: highlighted,
  };
}

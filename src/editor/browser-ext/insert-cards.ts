/**
 * Putting browser-extension cards into a document, shared by the receiver
 * (target "document") and the Research inbox (Insert at cursor / under a
 * heading).
 *
 * Several cards go in as one piece, in the order they were cut. The insert
 * is refused in read mode, and a document that will not take the edit (a
 * spectator copy, or any filter that drops the transaction) is detected by
 * checking whether the document actually changed: the caller then keeps
 * the cards (in the Research inbox) instead of reporting them as placed.
 */

import { Fragment, type Node as PMNode } from 'prosemirror-model';
import { TextSelection } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { insertAtCursorPos } from '../insert-position.js';
import { readModePlugin } from '../read-mode-plugin.js';

export type InsertResult = 'ok' | 'read-mode' | 'refused';

/** Shown when a card cannot go into the document and stays in the inbox. */
export const NOT_EDITABLE_MESSAGE: Record<Exclude<InsertResult, 'ok'>, string> = {
  'read-mode': 'This document is in read mode, so the card stays in the Research inbox. Leave read mode to insert it.',
  refused: 'This document can’t be edited here (view only), so the card stays in the Research inbox.',
};

/** Insert `cards`, in order, at the outline slot nearest `pos`; the caret
 *  goes to the first card's tag. */
export function insertCardsNear(view: EditorView, cards: readonly PMNode[], pos: number, lead?: PMNode): InsertResult {
  if (cards.length === 0) return 'refused';
  if (readModePlugin.getState(view.state)?.on === true) return 'read-mode';
  const before = view.state.doc;
  // `lead`: a heading the cards go under, inserted just before them.
  const content = Fragment.fromArray(lead ? [lead, ...cards] : [...cards]);
  const at = insertAtCursorPos(before, Math.min(pos, before.content.size), content);
  const tr = view.state.tr.insert(at, content);
  const first = at + (lead ? lead.nodeSize : 0);
  tr.setSelection(TextSelection.create(tr.doc, first + 1 + cards[0]!.child(0).nodeSize - 1));
  view.dispatch(tr.scrollIntoView());
  return view.state.doc === before ? 'refused' : 'ok';
}

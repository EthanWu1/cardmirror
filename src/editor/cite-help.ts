/**
 * Smart Cite Help — what the three commands do (cite-help-commands.ts
 * names them): Check Cites, Fix Cite at Cursor, Fix All Cites.
 * Everything is offline and deterministic; nothing leaves the machine.
 */
import type { Command } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { summarizeReports } from './cite-check.js';
import { citeOptions, openCiteCheck } from './cite-check-plugin.js';
import { FIX_LABELS, allCards, buildFixTransaction, cardsInSelection, fixCitesCommand, type FixResult } from './cite-fix.js';
import { showToast } from './toast.js';

/** The toast after a fix. */
export function fixResultMessage(result: FixResult | null, cards: number): string {
  if (cards === 0) return 'Put the cursor in a card to fix its cite.';
  if (!result) {
    return cards === 1
      ? 'Nothing to fix automatically in this cite.'
      : 'Nothing to fix automatically. Check Cites lists what needs a hand edit.';
  }
  const what = [...result.kinds].map((k) => FIX_LABELS[k]);
  const head = result.fixedCards === 1 ? 'Fixed 1 cite' : `Fixed ${result.fixedCards} cites`;
  const detail = what.length > 0 ? `: ${what.slice(0, 3).join(', ')}${what.length > 3 ? ' and more' : ''}` : '';
  return `${head}${detail}. Undo reverts it.`;
}

const report = (result: FixResult | null, cards: number): void => {
  showToast(fixResultMessage(result, cards), { durationMs: 2800 });
};

/** Fix Cite at Cursor: the caret's card, or every card a selection touches. */
export function fixCiteAtCursor(): Command {
  return fixCitesCommand(cardsInSelection, () => citeOptions(), report);
}

/** Fix All Cites: every card in the document, one undo step. */
export function fixAllCites(): Command {
  return fixCitesCommand((s) => allCards(s.doc), () => citeOptions(), report);
}

export function fixAllCitesIn(view: EditorView): void {
  const cards = allCards(view.state.doc);
  const result = cards.length ? buildFixTransaction(view.state, cards, citeOptions()) : null;
  if (result) view.dispatch(result.tr);
  report(result, cards.length);
}

/** Check Cites: run the check now, open the list and the margin markers. */
export function checkCitesIn(view: EditorView): void {
  const reports = openCiteCheck(view);
  showToast(summarizeReports(reports), { durationMs: 3200 });
}

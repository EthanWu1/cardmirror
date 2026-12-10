/**
 * The side panel's card, as data: what the body is under the clean-up
 * options, what goes to the app, and the cite mark after an edit. No DOM
 * and no chrome.* here (tests/extension/panel.test.ts).
 */

import {
  cleanCounts,
  countLine,
  DEFAULT_CLEAN_OPTIONS,
  renderClean,
  type CleanCounts,
  type CleanOptions,
} from '../../../src/shared/card-clean.js';
import type { CiteEdit, OutCard } from './bridge-client.js';
import type { Collected, CollectedPage, CollectedSelection } from './collect.js';

/** A cut waiting in the panel (storage.session "cut"). */
export interface PendingCut {
  id: string;
  at: number;
  collected?: Collected;
  /** Why there is nothing to show (no selection, a page scripts cannot read). */
  error?: string;
}

export interface CardDraft {
  cutId: string;
  page: CollectedPage;
  selection: CollectedSelection;
  options: CleanOptions;
  /** Edits the user restored (ids). */
  restored: number[];
  /** The body as the user edited it, or null (then it follows the options). */
  bodyEdit: string | null;
  tag: string;
  /** The app's cite (from /preview), or null until it answers. */
  cite: CiteEdit | null;
  /** The cite as the user edited it, or null. */
  citeEdit: string | null;
  pageNumber: string;
}

export function newDraft(cut: PendingCut, options: CleanOptions = DEFAULT_CLEAN_OPTIONS): CardDraft | null {
  const c = cut.collected;
  if (!c?.selection) return null;
  return {
    cutId: cut.id,
    page: c.page,
    selection: c.selection,
    options: { ...options },
    restored: [],
    bodyEdit: null,
    tag: '',
    cite: null,
    citeEdit: null,
    pageNumber: c.page.pageNumber,
  };
}

/** The body under the options: the cleaned text, the raw selection with
 *  Clean up off, or what the user typed. */
export function draftBody(d: CardDraft): string {
  if (d.bodyEdit !== null) return d.bodyEdit;
  if (!d.options.enabled) return d.selection.text;
  return renderClean(d.selection.clean, d.options, new Set(d.restored));
}

export function draftCounts(d: CardDraft): CleanCounts {
  return cleanCounts(d.selection.clean, d.options, new Set(d.restored));
}

/** "Removed: 2 ads, 3 footnote markers. …", or a plain note. */
export function draftCountLine(d: CardDraft): string {
  if (!d.options.enabled) return 'Clean-up is off: the body is the selection as it was.';
  return countLine(draftCounts(d)) || 'Nothing to clean up.';
}

/** Restore an edit, or take it away again. */
export function toggleRestored(d: CardDraft, id: number): CardDraft {
  const has = d.restored.includes(id);
  return { ...d, restored: has ? d.restored.filter((x) => x !== id) : [...d.restored, id], bodyEdit: null };
}

/** New options; an edited body gives way to the options (said in the panel). */
export function withOptions(d: CardDraft, o: Partial<CleanOptions>): CardDraft {
  return { ...d, options: { ...d.options, ...o }, bodyEdit: null };
}

/**
 * Where the cite mark goes after the user edits the cite: on the same
 * words if they are still there, else up to the first " [" (the classic
 * short cite), else the whole first part up to the first comma or the end.
 */
export function remarkCite(original: CiteEdit | null, edited: string): CiteEdit {
  const text = edited.replace(/\s+/g, ' ').trim();
  if (original) {
    const short = original.text.slice(original.markFrom, original.markTo);
    const at = short ? text.indexOf(short) : -1;
    if (at >= 0) return { text, markFrom: at, markTo: at + short.length };
  }
  const br = text.indexOf(' [');
  if (br > 0) return { text, markFrom: 0, markTo: br };
  const comma = text.indexOf(',');
  return { text, markFrom: 0, markTo: comma > 0 ? comma : text.length };
}

/** The cite to show: the edit if any, else the app's. */
export function shownCite(d: CardDraft): CiteEdit | null {
  return d.citeEdit !== null ? remarkCite(d.cite, d.citeEdit) : d.cite;
}

/** What goes to the app for this draft. The cite goes only when edited:
 *  otherwise the app writes it in the user's style. */
export function outgoing(d: CardDraft): { page: CollectedPage; card: OutCard } | { error: string } {
  const text = draftBody(d).replace(/\r\n?/g, '\n').trim();
  if (!text) return { error: 'The body is empty.' };
  const card: OutCard = { text, before: d.selection.before, after: d.selection.after };
  const tag = d.tag.replace(/\s+/g, ' ').trim();
  if (tag) card.tag = tag.slice(0, 2000);
  if (d.citeEdit !== null && d.citeEdit.trim()) {
    const c = remarkCite(d.cite, d.citeEdit);
    card.cite = { text: c.text.slice(0, 5000), markFrom: Math.min(c.markFrom, 5000), markTo: Math.min(c.markTo, 5000) };
  }
  const pageNumber = d.pageNumber.replace(/[^\w .,–-]/g, '').slice(0, 20);
  return { page: { ...d.page, pageNumber }, card };
}

/** Body text as the user typed it into the panel: one paragraph per line. */
export function bodyFromEditor(paragraphs: readonly string[]): string {
  return paragraphs
    .map((p) => p.replace(/[ \t ]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

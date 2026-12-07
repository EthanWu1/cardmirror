/**
 * Go to Card palette (Mod-G by default): type part of a tag, heading or
 * cite, Enter jumps there. Arrow keys move the highlight; "All open
 * documents" widens the search to every document open in this window,
 * jumping across tabs / panes. Looks like the other list pickers (the
 * shared `pmd-list-pick` classes). Matching lives in go-to-card.ts.
 */
import type { EditorView } from 'prosemirror-view';
import { cardCandidates, goToCardDocLabel, jumpToHeading, rankHeadings, type CardMatch } from './go-to-card.js';
import { TYPE_LABEL, type HeadingEntry } from './headings.js';
import { activeNavView } from './nav-history.js';
import { getSpeechDocResolver } from './speech-doc-registry.js';
import { captureFocusForDialog, installModalKeys, armDialogFocus } from './text-prompt.js';
import { pushOverlay, popOverlay } from './overlay-stack.js';
import { isBackdropClick } from './backdrop-click.js';
import { setIcon } from './icons';

/** Rows shown at most (the list is for picking, not browsing). */
const MAX_ROWS = 60;

/** "All open documents" — remembered for the session. */
let searchAllDocs = false;

interface Row {
  view: EditorView;
  match: CardMatch;
  docLabel: string | null;
}

let closeOpen: (() => void) | null = null;

/** Open the palette over the focused document. A second press closes it. */
export function openGoToCard(): void {
  if (closeOpen) {
    closeOpen();
    return;
  }
  const origin = activeNavView();
  const restoreFocus = captureFocusForDialog();
  const token = pushOverlay();
  const overlay = document.createElement('div');
  overlay.className = 'pmd-list-pick-overlay pmd-goto-card-overlay';
  const dialog = document.createElement('div');
  dialog.className = 'pmd-list-pick-dialog pmd-goto-card-dialog';
  overlay.appendChild(dialog);

  let removeKeys: () => void = () => {};
  const finish = (refocus: boolean): void => {
    if (!closeOpen) return;
    closeOpen = null;
    removeKeys();
    overlay.remove();
    popOverlay(token);
    if (refocus) restoreFocus();
  };
  closeOpen = () => finish(true);
  overlay.addEventListener('click', (e) => {
    if (isBackdropClick(e, overlay)) finish(true);
  });

  const header = document.createElement('header');
  header.className = 'pmd-list-pick-header';
  const title = document.createElement('h2');
  title.textContent = 'Go to Card';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'pmd-list-pick-close';
  setIcon(closeBtn, 'close');
  closeBtn.title = 'Close';
  closeBtn.addEventListener('click', () => finish(true));
  header.append(title, closeBtn);
  dialog.appendChild(header);

  const input = document.createElement('input');
  input.type = 'search';
  input.className = 'pmd-list-pick-filter';
  input.placeholder = 'Type part of a tag, heading or cite…';
  input.setAttribute('aria-label', 'Find a card');
  input.spellcheck = false;
  input.autocomplete = 'off';
  dialog.appendChild(input);

  const scopeLabel = document.createElement('label');
  scopeLabel.className = 'pmd-goto-card-scope';
  const scope = document.createElement('input');
  scope.type = 'checkbox';
  scope.checked = searchAllDocs;
  scopeLabel.append(scope, ' All open documents');
  dialog.appendChild(scopeLabel);

  const list = document.createElement('div');
  list.className = 'pmd-list-pick-list';
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', 'Matching cards');
  dialog.appendChild(list);

  let rows: Row[] = [];
  let active = 0;
  const rowEls: HTMLButtonElement[] = [];

  const views = (): EditorView[] => {
    const own = origin ? [origin] : [];
    if (!searchAllDocs) return own;
    const others = getSpeechDocResolver()
      .allViews()
      .map((e) => e.view)
      .filter((v) => v !== origin && !v.isDestroyed);
    return [...own, ...others];
  };

  // Headings per view, collected once per open (the doc can't change while
  // the modal holds focus).
  const candidateCache = new Map<EditorView, HeadingEntry[]>();
  const candidatesFor = (v: EditorView): HeadingEntry[] => {
    let c = candidateCache.get(v);
    if (!c) {
      c = cardCandidates(v.state.doc);
      candidateCache.set(v, c);
    }
    return c;
  };

  const setActive = (i: number): void => {
    if (rowEls.length === 0) return;
    active = (i + rowEls.length) % rowEls.length;
    rowEls.forEach((el, j) => el.setAttribute('aria-selected', j === active ? 'true' : 'false'));
    rowEls[active]!.scrollIntoView({ block: 'nearest' });
  };

  const choose = (row: Row | undefined): void => {
    if (!row) return;
    finish(false);
    if (!jumpToHeading(row.view, row.match.entry.pos, row.match.entry.id)) restoreFocus();
  };

  const render = (): void => {
    const query = input.value;
    rows = [];
    for (const v of views()) {
      const label = v === origin ? null : (goToCardDocLabel(v) ?? 'Other document');
      for (const match of rankHeadings(query, candidatesFor(v), MAX_ROWS)) {
        rows.push({ view: v, match, docLabel: label });
      }
    }
    // Across documents, best first; the focused doc wins ties.
    if (query.trim() !== '') rows.sort((a, b) => b.match.score - a.match.score);
    rows = rows.slice(0, MAX_ROWS);
    rowEls.length = 0;
    list.replaceChildren();
    if (rows.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'pmd-list-pick-empty';
      empty.textContent = origin || searchAllDocs ? 'No matching cards.' : 'Open a document first.';
      list.appendChild(empty);
      return;
    }
    for (const row of rows) {
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'pmd-list-pick-row';
      el.setAttribute('role', 'option');
      const text = document.createElement('span');
      text.className = 'pmd-list-pick-row-text';
      const name = document.createElement('span');
      name.className = 'pmd-list-pick-row-name';
      name.textContent = row.match.entry.text;
      const sub = document.createElement('span');
      sub.className = 'pmd-list-pick-row-sub';
      const parts = [TYPE_LABEL[row.match.entry.type] ?? row.match.entry.type];
      if (row.match.entry.cite) parts.push(row.match.entry.cite);
      if (row.docLabel) parts.push(row.docLabel);
      sub.textContent = parts.join(' · ');
      text.append(name, sub);
      el.appendChild(text);
      el.addEventListener('mousedown', (e) => e.preventDefault());
      el.addEventListener('click', () => choose(row));
      list.appendChild(el);
      rowEls.push(el);
    }
    setActive(0);
  };

  input.addEventListener('input', render);
  scope.addEventListener('change', () => {
    searchAllDocs = scope.checked;
    render();
    input.focus();
  });

  removeKeys = installModalKeys(dialog, token, (e) => {
    if (e.key === 'Escape') {
      finish(true);
      return true;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      setActive(active + (e.key === 'ArrowDown' ? 1 : -1));
      return true;
    }
    if (e.key === 'Enter') {
      choose(rows[active]);
      return true;
    }
    return false;
  });

  document.body.appendChild(overlay);
  armDialogFocus(dialog, 'dialog', 'Go to Card');
  render();
  input.focus();
}

/**
 * The "Find this book" button on a Sources row and the small panel it
 * opens under the row (find-book.ts does the checking). The panel says
 * what it is checking, then lists the ways to get the book, best first,
 * with a line for what Open Library said. Links open in the user's browser
 * (only hosts in LINK_HOSTS); the user signs in there themselves. A second
 * click closes the panel and drops a late answer. Text is set with
 * textContent only.
 */

import type { Fetcher } from '../card-resolve.js';
import { panelHead } from './author-ui.js';
import { LINK_HOSTS, findBook, onHosts, type BookOption, type BookQuery, type FindBookResult, type RequestGate } from './find-book.js';

export interface FindBookUiDeps {
  fetch: Fetcher | null;
  openExternal: (url: string) => void;
  budgetMs?: number;
  /** Overrides the shared Open Library spacing (tests). */
  gate?: RequestGate;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function optionRow(o: BookOption, deps: FindBookUiDeps): HTMLElement {
  const li = el('li', `pmd-research-book-option pmd-research-book-${o.kind}`);
  const b = el('button', o.kind === 'search' ? 'pmd-research-sublink' : 'pmd-research-sublink pmd-research-sublink-primary', o.label);
  b.type = 'button';
  b.title = o.hint;
  b.addEventListener('click', () => {
    if (onHosts(o.url, LINK_HOSTS)) deps.openExternal(o.url);
  });
  li.append(b);
  if (o.hint) li.append(el('span', 'pmd-research-book-hint', o.hint));
  return li;
}

/** Fill `panel` with a finished check. */
export function renderFindBook(panel: HTMLElement, r: FindBookResult, deps: FindBookUiDeps): void {
  const status = panel.querySelector<HTMLElement>(':scope > .pmd-research-more-status');
  if (status) {
    status.textContent = r.openLibrary.note || 'Ways to get this book, best first:';
    status.classList.toggle('pmd-research-status-error', r.openLibrary.state === 'error' || r.openLibrary.state === 'timeout');
  }
  panel.dataset['openLibrary'] = r.openLibrary.state;
  panel.querySelector(':scope > .pmd-research-book-list')?.remove();
  panel.querySelector(':scope > .pmd-research-book-foot')?.remove();
  const ol = el('ol', 'pmd-research-more-list pmd-research-book-list');
  ol.append(...r.options.map((o) => optionRow(o, deps)));
  panel.append(ol, el('div', 'pmd-research-why pmd-research-book-foot', 'Links open in your browser. To borrow, Open Library and your library ask you to sign in there.'));
}

/** "Find this book" for `query`: toggles its panel under `row`. */
export function findBookButton(row: HTMLElement, query: BookQuery, deps: FindBookUiDeps): HTMLButtonElement {
  let panel: HTMLElement | null = null;
  let gen = 0;
  /** A settled answer (found or not), kept for this row. */
  let done: FindBookResult | null = null;
  const b = el('button', 'pmd-research-action pmd-research-more-btn pmd-research-find-book', 'Find this book');
  b.type = 'button';
  b.title = 'Open Library, libraries that hold it (WorldCat), Google Books';
  b.setAttribute('aria-expanded', 'false');
  b.addEventListener('click', () => {
    const mine = ++gen;
    if (panel) {
      panel.remove();
      panel = null;
      b.setAttribute('aria-expanded', 'false');
      return;
    }
    const p = el('div', 'pmd-research-more pmd-research-book');
    p.setAttribute('role', 'region');
    p.setAttribute('aria-label', 'Find this book');
    p.append(panelHead('Find this book', () => b.click()));
    const status = el('div', 'pmd-research-status pmd-research-more-status', deps.fetch ? 'Checking Open Library…' : '');
    status.setAttribute('aria-live', 'polite');
    p.append(status);
    p.dataset['openLibrary'] = 'checking';
    panel = p;
    row.append(p);
    b.setAttribute('aria-expanded', 'true');
    // Reopening shows the last answer again instead of asking twice.
    if (done) {
      renderFindBook(p, done, deps);
      return;
    }
    void findBook(query, { fetch: deps.fetch, ...(deps.budgetMs !== undefined ? { budgetMs: deps.budgetMs } : {}), ...(deps.gate ? { gate: deps.gate } : {}) }).then((r) => {
      if (r.openLibrary.state === 'found' || r.openLibrary.state === 'none') done = r;
      if (mine !== gen || panel !== p) return;
      renderFindBook(p, r, deps);
    });
  });
  return b;
}

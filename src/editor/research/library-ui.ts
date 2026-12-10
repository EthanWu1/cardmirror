/**
 * Research panel: the library databases section (HCPL through EZproxy).
 *
 * One search per enabled database runs only when the user runs a Research
 * search (main paces and caps it; see apps/desktop/src/library-service.ts).
 * Results are listed with their database as the source label. "Open"
 * shows the document in the library window; "Cut a card" reads that page
 * and opens Card from URL on the preview, with the cite the vendor page
 * gives (original publication and author) and the shared clean-up applied.
 *
 * Every vendor field is set with textContent: nothing from a vendor page
 * is ever parsed into this document as HTML.
 */

import type { EditorView } from 'prosemirror-view';
import { settings } from '../settings.js';
import { parseLooseDate } from '../article-extract.js';
import { openCardFromUrl, type CardFromUrlOptions } from '../card-from-url-ui.js';
import { databaseOn, libraryApi, type DbResult, type LibraryApi } from './library-api.js';
import { parseResults, readLibraryDocument, type LibraryHit } from './library-parse.js';
import './library.css';

export interface LibrarySectionDeps {
  api?: LibraryApi | null;
  openCard?: (view: EditorView, opts: CardFromUrlOptions) => void;
}

export interface LibrarySection {
  el: HTMLElement;
  /** Run the library half of a Research search the user typed. */
  search(query: string): void;
  /** The panel closed or a newer search started. */
  cancel(): void;
}

export const SIGN_IN_LINE = 'Sign in to HCPL to include library databases';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function btn(cls: string, text: string, onClick: () => void, title?: string): HTMLButtonElement {
  const b = el('button', cls, text);
  b.type = 'button';
  if (title) b.title = title;
  b.addEventListener('click', onClick);
  return b;
}

/** Messages for databases that did not answer with results. */
export function problemLines(results: readonly DbResult[]): string[] {
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const r of results) {
    if ((r.status === 'blocked' || r.status === 'stopped' || r.status === 'error') && r.message && !seen.has(r.message)) {
      seen.add(r.message);
      lines.push(r.message);
    }
  }
  return lines;
}

export function createLibrarySection(view: EditorView, deps: LibrarySectionDeps = {}): LibrarySection | null {
  const api = deps.api === undefined ? libraryApi() : deps.api;
  if (!api) return null;
  const openCard = deps.openCard ?? openCardFromUrl;

  const root = el('section', 'pmd-research-library');
  root.setAttribute('aria-label', 'Library databases');
  root.hidden = true;
  const head = el('div', 'pmd-research-library-head');
  const status = el('div', 'pmd-research-status pmd-research-library-status');
  status.setAttribute('aria-live', 'polite');
  const lines = el('div', 'pmd-research-notes pmd-research-library-lines');
  const list = el('ol', 'pmd-research-results pmd-research-library-results');
  list.setAttribute('aria-label', 'Library results');
  root.append(head, status, lines, list);

  let gen = 0;
  let unsubscribe: (() => void) | null = null;

  const setStatus = (t: string): void => {
    status.textContent = t;
  };

  function signInLine(): void {
    lines.replaceChildren();
    const row = el('div', 'pmd-research-note pmd-research-library-signin');
    row.append(
      document.createTextNode(`${SIGN_IN_LINE} `),
      btn('pmd-research-link', 'Sign in', () => void api!.librarySignIn(), 'Opens the HCPL sign-in window; you sign in there yourself'),
    );
    lines.append(row);
    if (!unsubscribe && api!.onLibraryChanged) {
      unsubscribe = api!.onLibraryChanged(() => {
        void api!.libraryStatus().then((st) => {
          if (st.signedIn === 'yes' && root.querySelector('.pmd-research-library-signin')) {
            lines.replaceChildren(el('div', 'pmd-research-note', 'Signed in to HCPL. Search again to include library databases.'));
          }
        });
      });
    }
  }

  function headRow(): void {
    head.replaceChildren(
      el('span', 'pmd-research-library-title', 'Library databases (HCPL)'),
      btn('pmd-research-link', 'Cut a card from the library window', () => void cut(null), 'Takes the article open in the library window into Card from URL'),
    );
  }

  async function cut(hit: LibraryHit | null): Promise<void> {
    setStatus(hit ? 'Opening the article in the library window…' : 'Reading the library window…');
    let r: Awaited<ReturnType<LibraryApi['libraryCut']>>;
    try {
      r = await api!.libraryCut(hit ? hit.url : null);
    } catch {
      setStatus('Could not read the library window.');
      return;
    }
    if (!r.ok) {
      setStatus(r.error);
      return;
    }
    const art = readLibraryDocument(r.html, r.url);
    if (hit) {
      if (!art.meta.title) art.meta.title = hit.title;
      if (!art.meta.publication) art.meta.publication = hit.publication;
      if (art.meta.authors.length === 0) art.meta.authors = hit.authors.map((name) => ({ name, qual: '' }));
      if (!art.meta.date && hit.date) art.meta.date = parseLooseDate(hit.date);
    }
    if (art.paragraphs.length === 0) {
      setStatus('No article text on that page. Open the full text in the library window, then use "Cut a card from the library window".');
      return;
    }
    setStatus('');
    openCard(view, {
      article: {
        article: { ...art, unchecked: [] },
        origin: { kind: 'page', label: `From ${hit?.source ?? 'the library window'} through HCPL`, note: '' },
      },
    });
  }

  function renderHit(h: LibraryHit): HTMLElement {
    const li = el('li', 'pmd-research-result pmd-research-library-result');
    const src = el('span', 'pmd-research-badge pmd-research-library-source', h.source);
    const title = el('div', 'pmd-research-title', h.title);
    const by = [h.authors.slice(0, 3).join(', ') + (h.authors.length > 3 ? ' et al.' : ''), h.publication, h.date].filter((x) => x.trim()).join(' · ');
    li.append(src, title);
    if (by) li.append(el('div', 'pmd-research-authors', by));
    if (h.snippet) li.append(el('p', 'pmd-research-library-snippet', h.snippet));
    const actions = el('div', 'pmd-research-actions');
    actions.append(
      btn('pmd-research-action', 'Open', () => void api!.libraryOpen(h.url), 'Opens the document in the library window'),
      btn('pmd-research-action pmd-research-cut', 'Cut a card', () => void cut(h), 'Opens the document, then Card from URL with its text and cite'),
    );
    li.append(actions);
    return li;
  }

  async function run(query: string, my: number): Promise<void> {
    const st = await api!.libraryStatus();
    if (my !== gen) return;
    const ids = st.databases.filter(databaseOn).map((d) => d.id);
    if (ids.length === 0) {
      root.hidden = true;
      return;
    }
    // Re-read the switch: it may have been turned off while status loaded.
    if (!settings.get('librarySearch')) {
      root.hidden = true;
      return;
    }
    await api!.libraryConfigure(true);
    if (my !== gen) return;
    root.hidden = false;
    headRow();
    lines.replaceChildren();
    list.replaceChildren();
    setStatus('Searching library databases…');
    const reply = await api!.librarySearch(query, ids);
    if (my !== gen) return;
    if (reply.status === 'off') {
      root.hidden = true;
      return;
    }
    if (reply.status === 'signed-out') {
      setStatus('');
      signInLine();
      return;
    }
    const hits: LibraryHit[] = [];
    for (const r of reply.results) {
      if (r.status !== 'ok' || !r.html || !r.finalUrl) continue;
      hits.push(...parseResults(r.html, r.finalUrl, r.vendor, r.dbId, r.label));
    }
    const problems = problemLines(reply.results);
    lines.replaceChildren(...problems.map((p) => el('div', 'pmd-research-note', p)));
    if (reply.results.some((r) => r.status === 'signed-out')) signInLine();
    list.replaceChildren(...hits.map(renderHit));
    const answered = reply.results.filter((r) => r.status === 'ok').length;
    setStatus(hits.length ? `${hits.length} library result${hits.length === 1 ? '' : 's'} from ${answered} database${answered === 1 ? '' : 's'}` : answered ? 'Nothing found in the library databases.' : '');
  }

  return {
    el: root,
    search(query: string): void {
      const my = ++gen;
      if (!settings.get('librarySearch') || !query.trim()) {
        root.hidden = true;
        return;
      }
      void run(query, my).catch(() => {
        if (my === gen) setStatus('Library search failed.');
      });
    },
    cancel(): void {
      gen++;
      void api.libraryCancel?.().catch(() => {});
      unsubscribe?.();
      unsubscribe = null;
    },
  };
}

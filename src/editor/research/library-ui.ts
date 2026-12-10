/**
 * Research panel: the library databases (HCPL through EZproxy).
 *
 * One search per enabled database runs only when the user runs a Research
 * search (main paces and caps it; see apps/desktop/src/library-service.ts).
 * Duplicates are merged: the same item from two databases shows once with
 * both sources, and an item that is also a paper in the main ranked list
 * folds into that paper's row ("Also in HCPL: …"). The rest are listed in
 * this section with their database as the source label.
 *
 * Why the rest are not woven into the ranked list: that list is rebuilt
 * wholesale on every partial answer and re-rank, its score (citations,
 * venue, free copy, recency) does not exist for vendor results, and its
 * row actions (publisher page, References, Cited by) would send proxied
 * links where they must not go. Folding duplicates gives the dedupe
 * without inventing a rank.
 *
 * "Open" shows the document in the library window; "Cut a card" reads that
 * page and opens Card from URL on the preview, with the cite the vendor
 * page gives (original publication and author) and the shared clean-up.
 * Every vendor field is set with textContent, never parsed as HTML.
 */

import type { EditorView } from 'prosemirror-view';
import { settings } from '../settings.js';
import { parseLooseDate } from '../article-extract.js';
import { openCardFromUrl, type CardFromUrlOptions } from '../card-from-url-ui.js';
import { databaseOn, installLibraryAutoEnable, libraryApi, libraryPrefixSet, noteLibraryStatus, type DbResult, type LibraryApi } from './library-api.js';
import { matchKeys, mergeHits, parseResults, readLibraryDocument, yearOf, type LibraryHit } from './library-parse.js';
import './library.css';

export interface LibrarySectionDeps {
  api?: LibraryApi | null;
  openCard?: (view: EditorView, opts: CardFromUrlOptions) => void;
}

export interface PaperKey {
  title: string;
  year: number | null;
  doi: string;
}

export interface LibrarySection {
  el: HTMLElement;
  /** Run the library half of a Research search the user typed. */
  search(query: string): void;
  /** The main list was (re)drawn: `rows` are its <li>s for `papers`, in order. */
  setPapers(list: HTMLElement, papers: readonly PaperKey[]): void;
  /** Drop the library results (a search on another tab). */
  clear(): void;
  /** The panel closed. */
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

const sourceText = (h: LibraryHit): string => h.sources.map((s) => s.label).join(' · ');

export function createLibrarySection(view: EditorView, deps: LibrarySectionDeps = {}): LibrarySection | null {
  const api = deps.api === undefined ? libraryApi() : deps.api;
  if (!api) return null;
  const openCard = deps.openCard ?? openCardFromUrl;
  installLibraryAutoEnable(api);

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
  let hits: LibraryHit[] = [];
  let paperList: HTMLElement | null = null;
  let papers: readonly PaperKey[] = [];
  let answered = 0;

  const setStatus = (t: string): void => {
    status.textContent = t;
  };

  function signInLine(): void {
    // Only for a user who set the library sign-in link.
    if (!libraryPrefixSet()) {
      root.hidden = list.childElementCount === 0 && lines.childElementCount === 0;
      return;
    }
    root.hidden = false;
    const row = el('div', 'pmd-research-note pmd-research-library-signin');
    row.append(
      document.createTextNode(`${SIGN_IN_LINE} `),
      btn('pmd-research-link', 'Sign in', () => void api!.librarySignIn(), 'Opens the HCPL sign-in window; you sign in there yourself'),
    );
    lines.append(row);
    if (!unsubscribe && api!.onLibraryChanged) {
      unsubscribe = api!.onLibraryChanged(() => {
        void api!.libraryStatus().then((st) => {
          noteLibraryStatus(st);
          const line = root.querySelector('.pmd-research-library-signin');
          if (st.signedIn === 'yes' && line) line.replaceWith(el('div', 'pmd-research-note', 'Signed in to HCPL. Search again to include library databases.'));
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

  async function cut(hit: LibraryHit | null, url = hit?.url ?? null): Promise<void> {
    setStatus(hit ? 'Opening the article in the library window…' : 'Reading the library window…');
    let r: Awaited<ReturnType<LibraryApi['libraryCut']>>;
    try {
      r = await api!.libraryCut(url);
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

  function actions(h: LibraryHit): HTMLElement {
    const box = el('div', 'pmd-research-actions');
    box.append(
      btn('pmd-research-action', 'Open', () => void api!.libraryOpen(h.url), 'Opens the document in the library window'),
      btn('pmd-research-action pmd-research-cut', 'Cut a card', () => void cut(h), 'Opens the document, then Card from URL with its text and cite'),
    );
    return box;
  }

  function renderHit(h: LibraryHit): HTMLElement {
    const li = el('li', 'pmd-research-result pmd-research-library-result');
    const src = el('span', 'pmd-research-badge pmd-research-library-source', sourceText(h));
    const title = el('div', 'pmd-research-title', h.title);
    const by = [h.authors.slice(0, 3).join(', ') + (h.authors.length > 3 ? ' et al.' : ''), h.publication, h.date].filter((x) => x.trim()).join(' · ');
    li.append(src, title);
    if (by) li.append(el('div', 'pmd-research-authors', by));
    if (h.snippet) li.append(el('p', 'pmd-research-library-snippet', h.snippet));
    li.append(actions(h));
    return li;
  }

  /** Fold hits that match a main-list paper into its row; list the rest here. */
  function draw(): void {
    paperList?.querySelectorAll('.pmd-research-library-also').forEach((n) => n.remove());
    const rows = paperList ? Array.from(paperList.children) : [];
    const index = new Map<string, number>();
    papers.forEach((p, i) => {
      for (const k of matchKeys(p.doi, p.title, p.year)) if (!index.has(k)) index.set(k, i);
    });
    const rest: LibraryHit[] = [];
    let folded = 0;
    for (const h of hits) {
      const i = matchKeys(h.doi, h.title, yearOf(h.date))
        .map((k) => index.get(k))
        .find((x) => x !== undefined);
      const row = i === undefined ? undefined : rows[i];
      if (!row) {
        rest.push(h);
        continue;
      }
      folded++;
      const also = el('div', 'pmd-research-library-also');
      also.append(el('span', 'pmd-research-badge pmd-research-library-source', `Also in HCPL: ${sourceText(h)}`), actions(h));
      row.append(also);
    }
    list.replaceChildren(...rest.map(renderHit));
    const total = hits.length;
    setStatus(
      total
        ? `${total} library result${total === 1 ? '' : 's'} from ${answered} database${answered === 1 ? '' : 's'}${folded ? ` (${folded} shown with the papers above)` : ''}`
        : answered
          ? 'Nothing found in the library databases.'
          : '',
    );
  }

  function reset(): void {
    hits = [];
    answered = 0;
    lines.replaceChildren();
    list.replaceChildren();
    head.replaceChildren();
    setStatus('');
    paperList?.querySelectorAll('.pmd-research-library-also').forEach((n) => n.remove());
    root.hidden = true;
  }

  async function run(query: string, my: number): Promise<void> {
    const st = await api!.libraryStatus();
    if (my !== gen) return;
    noteLibraryStatus(st);
    const ids = st.databases.filter(databaseOn).map((d) => d.id);
    // Re-read the switch: it may have changed while status loaded.
    if (ids.length === 0 || !settings.get('librarySearch')) return;
    await api!.libraryConfigure(true);
    if (my !== gen) return;
    root.hidden = false;
    headRow();
    setStatus('Searching library databases…');
    const reply = await api!.librarySearch(query, ids);
    if (my !== gen) return;
    if (reply.status === 'off') {
      reset();
      return;
    }
    if (reply.status === 'signed-out') {
      setStatus('');
      head.replaceChildren();
      root.hidden = true;
      signInLine();
      return;
    }
    const raw: LibraryHit[] = [];
    for (const r of reply.results) {
      if (r.status !== 'ok' || !r.html || !r.finalUrl) continue;
      raw.push(...parseResults(r.html, r.finalUrl, r.vendor, r.dbId, r.label));
    }
    hits = mergeHits(raw);
    answered = reply.results.filter((r) => r.status === 'ok').length;
    lines.replaceChildren(...problemLines(reply.results).map((p) => el('div', 'pmd-research-note', p)));
    if (reply.results.some((r) => r.status === 'signed-out')) signInLine();
    draw();
  }

  return {
    el: root,
    search(query: string): void {
      const my = ++gen;
      reset();
      if (!query.trim()) return;
      if (!settings.get('librarySearch')) {
        // Off and never chosen: offer the sign-in (no request is made).
        if (!settings.get('librarySearchChosen')) signInLine();
        return;
      }
      void run(query, my).catch(() => {
        if (my === gen) setStatus('Library search failed.');
      });
    },
    setPapers(listEl: HTMLElement, keys: readonly PaperKey[]): void {
      paperList = listEl;
      papers = keys;
      if (hits.length) draw();
    },
    clear(): void {
      gen++;
      void api.libraryCancel?.().catch(() => {});
      reset();
    },
    cancel(): void {
      gen++;
      void api.libraryCancel?.().catch(() => {});
      unsubscribe?.();
      unsubscribe = null;
    },
  };
}

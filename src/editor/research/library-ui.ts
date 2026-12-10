/**
 * Research panel: the library databases (HCPL through EZproxy).
 *
 * One search per enabled database runs only when the user runs a Research
 * search (main paces and caps it; see apps/desktop/src/library-service.ts).
 * Library results arrive late, like the slow policy sources, and join the
 * main results list the same way: below what is already ranked, so the
 * list the user reads does not jump. Duplicates are merged: the same item
 * from two databases shows once with both sources, and an item that is
 * also in the main list folds into that row ("Also in HCPL: …"). The rest
 * are appended as library rows labelled with their databases. The ranked
 * list is redrawn on every answer and re-rank; each redraw calls
 * setPapers, which folds and appends again.
 *
 * Library rows are not given a rank score: citations, venue, free copy and
 * recency do not exist for vendor results. They also keep their own
 * actions (Open in the library window, Cut a card), never the publisher
 * page or References / Cited by, so proxied links stay in the library
 * window. This section keeps only the header, status and sign-in lines.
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
import { actionRail, btn, el, moreToggle, railLast } from './research-row.js';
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
  /** The main list was (re)drawn: its first <li>s are `papers`, in order.
   *  null: the list on screen is not a search (References / Cited by). */
  setPapers(list: HTMLElement | null, papers: readonly PaperKey[]): void;
  /** Drop the library results (a search on another tab). */
  clear(): void;
  /** The panel closed. */
  cancel(): void;
}

export const SIGN_IN_LINE = 'Sign in to HCPL to include library databases';

/** The sign-in hint was dismissed (this window's session). */
let signInDismissed = false;

/** Test hook: show the sign-in hint again. */
export function __resetSignInHintForTests(): void {
  signInDismissed = false;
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

  /** `offer`: library search is off and never chosen, so this only offers
   *  it; dismissed, that offer stays away for the session. A search that
   *  found the session signed out always says so. */
  function signInLine(offer = false): void {
    // Only for a user who set the library sign-in link.
    if (!libraryPrefixSet()) {
      root.hidden = list.childElementCount === 0 && lines.childElementCount === 0;
      return;
    }
    // A quiet hint, not a warning.
    if (offer && signInDismissed) {
      root.hidden = list.childElementCount === 0 && lines.childElementCount === 0;
      return;
    }
    root.hidden = false;
    const row = el('div', 'pmd-research-library-signin');
    const dismiss = btn('pmd-research-hint-dismiss', '×', () => {
      signInDismissed = true;
      row.remove();
      root.hidden = list.childElementCount === 0 && lines.childElementCount === 0 && !status.textContent;
    }, 'Hide this hint');
    dismiss.setAttribute('aria-label', 'Hide the HCPL sign-in hint');
    row.append(
      el('span', 'pmd-research-library-signin-text', `${SIGN_IN_LINE}.`),
      btn('pmd-research-link', 'Sign in', () => void api!.librarySignIn(), 'Opens the HCPL sign-in window; you sign in there yourself'),
      dismiss,
    );
    lines.append(row);
    if (!unsubscribe && api!.onLibraryChanged) {
      unsubscribe = api!.onLibraryChanged(() => {
        void api!.libraryStatus().then((st) => {
          noteLibraryStatus(st);
          const line = root.querySelector('.pmd-research-library-signin');
          if (st.signedIn === 'yes' && line) line.replaceWith(el('div', 'pmd-research-library-signin', 'Signed in to HCPL. Search again to include library databases.'));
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

  const openBtn = (h: LibraryHit, cls = 'pmd-research-action'): HTMLButtonElement =>
    btn(cls, 'Open', () => void api!.libraryOpen(h.url), 'Opens the document in the library window');
  const cutBtn = (h: LibraryHit, cls = 'pmd-research-action pmd-research-cut'): HTMLButtonElement =>
    btn(cls, 'Cut a card', () => void cut(h), 'Opens the document, then Card from URL with its text and cite');

  function renderHit(h: LibraryHit): HTMLElement {
    const li = el('li', 'pmd-research-result pmd-research-library-result');
    li.dataset['group'] = 'library';
    const title = btn('pmd-research-title pmd-research-title-link', h.title, () => void api!.libraryOpen(h.url), 'Opens the document in the library window');
    const meta = el('div', 'pmd-research-meta');
    meta.append(el('span', 'pmd-research-badge pmd-research-library-source', sourceText(h)));
    const lead = h.authors[0] ? `${h.authors[0]}${h.authors.length > 1 ? ' et al.' : ''}` : '';
    if (lead) meta.append(el('span', 'pmd-research-authors', lead));
    const all = h.authors.length > 1 ? el('div', 'pmd-research-authors-full', h.authors.join('; ')) : null;
    if (all) meta.append(moreToggle(all));
    li.append(actionRail(cutBtn(h), [openBtn(h)]), title, meta);
    if (all) li.append(all);
    const outlet = [h.date, h.publication].filter((x) => x.trim()).join(' · ');
    if (outlet) li.append(el('div', 'pmd-research-why', outlet));
    if (h.snippet) li.append(el('p', 'pmd-research-library-snippet', h.snippet));
    return railLast(li);
  }

  /** Take back what draw() put into the main list. */
  function unplace(): void {
    paperList?.querySelectorAll('.pmd-research-library-also, .pmd-research-library-result').forEach((n) => n.remove());
  }

  /** Fold hits that match a main-list row into it; append the rest below the ranked rows. */
  function draw(): void {
    unplace();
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
      also.append(
        el('span', 'pmd-research-library-also-text', `Also in HCPL: ${sourceText(h)}`),
        openBtn(h, 'pmd-research-sublink'),
        cutBtn(h, 'pmd-research-sublink pmd-research-sublink-primary'),
      );
      row.append(also);
    }
    // In the main list when one is shown; here while References / Cited by is open.
    if (paperList) {
      paperList.append(...rest.map(renderHit));
      list.replaceChildren();
    } else list.replaceChildren(...rest.map(renderHit));
    const total = hits.length;
    setStatus(
      total
        ? `${total} library result${total === 1 ? '' : 's'} from ${answered} database${answered === 1 ? '' : 's'}, listed with the results${folded ? ` (${folded} already there)` : ''}`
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
    unplace();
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
        if (!settings.get('librarySearchChosen')) signInLine(true);
        return;
      }
      void run(query, my).catch(() => {
        if (my === gen) setStatus('Library search failed.');
      });
    },
    setPapers(listEl: HTMLElement | null, keys: readonly PaperKey[]): void {
      if (listEl !== paperList) unplace();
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

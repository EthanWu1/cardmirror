/**
 * The Research panel's Cards tab: cards other teams already cut on the
 * topic, from openCaselist (research-cards.ts does the searching and
 * reading). Each card shows its tag, cite, team and school and its first
 * lines, with Insert (at the cursor, as a real card with its underline,
 * highlight, emphasis and cite kept) and Copy.
 *
 * Results load only when the user asks: opening the tab, the Find cards
 * button, or Search while the tab is open. Signed out, the tab shows one
 * line and a button that opens Scout's own sign-in dialog; nothing here
 * asks for or keeps a credential. Every text from openCaselist is set as
 * text (textContent), never as HTML.
 */

import type { Node as PMNode } from 'prosemirror-model';
import type { EditorView } from 'prosemirror-view';
import { showToast } from '../toast.js';
import { writeClipboardHtml, CLIPBOARD_BUSY_MESSAGE } from '../clipboard-write.js';
import { serializeNodesForClipboard } from '../clipboard-slice.js';
import { insertCardsNear, type InsertResult } from '../browser-ext/insert-cards.js';
import { CaselistError } from '../caselist/caselist-api.js';
import { caselistClient, isCaselistSignedIn } from '../caselist/caselist-session.js';
import { assertSafeDocxSize, placeableCard, timeLeft } from '../caselist/scout-cards.js';
import {
  cleanCaselistQuery,
  DOCS_PER_LOAD,
  isRecoverable,
  MAX_CARDS,
  readCardsFrom,
  searchCaselistFiles,
  type CardsDeps,
  type CaselistHit,
  type FoundCard,
} from './research-cards.js';
import { mountCardLibraryResults } from './card-library-ui.js';
import './research-cards.css';

export interface CardsUiDeps extends CardsDeps {
  signedIn: () => boolean;
  /** Scout's sign-in dialog; true when the user signed in. */
  signIn: () => Promise<boolean>;
  insert: (view: EditorView, card: PMNode) => InsertResult;
  copy: (view: EditorView, card: PMNode) => Promise<boolean>;
}

export interface CardsTabOptions {
  view: EditorView;
  form: HTMLFormElement;
  input: HTMLInputElement;
  /** The papers view's elements, in order; they move into the Papers tab. */
  papers: HTMLElement[];
  /** False when this edition cannot go online (the tab says `offNote`). */
  enabled: boolean;
  offNote?: string;
  deps?: Partial<CardsUiDeps>;
}

function defaultDeps(): CardsUiDeps {
  const client = caselistClient();
  return {
    search: (q) => client.search(q),
    download: (path) => client.download(path),
    parse: async (bytes) => {
      assertSafeDocxSize(bytes);
      const { openDocxOffThread } = await import('../docx-open.js');
      return (await openDocxOffThread(bytes)).doc;
    },
    signedIn: isCaselistSignedIn,
    signIn: async () => (await import('../caselist/caselist-ui.js')).promptCaselistSignIn(),
    insert: (view, card) => insertCardsNear(view, [card], view.state.selection.head),
    copy: async (view, card) => {
      const { html, text } = serializeNodesForClipboard(view, [card]);
      return writeClipboardHtml(html, text);
    },
  };
}

/** This window's last cards, so reopening the panel shows them without asking again. */
interface CardsState {
  query: string;
  hits: CaselistHit[] | null;
  /** Hits already tried. */
  offset: number;
  /** Hits that failed once (signed out, offline, …): tried again first, once. */
  retry: CaselistHit[];
  retried: Set<string>;
  cards: FoundCard[];
  seen: Set<string>;
  read: number;
  failed: number;
}
let last: CardsState | null = null;

/** Tests only: forget the last cards. */
export function __resetCardsTabForTests(): void {
  last = null;
}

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

const INSERT_MESSAGES: Record<InsertResult, string> = {
  ok: 'Card inserted.',
  'read-mode': 'This document is in read mode. Leave read mode to insert the card.',
  refused: 'This document can’t be edited here, so the card was not inserted.',
};

/** Add the Papers / Cards tabs to the Research panel. */
export function mountCardsTab(o: CardsTabOptions): { destroy: () => void } {
  const deps: CardsUiDeps = { ...defaultDeps(), ...(o.deps ?? {}) };
  const first = o.papers[0];
  const parent = first?.parentElement;
  if (!first || !parent) return { destroy: () => {} };

  // ---- tabs
  const tabs = el('div', 'pmd-research-tabs');
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', 'Results');
  const papersTab = el('button', 'pmd-research-tab', 'Papers');
  const cardsTab = el('button', 'pmd-research-tab', 'Cards on this');
  const papersPane = el('div', 'pmd-research-pane');
  const cardsPane = el('div', 'pmd-research-pane pmd-research-cards');
  for (const [tab, pane, id] of [
    [papersTab, papersPane, 'papers'],
    [cardsTab, cardsPane, 'cards'],
  ] as const) {
    tab.type = 'button';
    tab.setAttribute('role', 'tab');
    tab.id = `pmd-research-tab-${id}`;
    pane.id = `pmd-research-pane-${id}`;
    pane.setAttribute('role', 'tabpanel');
    pane.setAttribute('aria-labelledby', tab.id);
    tab.setAttribute('aria-controls', pane.id);
  }
  tabs.append(papersTab, cardsTab);
  parent.insertBefore(tabs, first);
  parent.insertBefore(papersPane, first);
  papersPane.append(...o.papers);
  papersPane.after(cardsPane);

  // ---- cards pane
  const intro = el(
    'p',
    'pmd-research-cards-intro',
    'Cards other teams already cut on this topic, from open-source documents on openCaselist. Insert one as a card, formatting kept.',
  );
  const signInRow = el('div', 'pmd-research-cards-signin');
  signInRow.append(
    el('span', undefined, 'Sign in to openCaselist to see cards other teams cut on this. '),
    btn('pmd-research-link', 'Sign in', () => void signIn()),
  );
  signInRow.hidden = true;
  const findRow = el('div', 'pmd-research-cards-find');
  const findBtn = btn('pmd-research-action pmd-research-cut', 'Find cards', () => void run(true), 'Searches openCaselist for this topic');
  findRow.append(findBtn);
  const status = el('div', 'pmd-research-status');
  status.setAttribute('aria-live', 'polite');
  const list = el('ol', 'pmd-research-results pmd-research-card-results');
  list.setAttribute('aria-label', 'Cards');
  const moreBtn = btn('pmd-research-action', 'Read more documents', () => void run(false));
  moreBtn.hidden = true;
  cardsPane.append(intro, signInRow, findRow, status, list, moreBtn);
  // The local card library comes first and searches as the user types.
  const library = o.enabled ? mountCardLibraryResults({ pane: cardsPane, input: o.input, form: o.form, view: o.view, insert: deps.insert, copy: deps.copy }) : null;

  let alive = true;
  let gen = 0;
  let busy = false;

  const setStatus = (msg: string, tone: 'info' | 'error' = 'info'): void => {
    status.textContent = msg;
    status.classList.toggle('pmd-research-status-error', tone === 'error');
  };

  const select = (which: 'papers' | 'cards'): void => {
    const cards = which === 'cards';
    papersTab.setAttribute('aria-selected', String(!cards));
    cardsTab.setAttribute('aria-selected', String(cards));
    papersTab.tabIndex = cards ? -1 : 0;
    cardsTab.tabIndex = cards ? 0 : -1;
    papersPane.hidden = cards;
    cardsPane.hidden = !cards;
  };

  const showSignedOut = (): boolean => {
    const out = !deps.signedIn();
    signInRow.hidden = !out;
    return out;
  };

  async function signIn(): Promise<void> {
    const ok = await deps.signIn();
    if (!alive || !ok) return;
    showSignedOut();
    void run(true);
  }

  function renderCard(c: FoundCard): HTMLElement {
    const li = el('li', 'pmd-research-result pmd-research-card');
    li.append(el('div', 'pmd-research-title', c.tag || '(no tag)'));
    if (c.cite) li.append(el('div', 'pmd-research-authors pmd-research-card-cite', c.cite));
    if (c.source) li.append(el('div', 'pmd-research-why pmd-research-card-source', c.source));
    if (c.preview) li.append(el('p', 'pmd-research-card-preview', c.preview));
    const actions = el('div', 'pmd-research-actions');
    actions.append(
      btn('pmd-research-action pmd-research-cut', 'Insert', () => showToast(INSERT_MESSAGES[deps.insert(o.view, placeableCard(c.node))]), 'Inserts the card at the cursor'),
      btn('pmd-research-action', 'Copy', () => {
        void deps.copy(o.view, placeableCard(c.node)).then((ok) => showToast(ok ? 'Card copied.' : CLIPBOARD_BUSY_MESSAGE));
      }),
    );
    li.append(actions);
    return li;
  }

  const summary = (s: CardsState): string => {
    const n = s.cards.length;
    const docs = `${s.read} document${s.read === 1 ? '' : 's'}`;
    if (n === 0) return `No cards on this in the ${docs} read so far.`;
    return `${n} card${n === 1 ? '' : 's'} from ${docs}.`;
  };

  const render = (s: CardsState): void => {
    list.replaceChildren(...s.cards.slice(0, MAX_CARDS).map(renderCard));
    const rest = s.hits ? s.hits.length - s.offset + s.retry.length : 0;
    moreBtn.hidden = rest <= 0 || s.cards.length >= MAX_CARDS;
    moreBtn.textContent = `Read ${Math.min(DOCS_PER_LOAD, rest)} more document${Math.min(DOCS_PER_LOAD, rest) === 1 ? '' : 's'}`;
  };

  const setBusy = (b: boolean): void => {
    busy = b;
    findBtn.disabled = b;
    moreBtn.disabled = b;
  };

  /** `fresh`: a new search for what is in the box (reuses the last
   *  results when it is the same topic); else read the next documents. */
  async function run(fresh: boolean): Promise<void> {
    if (!o.enabled || !alive) return;
    const q = cleanCaselistQuery(o.input.value);
    if (!q) {
      setStatus('Type a topic in the search box first.', 'error');
      o.input.focus();
      return;
    }
    if (showSignedOut()) {
      setStatus('');
      return;
    }
    // A load for this topic is already running: let it finish.
    if (busy && (!fresh || last?.query === q)) return;
    const my = ++gen;
    const stale = (): boolean => !alive || my !== gen;
    let s = last;
    if (s && s.query === q && fresh && s.hits && s.offset > 0 && s.retry.length === 0) {
      // This topic is loaded already: show it, ask nothing.
      render(s);
      setStatus(summary(s));
      return;
    }
    if (!s || s.query !== q) {
      s = { query: q, hits: null, offset: 0, retry: [], retried: new Set(), cards: [], seen: new Set(), read: 0, failed: 0 };
      last = s;
      list.replaceChildren();
      moreBtn.hidden = true;
    }
    const state = s;
    setBusy(true);
    try {
      if (!state.hits) {
        setStatus('Searching openCaselist…');
        const hits = await searchCaselistFiles(q, deps, stale, (ms) =>
          setStatus(`Waiting for openCaselist’s search limit (${timeLeft(ms) || 'a few seconds'})…`),
        );
        if (stale() || !hits) return;
        state.hits = hits;
      }
      // Documents that failed last time first (once), then the next new ones.
      const retry = state.retry.slice(0, DOCS_PER_LOAD);
      const next = state.hits.slice(state.offset, state.offset + DOCS_PER_LOAD - retry.length);
      const batch = [...retry, ...next];
      if (state.hits.length === 0) {
        setStatus('No open-source documents on openCaselist match this. Try other words.');
        return;
      }
      if (batch.length === 0) {
        render(state);
        setStatus(`${summary(state)} Every matching document has been read.`);
        return;
      }
      const load = await readCardsFrom(batch, q, deps, state.seen, stale, (done, total, waitingMs, etaMs) => {
        const left = timeLeft(etaMs);
        const wait = waitingMs > 0 ? ' Waiting for openCaselist’s download limit.' : '';
        setStatus(`Reading document ${Math.min(done + 1, total)} of ${total}…${wait}${left ? ` (${left})` : ''}`);
      });
      if (stale() || !load) return;
      state.offset += next.length;
      for (const h of retry) state.retried.add(h.downloadPath);
      state.retry = [
        ...state.retry.slice(retry.length),
        // Only failures that can go better (signed out, offline, slowed
        // down); a missing, refused, unreadable or oversized file is not
        // downloaded again.
        ...next.filter(
          (h) =>
            load.failures.some((f) => f.path === h.downloadPath && isRecoverable(f.kind)) && !state.retried.has(h.downloadPath),
        ),
      ];
      state.cards.push(...load.cards);
      state.cards.sort((a, b) => b.score - a.score);
      state.read += load.read;
      state.failed += load.failed;
      render(state);
      const failed = load.failed > 0 ? ` ${load.failed} could not be read (${load.reason || 'error'}).` : '';
      setStatus(`${summary(state)}${failed}`, load.read === 0 && load.failed > 0 ? 'error' : 'info');
      showSignedOut();
    } catch (err) {
      if (stale()) return;
      if (err instanceof CaselistError && err.kind === 'auth') {
        showSignedOut();
        setStatus(err.message, 'error');
        return;
      }
      setStatus(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      if (my === gen) setBusy(false);
    }
  }

  const openCards = (): void => {
    select('cards');
    if (!o.enabled) return;
    library?.search();
    // Opening the tab is asking. The same topic again shows what was
    // loaded (run reuses it); an empty box only says what to do.
    if (cleanCaselistQuery(o.input.value)) void run(true);
    else showSignedOut();
  };

  papersTab.addEventListener('click', () => select('papers'));
  cardsTab.addEventListener('click', openCards);
  tabs.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const toCards = papersTab.getAttribute('aria-selected') === 'true';
    if (toCards) openCards();
    else select('papers');
    (toCards ? cardsTab : papersTab).focus();
  });
  const onSubmit = (): void => {
    if (!cardsPane.hidden) void run(true);
  };
  o.form.addEventListener('submit', onSubmit);

  if (!o.enabled) {
    findBtn.disabled = true;
    setStatus(o.offNote ?? 'Cards on this needs the desktop app.');
  } else if (last?.hits && last.offset > 0) {
    // Documents were read before: show those cards. A load closed before
    // any document was read leaves the tab idle (the next ask resumes it).
    render(last);
    setStatus(summary(last));
  }
  select('papers');

  return {
    destroy: () => {
      alive = false;
      gen++;
      library?.destroy();
      o.form.removeEventListener('submit', onSubmit);
    },
  };
}

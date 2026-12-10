/**
 * The Research panel's tabs (Sources | Cards) and the Cards tab:
 * cards already cut on the topic.
 *
 * Sources: the card library (card-library-ui.ts, mounted first), then the
 * user's own Verba card library (a local SQLite file, searched read-only in
 * the desktop's utility process; verba-api.ts). Results come as the user
 * types (while the tab is open), on Search, and when the tab is opened.
 * By default uncut and oversized Verba cards are hidden and each duplicate
 * group shows its best copy; "Show all Verba cards" turns that off. Insert
 * builds a real card with Verba's highlight, underline, bold and emphasis
 * kept (verba-cards.ts).
 *
 * Every text from either source is set as text (textContent), never HTML.
 */

import type { Node as PMNode } from 'prosemirror-model';
import type { EditorView } from 'prosemirror-view';
import { showToast } from '../toast.js';
import { settings } from '../settings.js';
import { writeClipboardHtml, CLIPBOARD_BUSY_MESSAGE } from '../clipboard-write.js';
import { serializeNodesForClipboard } from '../clipboard-slice.js';
import { insertCardsNear, type InsertResult } from '../browser-ext/insert-cards.js';
import { verbaApi, verbaOff, verbaPathSetting, type VerbaApi, type VerbaCard } from './verba-api.js';
import { verbaCardNode } from './verba-cards.js';
import { cardPreview } from './card-preview.js';
import { mountCardLibraryResults } from './card-library-ui.js';
import type { AuthorUiDeps } from './author-ui.js';
import type { CardLibrarySource } from '../card-library-protocol.js';
import type { CardLibraryClient } from '../card-library-client.js';
import './research-cards.css';

export interface CardsUiDeps {
  insert: (view: EditorView, card: PMNode) => InsertResult;
  copy: (view: EditorView, card: PMNode) => Promise<boolean>;
  /** The Verba library bridge (null: not in this edition). */
  verba: VerbaApi | null;
  openSettings: (key: string) => void;
}

export interface CardsTabOptions {
  view: EditorView;
  form: HTMLFormElement;
  input: HTMLInputElement;
  /** The papers view's elements, in order; they move into the Sources tab. */
  papers: HTMLElement[];
  deps?: Partial<CardsUiDeps>;
  /** The Research panel's network and link opener, for the card library's
   *  Open, "More from this author" and "Newer work citing this". */
  research?: Partial<AuthorUiDeps>;
  /** The card library client (tests; the desktop's by default). */
  libraryClient?: () => Promise<CardLibraryClient | null>;
}

/** Typing pause before a search-as-you-type query. */
export const TYPE_DEBOUNCE_MS = 200;

/** The tab labels. */
export const PAPERS_TAB_LABEL = 'Sources';
export const CARDS_TAB_LABEL = 'Cards';

function defaultDeps(): CardsUiDeps {
  return {
    insert: (view, card) => insertCardsNear(view, [card], view.state.selection.head),
    copy: async (view, card) => {
      const { html, text } = serializeNodesForClipboard(view, [card]);
      return writeClipboardHtml(html, text);
    },
    verba: verbaApi(),
    openSettings: (key) => {
      void import('../settings-ui.js').then((m) => m.openSettings({ settingKey: key as never }));
    },
  };
}

/** This window's last Verba answer. */
let lastVerba: { query: string; showAll: boolean; path: string | null; cards: VerbaCard[] } | null = null;

/** Tests only: forget the last cards. */
export function __resetCardsTabForTests(): void {
  lastVerba = null;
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

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

export interface CardsTab {
  /** Open the Cards tab listing only the library cards cut from one source. */
  showSource(query: string, source: Pick<CardLibrarySource, 'key' | 'title' | 'url'>): void;
  destroy(): void;
}

/** Add the Sources / Cards tabs to the Research panel. */
export function mountCardsTab(o: CardsTabOptions): CardsTab {
  const deps: CardsUiDeps = { ...defaultDeps(), ...(o.deps ?? {}) };
  const first = o.papers[0];
  const parent = first?.parentElement;
  if (!first || !parent) return { showSource: () => {}, destroy: () => {} };

  // ---- tabs
  const tabs = el('div', 'pmd-research-tabs');
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', 'Results');
  const papersTab = el('button', 'pmd-research-tab', PAPERS_TAB_LABEL);
  const cardsTab = el('button', 'pmd-research-tab', CARDS_TAB_LABEL);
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

  // ---- Verba section
  const verbaBox = el('section', 'pmd-research-verba');
  verbaBox.setAttribute('aria-label', 'Your card library');
  const verbaHead = el('div', 'pmd-research-verba-head');
  const showAllLabel = el('label', 'pmd-research-verba-all');
  const showAll = el('input');
  showAll.type = 'checkbox';
  showAll.checked = settings.get('verbaShowAll');
  showAllLabel.append(showAll, document.createTextNode(' Show all Verba cards'));
  showAllLabel.title = 'By default, cards with no underline or highlight, very long cards and duplicate copies are hidden.';
  verbaHead.append(el('span', 'pmd-research-verba-title', 'Your card library (Verba)'), showAllLabel);
  const verbaStatus = el('div', 'pmd-research-status pmd-research-verba-status');
  verbaStatus.setAttribute('aria-live', 'polite');
  const verbaList = el('ol', 'pmd-research-results pmd-research-verba-results');
  verbaList.setAttribute('aria-label', 'Cards from your library');
  verbaBox.append(verbaHead, verbaStatus, verbaList);
  cardsPane.append(verbaBox);
  // The card library is the first source (it prepends itself) and searches
  // as the user types. With it, Verba shows only when a path is set.
  const library = mountCardLibraryResults({
    pane: cardsPane,
    input: o.input,
    form: o.form,
    view: o.view,
    insert: deps.insert,
    copy: deps.copy,
    ...(o.research ? { research: o.research } : {}),
    ...(o.libraryClient ? { client: o.libraryClient } : {}),
  });
  const verbaShown = (): boolean => !!deps.verba && (!library.active || !!verbaPathSetting());
  verbaBox.hidden = !verbaShown();

  let alive = true;
  let verbaGen = 0;
  let typeTimer: ReturnType<typeof setTimeout> | undefined;

  const setVerbaStatus = (msg: string, tone: 'info' | 'error' = 'info', settingsLink = false): void => {
    verbaStatus.replaceChildren(document.createTextNode(msg));
    if (settingsLink) {
      verbaStatus.append(
        document.createTextNode(' '),
        btn('pmd-research-link', 'Settings', () => deps.openSettings('verbaLibraryPath')),
      );
    }
    verbaStatus.classList.toggle('pmd-research-status-error', tone === 'error');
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

  // ---- Verba
  function renderVerba(c: VerbaCard): HTMLElement {
    const li = el('li', 'pmd-research-result pmd-research-verba-card');
    li.append(el('div', 'pmd-research-title', c.tag || '(no tag)'));
    const meta = el('div', 'pmd-research-authors pmd-research-card-cite');
    meta.textContent = [c.shortCite || c.cite.slice(0, 80), c.school, c.division].filter((x) => x && x.trim()).join(' · ');
    li.append(meta);
    const notes: string[] = [];
    if (!c.fullCite) notes.push('short cite only');
    if (c.otherSchools > 0) notes.push(`also cut by ${plural(c.otherSchools, 'school')}`);
    if (notes.length) {
      const why = el('div', 'pmd-research-why pmd-research-card-source', notes.join(' · '));
      if (!c.fullCite) why.title = 'This copy has only a short cite. Fix the cite after inserting it.';
      li.append(why);
    }
    const formatted = cardPreview(c.bodyMarkdown);
    if (formatted) li.append(formatted);
    else if (c.preview) li.append(el('p', 'pmd-research-card-preview', c.preview));
    const actions = el('div', 'pmd-research-actions');
    actions.append(
      btn('pmd-research-action pmd-research-cut', 'Insert', () => showToast(INSERT_MESSAGES[deps.insert(o.view, verbaCardNode(c))]), 'Inserts the card at the cursor'),
      btn('pmd-research-action', 'Copy', () => {
        void deps.copy(o.view, verbaCardNode(c)).then((ok) => showToast(ok ? 'Card copied.' : CLIPBOARD_BUSY_MESSAGE));
      }),
    );
    li.append(actions);
    return li;
  }

  const verbaSummary = (n: number): string =>
    n === 0
      ? settings.get('verbaShowAll')
        ? 'No cards in your library match this.'
        : 'No cut cards in your library match this. Try other words, or Show all Verba cards.'
      : `${plural(n, 'card')} from your library.`;

  async function runVerba(prefix: boolean): Promise<void> {
    const api = deps.verba;
    verbaBox.hidden = !verbaShown();
    if (!api || !alive || verbaBox.hidden) return;
    // Every call is the newest: any answer still out is dropped when it lands.
    const my = ++verbaGen;
    if (verbaOff()) {
      verbaList.replaceChildren();
      setVerbaStatus('Your card library is off.', 'info', true);
      return;
    }
    const q = o.input.value.trim();
    if (!q) {
      verbaList.replaceChildren();
      setVerbaStatus('Type a topic in the search box.');
      return;
    }
    const all = settings.get('verbaShowAll');
    const libPath = verbaPathSetting();
    if (lastVerba && lastVerba.query === q && lastVerba.showAll === all && lastVerba.path === libPath) {
      verbaList.replaceChildren(...lastVerba.cards.map(renderVerba));
      setVerbaStatus(verbaSummary(lastVerba.cards.length));
      return;
    }
    if (!verbaList.firstChild) setVerbaStatus('Searching your library…');
    try {
      const reply = await api.verbaSearch(libPath, q, !all, prefix);
      if (!alive || my !== verbaGen) return;
      if (!reply.ok) {
        verbaList.replaceChildren();
        setVerbaStatus(reply.reason === 'empty' ? 'No card library is set.' : `Card library: ${reply.message}`, reply.reason === 'empty' ? 'info' : 'error', true);
        return;
      }
      // A prefix answer is not cached: the finished word is asked again on Search.
      if (!prefix) lastVerba = { query: q, showAll: all, path: libPath, cards: reply.cards };
      verbaList.replaceChildren(...reply.cards.map(renderVerba));
      setVerbaStatus(verbaSummary(reply.cards.length));
    } catch (err) {
      if (!alive || my !== verbaGen) return;
      setVerbaStatus(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  showAll.addEventListener('change', () => {
    settings.set('verbaShowAll', showAll.checked);
    void runVerba(false);
  });

  const openCards = (): void => {
    select('cards');
    // Opening the tab searches the card libraries (local, no request goes out).
    void runVerba(false);
    library.search();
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
    if (cardsPane.hidden) return;
    clearTimeout(typeTimer);
    void runVerba(false);
  };
  // Search as you type, only while the Cards tab is open (the libraries are local).
  const onInput = (): void => {
    if (cardsPane.hidden) return;
    clearTimeout(typeTimer);
    typeTimer = setTimeout(() => void runVerba(true), TYPE_DEBOUNCE_MS);
  };
  o.form.addEventListener('submit', onSubmit);
  o.input.addEventListener('input', onInput);

  if (lastVerba && deps.verba && lastVerba.path === verbaPathSetting()) {
    verbaList.replaceChildren(...lastVerba.cards.map(renderVerba));
    setVerbaStatus(verbaSummary(lastVerba.cards.length));
  }
  select('papers');

  return {
    showSource: (query, source) => {
      // The Cards tab, without its own search (that would drop the filter).
      select('cards');
      library.showSource(query, source);
      cardsTab.focus();
    },
    destroy: () => {
      alive = false;
      library.destroy();
      verbaGen++;
      clearTimeout(typeTimer);
      o.form.removeEventListener('submit', onSubmit);
      o.input.removeEventListener('input', onInput);
    },
  };
}

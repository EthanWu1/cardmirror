/**
 * The Research panel's Cards tab: cards already cut on the topic.
 *
 * First source: the user's own Verba card library (a local SQLite file,
 * searched read-only in the desktop's utility process; verba-api.ts).
 * Results come as the user types (while the tab is open), on Search, and
 * when the tab is opened. By default uncut and oversized cards are hidden
 * and each duplicate group shows its best copy; "Show all Verba cards"
 * turns that off. Insert builds a real card with Verba's highlight,
 * underline, bold and emphasis kept (verba-cards.ts).
 *
 * Second source, only on request: "Also search openCaselist" searches one
 * caselist (the API requires one: Scout's saved caselist, or the newest
 * current one for its event; a picker changes it) and reads the newest
 * matching open-source documents with Scout's paced puller
 * (research-cards.ts). Signed out, it shows one line and a button that
 * opens Scout's own sign-in dialog; nothing here asks for or keeps a
 * credential.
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
import { CaselistError } from '../caselist/caselist-api.js';
import { readCaselists, type CaselistInfo } from '../caselist/caselist-model.js';
import { caselistClient, isCaselistSignedIn } from '../caselist/caselist-session.js';
import { assertSafeDocxSize, placeableCard, timeLeft } from '../caselist/scout-cards.js';
import {
  caselistChoices,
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
import { verbaApi, verbaOff, verbaPathSetting, type VerbaApi, type VerbaCard } from './verba-api.js';
import { parseVerbaBody, verbaCardNode } from './verba-cards.js';
import { mountCardLibraryResults } from './card-library-ui.js';
import './research-cards.css';

/** Words shown in a card's preview. */
const PREVIEW_WORDS = 70;

/**
 * The start of a card body as it will look once inserted: highlight,
 * underline and bold kept. Built from text nodes only, so card text can
 * never become markup. Null when the body has no text.
 */
export function verbaPreview(markdown: string): HTMLElement | null {
  const p = document.createElement('p');
  p.className = 'pmd-research-card-preview pmd-research-card-preview-marked';
  let left = PREVIEW_WORDS;
  outer: for (const para of parseVerbaBody(markdown)) {
    for (const run of para) {
      if (run.pilcrow) continue;
      const words = run.text.split(/(\s+)/);
      let text = '';
      for (const w of words) {
        if (w.trim()) {
          if (left === 0) break;
          left--;
        }
        text += w;
      }
      if (text) {
        let node: Node = document.createTextNode(text);
        if (run.bold) {
          const b = document.createElement('strong');
          b.append(node);
          node = b;
        }
        if (run.underline) {
          const u = document.createElement('u');
          u.append(node);
          node = u;
        }
        if (run.highlight) {
          const m = document.createElement('mark');
          m.append(node);
          node = m;
        }
        p.append(node);
      }
      if (left === 0) {
        p.append(document.createTextNode('…'));
        break outer;
      }
    }
    p.append(document.createTextNode(' '));
  }
  return p.textContent?.trim() ? p : null;
}

export interface CardsUiDeps extends CardsDeps {
  signedIn: () => boolean;
  /** Scout's sign-in dialog; true when the user signed in. */
  signIn: () => Promise<boolean>;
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
  /** The papers view's elements, in order; they move into the Papers tab. */
  papers: HTMLElement[];
  /** False when this edition cannot go online (openCaselist is off; the tab says `offNote`). */
  enabled: boolean;
  offNote?: string;
  deps?: Partial<CardsUiDeps>;
}

/** Typing pause before a search-as-you-type query. */
export const TYPE_DEBOUNCE_MS = 200;

function defaultDeps(): CardsUiDeps {
  const client = caselistClient();
  return {
    search: (q, shard) => client.search(q, shard),
    caselists: () => client.caselists(),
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
    verba: verbaApi(),
    openSettings: (key) => {
      void import('../settings-ui.js').then((m) => m.openSettings({ settingKey: key as never }));
    },
  };
}

/** This window's last openCaselist cards, so reopening the panel shows them without asking again. */
interface CardsState {
  query: string;
  shard: string;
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
/** This window's last Verba answer. */
let lastVerba: { query: string; showAll: boolean; path: string | null; cards: VerbaCard[] } | null = null;
/** The caselists, read once per window. */
let caselistsCache: CaselistInfo[] | null = null;

/** Tests only: forget the last cards. */
export function __resetCardsTabForTests(): void {
  last = null;
  lastVerba = null;
  caselistsCache = null;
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
  if (!deps.verba) verbaBox.hidden = true;

  // ---- openCaselist section
  const caseBox = el('section', 'pmd-research-caselist');
  caseBox.setAttribute('aria-label', 'openCaselist');
  const signInRow = el('div', 'pmd-research-cards-signin');
  signInRow.append(
    el('span', undefined, 'Sign in to openCaselist to see cards other teams cut on this. '),
    btn('pmd-research-link', 'Sign in', () => void signIn()),
  );
  signInRow.hidden = true;
  const findRow = el('div', 'pmd-research-cards-find');
  const findBtn = btn('pmd-research-action pmd-research-cut', 'Also search openCaselist', () => void run(true), 'Searches one openCaselist caselist for this topic');
  const pickWrap = el('label', 'pmd-research-caselist-pick');
  pickWrap.append(document.createTextNode('Caselist '));
  const pick = el('select', 'pmd-research-select');
  pick.setAttribute('aria-label', 'Caselist to search');
  pickWrap.append(pick);
  pickWrap.hidden = true;
  findRow.append(findBtn, pickWrap);
  const status = el('div', 'pmd-research-status');
  status.setAttribute('aria-live', 'polite');
  const list = el('ol', 'pmd-research-results pmd-research-card-results');
  list.setAttribute('aria-label', 'Cards from openCaselist');
  const moreBtn = btn('pmd-research-action', 'Read more documents', () => void run(false));
  moreBtn.hidden = true;
  caseBox.append(signInRow, findRow, status, list, moreBtn);
  cardsPane.append(verbaBox, caseBox);
  // The card library is the first source (it prepends itself) and searches
  // as the user types. With it, Verba shows only when a path is set.
  const library = mountCardLibraryResults({ pane: cardsPane, input: o.input, form: o.form, view: o.view, insert: deps.insert, copy: deps.copy });
  const verbaShown = (): boolean => !!deps.verba && (!library.active || !!verbaPathSetting());
  verbaBox.hidden = !verbaShown();

  let alive = true;
  let gen = 0;
  let busy = false;
  let verbaGen = 0;
  let typeTimer: ReturnType<typeof setTimeout> | undefined;

  const setStatus = (msg: string, tone: 'info' | 'error' = 'info'): void => {
    status.textContent = msg;
    status.classList.toggle('pmd-research-status-error', tone === 'error');
  };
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
    const formatted = verbaPreview(c.bodyMarkdown);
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

  // ---- openCaselist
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

  /** The caselist to search: the picker's, once it is filled; filled from
   *  GET /caselists the first time (Scout's saved caselist preselected). */
  async function shardToSearch(): Promise<string> {
    if (!caselistsCache) {
      if (!deps.caselists) return settings.get('caselistDefault');
      caselistsCache = readCaselists(await deps.caselists());
    }
    if (pick.options.length === 0) {
      const { options, pick: chosen } = caselistChoices(caselistsCache, settings.get('caselistDefault'));
      for (const c of options) {
        const opt = el('option', undefined, c.name || c.slug);
        opt.value = c.slug;
        pick.append(opt);
      }
      if (chosen) pick.value = chosen.slug;
      pickWrap.hidden = options.length === 0;
    }
    return pick.value;
  }

  pick.addEventListener('change', () => {
    // Scout keeps the same choice (one saved caselist for both).
    settings.set('caselistDefault', pick.value);
    void run(true);
  });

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
    const docs = plural(s.read, 'document');
    if (n === 0) return `No cards on this in the ${docs} read so far.`;
    return `${plural(n, 'card')} from ${docs}.`;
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
    pick.disabled = b;
  };

  /** `fresh`: a new search for what is in the box (reuses the last
   *  results when it is the same topic and caselist); else read the next documents. */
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
    if (busy && !fresh) return;
    if (busy && last?.query === q) return;
    const my = ++gen;
    const stale = (): boolean => !alive || my !== gen;
    setBusy(true);
    try {
      let shard: string;
      try {
        shard = await shardToSearch();
      } catch (err) {
        if (stale()) return;
        throw err;
      }
      if (stale()) return;
      if (!shard) {
        setStatus(new CaselistError('needs-caselist').message, 'error');
        return;
      }
      let s = last;
      if (s && s.query === q && s.shard === shard && fresh && s.hits && s.offset > 0 && s.retry.length === 0) {
        // This topic is loaded already: show it, ask nothing.
        render(s);
        setStatus(summary(s));
        return;
      }
      if (!s || s.query !== q || s.shard !== shard) {
        s = { query: q, shard, hits: null, offset: 0, retry: [], retried: new Set(), cards: [], seen: new Set(), read: 0, failed: 0 };
        last = s;
        list.replaceChildren();
        moreBtn.hidden = true;
      }
      const state = s;
      if (!state.hits) {
        setStatus('Searching openCaselist…');
        const hits = await searchCaselistFiles(q, shard, deps, stale, (ms) =>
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
    // Opening the tab searches the card library (local, no request goes out).
    void runVerba(false);
    library.search();
    if (!o.enabled) return;
    if (!cleanCaselistQuery(o.input.value)) showSignedOut();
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
  // Search as you type, only while the Cards tab is open (the library is
  // local; openCaselist is never asked from typing).
  const onInput = (): void => {
    if (cardsPane.hidden) return;
    clearTimeout(typeTimer);
    typeTimer = setTimeout(() => void runVerba(true), TYPE_DEBOUNCE_MS);
  };
  o.form.addEventListener('submit', onSubmit);
  o.input.addEventListener('input', onInput);

  if (!o.enabled) {
    findBtn.disabled = true;
    setStatus(o.offNote ?? 'openCaselist needs the desktop app.');
  } else if (last?.hits && last.offset > 0) {
    // Documents were read before: show those cards. A load closed before
    // any document was read leaves the tab idle (the next ask resumes it).
    render(last);
    setStatus(summary(last));
  }
  if (lastVerba && deps.verba && lastVerba.path === verbaPathSetting()) {
    verbaList.replaceChildren(...lastVerba.cards.map(renderVerba));
    setVerbaStatus(verbaSummary(lastVerba.cards.length));
  }
  select('papers');

  return {
    destroy: () => {
      alive = false;
      gen++;
      library.destroy();
      verbaGen++;
      clearTimeout(typeTimer);
      o.form.removeEventListener('submit', onSubmit);
      o.input.removeEventListener('input', onInput);
    },
  };
}

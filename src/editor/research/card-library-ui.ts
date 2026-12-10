/**
 * The Cards tab's first source: the local card library (openCaselist bulk
 * downloads and OpenEv zips, indexed by the desktop card library service).
 * It searches as the user types, with no network, and shows each distinct
 * card once — tag, cite, where it came from, how many teams cut it, its
 * first lines — with Insert (the real card, marks kept, read again from
 * its source file) and Copy.
 *
 * Mounted by research-cards-ui.ts with a few lines; everything else lives
 * here. Text from the library is set with textContent, never as HTML.
 */

import type { Node as PMNode } from 'prosemirror-model';
import type { EditorView } from 'prosemirror-view';
import { schema } from '../../schema/index.js';
import { showToast } from '../toast.js';
import { settings } from '../settings.js';
import { CLIPBOARD_BUSY_MESSAGE } from '../clipboard-write.js';
import type { InsertResult } from '../browser-ext/insert-cards.js';
import { cardLibraryAvailable, getCardLibraryClient, type CardLibraryClient } from '../card-library-client.js';
import type { CardLibraryHit, CardLibraryQueryResult, CardLibrarySource, CardLibrarySourcesResult, CardLibraryStanceResult } from '../card-library-protocol.js';
import { insertCite, libraryHitCite, withLibraryHead, type LibraryCite } from '../card-library-cite.js';
import type { CiteFormat } from '../cite-format.js';
import { cardPreview } from './card-preview.js';
import { citingButton, moreFromAuthorButton, openExternalDefault, type AuthorUiDeps } from './author-ui.js';
import { openCardFromUrl } from '../card-from-url-ui.js';
import './card-library.css';

export interface CardLibraryResultsOptions {
  /** The Cards tab's pane; the section goes first in it. */
  pane: HTMLElement;
  input: HTMLInputElement;
  form: HTMLFormElement;
  view: EditorView;
  /** The Cards tab's own insert and copy (same path as its other cards). */
  insert: (view: EditorView, card: PMNode) => InsertResult;
  copy: (view: EditorView, card: PMNode) => Promise<boolean>;
  client?: () => Promise<CardLibraryClient | null>;
  /** Show-all (no quality filters); default: the setting. */
  showAll?: () => boolean;
  debounceMs?: number;
  /** Network for "More from this author" / "Newer work citing this", and
   *  how links open (absent or fetch null: those buttons are left out,
   *  and Open uses the host's openExternal). */
  research?: Partial<AuthorUiDeps>;
}

export interface CardLibraryResults {
  /** This shell has a card library (the section is on the page). */
  active: boolean;
  /** Search now for what is in the box (tab opened, Search pressed). */
  search(): void;
  destroy(): void;
}

export const LIBRARY_PAGE = 30;

/** Last query id sent from this window (every mount shares it). */
let windowQid = 0;

const INSERT_MESSAGES: Record<InsertResult, string> = {
  ok: 'Card inserted.',
  'read-mode': 'This document is in read mode. Leave read mode to insert the card.',
  refused: 'This document can’t be edited here, so the card was not inserted.',
};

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

/** "cut by 3 teams" ('' for one). */
/**
 * A library card's JSON (from source files or a pack someone else made) as
 * a node safe to insert: it must be a card, every comment mark is dropped
 * (a pack could otherwise tie its text to comment threads in the user's
 * document), and the schema's content and attribute checks run (which
 * nodeFromJSON alone skips). Throws on anything else.
 */
export function libraryCardNode(json: unknown): PMNode | null {
  const node = schema.nodeFromJSON(json);
  if (node.type.name !== 'card') return null;
  const strip = (n: PMNode): PMNode => {
    const marks = n.marks.filter((m) => m.type.name !== 'comment_range');
    if (n.isText) return n.mark(marks);
    const kids: PMNode[] = [];
    n.forEach((k) => kids.push(strip(k)));
    return n.type.create(n.attrs, kids, marks);
  };
  const clean = strip(node);
  clean.check();
  return clean;
}

export function teamsText(n: number): string {
  return n > 1 ? `cut by ${n} teams` : '';
}

/** "cut by 4 teams in 9 cards" */
export function sourceCutText(teams: number, cards: number): string {
  return `cut by ${teams} team${teams === 1 ? '' : 's'} in ${cards} card${cards === 1 ? '' : 's'}`;
}

/** The address Cut a card starts from: the DOI's page, else the URL ('' none). */
export function sourceCutUrl(s: Pick<CardLibrarySource, 'url' | 'doi'>): string {
  if (s.doi) return `https://doi.org/${s.doi}`;
  return /^https?:\/\//i.test(s.url) ? s.url : /^www\./i.test(s.url) ? `https://${s.url}` : '';
}

/** The Sources view's status line. `cards`: the query's visible matches. */
export function sourcesSummary(r: Pick<CardLibrarySourcesResult, 'total' | 'scanned' | 'capped'>, cards: number): string {
  if (cards === 0 || r.scanned === 0) return 'No cards in the library match this.';
  if (r.total === 0) return 'The matching cards name no article or book (no URL or title in their cites).';
  const n = r.total.toLocaleString();
  const what = r.total === 1 ? '1 source' : `${n} sources`;
  const from = r.capped ? `the first ${r.scanned.toLocaleString()} matching cards` : `${r.scanned.toLocaleString()} matching card${r.scanned === 1 ? '' : 's'}`;
  return `${what} from ${from}, most-cut first.`;
}

/** Labels of the Cards | Sources switch. */
export const VIEW_CARDS = 'Cards';
export const VIEW_SOURCES = 'Sources';
/** Sources listed at most. */
export const SOURCES_SHOWN = 60;

/** The cite line, its short cite bold like the Cite mark. */
function citeLine(cite: LibraryCite): HTMLElement {
  const div = el('div', 'pmd-research-authors pmd-research-card-cite');
  const t = cite.text;
  const from = Math.max(0, Math.min(cite.markFrom, t.length));
  const to = Math.max(from, Math.min(cite.markTo, t.length));
  if (from > 0) div.append(t.slice(0, from));
  if (to > from) div.append(el('strong', 'pmd-card-library-cite-mark', t.slice(from, to)));
  if (to < t.length) div.append(t.slice(to));
  return div;
}

const citeFormat = (): CiteFormat | undefined => {
  try {
    return settings.get('citeFormat');
  } catch {
    return undefined;
  }
};

/** "~96 MB" */
export function sizeText(bytes: number): string {
  return `~${Math.max(1, Math.round(bytes / 1_000_000))} MB`;
}

export function mountCardLibraryResults(o: CardLibraryResultsOptions): CardLibraryResults {
  const getClient = o.client ?? getCardLibraryClient;
  const showAll = o.showAll ?? (() => settings.get('cardLibraryShowAll'));
  const debounceMs = o.debounceMs ?? 120;
  if (!o.client && !cardLibraryAvailable()) return { active: false, search: () => {}, destroy: () => {} };

  const section = el('section', 'pmd-card-library');
  section.setAttribute('aria-label', 'Card library');
  const head = el('div', 'pmd-card-library-head', 'Card library');
  const status = el('div', 'pmd-research-status pmd-card-library-status');
  status.setAttribute('aria-live', 'polite');
  const list = el('ol', 'pmd-research-results pmd-research-card-results pmd-card-library-results');
  list.setAttribute('aria-label', 'Cards from the card library');
  const more = btn('pmd-research-action pmd-card-library-more', 'Show more', () => void loadMore());
  more.hidden = true;
  // The "for my argument" filter: a one-time download, then a toggle.
  const stanceBar = el('div', 'pmd-card-library-stance');
  let stanceBytes = 96_000_000;
  const download = btn('pmd-research-action pmd-card-library-stance-download', '', () => void startDownload());
  const setDownloadText = (): void => {
    download.textContent = `Download the “for my argument” filter (${sizeText(stanceBytes)})`;
  };
  setDownloadText();
  download.title = 'Downloads a small language model once; it runs on this computer and hides cards that argue against what you typed.';
  download.hidden = true;
  const againstLabel = el('label', 'pmd-card-library-against-toggle');
  const againstBox = el('input');
  againstBox.type = 'checkbox';
  againstLabel.append(againstBox, ' Show cards against this too');
  againstLabel.hidden = true;
  stanceBar.append(download, againstLabel);
  // Cards | Sources: the cards, or the articles and books they were cut from.
  const top = el('div', 'pmd-card-library-top');
  const switcher = el('div', 'pmd-card-library-switch');
  switcher.setAttribute('role', 'group');
  switcher.setAttribute('aria-label', 'Show cards or the sources they were cut from');
  const cardsBtn = btn('pmd-card-library-view', VIEW_CARDS, () => setView('cards'));
  const sourcesBtn = btn('pmd-card-library-view', VIEW_SOURCES, () => setView('sources'), 'The articles and books teams cut most for this search');
  switcher.append(cardsBtn, sourcesBtn);
  top.append(head, switcher);
  const filterBar = el('div', 'pmd-card-library-filter');
  filterBar.hidden = true;
  const sourcesList = el('ol', 'pmd-research-results pmd-card-library-sources');
  sourcesList.setAttribute('aria-label', 'Sources teams cut from');
  sourcesList.hidden = true;
  section.append(top, stanceBar, status, filterBar, list, sourcesList, more);
  o.pane.prepend(section);
  const authorDeps: AuthorUiDeps = {
    view: o.view,
    fetch: o.research?.fetch ?? null,
    openExternal: o.research?.openExternal ?? openExternalDefault,
    ...(o.research?.limiter ? { limiter: o.research.limiter } : {}),
    ...(o.research?.cutCard ? { cutCard: o.research.cutCard } : {}),
  };
  const cutCard = (url: string): void => (authorDeps.cutCard ? authorDeps.cutCard(url) : openCardFromUrl(o.view, { source: url }));

  let alive = true;
  let qid = 0;
  let shown = 0;
  let total = 0;
  let lastQuery = '';
  let timer: ReturnType<typeof setTimeout> | null = null;
  let downloading = false;
  let baseStatus = '';
  let view: 'cards' | 'sources' = 'cards';
  /** The query id whose result the service holds (0: none yet). */
  let doneQid = 0;
  /** The query id the sources list was asked for (0: not asked). */
  let sourcesQid = 0;
  /** Set while the Cards list shows one source's cards. */
  let filterKey: string | null = null;
  const statusOf = { cards: { msg: '', error: false }, sources: { msg: '', error: false } };

  const paint = (): void => {
    const s = statusOf[view];
    status.textContent = s.msg;
    status.classList.toggle('pmd-research-status-error', s.error);
  };
  /** The Cards view's status line. */
  const setStatus = (msg: string, tone: 'info' | 'error' = 'info'): void => {
    statusOf.cards = { msg, error: tone === 'error' };
    if (view === 'cards') paint();
  };
  const setSourcesStatus = (msg: string, tone: 'info' | 'error' = 'info'): void => {
    statusOf.sources = { msg, error: tone === 'error' };
    if (view === 'sources') paint();
  };

  function setView(v: 'cards' | 'sources'): void {
    view = v;
    const src = v === 'sources';
    cardsBtn.setAttribute('aria-pressed', String(!src));
    sourcesBtn.setAttribute('aria-pressed', String(src));
    list.hidden = src;
    sourcesList.hidden = !src;
    stanceBar.hidden = src;
    filterBar.hidden = src || filterKey === null;
    more.hidden = src || filterKey !== null || shown >= total;
    paint();
    if (src && doneQid === qid && doneQid !== 0 && sourcesQid !== qid) void loadSources();
  }

  function clearFilter(): void {
    filterKey = null;
    filterBar.hidden = true;
    filterBar.replaceChildren();
  }

  function renderSource(s: CardLibrarySource): HTMLElement {
    const li = el('li', 'pmd-research-result pmd-card-library-source');
    li.dataset['key'] = s.key;
    li.append(el('div', 'pmd-research-title', s.title || s.url || '(untitled)'));
    const outlet = [s.publication, s.year ? String(s.year) : ''].filter(Boolean).join(' · ');
    if (outlet) li.append(el('div', 'pmd-research-authors pmd-card-library-source-outlet', outlet));
    if (s.author) {
      const who = `${s.author}${s.moreAuthors ? ' et al.' : ''}${s.quals ? `, ${s.quals}` : ''}`;
      li.append(el('div', 'pmd-research-authors pmd-card-library-source-author', who));
    }
    const badges = el('div', 'pmd-research-why pmd-card-library-badges');
    badges.append(el('span', 'pmd-card-library-teams', sourceCutText(s.teams, s.cards)));
    li.append(badges);
    const actions = el('div', 'pmd-research-actions');
    const openUrl = /^https?:\/\//i.test(s.url) ? s.url : s.doi ? `https://doi.org/${s.doi}` : '';
    if (openUrl) actions.append(btn('pmd-research-action', 'Open', () => authorDeps.openExternal(openUrl), openUrl));
    const cutUrl = sourceCutUrl(s);
    if (cutUrl) actions.append(btn('pmd-research-action pmd-research-cut', 'Cut a card', () => cutCard(cutUrl), 'Opens Card from URL with this source'));
    actions.append(btn('pmd-research-action', 'Show its cards', () => void showSourceCards(s)));
    const author = moreFromAuthorButton(li, { name: s.author, quals: s.quals }, authorDeps);
    if (author) actions.append(author);
    const citing = s.doi ? citingButton(li, { doi: s.doi }, authorDeps) : null;
    if (citing) actions.append(citing);
    li.append(actions);
    return li;
  }

  async function loadSources(): Promise<void> {
    const my = qid;
    if (doneQid !== my || sourcesQid === my) return;
    // Taken before the first await: a second click or a search finishing
    // meanwhile does not ask again.
    sourcesQid = my;
    const client = await getClient();
    if (!client || !alive || my !== qid) {
      if (sourcesQid === my) sourcesQid = 0;
      return;
    }
    sourcesList.replaceChildren();
    setSourcesStatus('Finding the sources teams cut…');
    let r: CardLibrarySourcesResult;
    try {
      r = await client.sources({ qid: my, limit: SOURCES_SHOWN });
    } catch (err) {
      if (!alive || my !== qid) return;
      sourcesQid = 0;
      setSourcesStatus(err instanceof Error ? err.message : String(err), 'error');
      return;
    }
    if (!alive || my !== qid) return;
    if (r.cancelled) {
      // The library changed under the result: search again.
      sourcesQid = 0;
      setSourcesStatus('');
      lastQuery = '';
      void run();
      return;
    }
    sourcesList.replaceChildren(...r.sources.map(renderSource));
    setSourcesStatus(sourcesSummary(r, total));
  }

  async function showSourceCards(s: CardLibrarySource): Promise<void> {
    const client = await getClient();
    if (!client || !alive) return;
    const my = qid;
    let r: CardLibraryQueryResult;
    try {
      r = await client.sourceCards({ qid: my, key: s.key, limit: 200 });
    } catch (err) {
      if (alive && my === qid) setSourcesStatus(err instanceof Error ? err.message : String(err), 'error');
      return;
    }
    if (!alive || my !== qid) return;
    if (r.cancelled) {
      setSourcesStatus('This list is out of date. Search again to see its cards.');
      return;
    }
    filterKey = s.key;
    filterBar.replaceChildren(
      el('span', 'pmd-research-crumb-text', `Cards cut from “${s.title || s.url}”`),
      btn('pmd-research-link', 'Show all cards', () => {
        clearFilter();
        lastQuery = '';
        void run();
      }),
    );
    list.replaceChildren(...r.hits.map(renderHit));
    setStatus(r.total === 1 ? '1 card from this source.' : `${r.total.toLocaleString()} cards from this source.`);
    setView('cards');
  }

  /** Reorder the current result with the filter (or offer its download). */
  async function applyStance(client: CardLibraryClient, my: number): Promise<void> {
    let r: CardLibraryStanceResult;
    try {
      r = await client.stance({ qid: my, limit: Math.max(shown, LIBRARY_PAGE), against: againstBox.checked });
    } catch {
      return;
    }
    if (!alive || my !== qid || r.cancelled || filterKey !== null) return;
    if (r.state === 'missing') {
      againstLabel.hidden = true;
      if (!downloading) {
        const st = await client.stanceStatus().catch(() => null);
        if (st?.bytes) stanceBytes = st.bytes;
        setDownloadText();
        // Nothing to offer where the filter cannot run (no worker here).
        download.hidden = !st || (!!st.error && !st.downloading && st.total === 0 && /not available/i.test(st.error));
      }
      return;
    }
    if (r.state !== 'ok' || r.scored === 0) return;
    download.hidden = true;
    againstLabel.hidden = false;
    total = r.total;
    shown = r.hits.length;
    list.replaceChildren(...r.hits.map(renderHit));
    more.hidden = view !== 'cards' || shown >= total;
    const hid = r.hidden > 0 ? ` ${r.hidden} against this hidden.` : '';
    setStatus(`${baseStatus}${hid} Cards for your argument first.`);
  }

  async function startDownload(): Promise<void> {
    const client = await getClient();
    if (!client || downloading) return;
    downloading = true;
    download.disabled = true;
    try {
      await client.stanceDownload();
      for (;;) {
        await new Promise((res) => setTimeout(res, 800));
        if (!alive) return;
        const st = await client.stanceStatus();
        if (st.installed) break;
        if (!st.downloading && st.error) throw new Error(st.error);
        const pct = st.total > 0 ? Math.floor((100 * st.got) / st.total) : 0;
        download.textContent = `Downloading the filter… ${pct}%`;
      }
      download.hidden = true;
      lastQuery = '';
      void run();
    } catch (err) {
      setStatus(`The filter could not be downloaded: ${err instanceof Error ? err.message : String(err)}`, 'error');
      setDownloadText();
    } finally {
      downloading = false;
      download.disabled = false;
    }
  }

  const onAgainst = (): void => {
    void getClient().then((client) => {
      if (client && alive && shown > 0) void applyStance(client, qid);
    });
  };
  againstBox.addEventListener('change', onAgainst);

  async function cardNode(c: CardLibraryHit): Promise<PMNode | null> {
    const client = await getClient();
    if (!client) return null;
    // The card is found in its file by its original tag.
    const res = await client.card(c.id, c.tagRaw ?? c.tag);
    if (!res.json) {
      showToast(res.error ?? 'The card could not be read.');
      return null;
    }
    try {
      // nodeFromJSON skips the schema's content and attribute checks; run them.
      const node = libraryCardNode(res.json);
      if (!node) throw new Error('not a card');
      // The cleaned tag and the cite in the user's style; body and marks kept.
      return withLibraryHead(node, insertCite(c, citeFormat()));
    } catch {
      showToast('The card could not be read.');
      return null;
    }
  }

  function renderHit(c: CardLibraryHit): HTMLElement {
    const li = el('li', 'pmd-research-result pmd-research-card pmd-card-library-card');
    li.append(el('div', 'pmd-research-title', c.tag || '(no tag)'));
    if (c.cite) li.append(citeLine(libraryHitCite(c, citeFormat())));
    const badges = el('div', 'pmd-research-why pmd-card-library-badges');
    const teams = teamsText(c.teams);
    if (teams) badges.append(el('span', 'pmd-card-library-teams', teams));
    if (c.highlighted === false) badges.append(el('span', 'pmd-card-library-badge', 'Not highlighted'));
    if (c.stance === 'against') badges.append(el('span', 'pmd-card-library-badge pmd-card-library-against', 'Against'));
    if (badges.childElementCount > 0) li.append(badges);
    const preview = c.preview ? cardPreview(c.preview) : null;
    if (preview) li.append(preview);
    const actions = el('div', 'pmd-research-actions');
    const insert = btn(
      'pmd-research-action pmd-research-cut',
      'Insert',
      () => {
        insert.disabled = true;
        void cardNode(c)
          .then((node) => {
            if (node && alive) showToast(INSERT_MESSAGES[o.insert(o.view, node)]);
          })
          .catch(() => showToast('The card could not be read.'))
          .finally(() => {
            insert.disabled = false;
          });
      },
      'Inserts the card at the cursor, formatting kept',
    );
    const copy = btn('pmd-research-action', 'Copy', () => {
      void cardNode(c)
        .then(async (node) => {
          if (!node) return;
          showToast((await o.copy(o.view, node)) ? 'Card copied.' : CLIPBOARD_BUSY_MESSAGE);
        })
        .catch(() => showToast('The card could not be read.'));
    });
    actions.append(insert, copy);
    const lead = c.citeFields?.a[0];
    const author = lead ? moreFromAuthorButton(li, { name: lead.n, quals: lead.q }, authorDeps) : null;
    if (author) actions.append(author);
    li.append(actions);
    return li;
  }

  const summary = (r: CardLibraryQueryResult): string => {
    if (r.total === 0) return 'No cards in the library match this.';
    const n = r.total.toLocaleString();
    return r.total === 1 ? '1 matching card.' : `${n} matching cards.`;
  };

  async function run(): Promise<void> {
    if (!alive) return;
    const q = o.input.value.trim();
    if (q === lastQuery && shown > 0) return;
    lastQuery = q;
    // Query ids rise across the whole window: the service keeps one session
    // per window and ignores an id lower than one it has seen.
    qid = ++windowQid;
    const my = qid;
    clearFilter();
    doneQid = 0;
    sourcesQid = 0;
    sourcesList.replaceChildren();
    setSourcesStatus(q ? 'Searching…' : '');
    if (!q) {
      list.replaceChildren();
      more.hidden = true;
      shown = 0;
      setStatus('');
      return;
    }
    const client = await getClient();
    if (!alive || my !== qid) return;
    if (!client) {
      section.hidden = true;
      return;
    }
    let r: CardLibraryQueryResult;
    try {
      r = await client.query({ qid: my, query: q, limit: LIBRARY_PAGE, all: showAll() });
    } catch (err) {
      if (alive && my === qid) setStatus(err instanceof Error ? err.message : String(err), 'error');
      return;
    }
    if (!alive || my !== qid || r.cancelled) return;
    total = r.total;
    shown = r.hits.length;
    list.replaceChildren(...r.hits.map(renderHit));
    more.hidden = view !== 'cards' || shown >= total;
    doneQid = my;
    if (r.total === 0) {
      const st = await client.status().catch(() => null);
      if (!alive || my !== qid) return;
      if (st && st.unique === 0) {
        const empty = 'The card library is empty. Add sources in Settings > openCaselist > Card library.';
        setStatus(empty);
        setSourcesStatus(empty);
        return;
      }
    }
    baseStatus = summary(r);
    setStatus(baseStatus);
    if (view === 'sources') void loadSources();
    if (r.total > 0) void applyStance(client, my);
  }

  async function loadMore(): Promise<void> {
    const client = await getClient();
    if (!client || !alive) return;
    const my = qid;
    more.disabled = true;
    try {
      const r = await client.page({ qid: my, offset: shown, limit: LIBRARY_PAGE });
      if (!alive || my !== qid) return;
      if (r.cancelled) {
        // The library changed under the result: search again.
        shown = 0;
        lastQuery = '';
        void run();
        return;
      }
      shown += r.hits.length;
      list.append(...r.hits.map(renderHit));
      more.hidden = view !== 'cards' || r.hits.length === 0 || shown >= total;
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      more.disabled = false;
    }
  }

  setView('cards');

  const visible = (): boolean => !o.pane.hidden && alive;
  const schedule = (): void => {
    if (!visible()) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void run();
    }, debounceMs);
  };
  const onSubmit = (): void => {
    if (visible()) {
      lastQuery = '';
      void run();
    }
  };
  o.input.addEventListener('input', schedule);
  o.form.addEventListener('submit', onSubmit);

  return {
    active: true,
    search: () => {
      lastQuery = '';
      void run();
    },
    destroy: () => {
      alive = false;
      if (timer) clearTimeout(timer);
      o.input.removeEventListener('input', schedule);
      o.form.removeEventListener('submit', onSubmit);
      againstBox.removeEventListener('change', onAgainst);
      section.remove();
    },
  };
}

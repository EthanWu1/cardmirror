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
import type { CardLibraryHit, CardLibraryQueryResult } from '../card-library-protocol.js';
import { cardPreview } from './card-preview.js';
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
  section.append(head, status, list, more);
  o.pane.prepend(section);

  let alive = true;
  let qid = 0;
  let shown = 0;
  let total = 0;
  let lastQuery = '';
  let timer: ReturnType<typeof setTimeout> | null = null;

  const setStatus = (msg: string, tone: 'info' | 'error' = 'info'): void => {
    status.textContent = msg;
    status.classList.toggle('pmd-research-status-error', tone === 'error');
  };

  async function cardNode(c: CardLibraryHit): Promise<PMNode | null> {
    const client = await getClient();
    if (!client) return null;
    const res = await client.card(c.id, c.tag);
    if (!res.json) {
      showToast(res.error ?? 'The card could not be read.');
      return null;
    }
    try {
      // nodeFromJSON skips the schema's content and attribute checks; run them.
      const node = libraryCardNode(res.json);
      if (!node) throw new Error('not a card');
      return node;
    } catch {
      showToast('The card could not be read.');
      return null;
    }
  }

  function renderHit(c: CardLibraryHit): HTMLElement {
    const li = el('li', 'pmd-research-result pmd-research-card pmd-card-library-card');
    li.append(el('div', 'pmd-research-title', c.tag || '(no tag)'));
    if (c.cite) li.append(el('div', 'pmd-research-authors pmd-research-card-cite', c.cite));
    const where = [c.source, teamsText(c.teams)].filter(Boolean).join(' · ');
    if (where) li.append(el('div', 'pmd-research-why pmd-research-card-source', where));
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
    li.append(actions);
    return li;
  }

  const summary = (r: CardLibraryQueryResult): string => {
    if (r.total === 0) return 'No cards in the library match this.';
    const n = r.total.toLocaleString();
    return `${n} card${r.total === 1 ? '' : 's'} in the library (${Math.round(r.tookMs)} ms).`;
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
    more.hidden = shown >= total;
    if (r.total === 0) {
      const st = await client.status().catch(() => null);
      if (!alive || my !== qid) return;
      if (st && st.unique === 0) {
        setStatus('The card library is empty. Add sources in Settings > openCaselist > Card library.');
        return;
      }
    }
    setStatus(summary(r));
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
      more.hidden = r.hits.length === 0 || shown >= total;
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      more.disabled = false;
    }
  }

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
      section.remove();
    },
  };
}

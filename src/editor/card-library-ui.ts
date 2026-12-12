/**
 * Card library: search the cards in your own Word files and insert them.
 *
 * `openCardLibrary` is the dialog (Card menu > Card Library…). Its two
 * parts are exported so another surface can embed them:
 *   - `mountCardLibraryResults`: a search box (or a box the caller owns),
 *     the matching cards with tag, cite, where each came from and its first
 *     lines, and Insert / Copy (the real card, marks kept, read again from
 *     its Word file);
 *   - `mountCardLibrarySources`: what is in the library, with Add Word
 *     files / Add a folder / Add a zip, openCaselist bulk downloads
 *     (Download / Update / Cancel per caselist, with the user's own
 *     openCaselist sign-in), Pause, Rebuild and Remove.
 *
 * Desktop only: the library is a local service (apps/desktop/src/
 * card-library/). The only thing that goes online is a caselist download
 * the user starts. Text from the library is set with textContent, never as
 * HTML.
 */

import { Fragment, Slice, type Node as PMNode } from 'prosemirror-model';
import type { EditorView } from 'prosemirror-view';
import { schema, isSafeLinkHref } from '../schema/index.js';
import { pushOverlay, popOverlay } from './overlay-stack.js';
import { isBackdropClick } from './backdrop-click.js';
import { armDialogFocus, captureFocusForDialog, installModalKeys } from './text-prompt.js';
import { showToast } from './toast.js';
import { showConfirm } from './confirm-dialog.js';
import { writeClipboardHtml, CLIPBOARD_BUSY_MESSAGE } from './clipboard-write.js';
import { serializeNodesForClipboard } from './clipboard-slice.js';
import { insertSpeechSlice } from './speech-doc-send.js';
import { readModePlugin } from './read-mode-plugin.js';
import { cardLibraryAvailable, getCardLibraryClient, type CardLibraryClient } from './card-library-client.js';
import { resolveBulkDownload } from './card-library-download.js';
import { caselistSignOut, isCaselistSignedIn, onCaselistSessionChange } from './caselist/caselist-session.js';
import {
  CARD_LIBRARY_CASELISTS,
  CARD_LIBRARY_PACK_LABEL,
  CARD_LIBRARY_SHARED_PACK_LABEL,
  PREVIEW_EMPHASIS,
  PREVIEW_HIGHLIGHT,
  PREVIEW_PARAGRAPH,
  PREVIEW_UNDERLINE,
  type CardLibraryAddKind,
  type CardLibraryHit,
  type CardLibraryPreview,
  type CardLibraryQueryResult,
  type CardLibrarySourceInfo,
  type CardLibraryStatus,
} from './card-library-protocol.js';
import './card-library.css';

export const LIBRARY_PAGE = 30;

export type InsertOutcome = 'ok' | 'read-mode';

export interface CardLibraryUiDeps {
  /** Overrides the service client (tests). */
  client?: () => Promise<CardLibraryClient | null>;
  /** Overrides how a card is put into the document (tests). */
  insert?: (view: EditorView, card: PMNode) => InsertOutcome;
  /** Overrides how a card is copied (tests); resolves true when copied. */
  copy?: (view: EditorView, card: PMNode) => Promise<boolean>;
  debounceMs?: number;
  /** openCaselist: the session and the bulk-file lookup (tests). */
  caselist?: {
    signedIn?: () => boolean;
    signIn?: () => Promise<boolean>;
    signOut?: () => void;
    resolve?: typeof resolveBulkDownload;
  };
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

/** Last query id sent from this window (every mount shares it: the
 *  service keeps one session per window and drops a lower id). */
let windowQid = 0;
export function nextLibraryQid(): number {
  return ++windowQid;
}

/**
 * A library card's JSON as a node safe to insert: it must be a card, every
 * comment mark is dropped, and the schema's content and attribute checks
 * run (which nodeFromJSON alone skips). Null when it is not a card; throws
 * when the JSON breaks the schema.
 */
export function libraryCardNode(json: unknown): PMNode | null {
  const node = schema.nodeFromJSON(json);
  if (node.type.name !== 'card') return null;
  const strip = (n: PMNode): PMNode => {
    // A link whose href is not plainly navigable (javascript:, data: ...)
    // goes; its text stays.
    const marks = n.marks.filter(
      (m) => m.type.name !== 'comment_range' && !(m.type.name === 'link' && !isSafeLinkHref(String(m.attrs['href'] ?? ''))),
    );
    if (n.isText) return n.mark(marks);
    const kids: PMNode[] = [];
    n.forEach((k) => kids.push(strip(k)));
    return n.type.create(n.attrs, kids, marks);
  };
  const clean = strip(node);
  clean.check();
  return clean;
}

/** Insert at the cursor, snapped to the nearest outline slot (the same
 *  path quick cards use, so a card never splits the card the caret is in). */
export function insertLibraryCard(view: EditorView, card: PMNode): InsertOutcome {
  if (readModePlugin.getState(view.state)?.on === true) return 'read-mode';
  insertSpeechSlice(view, new Slice(Fragment.from(card), 0, 0), false);
  return 'ok';
}

async function copyLibraryCard(view: EditorView, card: PMNode): Promise<boolean> {
  const { html, text } = serializeNodesForClipboard(view, [card]);
  return writeClipboardHtml(html, text);
}

/** The preview runs as DOM: <u>, <strong>, <mark> around text nodes only. */
export function renderPreview(runs: CardLibraryPreview): HTMLElement | null {
  const p = el('p', 'pmd-card-library-preview');
  for (const [text, flags] of runs) {
    if (flags & PREVIEW_PARAGRAPH) {
      p.append(document.createTextNode(' ¶ '));
      continue;
    }
    if (!text) continue;
    let node: Node = document.createTextNode(text);
    if (flags & PREVIEW_EMPHASIS) {
      const b = el('strong');
      b.append(node);
      node = b;
    }
    if (flags & PREVIEW_UNDERLINE) {
      const u = el('u');
      u.append(node);
      node = u;
    }
    if (flags & PREVIEW_HIGHLIGHT) {
      const m = el('mark');
      m.append(node);
      node = m;
    }
    p.append(node);
  }
  return p.textContent?.trim() ? p : null;
}

/** The cite line, its short cite bold like the Cite mark. */
function citeLine(hit: CardLibraryHit): HTMLElement {
  const div = el('div', 'pmd-card-library-cite');
  const short = hit.shortCite;
  if (short && hit.cite.startsWith(short)) {
    div.append(el('strong', '', short), hit.cite.slice(short.length));
  } else if (short) {
    div.append(el('strong', '', short), hit.cite ? ` ${hit.cite}` : '');
  } else {
    div.append(hit.cite);
  }
  return div;
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString()} ${n === 1 ? one : many}`;

export function sourceStatusText(s: CardLibrarySourceInfo, paused: boolean): string {
  if (s.status === 'error') return s.error ? `Error: ${s.error}` : 'Error';
  if (s.status === 'needs-update') return s.error ?? 'A newer bulk file is out. Press Update.';
  if (s.status === 'downloading') {
    const d = s.download;
    if (d?.waitingMs) return `Waiting to retry (${Math.ceil(d.waitingMs / 1000)} s)…`;
    if (d && d.total > 0) return `Downloading ${Math.floor((100 * d.got) / d.total)}% (${sizeText(d.got)} of ${sizeText(d.total)})`;
    return d && d.got > 0 ? `Downloading (${sizeText(d.got)})` : 'Downloading…';
  }
  if (s.status === 'copying') return s.kind === 'pack' ? 'Copying the pack…' : 'Copying the zip…';
  if (s.status === 'checking') return 'Checking the pack…';
  if (s.kind === 'pack') {
    const made = s.created ? ` · made ${s.created.slice(0, 10)}` : '';
    if (s.status === 'done') return `${plural(s.cards, 'card')}${made}`;
    if (paused) return `Paused at ${plural(s.cards, 'card')}`;
    return s.status === 'queued' && s.filesDone === 0 ? 'Waiting to be read' : `Reading: ${plural(s.cards, 'card')}`;
  }
  const failed = s.filesFailed > 0 ? ` (${plural(s.filesFailed, 'file')} could not be read)` : '';
  if (s.status === 'done') return `${plural(s.cards, 'card')} from ${plural(s.files, 'Word file')}${failed}`;
  const progress = `${s.filesDone.toLocaleString()} of ${plural(s.files, 'file')}, ${plural(s.cards, 'card')}`;
  if (paused) return `Paused at ${progress}`;
  return s.status === 'queued' && s.filesDone === 0 ? 'Waiting to be read' : `Reading: ${progress}${failed}`;
}

const sizeText = (bytes: number): string => (bytes < 1_000_000 ? `${Math.max(1, Math.round(bytes / 1000))} KB` : `${(bytes / 1_000_000).toFixed(bytes < 10_000_000 ? 1 : 0)} MB`);

export const EMPTY_LIBRARY_TEXT = 'Your card library is empty. Add your own Word files, a folder of them or a zip, or download a caselist from openCaselist, and their cards can be searched here.';

// ── results ────────────────────────────────────────────────────────────

export interface CardLibraryResultsOptions {
  view: EditorView;
  /** The box to search from; absent: the results make their own. */
  input?: HTMLInputElement;
  deps?: CardLibraryUiDeps;
  /** Called when a search finds the library empty (show the sources). */
  onEmptyLibrary?: () => void;
  /** Called after a card is inserted (the dialog closes). */
  onInserted?: () => void;
}

export interface CardLibraryResults {
  el: HTMLElement;
  input: HTMLInputElement;
  /** Search now for what is in the box. */
  search(): void;
  destroy(): void;
}

export function mountCardLibraryResults(o: CardLibraryResultsOptions): CardLibraryResults {
  const getClient = o.deps?.client ?? getCardLibraryClient;
  const insertCard = o.deps?.insert ?? insertLibraryCard;
  const copyCard = o.deps?.copy ?? copyLibraryCard;
  const debounceMs = o.deps?.debounceMs ?? 120;

  const section = el('section', 'pmd-card-library-results-section');
  section.setAttribute('aria-label', 'Cards in your library');
  let input = o.input;
  if (!input) {
    input = el('input', 'pmd-text-prompt-input pmd-card-library-input');
    input.type = 'search';
    input.placeholder = 'Search tags and cites';
    input.setAttribute('aria-label', 'Search your card library');
    input.spellcheck = false;
    section.append(input);
  }
  const box = input;
  const status = el('div', 'pmd-card-library-status');
  status.setAttribute('aria-live', 'polite');
  const list = el('ol', 'pmd-card-library-results');
  list.setAttribute('aria-label', 'Matching cards');
  const more = btn('pmd-card-library-more', 'Show more', () => void loadMore());
  more.hidden = true;
  section.append(status, list, more);

  let alive = true;
  let qid = 0;
  let shown = 0;
  let total = 0;
  let lastQuery = '';
  let timer: ReturnType<typeof setTimeout> | null = null;

  const setStatus = (msg: string, tone: 'info' | 'error' = 'info'): void => {
    status.textContent = msg;
    status.classList.toggle('pmd-card-library-status-error', tone === 'error');
  };

  async function cardNode(hit: CardLibraryHit): Promise<PMNode | null> {
    const client = await getClient();
    if (!client) return null;
    const res = await client.card(hit.id);
    if (!res.json) {
      showToast(res.error ?? 'The card could not be read.');
      return null;
    }
    try {
      const node = libraryCardNode(res.json);
      if (!node) throw new Error('not a card');
      return node;
    } catch {
      showToast('The card could not be read.');
      return null;
    }
  }

  function doInsert(hit: CardLibraryHit, button?: HTMLButtonElement): void {
    if (button) button.disabled = true;
    void cardNode(hit)
      .then((node) => {
        if (!node || !alive) return;
        const r = insertCard(o.view, node);
        if (r === 'read-mode') showToast('This document is in read mode. Leave read mode to insert the card.');
        else o.onInserted?.();
      })
      .catch(() => showToast('The card could not be read.'))
      .finally(() => {
        if (button) button.disabled = false;
      });
  }

  function renderHit(hit: CardLibraryHit): HTMLElement {
    const li = el('li', 'pmd-card-library-card');
    li.tabIndex = -1;
    const text = el('div', 'pmd-card-library-card-text');
    text.append(el('div', 'pmd-card-library-tag', hit.tag || '(no tag)'));
    if (hit.cite || hit.shortCite) text.append(citeLine(hit));
    const bits = [hit.source];
    if (hit.copies > 1) bits.push(`in ${hit.copies} files`);
    if (!hit.highlighted) bits.push('not highlighted');
    text.append(el('div', 'pmd-card-library-from', bits.filter(Boolean).join(' · ')));
    const preview = renderPreview(hit.preview);
    if (preview) text.append(preview);
    const actions = el('div', 'pmd-card-library-actions');
    const insert = btn('pmd-text-prompt-ok pmd-card-library-insert', 'Insert', () => doInsert(hit, insert), 'Inserts the card at the cursor, formatting kept');
    const copy = btn('pmd-route-cancel pmd-card-library-copy', 'Copy', () => {
      void cardNode(hit)
        .then(async (node) => {
          if (!node) return;
          showToast((await copyCard(o.view, node)) ? 'Card copied.' : CLIPBOARD_BUSY_MESSAGE);
        })
        .catch(() => showToast('The card could not be read.'));
    });
    actions.append(insert, copy);
    li.append(text, actions);
    li.addEventListener('keydown', (e) => {
      if (e.target !== li) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        doInsert(hit, insert);
      }
    });
    return li;
  }

  const summary = (r: CardLibraryQueryResult): string => (r.total === 0 ? 'No cards in your library match this.' : r.total === 1 ? '1 matching card.' : `${r.total.toLocaleString()} matching cards.`);

  async function run(): Promise<void> {
    if (!alive) return;
    const q = box.value.trim();
    if (q === lastQuery && shown > 0) return;
    lastQuery = q;
    qid = nextLibraryQid();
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
      setStatus('The card library is in the desktop app.', 'error');
      return;
    }
    let r: CardLibraryQueryResult;
    try {
      r = await client.query({ qid: my, query: q, limit: LIBRARY_PAGE });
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
        setStatus(st.busy ? 'Your files are still being read. Try again in a moment.' : EMPTY_LIBRARY_TEXT);
        if (!st.busy) o.onEmptyLibrary?.();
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

  const rowsOf = (): HTMLElement[] => Array.from(list.querySelectorAll<HTMLElement>(':scope > li'));
  const onListKey = (e: KeyboardEvent): void => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const rows = rowsOf();
    const i = rows.indexOf(document.activeElement as HTMLElement);
    if (i < 0) return;
    e.preventDefault();
    if (e.key === 'ArrowUp' && i === 0) box.focus();
    else rows[Math.max(0, Math.min(rows.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))]?.focus();
  };
  const onBoxKey = (e: KeyboardEvent): void => {
    if (e.key === 'ArrowDown') {
      const first = rowsOf()[0];
      if (first) {
        e.preventDefault();
        first.focus();
      }
    } else if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      if (timer) clearTimeout(timer);
      lastQuery = '';
      void run();
    }
  };
  const schedule = (): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void run();
    }, debounceMs);
  };
  box.addEventListener('input', schedule);
  box.addEventListener('keydown', onBoxKey);
  list.addEventListener('keydown', onListKey);
  const offChanged = (): void => {};
  let unsubscribe: () => void = offChanged;
  void getClient().then((client) => {
    if (!client || !alive) return;
    // New cards landed: refresh a list that showed nothing yet.
    unsubscribe = client.onChanged(() => {
      if (alive && shown === 0 && box.value.trim()) {
        lastQuery = '';
        schedule();
      }
    });
  });

  return {
    el: section,
    input: box,
    search: () => {
      lastQuery = '';
      void run();
    },
    destroy: () => {
      alive = false;
      if (timer) clearTimeout(timer);
      box.removeEventListener('input', schedule);
      box.removeEventListener('keydown', onBoxKey);
      list.removeEventListener('keydown', onListKey);
      unsubscribe();
      section.remove();
    },
  };
}

// ── sources ────────────────────────────────────────────────────────────

export interface CardLibrarySources {
  el: HTMLElement;
  refresh(): void;
  destroy(): void;
}

export function mountCardLibrarySources(deps: CardLibraryUiDeps = {}): CardLibrarySources {
  const getClient = deps.client ?? getCardLibraryClient;
  const section = el('section', 'pmd-card-library-sources');
  section.setAttribute('aria-label', 'What is in your card library');
  const note = el(
    'div',
    'pmd-text-prompt-detail',
    'Add your own Word files. A folder is read where it is; a zip is copied into the library. Cards stay on this computer.',
  );
  const summary = el('div', 'pmd-card-library-summary');
  summary.setAttribute('aria-live', 'polite');
  const list = el('ul', 'pmd-card-library-source-list');
  const addRow = el('div', 'pmd-card-library-add-row');
  const add = (kind: CardLibraryAddKind): void => {
    void getClient().then(async (client) => {
      if (!client) return;
      const r = await client.add(kind).catch((err: unknown) => ({ added: 0, errors: [err instanceof Error ? err.message : String(err)] }));
      if (r && r.errors.length > 0) showToast(r.errors.slice(0, 3).join(' · '));
      refresh();
    });
  };
  const pauseBtn = btn('pmd-route-cancel pmd-card-library-pause', 'Pause', () => {
    void getClient().then((c) => c?.pause(!paused).then(refresh));
  });
  const rebuildBtn = btn(
    'pmd-route-cancel pmd-card-library-rebuild',
    'Rebuild',
    () => {
      void showConfirm({
        title: 'Rebuild the card library?',
        message: 'Every source is read again, and folders are checked for new and changed files. Search keeps working with what has been read.',
        confirmLabel: 'Rebuild',
      }).then((ok) => {
        if (ok) void getClient().then((c) => c?.rebuild().then(refresh));
      });
    },
    'Reads every source again (folders are checked for new files)',
  );
  addRow.append(
    btn('pmd-text-prompt-ok pmd-card-library-add', 'Add Word files…', () => add('files')),
    btn('pmd-route-cancel pmd-card-library-add', 'Add a folder…', () => add('folder')),
    btn('pmd-route-cancel pmd-card-library-add', 'Add a zip…', () => add('zip')),
    pauseBtn,
    rebuildBtn,
  );
  // openCaselist bulk downloads: one row per caselist.
  const cl = {
    signedIn: deps.caselist?.signedIn ?? isCaselistSignedIn,
    signIn: deps.caselist?.signIn ?? (() => import('./caselist/caselist-signin.js').then((m) => m.promptCaselistSignIn())),
    signOut: deps.caselist?.signOut ?? caselistSignOut,
    resolve: deps.caselist?.resolve ?? resolveBulkDownload,
  };
  const caselists = el('div', 'pmd-card-library-caselists');
  const caselistHead = el('div', 'pmd-card-library-caselist-head');
  const caselistTitle = el('span', 'pmd-card-library-source-label', 'openCaselist bulk downloads');
  const caselistAccount = el('span', 'pmd-card-library-caselist-account');
  caselistHead.append(caselistTitle, caselistAccount);
  const caselistNote = el('div', 'pmd-card-library-source-status');
  const caselistRows = el('ul', 'pmd-card-library-caselist-list');
  const caselistMessage = el('div', 'pmd-card-library-caselist-message');
  caselistMessage.setAttribute('aria-live', 'polite');
  caselists.append(caselistHead, caselistNote, caselistRows, caselistMessage);

  // Library packs: the shared library this build links to (only when it
  // links to one), and Export / Import of a .cmpack.
  const packs = el('div', 'pmd-card-library-packs');
  const sharedRow = el('div', 'pmd-card-library-pack-row pmd-card-library-shared');
  const packRow = el('div', 'pmd-card-library-pack-row pmd-card-library-pack');
  const packMessage = el('div', 'pmd-card-library-pack-message');
  packMessage.setAttribute('aria-live', 'polite');
  packs.append(sharedRow, packRow, packMessage);
  const sayPack = (msg: string, error = false): void => {
    packMessage.textContent = msg;
    packMessage.classList.toggle('pmd-card-library-status-error', error && !!msg);
  };

  section.append(note, addRow, caselists, packs, summary, list);

  let alive = true;
  let paused = false;
  let last: CardLibraryStatus | null = null;
  /** Caselists being looked up on openCaselist right now. */
  const resolving = new Set<string>();
  const cancelledLookups = new Set<string>();

  const say = (msg: string, error = false): void => {
    caselistMessage.textContent = msg;
    caselistMessage.classList.toggle('pmd-card-library-status-error', error && !!msg);
  };

  async function downloadCaselist(caselist: string): Promise<void> {
    if (resolving.has(caselist)) return;
    if (!cl.signedIn() && !(await cl.signIn())) return;
    if (!alive) return;
    resolving.add(caselist);
    cancelledLookups.delete(caselist);
    renderCaselists();
    try {
      say(`Asking openCaselist for the newest ${caselist} bulk file…`);
      const r = await cl.resolve(caselist, {
        onWait: (ms) => say(`openCaselist asked us to slow down. Asking again in ${Math.round(ms / 1000)} s…`),
        cancelled: () => !alive || cancelledLookups.has(caselist),
      });
      if (!r.ok) {
        if (r.kind !== 'cancelled') say(r.message, true);
        else say('');
        return;
      }
      const client = await getClient();
      if (!client) return;
      const started = await client.download(r.request);
      say(started.started ? `Downloading ${r.request.name}.` : (started.note ?? ''), false);
    } catch (err) {
      say(err instanceof Error ? err.message : String(err), true);
    } finally {
      resolving.delete(caselist);
      cancelledLookups.delete(caselist);
      refresh();
    }
  }

  function renderCaselists(): void {
    const signedIn = cl.signedIn();
    caselistAccount.replaceChildren();
    if (signedIn) {
      caselistAccount.append(
        el('span', 'pmd-card-library-source-status', 'Signed in'),
        btn('pmd-route-cancel pmd-card-library-caselist-signout', 'Sign out', () => {
          cl.signOut();
          renderCaselists();
        }),
      );
    } else {
      caselistAccount.append(
        btn('pmd-route-cancel pmd-card-library-caselist-signin', 'Sign in…', () => {
          void cl.signIn().then(() => renderCaselists());
        }),
      );
    }
    caselistNote.textContent = signedIn
      ? 'Each caselist’s weekly bulk zip of open-source files, read into the library. One download at a time; Update fetches the newest.'
      : 'Sign in with your own openCaselist (Tabroom) account to download a caselist’s weekly bulk zip. Your sign-in is used only to ask openCaselist for the file and is forgotten when this window closes.';
    caselistRows.replaceChildren();
    for (const c of CARD_LIBRARY_CASELISTS) {
      const mine = last?.sources.filter((s) => s.kind === 'caselist' && s.caselist === c) ?? [];
      const active = mine.find((s) => s.status === 'downloading');
      const failed = mine.find((s) => s.status === 'error' || s.status === 'needs-update');
      const have = mine.find((s) => s.status === 'done' || s.status === 'indexing' || s.status === 'queued');
      const li = el('li', 'pmd-card-library-caselist');
      li.dataset['caselist'] = c;
      const text = el('div', 'pmd-card-library-source-text');
      const state = resolving.has(c)
        ? 'Asking openCaselist…'
        : active
          ? sourceStatusText(active, paused)
          : failed
            ? sourceStatusText(failed, paused)
            : have
              ? `${have.fileName ?? 'Downloaded'} · ${sourceStatusText(have, paused)}`
              : 'Not downloaded';
      const stateEl = el('div', 'pmd-card-library-source-status', state);
      if (!active && !resolving.has(c) && failed) li.classList.add('pmd-card-library-source-error');
      text.append(el('div', 'pmd-card-library-source-label', c), stateEl);
      const actions = el('div', 'pmd-card-library-caselist-actions');
      if (active || resolving.has(c)) {
        const cancel = btn('pmd-route-cancel pmd-card-library-caselist-cancel', 'Cancel', () => {
          if (active) void getClient().then((client) => client?.cancelDownload(active.id).then(refresh));
          else {
            cancelledLookups.add(c);
            say('');
          }
        });
        cancel.setAttribute('aria-label', `Cancel the ${c} download`);
        actions.append(cancel);
      } else {
        const label = have || failed ? 'Update' : 'Download';
        const go = btn(
          `${have || failed ? 'pmd-route-cancel' : 'pmd-text-prompt-ok'} pmd-card-library-caselist-download`,
          label,
          () => void downloadCaselist(c),
          have ? 'Download the newest bulk file if there is a newer one' : `Download the ${c} bulk file`,
        );
        go.setAttribute('aria-label', `${label} ${c}`);
        actions.append(go);
      }
      li.append(text, actions);
      caselistRows.append(li);
    }
  }

  function renderPacks(): void {
    const st = last;
    // The shared library: only when this build links to one.
    sharedRow.replaceChildren();
    const bp = st?.builtInPack;
    sharedRow.hidden = !bp;
    if (bp && st) {
      const mine = st.sources.filter((s) => s.kind === 'pack' && s.builtIn);
      const active = mine.find((s) => s.status === 'downloading' || s.status === 'checking' || s.status === 'copying');
      const failed = mine.find((s) => s.status === 'error');
      const have = mine.find((s) => s.status === 'done' || s.status === 'indexing' || s.status === 'queued');
      const text = el('div', 'pmd-card-library-source-text');
      const size = bp.sizeBytes > 0 ? sizeText(bp.sizeBytes) : '';
      const cards = bp.cards > 0 ? plural(bp.cards, 'card') : '';
      const what = [cards, size].filter(Boolean).join(', ');
      const state = active
        ? sourceStatusText(active, paused)
        : failed
          ? sourceStatusText(failed, paused)
          : have
            ? sourceStatusText(have, paused)
            : `A ready-made card library${what ? ` (${what})` : ''}, downloaded from Google Drive and checked before it is read.`;
      text.append(el('div', 'pmd-card-library-source-label', CARD_LIBRARY_SHARED_PACK_LABEL), el('div', 'pmd-card-library-source-status', state));
      if (!active && failed) sharedRow.classList.add('pmd-card-library-source-error');
      else sharedRow.classList.remove('pmd-card-library-source-error');
      const actions = el('div', 'pmd-card-library-caselist-actions');
      if (active && active.status === 'downloading') {
        actions.append(
          btn('pmd-route-cancel pmd-card-library-shared-cancel', 'Cancel', () => {
            void getClient().then((c) => c?.cancelDownload(active.id).then(refresh));
          }),
        );
      } else if (!active) {
        const label = have ? 'Download again' : failed ? 'Try again' : 'Download';
        actions.append(
          btn(`${have ? 'pmd-route-cancel' : 'pmd-text-prompt-ok'} pmd-card-library-shared-download`, label, () => {
            void getClient().then(async (c) => {
              if (!c) return;
              const r = await c.downloadPack().catch((err: unknown) => ({ started: false, note: err instanceof Error ? err.message : String(err) }));
              sayPack(r.started ? '' : (r.note ?? ''), !r.started);
              refresh();
            });
          }),
        );
      }
      sharedRow.append(text, actions);
    }
    // Export / Import.
    packRow.replaceChildren();
    const ex = st?.export;
    const text = el('div', 'pmd-card-library-source-text');
    let state = 'Export writes every card in the library, with its highlighting and underlining, to one .cmpack file to share. Import adds one someone shared (a newer pack replaces the older one).';
    if (ex?.state === 'running') {
      state = `Exporting ${ex.fileName}: ${ex.filesDone.toLocaleString()} of ${plural(ex.files, 'file')}, ${plural(ex.cards, 'card')}`;
    } else if (ex?.state === 'done') {
      state = `Exported ${plural(ex.cards, 'card')} to ${ex.fileName} (${sizeText(ex.bytes)})${ex.skipped > 0 ? `; ${plural(ex.skipped, 'card')} could not be read again` : ''}.`;
    } else if (ex?.state === 'error') {
      state = ex.error ?? 'The export stopped.';
    } else if (ex?.state === 'cancelled') {
      state = 'Export cancelled.';
    }
    text.append(el('div', 'pmd-card-library-source-label', CARD_LIBRARY_PACK_LABEL), el('div', 'pmd-card-library-source-status', state));
    packRow.classList.toggle('pmd-card-library-source-error', ex?.state === 'error');
    const actions = el('div', 'pmd-card-library-caselist-actions');
    if (ex?.state === 'running') {
      actions.append(
        btn('pmd-route-cancel pmd-card-library-export-cancel', 'Cancel', () => {
          void getClient().then((c) => c?.cancelExport().then(refresh));
        }),
      );
    } else {
      const exportBtn = btn('pmd-route-cancel pmd-card-library-export', 'Export…', () => {
        void getClient().then(async (c) => {
          if (!c) return;
          const r = await c.exportPack().catch((err: unknown) => ({ started: false, note: err instanceof Error ? err.message : String(err) }));
          if (r && !r.started && r.note) sayPack(r.note, true);
          else sayPack('');
          refresh();
        });
      });
      exportBtn.disabled = !st || st.unique === 0;
      actions.append(exportBtn);
    }
    actions.append(btn('pmd-route-cancel pmd-card-library-import', 'Import…', () => add('pack')));
    packRow.append(text, actions);
  }

  function renderSource(s: CardLibrarySourceInfo): HTMLElement {
    const li = el('li', 'pmd-card-library-source');
    const text = el('div', 'pmd-card-library-source-text');
    const kind =
      s.kind === 'folder' ? 'Folder' : s.kind === 'zip' ? 'Zip' : s.kind === 'caselist' ? 'openCaselist' : s.kind === 'pack' ? (s.builtIn ? 'Shared' : (s.fileName ?? 'Pack')) : 'Files';
    text.append(el('div', 'pmd-card-library-source-label', s.label), el('div', 'pmd-card-library-source-status', `${kind} · ${sourceStatusText(s, paused)}`));
    if (s.status === 'error' || s.status === 'needs-update') li.classList.add('pmd-card-library-source-error');
    const remove = btn('pmd-route-cancel pmd-card-library-remove', 'Remove', () => {
      void showConfirm({
        title: `Remove “${s.label}”?`,
        message:
          s.kind === 'zip'
            ? 'Its cards leave the library and the library’s copy of the zip is deleted. Your original zip is not touched.'
            : s.kind === 'caselist'
              ? 'Its cards leave the library and the downloaded bulk zip is deleted.'
              : s.kind === 'pack'
                ? 'Its cards leave the library and the library’s copy of the pack is deleted.'
                : 'Its cards leave the library. Your Word files are not touched.',
        confirmLabel: 'Remove',
        danger: true,
      }).then((ok) => {
        if (ok) void getClient().then((c) => c?.remove(s.id).then(refresh));
      });
    });
    remove.setAttribute('aria-label', `Remove ${s.label}`);
    li.append(text, remove);
    return li;
  }

  function render(st: CardLibraryStatus): void {
    last = st;
    paused = st.paused;
    renderCaselists();
    renderPacks();
    pauseBtn.textContent = st.paused ? 'Resume' : 'Pause';
    pauseBtn.hidden = st.sources.length === 0;
    rebuildBtn.hidden = st.sources.length === 0;
    list.replaceChildren(...st.sources.map(renderSource));
    summary.textContent =
      st.sources.length === 0
        ? EMPTY_LIBRARY_TEXT
        : `${plural(st.unique, 'distinct card')} (${plural(st.cards, 'card')} read)${st.diskBytes > 0 ? ` · ${sizeText(st.diskBytes)} on disk` : ''}${st.paused ? ' · paused' : st.busy ? ' · reading…' : ''}`;
  }

  function refresh(): void {
    void getClient().then(async (client) => {
      if (!client || !alive) {
        if (!client) summary.textContent = 'The card library is in the desktop app.';
        return;
      }
      const st = await client.status().catch(() => null);
      if (st && alive) render(st);
    });
  }

  let unsubscribe: () => void = () => {};
  void getClient().then((client) => {
    if (!client || !alive) return;
    unsubscribe = client.onStatus((st) => {
      if (alive) render(st);
    });
  });
  const offSession = onCaselistSessionChange(() => {
    if (alive) renderCaselists();
  });
  renderCaselists();
  renderPacks();
  refresh();

  return {
    el: section,
    refresh,
    destroy: () => {
      alive = false;
      unsubscribe();
      offSession();
      section.remove();
    },
  };
}

// ── the dialog ─────────────────────────────────────────────────────────

let open = false;

export function isCardLibraryOpen(): boolean {
  return open;
}

export function openCardLibrary(view: EditorView, deps: CardLibraryUiDeps = {}): void {
  if (open) return;
  if (!deps.client && !cardLibraryAvailable()) {
    showToast('The card library is in the desktop app: it reads Word files on your computer.');
    return;
  }
  open = true;
  const restoreFocus = captureFocusForDialog();
  const overlayToken = pushOverlay();
  const overlay = el('div', 'pmd-route-overlay');
  const dialog = el('div', 'pmd-route-dialog pmd-card-library-dialog');
  const header = el('div', 'pmd-card-library-header');
  header.append(el('div', 'pmd-route-header', 'Card library'));
  const tabs = el('div', 'pmd-card-library-tabs');
  tabs.setAttribute('role', 'tablist');
  const searchTab = btn('pmd-card-library-tab', 'Search', () => show('search'));
  const sourcesTab = btn('pmd-card-library-tab', 'Sources', () => show('sources'));
  for (const t of [searchTab, sourcesTab]) t.setAttribute('role', 'tab');
  tabs.append(searchTab, sourcesTab);
  header.append(tabs);

  const results = mountCardLibraryResults({
    view,
    deps,
    onEmptyLibrary: () => show('sources'),
    onInserted: () => close(),
  });
  const sources = mountCardLibrarySources(deps);
  const buttons = el('div', 'pmd-text-prompt-buttons');
  const closeBtn = btn('pmd-route-cancel', 'Close', () => close());
  buttons.append(closeBtn);
  dialog.append(header, results.el, sources.el, buttons);
  overlay.append(dialog);

  function show(which: 'search' | 'sources'): void {
    const s = which === 'search';
    results.el.hidden = !s;
    sources.el.hidden = s;
    searchTab.setAttribute('aria-selected', String(s));
    sourcesTab.setAttribute('aria-selected', String(!s));
    if (s) setTimeout(() => results.input.focus(), 0);
    else sources.refresh();
  }

  let removeKeys = (): void => {};
  function close(): void {
    if (!open) return;
    open = false;
    results.destroy();
    sources.destroy();
    popOverlay(overlayToken);
    overlay.remove();
    removeKeys();
    restoreFocus();
  }

  overlay.addEventListener('click', (e) => {
    if (isBackdropClick(e, overlay)) close();
  });
  removeKeys = installModalKeys(dialog, overlayToken, (e) => {
    if (e.key === 'Escape') {
      close();
      return true;
    }
    return false;
  });
  document.body.appendChild(overlay);
  armDialogFocus(dialog, 'dialog', 'Card library');
  show('search');
}

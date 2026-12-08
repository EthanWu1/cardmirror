/**
 * App home / start screen.
 *
 * A full-window view shown when the app launches without a
 * document, when the last open doc is closed, or via the Home
 * affordance in the chrome.
 *
 * Layout (2026-12 "simple home"): one calm centered column with a
 * single focal point.
 *
 *   - One box, "Open a file or search…". Typing filters the recent files
 *     and (desktop) the search-folder files into one list under it; Enter
 *     opens the top row, the arrow keys move, Esc clears. Typing a letter
 *     anywhere on home starts a search (digits stay shortcuts).
 *   - Under it, three actions in one track: New document (raised, the
 *     primary), New flow, Open…
 *   - Then a shelf of preview cards for the most recent files (pinned
 *     first, up to four, fewer when narrow): a miniature of each file's
 *     first page in its debate styles, or a mini grid for a flow, read
 *     lazily via `previewSource` (home-preview.ts). A card shows a quiet
 *     skeleton until its picture is ready. The arrow keys move between the
 *     box, the cards (left / right) and the list.
 *   - ONE list: Recent, pinned first (a hairline sets them apart);
 *     documents and flows together, the format badge tells them apart. A
 *     pin appears on hover. First run shows how to start instead.
 *   - The column settles in once, on the first showing.
 *   - Everything else is quiet and appears only when it applies: a
 *     "Reopen last workspace (n)" link (with a Choose… checklist) and the
 *     co-editing sessions under the list; Quick cards / Convert / Settings
 *     as small icons in the top-right corner; the version bottom-right.
 *
 * Number keys (bare, not in a text field, no modal open):
 *   1 Open…   2 New document   3 Quick cards   4 New flow
 *   5 Convert files (desktop)  6 Settings (when the host supplies it)
 * Esc goes back to the document when home was opened over one.
 *
 * Visibility is driven by the `pmd-home-active` class on
 * `documentElement`: CSS hides the ribbon / nav pane / editor /
 * status bar while it's set, and reveals `.pmd-home-screen`.
 * The screen itself is mounted once and toggled.
 *
 * All actions are host-agnostic callbacks supplied by the
 * renderer (index.ts), which owns the actual new-doc / open /
 * load-in-place logic.
 */

import { appVersion } from './install-info.js';
import {
  listRecents,
  subscribeRecents,
  clearUnpinnedRecents,
  setRecentPinned,
  type RecentFile,
} from './recents-store.js';
import { baseName, fileFormat, makeFileEntry, type FileEntry } from './file-search.js';
import {
  lastWorkspace,
  subscribeLastWorkspace,
  clearLastWorkspace,
  setWorkspaceExcluded,
  type WorkspaceDoc,
  type WorkspaceSnapshot,
} from './workspace-store.js';
import { isAnyOverlayOpen } from './overlay-stack.js';
import { isEditableTarget } from './editable-target.js';
import { collabEnabled } from './collab/collab-gate.js';
import {
  listSessionRecords,
  deleteSessionRecord,
  deleteRecentRoom,
  subscribeSessionRecords,
  type PersistedSessionRecord,
} from './collab/collab-store.js';
import { endRoomOnRelay } from './collab/collab-relay.js';
import { promptForRouteChoice } from './text-prompt.js';
import { showToast } from './toast.js';
import { ThumbnailStore, type PreviewSource } from './home-preview.js';
import type { FilePreview, PreviewBlock, PreviewRun } from './home-thumbnail.js';

/** Most preview cards on the shelf, and the narrowest a card may get. */
const SHELF_MAX = 4;
const CARD_MIN_WIDTH = 124;
const CARD_GAP = 14;
/** Width of the page drawn inside a thumbnail, before scaling to fit. */
const THUMB_PAGE_WIDTH = 520;
/** Paragraphs drawn on a thumbnail (more than ever fit). */
const THUMB_BLOCKS = 18;

export interface HomeSearchListing {
  path: string;
  relPath: string;
  mtimeMs: number;
  size?: number;
}

/** Rows listed under the search box (recent matches + folder files). */
const HOME_SEARCH_LIMIT = 12;

export interface HomeScreenCallbacks {
  newDoc: () => void;
  /** Kept for older callers; no longer shown on the home screen. */
  newSpeechDoc: () => void;
  /** Create a native Flow workspace. */
  newFlow: () => void;
  open: () => void;
  /** Reopen a recent file in-place. The renderer reads the
   *  handle, mounts the doc, and prunes the entry on failure. */
  openRecent: (recent: RecentFile) => void;
  /** Reopen the ticked documents from the last saved workspace. The
   *  whole snapshot is passed; the renderer re-derives the ticked set
   *  (`selectedDocs`), the same way the Reopen Last Workspace command
   *  does. Omitted on hosts that can't reopen by path (the web
   *  edition), in which case the workspace link isn't rendered. */
  reopenWorkspace?: (snapshot: WorkspaceSnapshot) => void;
  /** Open the Quick Cards manage overlay. */
  manageQuickCards: () => void;
  /** Open a listed file by absolute path. */
  openFilePath?: (path: string, name: string) => void;
  /** Ranked `.docx` / `.cmir` matches for `query` (best first). Electron
   *  asks the file-index service, so the corpus never crosses into this
   *  window; tests inject a small list. Resolves null when no search
   *  folders are configured. Without this and `openFilePath` the box
   *  filters recent files only. */
  searchFiles?: (query: string) => Promise<HomeSearchListing[] | null>;
  /** Open the Settings panel. A corner icon (number key 6); omitted → no
   *  icon and 6 does nothing. */
  openSettings?: () => void;
  /** Wire the home screen's update button (same states and click
   *  action as the status-bar update chip, which home covers). Called
   *  once at mount with the hidden button; omitted → it stays hidden. */
  mountUpdateChip?: (el: HTMLButtonElement) => void;
  /** Open the .docx style cleaner. Electron-only; not shown on home. */
  clean?: () => void;
  /** Open the bulk .docx↔.cmir converter. Omitted (undefined) on
   *  hosts that can't do recursive folder I/O (the web edition), in
   *  which case the corner icon isn't shown (key 5 does nothing). */
  bulkConvert?: () => void;
  /** Open the (temporary) bulk-compress migration tool. Not on home. */
  bulkCompress?: () => void;
  /** Resume a persisted collaboration session in this window (M3).
   *  Only consulted while the collab gate is open. */
  resumeSession?: (roomId: string) => void;
  /** Stat and read recent files for the preview cards (desktop). Called
   *  lazily for the few files on the shelf; answers are cached per file
   *  version. Omitted: the cards show a plain page for each file. */
  previewSource?: PreviewSource;
}

/** One row of the search list: a recent file or a search-folder file. */
type SearchHit = { kind: 'recent'; recent: RecentFile } | { kind: 'file'; file: FileEntry };

class HomeScreen {
  private root!: HTMLDivElement;
  private recentsSection!: HTMLElement;
  private recentsEl!: HTMLDivElement;
  private recentsHeader!: HTMLDivElement;
  private recentsClearBtn!: HTMLButtonElement;
  private workspaceSection!: HTMLElement;
  private workspaceEl!: HTMLDivElement;
  /** Whether the workspace checklist is unfolded (kept across re-renders). */
  private workspaceExpanded = false;
  /** Set while THIS screen is writing the untick list, so the store's
   *  change notification doesn't rebuild the list under the user's
   *  cursor (the row states are already updated in place). */
  private workspaceSelfWrite = false;
  private sessionsSection!: HTMLElement;
  private sessionsEl!: HTMLDivElement;
  private backBtn!: HTMLButtonElement;
  private searchInput!: HTMLInputElement;
  private searchResultsEl!: HTMLDivElement;
  private searchStatusEl!: HTMLDivElement;
  private callbacks: HomeScreenCallbacks | null = null;
  private unsubscribe: (() => void) | null = null;
  private visible = false;
  /** Bumped per query (and on reset) so a late reply never overwrites a
   *  newer one. */
  private searchToken = 0;
  /** The last folder-search reply and the query it answers (null: none). */
  private fileHits: FileEntry[] | null = null;
  private fileQuery: string | null = null;
  /** True while a folder search for the current query is in flight. */
  private filePending = false;
  /** Whether the current showing was opened over a live document
   *  (Home button) vs. over a blank starter (launch / close-doc).
   *  Drives the "Back to document" affordance + Esc dismissal. */
  private canReturnToDoc = false;
  /** Index-aligned action runners for the number keys (see file header). */
  private actionRunners: Array<() => void> = [];
  private pillDockEl: HTMLDivElement | null = null;
  private visibilityListeners: Array<(visible: boolean) => void> = [];
  private columnEl!: HTMLDivElement;
  /** The one entrance plays on the first showing only. */
  private entered = false;
  /** The preview cards (most recent files) between the actions and the list. */
  private shelfEl!: HTMLElement;
  private thumbs: ThumbnailStore | null = null;
  private shelfObserver: ResizeObserver | null = null;
  /** The card that last had focus, so Up from the list returns to it. */
  private lastCardPath: string | null = null;

  /** Bottom-centered strip on the home overlay that hosts the receive
   *  pill while home is visible (the pill is re-parented in, so its
   *  position is the hub's own layout — not wherever the editor layer
   *  underneath happened to anchor the pill tray). Null before mount. */
  pillDock(): HTMLElement | null {
    return this.pillDockEl;
  }

  /** Notified on every show/hide TRANSITION (not on redundant calls).
   *  Used to move the receive pill between the editor tray and the
   *  home dock without home-screen knowing about pairing. */
  onVisibilityChange(cb: (visible: boolean) => void): void {
    this.visibilityListeners.push(cb);
  }

  private notifyVisibility(visible: boolean): void {
    for (const cb of this.visibilityListeners) cb(visible);
  }

  private canSearchFolders(): boolean {
    return !!this.callbacks?.searchFiles && !!this.callbacks?.openFilePath;
  }

  mount(parent: HTMLElement, callbacks: HomeScreenCallbacks): void {
    this.callbacks = callbacks;
    this.workspaceExpanded = false;

    this.root = document.createElement('div');
    this.root.className = 'pmd-home-screen';
    this.root.hidden = true;

    this.pillDockEl = document.createElement('div');
    this.pillDockEl.className = 'pmd-home-pill-dock';
    this.root.appendChild(this.pillDockEl);

    const inner = document.createElement('div');
    inner.className = 'pmd-home-inner';
    this.root.appendChild(inner);

    // Key map (see file header). Index = key - 1. Convert keeps slot 5
    // even where it's absent so Settings is always 6.
    this.actionRunners = [
      () => this.callbacks?.open(),
      () => this.callbacks?.newDoc(),
      () => this.callbacks?.manageQuickCards(),
      () => this.callbacks?.newFlow(),
      () => this.callbacks?.bulkConvert?.(),
    ];
    if (callbacks.openSettings) this.actionRunners.push(() => this.callbacks?.openSettings?.());

    // ---- Corners: Back (top-left), quiet tools (top-right) ----------
    const topbar = document.createElement('div');
    topbar.className = 'pmd-home-topbar';
    inner.appendChild(topbar);

    // "Back to document" is only meaningful when home opened over a live doc.
    this.backBtn = document.createElement('button');
    this.backBtn.type = 'button';
    this.backBtn.className = 'pmd-home-back pmd-home-back-small';
    this.backBtn.setAttribute('aria-label', 'Back to document');
    this.backBtn.title = 'Back to document (Esc)';
    const backArrow = document.createElement('span');
    backArrow.className = 'pmd-home-back-arrow';
    backArrow.setAttribute('aria-hidden', 'true');
    backArrow.textContent = '←';
    this.backBtn.appendChild(backArrow);
    const backLabel = document.createElement('span');
    backLabel.className = 'pmd-home-back-label';
    backLabel.textContent = 'Back to document';
    this.backBtn.appendChild(backLabel);
    this.backBtn.hidden = true;
    this.backBtn.addEventListener('click', () => this.hide());
    topbar.appendChild(this.backBtn);

    const tools = document.createElement('nav');
    tools.className = 'pmd-home-tools';
    tools.setAttribute('aria-label', 'More');
    // Update button — the status-bar chip is under the overlay, so an
    // update would otherwise need a document open to install. Hidden
    // until the host reports one.
    const updateBtn = document.createElement('button');
    updateBtn.type = 'button';
    updateBtn.className = 'pmd-home-update';
    updateBtn.hidden = true;
    tools.appendChild(updateBtn);
    callbacks.mountUpdateChip?.(updateBtn);
    tools.appendChild(this.toolButton('Quick cards', 'pmd-icon-bookmark', '3', this.actionRunners[2]!));
    if (callbacks.bulkConvert) {
      tools.appendChild(this.toolButton('Convert files', 'pmd-icon-reset', '5', this.actionRunners[4]!));
    }
    if (callbacks.openSettings) {
      tools.appendChild(this.toolButton('Settings', 'pmd-icon-settings', '6', this.actionRunners[5]!));
    }
    topbar.appendChild(tools);

    // ---- The column ---------------------------------------------------
    const main = document.createElement('main');
    main.className = 'pmd-home-main';
    inner.appendChild(main);
    const column = document.createElement('div');
    column.className = 'pmd-home-column';
    main.appendChild(column);
    this.columnEl = column;
    this.entered = false;

    // The one box. On a host without folder search it still filters the
    // recent files, so it's never a dead box.
    const searchSection = document.createElement('section');
    searchSection.className = 'pmd-home-search-section';
    const searchLabel = document.createElement('label');
    searchLabel.className = 'pmd-home-file-search-label';
    searchSection.appendChild(searchLabel);
    const searchIcon = document.createElement('span');
    searchIcon.className = 'pmd-icon pmd-icon-search pmd-home-file-search-icon';
    searchIcon.setAttribute('aria-hidden', 'true');
    searchLabel.appendChild(searchIcon);
    this.searchInput = document.createElement('input');
    this.searchInput.type = 'search';
    this.searchInput.className = 'pmd-home-file-search-input';
    const placeholder = this.canSearchFolders() ? 'Open a file or search…' : 'Search recent files…';
    this.searchInput.placeholder = placeholder;
    this.searchInput.setAttribute('aria-label', placeholder.replace('…', ''));
    this.searchInput.autocomplete = 'off';
    this.searchInput.spellcheck = false;
    searchLabel.appendChild(this.searchInput);
    // "/" focuses the box; shown only while it is empty and unfocused.
    const slash = document.createElement('kbd');
    slash.className = 'pmd-home-file-search-hint';
    slash.textContent = '/';
    slash.setAttribute('aria-hidden', 'true');
    searchLabel.appendChild(slash);
    column.appendChild(searchSection);

    // Three actions under the box in one quiet track, each with its number
    // key; New document is the raised one.
    const actions = document.createElement('nav');
    actions.className = 'pmd-home-actions';
    actions.setAttribute('aria-label', 'Start');
    const newDocBtn = this.actionButton('New document', 'pmd-icon-new', '2', this.actionRunners[1]!);
    newDocBtn.classList.add('pmd-home-action-primary');
    actions.appendChild(newDocBtn);
    actions.appendChild(this.actionButton('New flow', 'pmd-icon-grid', '4', this.actionRunners[3]!));
    actions.appendChild(this.actionButton('Open…', 'pmd-icon-open', '1', this.actionRunners[0]!));
    column.appendChild(actions);

    // Preview cards for the most recent files (see renderShelf).
    this.shelfEl = document.createElement('section');
    this.shelfEl.className = 'pmd-home-shelf';
    this.shelfEl.setAttribute('aria-label', 'Latest files');
    this.shelfEl.hidden = true;
    this.shelfEl.addEventListener('keydown', (e) => this.onShelfKey(e));
    column.appendChild(this.shelfEl);
    this.thumbs?.cancel();
    this.thumbs = callbacks.previewSource ? new ThumbnailStore(callbacks.previewSource) : null;
    this.shelfObserver?.disconnect();
    this.shelfObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(() => this.fitShelf()) : null;
    this.shelfObserver?.observe(this.shelfEl);

    // Search list: replaces Recent while the box holds a query.
    const results = document.createElement('section');
    results.className = 'pmd-home-results-section';
    results.setAttribute('aria-label', 'Matches');
    this.searchStatusEl = document.createElement('div');
    this.searchStatusEl.className = 'pmd-home-search-status';
    this.searchStatusEl.setAttribute('role', 'status');
    this.searchResultsEl = document.createElement('div');
    this.searchResultsEl.className = 'pmd-home-search-results';
    results.append(this.searchResultsEl, this.searchStatusEl);
    column.appendChild(results);

    this.searchInput.addEventListener('input', () => this.runSearch());
    this.searchInput.addEventListener('keydown', (e) => this.onSearchKey(e));
    this.searchResultsEl.addEventListener('keydown', (e) => this.onListKey(e, this.searchResultsEl));

    // Recent: the one list.
    this.recentsSection = document.createElement('section');
    this.recentsSection.className = 'pmd-home-recents-section';
    this.recentsHeader = document.createElement('div');
    this.recentsHeader.className = 'pmd-home-recents-header';
    const recentsTitle = document.createElement('h2');
    recentsTitle.className = 'pmd-home-section-title';
    recentsTitle.textContent = 'Recent';
    this.recentsHeader.appendChild(recentsTitle);
    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'pmd-home-recents-clear';
    clearBtn.textContent = 'Clear unpinned';
    clearBtn.title = 'Remove every file that is not pinned from this list';
    clearBtn.addEventListener('click', () => {
      clearUnpinnedRecents();
      // The button may hide itself (nothing left to clear): put focus on
      // the first row left, else on the search box.
      const next = this.recentsEl.querySelector<HTMLElement>('.pmd-home-recent:not(:disabled)');
      if (next) next.focus();
      else this.searchInput.focus();
    });
    this.recentsClearBtn = clearBtn;
    this.recentsHeader.appendChild(clearBtn);
    this.recentsSection.appendChild(this.recentsHeader);

    this.recentsEl = document.createElement('div');
    this.recentsEl.className = 'pmd-home-recents';
    this.recentsEl.addEventListener('keydown', (e) => this.onListKey(e, this.recentsEl));
    this.recentsSection.appendChild(this.recentsEl);

    // Quiet extras under the list, each only when it applies.
    this.workspaceSection = document.createElement('section');
    this.workspaceSection.className = 'pmd-home-workspace-section';
    this.workspaceSection.hidden = true;
    this.workspaceEl = document.createElement('div');
    this.workspaceEl.className = 'pmd-home-workspace';
    this.workspaceSection.appendChild(this.workspaceEl);
    this.recentsSection.appendChild(this.workspaceSection);

    // Collaboration sessions — kept apart from Recent on purpose: recents
    // rotate (capped), and a session someone shared with you must never be
    // displaced. Hidden when the collab gate is closed or none exist.
    this.sessionsSection = document.createElement('section');
    this.sessionsSection.className = 'pmd-home-sessions-section';
    this.sessionsSection.hidden = true;
    const sessionsTitle = document.createElement('h2');
    sessionsTitle.className = 'pmd-home-section-title pmd-home-subtitle';
    sessionsTitle.textContent = 'Co-editing sessions';
    this.sessionsSection.appendChild(sessionsTitle);
    this.sessionsEl = document.createElement('div');
    this.sessionsEl.className = 'pmd-home-sessions';
    this.sessionsSection.appendChild(this.sessionsEl);
    this.recentsSection.appendChild(this.sessionsSection);

    column.appendChild(this.recentsSection);

    // The version, small and grey, bottom-right.
    const version = document.createElement('span');
    version.className = 'pmd-home-version';
    version.textContent = `v${appVersion}`;
    version.title = `CardMirror version ${appVersion}`;
    inner.appendChild(version);

    parent.appendChild(this.root);

    this.unsubscribe?.();
    this.unsubscribe = subscribeRecents(() => {
      this.renderRecents();
      if (this.query() !== '') this.renderResults();
    });
    subscribeLastWorkspace(() => {
      if (!this.workspaceSelfWrite) this.renderWorkspace();
    });
    subscribeSessionRecords(() => {
      // Hidden: show() re-reads on open. A live session's persistence writes
      // (and notifies) every few seconds, and each read pulls every record's
      // full CRDT snapshot out of IndexedDB, so re-reading while hidden is
      // multi-MB of work thrown away mid-typing.
      if (this.visible) void this.renderSessions();
    });
    this.resetSearch();
    this.renderRecents();
    this.renderWorkspace();
    void this.renderSessions();
  }

  /** Show the home screen. `canReturnToDoc` (default false) is set
   *  when invoked over a live document (the Home button) so the
   *  user can dismiss back to that doc via the Back button or Esc.
   *  On launch / close-doc there's nothing behind home, so it's
   *  left false and home is the only way forward. */
  show(opts: { canReturnToDoc?: boolean } = {}): void {
    // No-op when never mounted (multi-pane mode doesn't mount the
    // home screen). Lets the goHome ribbon command be a safe
    // no-op there rather than throwing on an undefined root.
    if (!this.root) return;
    this.canReturnToDoc = !!opts.canReturnToDoc;
    this.backBtn.hidden = !this.canReturnToDoc;
    if (this.visible) return;
    this.visible = true;
    this.root.hidden = false;
    document.documentElement.classList.add('pmd-home-active');
    document.addEventListener('keydown', this.onKeyDown);
    // One quiet entrance, on the first showing only, and none under reduced
    // motion. Later showings appear at once.
    if (!this.entered) {
      this.entered = true;
      const reduced =
        typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (!reduced) {
        const column = this.columnEl;
        column.classList.add('pmd-home-enter');
        const done = (e: Event): void => {
          // animationend bubbles: a child's animation must not end it early.
          if (e.target !== column) return;
          column.classList.remove('pmd-home-enter');
          column.removeEventListener('animationend', done);
        };
        column.addEventListener('animationend', done);
      }
    }
    this.resetSearch();
    // Recents, the last workspace and sessions may have changed since last
    // shown (another window opened or closed a file); re-read.
    this.renderRecents();
    this.renderWorkspace();
    void this.renderSessions();
    this.notifyVisibility(true);
  }

  hide(): void {
    if (!this.visible) return;
    this.visible = false;
    this.thumbs?.cancel();
    this.root.hidden = true;
    document.documentElement.classList.remove('pmd-home-active');
    document.removeEventListener('keydown', this.onKeyDown);
    this.notifyVisibility(false);
  }

  private onKeyDown = (e: KeyboardEvent): void => {
    // Stand down when a modal is layered over the home screen (the shared
    // overlay stack) or focus is in a text field (the command bar, a dialog
    // input, the search box). Otherwise the Esc / 1-9 shortcuts fire over
    // the modal and swallow number input the user meant for it.
    if (isAnyOverlayOpen() || isEditableTarget(e.target)) return;
    // Esc dismisses back to the document only when there's one to
    // return to. Otherwise Esc does nothing (home is the hub).
    if (e.key === 'Escape' && this.canReturnToDoc) {
      e.preventDefault();
      this.hide();
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    // Number keys run the actions (map in the file header).
    const idx = { '1': 0, '2': 1, '3': 2, '4': 3, '5': 4, '6': 5, '7': 6, '8': 7, '9': 8 }[e.key];
    if (idx !== undefined) {
      const run = this.actionRunners[idx];
      if (run) {
        e.preventDefault();
        run();
      }
      return;
    }
    // "/" jumps to the box; any other printable letter starts a search
    // with that letter (focus moves before the key lands, so the browser
    // types it into the box).
    if (e.key === '/') {
      e.preventDefault();
      this.searchInput.focus();
      return;
    }
    if (e.key.length === 1 && e.key !== ' ' && !e.isComposing) {
      this.searchInput.focus();
    }
  };

  isVisible(): boolean {
    return this.visible;
  }

  // ---- Search ---------------------------------------------------------

  private query(): string {
    return this.searchInput ? this.searchInput.value.trim() : '';
  }

  private resetSearch(): void {
    this.searchToken++;
    if (this.searchInput) this.searchInput.value = '';
    this.fileHits = null;
    this.fileQuery = null;
    this.filePending = false;
    this.renderResults();
  }

  private onSearchKey(e: KeyboardEvent): void {
    const rows = (): HTMLButtonElement[] =>
      Array.from(this.searchResultsEl.querySelectorAll<HTMLButtonElement>('.pmd-home-search-result'));
    if (e.key === 'Enter') {
      if (e.isComposing || this.query() === '') return;
      const first = rows()[0];
      // A recent match is computed on the spot, so it always answers the
      // query in the box. A folder file must come from THIS query's reply:
      // the reply for a just-typed query may not have landed, and the old
      // top hit is the wrong file.
      if (!first) return;
      if (first.dataset.kind === 'file' && this.fileQuery !== this.query()) return;
      e.preventDefault();
      first.click();
    } else if (e.key === 'ArrowDown') {
      const first =
        this.query() !== ''
          ? rows()[0]
          : (this.visibleCards()[0] ??
            this.recentsEl.querySelector<HTMLButtonElement>('.pmd-home-recent:not(:disabled)'));
      if (first) {
        e.preventDefault();
        first.focus();
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (this.searchInput.value !== '') {
        this.resetSearch();
      } else if (this.canReturnToDoc) {
        this.hide();
      } else {
        this.searchInput.blur();
      }
    }
  }

  /** Up / Down through a list's rows; Up from the first row returns to the box. */
  private onListKey(e: KeyboardEvent, list: HTMLElement): void {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const rows = Array.from(
      list.querySelectorAll<HTMLButtonElement>('.pmd-home-search-result, .pmd-home-recent:not(:disabled)'),
    );
    const i = rows.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0) return;
    e.preventDefault();
    // Up from the first Recent row goes to the cards above it (the one last
    // used), then the box.
    const above = list === this.recentsEl ? this.cardToReturnTo() : null;
    const next = e.key === 'ArrowDown' ? rows[i + 1] : i === 0 ? (above ?? this.searchInput) : rows[i - 1];
    next?.focus();
  }

  /** Re-run the query on screen after the host's file listing changed (a
   *  scan landed for a folder just added, or for a root still cold at
   *  launch, or the search folders changed). No-op unless Home is showing
   *  with a query in the box — and never while a result row has focus,
   *  which the re-render would drop. */
  refreshSearch(): void {
    if (!this.visible || !this.searchInput) return;
    if (this.query() === '') return;
    if (this.searchResultsEl.contains(document.activeElement)) return;
    this.runSearch(true);
  }

  /** Re-filter the recent files at once, and ask the host for folder
   *  matches. The folder rows on screen stay until the reply replaces
   *  them, so typing doesn't flash; a `background` refresh leaves the
   *  status alone too. */
  private runSearch(background = false): void {
    const query = this.query();
    const token = ++this.searchToken;
    if (query === '') {
      this.fileHits = null;
      this.fileQuery = null;
      this.filePending = false;
      this.renderResults();
      return;
    }
    const search = this.callbacks?.searchFiles;
    if (!search || !this.callbacks?.openFilePath) {
      this.renderResults();
      return;
    }
    if (!background) this.filePending = true;
    this.renderResults();
    void search(query)
      .then((rows) => {
        if (token !== this.searchToken) return;
        this.fileHits = rows === null ? null : toFileEntries(rows);
        this.fileQuery = query;
        this.filePending = false;
        this.renderResults();
      })
      .catch(() => {
        if (token !== this.searchToken) return;
        this.fileHits = [];
        this.fileQuery = query;
        this.filePending = false;
        this.renderResults();
      });
  }

  /** Recent files matching every word of `query` (name or folder). */
  private recentMatches(query: string): RecentFile[] {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return this.sortedRecents().filter((r) => {
      if (r.handle == null) return false; // can't reopen from here
      const hay = `${r.filename} ${folderOf(r.handle)}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }

  /** Draw the search list for the box's query, or the idle state (no
   *  rows, Recent showing) when the box is empty. */
  private renderResults(): void {
    if (!this.searchResultsEl || !this.searchStatusEl) return;
    const query = this.query();
    this.searchResultsEl.innerHTML = '';
    this.searchStatusEl.textContent = '';
    const searching = query !== '';
    this.root?.classList.toggle('pmd-home-searching', searching);
    if (this.recentsSection) this.recentsSection.hidden = searching;
    if (this.shelfEl) this.shelfEl.classList.toggle('pmd-home-shelf-off', searching);
    (this.searchResultsEl.parentElement as HTMLElement).hidden = !searching;
    if (!searching) return;

    const hits: SearchHit[] = this.recentMatches(query).map((recent) => ({ kind: 'recent', recent }));
    const seen = new Set(hits.map((h) => (h.kind === 'recent' ? h.recent.handle : '')));
    // Folder rows (possibly the previous query's, until the reply lands).
    for (const file of this.fileHits ?? []) {
      if (seen.has(file.path)) continue;
      seen.add(file.path);
      hits.push({ kind: 'file', file });
    }
    hits.splice(HOME_SEARCH_LIMIT);
    hits.forEach((hit, i) => this.searchResultsEl.appendChild(this.searchRow(hit, i === 0)));

    const folders = this.canSearchFolders();
    const answered = this.fileQuery === query;
    if (folders && answered && this.fileHits === null) {
      this.searchStatusEl.textContent = 'Add a search folder in Settings to search your files.';
    } else if (hits.length === 0) {
      this.searchStatusEl.textContent = folders && this.filePending ? 'Searching...' : 'No matches.';
    }
  }

  private searchRow(hit: SearchHit, top: boolean): HTMLButtonElement {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'pmd-home-search-result';
    row.dataset.kind = hit.kind;
    if (top) row.classList.add('pmd-home-search-top');
    const path = hit.kind === 'recent' ? hit.recent.handle! : hit.file.path;
    row.title = path;

    const format = hit.kind === 'recent' ? (hit.recent.format ?? 'unknown') : fileFormat(path);
    row.appendChild(formatBadge(format));

    const name = document.createElement('span');
    name.className = 'pmd-home-search-name';
    name.textContent = hit.kind === 'recent' ? stripKnownExt(hit.recent.filename) : hit.file.name;
    row.appendChild(name);

    const dir = document.createElement('span');
    dir.className = 'pmd-home-search-dir';
    // Same left-truncating folder cell (LRM guards) as the Recent rows.
    dir.textContent = `\u{200e}${folderOf(path)}\u{200e}`;
    row.appendChild(dir);

    const when = document.createElement('span');
    when.className = 'pmd-home-search-when';
    when.textContent = hit.kind === 'recent' ? relativeTime(hit.recent.lastOpenedAt) : '';
    row.appendChild(when);

    const enter = document.createElement('kbd');
    enter.className = 'pmd-home-search-enter';
    enter.textContent = '↵';
    enter.setAttribute('aria-hidden', 'true');
    row.appendChild(enter);

    row.addEventListener('click', () => {
      if (hit.kind === 'recent') this.callbacks?.openRecent(hit.recent);
      else this.callbacks?.openFilePath?.(hit.file.path, baseName(hit.file.path));
    });
    return row;
  }

  // ---- Buttons ----------------------------------------------------------

  /** One of the three start actions: icon, label, number key. */
  private actionButton(title: string, icon: string, key: string, run: () => void): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pmd-home-action';
    const i = document.createElement('span');
    i.className = `pmd-icon ${icon} pmd-home-action-icon`;
    i.setAttribute('aria-hidden', 'true');
    btn.appendChild(i);
    const t = document.createElement('span');
    t.className = 'pmd-home-action-title';
    t.textContent = title;
    btn.appendChild(t);
    const kbd = document.createElement('kbd');
    kbd.className = 'pmd-home-action-key';
    kbd.textContent = key;
    btn.appendChild(kbd);
    btn.setAttribute('aria-keyshortcuts', key);
    btn.title = `${title.replace('…', '')} (${key})`;
    btn.addEventListener('click', run);
    return btn;
  }

  /** A quiet corner icon (Quick cards, Convert, Settings). */
  private toolButton(title: string, icon: string, key: string, run: () => void): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pmd-home-tool';
    btn.setAttribute('aria-label', title);
    btn.setAttribute('aria-keyshortcuts', key);
    btn.title = `${title} (${key})`;
    const i = document.createElement('span');
    i.className = `pmd-icon ${icon}`;
    i.setAttribute('aria-hidden', 'true');
    btn.appendChild(i);
    btn.addEventListener('click', run);
    return btn;
  }

  // ---- Recent -------------------------------------------------------------

  /** Pinned first, then by last opened (the store's order). Documents
   *  and flows share the one list. */
  private sortedRecents(): RecentFile[] {
    const list = listRecents();
    return [...list.filter((r) => r.pinned), ...list.filter((r) => !r.pinned)];
  }

  private renderRecents(): void {
    if (!this.recentsEl) return;
    const recents = this.sortedRecents();
    this.recentsEl.innerHTML = '';
    this.recentsClearBtn.hidden = !recents.some((r) => !r.pinned);
    this.recentsHeader.hidden = recents.length === 0;
    this.recentsEl.classList.toggle('pmd-home-recents-is-empty', recents.length === 0);
    this.renderShelf(recents);
    if (recents.length === 0) {
      // First run: say what will appear here and how to start.
      const empty = document.createElement('div');
      empty.className = 'pmd-home-recents-empty';
      const title = document.createElement('p');
      title.className = 'pmd-home-recents-empty-title';
      title.textContent = 'No recent files yet';
      const hint = document.createElement('p');
      hint.className = 'pmd-home-recents-empty-hint';
      hint.append('Files you open or save will be listed here. Press ', keycap('2'), ' for a new document or ', keycap('1'), ' to open one.');
      empty.append(title, hint);
      this.recentsEl.appendChild(empty);
      return;
    }
    let pinnedSeen = false;
    for (const r of recents) {
      // A hairline between the pinned files and the rest.
      if (pinnedSeen && !r.pinned) {
        const rule = document.createElement('div');
        rule.className = 'pmd-home-recents-rule';
        rule.setAttribute('role', 'separator');
        this.recentsEl.appendChild(rule);
        pinnedSeen = false;
      } else if (r.pinned) {
        pinnedSeen = true;
      }
      this.recentsEl.appendChild(this.recentRow(r));
    }
  }

  // ---- Preview cards -------------------------------------------------------

  /** The cards on the shelf that fit (the rest are hidden). */
  private visibleCards(): HTMLButtonElement[] {
    if (!this.shelfEl || this.shelfEl.hidden || this.shelfEl.classList.contains('pmd-home-shelf-off')) return [];
    return Array.from(this.shelfEl.querySelectorAll<HTMLButtonElement>('.pmd-home-card:not([hidden])'));
  }

  private cardToReturnTo(): HTMLButtonElement | null {
    const cards = this.visibleCards();
    return cards.find((c) => c.dataset.path === this.lastCardPath) ?? cards[0] ?? null;
  }

  /** Left / Right between cards, Down to the list, Up to the box. */
  private onShelfKey(e: KeyboardEvent): void {
    const cards = this.visibleCards();
    const i = cards.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0) return;
    let next: HTMLElement | null | undefined = null;
    if (e.key === 'ArrowRight') next = cards[i + 1];
    else if (e.key === 'ArrowLeft') next = cards[i - 1];
    else if (e.key === 'Home') next = cards[0];
    else if (e.key === 'End') next = cards[cards.length - 1];
    else if (e.key === 'ArrowUp') next = this.searchInput;
    else if (e.key === 'ArrowDown') next = this.recentsEl.querySelector<HTMLButtonElement>('.pmd-home-recent:not(:disabled)');
    else return;
    e.preventDefault();
    next?.focus();
  }

  /** How many cards fit the shelf's width, and the thumbnail scale. */
  private fitShelf(): void {
    const shelf = this.shelfEl;
    if (!shelf) return;
    const width = shelf.clientWidth;
    if (width <= 0) return;
    const fit = Math.max(1, Math.min(SHELF_MAX, Math.floor((width + CARD_GAP) / (CARD_MIN_WIDTH + CARD_GAP))));
    // Cards keep one size whatever their number: a lone file gets one
    // column of `fit`, not the whole width.
    const all = Array.from(shelf.querySelectorAll<HTMLButtonElement>('.pmd-home-card'));
    const focusLost = all.findIndex((c) => c === document.activeElement) >= fit;
    all.forEach((c, i) => (c.hidden = i >= fit));
    // The focused card was squeezed out: move focus to the last one left.
    if (focusLost) all[Math.min(fit, all.length) - 1]?.focus();
    shelf.style.setProperty('--pmd-home-cards', String(fit));
    const cardWidth = (width - CARD_GAP * (fit - 1)) / fit;
    shelf.style.setProperty('--pmd-home-thumb-scale', (cardWidth / THUMB_PAGE_WIDTH).toFixed(4));
  }

  /** Rebuild the cards for the first few reopenable recents (pinned first)
   *  and ask for their previews. A card paints at once from the last
   *  preview read, else shows a skeleton until its answer lands. */
  private renderShelf(recents: RecentFile[]): void {
    const shelf = this.shelfEl;
    if (!shelf) return;
    const picks = recents.filter((r) => r.handle != null).slice(0, SHELF_MAX);
    // A card with focus is about to be rebuilt (a missing file was dropped,
    // a pin moved it, another window changed the list): keep focus on the
    // shelf, on the same file when it is still there.
    const active = document.activeElement as HTMLElement | null;
    const hadFocus = !!active && shelf.contains(active) ? (active.dataset.path ?? '') : null;
    shelf.replaceChildren();
    shelf.hidden = picks.length === 0;
    this.thumbs?.cancel();
    if (picks.length === 0) {
      if (hadFocus !== null) this.searchInput.focus();
      return;
    }
    const cards = new Map<string, HTMLButtonElement>();
    for (const r of picks) {
      const card = this.card(r);
      cards.set(r.handle!, card);
      shelf.appendChild(card);
    }
    this.fitShelf();
    if (hadFocus !== null) {
      const visible = this.visibleCards();
      (visible.find((c) => c.dataset.path === hadFocus) ?? visible[0] ?? this.searchInput).focus();
    }
    const store = this.thumbs;
    if (!store) {
      // No way to read files here: a plain page per file, no skeletons.
      for (const r of picks) this.paintThumb(cards.get(r.handle!)!, r, null, false);
      return;
    }
    // What each card shows now, so an answer equal to it changes nothing.
    const drawn = new Map<string, FilePreview>();
    for (const r of picks) {
      const known = store.peek(r.handle!);
      if (!known) continue;
      this.paintThumb(cards.get(r.handle!)!, r, known, false);
      drawn.set(r.handle!, known);
    }
    if (!this.visible) return;
    const byPath = new Map(picks.map((r) => [r.handle!, r]));
    store.load([...byPath.keys()], (path, preview) => {
      const card = cards.get(path);
      const recent = byPath.get(path);
      if (!card || !recent || !card.isConnected) return;
      if (preview && drawn.get(path) === preview) return;
      this.paintThumb(card, recent, preview, true);
    });
  }

  /** One card: the thumbnail (a skeleton for now), the name, format and time. */
  private card(recent: RecentFile): HTMLButtonElement {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'pmd-home-card';
    card.dataset.path = recent.handle!;
    card.title = recent.handle!;
    const name = stripKnownExt(recent.filename);
    card.setAttribute('aria-label', `${name}, ${formatName(recent.format)}, opened ${relativeTime(recent.lastOpenedAt)}${recent.pinned ? ', pinned' : ''}`);

    const thumb = document.createElement('span');
    thumb.className = 'pmd-home-thumb pmd-home-thumb-loading';
    thumb.setAttribute('aria-hidden', 'true');
    card.appendChild(thumb);

    const label = document.createElement('span');
    label.className = 'pmd-home-card-name';
    label.textContent = name;
    card.appendChild(label);

    const meta = document.createElement('span');
    meta.className = 'pmd-home-card-meta';
    meta.appendChild(formatBadge(recent.format ?? 'unknown'));
    const when = document.createElement('span');
    when.className = 'pmd-home-card-when';
    when.textContent = relativeTime(recent.lastOpenedAt);
    meta.appendChild(when);
    if (recent.pinned) {
      const pin = document.createElement('span');
      pin.className = 'pmd-icon pmd-icon-pin pmd-home-card-pin';
      pin.setAttribute('aria-hidden', 'true');
      meta.appendChild(pin);
    }
    card.appendChild(meta);

    card.addEventListener('click', () => this.callbacks?.openRecent(recent));
    card.addEventListener('focus', () => {
      this.lastCardPath = recent.handle;
    });
    return card;
  }

  /** Draw a card's thumbnail: the miniature page, the mini flow grid, or a
   *  quiet placeholder (missing / unreadable / nothing to read with). */
  private paintThumb(card: HTMLButtonElement, recent: RecentFile, preview: FilePreview | null, fade: boolean): void {
    const thumb = card.querySelector<HTMLElement>('.pmd-home-thumb');
    if (!thumb) return;
    const page = document.createElement('span');
    page.className = 'pmd-home-thumb-page';
    let kind = 'empty';
    if (preview?.kind === 'doc' && preview.blocks.length > 0) {
      kind = 'doc';
      for (const block of preview.blocks.slice(0, THUMB_BLOCKS)) page.appendChild(thumbBlock(block));
    } else if (preview?.kind === 'flow') {
      kind = 'flow';
      page.appendChild(thumbFlow(preview));
    } else if (preview?.kind === 'doc') {
      kind = 'blank'; // a real, empty document: a blank page
    }
    if (kind === 'empty') {
      const icon = document.createElement('span');
      icon.className = `pmd-icon ${recent.format === 'cmflow' ? 'pmd-icon-grid' : 'pmd-icon-new'} pmd-home-thumb-icon`;
      thumb.replaceChildren(icon);
    } else {
      thumb.replaceChildren(page);
    }
    thumb.className = `pmd-home-thumb pmd-home-thumb-${kind}`;
    if (fade) thumb.classList.add('pmd-home-thumb-in');
  }

  /** A recent-file row: the open button (format, name, folder, when)
   *  and, for files with a path, a pin toggle beside it. */
  private recentRow(recent: RecentFile): HTMLDivElement {
    const wrap = document.createElement('div');
    wrap.className = 'pmd-home-recent-row';
    if (recent.pinned) wrap.classList.add('pmd-home-recent-pinned');

    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'pmd-home-recent';
    // Web entries (handle === null) can't be reopened directly —
    // dim them and disable the click.
    const reopenable = recent.handle != null;
    if (!reopenable) {
      row.classList.add('pmd-home-recent-unavailable');
      row.disabled = true;
      row.title = 'Opened in the browser. Use Open to pick it again.';
    } else {
      row.title = recent.handle ?? recent.filename;
    }

    row.appendChild(formatBadge(recent.format ?? 'unknown'));

    const name = document.createElement('span');
    name.className = 'pmd-home-recent-name';
    // The format badge already says .cmir / .docx / flow, so drop the
    // extension from the displayed name.
    name.textContent = stripKnownExt(recent.filename);
    name.title = recent.filename;
    row.appendChild(name);

    const path = document.createElement('span');
    path.className = 'pmd-home-recent-path';
    // The folder, not the full path: the name is already beside it.
    // LRM guards keep a left-truncated (rtl) path reading left to right.
    const folder = recent.handle ? folderOf(recent.handle) : '';
    path.textContent = folder ? `\u{200e}${folder}\u{200e}` : '';
    row.appendChild(path);

    const when = document.createElement('span');
    when.className = 'pmd-home-recent-when';
    when.textContent = relativeTime(recent.lastOpenedAt);
    when.title = new Date(recent.lastOpenedAt).toLocaleString();
    row.appendChild(when);

    if (reopenable) {
      row.addEventListener('click', () => this.callbacks?.openRecent(recent));
    }
    wrap.appendChild(row);

    if (reopenable) {
      const pin = document.createElement('button');
      pin.type = 'button';
      pin.className = 'pmd-home-recent-pin';
      pin.dataset.handle = recent.handle ?? '';
      pin.title = recent.pinned ? 'Unpin' : 'Pin to the top of the list';
      // Constant name; aria-pressed carries the state.
      pin.setAttribute('aria-label', `Pin ${recent.filename}`);
      pin.setAttribute('aria-pressed', recent.pinned ? 'true' : 'false');
      const icon = document.createElement('span');
      icon.className = 'pmd-icon pmd-icon-pin';
      icon.setAttribute('aria-hidden', 'true');
      pin.appendChild(icon);
      pin.addEventListener('click', () => {
        const list = wrap.parentElement;
        setRecentPinned(recent.handle, !recent.pinned);
        // The store change rebuilt the list: keep focus on this file's pin.
        const again = Array.from(list?.querySelectorAll<HTMLButtonElement>('.pmd-home-recent-pin') ?? []).find(
          (b) => b.dataset.handle === recent.handle,
        );
        again?.focus();
      });
      wrap.appendChild(pin);
    }
    return wrap;
  }

  // ---- Sessions -----------------------------------------------------------

  /** Rebuild the Sessions list from the collab store. Hidden when
   *  the gate is closed or no records exist; otherwise one row per
   *  persisted session, newest first (the list scrolls via CSS). */
  private async renderSessions(): Promise<void> {
    if (!this.sessionsSection) return;
    if (!collabEnabled()) {
      this.sessionsSection.hidden = true;
      return;
    }
    const records = (await listSessionRecords()).filter((r) => r.durableRoom !== true);
    this.sessionsSection.hidden = records.length === 0;
    this.sessionsEl.innerHTML = '';
    for (const r of records) {
      this.sessionsEl.appendChild(this.sessionRow(r));
    }
  }

  private sessionRow(record: PersistedSessionRecord): HTMLDivElement {
    const wrap = document.createElement('div');
    wrap.className = 'pmd-home-session';

    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'pmd-home-session-open';
    row.title = record.role === 'spectator' ? 'Watch this session again' : 'Resume this collaboration session';

    const chip = document.createElement('span');
    chip.className = 'pmd-home-recent-format pmd-home-session-role';
    chip.textContent = record.role === 'host' ? 'HOST' : record.role === 'spectator' ? 'WATCHING' : 'JOINED';
    row.appendChild(chip);

    const name = document.createElement('span');
    name.className = 'pmd-home-recent-name';
    name.textContent = record.docTitle || 'Collaboration session';
    name.title = name.textContent;
    row.appendChild(name);

    const meta = document.createElement('span');
    meta.className = 'pmd-home-recent-path';
    // "saved", not "synced": updatedAt is the local persist-write time, which
    // advances while fully offline.
    meta.textContent = `saved ${relativeTime(record.updatedAt)}`;
    row.appendChild(meta);

    row.addEventListener('click', () => this.callbacks?.resumeSession?.(record.roomId));
    wrap.appendChild(row);

    const forget = document.createElement('button');
    forget.type = 'button';
    forget.className = 'pmd-home-session-forget';
    forget.textContent = '✕';
    forget.title =
      record.role === 'host'
        ? 'End this session (or just forget your copy)'
        : 'Forget this session (your partner is unaffected)';
    forget.setAttribute(
      'aria-label',
      record.role === 'host' ? 'End or forget this session' : 'Forget this session',
    );
    forget.addEventListener('click', (e) => {
      e.stopPropagation();
      // Participant: purely local — abandoning your copy leaves the room (and
      // everyone in it) untouched.
      if (record.role !== 'host') {
        // Forget means forget: the remembered room key goes too, or the
        // session would reappear under "left" in the Join list.
        void deleteSessionRecord(record.roomId);
        void deleteRecentRoom(record.roomId).catch(() => {});
        return;
      }
      // Host: X should be able to actually END the session. Just deleting the
      // record left the room alive on the relay — previously-invited partners
      // could silently rejoin a session the host thought was gone (field bug,
      // 2026-07-10) — and threw away the host's only handle for ending it.
      void (async (): Promise<void> => {
        const title = record.docTitle || 'this session';
        const choice = await promptForRouteChoice({
          message: `End the session for “${title}”?`,
          choices: [
            {
              value: 'end',
              label: 'End Session',
              tone: 'danger',
              description:
                'Ends it for every participant — they keep their current copies but can no longer sync or rejoin.',
            },
            {
              value: 'forget',
              label: 'Forget My Copy',
              description: 'Removes it from this list only. Others in the session can keep editing.',
            },
          ],
        });
        if (choice === 'end') {
          try {
            await endRoomOnRelay(record.roomId);
          } catch (err) {
            // Keep the record so the host can retry — deleting it without the
            // tombstone would recreate the silent-rejoin bug.
            showToast(
              `Couldn't end the session — check your connection and try again. (${err instanceof Error ? err.message : err})`,
            );
            return;
          }
          await deleteSessionRecord(record.roomId);
          await deleteRecentRoom(record.roomId); // ended: nothing left to rejoin
          showToast('Session ended for everyone');
        } else if (choice === 'forget') {
          await deleteSessionRecord(record.roomId);
          // And the remembered key: left in place, the Join list offered
          // the room again as "You hosted", and picking it rejoined as a
          // plain participant with no way to End.
          await deleteRecentRoom(record.roomId);
        }
      })();
    });
    wrap.appendChild(forget);

    return wrap;
  }

  // ---- Last workspace -----------------------------------------------------

  /** Rebuild the last-workspace link from the store: "Reopen last
   *  workspace (n)" reopens the ticked documents in one click, and
   *  Choose… unfolds the checklist (with All / None / Forget). Ticks
   *  persist through the store, so the Reopen Last Workspace command
   *  honours them too. Hidden when there's no snapshot, and on hosts
   *  that can't reopen by path. */
  private renderWorkspace(): void {
    if (!this.workspaceSection) return;
    const snapshot = this.callbacks?.reopenWorkspace ? lastWorkspace() : null;
    this.workspaceSection.hidden = snapshot === null;
    this.workspaceEl.replaceChildren();
    if (!snapshot) return;
    // The untick list lives in the store, not in this screen, so one
    // untick is durable — it survives sessions and governs the Reopen
    // Last Workspace command too — rather than a filter that only
    // applies to this click.
    const unchecked = new Set(snapshot.excluded);
    const persist = (): void => {
      this.workspaceSelfWrite = true;
      try {
        setWorkspaceExcluded(unchecked);
      } finally {
        this.workspaceSelfWrite = false;
      }
    };
    const selected = (): WorkspaceDoc[] => snapshot.docs.filter((d) => !unchecked.has(d.path));

    const row = document.createElement('div');
    row.className = 'pmd-home-workspace-row';
    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'pmd-home-workspace-open';
    openBtn.title = `Saved ${relativeTime(snapshot.savedAt)}`;
    openBtn.addEventListener('click', () => {
      if (selected().length === 0) return;
      // `snapshot` was captured when this list was built, and ticking a
      // box deliberately does NOT re-render (that would rebuild the
      // list under the cursor) — so its `excluded` is stale by now.
      // Send what's on screen; the renderer filters on it.
      this.callbacks?.reopenWorkspace?.({ ...snapshot, excluded: [...unchecked] });
    });
    row.appendChild(openBtn);

    const panel = document.createElement('div');
    panel.className = 'pmd-home-workspace-panel';
    panel.id = 'pmd-home-workspace-panel';
    panel.hidden = !this.workspaceExpanded;

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'pmd-home-workspace-toggle';
    toggle.textContent = 'Choose…';
    toggle.title = 'Choose which documents to reopen';
    toggle.setAttribute('aria-controls', panel.id);
    toggle.setAttribute('aria-expanded', String(this.workspaceExpanded));
    toggle.addEventListener('click', () => {
      this.workspaceExpanded = !this.workspaceExpanded;
      panel.hidden = !this.workspaceExpanded;
      toggle.setAttribute('aria-expanded', String(this.workspaceExpanded));
    });
    row.appendChild(toggle);

    const boxes: HTMLInputElement[] = [];
    const selectAll = (checked: boolean): void => {
      unchecked.clear();
      if (!checked) for (const d of snapshot.docs) unchecked.add(d.path);
      for (const b of boxes) b.checked = checked;
      persist();
      syncSummary();
    };
    const tools = document.createElement('div');
    tools.className = 'pmd-home-workspace-tools';
    const allBtn = document.createElement('button');
    allBtn.type = 'button';
    allBtn.className = 'pmd-home-workspace-select';
    allBtn.textContent = 'All';
    allBtn.title = 'Select every document';
    allBtn.addEventListener('click', () => selectAll(true));
    const noneBtn = document.createElement('button');
    noneBtn.type = 'button';
    noneBtn.className = 'pmd-home-workspace-select';
    noneBtn.textContent = 'None';
    noneBtn.title = 'Deselect every document';
    noneBtn.addEventListener('click', () => selectAll(false));
    const forget = document.createElement('button');
    forget.type = 'button';
    forget.className = 'pmd-home-workspace-select pmd-home-workspace-forget';
    forget.textContent = 'Forget';
    forget.title = 'Forget the saved workspace';
    forget.addEventListener('click', () => clearLastWorkspace());
    tools.append(allBtn, noneBtn, forget);
    panel.appendChild(tools);

    // The link's label is derived from the ticks, so a change updates it
    // in place rather than re-rendering (which would rebuild the list
    // under the user's cursor).
    const syncSummary = (): void => {
      const docs = selected();
      openBtn.disabled = docs.length === 0;
      openBtn.textContent = docs.length === 0 ? 'Nothing selected to reopen' : `Reopen last workspace (${docs.length})`;
      allBtn.disabled = docs.length === snapshot.docs.length;
      noneBtn.disabled = docs.length === 0;
    };

    const list = document.createElement('div');
    list.className = 'pmd-home-workspace-list';
    for (const doc of snapshot.docs) {
      const item = document.createElement('label');
      item.className = 'pmd-home-workspace-item';
      item.title = doc.path;
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = !unchecked.has(doc.path);
      box.addEventListener('change', () => {
        if (box.checked) unchecked.delete(doc.path);
        else unchecked.add(doc.path);
        persist();
        syncSummary();
      });
      boxes.push(box);
      const label = document.createElement('span');
      label.className = 'pmd-home-recent-name';
      label.textContent = stripKnownExt(doc.filename);
      const path = document.createElement('span');
      path.className = 'pmd-home-recent-path';
      // Left-truncating folder cell, same LRM guards as the recent rows.
      path.textContent = `\u{200e}${folderOf(doc.path)}\u{200e}`;
      item.append(box, formatBadge(doc.format ?? 'unknown'), label, path);
      list.appendChild(item);
    }
    panel.appendChild(list);

    syncSummary();
    this.workspaceEl.append(row, panel);
  }
}

/** A small inline keycap, for hint text. */
function keycap(key: string): HTMLElement {
  const k = document.createElement('kbd');
  k.className = 'pmd-home-keycap';
  k.textContent = key;
  return k;
}

/** The small format badge: DOCX / CMIR / FLOW. */
function formatBadge(format: string): HTMLSpanElement {
  const fmt = document.createElement('span');
  fmt.className = `pmd-home-recent-format pmd-home-recent-format-${format}`;
  fmt.textContent = format === 'cmflow' ? 'FLOW' : format === 'unknown' ? '?' : format.toUpperCase();
  return fmt;
}

/** Spoken name of a format, for a card's label. */
function formatName(format: string | null | undefined): string {
  if (format === 'cmflow') return 'flow';
  if (format === 'docx') return 'Word document';
  if (format === 'cmir') return 'CardMirror document';
  return 'file';
}

/** One paragraph of a thumbnail, in its debate style. */
function thumbBlock(block: PreviewBlock): HTMLElement {
  const p = document.createElement('span');
  p.className = `pmd-home-tb pmd-home-tb-${block.kind}`;
  for (const run of block.runs) p.appendChild(thumbRun(run));
  return p;
}

function thumbRun(run: PreviewRun): Node {
  if (!run.cite && !run.u && !run.em && !run.b && !run.hl) return document.createTextNode(run.text);
  const span = document.createElement('span');
  const cls: string[] = [];
  if (run.cite) cls.push('pmd-home-tr-cite');
  if (run.u) cls.push('pmd-home-tr-u');
  if (run.em) cls.push('pmd-home-tr-em');
  if (run.b) cls.push('pmd-home-tr-b');
  if (run.hl) {
    // The editor's own highlight colors (Word's named set).
    cls.push('pmd-highlight');
    span.dataset.highlight = run.hl;
  }
  span.className = cls.join(' ');
  span.textContent = run.text;
  return span;
}

/** A flow's first columns as a small grid: speech names over a few entries. */
function thumbFlow(flow: Extract<FilePreview, { kind: 'flow' }>): HTMLElement {
  const grid = document.createElement('span');
  grid.className = 'pmd-home-tf';
  if (flow.side) grid.dataset.side = flow.side;
  const cols = flow.columns.length > 0 ? flow.columns : [{ label: '', entries: [] }];
  grid.style.setProperty('--pmd-home-tf-cols', String(cols.length));
  for (const col of cols) {
    const c = document.createElement('span');
    c.className = 'pmd-home-tf-col';
    const head = document.createElement('span');
    head.className = 'pmd-home-tf-head';
    head.textContent = col.label || ' ';
    c.appendChild(head);
    for (const entry of col.entries) {
      const cell = document.createElement('span');
      cell.className = 'pmd-home-tf-cell';
      cell.textContent = entry;
      c.appendChild(cell);
    }
    grid.appendChild(c);
  }
  return grid;
}

/** Compact "3m ago" / "2h ago" / "5d ago"; a date past a month. */
function relativeTime(ts: number): string {
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 2 * 86400) return 'yesterday';
  if (s < 30 * 86400) return `${Math.floor(s / 86400)}d ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/** The folder part of an absolute path (either separator). */
function folderOf(p: string): string {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return i > 0 ? p.slice(0, i) : '';
}

function toFileEntries(list: readonly HomeSearchListing[]): FileEntry[] {
  const byPath = new Map<string, FileEntry>();
  for (const it of list) {
    if (!it.path || !it.relPath) continue;
    if (byPath.has(it.path)) continue;
    // makeFileEntry also precomputes the lowercased name/dir this tree's
    // matcher relies on (it lowercased per keystroke before).
    byPath.set(it.path, makeFileEntry(it.path, it.relPath, Number.isFinite(it.mtimeMs) ? it.mtimeMs : 0));
  }
  return [...byPath.values()];
}

/** Drop a trailing openable extension for display. */
function stripKnownExt(name: string): string {
  return name.replace(/\.(cmir|docx|cmflow)$/i, '');
}

export const homeScreen = new HomeScreen();

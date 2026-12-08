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
 *   - ONE list: Recent, pinned first (a hairline sets them apart);
 *     documents and flows together, the format badge tells them apart. A
 *     pin appears on hover. First run shows how to start instead.
 *   - At wide windows, the outline (pocket / hat / block) of the row under
 *     the pointer or the keyboard appears beside the list, read lazily via
 *     `loadOutline` (home-preview.ts); nothing shows until it is ready.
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
import { OUTLINE_MAX, type OutlineEntry } from './home-outline.js';
import { OutlinePreview, type OutlineLoader, type PreviewTarget } from './home-preview.js';

/** Outline lines the preview shows before "n more". */
const PREVIEW_LINES = 14;
/** The preview sits beside the column; narrower windows have no room. */
const PREVIEW_MIN_WIDTH = 1180;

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
  /** Read a recent file's pocket / hat / block headings for the preview
   *  beside the list (desktop). Called lazily for the row under the pointer
   *  or the keyboard, aborted when that changes; resolve null for none.
   *  Omitted: no preview. */
  loadOutline?: OutlineLoader;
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
  private previewEl!: HTMLElement;
  private preview: OutlinePreview | null = null;
  /** The recent row under the pointer / with keyboard focus (preview source). */
  private hoverRecent: RecentFile | null = null;
  private focusRecent: RecentFile | null = null;
  /** Whether the pointer (true) or the keyboard moved last. */
  private previewByHover = false;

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
    this.recentsEl.addEventListener('mouseleave', () => {
      this.hoverRecent = null;
      this.updatePreview();
    });
    this.recentsSection.appendChild(this.recentsEl);

    // Outline of the row under the pointer / keyboard, beside the list.
    this.previewEl = document.createElement('aside');
    this.previewEl.className = 'pmd-home-preview';
    this.previewEl.hidden = true;
    this.recentsSection.appendChild(this.previewEl);
    this.preview?.cancel();
    this.preview = null; // made on first use (see previewer)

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
    this.hoverRecent = null;
    this.focusRecent = null;
    this.preview?.cancel();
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
          : this.recentsEl.querySelector<HTMLButtonElement>('.pmd-home-recent:not(:disabled)');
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
    const next = e.key === 'ArrowDown' ? rows[i + 1] : i === 0 ? this.searchInput : rows[i - 1];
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
    (this.searchResultsEl.parentElement as HTMLElement).hidden = !searching;
    if (!searching) return;
    this.hoverRecent = null;
    this.focusRecent = null;
    this.preview?.cancel();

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
    // The rows were rebuilt: what was under the pointer / focus is gone.
    this.hoverRecent = null;
    this.focusRecent = null;
    this.preview?.cancel();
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

  // ---- Outline preview ---------------------------------------------------

  private previewer(): OutlinePreview | null {
    const load = this.callbacks?.loadOutline;
    if (!load) return null;
    this.preview ??= new OutlinePreview(load, (target, outline) => this.renderPreview(target, outline));
    return this.preview;
  }

  private previewHasRoom(): boolean {
    return typeof window.matchMedia !== 'function' || window.matchMedia(`(min-width: ${PREVIEW_MIN_WIDTH}px)`).matches;
  }

  /** Point the preview at whichever of the hovered / focused rows moved
   *  last, else the other. */
  private updatePreview(): void {
    const previewer = this.previewer();
    if (!previewer) return;
    const recent = this.previewByHover
      ? (this.hoverRecent ?? this.focusRecent)
      : (this.focusRecent ?? this.hoverRecent);
    if (!this.visible || !recent || recent.handle == null || recent.format === 'cmflow' || !this.previewHasRoom()) {
      previewer.request(null);
      return;
    }
    previewer.request({ path: recent.handle, stamp: recent.lastOpenedAt, name: stripKnownExt(recent.filename) });
  }

  private renderPreview(target: PreviewTarget | null, outline: OutlineEntry[] | null): void {
    const el = this.previewEl;
    if (!el) return;
    el.replaceChildren();
    if (!target || !outline || outline.length === 0) {
      el.hidden = true;
      el.removeAttribute('aria-label');
      return;
    }
    const name = target.name ?? baseName(target.path);
    el.setAttribute('aria-label', `Outline of ${name}`);
    const title = document.createElement('p');
    title.className = 'pmd-home-preview-title';
    title.textContent = name;
    el.appendChild(title);
    const list = document.createElement('ol');
    list.className = 'pmd-home-preview-list';
    for (const entry of outline.slice(0, PREVIEW_LINES)) {
      const li = document.createElement('li');
      li.className = `pmd-home-preview-h pmd-home-preview-h${entry.level}`;
      li.textContent = entry.text;
      list.appendChild(li);
    }
    el.appendChild(list);
    const more = outline.length - PREVIEW_LINES;
    if (more > 0) {
      const tail = document.createElement('p');
      tail.className = 'pmd-home-preview-more';
      tail.textContent = `${more}${outline.length >= OUTLINE_MAX ? '+' : ''} more`;
      el.appendChild(tail);
    }
    el.hidden = false;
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

    // Every row moves the preview: one that can't be reopened clears it
    // rather than leaving the previous file's outline beside it.
    wrap.addEventListener('mouseenter', () => {
      this.hoverRecent = recent; // no path: updatePreview shows nothing
      this.previewByHover = true;
      this.updatePreview();
    });
    if (reopenable) {
      row.addEventListener('click', () => this.callbacks?.openRecent(recent));
      row.addEventListener('focus', () => {
        this.focusRecent = recent;
        // The latest move wins: arrowing with the pointer resting on the
        // list follows the keyboard.
        this.previewByHover = false;
        this.updatePreview();
      });
      row.addEventListener('blur', () => {
        if (this.focusRecent === recent) this.focusRecent = null;
        this.updatePreview();
      });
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

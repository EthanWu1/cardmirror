/**
 * App home / start screen.
 *
 * A full-window view shown when the app launches without a
 * document, when the last open doc is closed, or via the Home
 * affordance in the chrome. Keeps the start surface close to Word:
 * a small sidebar with primary actions, a file search box, recent
 * files, and active collaboration sessions.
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
import {
  baseName,
  dirName,
  fileFormat,
  stripFileExt,
  makeFileEntry,
  type FileEntry,
} from './file-search.js';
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

export interface HomeSearchListing {
  path: string;
  relPath: string;
  mtimeMs: number;
  size?: number;
}

/** Matches listed under the home search box. */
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
   *  edition), in which case the Workspace section isn't rendered. */
  reopenWorkspace?: (snapshot: WorkspaceSnapshot) => void;
  /** Open the Quick Cards manage overlay. */
  manageQuickCards: () => void;
  /** Open a listed file by absolute path. */
  openFilePath?: (path: string, name: string) => void;
  /** Ranked `.docx` / `.cmir` matches for `query` (best first; '' lists the
   *  newest). Electron asks the file-index service, so the corpus never
   *  crosses into this window; tests inject a small list. Resolves null
   *  when no search folders are configured. Without this and
   *  `openFilePath` the search box isn't shown. */
  searchFiles?: (query: string) => Promise<HomeSearchListing[] | null>;
  /** Open the Settings panel. Rendered as the sixth sidebar action
   *  (number key 6); omitted → no action. */
  openSettings?: () => void;
  /** Wire the home screen's update button (same states and click
   *  action as the status-bar update chip, which home covers). Called
   *  once at mount with the hidden button; omitted → it stays hidden. */
  mountUpdateChip?: (el: HTMLButtonElement) => void;
  /** Open the .docx style cleaner. Electron-only (recursive folder I/O +
   *  write-to-path), like bulkConvert; omitted on the web edition. */
  clean?: () => void;
  /** Open the bulk .docx↔.cmir converter. Omitted (undefined) on
   *  hosts that can't do recursive folder I/O (the web edition), in
   *  which case the button isn't shown. */
  bulkConvert?: () => void;
  /** Open the (temporary) bulk-compress migration tool. Electron-only,
   *  same as bulkConvert. */
  bulkCompress?: () => void;
  /** Resume a persisted collaboration session in this window (M3).
   *  Only consulted while the collab gate is open. */
  resumeSession?: (roomId: string) => void;
}

class HomeScreen {
  private root!: HTMLDivElement;
  private recentsEl!: HTMLDivElement;
  private recentsClearBtn!: HTMLButtonElement;
  private flowsSection!: HTMLElement;
  private flowsEl!: HTMLDivElement;
  private workspaceSection!: HTMLElement;
  private workspaceEl!: HTMLDivElement;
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
  /** The query the search rows on screen answer (null: none shown). */
  private renderedQuery: string | null = null;
  /** Whether the current showing was opened over a live document
   *  (Home button) vs. over a blank starter (launch / close-doc).
   *  Drives the "Back to document" affordance + Esc dismissal. */
  private canReturnToDoc = false;
  /** Index-aligned action runners for the numbered home shortcuts. */
  private actionRunners: Array<() => void> = [];
  private pillDockEl: HTMLDivElement | null = null;
  private visibilityListeners: Array<(visible: boolean) => void> = [];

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

  mount(parent: HTMLElement, callbacks: HomeScreenCallbacks): void {
    this.callbacks = callbacks;
    this.resetSearch();

    this.root = document.createElement('div');
    this.root.className = 'pmd-home-screen';
    this.root.hidden = true;

    this.pillDockEl = document.createElement('div');
    this.pillDockEl.className = 'pmd-home-pill-dock';
    this.root.appendChild(this.pillDockEl);

    const inner = document.createElement('div');
    inner.className = 'pmd-home-inner';
    this.root.appendChild(inner);

    const shell = document.createElement('div');
    shell.className = 'pmd-home-shell';
    inner.appendChild(shell);

    const sidebar = document.createElement('aside');
    sidebar.className = 'pmd-home-sidebar';
    shell.appendChild(sidebar);

    // "Back to document" is only meaningful when home opened over a live doc.
    this.backBtn = document.createElement('button');
    this.backBtn.type = 'button';
    this.backBtn.className = 'pmd-home-back pmd-home-back-small';
    this.backBtn.setAttribute('aria-label', 'Back to document');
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
    sidebar.appendChild(this.backBtn);

    this.actionRunners = [
      () => this.callbacks?.open(),
      () => this.callbacks?.newDoc(),
      () => this.callbacks?.manageQuickCards(),
      () => this.callbacks?.newFlow(),
      () => this.callbacks?.bulkConvert?.(),
    ];
    // Settings rides the same numbered sidebar (key 6) when the host
    // supplies it; the speech/clean/learn tiles stay off this screen.
    if (callbacks.openSettings) this.actionRunners.push(() => this.callbacks?.openSettings?.());
    const actions = document.createElement('nav');
    actions.className = 'pmd-home-actions';
    actions.setAttribute('aria-label', 'Home actions');
    // Each row shows the number key that runs it. Convert needs recursive
    // folder I/O (desktop only): a host without it gets no dead row, but
    // Settings keeps key 6 so the shortcuts never shift between editions.
    actions.appendChild(this.actionCard('Open', '', this.actionRunners[0]!, { icon: 'pmd-icon-open', key: '1' }));
    actions.appendChild(this.actionCard('New document', '', this.actionRunners[1]!, { icon: 'pmd-icon-new', key: '2' }));
    actions.appendChild(this.actionCard('Quick cards', '', this.actionRunners[2]!, { icon: 'pmd-icon-bookmark', key: '3' }));
    actions.appendChild(this.actionCard('New flow', '', this.actionRunners[3]!, { icon: 'pmd-icon-grid', key: '4' }));
    if (callbacks.bulkConvert || callbacks.openSettings) {
      const sep = document.createElement('div');
      sep.className = 'pmd-home-actions-sep';
      sep.setAttribute('role', 'separator');
      actions.appendChild(sep);
    }
    if (callbacks.bulkConvert) {
      actions.appendChild(this.actionCard('Convert files', '', this.actionRunners[4]!, { icon: 'pmd-icon-reset', key: '5' }));
    }
    if (callbacks.openSettings) {
      actions.appendChild(this.actionCard('Settings', '', this.actionRunners[5]!, { icon: 'pmd-icon-settings', key: '6' }));
    }
    sidebar.appendChild(actions);
    // Update button — the status-bar chip is under the overlay, so an
    // update would otherwise need a document open to install. Hidden
    // until the host reports one.
    const updateBtn = document.createElement('button');
    updateBtn.type = 'button';
    updateBtn.className = 'pmd-home-update';
    updateBtn.hidden = true;
    sidebar.appendChild(updateBtn);
    callbacks.mountUpdateChip?.(updateBtn);
    // The version, small and grey, at the foot of the sidebar.
    const version = document.createElement('span');
    version.className = 'pmd-home-version pmd-home-sidebar-version';
    version.textContent = `v${appVersion}`;
    version.title = `CardMirror version ${appVersion}`;
    sidebar.appendChild(version);

    const main = document.createElement('main');
    main.className = 'pmd-home-main';
    shell.appendChild(main);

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
    this.searchInput.placeholder = 'Search everything';
    this.searchInput.setAttribute('aria-label', 'Search everything');
    this.searchInput.autocomplete = 'off';
    searchLabel.appendChild(this.searchInput);
    this.searchStatusEl = document.createElement('div');
    this.searchStatusEl.className = 'pmd-home-search-status';
    searchSection.appendChild(this.searchStatusEl);
    this.searchResultsEl = document.createElement('div');
    this.searchResultsEl.className = 'pmd-home-search-results';
    searchSection.appendChild(this.searchResultsEl);
    this.searchInput.addEventListener('focus', () => this.runSearch());
    this.searchInput.addEventListener('input', () => this.runSearch());
    // Enter opens the best match, Down steps into the list, Esc clears.
    this.searchInput.addEventListener('keydown', (e) => {
      const rows = (): HTMLButtonElement[] =>
        Array.from(this.searchResultsEl.querySelectorAll<HTMLButtonElement>('.pmd-home-search-result'));
      if (e.key === 'Enter') {
        // Only the rows of the query on screen: the reply for a just-typed
        // query may not have landed, and the old top hit is the wrong file.
        if (e.isComposing || this.renderedQuery !== this.searchInput.value.trim()) return;
        const first = rows()[0];
        if (first) {
          e.preventDefault();
          first.click();
        }
      } else if (e.key === 'ArrowDown') {
        const first = rows()[0];
        if (first) {
          e.preventDefault();
          first.focus();
        }
      } else if (e.key === 'Escape' && this.searchInput.value !== '') {
        e.preventDefault();
        e.stopPropagation();
        this.resetSearch();
      }
    });
    this.searchResultsEl.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      const rows = Array.from(this.searchResultsEl.querySelectorAll<HTMLButtonElement>('.pmd-home-search-result'));
      const i = rows.indexOf(document.activeElement as HTMLButtonElement);
      if (i < 0) return;
      e.preventDefault();
      const next = e.key === 'ArrowDown' ? rows[i + 1] : i === 0 ? this.searchInput : rows[i - 1];
      next?.focus();
    });
    // A host that can't search files (the web edition) gets no dead box.
    searchSection.hidden = !callbacks.searchFiles || !callbacks.openFilePath;
    main.appendChild(searchSection);

    // Start row, Word's "New" strip: a blank page, a blank flow, and Open.
    // The same runners as sidebar keys 2, 4 and 1.
    const start = document.createElement('section');
    start.className = 'pmd-home-start';
    start.setAttribute('aria-label', 'Start');
    start.append(
      this.startTile('Blank document', 'doc', this.actionRunners[1]!),
      this.startTile('Blank flow', 'flow', this.actionRunners[3]!),
      this.startTile('Open a file…', 'open', this.actionRunners[0]!),
    );
    main.appendChild(start);

    // Last workspace — "pick up where you left off", above Recent
    // because it restores a whole working set in one click where
    // Recent reopens one file. Hidden when there's no snapshot, and
    // omitted entirely on hosts that can't reopen by path.
    this.workspaceSection = document.createElement('section');
    this.workspaceSection.className = 'pmd-home-workspace-section';
    this.workspaceSection.hidden = true;
    const wsHeader = document.createElement('div');
    wsHeader.className = 'pmd-home-recents-header';
    const wsTitle = document.createElement('h2');
    wsTitle.className = 'pmd-home-section-title';
    wsTitle.textContent = 'Last workspace';
    wsHeader.appendChild(wsTitle);
    const wsForget = document.createElement('button');
    wsForget.type = 'button';
    wsForget.className = 'pmd-home-recents-clear';
    wsForget.textContent = 'Forget';
    wsForget.title = 'Forget the saved workspace';
    wsForget.addEventListener('click', () => clearLastWorkspace());
    wsHeader.appendChild(wsForget);
    this.workspaceSection.appendChild(wsHeader);
    this.workspaceEl = document.createElement('div');
    this.workspaceEl.className = 'pmd-home-workspace';
    this.workspaceSection.appendChild(this.workspaceEl);
    main.appendChild(this.workspaceSection);

    // Recent files.
    const recentsSection = document.createElement('section');
    recentsSection.className = 'pmd-home-recents-section';
    const recentsHeader = document.createElement('div');
    recentsHeader.className = 'pmd-home-recents-header';
    const recentsTitle = document.createElement('h2');
    recentsTitle.className = 'pmd-home-section-title';
    recentsTitle.textContent = 'Recent';
    recentsHeader.appendChild(recentsTitle);
    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'pmd-home-recents-clear';
    clearBtn.textContent = 'Clear unpinned';
    clearBtn.title = 'Remove every file that is not pinned from this list';
    clearBtn.addEventListener('click', () => {
      clearUnpinnedRecents();
      // The button may hide itself (nothing left to clear): put focus on
      // the first row left, else on the list heading.
      const next = this.recentsEl.querySelector<HTMLElement>('.pmd-home-recent:not(:disabled)');
      if (next) next.focus();
      else {
        recentsTitle.tabIndex = -1;
        recentsTitle.focus();
      }
    });
    this.recentsClearBtn = clearBtn;
    recentsHeader.appendChild(clearBtn);
    recentsSection.appendChild(recentsHeader);

    this.recentsEl = document.createElement('div');
    this.recentsEl.className = 'pmd-home-recents';
    recentsSection.appendChild(this.recentsEl);
    main.appendChild(recentsSection);

    // Collaboration sessions — a DEDICATED section right below Recent,
    // deliberately NOT merged into the recents list: normal doc churn
    // caps recents at 6 and would displace a shared session, and a
    // session someone shared with you must never get lost. The list
    // scrolls when long (CSS max-height). Hidden entirely when the
    // collab gate is closed or no session records exist.
    this.sessionsSection = document.createElement('section');
    this.sessionsSection.className = 'pmd-home-sessions-section';
    this.sessionsSection.hidden = true;
    const sessionsTitle = document.createElement('h2');
    sessionsTitle.className = 'pmd-home-section-title';
    sessionsTitle.textContent = 'Sessions';
    this.sessionsSection.appendChild(sessionsTitle);
    this.sessionsEl = document.createElement('div');
    this.sessionsEl.className = 'pmd-home-sessions';
    this.sessionsSection.appendChild(this.sessionsEl);
    main.appendChild(this.sessionsSection);

    this.flowsSection = document.createElement('section');
    this.flowsSection.className = 'pmd-home-flows-section';
    this.flowsSection.hidden = true;
    const flowsTitle = document.createElement('h2');
    flowsTitle.className = 'pmd-home-section-title';
    flowsTitle.textContent = 'Flows';
    this.flowsSection.appendChild(flowsTitle);
    this.flowsEl = document.createElement('div');
    this.flowsEl.className = 'pmd-home-recents pmd-home-flows';
    this.flowsSection.appendChild(this.flowsEl);
    main.appendChild(this.flowsSection);

    parent.appendChild(this.root);

    this.unsubscribe = subscribeRecents(() => {
      this.renderRecents();
      this.renderFlowRecents();
    });
    subscribeLastWorkspace(() => {
      if (!this.workspaceSelfWrite) this.renderWorkspace();
    });
    this.renderWorkspace();
    subscribeSessionRecords(() => {
      // Hidden: show() re-reads on open. A live session's persistence writes
      // (and notifies) every few seconds, and each read pulls every record's
      // full CRDT snapshot out of IndexedDB, so re-reading while hidden is
      // multi-MB of work thrown away mid-typing.
      if (this.visible) void this.renderSessions();
    });
    this.renderRecents();
    this.renderFlowRecents();
    void this.renderSessions();
    this.renderSearch();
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
    this.resetSearch();
    // Recents, flows and the last workspace may have changed since last
    // shown (another window opened or closed a file); re-read.
    this.renderRecents();
    this.renderFlowRecents();
    this.renderWorkspace();
    void this.renderSessions();
    this.renderSearch();
    this.notifyVisibility(true);
  }

  hide(): void {
    if (!this.visible) return;
    this.visible = false;
    this.root.hidden = true;
    document.documentElement.classList.remove('pmd-home-active');
    document.removeEventListener('keydown', this.onKeyDown);
    this.notifyVisibility(false);
  }

  private onKeyDown = (e: KeyboardEvent): void => {
    // Stand down when a modal is layered over the home screen (the shared
    // overlay stack) or focus is in a text field (the command bar, a dialog
    // input). Otherwise the Esc / 1-9 shortcuts fire over the modal and swallow
    // number input the user meant for it.
    if (isAnyOverlayOpen() || isEditableTarget(e.target)) return;
    // Esc dismisses back to the document only when there's one to
    // return to. Otherwise Esc does nothing (home is the hub).
    if (e.key === 'Escape' && this.canReturnToDoc) {
      e.preventDefault();
      this.hide();
      return;
    }
    // Number keys trigger the sidebar actions: 1 Open, 2 New, 3 Quick Cards,
    // 4 Flow, 5 Convert, 6 Settings (when the host supplies it).
    // Bare keys only. Text fields are already filtered above.
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const idx = { '1': 0, '2': 1, '3': 2, '4': 3, '5': 4, '6': 5, '7': 6, '8': 7, '9': 8 }[e.key];
    if (idx === undefined) return;
    const run = this.actionRunners[idx];
    if (run) {
      e.preventDefault();
      run();
    }
  };

  isVisible(): boolean {
    return this.visible;
  }

  private resetSearch(): void {
    this.searchToken++;
    if (this.searchInput) this.searchInput.value = '';
    this.renderSearch();
  }

  // ---- Rendering ----------------------------------------------------

  private actionCard(
    title: string,
    sub: string,
    onClick: () => void,
    opts?: { disabled?: boolean; icon?: string; key?: string },
  ): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pmd-home-action';
    if (opts?.icon) {
      const icon = document.createElement('span');
      icon.className = `pmd-icon ${opts.icon} pmd-home-action-icon`;
      icon.setAttribute('aria-hidden', 'true');
      btn.appendChild(icon);
    }
    const text = document.createElement('span');
    text.className = 'pmd-home-action-text';
    const t = document.createElement('span');
    t.className = 'pmd-home-action-title';
    t.textContent = title;
    text.appendChild(t);
    if (sub) {
      const s = document.createElement('span');
      s.className = 'pmd-home-action-sub';
      s.textContent = sub;
      text.appendChild(s);
    }
    btn.appendChild(text);
    if (opts?.key) {
      const kbd = document.createElement('kbd');
      kbd.className = 'pmd-home-action-key';
      kbd.textContent = opts.key;
      btn.appendChild(kbd);
      btn.setAttribute('aria-keyshortcuts', opts.key);
      btn.title = `${title} (${opts.key})`;
    }
    if (opts?.disabled) {
      btn.classList.add('pmd-home-action-disabled');
      btn.disabled = true;
    } else {
      btn.addEventListener('click', onClick);
    }
    return btn;
  }

  /** Re-run the query on screen after the host's file listing changed (a
   *  scan landed for a folder just added, or for a root still cold at
   *  launch, or the search folders changed). No-op unless the box is in
   *  use: Home showing and the input focused or holding a query — and
   *  never while a result row has focus, which the re-render would drop. */
  refreshSearch(): void {
    if (!this.visible || !this.searchInput) return;
    if (document.activeElement !== this.searchInput && this.searchInput.value.trim() === '') return;
    if (this.searchResultsEl.contains(document.activeElement)) return;
    this.runSearch(true);
  }

  /** Ask the host for the current query's matches. The rows on screen stay
   *  until the reply replaces them, so typing doesn't flash "Searching...";
   *  a `background` refresh leaves the status alone too. */
  private runSearch(background = false): void {
    const search = this.callbacks?.searchFiles;
    if (!search || !this.callbacks?.openFilePath || !this.searchResultsEl) return;
    const query = this.searchInput.value.trim();
    const token = ++this.searchToken;
    if (!background && this.searchResultsEl.childElementCount === 0) this.searchStatusEl.textContent = 'Searching...';
    void search(query)
      .then((rows) => {
        if (token !== this.searchToken) return;
        this.showSearchResults(rows === null ? null : toFileEntries(rows).slice(0, HOME_SEARCH_LIMIT), query);
      })
      .catch(() => {
        if (token !== this.searchToken) return;
        this.showSearchResults([], query);
      });
  }

  /** The idle state (nothing asked yet): no rows, no status. */
  private renderSearch(): void {
    if (!this.searchResultsEl || !this.searchStatusEl) return;
    this.searchResultsEl.innerHTML = '';
    this.searchStatusEl.textContent = '';
    this.renderedQuery = null;
  }

  /** `files` null = no search folders configured. */
  private showSearchResults(files: FileEntry[] | null, query: string): void {
    this.searchResultsEl.innerHTML = '';
    this.renderedQuery = query;
    if (files === null) {
      this.searchStatusEl.textContent = 'Add a search folder in Settings to search your files.';
      return;
    }
    if (files.length === 0) {
      this.searchStatusEl.textContent = query === '' ? 'No files found.' : 'No matches.';
      return;
    }
    this.searchStatusEl.textContent = '';
    for (const file of files) {
      this.searchResultsEl.appendChild(this.searchRow(file));
    }
  }

  private searchRow(file: FileEntry): HTMLButtonElement {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'pmd-home-search-result';
    row.title = file.path;

    const fmt = document.createElement('span');
    fmt.className = `pmd-home-recent-format pmd-home-recent-format-${fileFormat(file.path)}`;
    fmt.textContent = fileFormat(file.path).toUpperCase();
    row.appendChild(fmt);

    const name = document.createElement('span');
    name.className = 'pmd-home-search-name';
    name.textContent = file.name;
    row.appendChild(name);

    const dir = document.createElement('span');
    dir.className = 'pmd-home-search-dir';
    dir.textContent = dirName(file.relPath);
    row.appendChild(dir);

    row.addEventListener('click', () => {
      this.callbacks?.openFilePath?.(file.path, baseName(file.path));
    });
    return row;
  }

  /** One tile of the Start row: a miniature of what you get, then its
   *  label. The miniature is drawn in CSS (see .pmd-home-start-thumb). */
  private startTile(label: string, kind: 'doc' | 'flow' | 'open', run: () => void): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `pmd-home-start-tile pmd-home-start-${kind}`;
    const thumb = document.createElement('span');
    thumb.className = 'pmd-home-start-thumb';
    thumb.setAttribute('aria-hidden', 'true');
    if (kind === 'doc') {
      // A card in miniature: tag, cite, then body text with one highlight.
      for (const part of ['tag', 'cite', 'body', 'body hl', 'body', 'body short']) {
        const line = document.createElement('span');
        line.className = part
          .split(' ')
          .map((p) => `pmd-home-thumb-${p}`)
          .join(' ');
        thumb.appendChild(line);
      }
    } else if (kind === 'flow') {
      for (let i = 0; i < 4; i++) {
        const col = document.createElement('span');
        col.className = 'pmd-home-thumb-col';
        for (let j = 0; j < 3 - (i % 2); j++) {
          const cell = document.createElement('span');
          cell.className = 'pmd-home-thumb-cell';
          col.appendChild(cell);
        }
        thumb.appendChild(col);
      }
    } else {
      const icon = document.createElement('span');
      icon.className = 'pmd-icon pmd-icon-open pmd-home-thumb-icon';
      thumb.appendChild(icon);
    }
    btn.appendChild(thumb);
    const text = document.createElement('span');
    text.className = 'pmd-home-start-label';
    text.textContent = label;
    btn.appendChild(text);
    btn.addEventListener('click', run);
    return btn;
  }

  /** Pinned first, then by last opened (the store's order). */
  private sortedRecents(flows: boolean): RecentFile[] {
    const list = listRecents().filter((r) => (r.format === 'cmflow') === flows);
    return [...list.filter((r) => r.pinned), ...list.filter((r) => !r.pinned)];
  }

  private renderRecents(): void {
    const recents = this.sortedRecents(false);
    this.recentsEl.innerHTML = '';
    this.recentsClearBtn.hidden = !recents.some((r) => !r.pinned);
    if (recents.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'pmd-home-recents-empty';
      empty.textContent = 'Documents you open or save will be listed here.';
      this.recentsEl.appendChild(empty);
      return;
    }
    for (const r of recents) {
      this.recentsEl.appendChild(this.recentRow(r));
    }
  }

  private renderFlowRecents(): void {
    if (!this.flowsSection || !this.flowsEl) return;
    const recents = this.sortedRecents(true);
    this.flowsSection.hidden = recents.length === 0;
    this.flowsEl.innerHTML = '';
    for (const r of recents) {
      this.flowsEl.appendChild(this.recentRow(r));
    }
  }

  /** Rebuild the Sessions section from the collab store. Hidden when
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

  /** Rebuild the Last-workspace section from the store: a Reopen
   *  button over the full checklist of documents in the snapshot. The
   *  list is always visible rather than folded away — seeing what's in
   *  the set is the point, and a 15-document set restored wholesale is
   *  rarely what the user wants. All / None flip every tick at once.
   *  Ticks persist through the store, so the Reopen Last Workspace
   *  command honours them too. The list scrolls past ~8 rows so a big
   *  workspace can't push the rest of the home screen off the page. */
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
    const count = document.createElement('span');
    count.className = 'pmd-home-recent-format';
    const name = document.createElement('span');
    name.className = 'pmd-home-recent-name';
    openBtn.append(count, name);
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

    const boxes: HTMLInputElement[] = [];
    const selectAll = (checked: boolean): void => {
      unchecked.clear();
      if (!checked) for (const d of snapshot.docs) unchecked.add(d.path);
      for (const b of boxes) b.checked = checked;
      persist();
      syncSummary();
    };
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
    row.append(allBtn, noneBtn);

    // The summary label is derived from the ticks, so a change updates
    // it in place rather than re-rendering (which would rebuild the
    // list under the user's cursor).
    const syncSummary = (): void => {
      const docs = selected();
      count.textContent = String(docs.length);
      openBtn.disabled = docs.length === 0;
      name.textContent =
        docs.length === 0
          ? 'Nothing selected'
          : docs.length === 1
            ? 'Reopen 1 document'
            : `Reopen ${docs.length} documents`;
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
      const fmt = document.createElement('span');
      fmt.className = `pmd-home-recent-format pmd-home-recent-format-${doc.format ?? 'unknown'}`;
      fmt.textContent = (doc.format ?? '?').toUpperCase();
      const label = document.createElement('span');
      label.className = 'pmd-home-recent-name';
      label.textContent = stripKnownExt(doc.filename);
      const path = document.createElement('span');
      path.className = 'pmd-home-recent-path';
      // Left-truncating path cell, same LRM guards as the recent rows.
      path.textContent = `\u{200e}${doc.path}\u{200e}`;
      item.append(box, fmt, label, path);
      list.appendChild(item);
    }

    syncSummary();
    this.workspaceEl.append(row, list);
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

    const fmt = document.createElement('span');
    fmt.className = `pmd-home-recent-format pmd-home-recent-format-${recent.format ?? 'unknown'}`;
    fmt.textContent = (recent.format ?? '?').toUpperCase();
    row.appendChild(fmt);

    const name = document.createElement('span');
    name.className = 'pmd-home-recent-name';
    // The format chip already shows .cmir / .docx, so drop the
    // extension from the displayed name to reduce redundancy.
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
    byPath.set(
      it.path,
      makeFileEntry(it.path, it.relPath, Number.isFinite(it.mtimeMs) ? it.mtimeMs : 0),
    );
  }
  return [...byPath.values()];
}

/** Drop a trailing openable extension for display. */
function stripKnownExt(name: string): string {
  return name.replace(/\.(cmir|docx|cmflow)$/i, '');
}

export const homeScreen = new HomeScreen();

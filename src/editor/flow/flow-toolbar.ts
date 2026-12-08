/**
 * The Flow bar: one slim strip that replaces the document ribbon whenever a
 * window shows a Flow on its own (a Flow window spawned from the three-pane
 * workspace, or a single-pane window holding a Flow).
 *
 * Mid-round the flow grid needs the room, so the strip keeps only what is
 * used while flowing:
 *
 *   file name + a quiet save dot   |   speech · clock · prep   |   Find  ⋯
 *
 * The middle is the round clock: the speech the cursor is in (its side and
 * length), a start / pause clock that loads that speech's length when the
 * clock is idle, and each side's prep. Sheet add / rename / delete live on
 * the sheet tabs at the bottom (and in ⋯); zoom, row spacing, the speech-doc
 * tools and export are grouped in the ⋯ menu with their keys.
 *
 * Plain DOM with every action injected, so the app entry (index.ts) owns
 * the behaviour and tests can drive it in jsdom.
 */
import type { FlowWorkspace } from './flow-workspace.js';
import { FLOW_SPEECH_EVENT } from './flow-view.js';
import { argHintsConfig, toggleArgHints } from './flow-arg-hints.js';

/** Commands the bar runs through the app's command dispatcher. */
export type FlowToolbarCommand =
  | 'goHome'
  | 'save'
  | 'saveAs'
  | 'addAffFlow'
  | 'addNegFlow'
  | 'flowFillFromSpeechDoc'
  | 'flowImportPositions'
  | 'flowNewSheetFromHeading'
  | 'flowFind'
  | 'flowExportDocx'
  | 'flowPrint'
  | 'exportFlowlineJson'
  | 'importFlowlineJson'
  | 'flowRoundLayout'
  | 'createFlow'
  | 'openFlow'
  | 'openSettings';

export interface FlowToolbarSaveState {
  /** Short words for the save state: "Saved", "Unsaved changes"... */
  label: string;
  dirty: boolean;
}

/** What the round clock shows, read from the shared timer. */
export interface FlowClockReading {
  mode: 'speech' | 'affPrep' | 'negPrep';
  running: boolean;
  /** Speech clock: remaining ms, or elapsed ms when counting up. */
  speechMs: number;
  speechCountingUp: boolean;
  affPrepMs: number;
  negPrepMs: number;
  /** The clock of this mode ran out (stays red until re-armed). */
  expiredMode: 'speech' | 'affPrep' | 'negPrep' | null;
}

export interface FlowSpeechRef {
  format: ReturnType<FlowWorkspace['format']>;
  label: string;
}

/** The shared speech / prep timer, as the round clock uses it. */
export interface FlowClockDeps {
  read(): FlowClockReading;
  subscribe(listener: () => void): () => void;
  /** Start or pause the speech clock. Starting an idle clock (zero, or a
   *  full speech length) loads `speech`'s length first. */
  toggleSpeech(speech: FlowSpeechRef | null): void;
  /** Start that side's prep (pausing anything else), or pause it. */
  togglePrep(side: 'aff' | 'neg'): void;
  /** Load the speech's full length into the speech clock (paused). */
  loadSpeech(speech: FlowSpeechRef): void;
  /** Minutes for a speech label in this format, or null when unknown. */
  minutesFor(speech: FlowSpeechRef): number | null;
  /** Minutes Start would load first for this speech (the clock is idle),
   *  or null when Start just resumes. */
  startLoads(speech: FlowSpeechRef | null): number | null;
  /** Refill both preps and zero the speech clock. */
  reset(): void;
}

export interface FlowToolbarDeps {
  getWorkspace(): FlowWorkspace | null;
  /** File name shown in the bar (no path). */
  getFilename(): string;
  getSaveState(): FlowToolbarSaveState;
  run(command: FlowToolbarCommand): void;
  /** The full timer panel (under the strip) is shown. */
  timerVisible(): boolean;
  toggleTimer(): void;
  /** The round clock. Without it the strip shows no clock. */
  clock?: FlowClockDeps;
  /** Live key for a command ('' when unbound). */
  keyLabelFor?(command: FlowToolbarCommand): string;
  /** Show Home in the menu (off in a Flow window, which closes with its Flow). */
  showHome?: boolean;
  /** Whether the strip is the window's bar right now (it owns Ctrl+F then).
   *  Defaults to "a single-pane Flow is mounted". */
  isActive?(): boolean;
  /** The speech doc beside the Flow (a Flow window): the strip shows a
   *  toggle for it. */
  speechPane?: FlowSpeechPaneToggle;
}

export interface FlowSpeechPaneToggle {
  isOpen(): boolean;
  toggle(): void;
  /** The toggle key, for the tooltip. */
  keyLabel: string;
}

export interface FlowToolbar {
  readonly element: HTMLElement;
  /** Re-read the file name, save state, speech, clock, zoom and density. */
  refresh(): void;
  closeMenu(): void;
  destroy(): void;
}

const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
const MOD = IS_MAC ? '⌘' : 'Ctrl+';

/** Keys the Flow itself handles, shown when the app binds none. */
const BUILT_IN_KEYS: Partial<Record<FlowToolbarCommand, string>> = {
  save: `${MOD}S`,
  flowFind: `${MOD}F`,
};

type MenuRow =
  | { kind: 'command'; command: FlowToolbarCommand; label: string; homeOnly?: boolean }
  | { kind: 'action'; action: string; label: string; hint?: string; check?: boolean }
  | { kind: 'zoom' };

interface MenuSection {
  title: string;
  rows: MenuRow[];
}

/** Two columns: the file and the sheet on the left, the round's tools on
 *  the right. Short enough to open fully on a 650px-tall window. */
const MENU_COLUMNS: readonly MenuSection[][] = [
  [
    {
      title: 'File',
      rows: [
        { kind: 'command', command: 'goHome', label: 'Home', homeOnly: true },
        { kind: 'command', command: 'createFlow', label: 'New Flow' },
        { kind: 'command', command: 'openFlow', label: 'Open Flow…' },
        { kind: 'command', command: 'save', label: 'Save' },
        { kind: 'command', command: 'saveAs', label: 'Save As…' },
        { kind: 'command', command: 'openSettings', label: 'Settings' },
      ],
    },
    {
      title: 'Sheet',
      rows: [
        { kind: 'action', action: 'rename-sheet', label: 'Rename sheet', hint: 'Double-click tab' },
        { kind: 'action', action: 'duplicate-sheet', label: 'Duplicate sheet' },
        { kind: 'action', action: 'delete-sheet', label: 'Delete sheet' },
      ],
    },
    {
      title: 'Timer',
      rows: [
        { kind: 'action', action: 'timer', label: 'Full timer panel', check: true },
        { kind: 'action', action: 'reset-timer', label: 'Reset speech and prep' },
      ],
    },
  ],
  [
    {
      title: 'From speech doc',
      rows: [
        { kind: 'command', command: 'flowFillFromSpeechDoc', label: 'Fill this speech' },
        { kind: 'command', command: 'flowImportPositions', label: 'Import positions' },
        { kind: 'command', command: 'flowNewSheetFromHeading', label: 'New sheet from heading' },
      ],
    },
    {
      title: 'Export',
      rows: [
        { kind: 'command', command: 'flowExportDocx', label: 'Export to Word' },
        { kind: 'command', command: 'flowPrint', label: 'Print' },
        { kind: 'command', command: 'exportFlowlineJson', label: 'Export Flowline JSON…' },
        { kind: 'command', command: 'importFlowlineJson', label: 'Import Flowline JSON…' },
      ],
    },
    {
      title: 'View',
      rows: [
        { kind: 'zoom' },
        { kind: 'action', action: 'density', label: 'Roomy rows', check: true },
        { kind: 'command', command: 'flowRoundLayout', label: 'Round layout' },
        { kind: 'action', action: 'arg-hints', label: 'Argument suggestions', hint: 'Ctrl+Space', check: true },
        { kind: 'action', action: 'arg-hints-full', label: 'Insert full answers', check: true },
      ],
    },
  ],
];

export function createFlowToolbar(deps: FlowToolbarDeps): FlowToolbar {
  const root = el('div', 'pmd-flow-toolbar');
  root.id = 'flow-toolbar';
  root.setAttribute('role', 'toolbar');
  root.setAttribute('aria-label', 'Flow');

  // ── file: name + save dot ───────────────────────────────────────────
  const file = el('div', 'pmd-flow-toolbar-file');
  const dot = el('span', 'pmd-flow-toolbar-dot');
  dot.setAttribute('aria-hidden', 'true');
  const name = el('span', 'pmd-flow-toolbar-name');
  const state = el('span', 'pmd-flow-toolbar-state');
  state.setAttribute('role', 'status');
  state.setAttribute('aria-live', 'polite');
  file.append(dot, name, state);

  // ── round clock: speech · clock · prep ──────────────────────────────
  const round = el('div', 'pmd-flow-toolbar-round');
  round.setAttribute('role', 'group');
  round.setAttribute('aria-label', 'Round clock');
  const speech = button('speech', 'pmd-flow-toolbar-speech');
  const speechName = el('span', 'pmd-flow-toolbar-speech-name');
  const speechSide = el('span', 'pmd-flow-toolbar-speech-side');
  speech.append(speechName, speechSide);
  const clock = button('clock', 'pmd-flow-toolbar-clock');
  const clockGlyph = el('span', 'pmd-flow-toolbar-clock-glyph');
  clockGlyph.setAttribute('aria-hidden', 'true');
  const clockTime = el('span', 'pmd-flow-toolbar-time');
  clock.append(clockGlyph, clockTime);
  const prepAff = prepButton('aff');
  const prepNeg = prepButton('neg');
  const prep = el('div', 'pmd-flow-toolbar-prep-group');
  prep.append(prepAff.button, prepNeg.button);
  round.append(speech, clock, prep);
  if (!deps.clock) {
    clock.hidden = true;
    prep.hidden = true;
  }

  // ── right: find + more ──────────────────────────────────────────────
  const end = el('div', 'pmd-flow-toolbar-end');
  const find = iconButton('find', 'pmd-icon-search');
  find.dataset.command = 'flowFind';
  // The speech doc beside the Flow: shown / hidden to the window's edge.
  const speechDoc = button('speech-doc', 'pmd-flow-toolbar-speechdoc');
  const speechDocGlyph = el('span', 'pmd-icon pmd-icon-mic');
  speechDocGlyph.setAttribute('aria-hidden', 'true');
  const speechDocLabel = el('span', 'pmd-flow-toolbar-speechdoc-label');
  speechDocLabel.textContent = 'Speech doc';
  speechDoc.append(speechDocGlyph, speechDocLabel);
  speechDoc.hidden = !deps.speechPane;
  const more = button('more', 'pmd-flow-toolbar-more');
  more.textContent = '⋯';
  more.title = 'More Flow commands';
  more.setAttribute('aria-label', 'More Flow commands');
  more.setAttribute('aria-haspopup', 'menu');
  more.setAttribute('aria-expanded', 'false');
  const menu = buildMenu();
  const moreWrap = el('div', 'pmd-flow-toolbar-morewrap');
  moreWrap.append(more, menu);
  end.append(speechDoc, find, moreWrap);

  root.append(file, round, end);

  // Menu rows read live state.
  const densityRow = menu.querySelector<HTMLButtonElement>('[data-action="density"]')!;
  const timerRow = menu.querySelector<HTMLButtonElement>('[data-action="timer"]')!;
  const argHintsRow = menu.querySelector<HTMLButtonElement>('[data-action="arg-hints"]')!;
  const argFullRow = menu.querySelector<HTMLButtonElement>('[data-action="arg-hints-full"]')!;
  const renameRow = menu.querySelector<HTMLButtonElement>('[data-action="rename-sheet"]')!;
  const duplicateRow = menu.querySelector<HTMLButtonElement>('[data-action="duplicate-sheet"]')!;
  const deleteRow = menu.querySelector<HTMLButtonElement>('[data-action="delete-sheet"]')!;
  const resetRow = menu.querySelector<HTMLButtonElement>('[data-action="reset-timer"]')!;
  const zoomLabel = menu.querySelector<HTMLElement>('.pmd-flow-toolbar-zoom')!;
  if (deps.showHome === false) {
    const home = menu.querySelector<HTMLElement>('[data-command="goHome"]');
    if (home) home.hidden = true;
  }
  if (!deps.clock) resetRow.hidden = true;

  // ── behaviour ───────────────────────────────────────────────────────
  const openMenu = (focusFirst: boolean): void => {
    refresh();
    menu.hidden = false;
    more.setAttribute('aria-expanded', 'true');
    if (focusFirst) menuItems()[0]?.focus();
    else menu.focus({ preventScroll: true });
  };
  const closeMenu = (): void => {
    if (menu.hidden) return;
    menu.hidden = true;
    more.setAttribute('aria-expanded', 'false');
  };
  const menuItems = (): HTMLButtonElement[] =>
    [...menu.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]')].filter(
      (item) => !item.disabled && !item.hidden && !item.closest('[hidden]'),
    );

  // Strip buttons act without taking focus, so typing keeps going to the
  // sheet. The menu takes focus so it works from the keyboard.
  const keepFocus = (event: MouseEvent): void => {
    const target = event.target as HTMLElement;
    if (target.closest('button') && !target.closest('.pmd-flow-toolbar-menu')) event.preventDefault();
  };
  root.addEventListener('mousedown', keepFocus);

  const speechRef = (): FlowSpeechRef | null => {
    const ws = deps.getWorkspace();
    const at = ws?.activeSpeech();
    return ws && at ? { format: ws.format(), label: at.label } : null;
  };

  const onClick = (event: MouseEvent): void => {
    const target = event.target as HTMLElement;
    const control = target.closest<HTMLButtonElement>('button');
    if (!control || !root.contains(control) || control.disabled) return;
    const command = control.dataset.command as FlowToolbarCommand | undefined;
    const action = control.dataset.action;
    if (action === 'more') {
      if (menu.hidden) openMenu(event.detail === 0);
      else closeMenu();
      return;
    }
    // Zoom steps keep the menu open, so several clicks walk the zoom.
    if (action === 'zoom-in' || action === 'zoom-out' || action === 'zoom-reset') {
      const ws = deps.getWorkspace();
      if (ws) ws.setZoom(action === 'zoom-reset' ? 100 : ws.getZoom() + (action === 'zoom-in' ? 10 : -10));
      refresh();
      return;
    }
    const fromMenu = Boolean(control.closest('.pmd-flow-toolbar-menu'));
    closeMenu();
    if (command) {
      deps.run(command);
      refresh();
      return;
    }
    const ws = deps.getWorkspace();
    switch (action) {
      case 'speech': {
        const ref = speechRef();
        if (ref && deps.clock) deps.clock.loadSpeech(ref);
        break;
      }
      case 'clock':
        deps.clock?.toggleSpeech(speechRef());
        break;
      case 'prep-aff':
      case 'prep-neg':
        deps.clock?.togglePrep(action === 'prep-aff' ? 'aff' : 'neg');
        break;
      case 'rename-sheet':
        ws?.startRenameActiveSheet();
        return;
      case 'duplicate-sheet':
        ws?.duplicateActiveSheet();
        break;
      case 'delete-sheet':
        if (ws) void ws.deleteActiveSheet().then(refresh);
        return;
      case 'timer':
        deps.toggleTimer();
        break;
      case 'reset-timer':
        deps.clock?.reset();
        break;
      case 'density':
        ws?.toggleDensity();
        break;
      case 'arg-hints':
        toggleArgHints('enabled');
        break;
      case 'arg-hints-full':
        toggleArgHints('fullText');
        break;
      case 'speech-doc': {
        const pane = deps.speechPane;
        if (!pane) break;
        const wasOpen = pane.isOpen();
        pane.toggle();
        refresh();
        // Hiding the pane hands the keyboard back to the sheet.
        if (wasOpen) ws?.focus();
        return;
      }
    }
    refresh();
    // A row chosen in the menu hands the keyboard back to the sheet.
    if (fromMenu) ws?.focus();
  };
  root.addEventListener('click', onClick);

  const onMenuKey = (event: KeyboardEvent): void => {
    if (menu.hidden) return;
    const items = menuItems();
    const current = document.activeElement as HTMLButtonElement;
    const index = items.indexOf(current);
    const key = event.key;
    if (key === 'Escape' || key === 'Tab') {
      event.preventDefault();
      event.stopPropagation();
      closeMenu();
      deps.getWorkspace()?.focus();
    } else if (key === 'ArrowDown' || key === 'ArrowUp') {
      event.preventDefault();
      const step = key === 'ArrowDown' ? 1 : -1;
      items[(index + step + items.length) % items.length]?.focus();
    } else if (key === 'Home' || key === 'End') {
      event.preventDefault();
      items[key === 'Home' ? 0 : items.length - 1]?.focus();
    } else if (key === 'ArrowLeft' || key === 'ArrowRight') {
      // Jump to the same row of the other column.
      event.preventDefault();
      const columns = [...menu.querySelectorAll<HTMLElement>('.pmd-flow-toolbar-menu-col')];
      const col = columns.findIndex((c) => c.contains(current));
      const other = columns[(col + 1) % columns.length];
      if (!other || col < 0) return;
      const mine = items.filter((item) => columns[col]!.contains(item));
      const theirs = items.filter((item) => other.contains(item));
      theirs[Math.min(Math.max(0, mine.indexOf(current)), theirs.length - 1)]?.focus();
    }
  };
  menu.addEventListener('keydown', onMenuKey);

  const onDocPointer = (event: MouseEvent): void => {
    if (!moreWrap.contains(event.target as Node)) closeMenu();
  };
  document.addEventListener('mousedown', onDocPointer, true);

  // Ctrl+F finds in the Flow while the strip is the window's bar.
  const isActive =
    deps.isActive ??
    ((): boolean =>
      document.body.classList.contains('pmd-flow-active') && !document.body.classList.contains('pmd-multi-doc'));
  const onKey = (event: KeyboardEvent): void => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
    if (event.key.toLowerCase() !== 'f' || !root.isConnected || !isActive()) return;
    event.preventDefault();
    event.stopPropagation();
    closeMenu();
    deps.run('flowFind');
  };
  document.addEventListener('keydown', onKey, true);

  // The speech the cursor is in, from any Flow in this window.
  const onSpeech = (): void => refreshSpeech();
  document.addEventListener(FLOW_SPEECH_EVENT, onSpeech);

  // ── clock ticking ──────────────────────────────────────────────────
  let tick: ReturnType<typeof setInterval> | null = null;
  const unsubscribeClock = deps.clock?.subscribe(() => refreshClock()) ?? null;

  function refreshClock(): void {
    const c = deps.clock;
    if (!c) return;
    const r = c.read();
    const speechRunning = r.running && r.mode === 'speech';
    const at = speechRef();
    // An idle clock previews what Start will load: the cursor's speech.
    const preview = speechRunning ? null : c.startLoads(at);
    clockTime.textContent = preview ? `${preview}:00` : formatMs(r.speechMs, r.speechCountingUp);
    clockGlyph.className = `pmd-flow-toolbar-clock-glyph ${speechRunning ? 'is-pause' : 'is-play'}`;
    clock.classList.toggle('is-running', speechRunning);
    clock.classList.toggle('is-preview', Boolean(preview));
    clock.classList.toggle('is-up', !preview && r.speechCountingUp);
    clock.classList.toggle('is-expired', !preview && r.expiredMode === 'speech');
    clock.setAttribute('aria-pressed', speechRunning ? 'true' : 'false');
    clock.title = speechRunning
      ? 'Pause the speech clock'
      : preview && at
        ? `Start the ${at.label} (${preview}:00)`
        : r.speechMs > 0 || r.speechCountingUp
          ? 'Resume the speech clock'
          : 'Start the speech clock (counts up)';
    clock.setAttribute(
      'aria-label',
      `${speechRunning ? 'Pause' : 'Start'} speech clock, ${clockTime.textContent}${r.speechCountingUp && !preview ? ' elapsed' : ''}`,
    );
    for (const [side, view] of [['aff', prepAff], ['neg', prepNeg]] as const) {
      const mode = side === 'aff' ? 'affPrep' : 'negPrep';
      const running = r.running && r.mode === mode;
      const ms = side === 'aff' ? r.affPrepMs : r.negPrepMs;
      view.time.textContent = formatMs(ms);
      view.button.classList.toggle('is-running', running);
      view.button.classList.toggle('is-selected', r.mode === mode);
      view.button.classList.toggle('is-spent', ms <= 0);
      view.button.setAttribute('aria-pressed', running ? 'true' : 'false');
      const sideName = side === 'aff' ? 'Aff' : 'Neg';
      view.button.title = running ? `Pause ${sideName} prep` : `Start ${sideName} prep`;
      view.button.setAttribute('aria-label', `${sideName} prep ${view.time.textContent}`);
    }
    if (r.running && tick === null) tick = setInterval(refreshClock, 250);
    else if (!r.running && tick !== null) {
      clearInterval(tick);
      tick = null;
    }
  }

  function refreshSpeech(): void {
    const ws = deps.getWorkspace();
    const at = ws?.activeSpeech() ?? null;
    speech.hidden = !at;
    if (ws && at) {
      speechName.textContent = at.label || `Speech ${at.col + 1}`;
      const sideName = at.side === 'aff' ? 'Aff' : 'Neg';
      speechSide.textContent = sideName;
      speech.dataset.side = at.side;
      const minutes = deps.clock?.minutesFor({ format: ws.format(), label: at.label }) ?? null;
      const r = deps.clock?.read();
      const busy = Boolean(r?.running && r.mode === 'speech');
      // Not `disabled`: the label stays full strength; a click just does nothing.
      speech.setAttribute('aria-disabled', !minutes || !deps.clock || busy ? 'true' : 'false');
      const where = `Cursor is in the ${speechName.textContent} (${sideName}${minutes ? `, ${minutes} min` : ''})`;
      speech.title = minutes && !busy ? `${where}. Click to set the speech clock to ${minutes}:00` : where;
      speech.setAttribute('aria-label', `Speech ${speechName.textContent}, ${sideName}${minutes ? `, ${minutes} minutes` : ''}`);
    }
    refreshClock();
  }

  function refresh(): void {
    const filename = deps.getFilename();
    name.textContent = filename;
    const save = deps.getSaveState();
    state.textContent = save.label;
    state.classList.toggle('is-dirty', save.dirty);
    file.classList.toggle('is-dirty', save.dirty);
    file.classList.toggle('is-failed', /fail/i.test(save.label));
    file.classList.toggle('is-saving', /…$|\.\.\.$/.test(save.label));
    file.title = `${filename} — ${save.label}`;
    const ws = deps.getWorkspace();
    zoomLabel.textContent = `${ws ? ws.getZoom() : 100}%`;
    const roomy = ws ? ws.density() === 'comfortable' : false;
    densityRow.setAttribute('aria-checked', roomy ? 'true' : 'false');
    timerRow.setAttribute('aria-checked', deps.timerVisible() ? 'true' : 'false');
    const hints = argHintsConfig();
    argHintsRow.setAttribute('aria-checked', hints.enabled ? 'true' : 'false');
    argFullRow.setAttribute('aria-checked', hints.fullText ? 'true' : 'false');
    argFullRow.disabled = !hints.enabled;
    renameRow.disabled = !ws;
    duplicateRow.disabled = !ws;
    deleteRow.disabled = !ws || ws.sheetCount() <= 1;
    for (const row of menu.querySelectorAll<HTMLElement>('kbd[data-key-for]')) {
      const command = row.dataset.keyFor as FlowToolbarCommand;
      const label = deps.keyLabelFor?.(command) || BUILT_IN_KEYS[command] || '';
      row.textContent = label;
      row.hidden = !label;
    }
    const findKey = deps.keyLabelFor?.('flowFind') || BUILT_IN_KEYS.flowFind;
    find.title = `Find in Flow (${findKey})`;
    if (deps.speechPane) {
      const shown = deps.speechPane.isOpen();
      speechDoc.setAttribute('aria-pressed', shown ? 'true' : 'false');
      speechDoc.classList.toggle('is-on', shown);
      speechDoc.title = `${shown ? 'Hide' : 'Show'} the speech doc beside the Flow (${deps.speechPane.keyLabel})`;
    }
    refreshSpeech();
  }

  refresh();

  return {
    element: root,
    refresh,
    closeMenu,
    destroy() {
      document.removeEventListener('mousedown', onDocPointer, true);
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener(FLOW_SPEECH_EVENT, onSpeech);
      unsubscribeClock?.();
      if (tick !== null) clearInterval(tick);
      root.removeEventListener('click', onClick);
      root.removeEventListener('mousedown', keepFocus);
      menu.removeEventListener('keydown', onMenuKey);
      root.remove();
    },
  };

  // ── builders ───────────────────────────────────────────────────────

  function buildMenu(): HTMLElement {
    const node = el('div', 'pmd-flow-toolbar-menu');
    node.setAttribute('role', 'menu');
    node.setAttribute('aria-label', 'More Flow commands');
    node.hidden = true;
    node.tabIndex = -1;
    for (const sections of MENU_COLUMNS) {
      const col = el('div', 'pmd-flow-toolbar-menu-col');
      for (const section of sections) {
        const group = el('div', 'pmd-flow-toolbar-menu-group');
        group.setAttribute('role', 'group');
        const head = el('div', 'pmd-flow-toolbar-menu-head');
        head.id = `flow-menu-${section.title.toLowerCase().replace(/\W+/g, '-')}`;
        head.textContent = section.title;
        group.setAttribute('aria-labelledby', head.id);
        group.append(head);
        for (const row of section.rows) group.append(menuRow(row));
        col.append(group);
      }
      node.append(col);
    }
    return node;
  }

  function menuRow(row: MenuRow): HTMLElement {
    if (row.kind === 'zoom') {
      const wrap = el('div', 'pmd-flow-toolbar-menu-zoom');
      const label = el('span', 'pmd-flow-toolbar-menu-label');
      label.textContent = 'Zoom';
      const out = zoomStep('zoom-out', '−', 'Zoom out');
      const value = document.createElement('button');
      value.type = 'button';
      value.className = 'pmd-flow-toolbar-zoom';
      value.dataset.action = 'zoom-reset';
      value.setAttribute('role', 'menuitem');
      value.title = `Back to 100% (${MOD}0)`;
      const inn = zoomStep('zoom-in', '+', 'Zoom in');
      const hint = el('kbd', 'pmd-flow-toolbar-menu-key');
      hint.textContent = IS_MAC ? '⌘ − / +' : 'Ctrl − / +';
      wrap.append(label, out, value, inn, hint);
      return wrap;
    }
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'pmd-flow-toolbar-menu-item';
    const label = el('span', 'pmd-flow-toolbar-menu-label');
    label.textContent = row.label;
    item.append(label);
    if (row.kind === 'command') {
      item.setAttribute('role', 'menuitem');
      item.dataset.command = row.command;
      const kbd = el('kbd', 'pmd-flow-toolbar-menu-key');
      kbd.dataset.keyFor = row.command;
      kbd.hidden = true;
      item.append(kbd);
    } else {
      item.setAttribute('role', row.check ? 'menuitemcheckbox' : 'menuitem');
      item.dataset.action = row.action;
      if (row.check) item.setAttribute('aria-checked', 'false');
      if (row.hint) {
        const hint = el('kbd', 'pmd-flow-toolbar-menu-key is-gesture');
        hint.textContent = row.hint;
        item.append(hint);
      }
    }
    return item;
  }
}

// ── helpers ──────────────────────────────────────────────────────────────

/** M:SS, rounding a countdown up (no early 0:00) and a count-up down. */
export function formatMs(ms: number, up = false): string {
  const s = Math.max(0, up ? Math.floor(ms / 1000) : Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function el(tag: string, className: string): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  return node;
}

function button(action: string, className: string): HTMLButtonElement {
  const node = document.createElement('button');
  node.type = 'button';
  node.className = `pmd-flow-toolbar-btn ${className}`;
  node.dataset.action = action;
  return node;
}

function iconButton(action: string, icon: string): HTMLButtonElement {
  const node = button(action, 'is-icon');
  node.setAttribute('aria-label', 'Find in Flow');
  const glyph = document.createElement('span');
  glyph.className = `pmd-icon ${icon}`;
  glyph.setAttribute('aria-hidden', 'true');
  node.append(glyph);
  return node;
}

function zoomStep(action: string, text: string, label: string): HTMLButtonElement {
  const node = document.createElement('button');
  node.type = 'button';
  node.className = 'pmd-flow-toolbar-zoom-step';
  node.dataset.action = action;
  node.textContent = text;
  node.setAttribute('role', 'menuitem');
  node.setAttribute('aria-label', label);
  node.title = `${label} (${MOD}${action === 'zoom-in' ? '=' : '−'}, or ${IS_MAC ? '⌘' : 'Ctrl'}+wheel)`;
  return node;
}

function prepButton(side: 'aff' | 'neg'): { button: HTMLButtonElement; time: HTMLElement } {
  const node = button(`prep-${side}`, `pmd-flow-toolbar-prep is-${side}`);
  const tag = el('span', 'pmd-flow-toolbar-prep-side');
  tag.textContent = side === 'aff' ? 'Aff prep' : 'Neg prep';
  const time = el('span', 'pmd-flow-toolbar-time');
  node.append(tag, time);
  return { button: node, time };
}

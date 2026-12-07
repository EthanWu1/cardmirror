/**
 * The Flow toolbar: a slim, single-row bar that replaces the document
 * ribbon whenever a window shows a Flow on its own (a Flow window spawned
 * from the three-pane workspace, or a single-pane window holding a Flow).
 *
 * The document ribbon's styles, card tools and speech buttons do nothing
 * for a Flow, so this bar carries only what a Flow uses: the file and its
 * save state, the sheet actions, the speech-doc integrations, find /
 * export / print, the timer, zoom and row spacing, and a "More" menu for
 * the rest. It is plain DOM with every action injected, so the app entry
 * (index.ts) owns the behaviour and tests can drive it in jsdom.
 */
import type { FlowWorkspace } from './flow-workspace.js';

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
  /** Short words beside the file name: "Saved", "Unsaved changes"... */
  label: string;
  dirty: boolean;
}

export interface FlowToolbarDeps {
  getWorkspace(): FlowWorkspace | null;
  /** File name shown in the bar (no path). */
  getFilename(): string;
  getSaveState(): FlowToolbarSaveState;
  run(command: FlowToolbarCommand): void;
  timerVisible(): boolean;
  toggleTimer(): void;
  /** Ask for a sheet name; null when cancelled. */
  promptSheetName(current: string): Promise<string | null>;
  /** Show the Home button (off in a Flow window, which closes with its Flow). */
  showHome?: boolean;
}

export interface FlowToolbar {
  readonly element: HTMLElement;
  /** Re-read the file name, save state, zoom, density and timer state. */
  refresh(): void;
  closeMenu(): void;
  destroy(): void;
}

interface MenuItem {
  command: FlowToolbarCommand;
  label: string;
  /** Shown in the menu only when the bar is too narrow to show it. */
  narrowOnly?: boolean;
}

const MENU_ITEMS: readonly (MenuItem | 'sep')[] = [
  { command: 'save', label: 'Save' },
  { command: 'saveAs', label: 'Save As…' },
  'sep',
  { command: 'flowFillFromSpeechDoc', label: 'Fill from speech doc', narrowOnly: true },
  { command: 'flowImportPositions', label: 'Import positions', narrowOnly: true },
  { command: 'flowNewSheetFromHeading', label: 'New sheet from heading' },
  'sep',
  { command: 'flowExportDocx', label: 'Export to Word', narrowOnly: true },
  { command: 'flowPrint', label: 'Print', narrowOnly: true },
  { command: 'exportFlowlineJson', label: 'Export Flowline JSON…' },
  { command: 'importFlowlineJson', label: 'Import Flowline JSON…' },
  'sep',
  { command: 'createFlow', label: 'New Flow' },
  { command: 'openFlow', label: 'Open Flow…' },
  { command: 'flowRoundLayout', label: 'Round layout' },
  'sep',
  { command: 'openSettings', label: 'Settings' },
];

export function createFlowToolbar(deps: FlowToolbarDeps): FlowToolbar {
  const root = el('div', 'pmd-flow-toolbar');
  root.id = 'flow-toolbar';
  root.setAttribute('role', 'toolbar');
  root.setAttribute('aria-label', 'Flow');

  // ── file ────────────────────────────────────────────────────────────
  const home = iconButton('home', 'Home', 'pmd-icon-home');
  home.dataset.command = 'goHome';
  if (deps.showHome === false) home.hidden = true;
  const file = el('div', 'pmd-flow-toolbar-file');
  const name = el('span', 'pmd-flow-toolbar-name');
  const state = el('span', 'pmd-flow-toolbar-state');
  state.setAttribute('role', 'status');
  state.setAttribute('aria-live', 'polite');
  file.append(name, state);

  // ── sheets ──────────────────────────────────────────────────────────
  const sheets = group('Sheets');
  const addAff = textButton('add-aff', '+ Aff', 'New Aff sheet', 'pmd-flow-toolbar-side is-aff');
  addAff.dataset.command = 'addAffFlow';
  const addNeg = textButton('add-neg', '+ Neg', 'New Neg sheet', 'pmd-flow-toolbar-side is-neg');
  addNeg.dataset.command = 'addNegFlow';
  const rename = textButton('rename-sheet', 'Rename', 'Rename this sheet');
  const del = textButton('delete-sheet', 'Delete', 'Delete this sheet');
  sheets.append(addAff, addNeg, rename, del);

  // ── speech doc ──────────────────────────────────────────────────────
  const fromDoc = group('From the speech doc', 'is-wide');
  const fill = textButton('fill', 'Fill from speech doc', 'Add the speech doc’s tags to the selected speech');
  fill.dataset.command = 'flowFillFromSpeechDoc';
  const positions = textButton('positions', 'Import positions', 'One sheet per position in the speech doc');
  positions.dataset.command = 'flowImportPositions';
  fromDoc.append(fill, positions);

  // ── output ──────────────────────────────────────────────────────────
  const output = group('Find and export');
  const find = iconButton('find', 'Find in Flow', 'pmd-icon-search');
  find.dataset.command = 'flowFind';
  const exportDocx = textButton('export-docx', 'Export to Word', 'Save the Flow as a Word table', 'is-wide');
  exportDocx.dataset.command = 'flowExportDocx';
  const print = iconButton('print', 'Print', 'pmd-icon-printer', 'is-wide');
  print.dataset.command = 'flowPrint';
  output.append(find, exportDocx, print);

  const spacer = el('div', 'pmd-flow-toolbar-spacer');

  // ── view ────────────────────────────────────────────────────────────
  const viewGroup = group('View');
  const timer = iconButton('timer', 'Speech timer', 'pmd-icon-timer');
  timer.setAttribute('aria-pressed', 'false');
  const zoomOut = iconButton('zoom-out', 'Zoom out', 'pmd-icon-minus');
  const zoomLabel = el('span', 'pmd-flow-toolbar-zoom');
  zoomLabel.setAttribute('aria-label', 'Zoom');
  const zoomIn = iconButton('zoom-in', 'Zoom in', 'pmd-icon-plus');
  const zoom = el('div', 'pmd-flow-toolbar-zoomgroup');
  zoom.append(zoomOut, zoomLabel, zoomIn);
  const density = textButton('density', 'Compact', 'Row spacing', 'pmd-flow-toolbar-density');
  viewGroup.append(timer, zoom, density);

  // ── more ────────────────────────────────────────────────────────────
  const more = textButton('more', '⋯', 'More Flow commands', 'pmd-flow-toolbar-more');
  more.setAttribute('aria-label', 'More Flow commands');
  more.setAttribute('aria-haspopup', 'menu');
  more.setAttribute('aria-expanded', 'false');
  const menu = el('div', 'pmd-flow-toolbar-menu');
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', 'More Flow commands');
  menu.hidden = true;
  for (const item of MENU_ITEMS) {
    if (item === 'sep') {
      const sep = el('div', 'pmd-flow-toolbar-menu-sep');
      sep.setAttribute('role', 'separator');
      menu.append(sep);
      continue;
    }
    const entry = document.createElement('button');
    entry.type = 'button';
    entry.className = `pmd-flow-toolbar-menu-item${item.narrowOnly ? ' is-narrow-only' : ''}`;
    entry.setAttribute('role', 'menuitem');
    entry.dataset.command = item.command;
    entry.textContent = item.label;
    menu.append(entry);
  }
  const moreWrap = el('div', 'pmd-flow-toolbar-morewrap');
  moreWrap.append(more, menu);

  root.append(home, file, sep(), sheets, sep('is-wide'), fromDoc, sep(), output, spacer, viewGroup, moreWrap);

  // ── behaviour ───────────────────────────────────────────────────────
  const openMenu = (): void => {
    menu.hidden = false;
    more.setAttribute('aria-expanded', 'true');
    menu.querySelector<HTMLElement>('.pmd-flow-toolbar-menu-item')?.focus();
  };
  const closeMenu = (): void => {
    if (menu.hidden) return;
    menu.hidden = true;
    more.setAttribute('aria-expanded', 'false');
  };

  // Bar buttons act without taking focus, so typing keeps going to the
  // sheet (the Flow's own bar does the same). The menu takes focus so it
  // can be used from the keyboard.
  const keepFocus = (event: MouseEvent): void => {
    const target = event.target as HTMLElement;
    if (target.closest('button') && !target.closest('.pmd-flow-toolbar-menu')) event.preventDefault();
  };
  root.addEventListener('mousedown', keepFocus);

  const onClick = (event: MouseEvent): void => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button');
    if (!button || !root.contains(button) || button.disabled) return;
    const command = button.dataset.command as FlowToolbarCommand | undefined;
    const action = button.dataset.action;
    if (action === 'more') {
      if (menu.hidden) openMenu();
      else closeMenu();
      return;
    }
    closeMenu();
    if (command) {
      deps.run(command);
      refresh();
      return;
    }
    const ws = deps.getWorkspace();
    switch (action) {
      case 'rename-sheet':
        if (ws) void renameSheet(ws);
        return;
      case 'delete-sheet':
        if (ws) void ws.deleteActiveSheet().then(refresh);
        return;
      case 'timer':
        deps.toggleTimer();
        refresh();
        return;
      case 'zoom-in':
        if (ws) ws.setZoom(ws.getZoom() + 10);
        refresh();
        return;
      case 'zoom-out':
        if (ws) ws.setZoom(ws.getZoom() - 10);
        refresh();
        return;
      case 'density':
        ws?.toggleDensity();
        refresh();
        return;
    }
  };
  root.addEventListener('click', onClick);

  const onMenuKey = (event: KeyboardEvent): void => {
    if (menu.hidden) return;
    const items = [...menu.querySelectorAll<HTMLElement>('.pmd-flow-toolbar-menu-item')].filter(
      (item) => getComputedStyle(item).display !== 'none',
    );
    const index = items.indexOf(document.activeElement as HTMLElement);
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeMenu();
      deps.getWorkspace()?.focus();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const next = items[(index + step + items.length) % items.length];
      next?.focus();
    }
  };
  menu.addEventListener('keydown', onMenuKey);

  const onDocPointer = (event: MouseEvent): void => {
    if (!moreWrap.contains(event.target as Node)) closeMenu();
  };
  document.addEventListener('mousedown', onDocPointer, true);

  async function renameSheet(ws: FlowWorkspace): Promise<void> {
    const next = await deps.promptSheetName(ws.activeSheetLabel());
    if (next != null) ws.renameActiveSheet(next);
    else ws.focus();
    refresh();
  }

  function refresh(): void {
    const filename = deps.getFilename();
    name.textContent = filename;
    name.title = filename;
    const save = deps.getSaveState();
    state.textContent = save.label;
    state.classList.toggle('is-dirty', save.dirty);
    const ws = deps.getWorkspace();
    const zoomPercent = ws ? ws.getZoom() : 100;
    zoomLabel.textContent = `${zoomPercent}%`;
    const dens = ws ? ws.density() : 'compact';
    density.textContent = dens === 'compact' ? 'Compact' : 'Comfortable';
    density.title = `Row spacing: ${density.textContent} (click to switch)`;
    del.disabled = !ws || ws.sheetCount() <= 1;
    rename.disabled = !ws;
    timer.setAttribute('aria-pressed', deps.timerVisible() ? 'true' : 'false');
  }

  refresh();

  return {
    element: root,
    refresh,
    closeMenu,
    destroy() {
      document.removeEventListener('mousedown', onDocPointer, true);
      root.removeEventListener('click', onClick);
      root.removeEventListener('mousedown', keepFocus);
      menu.removeEventListener('keydown', onMenuKey);
      root.remove();
    },
  };
}

// ── helpers ──────────────────────────────────────────────────────────────

function el(tag: string, className: string): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  return node;
}

function group(label: string, extra = ''): HTMLElement {
  const node = el('div', `pmd-flow-toolbar-group${extra ? ` ${extra}` : ''}`);
  node.setAttribute('role', 'group');
  node.setAttribute('aria-label', label);
  return node;
}

function sep(extra = ''): HTMLElement {
  const node = el('div', `pmd-flow-toolbar-sep${extra ? ` ${extra}` : ''}`);
  node.setAttribute('aria-hidden', 'true');
  return node;
}

function textButton(action: string, text: string, title: string, extra = ''): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `pmd-flow-toolbar-btn${extra ? ` ${extra}` : ''}`;
  button.dataset.action = action;
  button.textContent = text;
  button.title = title;
  return button;
}

function iconButton(action: string, label: string, icon: string, extra = ''): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `pmd-flow-toolbar-btn is-icon${extra ? ` ${extra}` : ''}`;
  button.dataset.action = action;
  button.title = label;
  button.setAttribute('aria-label', label);
  const glyph = document.createElement('span');
  glyph.className = `pmd-icon ${icon}`;
  glyph.setAttribute('aria-hidden', 'true');
  button.append(glyph);
  return button;
}

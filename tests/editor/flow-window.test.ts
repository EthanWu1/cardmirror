// @vitest-environment jsdom
/**
 * Flows in their own window (three-pane) and the Flow toolbar.
 *
 * - The "Open flows in their own window" setting decides whether a new /
 *   opened Flow skips the three-pane slot picker for a Flow window.
 * - A Flow window boots single-pane (URL `?flowWindow=1`), so the
 *   three-pane singleton never bounces it.
 * - A window showing a Flow on its own swaps the document ribbon for the
 *   slim Flow toolbar.
 *
 * The routing / boot wiring lives in app entry modules that wire the real
 * DOM on import, so it is pinned at the source level (as flow-wiring.test.ts
 * does); the toolbar itself is driven for real against a live workspace.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRound } from '../../src/editor/flow/flow-model.js';
import { FlowStore } from '../../src/editor/flow/flow-store.js';
import { createFlowWorkspace, type FlowWorkspace } from '../../src/editor/flow/flow-workspace.js';
import {
  createFlowToolbar,
  type FlowClockDeps,
  type FlowClockReading,
  type FlowToolbar,
  type FlowToolbarCommand,
} from '../../src/editor/flow/flow-toolbar.js';
import { speechMinutesFor } from '../../src/editor/flow/flow-timer.js';
import {
  FLOW_WINDOW_QUERY,
  flowsOpenInOwnWindow,
  isFlowWindowSearch,
} from '../../src/editor/flow/flow-routing.js';

const read = (p: string): string => readFileSync(resolve(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n');
const indexSrc = read('src/editor/index.ts');
const shellSrc = read('src/editor/multi-pane-shell.ts');
const mainSrc = read('apps/desktop/src/main.ts');
const settingsSrc = read('src/editor/settings.ts');
const cssSrc = read('src/editor/style.css');

function methodBody(src: string, signature: string): string {
  const start = src.indexOf(signature);
  expect(start, signature).toBeGreaterThanOrEqual(0);
  return src.slice(start, src.indexOf('\n  }\n', start));
}

const electron = { kind: 'electron' as const, canSpawnWindow: true };
const browser = { kind: 'browser' as const, canSpawnWindow: true };

describe('three-pane Flow routing setting', () => {
  it('setting on, desktop: a Flow opens in its own window', () => {
    expect(flowsOpenInOwnWindow(electron, true)).toBe(true);
  });

  it('setting off: the slot picker (pane route overlay) is kept', () => {
    expect(flowsOpenInOwnWindow(electron, false)).toBe(false);
  });

  it('never where a Flow window cannot be opened (web, no spawning)', () => {
    expect(flowsOpenInOwnWindow(browser, true)).toBe(false);
    expect(flowsOpenInOwnWindow({ kind: 'electron', canSpawnWindow: false }, true)).toBe(false);
  });

  it('defaults to on, survives sanitizing, and has a Workspace settings row', async () => {
    const { settings, SETTING_METADATA } = await import('../../src/editor/settings.js');
    expect(settings.get('flowsInOwnWindow')).toBe(true);
    const row = SETTING_METADATA.find((m) => m.key === 'flowsInOwnWindow');
    expect(row?.label).toBe('Open flows in their own window');
    expect(row?.section).toBe('Workspace');
    expect(row?.dependsOn).toBe('multiDocWorkspace');
    expect(settingsSrc).toContain("flowsInOwnWindow: s.flowsInOwnWindow === false ? false : true,");
  });

  it('every three-pane Flow route (New, Open, Home, OS open, drop) asks the setting before the slot picker', () => {
    const route = methodBody(shellSrc, 'private async routeFlowRound(');
    const gate = route.indexOf("flowsOpenInOwnWindow(getHost(), settings.get('flowsInOwnWindow'))");
    const prompt = route.indexOf('this.promptForFlowRoute(');
    expect(gate).toBeGreaterThanOrEqual(0);
    expect(prompt).toBeGreaterThan(gate);
    expect(route).toContain('return this.spawnFlowSeparateOrFallback(opts);');
    // New Flow and every opened Flow funnel through routeFlowRound.
    expect(methodBody(shellSrc, 'async createNewFlow(')).toContain('this.routeFlowRound(');
    expect(methodBody(shellSrc, 'async routeOpenedFlowFile(')).toContain('this.routeFlowRound(parsed)');
  });

  it('the spawned window is marked as a Flow window', () => {
    const spawn = methodBody(shellSrc, 'private async spawnFlowSeparateOrFallback(');
    expect(spawn).toContain("format: 'cmflow',");
    expect(spawn).toContain('flowWindow: true,');
  });

  it('round layout with Flows in their own window raises (or opens) the Flow window', () => {
    const arrange = methodBody(shellSrc, 'arrangeRound(): boolean {');
    expect(arrange).toContain("flowsOpenInOwnWindow(getHost(), settings.get('flowsInOwnWindow'))");
    expect(arrange).toContain('this.focusOrOpenFlowWindow()');
    expect(methodBody(shellSrc, 'private async focusOrOpenFlowWindow(')).toContain('flowNativeFocus');
    expect(mainSrc).toContain("ipcMain.handle('host:flow-native-focus'");
  });
});

describe('Flow window boot', () => {
  it('recognises the Flow window URL flag', () => {
    expect(FLOW_WINDOW_QUERY).toBe('flowWindow');
    expect(isFlowWindowSearch('?flowWindow=1')).toBe(true);
    expect(isFlowWindowSearch('?spawn=abc&flowWindow=1')).toBe(true);
    expect(isFlowWindowSearch('?flowWindow=0')).toBe(false);
    expect(isFlowWindowSearch('')).toBe(false);
    expect(isFlowWindowSearch(null)).toBe(false);
  });

  it('main loads a flagged Flow window with ?flowWindow=1 (dev and packaged)', () => {
    expect(mainSrc).toContain("initialDoc?.flowWindow === true && initialDoc.format === 'cmflow'");
    expect(mainSrc).toContain('`${DEV_SERVER_URL}?flowWindow=1`');
    expect(mainSrc).toContain("{ query: { flowWindow: '1' } }");
  });

  it('a Flow window boots single-pane and never drives a layout switch', () => {
    expect(indexSrc).toContain(
      "const BOOT_MULTI_DOC_WORKSPACE = !BOOT_MOBILE && !BOOT_FLOW_WINDOW && settings.get('multiDocWorkspace');",
    );
    expect(indexSrc).toContain('const BOOT_FLOW_WINDOW = !BOOT_MOBILE && isFlowWindowSearch(window.location.search);');
    const sub = indexSrc.slice(indexSrc.indexOf('settings.subscribe((s, meta) => {'));
    expect(sub.slice(0, sub.indexOf('void handleModeSwitch('))).toContain('if (BOOT_FLOW_WINDOW) {');
  });

  it('New / Open Flow from a Flow window spawn another Flow window, never a second workspace', () => {
    // routeOpenedFlowFile and runCreateNativeFlow both pass the flag on.
    expect(indexSrc.match(/\.\.\.\(BOOT_FLOW_WINDOW \? \{ flowWindow: true \} : \{\}\),/g)).toHaveLength(2);
  });

  it('leaving three-pane waits while a Flow window is open (its Flow is not journaled)', () => {
    const inner = indexSrc.slice(indexSrc.indexOf('async function handleModeSwitchInner('));
    const body = inner.slice(0, inner.indexOf('\n}\n'));
    const guard = body.indexOf('if (multiDocActive && (await raiseOtherFlowWindow()))');
    expect(guard).toBeGreaterThan(0);
    expect(guard).toBeLessThan(body.indexOf('journalAndCloseOtherWindows'));
  });

  it('closing the Flow closes a Flow window; the title names the Flow', () => {
    const close = indexSrc.slice(indexSrc.indexOf('async function handleCloseDocToHomeInner('));
    const flowBranch = close.slice(0, close.indexOf('finish();\n    return;\n  }'));
    expect(flowBranch).toContain('BOOT_FLOW_WINDOW ? getElectronHost() : null');
    expect(flowBranch).toContain('await electron.closeSelf();');
    expect(indexSrc).toContain("document.title = `${activeFlowFilename ?? 'Untitled Flow'} — CardMirror`;");
  });

  it('a mounted single-pane Flow builds the Flow toolbar, and CSS hides the ribbon for it', () => {
    const mount = indexSrc.slice(indexSrc.indexOf('function mountActiveFlowWorkspace('));
    expect(mount.slice(0, mount.indexOf('\n}\n'))).toContain('ensureFlowToolbar();');
    expect(cssSrc).toContain(
      'body.pmd-flow-active:not(.pmd-multi-doc) #ribbon > :not(#timer-panel):not(#flow-toolbar) {\n  display: none !important;',
    );
    expect(cssSrc).toContain('body.pmd-flow-active:not(.pmd-multi-doc) #flow-toolbar {\n  display: grid;');
    // A 32px strip: the flow grid gets the room.
    expect(cssSrc).toContain('body.pmd-flow-active:not(.pmd-multi-doc) {\n  --ribbon-height: 2rem;');
    expect(cssSrc).toContain('body.pmd-flow-active:not(.pmd-multi-doc) #nav-panel {\n  display: none;');
    expect(cssSrc).toContain('body.pmd-flow-active:not(.pmd-multi-doc) #status-bar {\n  display: none;');
  });
});

describe('FlowStore.renameSheet', () => {
  it('renames with undo / redo and ignores blank or unchanged names', () => {
    const store = new FlowStore(createRound({ format: 'ld' }));
    const id = store.sheets()[0]!.id;
    const before = store.sheets()[0]!.title;
    expect(store.renameSheet(id, '  Util   good ')).toBe(true);
    expect(store.sheet(id)!.title).toBe('Util good');
    expect(store.renameSheet(id, '   ')).toBe(false);
    expect(store.renameSheet(id, 'Util good')).toBe(false);
    store.undo();
    expect(store.sheet(id)!.title).toBe(before);
    store.redo();
    expect(store.sheet(id)!.title).toBe('Util good');
    expect(store.toRound().flows[0]!.title).toBe('Util good');
  });
});

describe('Flow bar (toolbar)', () => {
  let ws: FlowWorkspace | null = null;
  let bar: FlowToolbar | null = null;
  let mount: HTMLElement;
  let ribbon: HTMLElement;

  function fakeClock() {
    const reading: FlowClockReading = {
      mode: 'speech',
      running: false,
      speechMs: 0,
      speechCountingUp: false,
      affPrepMs: 4 * 60_000,
      negPrepMs: 90_000,
      expiredMode: null,
    };
    const listeners = new Set<() => void>();
    const clock: FlowClockDeps & { reading: FlowClockReading; emit(): void } = {
      reading,
      emit: () => listeners.forEach((fn) => fn()),
      read: () => reading,
      subscribe: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      toggleSpeech: vi.fn(),
      togglePrep: vi.fn(),
      loadSpeech: vi.fn(),
      minutesFor: (speech) => speechMinutesFor(speech.format, speech.label, 'highSchool'),
      startLoads: (speech) =>
        speech && !reading.running && reading.speechMs === 0
          ? speechMinutesFor(speech.format, speech.label, 'highSchool')
          : null,
      reset: vi.fn(),
    };
    return clock;
  }

  function setup(opts: { showHome?: boolean; active?: boolean } = {}) {
    ribbon = document.createElement('header');
    ribbon.id = 'ribbon';
    const docButton = document.createElement('div');
    docButton.className = 'ribbon-section ribbon-left';
    ribbon.append(docButton);
    mount = document.createElement('div');
    document.body.append(ribbon, mount);
    ws = createFlowWorkspace({ mount, round: createRound({ format: 'ld' }), onChange: vi.fn() });
    const run = vi.fn<(c: FlowToolbarCommand) => void>();
    let timer = false;
    const toggleTimer = vi.fn(() => {
      timer = !timer;
    });
    const clock = fakeClock();
    bar = createFlowToolbar({
      getWorkspace: () => ws,
      getFilename: () => 'semis-r4.cmflow',
      getSaveState: () => ({ label: 'Unsaved changes', dirty: true }),
      run,
      timerVisible: () => timer,
      toggleTimer,
      clock,
      keyLabelFor: (command) => (command === 'saveAs' ? 'Ctrl+Shift+S' : ''),
      isActive: () => opts.active ?? true,
      ...(opts.showHome === undefined ? {} : { showHome: opts.showHome }),
    });
    ribbon.append(bar.element);
    const btn = (action: string): HTMLButtonElement =>
      bar!.element.querySelector<HTMLButtonElement>(`[data-action="${action}"]`)!;
    const cmd = (command: string): HTMLButtonElement =>
      bar!.element.querySelector<HTMLButtonElement>(`[data-command="${command}"]`)!;
    const menu = bar.element.querySelector<HTMLElement>('[role="menu"]')!;
    return { run, toggleTimer, clock, btn, cmd, menu };
  }

  afterEach(() => {
    bar?.destroy();
    bar = null;
    ws?.destroy();
    ws = null;
    ribbon?.remove();
    mount?.remove();
  });

  it('shows the file with a quiet save state, and only mid-round controls on the strip', () => {
    const { menu } = setup();
    const el = bar!.element;
    expect(el.id).toBe('flow-toolbar');
    expect(el.getAttribute('role')).toBe('toolbar');
    expect(el.querySelector('.pmd-flow-toolbar-name')!.textContent).toBe('semis-r4.cmflow');
    // The words stay for screen readers and the hover title; the dot shows the state.
    const state = el.querySelector('.pmd-flow-toolbar-state')!;
    expect(state.textContent).toBe('Unsaved changes');
    expect(state.getAttribute('role')).toBe('status');
    expect(state.classList.contains('is-dirty')).toBe(true);
    expect(el.querySelector('.pmd-flow-toolbar-file')!.getAttribute('title')).toBe('semis-r4.cmflow — Unsaved changes');
    // Strip (outside the menu): speech, clock, both preps, Find, More. No
    // sheet add / rename / delete (the sheet tabs have those), no export.
    const strip = [...el.querySelectorAll<HTMLButtonElement>('button')]
      .filter((b) => !menu.contains(b) && !b.hidden)
      .map((b) => b.dataset.action);
    expect(strip).toEqual(['speech', 'clock', 'prep-aff', 'prep-neg', 'find', 'more']);
    // Nothing from the document ribbon.
    expect(el.querySelector('#file-stack, #speech-stack, .ribbon-left')).toBeNull();
  });

  it('shows the speech the cursor is in, with its side, and follows the cursor', () => {
    setup();
    const speech = bar!.element.querySelector<HTMLElement>('.pmd-flow-toolbar-speech')!;
    expect(speech.querySelector('.pmd-flow-toolbar-speech-name')!.textContent).toBe('1AC');
    expect(speech.querySelector('.pmd-flow-toolbar-speech-side')!.textContent).toBe('Aff');
    expect(speech.dataset.side).toBe('aff');
    // Move the cursor right into the 1NC: the view fires the speech event.
    const sink = mount.querySelector<HTMLTextAreaElement>('.cm-flow-sink')!;
    sink.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(speech.querySelector('.pmd-flow-toolbar-speech-name')!.textContent).toBe('1NC');
    expect(speech.querySelector('.pmd-flow-toolbar-speech-side')!.textContent).toBe('Neg');
    expect(speech.dataset.side).toBe('neg');
    expect(speech.title).toContain('7 min');
  });

  it('the clock previews and starts the cursor speech; preps start and pause per side', () => {
    const { btn, clock } = setup();
    const time = btn('clock').querySelector('.pmd-flow-toolbar-time')!;
    // Idle at 0:00 in the 1AC (LD, 6 min): Start would load 6:00.
    expect(time.textContent).toBe('6:00');
    expect(btn('clock').classList.contains('is-preview')).toBe(true);
    btn('clock').click();
    expect(clock.toggleSpeech).toHaveBeenCalledWith({ format: 'ld', label: '1AC' });
    // Running: shows the live clock, and the button pauses.
    clock.reading.running = true;
    clock.reading.speechMs = 5 * 60_000 + 41_200;
    clock.emit();
    expect(time.textContent).toBe('5:42');
    expect(btn('clock').getAttribute('aria-pressed')).toBe('true');
    expect(btn('clock').title).toBe('Pause the speech clock');
    expect(btn('prep-aff').querySelector('.pmd-flow-toolbar-time')!.textContent).toBe('4:00');
    expect(btn('prep-neg').querySelector('.pmd-flow-toolbar-time')!.textContent).toBe('1:30');
    btn('prep-neg').click();
    expect(clock.togglePrep).toHaveBeenLastCalledWith('neg');
    btn('prep-aff').click();
    expect(clock.togglePrep).toHaveBeenLastCalledWith('aff');
    clock.reading.mode = 'affPrep';
    clock.emit();
    expect(btn('prep-aff').classList.contains('is-running')).toBe(true);
    expect(btn('clock').classList.contains('is-running')).toBe(false);
    // The speech chip loads the speech's full length.
    clock.reading.running = false;
    clock.emit();
    btn('speech').click();
    expect(clock.loadSpeech).toHaveBeenCalledWith({ format: 'ld', label: '1AC' });
    bar!.closeMenu();
  });

  it('Find runs on the strip and on Ctrl+F while the strip is the window bar', () => {
    const { run, btn } = setup();
    btn('find').click();
    expect(run).toHaveBeenLastCalledWith('flowFind');
    run.mockClear();
    const key = new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true });
    document.body.dispatchEvent(key);
    expect(run).toHaveBeenCalledWith('flowFind');
    expect(key.defaultPrevented).toBe(true);
  });

  it('Ctrl+F is left alone when the strip is not the window bar', () => {
    const { run } = setup({ active: false });
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true }));
    expect(run).not.toHaveBeenCalled();
  });

  it('the More menu groups every other command, shows keys, runs a command and closes', () => {
    const { run, btn, cmd, menu } = setup();
    expect(menu.hidden).toBe(true);
    btn('more').click();
    expect(menu.hidden).toBe(false);
    expect(btn('more').getAttribute('aria-expanded')).toBe('true');
    const heads = [...menu.querySelectorAll('.pmd-flow-toolbar-menu-head')].map((h) => h.textContent);
    expect(heads).toEqual(['File', 'Sheet', 'Timer', 'From speech doc', 'Export', 'View']);
    const group = (title: string): string[] => {
      const head = [...menu.querySelectorAll('.pmd-flow-toolbar-menu-head')].find((h) => h.textContent === title)!;
      return [...head.parentElement!.querySelectorAll('[data-command], [data-action]')].map(
        (b) => (b as HTMLElement).dataset.command ?? (b as HTMLElement).dataset.action!,
      );
    };
    expect(group('From speech doc')).toEqual(['flowFillFromSpeechDoc', 'flowImportPositions', 'flowNewSheetFromHeading']);
    expect(group('Export')).toEqual(['flowExportDocx', 'flowPrint', 'exportFlowlineJson', 'importFlowlineJson']);
    expect(group('Sheet')).toEqual(['rename-sheet', 'duplicate-sheet', 'delete-sheet']);
    // Keys: the live binding when there is one, else the Flow's own.
    const keyOf = (command: string) => cmd(command).querySelector('kbd')!;
    expect(keyOf('saveAs').textContent).toBe('Ctrl+Shift+S');
    expect(keyOf('save').textContent).toMatch(/S$/);
    expect(keyOf('flowPrint').hidden).toBe(true);
    cmd('saveAs').click();
    expect(run).toHaveBeenLastCalledWith('saveAs');
    expect(menu.hidden).toBe(true);
    for (const command of ['flowFillFromSpeechDoc', 'flowImportPositions', 'flowExportDocx', 'flowPrint', 'goHome', 'flowRoundLayout']) {
      cmd(command).click();
      expect(run).toHaveBeenLastCalledWith(command);
    }
  });

  it('the menu works from the keyboard: arrows move, Escape closes', () => {
    const { btn, menu } = setup();
    btn('more').dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
    const first = document.activeElement as HTMLElement;
    expect(first.dataset.command).toBe('goHome');
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect((document.activeElement as HTMLElement).dataset.command).toBe('createFlow');
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect((document.activeElement as HTMLElement).dataset.command).toBe('flowImportPositions');
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(menu.hidden).toBe(true);
  });

  it('zoom, row spacing and the full timer live in the menu and reflect the Flow', () => {
    const { btn, toggleTimer, menu } = setup();
    btn('more').click();
    const zoom = menu.querySelector('.pmd-flow-toolbar-zoom')!;
    const start = ws!.getZoom();
    expect(zoom.textContent).toBe(`${start}%`);
    btn('zoom-in').click();
    expect(ws!.getZoom()).toBe(start + 10);
    expect(zoom.textContent).toBe(`${start + 10}%`);
    // Zoom steps keep the menu open.
    expect(menu.hidden).toBe(false);
    btn('zoom-out').click();
    btn('zoom-out').click();
    expect(ws!.getZoom()).toBe(start - 10);
    btn('zoom-reset').click();
    expect(ws!.getZoom()).toBe(100);
    const before = ws!.density();
    btn('density').click();
    expect(ws!.density()).not.toBe(before);
    expect(btn('density').getAttribute('aria-checked')).toBe(ws!.density() === 'comfortable' ? 'true' : 'false');
    btn('timer').click();
    expect(toggleTimer).toHaveBeenCalledOnce();
    expect(btn('timer').getAttribute('aria-checked')).toBe('true');
  });

  it('Rename opens the name box on the sheet tab; Duplicate copies; Delete waits for a second sheet', async () => {
    const { btn } = setup();
    btn('rename-sheet').click();
    const input = mount.querySelector<HTMLInputElement>('.cm-flow-tab[aria-selected="true"] .cm-flow-tab-rename')!;
    expect(input).not.toBeNull();
    input.value = 'Framework';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(ws!.activeSheetLabel()).toBe('Framework');
    const count = ws!.sheetCount();
    btn('duplicate-sheet').click();
    expect(ws!.sheetCount()).toBe(count + 1);
    expect(ws!.activeSheetLabel()).toBe('Framework copy');
    while (ws!.sheetCount() > 1) await ws!.deleteActiveSheet();
    bar!.refresh();
    expect(btn('delete-sheet').disabled).toBe(true);
    ws!.addFlow('neg');
    bar!.refresh();
    expect(btn('delete-sheet').disabled).toBe(false);
    btn('delete-sheet').click();
    await vi.waitFor(() => expect(ws!.sheetCount()).toBe(1));
  });

  it('a Flow window hides Home (it closes with its Flow)', () => {
    const { cmd } = setup({ showHome: false });
    expect(cmd('goHome').hidden).toBe(true);
  });
});

describe('Sheet tabs: rename and the right-click menu', () => {
  let ws: FlowWorkspace | null = null;
  let mount: HTMLElement;

  function open() {
    mount = document.createElement('div');
    document.body.appendChild(mount);
    ws = createFlowWorkspace({ mount, round: createRound({ format: 'ld' }), onChange: vi.fn() });
    return ws;
  }
  const tabs = () => [...mount.querySelectorAll<HTMLElement>('.cm-flow-tab')];
  const labels = () => tabs().map((t) => t.querySelector('.cm-flow-tab-label')?.textContent);
  const menu = () => mount.querySelector<HTMLElement>('.cm-flow-menu');
  const item = (action: string) => menu()!.querySelector<HTMLButtonElement>(`[data-action="${action}"]`)!;
  const rightClick = (tab: HTMLElement) =>
    tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 700 }));

  afterEach(() => {
    ws?.destroy();
    ws = null;
    mount?.remove();
  });

  it('double-clicking a tab renames it in place; Escape cancels, Enter keeps', () => {
    open();
    const before = labels()[0];
    tabs()[0]!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    let input = mount.querySelector<HTMLInputElement>('.cm-flow-tab-rename')!;
    expect(input.value).toBe(before);
    expect(document.activeElement).toBe(input);
    input.value = 'Nope';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(mount.querySelector('.cm-flow-tab-rename')).toBeNull();
    expect(labels()[0]).toBe(before);
    tabs()[0]!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    input = mount.querySelector<HTMLInputElement>('.cm-flow-tab-rename')!;
    input.value = '  Util   good ';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(mount.querySelector('.cm-flow-tab-rename')).toBeNull();
    expect(labels()[0]).toBe('Util good');
    // The rename is undoable with the rest of the Flow.
    expect(ws!.getRound().flows[0]!.title).toBe('Util good');
  });

  it('right-clicking a tab opens its menu: rename, duplicate, move, delete', () => {
    open();
    rightClick(tabs()[0]!);
    const m = menu()!;
    expect(m.getAttribute('role')).toBe('menu');
    expect([...m.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent)).toEqual([
      'RenameDouble-click',
      'Duplicate',
      'Move left',
      'Move right',
      'Delete sheet',
    ]);
    // First sheet: cannot move left. Two sheets: delete is allowed.
    expect(item('move-left').disabled).toBe(true);
    expect(item('move-right').disabled).toBe(false);
    expect(item('delete').disabled).toBe(false);
    expect(document.activeElement).toBe(item('rename'));
    // Escape closes it and gives the keyboard back to the sheet.
    m.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(menu()).toBeNull();
  });

  it('menu Rename, Move right and Duplicate act on that sheet', () => {
    open();
    const [first, second] = labels();
    rightClick(tabs()[0]!);
    item('move-right').click();
    expect(menu()).toBeNull();
    expect(labels()).toEqual([second, first]);
    rightClick(tabs()[1]!);
    item('rename').click();
    const input = mount.querySelector<HTMLInputElement>('.cm-flow-tab-rename')!;
    expect(input.closest('.cm-flow-tab')).toBe(tabs()[1]);
    input.value = 'Framework';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(labels()[1]).toBe('Framework');
    rightClick(tabs()[1]!);
    item('duplicate').click();
    expect(labels()).toEqual([second, 'Framework', 'Framework copy']);
    expect(tabs()[2]!.getAttribute('aria-selected')).toBe('true');
  });

  it('menu Delete removes the sheet; with one sheet left it is off', async () => {
    open();
    rightClick(tabs()[1]!);
    item('delete').click();
    await vi.waitFor(() => expect(tabs()).toHaveLength(1));
    rightClick(tabs()[0]!);
    expect(item('delete').disabled).toBe(true);
    expect(item('move-left').disabled).toBe(true);
    expect(item('move-right').disabled).toBe(true);
  });

  it('Ctrl+PageDown / PageUp step through the sheets, wrapping', () => {
    open();
    const sink = mount.querySelector<HTMLTextAreaElement>('.cm-flow-sink')!;
    const selected = () => tabs().findIndex((t) => t.getAttribute('aria-selected') === 'true');
    const press = (k: string) =>
      sink.dispatchEvent(new KeyboardEvent('keydown', { key: k, ctrlKey: true, bubbles: true, cancelable: true }));
    expect(selected()).toBe(0);
    press('PageDown');
    expect(selected()).toBe(1);
    press('PageDown');
    expect(selected()).toBe(0);
    press('PageUp');
    expect(selected()).toBe(1);
    expect(document.activeElement).toBe(sink);
  });

  it('the first key typed on a sheet just switched to is kept', () => {
    open();
    const sink = () => mount.querySelector<HTMLTextAreaElement>('.cm-flow-sink')!;
    const press = (t: HTMLElement, k: string) =>
      t.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
    press(sink(), 'P');
    const editor = () => mount.querySelector<HTMLTextAreaElement>('.cm-flow-editor')!;
    expect(editor().value).toBe('P');
    press(editor(), 'Escape');
    tabs()[1]!.click();
    press(sink(), 'S');
    expect(editor().value).toBe('S');
    press(editor(), 'Escape');
    expect(labels()).toEqual(['P', 'S']);
  });

  it('the strip holds only the tabs; new-sheet buttons sit beside it; the last sheet has no close', async () => {
    open();
    const strip = mount.querySelector<HTMLElement>('[role="tablist"]')!;
    expect([...strip.children].filter((c) => !c.classList.contains('cm-flow-tab-ink')).every((c) => c.getAttribute('role') === 'tab')).toBe(true);
    const adds = mount.querySelector<HTMLElement>('.cm-flow-adds')!;
    expect(strip.contains(adds)).toBe(false);
    expect(adds.getAttribute('role')).toBe('group');
    expect([...adds.querySelectorAll('button')].map((b) => b.getAttribute('aria-label'))).toEqual(['New Aff sheet', 'New Neg sheet']);
    expect(tabs().every((t) => !t.querySelector<HTMLElement>('.cm-flow-tab-close')!.hidden)).toBe(true);
    rightClick(tabs()[1]!);
    item('delete').click();
    await vi.waitFor(() => expect(tabs()).toHaveLength(1));
    expect(tabs()[0]!.querySelector<HTMLElement>('.cm-flow-tab-close')!.hidden).toBe(true);
  });

  it('when tabs are cut off the ends fade and the sheet list shows; picking a sheet shows it', () => {
    open();
    const strip = mount.querySelector<HTMLElement>('.cm-flow-tabs')!;
    const listBtn = mount.querySelector<HTMLButtonElement>('.cm-flow-sheets')!;
    // jsdom has no layout: everything fits.
    expect(listBtn.hidden).toBe(true);
    Object.defineProperty(strip, 'clientWidth', { configurable: true, value: 300 });
    Object.defineProperty(strip, 'scrollWidth', { configurable: true, value: 900 });
    strip.dispatchEvent(new Event('scroll'));
    expect(strip.classList.contains('is-cut-end')).toBe(true);
    expect(strip.classList.contains('is-cut-start')).toBe(false);
    expect(listBtn.hidden).toBe(false);
    expect(listBtn.textContent).toBe('2');

    listBtn.click();
    expect(listBtn.getAttribute('aria-expanded')).toBe('true');
    const rows = [...menu()!.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')];
    expect(rows.map((r) => r.querySelector('.cm-flow-menu-label')!.textContent)).toEqual(labels());
    expect(rows.map((r) => r.getAttribute('aria-checked'))).toEqual(['true', 'false']);
    expect(document.activeElement).toBe(rows[0]);
    rows[1]!.click();
    expect(menu()).toBeNull();
    expect(listBtn.getAttribute('aria-expanded')).toBe('false');
    expect(tabs()[1]!.getAttribute('aria-selected')).toBe('true');
    // Clicking the button again with the list open closes it.
    listBtn.click();
    expect(menu()).not.toBeNull();
    listBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    listBtn.click();
    expect(menu()).toBeNull();
  });

  it('Shift+F10 on the sheet opens the active tab menu; clicking outside closes it', () => {
    open();
    const sink = mount.querySelector<HTMLTextAreaElement>('.cm-flow-sink')!;
    sink.dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true }));
    expect(menu()).not.toBeNull();
    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    expect(menu()).toBeNull();
  });
});

describe('FlowStore.duplicateSheet', () => {
  it('copies entries with fresh ids and answers intact, after the source, undoably', () => {
    const store = new FlowStore(createRound({ format: 'ld' }));
    const id = store.sheets()[0]!.id;
    const a = store.createAt(id, 0, 0, 'Util is the standard')!;
    const answer = store.insertAnswer(id, a, 'Util collapses')!;
    store.createAt(id, 1, 0, 'Extinction outweighs');
    const before = store.sheets().length;
    const copy = store.duplicateSheet(id, 'Framework copy')!;
    expect(store.sheets().length).toBe(before + 1);
    expect(store.sheets()[1]!.id).toBe(copy);
    expect(store.sheet(copy)!.title).toBe('Framework copy');
    expect(store.sheet(copy)!.columns.map((c) => c.label)).toEqual(store.sheet(id)!.columns.map((c) => c.label));
    const roots = store.children(copy, null);
    expect(roots.map((r) => store.entry(copy, r)!.text)).toEqual(['Util is the standard', 'Extinction outweighs']);
    expect(roots).not.toContain(a);
    const kids = store.children(copy, roots[0]!);
    expect(kids.map((k) => store.entry(copy, k)!.text)).toEqual(['Util collapses']);
    expect(kids).not.toContain(answer);
    // Editing the copy leaves the source alone.
    store.setText(copy, kids[0]!, 'Changed');
    expect(store.entry(id, answer)!.text).toBe('Util collapses');
    store.undo();
    store.undo();
    expect(store.sheets().length).toBe(before);
  });
});

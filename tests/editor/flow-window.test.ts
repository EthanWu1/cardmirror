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
import { createFlowToolbar, type FlowToolbar, type FlowToolbarCommand } from '../../src/editor/flow/flow-toolbar.js';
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
    expect(cssSrc).toContain('body.pmd-flow-active:not(.pmd-multi-doc) #flow-toolbar {\n  display: flex;');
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

describe('Flow toolbar', () => {
  let ws: FlowWorkspace | null = null;
  let bar: FlowToolbar | null = null;
  let mount: HTMLElement;
  let ribbon: HTMLElement;

  function setup(opts: { showHome?: boolean; rename?: string | null } = {}) {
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
    const promptSheetName = vi.fn(async () => (opts.rename === undefined ? 'Framework' : opts.rename));
    bar = createFlowToolbar({
      getWorkspace: () => ws,
      getFilename: () => 'semis-r4.cmflow',
      getSaveState: () => ({ label: 'Unsaved changes', dirty: true }),
      run,
      timerVisible: () => timer,
      toggleTimer,
      promptSheetName,
      ...(opts.showHome === undefined ? {} : { showHome: opts.showHome }),
    });
    ribbon.append(bar.element);
    const btn = (action: string): HTMLButtonElement =>
      bar!.element.querySelector<HTMLButtonElement>(`[data-action="${action}"]`)!;
    return { run, toggleTimer, promptSheetName, btn };
  }

  afterEach(() => {
    bar?.destroy();
    bar = null;
    ws?.destroy();
    ws = null;
    ribbon?.remove();
    mount?.remove();
  });

  it('shows the Flow file and save state, not document ribbon controls', () => {
    setup();
    const el = bar!.element;
    expect(el.id).toBe('flow-toolbar');
    expect(el.getAttribute('role')).toBe('toolbar');
    expect(el.querySelector('.pmd-flow-toolbar-name')!.textContent).toBe('semis-r4.cmflow');
    const state = el.querySelector('.pmd-flow-toolbar-state')!;
    expect(state.textContent).toBe('Unsaved changes');
    expect(state.classList.contains('is-dirty')).toBe(true);
    const labels = [...el.querySelectorAll('button')].map((b) => b.textContent || b.getAttribute('aria-label'));
    for (const want of ['+ Aff', '+ Neg', 'Rename', 'Delete', 'Fill from speech doc', 'Import positions', 'Find in Flow', 'Export to Word', 'Print', 'Speech timer', 'Zoom in', 'Zoom out', 'Compact']) {
      expect(labels, want).toContain(want);
    }
    // Nothing from the document ribbon (styles, card tools, speech stack).
    expect(el.querySelector('#file-stack, #speech-stack, .ribbon-left')).toBeNull();
  });

  it('runs Flow commands through the app dispatcher', () => {
    const { run, btn } = setup();
    for (const [action, command] of [
      ['add-aff', 'addAffFlow'],
      ['add-neg', 'addNegFlow'],
      ['fill', 'flowFillFromSpeechDoc'],
      ['positions', 'flowImportPositions'],
      ['find', 'flowFind'],
      ['export-docx', 'flowExportDocx'],
      ['print', 'flowPrint'],
      ['home', 'goHome'],
    ] as const) {
      btn(action).click();
      expect(run).toHaveBeenLastCalledWith(command);
    }
  });

  it('zoom, row spacing and timer act on the Flow and reflect its state', () => {
    const { btn, toggleTimer } = setup();
    const zoom = bar!.element.querySelector('.pmd-flow-toolbar-zoom')!;
    expect(zoom.textContent).toBe(`${ws!.getZoom()}%`);
    const start = ws!.getZoom();
    btn('zoom-in').click();
    expect(ws!.getZoom()).toBe(start + 10);
    expect(zoom.textContent).toBe(`${start + 10}%`);
    btn('zoom-out').click();
    expect(ws!.getZoom()).toBe(start);
    const before = ws!.density();
    btn('density').click();
    expect(ws!.density()).not.toBe(before);
    expect(btn('density').textContent).toBe(ws!.density() === 'compact' ? 'Compact' : 'Comfortable');
    btn('timer').click();
    expect(toggleTimer).toHaveBeenCalledOnce();
    expect(btn('timer').getAttribute('aria-pressed')).toBe('true');
  });

  it('renames the sheet on screen, and Delete waits for a second sheet', async () => {
    const { btn, promptSheetName } = setup();
    btn('rename-sheet').click();
    await vi.waitFor(() => expect(ws!.activeSheetLabel()).toBe('Framework'));
    expect(promptSheetName).toHaveBeenCalledOnce();
    // Delete is off while only one sheet is left.
    while (ws!.sheetCount() > 1) await ws!.deleteActiveSheet();
    bar!.refresh();
    expect(btn('delete-sheet').disabled).toBe(true);
    ws!.addFlow('neg');
    bar!.refresh();
    expect(ws!.sheetCount()).toBe(2);
    expect(btn('delete-sheet').disabled).toBe(false);
    btn('delete-sheet').click();
    await vi.waitFor(() => expect(ws!.sheetCount()).toBe(1));
  });

  it('the More menu opens, runs a command, and closes', () => {
    const { run, btn } = setup();
    const menu = bar!.element.querySelector<HTMLElement>('[role="menu"]')!;
    expect(menu.hidden).toBe(true);
    btn('more').click();
    expect(menu.hidden).toBe(false);
    expect(btn('more').getAttribute('aria-expanded')).toBe('true');
    const items = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].map((b) => b.textContent);
    expect(items).toEqual(expect.arrayContaining(['Save', 'Save As…', 'New sheet from heading', 'Round layout', 'Open Flow…']));
    menu.querySelector<HTMLButtonElement>('[data-command="saveAs"]')!.click();
    expect(run).toHaveBeenLastCalledWith('saveAs');
    expect(menu.hidden).toBe(true);
  });

  it('a Flow window hides Home (it closes with its Flow)', () => {
    const { btn } = setup({ showHome: false });
    expect(btn('home').hidden).toBe(true);
  });
});

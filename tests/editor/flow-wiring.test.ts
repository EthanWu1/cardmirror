/**
 * Native Flow wiring that the port from main dropped once already: the
 * three-pane Flow hooks, the single-pane .cmflow save / autosave / teardown
 * routes, the view-less Flow commands and the desktop .cmflow reader. These
 * all live in the app entry modules (which wire the real DOM on import), so
 * pin them at the source level, like doc-type-format.test.ts does.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const read = (p: string): string => readFileSync(resolve(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n');
const indexSrc = read('src/editor/index.ts');
const shellSrc = read('src/editor/multi-pane-shell.ts');
const desktopMainSrc = read('apps/desktop/src/main.ts');

/** Body of a top-level function (through its closing brace at column 0). */
function fnBody(src: string, signature: string): string {
  const start = src.indexOf(signature);
  expect(start, signature).toBeGreaterThanOrEqual(0);
  return src.slice(start, src.indexOf('\n}\n', start));
}

/** Body of a class method (through its closing brace at two-space indent). */
function methodBody(src: string, signature: string): string {
  const start = src.indexOf(signature);
  expect(start, signature).toBeGreaterThanOrEqual(0);
  return src.slice(start, src.indexOf('\n  }\n', start));
}

const FLOW_HOOKS = ['onCreateFlow', 'onFlowOpen', 'saveFocusedFlow', 'saveFocusedFlowAs', 'addFlowToFocused', 'getFocusedFlow'];

describe('three-pane Flow hooks', () => {
  it('mountMultiPaneShell passes every Flow hook to enableMultiDocMode', () => {
    const mount = fnBody(shellSrc, 'export function mountMultiPaneShell(');
    for (const hook of FLOW_HOOKS) expect(mount, hook).toContain(`${hook}: `);
    expect(mount).toContain("createNewFlow(settings.get('defaultFlowFormat'))");
  });

  it('enableMultiDocMode accepts and assigns every Flow hook', () => {
    const enable = fnBody(indexSrc, 'export function enableMultiDocMode(');
    for (const hook of FLOW_HOOKS) expect(enable, hook).toMatch(new RegExp(`= opts\\.${hook} \\?\\? null;`));
  });

  it('the duplicate-open guards match Flow panes, not just documents', () => {
    // Two panes on one .cmflow overwrite each other's autosaves.
    expect(methodBody(shellSrc, 'private async surfaceDuplicateIfOpen(')).toContain('this.findOpenPaneByHandle(');
    expect(methodBody(shellSrc, 'private async loadBatchIntoSlot(')).toContain('this.findOpenPaneByHandle(');
  });

  it('a mode switch prompts for unsaved Flow panes before journaling', () => {
    expect(fnBody(shellSrc, 'export function mountMultiPaneShell(')).toContain('promptSaveFlowsForModeSwitch: ');
    expect(fnBody(indexSrc, 'export function enableMultiDocMode(')).toContain(
      '= opts.promptSaveFlowsForModeSwitch ?? null;',
    );
    expect(methodBody(shellSrc, 'async promptSaveFlowsForModeSwitch(')).toContain('promptSaveDirtyForQuit(isFlowRecord)');
  });

  it('close and quit prompts save a Flow pane itself, not the document flow', () => {
    expect(shellSrc).toContain("if (choice === 'save') return isFlowRecord(closing) ? closing.save() : runSaveFlow();");
    expect(shellSrc).toContain('isFlowRecord(rec) ? rec.save() : runSaveFlow()');
  });
});

describe('single-pane Flow save path', () => {
  it('Save / Save As route a focused or mounted Flow before the document path', () => {
    const save = fnBody(indexSrc, 'async function runSaveFlowInner(');
    expect(save.indexOf('multiDocSaveFocusedFlow()')).toBeGreaterThan(0);
    expect(save.indexOf('return runActiveFlowSave();')).toBeLessThan(save.indexOf('activeFile()'));
    const saveAs = fnBody(indexSrc, 'async function runSaveAsFlowInner(');
    expect(saveAs.indexOf('multiDocSaveFocusedFlowAs()')).toBeGreaterThan(0);
    expect(saveAs.indexOf('return runActiveFlowSaveAs();')).toBeLessThan(saveAs.indexOf('activeFile()'));
  });

  it('autosave writes the .cmflow, never the cleared document fields', () => {
    // Single-pane autosave runs through SingleDocHost.autosaveNow: a mounted
    // Flow is routed to its own writer before the document paths.
    const autosave = methodBody(indexSrc, 'override async autosaveNow(');
    expect(autosave.indexOf('return autosaveActiveFlow();')).toBeGreaterThan(0);
    expect(autosave.indexOf('return autosaveActiveFlow();')).toBeLessThan(autosave.indexOf('currentSharedDoc'));
    expect(autosave.indexOf('return autosaveActiveFlow();')).toBeLessThan(autosave.lastIndexOf('super.autosaveNow()'));
    expect(fnBody(indexSrc, 'async function autosaveActiveFlow(')).toContain('activeFlowBytes(');
    expect(fnBody(indexSrc, 'async function runActiveFlowSave(')).toContain('activeFlowBytes(');
    expect(fnBody(indexSrc, 'function activeFlowBytes(')).toContain('serializeFlowFile(');
  });

  it('mounting a document tears a mounted Flow down', () => {
    const mountView = fnBody(indexSrc, 'function mountView(');
    expect(mountView.indexOf('destroyActiveFlowWorkspace()')).toBeGreaterThan(0);
    expect(mountView.indexOf('destroyActiveFlowWorkspace()')).toBeLessThan(mountView.indexOf('new EditorView('));
  });

  it('close-to-home and window close use the Flow dirty state', () => {
    expect(fnBody(indexSrc, 'async function handleCloseDocToHomeInner(')).toContain('activeFlowDirtyAfterAutosaveFlush()');
    expect(fnBody(indexSrc, 'async function handleUserCloseRequestInner(')).toContain('activeFlowDirtyAfterAutosaveFlush()');
  });

  it('a mode switch settles an unsaved Flow before any window closes', () => {
    const inner = fnBody(indexSrc, 'async function handleModeSwitchInner(');
    expect(inner.indexOf('settleFlowsForModeSwitch()')).toBeGreaterThan(0);
    expect(inner.indexOf('settleFlowsForModeSwitch()')).toBeLessThan(inner.indexOf('journalAndCloseOtherWindows()'));
    const settle = fnBody(indexSrc, 'async function settleFlowsForModeSwitch(');
    expect(settle).toContain('activeFlowDirtyAfterAutosaveFlush()');
    expect(settle).toContain('multiDocPromptSaveFlowsForModeSwitch(');
  });

  it('the autosave toggle reaches a mounted Flow and remembers its path', () => {
    // ribbonContext.toggleAutosave stores the choice for the Flow's handle;
    // every entry point (keys, palette, menu, button) must get there.
    const set = indexSrc.slice(
      indexSrc.indexOf('const VIEWLESS_RIBBON_COMMANDS'),
      indexSrc.indexOf(']);', indexSrc.indexOf('const VIEWLESS_RIBBON_COMMANDS')),
    );
    expect(set).toContain("'toggleAutosave',");
    expect(fnBody(indexSrc, 'function runViewlessRibbon(')).toContain(
      "case 'toggleAutosave': ribbonContext.toggleAutosave(); return;",
    );
    const menu = indexSrc.slice(indexSrc.indexOf('electronHost.onMenuCommand('), indexSrc.indexOf('onPleaseCloseForModeSwitch('));
    expect(menu).toContain('runRibbonCommandById(command);');
    // The command and the button share toggleAutosaveForActive, which
    // stores the choice under the Flow's own handle when one is mounted.
    expect(indexSrc).toContain('toggleAutosave: () => toggleAutosaveForActive(),');
    const button = indexSrc.slice(indexSrc.indexOf("autosaveBtn.addEventListener('click'"), indexSrc.indexOf('refreshAutosaveBtn();', indexSrc.indexOf("autosaveBtn.addEventListener('click'")));
    expect(button.indexOf('toggleAutosaveForActive()')).toBeGreaterThan(0);
    const toggle = fnBody(indexSrc, 'function toggleAutosaveForActive(');
    expect(toggle).toContain('activeFlowWorkspace ? activeFlowHandle');
    expect(toggle.indexOf('activeFlowWorkspace ? activeFlowHandle')).toBeLessThan(toggle.indexOf('setAutosaveForPath(handle, next)'));
    expect(fnBody(indexSrc, 'function mountActiveFlowWorkspace(')).toContain('isAutosaveOnForPath(opts.handle)');
  });
});

describe('Flow commands', () => {
  it('are view-less, so they run while a Flow (no ProseMirror view) is focused', () => {
    const set = indexSrc.slice(
      indexSrc.indexOf('const VIEWLESS_RIBBON_COMMANDS'),
      indexSrc.indexOf(']);', indexSrc.indexOf('const VIEWLESS_RIBBON_COMMANDS')),
    );
    const run = fnBody(indexSrc, 'function runViewlessRibbon(');
    for (const id of [
      'createFlow',
      'addAffFlow',
      'addNegFlow',
      'openFlow',
      'importFlowlineJson',
      'exportFlowlineJson',
      'flowFind',
      'flowSaveNow',
      'createLegacyExcelFlow',
    ]) {
      expect(set, id).toContain(`'${id}',`);
      expect(run, id).toContain(`case '${id}': ribbonContext.${id}(); return;`);
    }
  });
});

describe('desktop .cmflow reads', () => {
  it('main reads and OS-opens .cmflow by path', () => {
    expect(fnBody(desktopMainSrc, 'function formatForPath(')).toContain("if (ext === '.cmflow') return 'cmflow';");
    expect(fnBody(desktopMainSrc, 'function pickFileFromArgv(')).toContain('formatForPath(a)');
    expect(fnBody(desktopMainSrc, 'async function openExternalFile(')).toContain('formatForPath(filePath)');
    const readHandler = desktopMainSrc.slice(
      desktopMainSrc.indexOf("ipcMain.handle('host:read-file-at-path'"),
      desktopMainSrc.indexOf('\n});\n', desktopMainSrc.indexOf("ipcMain.handle('host:read-file-at-path'")),
    );
    expect(readHandler).toContain('formatForPath(filePath)');
  });

  it('Home Flows recents route to the Flow workspace', () => {
    const openRecent = fnBody(indexSrc, 'async function openRecentInPlace(');
    expect(openRecent).toContain('readOpenableFileAtPath(');
    expect(openRecent.indexOf('routeOpenedFlowFile(')).toBeLessThan(openRecent.indexOf('loadFileInPlace('));
  });
});

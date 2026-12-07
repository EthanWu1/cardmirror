/**
 * Flow integration wiring that lives in the app entry modules (which wire
 * the real DOM on import), pinned at the source level like
 * flow-wiring.test.ts: plain .json Flowline files open by drop and from
 * the OS, native Send to Flow across windows, the new commands, round
 * layout.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { RIBBON_GROUPS } from '../../src/editor/ribbon-groups.js';
import { RIBBON_COMMAND_IDS, commandLabelFor } from '../../src/editor/ribbon-commands.js';
import { isRibbonCommandAvailable } from '../../src/editor/ribbon-availability.js';

const read = (p: string): string => readFileSync(resolve(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n');
const indexSrc = read('src/editor/index.ts');
const shellSrc = read('src/editor/multi-pane-shell.ts');
const mainSrc = read('apps/desktop/src/main.ts');
const preloadSrc = read('apps/desktop/src/preload.ts');

function fnBody(src: string, signature: string): string {
  const start = src.indexOf(signature);
  expect(start, signature).toBeGreaterThanOrEqual(0);
  return src.slice(start, src.indexOf('\n}\n', start));
}

const NEW_COMMANDS = [
  'flowFillFromSpeechDoc',
  'flowImportPositions',
  'flowNewSheetFromHeading',
  'flowRoundLayout',
  'flowExportDocx',
  'flowPrint',
] as const;

describe('opening plain Flowline .json', () => {
  it('only user-driven paths take .json; the path reader checks grant and content', () => {
    // The general document type list stays .cmir / .docx / .cmflow.
    expect(fnBody(mainSrc, 'function formatForPath(')).not.toContain('json');
    expect(fnBody(mainSrc, 'function pickFileFromArgv(')).toContain('path.isAbsolute(a)');
    expect(fnBody(mainSrc, 'function pickFileFromArgv(')).toContain('isJsonPath(a)');
    const external = fnBody(mainSrc, 'async function openExternalFile(');
    expect(external).toContain("isJsonPath(filePath) ? 'cmflow' : null");
    expect(external.indexOf('looksLikeFlowJson(')).toBeLessThan(external.indexOf('grantReadPath(filePath)'));
    const start = mainSrc.indexOf("ipcMain.handle('host:read-file-at-path'");
    const reader = mainSrc.slice(start, mainSrc.indexOf('\n});\n', start));
    expect(reader).toContain('readGrantedFlowJson(filePath');
    expect(reader).toContain('isFileGranted,');
  });

  it('drag-and-drop accepts .json', () => {
    const drop = fnBody(indexSrc, 'function installDragToOpen(');
    expect(drop).toMatch(/SUPPORTED = \/\\\.\(cmir\|cmflow\|cmir-journal\|docx\|json\)\$\/i/);
  });
});

describe('native Send to Flow across windows', () => {
  it('preload and main carry register / send / incoming', () => {
    expect(preloadSrc).toContain("ipcRenderer.invoke('host:flow-native-register'");
    expect(preloadSrc).toContain("ipcRenderer.invoke('host:flow-native-send'");
    expect(preloadSrc).toContain("ipcRenderer.on('flow:incoming-entries'");
    expect(mainSrc).toContain("ipcMain.handle('host:flow-native-register'");
    expect(mainSrc).toContain("ipcMain.handle('host:flow-native-send'");
    expect(mainSrc).toContain("webContents.send('flow:incoming-entries'");
    expect(mainSrc).toContain('nativeFlowWindows.delete(win.id);');
  });

  it('the send commands go native first and keep their ids', () => {
    for (const mode of ['column', 'cell']) {
      for (const headings of ['false', 'true']) {
        expect(indexSrc).toContain(`runSendToFlowAnywhere(view, { mode: '${mode}', headingsOnly: ${headings} })`);
      }
    }
    expect(indexSrc).toContain('installFlowIntegration(() => view);');
    for (const id of ['sendToFlowColumn', 'sendToFlowCell', 'sendHeadingsToFlowColumn', 'sendHeadingsToFlowCell']) {
      expect(RIBBON_COMMAND_IDS).toContain(id);
      // Native send works everywhere, not only with the Windows Excel bridge.
      expect(isRibbonCommandAvailable(id as never), id).toBe(true);
    }
  });
});

describe('new Flow commands', () => {
  it('are listed, labelled, in the Flow group and view-less', () => {
    const flowGroup = RIBBON_GROUPS.find((g) => g.title === 'Flow')!;
    const viewless = indexSrc.slice(
      indexSrc.indexOf('const VIEWLESS_RIBBON_COMMANDS'),
      indexSrc.indexOf(']);', indexSrc.indexOf('const VIEWLESS_RIBBON_COMMANDS')),
    );
    const run = fnBody(indexSrc, 'function runViewlessRibbon(');
    for (const id of NEW_COMMANDS) {
      expect(RIBBON_COMMAND_IDS, id).toContain(id);
      expect(commandLabelFor(id), id).toBeTruthy();
      expect(flowGroup.commands, id).toContain(id);
      expect(viewless, id).toContain(`'${id}',`);
      expect(run, id).toContain(`case '${id}': ribbonContext.${id}(); return;`);
      expect(isRibbonCommandAvailable(id), id).toBe(true);
    }
  });

  it('round layout goes through the three-pane shell', () => {
    expect(shellSrc).toContain('arrangeRound: () => shell!.arrangeRound(),');
    const body = shellSrc.slice(shellSrc.indexOf('  arrangeRound(): boolean {'));
    expect(body.indexOf('this.slots.slot1')).toBeGreaterThan(0);
    expect(body.indexOf("'slot2'")).toBeGreaterThan(0);
    expect(fnBody(indexSrc, 'function runRoundLayout(')).toContain('multiDocArrangeRound()');
  });
});

// @vitest-environment jsdom
/**
 * Flow window follow-ups:
 * 1. New Document / Open (menu, shortcut, drop, file search) from a Flow
 *    window goes to the three-pane workspace window — never a second
 *    workspace. With no workspace window open, the normal path opens a
 *    regular window (which becomes the workspace).
 * 2. Reloading a Flow window brings its Flow back (sessionStorage record:
 *    the file, plus the content when it holds unsaved work).
 *
 * The record logic is driven for real; the app-entry wiring (index.ts,
 * main.ts) is pinned at the source level like flow-wiring.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRound } from '../../src/editor/flow/flow-model.js';
import { parseAnyFlowFile, serializeFlowFile } from '../../src/editor/flow/flow-file.js';
import {
  FLOW_WINDOW_RESTORE_KEY,
  base64ToBytes,
  bytesToBase64,
  clearFlowWindowRestore,
  flowWindowRestorePlan,
  readFlowWindowRestore,
  writeFlowWindowRestore,
} from '../../src/editor/flow/flow-window-restore.js';

const read = (p: string): string => readFileSync(resolve(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n');
const indexSrc = read('src/editor/index.ts');
const mainSrc = read('apps/desktop/src/main.ts');
const preloadSrc = read('apps/desktop/src/preload.ts');

function fnBody(src: string, signature: string): string {
  const start = src.indexOf(signature);
  expect(start, signature).toBeGreaterThanOrEqual(0);
  return src.slice(start, src.indexOf('\n}\n', start));
}

function memoryStorage(opts: { failWhenOver?: number } = {}) {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (opts.failWhenOver !== undefined && v.length > opts.failWhenOver) throw new Error('QuotaExceededError');
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
}

describe('Flow window: New / Open go to the workspace window', () => {
  it('New Document asks the workspace window before spawning a window', () => {
    const body = fnBody(indexSrc, 'async function onNewDocClicked(');
    const forward = body.indexOf("await forwardToWorkspace({ kind: 'new-doc' })");
    expect(forward).toBeGreaterThan(0);
    expect(forward).toBeLessThan(body.indexOf('host.spawnWindow(null)'));
  });

  it('New Speech Document (ribbon, palette, key) asks the workspace window before prompting or spawning', () => {
    // The palette / rebindable key / ribbon button all reach
    // ribbonContext.newSpeechDocument, which in a Flow window (never
    // three-pane) lands here.
    const ctx = fnBody(indexSrc, 'async function runNewSpeechDocumentSingleDoc(');
    const forward = ctx.indexOf("await forwardToWorkspace({ kind: 'new-speech-doc' })");
    expect(forward).toBeGreaterThan(0);
    expect(forward).toBeLessThan(ctx.indexOf('promptForText('));
    expect(forward).toBeLessThan(ctx.indexOf('host.spawnWindow('));
    expect(forward).toBeLessThan(ctx.indexOf('alertDialog('));
    const route = indexSrc.slice(indexSrc.indexOf('  newSpeechDocument: () => {'));
    expect(route.slice(0, route.indexOf('\n  },'))).toContain('void runNewSpeechDocumentSingleDoc();');
  });

  it('the in-place New Speech (home screen) path forwards too', () => {
    const start = indexSrc.indexOf('  newSpeechDoc: () => {');
    const body = indexSrc.slice(start, indexSrc.indexOf('\n  },', start));
    const forward = body.indexOf("if (await forwardToWorkspace({ kind: 'new-speech-doc' })) return;");
    expect(forward).toBeGreaterThan(0);
    expect(forward).toBeLessThan(body.indexOf('createSpeechDocInPlace()'));
  });

  it("'new-speech-doc' is an allowed command end to end", () => {
    const types = read('src/editor/host/types.ts');
    const wc = types.slice(types.indexOf('export type WorkspaceCommand'));
    expect(wc.slice(0, wc.indexOf(';\n\n'))).toContain("{ kind: 'new-speech-doc' }");
    const start = mainSrc.indexOf("ipcMain.handle('host:workspace-forward'");
    const handler = mainSrc.slice(start, mainSrc.indexOf('\n});\n', start));
    expect(handler).toContain("kind === 'new-speech-doc'");
    expect(preloadSrc.match(/\{ kind: 'new-speech-doc' \}/g)?.length).toBe(3);
    const listener = fnBody(indexSrc, 'function installWorkspaceCommandListener(');
    expect(listener).toContain("cmd.kind === 'new-speech-doc') homeCallbacks.newSpeechDoc()");
  });

  it('Open (menu / Ctrl+O) hands the dialog to the workspace window first', () => {
    const body = fnBody(indexSrc, 'async function runOpenFlow(');
    const forward = body.indexOf("await forwardToWorkspace({ kind: 'open-dialog' })");
    expect(forward).toBeGreaterThan(0);
    expect(forward).toBeLessThan(body.indexOf('host.openFile('));
  });

  it('a document opened in a Flow window (drop, file search, recents) is passed by path', () => {
    const body = fnBody(indexSrc, 'async function routeOpenedFile(');
    const flow = body.indexOf('await routeOpenedFlowFile(opened)');
    const forward = body.indexOf("forwardToWorkspace({ kind: 'open-path', path: opened.handle })");
    const spawn = body.indexOf('host.spawnWindow(');
    // Flows still open as Flow windows; documents go to the workspace
    // before this window would spawn one.
    expect(flow).toBeGreaterThan(0);
    expect(forward).toBeGreaterThan(flow);
    expect(spawn).toBeGreaterThan(forward);
  });

  it('only a Flow window forwards, and a failed hand-off falls back to a normal window', () => {
    const body = fnBody(indexSrc, 'async function forwardToWorkspace(');
    expect(body).toContain('if (!BOOT_FLOW_WINDOW) return false;');
    expect(body).toContain('.delivered === true');
    expect(body).toContain('return false;');
  });

  it('the workspace window runs its own New / Open for a handed-over command', () => {
    const body = fnBody(indexSrc, 'function installWorkspaceCommandListener(');
    expect(body).toContain("cmd.kind === 'new-doc') homeCallbacks.newDoc()");
    expect(body).toContain("cmd.kind === 'open-dialog') void runOpenFlow()");
    expect(body).toContain("cmd.kind === 'open-path') void openFileByPath(cmd.path");
    // Installed in the three-pane boot, beside the OS-open listener.
    expect(indexSrc).toContain('    installExternalOpenListener();\n    installWorkspaceCommandListener();\n');
  });

  it('main forwards to a three-pane window other than the sender, validating the command', () => {
    const start = mainSrc.indexOf("ipcMain.handle('host:workspace-forward'");
    expect(start).toBeGreaterThan(0);
    const handler = mainSrc.slice(start, mainSrc.indexOf('\n});\n', start));
    expect(handler).toContain('for (const id of multiPaneWindows)');
    expect(handler).toContain('if (sender && w.id === sender.id) continue;');
    expect(handler).toContain("else return { delivered: false };");
    expect(handler).toContain("target.webContents.send('host:workspace-command', payload);");
    expect(handler).toContain('target.focus();');
    expect(preloadSrc).toContain("ipcRenderer.invoke('host:workspace-forward', cmd)");
    expect(preloadSrc).toContain("ipcRenderer.on('host:workspace-command', listener)");
  });
});

describe('Flow window reload', () => {
  it('records the file on mount / save and the content on page hide', () => {
    expect(indexSrc).toContain(
      "if (BOOT_FLOW_WINDOW) window.addEventListener('pagehide', () => recordFlowWindowRestore(true));",
    );
    const mount = fnBody(indexSrc, 'function mountActiveFlowWorkspace(');
    expect(mount).toContain('recordFlowWindowRestore(false);');
    expect(fnBody(indexSrc, 'function commitActiveFlowSaveResult(')).toContain('recordFlowWindowRestore(false);');
    const rec = fnBody(indexSrc, 'function recordFlowWindowRestore(');
    expect(rec).toContain("if (withBytes && (dirty || !handle || activeFlowFormat !== 'cmflow'))");
  });

  it('a payload-less Flow window boot remounts the Flow before the starter doc', () => {
    const boot = fnBody(indexSrc, 'async function initSingleDocBoot(');
    const restore = boot.indexOf('if (BOOT_FLOW_WINDOW && (await restoreFlowWindowAfterReload())) return;');
    expect(restore).toBeGreaterThan(boot.indexOf('await mountFromSpawnPayload(payload);'));
    expect(restore).toBeLessThan(boot.indexOf('mountView(currentDoc);'));
    const body = fnBody(indexSrc, 'async function restoreFlowWindowAfterReload(');
    expect(body).toContain('clean: !plan.dirty');
    expect(body).toContain('electron.readOpenableFileAtPath(plan.path)');
  });

  it('closing the Flow for good clears the record', () => {
    expect(fnBody(indexSrc, 'function destroyActiveFlowWorkspace(')).toContain(
      'if (BOOT_FLOW_WINDOW) clearFlowWindowRestore(sessionStorage);',
    );
  });

  it('unsaved content round-trips through the record and remounts dirty', () => {
    const round = createRound({ format: 'pf' });
    round.flows[0]!.title = 'Contention 1';
    const bytes = serializeFlowFile({ round, createdAt: round.createdAt });
    const storage = memoryStorage();
    writeFlowWindowRestore(storage, {
      filename: 'pf.cmflow',
      handle: null,
      format: 'cmflow',
      dirty: true,
      bytesB64: bytesToBase64(bytes),
    });
    const plan = flowWindowRestorePlan(readFlowWindowRestore(storage));
    expect(plan?.kind).toBe('bytes');
    if (plan?.kind !== 'bytes') return;
    expect(plan.dirty).toBe(true);
    expect(plan.handle).toBeNull();
    const parsed = parseAnyFlowFile(plan.bytes);
    expect(parsed.round.format).toBe('pf');
    expect(parsed.round.flows[0]!.title).toBe('Contention 1');
  });

  it('a saved Flow with no stored content rereads its file', () => {
    const storage = memoryStorage();
    writeFlowWindowRestore(storage, { filename: 'r4.cmflow', handle: 'C:/flows/r4.cmflow', format: 'cmflow', dirty: false });
    expect(flowWindowRestorePlan(readFlowWindowRestore(storage))).toEqual({
      kind: 'path',
      filename: 'r4.cmflow',
      path: 'C:/flows/r4.cmflow',
    });
  });

  it('nothing to restore: no record, a never-saved Flow without content, or junk', () => {
    expect(flowWindowRestorePlan(readFlowWindowRestore(memoryStorage()))).toBeNull();
    const s = memoryStorage();
    writeFlowWindowRestore(s, { filename: 'ld.cmflow', handle: null, format: 'cmflow', dirty: false });
    expect(flowWindowRestorePlan(readFlowWindowRestore(s))).toBeNull();
    s.map.set(FLOW_WINDOW_RESTORE_KEY, '{not json');
    expect(readFlowWindowRestore(s)).toBeNull();
    s.map.set(FLOW_WINDOW_RESTORE_KEY, JSON.stringify({ handle: 'x' }));
    expect(readFlowWindowRestore(s)).toBeNull();
    clearFlowWindowRestore(s);
    expect(s.map.has(FLOW_WINDOW_RESTORE_KEY)).toBe(false);
  });

  it('over quota, keeps at least the file record', () => {
    const storage = memoryStorage({ failWhenOver: 200 });
    writeFlowWindowRestore(storage, {
      filename: 'big.cmflow',
      handle: 'C:/flows/big.cmflow',
      format: 'cmflow',
      dirty: true,
      bytesB64: 'A'.repeat(5000),
    });
    const rec = readFlowWindowRestore(storage);
    expect(rec?.bytesB64).toBeUndefined();
    expect(rec?.handle).toBe('C:/flows/big.cmflow');
  });

  it('base64 survives every byte value and large input', () => {
    const bytes = new Uint8Array(70000);
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = i % 256;
    expect(base64ToBytes(bytesToBase64(bytes))).toEqual(bytes);
    expect(base64ToBytes('%%%')).toBeNull();
  });
});

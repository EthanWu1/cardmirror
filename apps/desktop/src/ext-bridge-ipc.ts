/**
 * Wires the browser-extension bridge (ext-bridge.ts) into the app.
 *
 * The renderer turns the bridge on and off (Settings > Browser extension)
 * through `host:ext-bridge-configure`; it stays off until then. Cards that
 * arrive wait here until a window takes them (`host:ext-bridge-take`, one
 * window only), after a nudge on `ext-bridge:incoming`. A duplicate check
 * asks every window (`ext-bridge:dup-query`) and takes the first "yes".
 *
 * The pairing (the signing key and the extension origin) is kept in
 * userData/ext-bridge.json, readable by this user only.
 */

import { app, BrowserWindow, ipcMain, shell } from 'electron';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  ExtBridge,
  queueWithCaps,
  validatePreviewAnswer,
  type BridgeStatus,
  type CardsPayload,
  type DuplicateAnswer,
  type DuplicateQuery,
  type PreviewAnswer,
  type PreviewQuery,
  type StoredPairing,
} from './ext-bridge.js';

const MAX_PENDING = 200;
/** A preview may look the DOI up (as filing does): allow a few seconds. */
const PREVIEW_TIMEOUT_MS = 6000;
/** Cards waiting for a window, in all: about ten full-size payloads. */
const MAX_PENDING_BYTES = 20 * 1024 * 1024;
const DUP_TIMEOUT_MS = 1500;

let bridge: ExtBridge | null = null;
const pending: CardsPayload[] = [];
let nextQuery = 1;
const queries = new Map<number, { answers: number; expected: number; done: (a: DuplicateAnswer) => void }>();

function pairingFile(): string {
  return path.join(app.getPath('userData'), 'ext-bridge.json');
}

function loadPairing(): StoredPairing | null {
  try {
    const raw = JSON.parse(fs.readFileSync(pairingFile(), 'utf8')) as Partial<StoredPairing>;
    if (
      typeof raw.proofKey === 'string' &&
      /^[A-Za-z0-9_-]{43}$/.test(raw.proofKey) &&
      typeof raw.origin === 'string' &&
      typeof raw.pairedAt === 'number'
    ) {
      return { proofKey: raw.proofKey, origin: raw.origin, pairedAt: raw.pairedAt };
    }
  } catch {
    /* none yet */
  }
  return null;
}

function savePairing(p: StoredPairing | null): void {
  try {
    if (p) fs.writeFileSync(pairingFile(), JSON.stringify(p), { encoding: 'utf8', mode: 0o600 });
    else fs.rmSync(pairingFile(), { force: true });
  } catch {
    /* best effort: the pairing then lasts this session only */
  }
}

function liveWindows(): BrowserWindow[] {
  return BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed());
}

function broadcast(channel: string, payload?: unknown): void {
  for (const w of liveWindows()) {
    try {
      w.webContents.send(channel, payload);
    } catch {
      /* window going away */
    }
  }
}

function nudge(): void {
  const focused = BrowserWindow.getFocusedWindow();
  const first = focused && !focused.isDestroyed() ? focused : liveWindows()[0];
  try {
    first?.webContents.send('ext-bridge:incoming');
  } catch {
    /* ignore */
  }
  // Nobody took them (the focused window is a popout): ask every window.
  setTimeout(() => {
    if (pending.length > 0) broadcast('ext-bridge:incoming');
  }, 1500);
}

function deliver(p: CardsPayload): void {
  queueWithCaps(pending, p, MAX_PENDING, MAX_PENDING_BYTES);
  nudge();
}

function duplicateCheck(q: DuplicateQuery): Promise<DuplicateAnswer> {
  const wins = liveWindows();
  if (wins.length === 0) return Promise.resolve({ duplicate: false, where: '' });
  return new Promise((resolve) => {
    const id = nextQuery++;
    let settled = false;
    const done = (a: DuplicateAnswer): void => {
      if (settled) return;
      settled = true;
      queries.delete(id);
      clearTimeout(timer);
      resolve(a);
    };
    const timer = setTimeout(() => done({ duplicate: false, where: '' }), DUP_TIMEOUT_MS);
    queries.set(id, { answers: 0, expected: wins.length, done });
    for (const w of wins) {
      try {
        w.webContents.send('ext-bridge:dup-query', { id, url: q.url, doi: q.doi });
      } catch {
        const e = queries.get(id);
        if (e) e.expected--;
      }
    }
  });
}

let nextPreview = 1;
const previews = new Map<number, (a: PreviewAnswer | null) => void>();

/** Ask one window (the focused one, else the first) to build the preview:
 *  the cite in the user's style and the body's paragraphs. Nothing is
 *  filed. Null after PREVIEW_TIMEOUT_MS or with no window. */
function preview(q: PreviewQuery): Promise<PreviewAnswer | null> {
  const focused = BrowserWindow.getFocusedWindow();
  const win = focused && !focused.isDestroyed() ? focused : liveWindows()[0];
  if (!win) return Promise.resolve(null);
  return new Promise((resolve) => {
    const id = nextPreview++;
    const timer = setTimeout(() => done(null), PREVIEW_TIMEOUT_MS);
    const done = (a: PreviewAnswer | null): void => {
      if (!previews.has(id)) return;
      previews.delete(id);
      clearTimeout(timer);
      resolve(a);
    };
    previews.set(id, done);
    try {
      win.webContents.send('ext-bridge:preview-query', { id, page: q.page, text: q.text });
    } catch {
      done(null);
    }
  });
}

/** Where the built extension lives: shipped as an extra resource, or the
 *  repo's apps/extension/dist when running from source. */
export function extensionFolder(): string {
  return app.isPackaged ? path.join(process.resourcesPath, 'extension') : path.join(__dirname, '..', '..', 'extension', 'dist');
}

function statusOut(): BridgeStatus & { folder: string; folderExists: boolean } {
  const st: BridgeStatus = bridge?.status() ?? { running: false, port: null, paired: false, pairedAt: null, code: null, codeExpiresAt: null, codeDisplay: null };
  const folder = extensionFolder();
  return { ...st, folder, folderExists: fs.existsSync(path.join(folder, 'manifest.json')) };
}

function ensureBridge(): ExtBridge {
  if (!bridge) {
    bridge = new ExtBridge({
      version: app.getVersion(),
      loadPairing,
      savePairing,
      deliver,
      duplicateCheck,
      preview,
      onChange: () => broadcast('ext-bridge:status', statusOut()),
    });
  }
  return bridge;
}

export function registerExtBridgeIpc(): void {
  ipcMain.handle('host:ext-bridge-configure', async (_e, enabled: unknown, libraryPrefix: unknown) => {
    const b = ensureBridge();
    b.setLibraryPrefix(typeof libraryPrefix === 'string' ? libraryPrefix : '');
    if (enabled === true) {
      await b.start();
      // A first-time user needs a code straight away.
      if (!b.status().paired && !b.status().code) b.newCode();
    } else {
      await b.stop();
    }
    return statusOut();
  });
  ipcMain.handle('host:ext-bridge-status', () => statusOut());
  ipcMain.handle('host:ext-bridge-new-code', () => {
    const b = ensureBridge();
    if (b.status().running) b.newCode();
    return statusOut();
  });
  ipcMain.handle('host:ext-bridge-revoke', () => {
    const b = ensureBridge();
    b.revoke();
    if (b.status().running) b.newCode();
    return statusOut();
  });
  ipcMain.handle('host:ext-bridge-take', () => pending.splice(0, pending.length));
  ipcMain.handle('host:ext-bridge-dup-answer', (_e, id: unknown, answer: unknown) => {
    if (typeof id !== 'number') return;
    const q = queries.get(id);
    if (!q) return;
    const a = answer as Partial<DuplicateAnswer> | null;
    if (a && a.duplicate === true) {
      q.done({ duplicate: true, where: a.where === 'document' ? 'document' : 'inbox' });
      return;
    }
    q.answers++;
    if (q.answers >= q.expected) q.done({ duplicate: false, where: '' });
  });
  ipcMain.handle('host:ext-bridge-preview-answer', (_e, id: unknown, answer: unknown) => {
    if (typeof id !== 'number') return;
    const done = previews.get(id);
    if (!done) return;
    // The bridge checks the shape and caps again before it answers.
    const v = validatePreviewAnswer(answer);
    done(v.ok ? v.value : null);
  });
  ipcMain.handle('host:ext-bridge-reveal-folder', () => {
    const folder = extensionFolder();
    if (!fs.existsSync(path.join(folder, 'manifest.json'))) return { ok: false, folder };
    shell.showItemInFolder(path.join(folder, 'manifest.json'));
    return { ok: true, folder };
  });
  app.on('before-quit', () => {
    void bridge?.stop();
  });
}

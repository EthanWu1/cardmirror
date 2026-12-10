/**
 * Wires the Verba card library (verba-library-core.ts) into Electron.
 *
 * The database is searched in a utilityProcess (verba-library-service.js),
 * forked on the first request and kept: it holds the one read-only
 * connection, so a cold first query (seconds on a large library) never
 * blocks the browser process or a window. Respawned on the next request
 * if it exits. Nothing here writes to the library.
 *
 * Channels (renderer: src/editor/research/verba-api.ts):
 *   verba:check  (path | null)                      → CheckResult
 *   verba:search (path | null, query, strict, prefix) → search result
 * `null` means "the default": Verba's usual place, when that file exists.
 */

import { app, ipcMain, utilityProcess, type UtilityProcess } from 'electron';
import * as path from 'node:path';

const REQUEST_TIMEOUT_MS = 60_000;
const MAX_PATH = 1024;
const MAX_QUERY = 500;

let svc: UtilityProcess | null = null;
let nextId = 1;
const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();

function failAll(msg: string): void {
  for (const [id, p] of pending) {
    clearTimeout(p.timer);
    p.reject(new Error(msg));
    pending.delete(id);
  }
}

function service(): UtilityProcess {
  // Kept until its `exit` event (pid is undefined both before `spawn` and
  // after exit, so it cannot tell a starting process from a dead one). A
  // request sent in the brief gap before `exit` fails at that event.
  if (svc) return svc;
  const child = utilityProcess.fork(path.join(__dirname, 'verba-library-service.js'), [], {
    serviceName: 'cardmirror-verba-library',
    env: { ...process.env, CM_HOME: app.getPath('home') },
  });
  child.on('message', (msg: unknown) => {
    const m = msg as { id?: unknown; result?: unknown; error?: unknown };
    if (typeof m?.id !== 'number') return;
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    clearTimeout(p.timer);
    if (typeof m.error === 'string') p.reject(new Error(m.error));
    else p.resolve(m.result);
  });
  child.on('exit', () => {
    if (svc === child) svc = null;
    failAll('The card library search stopped. Try again.');
  });
  svc = child;
  return child;
}

function ask(msg: Record<string, unknown>): Promise<unknown> {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('The card library took too long to answer.'));
    }, REQUEST_TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    service().postMessage({ id, ...msg });
  });
}

/** null (default), or an absolute path of sane length. Anything else is refused. */
export function cleanLibraryPath(p: unknown): string | null | undefined {
  if (p === null || p === undefined) return null;
  if (typeof p !== 'string') return undefined;
  const t = p.trim();
  if (t === '') return '';
  if (t.length > MAX_PATH || /[\u0000-\u001f]/.test(t) || !path.isAbsolute(t)) return undefined;
  return t;
}

const refused = { ok: false, reason: 'missing', message: 'That is not a full path to a file.', path: '' };

/** Register the `verba:*` channels (main.ts). */
export function registerVerbaIpc(): void {
  ipcMain.handle('verba:check', async (_e, p: unknown) => {
    const file = cleanLibraryPath(p);
    if (file === undefined) return refused;
    return ask({ op: 'check', path: file });
  });
  ipcMain.handle('verba:search', async (_e, p: unknown, query: unknown, strict: unknown, prefix: unknown) => {
    const file = cleanLibraryPath(p);
    if (file === undefined) return refused;
    if (typeof query !== 'string') return { ok: true, path: '', cards: [], ms: 0 };
    return ask({ op: 'search', path: file, query: query.slice(0, MAX_QUERY), strict: strict !== false, prefix: prefix === true });
  });
  app.on('will-quit', () => {
    failAll('closing');
    svc?.kill();
    svc = null;
  });
}

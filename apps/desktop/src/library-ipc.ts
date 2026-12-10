/**
 * Wires library search (library-service.ts) into Electron.
 *
 *  - The `persist:library` partition carries all library traffic and only
 *    that; its cookies persist so a proxy sign-in survives restarts for as
 *    long as the library allows. Every permission request is refused.
 *  - The library window: an ordinary visible BrowserWindow on that
 *    partition, sandboxed, context isolation on, no preload, no node, and
 *    navigation limited to http(s) (pop-ups load in the same window). The
 *    user signs in there themselves; autofill (saved card only) runs in an
 *    isolated world of the top frame on the pinned sign-in hosts.
 *  - Background search requests use Electron's net on the partition with
 *    redirects followed by hand, so every hop is checked (https, the proxy
 *    or the BiblioCommons sign-in host) and the final address is known.
 *    A database marked needsJs is rendered in a hidden window that is
 *    destroyed straight after.
 *  - The card file is userData/library-card.json (encrypted values only).
 */

import { BrowserWindow, app, dialog, ipcMain, net, safeStorage, session, shell, type Session, type WebContents } from 'electron';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  MAX_PAGE_BYTES,
  PROXY_HOST,
  decideOutbound,
  isAllowedHop,
  isLoginUrl,
  isProxiedUrl,
  onLibraryDownload,
  orphanedLibraryWindows,
} from './library-core.js';
import { CardStore } from './library-creds.js';
import { LibraryService, type FetchedPage, type LibraryEnv } from './library-service.js';

export const LIBRARY_PARTITION = 'persist:library';
const FETCH_TIMEOUT_MS = 20_000;
const MAX_HOPS = 8;
const SIGN_IN_TIMEOUT_MS = 30_000;
const RENDER_SETTLE_MS = 1500;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
/** Isolated world for our scripts in library pages (page scripts cannot see it). */
const WORLD_ID = 1207;

let libWin: BrowserWindow | null = null;
let service: LibraryService | null = null;

function librarySession(): Session {
  return session.fromPartition(LIBRARY_PARTITION);
}

function broadcast(): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (w.isDestroyed() || w === libWin) continue;
    try {
      w.webContents.send('library:changed');
    } catch {
      /* closing */
    }
  }
}

/** When a library link last went to the OS browser (rate limit, all windows). */
let lastExternalAt: number | null = null;
const GESTURE_INPUTS = new Set(['mouseDown', 'mouseUp', 'rawKeyDown', 'keyDown', 'gestureTap', 'touchEnd', 'pointerUp']);
/** Hidden windows that render a JS-only results page (destroyed after). */
const renderWins = new Set<BrowserWindow>();

/**
 * Navigation limits and autofill for any window on the partition: the
 * window stays on https proxy / sign-in hosts (isAllowedHop). Anything else
 * is dropped, except that the VISIBLE window may hand an https link to the
 * OS browser right after the user clicked or typed (decideOutbound); hidden
 * windows and redirects never open anything outside.
 */
function guardContents(wc: WebContents, svc: () => LibraryService, isHidden: () => boolean): void {
  let lastGestureAt: number | null = null;
  wc.on('input-event', (_e, input) => {
    if (GESTURE_INPUTS.has(input.type)) lastGestureAt = Date.now();
  });
  const leave = (url: string, via: 'navigate' | 'open' | 'redirect'): 'stay' | 'external' | 'deny' => {
    const now = Date.now();
    const d = decideOutbound({ url, via, hidden: wc.isDestroyed() || isHidden(), lastGestureAt, lastExternalAt, now });
    if (d === 'external') {
      lastExternalAt = now;
      lastGestureAt = null; // one gesture, one link
      void shell.openExternal(url).catch(() => {});
    }
    return d;
  };
  wc.setWindowOpenHandler(({ url }) => {
    if (leave(url, 'open') === 'stay') void wc.loadURL(url).catch(() => {});
    return { action: 'deny' };
  });
  wc.on('will-navigate', (e, url) => {
    if (leave(url, 'navigate') !== 'stay') e.preventDefault();
  });
  wc.on('will-redirect', (e, url) => {
    if (leave(url, 'redirect') !== 'stay') e.preventDefault();
  });
  wc.on('will-attach-webview', (e) => e.preventDefault());
  wc.on('did-frame-finish-load', (_e, isMainFrame) => {
    if (!isMainFrame || wc.isDestroyed()) return;
    const s = svc();
    const script = s.onPageLoaded(wc.getURL(), true);
    if (!script) return;
    wc.executeJavaScriptInIsolatedWorld(WORLD_ID, [{ code: script }])
      .then((r: unknown) => s.autofillResult(r))
      .catch(() => s.autofillResult('error'));
  });
}

function windowOptions(show: boolean): Electron.BrowserWindowConstructorOptions {
  return {
    width: 1100,
    height: 820,
    show,
    title: 'HCPL library',
    autoHideMenuBar: true,
    webPreferences: {
      partition: LIBRARY_PARTITION,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      webviewTag: false,
      webSecurity: true,
      spellcheck: false,
    },
  };
}

function libraryWindow(show: boolean): BrowserWindow {
  if (libWin && !libWin.isDestroyed()) {
    if (show && !libWin.isVisible()) libWin.show();
    return libWin;
  }
  const w = new BrowserWindow(windowOptions(show));
  guardContents(w.webContents, () => service!, () => w.isDestroyed() || !w.isVisible());
  w.on('closed', () => {
    if (libWin === w) libWin = null;
    broadcast();
  });
  libWin = w;
  return w;
}

function waitForMainLoad(wc: WebContents, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (ok: boolean): void => {
      clearTimeout(t);
      wc.off('did-finish-load', onLoad);
      wc.off('did-fail-load', onFail);
      resolve(ok);
    };
    const onLoad = (): void => done(true);
    const onFail = (_e: unknown, code: number, _desc: string, _url: string, isMain: boolean): void => {
      // -3 = ERR_ABORTED: an earlier load replaced by ours, not our failure.
      if (isMain && code !== -3) done(false);
    };
    const t = setTimeout(() => done(false), timeoutMs);
    wc.on('did-finish-load', onLoad);
    wc.on('did-fail-load', onFail);
  });
}

async function pageHtml(wc: WebContents): Promise<string> {
  if (wc.isDestroyed()) return '';
  const html: unknown = await wc.executeJavaScriptInIsolatedWorld(WORLD_ID, [{ code: 'document.documentElement ? document.documentElement.outerHTML : ""' }]);
  return typeof html === 'string' ? html.slice(0, MAX_PAGE_BYTES) : '';
}

/** One GET in the library session; each redirect hop is vetted. */
function fetchPage(startUrl: string): Promise<FetchedPage> {
  return new Promise((resolve, reject) => {
    if (!isAllowedHop(startUrl)) {
      reject(new Error('not a library address'));
      return;
    }
    let current = startUrl;
    let hops = 0;
    const req = net.request({
      url: startUrl,
      method: 'GET',
      session: librarySession(),
      useSessionCookies: true,
      redirect: 'manual',
      cache: 'no-cache',
    });
    req.setHeader('User-Agent', USER_AGENT);
    req.setHeader('Accept', 'text/html,application/xhtml+xml');
    const timer = setTimeout(() => {
      req.abort();
      reject(new Error('timed out'));
    }, FETCH_TIMEOUT_MS);
    const fail = (msg: string): void => {
      clearTimeout(timer);
      req.abort();
      reject(new Error(msg));
    };
    req.on('redirect', (_status, _method, redirectUrl) => {
      let next: string;
      try {
        next = new URL(redirectUrl, current).toString();
      } catch {
        fail('bad redirect');
        return;
      }
      hops++;
      if (hops > MAX_HOPS) return fail('too many redirects');
      if (!isAllowedHop(next)) {
        // Off the proxy (e.g. the vendor's own host): stop rather than leak.
        if (isLoginUrl(next)) return fail('sign-in host changed');
        return fail(`redirected away from the library (${new URL(next).hostname})`);
      }
      current = next;
      req.followRedirect();
    });
    req.on('response', (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > MAX_PAGE_BYTES) {
          fail('page too large');
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => {
        clearTimeout(timer);
        resolve({ status: res.statusCode, finalUrl: current, html: Buffer.concat(chunks).toString('utf8') });
      });
      res.on('error', () => fail('read failed'));
    });
    req.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    req.end();
  });
}

/** A JS-only results page: render it hidden, read it, destroy the window. */
async function renderPage(url: string): Promise<FetchedPage> {
  if (!isAllowedHop(url)) throw new Error('not a library address');
  const w = new BrowserWindow(windowOptions(false));
  renderWins.add(w);
  w.on('closed', () => renderWins.delete(w));
  try {
    guardContents(w.webContents, () => service!, () => true);
    const loaded = waitForMainLoad(w.webContents, FETCH_TIMEOUT_MS);
    void w.loadURL(url, { userAgent: USER_AGENT }).catch(() => {});
    if (!(await loaded)) throw new Error('did not load');
    await new Promise((r) => setTimeout(r, RENDER_SETTLE_MS));
    if (w.isDestroyed()) throw new Error('closed');
    const finalUrl = w.webContents.getURL();
    if (!isAllowedHop(finalUrl)) throw new Error('left the library');
    return { status: 200, finalUrl, html: await pageHtml(w.webContents) };
  } finally {
    if (!w.isDestroyed()) w.destroy();
  }
}

function destroyLibraryWindows(): void {
  for (const w of renderWins) if (!w.isDestroyed()) w.destroy();
  renderWins.clear();
  if (libWin && !libWin.isDestroyed()) libWin.destroy();
  libWin = null;
}

/** Is `w` one of the library windows (visible or hidden)? */
export function isLibraryWindow(w: BrowserWindow): boolean {
  return w === libWin || renderWins.has(w);
}

/** Called when a document window closes: once none is left, the library
 *  windows go too, so they never keep the app from quitting. `isAuxiliary`
 *  names other non-document windows (the timer pop-out). */
export function closeLibraryWindowsIfOrphaned(isAuxiliary: (w: BrowserWindow) => boolean): void {
  const all = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed());
  for (const w of orphanedLibraryWindows(all, isLibraryWindow, isAuxiliary)) w.destroy();
  if (libWin?.isDestroyed()) libWin = null;
}

function cardFile(): string {
  return path.join(app.getPath('userData'), 'library-card.json');
}

function makeEnv(): LibraryEnv {
  return {
    fetchPage,
    renderPage,
    async hasProxyCookies() {
      const all = await librarySession().cookies.get({});
      return all.some((c) => {
        const d = (c.domain ?? '').replace(/^\./, '').toLowerCase();
        return d === PROXY_HOST || d.endsWith(`.${PROXY_HOST}`);
      });
    },
    async clearStorage() {
      destroyLibraryWindows();
      const ses = librarySession();
      await ses.clearStorageData();
      await ses.clearAuthCache();
      await ses.clearCache();
    },
    showWindow(url) {
      const w = libraryWindow(true);
      if (url) void w.loadURL(url, { userAgent: USER_AGENT }).catch(() => {});
      else if (!w.webContents.getURL()) void w.loadURL(`https://${PROXY_HOST}/login`).catch(() => {});
      w.show();
      w.focus();
    },
    async readWindowPage(url) {
      if (url === null) {
        if (!libWin || libWin.isDestroyed() || !libWin.webContents.getURL()) return null;
        return { url: libWin.webContents.getURL(), html: await pageHtml(libWin.webContents) };
      }
      const w = libraryWindow(true);
      const loaded = waitForMainLoad(w.webContents, FETCH_TIMEOUT_MS);
      void w.loadURL(url, { userAgent: USER_AGENT }).catch(() => {});
      w.show();
      if (!(await loaded)) return null;
      await new Promise((r) => setTimeout(r, RENDER_SETTLE_MS));
      if (w.isDestroyed()) return null;
      return { url: w.webContents.getURL(), html: await pageHtml(w.webContents) };
    },
    signInHidden(startUrl) {
      const w = libraryWindow(false);
      return new Promise<boolean>((resolve) => {
        const wc = w.webContents;
        let sawLogin = 0;
        const finish = (ok: boolean): void => {
          clearTimeout(t);
          if (!wc.isDestroyed()) wc.off('did-finish-load', onLoad);
          // Signed in: the cookies are in the session; the hidden window is done.
          // Not signed in: it stays, and the service shows it to the user.
          if (ok && libWin === w && !w.isDestroyed() && !w.isVisible()) {
            w.destroy();
            libWin = null;
          }
          resolve(ok);
        };
        const onLoad = (): void => {
          const u = wc.getURL();
          if (isProxiedUrl(u) && !isLoginUrl(u)) finish(true);
          else if (isLoginUrl(u) && ++sawLogin > 1) finish(false); // back on the form after submitting
        };
        const t = setTimeout(() => finish(false), SIGN_IN_TIMEOUT_MS);
        wc.on('did-finish-load', onLoad);
        void w.loadURL(startUrl, { userAgent: USER_AGENT }).catch(() => finish(false));
      });
    },
    notify: broadcast,
    creds: new CardStore(safeStorage, {
      read: () => {
        try {
          return fs.readFileSync(cardFile(), 'utf8');
        } catch {
          return null;
        }
      },
      write: (data) => fs.writeFileSync(cardFile(), data, { encoding: 'utf8', mode: 0o600 }),
      remove: () => fs.rmSync(cardFile(), { force: true }),
    }),
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}

/** Register the `library:*` channels (main.ts, not in Lite). */
export function registerLibraryIpc(): void {
  const svc = new LibraryService(makeEnv());
  service = svc;
  // Sessions exist only once the app is ready; handlers are registered now.
  void app.whenReady().then(() => {
    const ses = librarySession();
    ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
    ses.setPermissionCheckHandler(() => false);
    // No downloads from library pages for now: hidden windows silently, the
    // visible window with one line to the user.
    ses.on('will-download', (e, _item, wc) => {
      const fromVisible = !!libWin && !libWin.isDestroyed() && wc === libWin.webContents && libWin.isVisible();
      onLibraryDownload(e, fromVisible, (msg) => {
        if (libWin && !libWin.isDestroyed()) {
          void dialog.showMessageBox(libWin, { type: 'info', message: msg, buttons: ['OK'] }).catch(() => {});
        }
      });
    });
  });
  for (const [channel, fn] of Object.entries(svc.handlers())) {
    ipcMain.handle(channel, (event, ...args: unknown[]) => {
      // Only app windows: never a page on the library session.
      if (event.sender.session === librarySession()) throw new Error('not allowed');
      return fn(...args);
    });
  }
}

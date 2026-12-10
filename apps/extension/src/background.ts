/**
 * Cut to CardMirror: the context-menu item and the keyboard shortcut open
 * the side panel and read the selection into it; the toolbar button opens
 * the panel too. Reads the page only when the user cuts (activeTab); sends
 * nothing itself: the panel previews, edits and sends.
 */

import { selectionFromText, type Collected } from './collect.js';
import type { PendingCut } from './panel-logic.js';

const MENU_ID = 'cut-to-cardmirror';

chrome.runtime.onInstalled.addListener(() => {
  void chrome.contextMenus.removeAll().then(() => {
    chrome.contextMenus.create({ id: MENU_ID, title: 'Cut to CardMirror', contexts: ['selection'] });
  });
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
});

/** Read the selection and page metadata from the tab. Falls back to the
 *  context menu's selection text where scripts cannot run (Chrome's PDF
 *  viewer): paragraph breaks and context are then not available. */
export async function collectFrom(tab: chrome.tabs.Tab, fallbackText?: string): Promise<Collected | null> {
  if (tab.id === undefined) return null;
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => (globalThis as unknown as { __cardmirrorCollect?: () => unknown }).__cardmirrorCollect?.(),
    });
    const c = res?.result as Collected | undefined;
    if (c && (c.selection || !fallbackText)) return c;
  } catch {
    /* a page scripts cannot run in */
  }
  const url = tab.url ?? '';
  if (!fallbackText || !/^https?:\/\//i.test(url)) return null;
  const isPdf = /\.pdf(?:$|[?#])/i.test(url);
  return {
    page: { url, canonicalUrl: '', title: (tab.title ?? '').slice(0, 1000), meta: [], jsonLd: [], pageNumber: '', isPdf, bylines: [], authorBio: [] },
    selection: selectionFromText(fallbackText),
  };
}

const newId = (): string => `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

/** Read the cut into the panel (storage.session "cut"; the panel listens). */
async function cutInto(tab: chrome.tabs.Tab | undefined, fallbackText?: string): Promise<PendingCut> {
  const id = newId();
  let cut: PendingCut;
  if (!tab) cut = { id, at: Date.now(), error: 'No page to cut from.' };
  else {
    const c = await collectFrom(tab, fallbackText);
    if (!c) cut = { id, at: Date.now(), error: 'This page can’t be read. Select text on a web page, then cut.' };
    else if (!c.page.url) cut = { id, at: Date.now(), error: 'Only web pages (http or https) can be cut.' };
    else if (!c.selection) cut = { id, at: Date.now(), error: 'Select some text on the page first.' };
    else cut = { id, at: Date.now(), collected: c };
  }
  await chrome.storage.session.set({ cut });
  return cut;
}

/** Open the panel at once: sidePanel.open must run inside the user's
 *  gesture, before anything is awaited. */
function openPanel(tab: chrome.tabs.Tab | undefined): void {
  const target = tab?.id !== undefined ? { tabId: tab.id } : tab?.windowId !== undefined ? { windowId: tab.windowId } : null;
  if (target) void chrome.sidePanel.open(target).catch(() => {});
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== MENU_ID) return;
  openPanel(tab);
  void cutInto(tab, info.selectionText);
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== 'cut-selection') return;
  openPanel(tab);
  const go = async (): Promise<chrome.tabs.Tab | undefined> => tab ?? (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  void go().then((t) => cutInto(t));
});

/** The page tab beside the panel: the active tab of the last focused
 *  browser window (the panel itself is not a tab). */
async function pageTab(): Promise<chrome.tabs.Tab | undefined> {
  try {
    const w = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
    if (w.id !== undefined) return (await chrome.tabs.query({ active: true, windowId: w.id }))[0];
  } catch {
    /* fall through */
  }
  return (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  const type = msg && typeof msg === 'object' ? (msg as { type?: string }).type : '';
  const run = async (): Promise<unknown> => {
    // The panel's "Cut selection" button.
    if (type === 'cut') return cutInto(await pageTab());
    if (type === 'page-tab') {
      const t = await pageTab();
      return { id: t?.id, url: t?.url ?? '' };
    }
    return { ok: false, message: 'Unknown request.' };
  };
  void run().then(reply, (e: unknown) => reply({ ok: false, message: e instanceof Error ? e.message : String(e) }));
  return true;
});

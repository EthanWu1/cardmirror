/**
 * Cut to CardMirror: the context-menu item, the keyboard shortcut, and the
 * work the popup asks for. Reads the page only when the user cuts
 * (activeTab), sends only to CardMirror on 127.0.0.1.
 */

import type { Collected, CollectedSelection } from './collect.js';
import { sendCards } from './bridge-client.js';

const MENU_ID = 'cut-to-cardmirror';

interface Batch {
  url: string;
  collected: Collected;
  selections: CollectedSelection[];
}

chrome.runtime.onInstalled.addListener(() => {
  void chrome.contextMenus.removeAll().then(() => {
    chrome.contextMenus.create({ id: MENU_ID, title: 'Cut to CardMirror', contexts: ['selection'] });
  });
});

async function flash(tabId: number | undefined, ok: boolean, title: string): Promise<void> {
  const opts = tabId !== undefined ? { tabId } : {};
  await chrome.action.setBadgeBackgroundColor({ color: ok ? '#2e7d32' : '#b3261e', ...opts });
  await chrome.action.setBadgeText({ text: ok ? 'OK' : '!', ...opts });
  await chrome.action.setTitle({ title: `Cut to CardMirror: ${title}`, ...opts });
  setTimeout(() => void chrome.action.setBadgeText({ text: '', ...opts }), 4000);
}

/** Read the selection and page metadata from the tab. Falls back to the
 *  context menu's selection text where scripts cannot run (Chrome's PDF
 *  viewer): paragraph breaks and context are then not available. */
async function collectFrom(tab: chrome.tabs.Tab, fallbackText?: string): Promise<Collected | null> {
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
    page: { url, canonicalUrl: '', title: (tab.title ?? '').slice(0, 1000), meta: [], jsonLd: [], pageNumber: '', isPdf },
    selection: { text: fallbackText.slice(0, 100_000), before: [], after: [] },
  };
}

async function settingsFor(url: string): Promise<{ target: 'inbox' | 'document'; batchMode: boolean; pageNumber: string }> {
  const local = await chrome.storage.local.get(['target', 'batchMode']);
  const key = `page:${url}`;
  const session = await chrome.storage.session.get([key]);
  return {
    target: local['target'] === 'document' ? 'document' : 'inbox',
    batchMode: local['batchMode'] === true,
    pageNumber: typeof session[key] === 'string' ? session[key] : '',
  };
}

async function getBatch(): Promise<Batch | null> {
  const s = await chrome.storage.session.get(['batch']);
  return (s['batch'] as Batch | undefined) ?? null;
}

async function addToBatch(c: Collected): Promise<{ count: number; restarted: boolean }> {
  const b = await getBatch();
  const sel = c.selection!;
  if (b && b.url === c.page.url) {
    b.selections.push(sel);
    await chrome.storage.session.set({ batch: b });
    return { count: b.selections.length, restarted: false };
  }
  await chrome.storage.session.set({ batch: { url: c.page.url, collected: c, selections: [sel] } });
  return { count: 1, restarted: !!b };
}

async function sendBatch(): Promise<{ ok: boolean; message: string }> {
  const b = await getBatch();
  if (!b || b.selections.length === 0) return { ok: false, message: 'The list is empty.' };
  const s = await settingsFor(b.url);
  const r = await sendCards(b.collected, b.selections, { target: s.target, pageNumber: s.pageNumber });
  if (r.ok) await chrome.storage.session.remove('batch');
  return r;
}

/** One cut: send it, or add it to the list in batch mode. */
async function cut(tab: chrome.tabs.Tab | undefined, fallbackText?: string, forceSend = false): Promise<{ ok: boolean; message: string }> {
  if (!tab) return { ok: false, message: 'No page.' };
  const c = await collectFrom(tab, fallbackText);
  if (!c) return { ok: false, message: 'This page cannot be read. Select text on a web page first.' };
  if (!c.selection) return { ok: false, message: 'Select some text first.' };
  if (!c.page.url) return { ok: false, message: 'Only web pages (http or https) can be cut.' };
  const s = await settingsFor(c.page.url);
  if (s.batchMode && !forceSend) {
    const r = await addToBatch(c);
    return { ok: true, message: `${r.restarted ? 'New page, new list. ' : ''}Added (${r.count} in the list).` };
  }
  return sendCards(c, [c.selection], { target: s.target, pageNumber: s.pageNumber });
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== MENU_ID) return;
  void cut(tab, info.selectionText).then((r) => flash(tab?.id, r.ok, r.message));
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== 'cut-selection') return;
  const go = async (): Promise<chrome.tabs.Tab | undefined> => tab ?? (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  void go().then((t) => cut(t).then((r) => flash(t?.id, r.ok, r.message)));
});

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  const type = msg && typeof msg === 'object' ? (msg as { type?: string }).type : '';
  const run = async (): Promise<unknown> => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (type === 'cut') return cut(tab, undefined, true);
    if (type === 'batch-add') {
      const c = tab ? await collectFrom(tab) : null;
      if (!c?.selection || !c.page.url) return { ok: false, message: 'Select some text on the page first.' };
      const r = await addToBatch(c);
      return { ok: true, message: `${r.restarted ? 'New page, new list. ' : ''}Added (${r.count} in the list).` };
    }
    if (type === 'batch-send') return sendBatch();
    if (type === 'batch-clear') {
      await chrome.storage.session.remove('batch');
      return { ok: true, message: 'List cleared.' };
    }
    if (type === 'batch-count') {
      const b = await getBatch();
      return { count: b?.selections.length ?? 0, url: b?.url ?? '' };
    }
    return { ok: false, message: 'Unknown request.' };
  };
  void run().then(reply, (e: unknown) => reply({ ok: false, message: e instanceof Error ? e.message : String(e) }));
  return true;
});

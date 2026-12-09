/* The toolbar popup: pairing status and pairing, where cards go, a page
   number, batch mode, cut now, the duplicate warning, and "Open through
   library". */
import { duplicateCheck, findBridge, loadStored, pair } from './bridge-client.js';
import { LIBRARY_PREFIX_KEY, libraryUrl, validLibraryPrefix } from './library.js';
import { pageFromUrl } from './collect.js';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const status = $<HTMLDivElement>('status');
const pairSection = $<HTMLElement>('pairSection');
const codeIn = $<HTMLInputElement>('code');
const pairBtn = $<HTMLButtonElement>('pairBtn');
const dupWarn = $<HTMLElement>('dupWarn');
const target = $<HTMLSelectElement>('target');
const pageIn = $<HTMLInputElement>('page');
const pageNote = $<HTMLDivElement>('pageNote');
const batchMode = $<HTMLInputElement>('batchMode');
const batchBox = $<HTMLDivElement>('batchBox');
const batchNote = $<HTMLDivElement>('batchNote');
const cutBox = $<HTMLElement>('cutBox');
const cutBtn = $<HTMLButtonElement>('cutBtn');
const libPrefix = $<HTMLInputElement>('libPrefix');
const libOpen = $<HTMLButtonElement>('libOpen');
const libNote = $<HTMLDivElement>('libNote');
const msg = $<HTMLDivElement>('msg');

let tab: chrome.tabs.Tab | undefined;

function say(text: string, ok: boolean): void {
  msg.textContent = text;
  msg.className = `msg ${ok ? 'ok' : 'err'}`;
}

async function ask(type: string): Promise<{ ok?: boolean; message?: string; count?: number; url?: string }> {
  return (await chrome.runtime.sendMessage({ type })) ?? {};
}

async function refreshStatus(): Promise<void> {
  const st = await findBridge(await loadStored());
  pairSection.hidden = st.kind !== 'unpaired';
  if (st.kind === 'paired') {
    status.textContent = `Connected to CardMirror ${st.version} (port ${st.port}).`;
    status.className = 'status ok';
    const url = tab?.url ?? '';
    if (/^https?:\/\//i.test(url)) {
      const where = await duplicateCheck(url);
      dupWarn.hidden = !where;
      dupWarn.textContent = where === 'document' ? 'You already have a card from this page in an open document.' : where === 'inbox' ? 'A card from this page is already waiting in the Research inbox.' : '';
    }
  } else if (st.kind === 'unpaired') {
    status.textContent = 'CardMirror is running but this browser is not paired yet.';
    status.className = 'status';
    codeIn.focus();
  } else {
    status.textContent = 'CardMirror is not running, or Settings > General > Browser extension is off.';
    status.className = 'status err';
  }
}

async function refreshBatch(): Promise<void> {
  batchBox.hidden = !batchMode.checked;
  cutBox.hidden = batchMode.checked;
  const r = await ask('batch-count');
  const n = r.count ?? 0;
  const other = n > 0 && r.url && tab?.url && r.url !== tab.url;
  batchNote.textContent = batchMode.checked || n > 0 ? `${n} in the list${other ? ' (from another page; adding here starts a new list)' : ''}.` : '';
}

async function init(): Promise<void> {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const local = await chrome.storage.local.get(['target', 'batchMode', LIBRARY_PREFIX_KEY]);
  target.value = local['target'] === 'document' ? 'document' : 'inbox';
  batchMode.checked = local['batchMode'] === true;
  libPrefix.value = typeof local[LIBRARY_PREFIX_KEY] === 'string' ? local[LIBRARY_PREFIX_KEY] : '';
  const url = tab?.url ?? '';
  const key = `page:${url}`;
  const session = await chrome.storage.session.get([key]);
  pageIn.value = typeof session[key] === 'string' ? session[key] : pageFromUrl(url);
  if (/\.pdf(?:$|[?#])/i.test(url)) {
    pageNote.textContent = 'PDF: the viewer does not reliably report the page, so type it here. Right-click cuts from a PDF keep the text but not its paragraph breaks.';
  }
  void refreshStatus();
  void refreshBatch();
}

pairBtn.addEventListener('click', async () => {
  const code = codeIn.value.replace(/\s+/g, '');
  if (!/^\d{6}$/.test(code)) {
    say('Type the six digits shown in CardMirror.', false);
    return;
  }
  const st = await findBridge(await loadStored());
  if (st.kind === 'offline') {
    say('CardMirror is not reachable.', false);
    return;
  }
  const r = await pair(st.port, code);
  say(r === 'ok' ? 'Paired.' : r === 'bad-code' ? 'That code is wrong or expired. Get a new one in CardMirror.' : 'Pairing failed.', r === 'ok');
  if (r === 'ok') codeIn.value = '';
  void refreshStatus();
});
codeIn.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') pairBtn.click();
});

target.addEventListener('change', () => void chrome.storage.local.set({ target: target.value }));
pageIn.addEventListener('input', () => {
  const v = pageIn.value.replace(/[^\w .,–-]/g, '').slice(0, 20);
  if (v !== pageIn.value) pageIn.value = v;
  void chrome.storage.session.set({ [`page:${tab?.url ?? ''}`]: v });
});
batchMode.addEventListener('change', () => {
  void chrome.storage.local.set({ batchMode: batchMode.checked }).then(refreshBatch);
});

const run = async (btn: HTMLButtonElement, type: string): Promise<void> => {
  btn.disabled = true;
  try {
    const r = await ask(type);
    say(r.message ?? '', !!r.ok);
  } finally {
    btn.disabled = false;
    void refreshBatch();
  }
};
cutBtn.addEventListener('click', () => void run(cutBtn, 'cut'));
$<HTMLButtonElement>('batchAdd').addEventListener('click', (e) => void run(e.currentTarget as HTMLButtonElement, 'batch-add'));
$<HTMLButtonElement>('batchSend').addEventListener('click', (e) => void run(e.currentTarget as HTMLButtonElement, 'batch-send'));
$<HTMLButtonElement>('batchClear').addEventListener('click', (e) => void run(e.currentTarget as HTMLButtonElement, 'batch-clear'));

libPrefix.addEventListener('change', () => {
  const v = libPrefix.value.trim();
  if (v && !validLibraryPrefix(v)) {
    libNote.textContent = 'The sign-in link must start with https:// or http://.';
    return;
  }
  libNote.textContent = '';
  void chrome.storage.local.set({ [LIBRARY_PREFIX_KEY]: v });
});
libOpen.addEventListener('click', async () => {
  const prefix = libPrefix.value.trim();
  if (!validLibraryPrefix(prefix)) {
    libNote.textContent = 'Add your library’s sign-in link first (ask your library for its proxy link).';
    return;
  }
  await chrome.storage.local.set({ [LIBRARY_PREFIX_KEY]: prefix });
  const next = tab?.url ? libraryUrl(prefix, tab.url) : null;
  if (!next || tab?.id === undefined) {
    libNote.textContent = 'This tab is not a web page, or it is already opened through the library.';
    return;
  }
  await chrome.tabs.update(tab.id, { url: next });
  window.close();
});

void init();

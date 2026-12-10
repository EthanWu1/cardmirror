/* The side panel: the card preview (tag, the app's cite, the cleaned
   body), the clean-up toggles with what was removed, Send to, batch, and
   a small Settings view (pairing, library sign-in). */
import { duplicateCheck, findBridge, loadStored, pair, PAIR_MESSAGES, previewCard, sendCards, type BridgeState } from './bridge-client.js';
import { addMessage, CardQueue, type QueuedCard } from './batch.js';
import { LIBRARY_PREFIX_KEY, libraryUrl, validLibraryPrefix } from './library.js';
import {
  bodyFromEditor,
  draftBody,
  draftCountLine,
  newDraft,
  outgoing,
  shownCite,
  toggleRestored,
  withOptions,
  type CardDraft,
  type PendingCut,
} from './panel-logic.js';
import { readBody, renderBody, renderCite, renderReview } from './panel-view.js';
import { DEFAULT_CLEAN_OPTIONS, type CleanOptions } from '../../../src/shared/card-clean.js';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const cardView = $<HTMLElement>('cardView');
const settingsView = $<HTMLElement>('settingsView');
const settingsBtn = $<HTMLButtonElement>('settingsBtn');
const connBtn = $<HTMLButtonElement>('connBtn');
const connText = $<HTMLSpanElement>('connText');
const empty = $<HTMLElement>('empty');
const emptyMsg = $<HTMLElement>('emptyMsg');
const editor = $<HTMLElement>('editor');
const sendBox = $<HTMLElement>('sendBox');
const actionsRow = $<HTMLElement>('actions');
const dupWarn = $<HTMLElement>('dupWarn');
const tagIn = $<HTMLTextAreaElement>('tag');
const citeEl = $<HTMLElement>('cite');
const citeNote = $<HTMLElement>('citeNote');
const bodyEl = $<HTMLElement>('body');
const reviewEl = $<HTMLElement>('review');
const countBtn = $<HTMLButtonElement>('countLine');
const editNote = $<HTMLElement>('editNote');
const optClean = $<HTMLInputElement>('optClean');
const optHeadings = $<HTMLInputElement>('optHeadings');
const optFootnotes = $<HTMLInputElement>('optFootnotes');
const figBtns = Array.from(document.querySelectorAll<HTMLButtonElement>('.seg-btn'));
const target = $<HTMLSelectElement>('target');
const headingIn = $<HTMLInputElement>('heading');
const pageField = $<HTMLElement>('pageField');
const pageIn = $<HTMLInputElement>('page');
const batchMode = $<HTMLInputElement>('batchMode');
const sendBtn = $<HTMLButtonElement>('sendBtn');
const discardBtn = $<HTMLButtonElement>('discardBtn');
const batchBox = $<HTMLElement>('batch');
const batchCount = $<HTMLElement>('batchCount');
const batchList = $<HTMLOListElement>('batchList');
const msg = $<HTMLElement>('msg');
const statusEl = $<HTMLElement>('status');
const pairBox = $<HTMLElement>('pairBox');
const codeIn = $<HTMLInputElement>('code');
const pairBtn = $<HTMLButtonElement>('pairBtn');
const pairMsg = $<HTMLElement>('pairMsg');
const libPrefix = $<HTMLInputElement>('libPrefix');
const libOpen = $<HTMLButtonElement>('libOpen');
const libNote = $<HTMLElement>('libNote');

const queue = new CardQueue(chrome.storage.session);
let draft: CardDraft | null = null;
let reviewing = false;
let lastCutId = '';
let previewSeq = 0;
let bridgeState: BridgeState | null = null;

function say(el: HTMLElement, text: string, ok: boolean | null = null): void {
  el.textContent = text;
  el.dataset['tone'] = ok === null ? '' : ok ? 'ok' : 'err';
}

// ---------------------------------------------------------------- state

async function saveDraft(): Promise<void> {
  await chrome.storage.session.set({ draft });
}

function showView(settings: boolean): void {
  settingsView.hidden = !settings;
  cardView.hidden = settings;
  settingsBtn.setAttribute('aria-pressed', String(settings));
  if (settings) void refreshStatus();
}

// ---------------------------------------------------------------- render

function renderAll(): void {
  const d = draft;
  empty.hidden = !!d;
  editor.hidden = !d;
  syncSendBox();
  if (!d) return;
  if (document.activeElement !== tagIn) tagIn.value = d.tag;
  autoGrow();
  renderCiteArea();
  renderBodyArea();
  const o = d.options;
  optClean.checked = o.enabled;
  for (const el of [optHeadings, optFootnotes]) el.disabled = !o.enabled;
  optHeadings.checked = o.keepHeadings;
  optFootnotes.checked = o.keepFootnotes;
  for (const b of figBtns) {
    b.setAttribute('aria-pressed', String(b.dataset['fig'] === o.figures));
    b.disabled = !o.enabled;
  }
  countBtn.textContent = draftCountLine(d);
  countBtn.disabled = !o.enabled;
  countBtn.setAttribute('aria-pressed', String(reviewing));
  countBtn.title = reviewing ? 'Back to the card' : 'Show what was removed';
  editNote.hidden = d.bodyEdit === null;
  pageField.hidden = !d.page.isPdf && !d.pageNumber;
  if (document.activeElement !== pageIn) pageIn.value = d.pageNumber;
}

function renderCiteArea(): void {
  const d = draft!;
  if (document.activeElement === citeEl) return; // do not move the caret while typing
  const c = shownCite(d);
  renderCite(citeEl, c);
  citeEl.dataset['empty'] = c ? '' : 'true';
}

function renderBodyArea(): void {
  const d = draft!;
  reviewEl.hidden = !reviewing;
  bodyEl.hidden = reviewing;
  if (reviewing) {
    renderReview(reviewEl, d, (id) => {
      draft = toggleRestored(d, id);
      void saveDraft();
      renderAll();
    });
    return;
  }
  if (document.activeElement !== bodyEl) renderBody(bodyEl, draftBody(d));
}

function autoGrow(): void {
  tagIn.style.height = 'auto';
  tagIn.style.height = `${tagIn.scrollHeight}px`;
}

// ---------------------------------------------------------------- the app

async function refreshPreview(): Promise<void> {
  const d = draft;
  if (!d) return;
  const seq = ++previewSeq;
  citeNote.hidden = false;
  say(citeNote, 'Asking CardMirror for the cite…');
  const out = outgoing(d);
  const page = 'page' in out ? out.page : d.page;
  const r = await previewCard(page, draftBody(d) || d.selection.text);
  if (seq !== previewSeq || draft?.cutId !== d.cutId) return;
  if (r.ok) {
    draft = { ...draft, cite: r.cite };
    citeNote.hidden = true;
    void saveDraft();
  } else {
    say(citeNote, `${r.message} The cite is written when the card arrives.`, false);
  }
  renderCiteArea();
}

async function refreshStatus(): Promise<void> {
  const st = await findBridge(await loadStored());
  bridgeState = st;
  const dot = connBtn.querySelector('.dot') as HTMLElement;
  if (st.kind === 'paired') {
    connText.textContent = 'Connected';
    dot.dataset['state'] = 'ok';
    say(statusEl, `Connected to CardMirror ${st.version} on port ${st.port}.`, true);
    if (!libPrefix.value.trim() && st.libraryPrefix && validLibraryPrefix(st.libraryPrefix)) {
      libPrefix.value = st.libraryPrefix;
      void chrome.storage.local.set({ [LIBRARY_PREFIX_KEY]: st.libraryPrefix });
    }
  } else if (st.kind === 'unpaired') {
    connText.textContent = 'Not paired';
    dot.dataset['state'] = 'warn';
    say(statusEl, 'CardMirror is running, but this browser is not paired yet.');
  } else {
    connText.textContent = 'App closed';
    dot.dataset['state'] = 'off';
    say(statusEl, 'CardMirror is not running, or Settings › General › Browser extension is off.', false);
  }
  pairBox.hidden = st.kind !== 'unpaired';
}

async function checkDuplicate(url: string): Promise<void> {
  dupWarn.hidden = true;
  const where = await duplicateCheck(url);
  if (draft?.page.url !== url || !where) return;
  dupWarn.textContent = where === 'document' ? 'You already have a card from this page in an open document.' : 'A card from this page is already waiting in the Research inbox.';
  dupWarn.hidden = false;
}

// ---------------------------------------------------------------- cuts

async function takeCut(cut: PendingCut | undefined): Promise<void> {
  if (!cut || cut.id === lastCutId) return;
  lastCutId = cut.id;
  say(msg, '');
  if (cut.error) {
    if (!draft) say(emptyMsg, cut.error, false);
    else say(msg, cut.error, false);
    return;
  }
  const local = await chrome.storage.local.get(['cleanOptions']);
  const saved = local['cleanOptions'] as Partial<CleanOptions> | undefined;
  const d = newDraft(cut, { ...DEFAULT_CLEAN_OPTIONS, ...(saved ?? {}) });
  if (!d) return;
  draft = d;
  reviewing = false;
  say(emptyMsg, '');
  dupWarn.hidden = true;
  await saveDraft();
  renderAll();
  tagIn.focus();
  void refreshPreview();
  void checkDuplicate(d.page.url);
}

function setOptions(o: Partial<CleanOptions>): void {
  if (!draft) return;
  const hadEdit = draft.bodyEdit !== null;
  draft = withOptions(draft, o);
  void chrome.storage.local.set({ cleanOptions: draft.options });
  void saveDraft();
  renderAll();
  if (hadEdit) say(msg, 'Your body edits were replaced by the clean-up options.', null);
}

/** Send to and Heading show with an open card or a batch (Send all uses
 *  them); the page field and the card's buttons only with a card. */
function syncSendBox(): void {
  sendBox.hidden = !draft && batchBox.hidden;
  actionsRow.hidden = !draft;
  if (!draft) pageField.hidden = true;
}

// ---------------------------------------------------------------- batch

async function renderBatch(): Promise<void> {
  const items = await queue.list();
  batchBox.hidden = items.length === 0 && !batchMode.checked;
  syncSendBox();
  batchCount.textContent = items.length === 1 ? '1 card in the batch' : `${items.length} cards in the batch`;
  (document.getElementById('batchSend') as HTMLButtonElement).disabled = items.length === 0;
  (document.getElementById('batchClear') as HTMLButtonElement).disabled = items.length === 0;
  batchList.replaceChildren(
    ...items.map((it: QueuedCard) => {
      const li = document.createElement('li');
      const text = document.createElement('div');
      text.className = 'batch-text';
      const tag = document.createElement('div');
      tag.className = 'batch-tag';
      tag.textContent = it.card.tag || it.card.text.slice(0, 90);
      const src = document.createElement('div');
      src.className = 'batch-src';
      src.textContent = it.label;
      text.append(tag, src);
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'icon-btn small';
      rm.setAttribute('aria-label', `Remove "${tag.textContent}" from the batch`);
      rm.textContent = '×';
      rm.addEventListener('click', () => void queue.remove(it.id).then(renderBatch));
      li.append(text, rm);
      return li;
    }),
  );
  sendBtn.textContent = batchMode.checked ? 'Add to batch' : 'Send card';
}

// ---------------------------------------------------------------- events

tagIn.addEventListener('input', () => {
  if (!draft) return;
  draft = { ...draft, tag: tagIn.value.replace(/\n/g, ' ') };
  if (tagIn.value.includes('\n')) tagIn.value = draft.tag;
  autoGrow();
  void saveDraft();
});
tagIn.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    citeEl.focus();
  }
});

citeEl.addEventListener('input', () => {
  if (!draft) return;
  draft = { ...draft, citeEdit: citeEl.textContent ?? '' };
  void saveDraft();
});
citeEl.addEventListener('blur', () => {
  if (!draft) return;
  if (draft.citeEdit !== null && !draft.citeEdit.trim()) draft = { ...draft, citeEdit: null };
  renderCiteArea();
});
citeEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    bodyEl.focus();
  }
});

bodyEl.addEventListener('input', () => {
  if (!draft) return;
  draft = { ...draft, bodyEdit: bodyFromEditor(readBody(bodyEl)) };
  editNote.hidden = false;
  void saveDraft();
});
bodyEl.addEventListener('blur', () => renderBodyArea());

countBtn.addEventListener('click', () => {
  if (!draft) return;
  reviewing = !reviewing;
  renderAll();
  if (reviewing) (reviewEl.querySelector('button.rm') as HTMLElement | null)?.focus();
});
optClean.addEventListener('change', () => {
  if (!optClean.checked) reviewing = false;
  setOptions({ enabled: optClean.checked });
});
optHeadings.addEventListener('change', () => setOptions({ keepHeadings: optHeadings.checked }));
optFootnotes.addEventListener('change', () => setOptions({ keepFootnotes: optFootnotes.checked }));
for (const b of figBtns) b.addEventListener('click', () => setOptions({ figures: b.dataset['fig'] === 'include' ? 'include' : 'omit' }));

target.addEventListener('change', () => void chrome.storage.local.set({ target: target.value }));
headingIn.addEventListener('change', () => void chrome.storage.local.set({ heading: headingIn.value.trim() }));
pageIn.addEventListener('input', () => {
  const v = pageIn.value.replace(/[^\w .,–-]/g, '').slice(0, 20);
  if (v !== pageIn.value) pageIn.value = v;
  if (!draft) return;
  draft = { ...draft, pageNumber: v };
  void saveDraft();
});
pageIn.addEventListener('change', () => {
  if (draft && draft.citeEdit === null) void refreshPreview();
});
batchMode.addEventListener('change', () => {
  void chrome.storage.local.set({ batchMode: batchMode.checked }).then(renderBatch);
});

/** The card `cutId` went out: close it, unless a newer cut replaced it
 *  while it was being sent. */
function finishDraft(text: string, cutId: string): void {
  if (draft && draft.cutId !== cutId) {
    say(msg, text, true);
    return;
  }
  draft = null;
  reviewing = false;
  void saveDraft();
  renderAll();
  say(emptyMsg, text, true);
}

sendBtn.addEventListener('click', async () => {
  if (!draft) return;
  // Pick up an edit still being typed into the cite.
  if (document.activeElement === citeEl) draft = { ...draft, citeEdit: citeEl.textContent ?? '' };
  const out = outgoing(draft);
  if ('error' in out) {
    say(msg, out.error, false);
    return;
  }
  const cutId = draft.cutId;
  sendBtn.disabled = true;
  try {
    if (batchMode.checked) {
      const r = addMessage(await queue.add({ id: cutId, page: out.page, card: out.card, label: out.page.title || out.page.url }));
      if (r.ok) finishDraft(r.message, cutId);
      else say(msg, r.message, false);
      await renderBatch();
      return;
    }
    const r = await sendCards([{ page: out.page, cards: [out.card] }], { target: target.value === 'document' ? 'document' : 'inbox', heading: headingIn.value });
    if (r.ok) finishDraft(r.message, cutId);
    else say(msg, r.message, false);
  } catch {
    say(msg, 'Could not send. Is CardMirror still open?', false);
  } finally {
    sendBtn.disabled = false;
  }
});

discardBtn.addEventListener('click', () => {
  draft = null;
  reviewing = false;
  void saveDraft();
  renderAll();
  say(emptyMsg, '');
});

$<HTMLButtonElement>('batchSend').addEventListener('click', async (e) => {
  const btn = e.currentTarget as HTMLButtonElement;
  btn.disabled = true;
  try {
    const r = await queue.send((groups) => sendCards(groups, { target: target.value === 'document' ? 'document' : 'inbox', heading: headingIn.value }));
    say(msg, r.message, r.ok);
  } catch {
    say(msg, 'Could not send the batch. Is CardMirror still open?', false);
  } finally {
    await renderBatch();
  }
});
$<HTMLButtonElement>('batchClear').addEventListener('click', () => void queue.clear().then(renderBatch));

async function cutNow(): Promise<void> {
  say(draft ? msg : emptyMsg, 'Reading the selection…');
  const cut = (await chrome.runtime.sendMessage({ type: 'cut' })) as PendingCut | undefined;
  await takeCut(cut);
}
$<HTMLButtonElement>('cutBtn').addEventListener('click', () => void cutNow());
// With a card open: cut the page's current selection in its place.
$<HTMLButtonElement>('cutAgainBtn').addEventListener('click', () => void cutNow());

settingsBtn.addEventListener('click', () => showView(settingsView.hidden));
connBtn.addEventListener('click', () => showView(true));
$<HTMLButtonElement>('backBtn').addEventListener('click', () => showView(false));

pairBtn.addEventListener('click', async () => {
  pairBtn.disabled = true;
  const r = await pair(codeIn.value);
  pairBtn.disabled = false;
  say(pairMsg, PAIR_MESSAGES[r], r === 'ok');
  if (r === 'ok') codeIn.value = '';
  await refreshStatus();
  if (r === 'ok' && draft && !draft.cite) void refreshPreview();
});
codeIn.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') pairBtn.click();
});

libPrefix.addEventListener('change', () => {
  const v = libPrefix.value.trim();
  if (v && !validLibraryPrefix(v)) {
    say(libNote, 'The sign-in link must start with https:// or http://.', false);
    return;
  }
  say(libNote, '');
  void chrome.storage.local.set({ [LIBRARY_PREFIX_KEY]: v });
});
libOpen.addEventListener('click', async () => {
  const prefix = libPrefix.value.trim();
  if (!validLibraryPrefix(prefix)) {
    say(libNote, 'Add your library’s sign-in link first (ask your library for its proxy link).', false);
    return;
  }
  await chrome.storage.local.set({ [LIBRARY_PREFIX_KEY]: prefix });
  const tab = (await chrome.runtime.sendMessage({ type: 'page-tab' })) as { id?: number; url?: string } | undefined;
  const next = tab?.url ? libraryUrl(prefix, tab.url) : null;
  if (!next || tab?.id === undefined) {
    say(libNote, 'This tab is not a web page, or it is already opened through the library.', false);
    return;
  }
  await chrome.tabs.update(tab.id, { url: next });
  say(libNote, 'Opened through the library.', true);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && changes['cut']) void takeCut(changes['cut'].newValue as PendingCut | undefined);
  if (area === 'session' && changes['queue']) void renderBatch();
});

async function init(): Promise<void> {
  const local = await chrome.storage.local.get(['target', 'batchMode', 'heading', LIBRARY_PREFIX_KEY]);
  target.value = local['target'] === 'document' ? 'document' : 'inbox';
  batchMode.checked = local['batchMode'] === true;
  headingIn.value = typeof local['heading'] === 'string' ? local['heading'] : '';
  libPrefix.value = typeof local[LIBRARY_PREFIX_KEY] === 'string' ? local[LIBRARY_PREFIX_KEY] : '';
  const session = await chrome.storage.session.get(['draft', 'cut']);
  const saved = session['draft'] as CardDraft | null | undefined;
  const cut = session['cut'] as PendingCut | undefined;
  if (saved && saved.selection) {
    draft = saved;
    lastCutId = saved.cutId;
  }
  renderAll();
  void renderBatch();
  await refreshStatus();
  if (cut && cut.id !== lastCutId) await takeCut(cut);
  else if (draft && !draft.cite && bridgeState?.kind === 'paired') void refreshPreview();
}

void init();

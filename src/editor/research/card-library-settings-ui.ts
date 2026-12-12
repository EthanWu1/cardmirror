/**
 * Settings > openCaselist > Card library: the library's sources with their
 * size and status, Download / Update per caselist (with the user's own
 * openCaselist sign-in), Add zip files / Add folder, Pause / Resume,
 * Rebuild, Remove per source, disk usage, and "Show all cards".
 *
 * Remove deletes only CardMirror's own copy under userData/card-library;
 * a folder source is read in place and its files are never touched.
 */

import { settings } from '../settings.js';
import { showToast } from '../toast.js';
import { showConfirm } from '../confirm-dialog.js';
import { isCaselistSignedIn, onCaselistSessionChange } from '../caselist/caselist-session.js';
import { addCardLibrarySources, cardLibraryAvailable, exportCardLibraryPack, getCardLibraryClient, type CardLibraryClient } from '../card-library-client.js';
import { resolveBulkDownload } from '../card-library-download.js';
import {
  CARD_LIBRARY_CASELISTS,
  type CardLibraryExportStatus,
  type CardLibrarySourceInfo,
  type CardLibraryStatus,
} from '../card-library-protocol.js';
import { startCardPackDownload } from '../card-pack-offer.js';
import './card-library.css';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function button(label: string, onClick: () => void, title?: string): HTMLButtonElement {
  const b = el('button', 'pmd-settings-btn', label);
  b.type = 'button';
  if (title) b.title = title;
  b.addEventListener('click', onClick);
  return b;
}

export function formatBytes(n: number): string {
  if (!(n > 0)) return '0 MB';
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.max(0.1, n / 1024 ** 2).toFixed(1)} MB`;
}

/** One line for a source's state. */
export function sourceStatusText(s: CardLibrarySourceInfo): string {
  switch (s.status) {
    case 'downloading': {
      const d = s.download;
      if (d?.waitingMs) return `Waiting to retry (${Math.ceil(d.waitingMs / 1000)} s)…`;
      if (d && d.total > 0) return `Downloading ${Math.floor((100 * d.got) / d.total)}% (${formatBytes(d.got)} of ${formatBytes(d.total)})`;
      return d && d.got > 0 ? `Downloading (${formatBytes(d.got)})` : 'Downloading…';
    }
    case 'copying':
      return s.kind === 'pack' ? 'Copying the pack…' : 'Copying the zip…';
    case 'checking':
      return 'Checking the pack…';
    case 'queued':
      return s.filesDone > 0 ? `Waiting (${s.filesDone.toLocaleString()} of ${s.files.toLocaleString()} files read)` : 'Waiting to be read';
    case 'indexing':
      return `Reading ${s.filesDone.toLocaleString()} of ${s.files.toLocaleString()} files`;
    case 'done':
      return `Ready${s.filesFailed > 0 ? ` (${s.filesFailed.toLocaleString()} files could not be read)` : ''}`;
    case 'needs-update':
      return s.error ?? 'A newer bulk file is out. Press Update.';
    case 'error':
      return s.error ?? 'Failed';
  }
}

const KIND_LABEL: Record<CardLibrarySourceInfo['kind'], string> = { caselist: 'openCaselist', zip: 'Zip', folder: 'Folder', pack: 'Pack' };

/** One line for a library pack export. */
export function exportStatusText(e: CardLibraryExportStatus): string {
  switch (e.state) {
    case 'running': {
      const pct = e.files > 0 ? Math.floor((100 * e.filesDone) / e.files) : 0;
      return `Exporting ${e.fileName}: ${pct}% (${e.cards.toLocaleString()} cards, ${formatBytes(e.bytes)})…`;
    }
    case 'done':
      return `Saved ${e.fileName}: ${e.cards.toLocaleString()} cards, ${formatBytes(e.bytes)}${e.skipped > 0 ? ` (${e.skipped.toLocaleString()} could not be read again)` : ''}. Next to it is ${e.fileName.replace(/\.cmpack$/i, '')}.card-pack.json with its size, card count and checksum: add the Google Drive link to it and use it as apps/desktop/card-pack.json.`;
    case 'cancelled':
      return 'Export cancelled.';
    case 'error':
      return e.error ?? 'The export failed.';
  }
}

export function buildCardLibrarySettingsEditor(row: HTMLElement, clientOverride?: () => Promise<CardLibraryClient | null>): HTMLElement {
  const wrap = el('div', 'pmd-card-library-settings');
  if (!clientOverride && !cardLibraryAvailable()) {
    row.style.display = 'none';
    return wrap;
  }
  const getClient = clientOverride ?? getCardLibraryClient;

  const showAllLabel = el('label', 'pmd-card-library-row');
  const showAll = el('input');
  showAll.type = 'checkbox';
  showAll.checked = settings.get('cardLibraryShowAll');
  showAll.addEventListener('change', () => settings.set('cardLibraryShowAll', showAll.checked));
  showAllLabel.append(showAll, document.createTextNode(' Show all cards (no quality filters)'));

  const summary = el('div', 'pmd-card-library-note');
  summary.setAttribute('aria-live', 'polite');
  const message = el('div', 'pmd-card-library-note');
  message.setAttribute('aria-live', 'polite');

  const pauseBtn = button('Pause', () => void togglePause());
  const actions = el('div', 'pmd-card-library-row');
  actions.append(
    button('Add zip files…', () => void add('zip'), 'Add zip files of Word documents, such as OpenEv zips. CardMirror keeps its own copy.'),
    button('Add folder…', () => void add('folder'), 'Add a folder of Word documents. It is read in place, never changed.'),
    pauseBtn,
    button('Rebuild', () => void rebuild(), 'Read every source again from the start'),
  );

  // The shared library (builds with a pack link): download it here too,
  // e.g. after "Not now" at first run.
  const sharedHead = el('div', 'pmd-card-library-head', 'Shared card library');
  const sharedRow = el('div', 'pmd-card-library-row');
  sharedHead.hidden = true;
  sharedRow.hidden = true;

  // Library packs: export the whole library as one file (for sharing),
  // or import one.
  const packHead = el('div', 'pmd-card-library-head', 'Library pack');
  const packNote = el('div', 'pmd-card-library-note');
  packNote.setAttribute('aria-live', 'polite');
  const exportBtn = button(
    'Export library pack…',
    () => void startExport(),
    'Write every distinct card (with its full text and highlighting) to one file another CardMirror can import',
  );
  const cancelExportBtn = button('Cancel export', () => void withClient((c) => c.cancelExport()));
  cancelExportBtn.hidden = true;
  // On by default: the hidden cards are most of a library's bytes.
  const skipHiddenLabel = el('label', 'pmd-card-library-row');
  const skipHidden = el('input');
  skipHidden.type = 'checkbox';
  skipHidden.checked = true;
  skipHiddenLabel.append(skipHidden, document.createTextNode(' Export only cards the quality filters show (much smaller)'));
  const packActions = el('div', 'pmd-card-library-row');
  packActions.append(exportBtn, cancelExportBtn, button('Import library pack…', () => void add('pack'), 'Add a .cmpack file someone shared; it replaces an older pack'));

  const caselistHead = el('div', 'pmd-card-library-head', 'openCaselist bulk downloads');
  const caselistNote = el('div', 'pmd-card-library-note');
  const caselistRows = el('div');
  const sourcesHead = el('div', 'pmd-card-library-head', 'Sources');
  const table = el('table', 'pmd-card-library-table');
  const thead = el('thead');
  const headRow = el('tr');
  for (const h of ['Source', 'Status', 'Cards', 'Size', '']) headRow.append(el('th', undefined, h));
  thead.append(headRow);
  const tbody = el('tbody');
  table.append(thead, tbody);

  wrap.append(
    showAllLabel,
    summary,
    actions,
    message,
    sharedHead,
    sharedRow,
    caselistHead,
    caselistNote,
    caselistRows,
    packHead,
    skipHiddenLabel,
    packActions,
    packNote,
    sourcesHead,
    table,
  );

  let last: CardLibraryStatus | null = null;
  const busyCaselists = new Set<string>();

  const say = (msg: string, error = false): void => {
    message.textContent = msg;
    message.classList.toggle('pmd-card-library-error', error);
  };

  async function withClient(fn: (c: CardLibraryClient) => Promise<void>): Promise<void> {
    const c = await getClient();
    if (!c) {
      say('The card library is not available in this window.', true);
      return;
    }
    try {
      await fn(c);
    } catch (err) {
      say(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function refresh(): Promise<void> {
    const c = await getClient();
    if (!c) return;
    render(await c.status());
  }

  async function startExport(): Promise<void> {
    const r = await exportCardLibraryPack({ skipHidden: skipHidden.checked });
    if (!r) {
      say('Exporting needs the desktop app.', true);
      return;
    }
    if (!r.started) {
      if (r.note) say(r.note, true);
      return;
    }
    say(last?.busy ? 'Exporting in the background. The library is still reading sources; the pack holds the cards read so far.' : 'Exporting in the background.');
    void refresh();
  }

  async function downloadShared(): Promise<void> {
    await withClient(async (c) => {
      await startCardPackDownload(c, (m) => showToast(m));
      await refresh();
    });
  }

  function renderShared(st: CardLibraryStatus): void {
    const bp = st.builtInPack;
    sharedHead.hidden = !bp;
    sharedRow.hidden = !bp;
    sharedRow.replaceChildren();
    if (!bp) return;
    const pack = [...st.sources].reverse().find((s) => s.kind === 'pack');
    const about = [bp.sizeBytes > 0 ? `about ${formatBytes(bp.sizeBytes)}` : '', bp.cards > 0 ? `${bp.cards.toLocaleString()} cards` : ''].filter(Boolean).join(' · ');
    if (!pack || pack.status === 'error') {
      sharedRow.append(el('span', pack ? 'pmd-card-library-error' : 'pmd-card-library-note', pack ? sourceStatusText(pack) : `The card library others use${about ? ` (${about})` : ''}.`));
      sharedRow.append(button(pack ? 'Try again' : 'Download card library', () => void downloadShared(), 'Download the shared card library and set it up in the background'));
      return;
    }
    if (pack.status === 'done') {
      sharedRow.append(el('span', 'pmd-card-library-note', `Card library ready: ${st.unique.toLocaleString()} cards.`));
      return;
    }
    sharedRow.append(el('span', 'pmd-card-library-note', sourceStatusText(pack)));
    if (pack.status === 'downloading') sharedRow.append(button('Cancel', () => void withClient((c) => c.cancelDownload(pack.id).then(refresh))));
  }

  function renderExport(st: CardLibraryStatus): void {
    const e = st.export;
    const running = e?.state === 'running';
    exportBtn.disabled = running;
    cancelExportBtn.hidden = !running;
    packNote.textContent = e ? exportStatusText(e) : 'Export writes every distinct card to one .cmpack file, to share; Import adds one.';
    packNote.classList.toggle('pmd-card-library-error', e?.state === 'error');
  }

  async function add(kind: 'zip' | 'folder' | 'pack'): Promise<void> {
    const r = await addCardLibrarySources(kind);
    if (!r) {
      say('Adding sources needs the desktop app.', true);
      return;
    }
    if (r.added > 0) say(`Added ${r.added} source${r.added === 1 ? '' : 's'}. Reading starts in the background.`);
    if (r.errors.length) say(`${r.added > 0 ? `Added ${r.added}. ` : ''}${r.errors.join('; ')}`, r.added === 0);
    void refresh();
  }

  async function togglePause(): Promise<void> {
    await withClient(async (c) => {
      await c.pause(!(last?.paused ?? false));
      await refresh();
    });
  }

  async function rebuild(): Promise<void> {
    const ok = await showConfirm({
      title: 'Rebuild the card library?',
      message: 'Every source is read again from the start. Search keeps working but shows fewer cards until it is done. Nothing is downloaded again.',
      confirmLabel: 'Rebuild',
    });
    if (!ok) return;
    await withClient(async (c) => {
      await c.rebuild();
      say('Rebuilding in the background.');
    });
  }

  async function removeSource(s: CardLibrarySourceInfo): Promise<void> {
    const copy = s.kind === 'folder' ? 'The folder itself is not touched.' : `CardMirror’s copy (${formatBytes(s.bytes)}) is deleted; the original file is not touched.`;
    const ok = await showConfirm({
      title: `Remove ${s.label}?`,
      message: `Its cards leave the library. ${copy}`,
      confirmLabel: 'Remove',
      danger: true,
    });
    if (!ok) return;
    await withClient(async (c) => {
      await c.remove(s.id);
      say(`Removed ${s.label}.`);
      await refresh();
    });
  }

  async function downloadCaselist(caselist: string): Promise<void> {
    if (busyCaselists.has(caselist)) return;
    if (!isCaselistSignedIn()) {
      const { promptCaselistSignIn } = await import('../caselist/caselist-ui.js');
      if (!(await promptCaselistSignIn())) return;
    }
    busyCaselists.add(caselist);
    renderCaselists();
    try {
      say(`Asking openCaselist for the newest ${caselist} bulk file…`);
      const r = await resolveBulkDownload(caselist, {
        onWait: (ms) => say(`openCaselist asked us to slow down. Asking again in ${Math.round(ms / 1000)} s…`),
      });
      if (!r.ok) {
        say(r.message, true);
        return;
      }
      await withClient(async (c) => {
        const started = await c.download(r.request);
        say(started.started ? `Downloading ${r.request.name}.` : started.note ?? '');
      });
    } finally {
      busyCaselists.delete(caselist);
      void refresh();
    }
  }

  function renderCaselists(): void {
    caselistNote.textContent = isCaselistSignedIn()
      ? 'Downloads use your own openCaselist sign-in, one at a time. Bulk files are rebuilt weekly; Update fetches the newest.'
      : 'Sign in to openCaselist (the Scout sign-in) to download. Your sign-in is used only to ask openCaselist for the file.';
    caselistRows.replaceChildren();
    for (const c of CARD_LIBRARY_CASELISTS) {
      const mine = last?.sources.filter((s) => s.caselist === c) ?? [];
      const active = mine.find((s) => s.status === 'downloading');
      const ready = mine.find((s) => s.status === 'done' || s.status === 'indexing' || s.status === 'queued');
      const line = el('div', 'pmd-card-library-row');
      line.append(el('span', undefined, c));
      const state = active ? sourceStatusText(active) : ready ? `${ready.fileName ?? ''}` : 'Not downloaded';
      line.append(el('span', 'pmd-card-library-note', state));
      const b = button(ready ? 'Update' : 'Download', () => void downloadCaselist(c), ready ? 'Download the newest bulk file if there is one' : `Download the ${c} bulk file`);
      b.disabled = busyCaselists.has(c) || !!active;
      line.append(b);
      if (active) line.append(button('Cancel', () => void withClient((cl) => cl.cancelDownload(active.id).then(refresh))));
      caselistRows.append(line);
    }
  }

  function render(st: CardLibraryStatus): void {
    last = st;
    const state = !st.ready ? 'Loading…' : st.paused ? 'Paused' : st.busy ? 'Working in the background' : 'Up to date';
    summary.textContent = `${st.unique.toLocaleString()} distinct cards (${st.cards.toLocaleString()} read) · ${formatBytes(st.diskBytes)} on disk · ${state}`;
    pauseBtn.textContent = st.paused ? 'Resume' : 'Pause';
    renderShared(st);
    renderExport(st);
    renderCaselists();
    tbody.replaceChildren();
    if (st.sources.length === 0) {
      const tr = el('tr');
      const td = el('td', 'pmd-card-library-note', 'No sources yet. Download a caselist above, or add zip files or a folder.');
      td.colSpan = 5;
      tr.append(td);
      tbody.append(tr);
    }
    for (const s of st.sources) {
      const tr = el('tr');
      tr.append(el('td', undefined, `${s.label} (${KIND_LABEL[s.kind]})`));
      const stTd = el('td', s.status === 'error' || s.status === 'needs-update' ? 'pmd-card-library-error' : undefined, sourceStatusText(s));
      tr.append(stTd);
      tr.append(el('td', undefined, s.cards.toLocaleString()));
      tr.append(el('td', undefined, s.kind === 'folder' ? 'read in place' : formatBytes(s.bytes)));
      const act = el('td');
      act.append(button('Remove', () => void removeSource(s)));
      tr.append(act);
      tbody.append(tr);
    }
  }

  void refresh().catch(() => {
    summary.textContent = 'The card library is not available.';
  });
  // Live updates while the row is on the page; once it has left (Settings
  // closed), the listeners go. Checked on every event and every few seconds,
  // so an idle library does not keep them.
  let off: (() => void) | null = null;
  let gone = false;
  const mountedAt = Date.now();
  const stillHere = (): boolean => {
    if (gone) return false;
    // Give the caller a moment to put the row on the page.
    if (wrap.isConnected || Date.now() - mountedAt < 2000) return true;
    gone = true;
    off?.();
    offSession();
    clearInterval(sweep);
    return false;
  };
  void getClient().then((c) => {
    if (!c || gone) return;
    off = c.onStatus((st) => {
      if (stillHere()) render(st);
    });
  });
  const offSession = onCaselistSessionChange(() => {
    if (stillHere()) renderCaselists();
  });
  const sweep = setInterval(stillHere, 5000);
  return wrap;
}

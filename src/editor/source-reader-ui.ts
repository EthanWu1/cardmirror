/**
 * Read and cut: a reader panel docked to the right of the editor. It shows
 * an article as clean text (cite line, title, byline, date, outlet,
 * paragraphs) so the debater can read a source beside the document and
 * cut cards from it without switching windows.
 *
 * Sources: a web address, DOI or paper id (read by the same code Card from
 * URL uses: the desktop's checked page fetcher, `resolveSource`, the
 * article extractor; a PDF address goes through pdf.js), a local PDF (the
 * file picker, or dropped on the panel), or pasted text (the Paste text
 * dialog). Only the extracted text is shown, always through `textContent`:
 * no remote HTML, script, style or image ever reaches the page.
 *
 * Select text, then Insert as card (the floating bar or Ctrl+Enter): the
 * card is built by source-reader-card.ts and goes in at the cursor as one
 * undoable step. The user's own underline and highlight keys (Settings →
 * Keyboard shortcuts; F9 / F11 by default) mark the reader first, so the
 * card arrives already cut; their clear-formatting key clears. The reader
 * has its own undo / redo for those marks (Ctrl+Z / Ctrl+Y), its own
 * select-all (Ctrl+A) and find bar (Ctrl+F); none of these reach the
 * document. Escape closes the find bar, then the panel.
 *
 * Inserted passages are tinted, with a mark in the gutter, and counted in
 * the header ("3 cards cut", a click jumps between them). When the card
 * leaves the document (Undo, or deleted) the tint goes within a second.
 *
 * Remembered between sessions: the panel's width, the text size (A− / A+),
 * the column (narrow / wide) and what Insert takes (whole paragraphs, or
 * marked text with a sentence of context). The panel follows the theme,
 * the body font and the Normal size from Settings, and has no animation
 * under reduced motion.
 */

import type { EditorView } from 'prosemirror-view';
import type { Command } from 'prosemirror-state';
import { keydownHandler } from 'prosemirror-keymap';
import { settings } from './settings.js';
import { showToast } from './toast.js';
import { getElectronHost } from './host/index.js';
import { formatCiteDate } from './cite-parse.js';
import { highlightRgbFor } from './color-palette.js';
import type { ArticleMeta } from './article-extract.js';
import { ResolveError, resolvePdfBytes, resolveSource, type Fetcher, type ResolvedArticle, type SourceOrigin } from './card-resolve.js';
import type { PdfExtract } from './pdf-text.js';
import { identifySource } from './source-id.js';
import { citeOptions } from './browser-ext/ext-receive.js';
import { insertCardsNear, type InsertResult } from './browser-ext/insert-cards.js';
import { desktopFetcher } from './card-from-url-ui.js';
import { DEFAULT_RIBBON_KEYS, ribbonCommandForKey, ribbonKeyStringFor } from './ribbon-commands.js';
import {
  buildPlannedCard,
  clearMarks,
  hasMarks,
  isEmptyRange,
  orderedRange,
  planReaderCard,
  plannedSpans,
  readerParagraphs,
  segments,
  toggleMark,
  wholeRange,
  type InsertMode,
  type MarkKind,
  type ReaderMarks,
  type ReaderPoint,
  type ReaderRange,
  type Span,
} from './source-reader-card.js';
import {
  MarkHistory,
  cardSignature,
  changedParas,
  cutLabel,
  cutSpansByPara,
  findMatches,
  liveSignatures,
  matchLabel,
  placeBarBox,
  readColumn,
  readInsertMode,
  readTextSize,
  saveColumn,
  saveInsertMode,
  saveTextSize,
  stepTextSize,
  type ColumnWidth,
  type CutPassage,
  type FindMatch,
  type Rect,
} from './source-reader-model.js';
import { citeLine } from './source-reader-cite.js';
import { openPasteDialog } from './source-reader-paste.js';
import './source-reader.css';

export type ReaderRequest =
  | { source: string }
  | { article: ResolvedArticle; origin: SourceOrigin }
  /** A local PDF's bytes (the file picker or a drop). */
  | { pdf: Uint8Array; name: string };

export interface SourceReaderDeps {
  /** The page fetcher; default the desktop's (null: web edition, Lite). */
  fetcher?: Fetcher | null;
  openExternal?: (url: string) => void;
  now?: Date;
  /** PDF text extraction (tests); default pdf.js. */
  pdfText?: (bytes: Uint8Array) => Promise<PdfExtract>;
}

export const WIDTH_KEY = 'pmd-source-reader-width';
const DEFAULT_WIDTH = 440;
const MIN_WIDTH = 300;
/** Never more than this share of the window: the document stays usable. */
const MAX_SHARE = 0.65;
/** Local PDFs: the same cap as a fetched one. */
const MAX_PDF_FILE = 25 * 1024 * 1024;
/** How often an open reader checks that its cut cards are still in the document. */
const CUT_CHECK_MS = 700;
/** Without the desktop fetcher (web, Lite): no lookups, the PDF's own text only. */
const offline: Fetcher = async () => ({ ok: false, error: 'offline' });

let viewGetter: () => EditorView | null = () => null;

/** Once at boot: the document cards go into (the focused one). */
export function installSourceReader(getActiveView: () => EditorView | null): void {
  viewGetter = getActiveView;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function button(cls: string, text: string, onClick: () => void, title?: string): HTMLButtonElement {
  const b = el('button', cls, text);
  b.type = 'button';
  if (title) b.title = title;
  b.addEventListener('click', onClick);
  return b;
}

function defaultOpenExternal(url: string): void {
  if (!/^https?:/i.test(url)) return;
  const host = getElectronHost();
  if (host) {
    void host.openExternal(url).catch(() => showToast('Could not open the link.'));
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

/** The address "Open in browser" goes to for a typed source, or ''. */
export function browserUrlFor(source: string): string {
  const id = identifySource(source.trim());
  if (id.kind === 'url') return id.url;
  if (id.kind === 'doi') return id.url || `https://doi.org/${id.doi}`;
  if (id.kind === 'arxiv') return `https://arxiv.org/abs/${id.id}`;
  if (id.kind === 'pmid') return `https://pubmed.ncbi.nlm.nih.gov/${id.id}/`;
  if (id.kind === 'pmcid') return `https://www.ncbi.nlm.nih.gov/pmc/articles/${id.id}/`;
  return '';
}

export function readSavedWidth(): number {
  try {
    const n = Number(localStorage.getItem(WIDTH_KEY));
    return Number.isFinite(n) && n >= MIN_WIDTH ? n : DEFAULT_WIDTH;
  } catch {
    return DEFAULT_WIDTH;
  }
}

function clampWidth(w: number): number {
  const max = Math.max(MIN_WIDTH, Math.round(window.innerWidth * MAX_SHARE));
  return Math.round(Math.min(max, Math.max(MIN_WIDTH, w)));
}

/** "Ann Lee and Bo Park" / "Ann Lee, Bo Park, and Cy Diaz". */
function bylineNames(meta: ArticleMeta): string {
  const names = meta.authors.map((a) => a.name.trim()).filter(Boolean);
  if (names.length <= 2) return names.join(' and ');
  return `${names.slice(0, -1).join(', ')}, and ${names[names.length - 1]}`;
}

// ------------------------------------------------------------------ keys

/** What a key does in the reader. */
export type ReaderAction = 'insert' | 'selectAll' | 'find' | 'undo' | 'redo' | 'underline' | 'highlight' | 'clear';

type KeyOverrides = Partial<Record<string, string | string[]>>;

const keysOf = (spec: string | string[] | undefined): string[] => (Array.isArray(spec) ? spec : spec ? [spec] : []).filter(Boolean);

/**
 * The reader's keys. Underline, highlight and clear are the user's own
 * bindings for the editor's commands (Settings → Keyboard shortcuts:
 * applyUnderline and toggleUnderlineTyping, applyHighlight, clearToNormal);
 * undo / redo are theirs too. Select all, find and insert are fixed.
 * Earlier entries win a key two of them share.
 */
export function readerKeymap(overrides: KeyOverrides = {}): Array<[string, ReaderAction]> {
  const defaults = DEFAULT_RIBBON_KEYS as KeyOverrides;
  const user = (id: string): string[] => keysOf(overrides[id] ?? defaults[id]);
  const out: Array<[string, ReaderAction]> = [
    ['Mod-Enter', 'insert'],
    ['Mod-a', 'selectAll'],
    ['Mod-f', 'find'],
    ...user('undo').map((k): [string, ReaderAction] => [k, 'undo']),
    ...user('redo').map((k): [string, ReaderAction] => [k, 'redo']),
    ...user('applyUnderline').map((k): [string, ReaderAction] => [k, 'underline']),
    ...user('toggleUnderlineTyping').map((k): [string, ReaderAction] => [k, 'underline']),
    ...user('applyHighlight').map((k): [string, ReaderAction] => [k, 'highlight']),
    ...user('clearToNormal').map((k): [string, ReaderAction] => [k, 'clear']),
  ];
  // Mac users expect Cmd+Y and Cmd+Shift+Z both to redo.
  if (!out.some(([k]) => k === 'Mod-Shift-z')) out.push(['Mod-Shift-z', 'redo']);
  if (!out.some(([k]) => k === 'Mod-y')) out.push(['Mod-y', 'redo']);
  return out;
}

/** The reader action a key event means, or null (the key is not the reader's). */
export function readerActionFor(e: KeyboardEvent, overrides: KeyOverrides = settings.get('ribbonKeyOverrides')): ReaderAction | null {
  let hit: ReaderAction | null = null;
  const map: Record<string, Command> = {};
  for (const [key, action] of readerKeymap(overrides)) {
    if (map[key]) continue;
    map[key] = () => {
      hit = action;
      return true;
    };
  }
  const run = keydownHandler(map) as unknown as (view: unknown, event: KeyboardEvent) => boolean;
  run({ state: null, dispatch: () => {} }, e);
  return hit;
}

// ----------------------------------------------------------------- panel

type State = 'empty' | 'loading' | 'error' | 'article';

interface Panel {
  root: HTMLElement;
  state: State;
  /** Bumped by every load: a slow answer for an older request is dropped. */
  gen: number;
  fallbackView: EditorView | null;
  deps: SourceReaderDeps;
  /** The article shown (state 'article'); edits from the cite line land here. */
  meta: ArticleMeta | null;
  origin: SourceOrigin | null;
  paragraphs: string[];
  marks: ReaderMarks;
  history: MarkHistory;
  /** Passages inserted as cards, with the view they went into. */
  cuts: Array<CutPassage & { view: EditorView }>;
  /** The cut passage the counter last jumped to. */
  cutCursor: number;
  /** The doc the cut check last read, per view. */
  checkedDoc: WeakMap<EditorView, unknown>;
  find: { matches: FindMatch[]; current: number };
  mode: InsertMode;
  textSize: number;
  column: ColumnWidth;
  /** The last request, for Try again. */
  request: ReaderRequest | null;
  browserUrl: string;
  /** True while an article shown at once (no fetch) may take focus. */
  claimFocus: boolean;
  refreshCite: () => void;
  cleanup: () => void;
}

let panel: Panel | null = null;

export function isSourceReaderOpen(): boolean {
  return panel !== null;
}

/** The panel's state, for tests and the harness. */
export function sourceReaderState(): State | null {
  return panel?.state ?? null;
}

/** The article's cite fields as the reader holds them (tests). */
export function sourceReaderMeta(): ArticleMeta | null {
  return panel?.meta ?? null;
}

export function closeSourceReader(opts: { refocus?: boolean } = {}): void {
  const p = panel;
  if (!p) return;
  panel = null;
  p.gen++;
  p.cleanup();
  p.root.remove();
  document.body.classList.remove('pmd-sr-open');
  clearFindHighlights();
  if (opts.refocus !== false) {
    const view = currentView(p);
    if (view && !view.isDestroyed) view.focus();
  }
}

function currentView(p: Panel): EditorView | null {
  const v = viewGetter();
  if (v && !v.isDestroyed) return v;
  return p.fallbackView && !p.fallbackView.isDestroyed ? p.fallbackView : null;
}

/**
 * Open the reader on a source (a web address, DOI, arXiv or PubMed id),
 * on an article already read (Card from URL, Paste text), or on a local
 * PDF's bytes. An open panel is reused: the new article replaces the old.
 */
export function openSourceReader(view: EditorView | null, req: ReaderRequest, deps: SourceReaderDeps = {}): void {
  const p = panel ?? createPanel();
  p.fallbackView = view ?? p.fallbackView;
  p.deps = deps;
  p.request = req;
  void load(p, req);
}

/** The Read and Cut command: open the reader on its start page (an
 *  address, a PDF, or pasted text). */
export async function promptReadAndCut(view: EditorView | null): Promise<void> {
  const p = panel ?? createPanel();
  p.fallbackView = view ?? p.fallbackView;
  // Already reading: the start page keeps the article (Back returns to it).
  showStart(p, true);
}

// ------------------------------------------------------------------ build

function createPanel(): Panel {
  const root = el('aside', 'pmd-sr');
  root.setAttribute('aria-label', 'Reader');
  root.setAttribute('role', 'complementary');

  const grip = el('div', 'pmd-sr-grip');
  grip.setAttribute('role', 'separator');
  grip.setAttribute('aria-orientation', 'vertical');
  grip.setAttribute('aria-label', 'Resize the reader');
  grip.tabIndex = 0;
  grip.title = 'Drag to resize the reader';

  const head = el('div', 'pmd-sr-head');
  const heading = el('span', 'pmd-sr-heading', 'Read and cut');
  const cutBtn = button('pmd-sr-head-btn pmd-sr-cuts', '', () => jumpToCut(p), 'Go to the next passage you cut');
  cutBtn.hidden = true;
  const smaller = button('pmd-sr-head-btn pmd-sr-size-down', 'A−', () => setTextSize(p, stepTextSize(p.textSize, -1), true), 'Smaller text');
  smaller.setAttribute('aria-label', 'Smaller text');
  const larger = button('pmd-sr-head-btn pmd-sr-size-up', 'A+', () => setTextSize(p, stepTextSize(p.textSize, 1), true), 'Larger text');
  larger.setAttribute('aria-label', 'Larger text');
  const colBtn = button('pmd-sr-head-btn pmd-sr-column', '', () => setColumn(p, p.column === 'narrow' ? 'wide' : 'narrow', true));
  const menuBtn = button('pmd-sr-head-btn pmd-sr-menu-btn', '⋯', () => toggleMenu(p), 'More: open another source, what Insert takes');
  menuBtn.setAttribute('aria-label', 'Reader menu');
  menuBtn.setAttribute('aria-haspopup', 'menu');
  menuBtn.setAttribute('aria-expanded', 'false');
  const closeBtn = button('pmd-sr-head-btn pmd-sr-close', '×', () => closeSourceReader(), 'Close the reader (Esc)');
  closeBtn.setAttribute('aria-label', 'Close the reader');
  head.append(heading, cutBtn, smaller, larger, colBtn, menuBtn, closeBtn);

  const menu = el('div', 'pmd-sr-menu');
  menu.setAttribute('role', 'menu');
  menu.hidden = true;

  const findBar = el('div', 'pmd-sr-find');
  findBar.setAttribute('role', 'search');
  findBar.hidden = true;
  const findInput = el('input', 'pmd-sr-find-input');
  findInput.type = 'text';
  findInput.placeholder = 'Find in the article';
  findInput.setAttribute('aria-label', 'Find in the article');
  const findCount = el('span', 'pmd-sr-find-count');
  findCount.setAttribute('aria-live', 'polite');
  const findPrev = button('pmd-sr-find-btn pmd-sr-find-prev', '↑', () => stepFind(p, -1), 'Previous match (Shift+Enter)');
  findPrev.setAttribute('aria-label', 'Previous match');
  const findNext = button('pmd-sr-find-btn pmd-sr-find-next', '↓', () => stepFind(p, 1), 'Next match (Enter)');
  findNext.setAttribute('aria-label', 'Next match');
  const findClose = button('pmd-sr-find-btn pmd-sr-find-close', '×', () => closeFind(p, true), 'Close find (Esc)');
  findClose.setAttribute('aria-label', 'Close find');
  findBar.append(findInput, findCount, findPrev, findNext, findClose);

  const scroll = el('div', 'pmd-sr-scroll');
  // Focusable, so a click in the text moves focus here and the reader's keys work.
  scroll.tabIndex = -1;
  const body = el('div', 'pmd-sr-body');
  body.setAttribute('aria-live', 'polite');
  scroll.appendChild(body);

  const bar = el('div', 'pmd-sr-bar');
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', 'Cut from the selection');
  bar.hidden = true;
  const insertBtn = button('pmd-sr-bar-btn pmd-sr-insert', 'Insert as card', () => insertSelection(p), 'Insert as a card at the cursor (Ctrl+Enter)');
  const ulBtn = button('pmd-sr-bar-btn pmd-sr-underline', 'Underline', () => markSelection(p, 'underline'));
  const hlBtn = button('pmd-sr-bar-btn pmd-sr-highlight', 'Highlight', () => markSelection(p, 'highlight'));
  const clearBtn = button('pmd-sr-bar-btn pmd-sr-clear', 'Clear', () => clearSelectionMarks(p));
  bar.append(insertBtn, ulBtn, hlBtn, clearBtn);
  // A press on the bar must not take the text selection away.
  bar.addEventListener('mousedown', (e) => e.preventDefault());

  const foot = el('div', 'pmd-sr-foot');
  const fileInput = el('input', 'pmd-sr-file');
  fileInput.type = 'file';
  fileInput.accept = 'application/pdf,.pdf';
  fileInput.hidden = true;
  fileInput.setAttribute('aria-label', 'PDF file');

  root.append(grip, head, menu, findBar, scroll, bar, foot, fileInput);

  const p: Panel = {
    root,
    state: 'empty',
    gen: 0,
    fallbackView: null,
    deps: {},
    meta: null,
    origin: null,
    paragraphs: [],
    marks: new Map(),
    history: new MarkHistory(),
    cuts: [],
    cutCursor: -1,
    checkedDoc: new WeakMap(),
    find: { matches: [], current: 0 },
    mode: readInsertMode(),
    textSize: readTextSize(),
    column: readColumn(),
    request: null,
    browserUrl: '',
    claimFocus: false,
    refreshCite: () => {},
    cleanup: () => {},
  };
  root.dataset['state'] = 'empty';
  setTextSize(p, p.textSize, false);
  setColumn(p, p.column, false);
  refreshBarTitles(p);

  // ---- width
  const setWidth = (w: number, save: boolean): void => {
    const width = clampWidth(w);
    document.documentElement.style.setProperty('--pmd-sr-width', `${width}px`);
    grip.setAttribute('aria-valuenow', String(width));
    if (save) {
      try {
        localStorage.setItem(WIDTH_KEY, String(width));
      } catch {
        /* storage unavailable: the width lasts this session */
      }
    }
  };
  setWidth(readSavedWidth(), false);

  grip.addEventListener('pointerdown', (down) => {
    if (down.button !== 0) return;
    down.preventDefault();
    const startX = down.clientX;
    const startW = root.getBoundingClientRect().width || readSavedWidth();
    let width = startW;
    document.documentElement.classList.add('pmd-sr-resizing');
    const onMove = (e: PointerEvent): void => {
      // The grip is the panel's left edge: dragging left widens it.
      width = startW + (startX - e.clientX);
      setWidth(width, false);
    };
    const onUp = (): void => {
      document.removeEventListener('pointermove', onMove, true);
      document.removeEventListener('pointerup', onUp, true);
      document.removeEventListener('pointercancel', onUp, true);
      document.documentElement.classList.remove('pmd-sr-resizing');
      setWidth(width, true);
    };
    document.addEventListener('pointermove', onMove, true);
    document.addEventListener('pointerup', onUp, true);
    document.addEventListener('pointercancel', onUp, true);
  });
  grip.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const cur = root.getBoundingClientRect().width || readSavedWidth();
    setWidth(cur + (e.key === 'ArrowLeft' ? 24 : -24), true);
  });

  // ---- find bar
  findInput.addEventListener('input', () => runFind(p, findInput.value, true));
  findInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      stepFind(p, e.shiftKey ? -1 : 1);
    }
  });

  // ---- file picker and drop
  fileInput.addEventListener('change', () => {
    const f = fileInput.files?.[0];
    fileInput.value = '';
    if (f) void openPdfFile(p, f);
  });
  root.addEventListener('dragover', (e) => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types).includes('Files')) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'copy';
    root.classList.add('pmd-sr-drop');
  });
  root.addEventListener('dragleave', (e) => {
    if (!root.contains(e.relatedTarget as Node | null)) root.classList.remove('pmd-sr-drop');
  });
  root.addEventListener('drop', (e) => {
    root.classList.remove('pmd-sr-drop');
    const f = e.dataTransfer?.files?.[0];
    if (!f) return;
    e.preventDefault();
    e.stopPropagation();
    void openPdfFile(p, f);
  });

  // ---- keys
  root.addEventListener('keydown', (e) => onKey(p, e));

  // ---- menu closes on an outside press
  const onDocDown = (e: MouseEvent): void => {
    if (menu.hidden) return;
    if (e.target instanceof Node && (menu.contains(e.target) || menuBtn.contains(e.target))) return;
    closeMenu(p, false);
  };
  document.addEventListener('mousedown', onDocDown, true);

  const onSelection = (): void => placeBar(p);
  document.addEventListener('selectionchange', onSelection);
  scroll.addEventListener('scroll', onSelection, { passive: true });
  window.addEventListener('resize', onSelection);
  const timer = setInterval(() => checkCuts(p), CUT_CHECK_MS);
  p.cleanup = () => {
    document.removeEventListener('selectionchange', onSelection);
    document.removeEventListener('mousedown', onDocDown, true);
    window.removeEventListener('resize', onSelection);
    clearInterval(timer);
  };

  document.body.appendChild(root);
  document.body.classList.add('pmd-sr-open');
  panel = p;
  return p;
}

/** Ribbon commands that act on the app, not the document's text: these
 *  keys still work while the reader has focus. */
const APP_LEVEL_COMMANDS = new Set<string>([
  'newDocument', 'openFile', 'save', 'saveAs', 'toggleAutosave', 'openShortcutsReference', 'newSpeechDocument',
  'zoomIn', 'zoomOut', 'zoomReset', 'toggleNavPane', 'goHome', 'openQuickCardSearch', 'openEvidenceSearch',
  'manageQuickCards', 'cycleDocNext', 'cycleDocPrev', 'closeDocOrWindow', 'switchWindow', 'toggleVoice',
]);

const part = <T extends HTMLElement = HTMLElement>(p: Panel, cls: string): T => p.root.querySelector<T>(`.${cls}`)!;

function onKey(p: Panel, e: KeyboardEvent): void {
  const t = e.target as HTMLElement | null;
  const inField = !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    if (!part(p, 'pmd-sr-menu').hidden) closeMenu(p, true);
    else if (!part(p, 'pmd-sr-find').hidden) closeFind(p, true);
    else closeSourceReader();
    return;
  }
  const action = readerActionFor(e);
  if (!action) {
    // Another ribbon key (F7 Tag, F8 Cite, Ctrl+B…) pressed while reading
    // would edit the document behind the panel at its hidden cursor:
    // mark it handled so the app's window handler skips it. App-level
    // commands (save, open, zoom, switch window) still run.
    if (!inField && (e.ctrlKey || e.metaKey || e.altKey || /^F\d+$/.test(e.key))) {
      const cmd = ribbonCommandForKey(ribbonKeyStringFor(e), settings.get('ribbonKeyOverrides'));
      if (cmd && !APP_LEVEL_COMMANDS.has(cmd)) e.preventDefault();
    }
    return;
  }
  // In a field (find box, cite fields, the address box) its own select-all
  // and undo apply; only find stays the reader's.
  if (inField && action !== 'find') {
    if (action === 'insert' || action === 'underline' || action === 'highlight' || action === 'clear') e.stopPropagation();
    return;
  }
  e.preventDefault();
  e.stopPropagation();
  if (action === 'find') {
    openFind(p);
    return;
  }
  if (p.state !== 'article') return;
  if (action === 'insert') insertSelection(p);
  else if (action === 'selectAll') selectAllText(p);
  else if (action === 'undo') undoMarks(p);
  else if (action === 'redo') redoMarks(p);
  else if (action === 'underline' || action === 'highlight') markSelection(p, action);
  else if (action === 'clear') clearSelectionMarks(p);
}

// ------------------------------------------------------------ header bits

function setTextSize(p: Panel, size: number, save: boolean): void {
  p.textSize = size;
  p.root.style.setProperty('--pmd-sr-scale', String(size));
  part<HTMLButtonElement>(p, 'pmd-sr-size-down').disabled = size === stepTextSize(size, -1);
  part<HTMLButtonElement>(p, 'pmd-sr-size-up').disabled = size === stepTextSize(size, 1);
  if (save) {
    saveTextSize(size);
    placeBar(p);
  }
}

function setColumn(p: Panel, c: ColumnWidth, save: boolean): void {
  p.column = c;
  p.root.dataset['column'] = c;
  const b = part<HTMLButtonElement>(p, 'pmd-sr-column');
  b.textContent = c === 'narrow' ? '↔' : '→←';
  b.title = c === 'narrow' ? 'Wide column (text fills the panel)' : 'Narrow column (shorter lines)';
  b.setAttribute('aria-label', c === 'narrow' ? 'Wide column' : 'Narrow column');
  b.setAttribute('aria-pressed', c === 'wide' ? 'true' : 'false');
  if (save) {
    saveColumn(c);
    placeBar(p);
  }
}

/** The bar's buttons name the user's own keys. */
function refreshBarTitles(p: Panel): void {
  const keymap = readerKeymap(settings.get('ribbonKeyOverrides'));
  const keyFor = (a: ReaderAction): string => {
    const k = keymap.find(([, x]) => x === a)?.[0];
    return k ? ` (${k.replace(/Mod-/g, /Mac/.test(navigator.platform) ? 'Cmd+' : 'Ctrl+').replace(/-/g, '+')})` : '';
  };
  part(p, 'pmd-sr-underline').title = `Underline in the reader; the card keeps it${keyFor('underline')}`;
  part(p, 'pmd-sr-highlight').title = `Highlight in the reader; the card keeps it${keyFor('highlight')}`;
  part(p, 'pmd-sr-clear').title = `Remove underline and highlight from the selection${keyFor('clear')}`;
  part(p, 'pmd-sr-insert').title =
    p.mode === 'context' ? 'Insert the marked text with a sentence of context as a card (Ctrl+Enter)' : 'Insert the selected paragraphs as a card at the cursor (Ctrl+Enter)';
  // The reader's highlight shows the color the card will get.
  const name = settings.get('lastHighlightColor') || 'yellow';
  const rgb = highlightRgbFor(name) ?? 'FFFF00';
  const n = parseInt(rgb, 16);
  const lum = 0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255);
  p.root.style.setProperty('--pmd-sr-hl-bg', `#${rgb}`);
  p.root.style.setProperty('--pmd-sr-hl-fg', lum < 128 ? '#fff' : '#111');
}

function setMode(p: Panel, mode: InsertMode): void {
  p.mode = mode;
  saveInsertMode(mode);
  refreshBarTitles(p);
  updateFoot(p);
}

// ------------------------------------------------------------------ menu

function toggleMenu(p: Panel): void {
  if (part(p, 'pmd-sr-menu').hidden) openMenu(p);
  else closeMenu(p, true);
}

function openMenu(p: Panel): void {
  const menu = part(p, 'pmd-sr-menu');
  menu.replaceChildren();
  const item = (cls: string, text: string, run: () => void, checked?: boolean): HTMLButtonElement => {
    const b = button(`pmd-sr-menu-item ${cls}`, text, () => {
      closeMenu(p, false);
      run();
    });
    b.setAttribute('role', checked === undefined ? 'menuitem' : 'menuitemradio');
    if (checked !== undefined) b.setAttribute('aria-checked', checked ? 'true' : 'false');
    return b;
  };
  menu.append(
    item('pmd-sr-menu-url', 'Open a web address…', () => showStart(p, true)),
    item('pmd-sr-menu-pdf', 'Open a PDF…', () => pickPdf(p)),
    item('pmd-sr-menu-paste', 'Paste text…', () => openPaste(p)),
    el('div', 'pmd-sr-menu-sep'),
    el('div', 'pmd-sr-menu-label', 'Insert as card takes'),
    item('pmd-sr-menu-whole', 'Whole paragraphs', () => setMode(p, 'paragraphs'), p.mode === 'paragraphs'),
    item('pmd-sr-menu-context', 'Marked text + context', () => setMode(p, 'context'), p.mode === 'context'),
  );
  if (p.browserUrl) menu.append(el('div', 'pmd-sr-menu-sep'), item('pmd-sr-menu-browser', 'Open in browser', () => (p.deps.openExternal ?? defaultOpenExternal)(p.browserUrl)));
  menu.hidden = false;
  part(p, 'pmd-sr-menu-btn').setAttribute('aria-expanded', 'true');
  menu.querySelector<HTMLButtonElement>('.pmd-sr-menu-item')?.focus();
  menu.onkeydown = (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('.pmd-sr-menu-item'));
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    items[(at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
  };
}

function closeMenu(p: Panel, refocus: boolean): void {
  const menu = part(p, 'pmd-sr-menu');
  if (menu.hidden) return;
  menu.hidden = true;
  part(p, 'pmd-sr-menu-btn').setAttribute('aria-expanded', 'false');
  if (refocus) part(p, 'pmd-sr-menu-btn').focus();
}

// ----------------------------------------------------------- sources

const PASTE_ADVICE = /\s*(?:Copy the article from your browser and paste it here|Paste the (?:article|full) text(?: instead| here)?(?: to cut (?:it|more))?)\.?\s*$/i;

/** The lookup's messages end with advice for the Card from URL dialog
 *  ("paste it here"); the reader offers its own way on instead. */
export function readerMessage(msg: string): string {
  const base = msg.replace(PASTE_ADVICE, '').trim();
  const lead = base ? (/[.!?]$/.test(base) ? base : `${base}.`) : 'The text could not be read.';
  return `${lead} Open it in your browser, or copy the text there and use Paste text.`;
}

function setFoot(p: Panel, text: string): void {
  part(p, 'pmd-sr-foot').textContent = text;
}

function updateFoot(p: Panel): void {
  if (p.state !== 'article') return;
  const what = p.mode === 'context' ? 'Insert takes marked text + context' : 'Insert takes whole paragraphs';
  setFoot(p, [p.origin?.label ?? '', what].filter(Boolean).join(' · '));
}

function setBrowserUrl(p: Panel, url: string): void {
  p.browserUrl = /^https?:\/\//i.test(url) ? url : '';
}

function resetArticle(p: Panel): void {
  p.meta = null;
  p.origin = null;
  p.paragraphs = [];
  p.marks = new Map();
  p.history.clear();
  p.cuts = [];
  p.cutCursor = -1;
  p.find = { matches: [], current: 0 };
  clearFindHighlights();
  updateCutCounter(p);
  part(p, 'pmd-sr-bar').hidden = true;
}

async function load(p: Panel, req: ReaderRequest): Promise<void> {
  const gen = ++p.gen;
  resetArticle(p);
  p.claimFocus = 'article' in req;
  if ('article' in req) {
    setBrowserUrl(p, req.article.meta.url);
    showArticle(p, req.article, req.origin);
    return;
  }
  const fetcher = p.deps.fetcher === undefined ? desktopFetcher() : p.deps.fetcher;
  const now = p.deps.now ?? new Date();
  if ('pdf' in req) {
    setBrowserUrl(p, '');
    showLoading(p, 'Reading the PDF…');
    try {
      const resolved = await resolvePdfBytes(
        { fetch: fetcher ?? offline, now, pdfText: p.deps.pdfText, progress: (m) => gen === p.gen && panel === p && showLoading(p, m) },
        req.pdf,
        '',
        now,
      );
      if (gen !== p.gen || panel !== p) return;
      if (!resolved.article.meta.title) resolved.article.meta.title = req.name.replace(/\.pdf$/i, '');
      setBrowserUrl(p, resolved.article.meta.url);
      showArticle(p, resolved.article, resolved.origin);
    } catch (err) {
      if (gen !== p.gen || panel !== p) return;
      showError(p, readerMessage(err instanceof Error ? err.message : 'This file could not be read as a PDF.'));
    }
    return;
  }
  const source = req.source.trim();
  setBrowserUrl(p, browserUrlFor(source));
  if (!source) {
    showError(p, 'Give a web address, DOI or paper id to read.');
    return;
  }
  const id = identifySource(source);
  if (id.kind === 'text') {
    showError(p, 'That is not a web address or paper id. Use Paste text to read text you copied.');
    return;
  }
  if (!fetcher) {
    showError(p, 'This edition cannot fetch web pages. Open the page in your browser, copy the article and use Paste text.');
    return;
  }
  showLoading(p, 'Reading the article…');
  try {
    const resolved = await resolveSource(id, {
      fetch: fetcher,
      now,
      pdfText: p.deps.pdfText,
      progress: (m) => {
        if (gen === p.gen && panel === p) showLoading(p, m);
      },
    });
    if (gen !== p.gen || panel !== p) return;
    if (!resolved) {
      showError(p, 'Nothing matched that. Try the article’s web address.');
      return;
    }
    if (resolved.article.meta.url) setBrowserUrl(p, resolved.article.meta.url);
    showArticle(p, resolved.article, resolved.origin);
  } catch (err) {
    if (gen !== p.gen || panel !== p) return;
    const msg = err instanceof ResolveError ? err.message : `Could not read the source (${err instanceof Error ? err.message : String(err)}).`;
    showError(p, readerMessage(msg));
  }
}

function pickPdf(p: Panel): void {
  part<HTMLInputElement>(p, 'pmd-sr-file').click();
}

/** A local PDF (the picker or a drop) into the reader. */
async function openPdfFile(p: Panel, file: File): Promise<void> {
  if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') {
    showToast('Only PDF files open in the reader. For other text, use Paste text.');
    return;
  }
  if (file.size > MAX_PDF_FILE) {
    showToast('That PDF is over 25 MB. Open it, copy the text and use Paste text.');
    return;
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (panel !== p) return;
  p.request = { pdf: bytes, name: file.name };
  void load(p, p.request);
}

function openPaste(p: Panel): void {
  openPasteDialog(
    (article) => {
      if (panel !== p) return;
      const req: ReaderRequest = { article, origin: { kind: 'pasted', label: 'Pasted text', note: '' } };
      p.request = req;
      void load(p, req);
    },
    { now: p.deps.now, url: p.state === 'error' ? p.browserUrl : '' },
  );
}

// ---------------------------------------------------------------- states

function setState(p: Panel, s: State): void {
  p.state = s;
  p.root.dataset['state'] = s;
}

/** The start page: an address box, a PDF, pasted text. With `keep`, an
 *  article already open stays (Back returns to it). */
function showStart(p: Panel, focus: boolean): void {
  const hadArticle = p.state === 'article' && p.meta !== null;
  const saved = hadArticle ? part(p, 'pmd-sr-body').firstElementChild : null;
  const savedState = p.state;
  // A load still running would replace this page when it lands: drop it.
  if (savedState === 'loading') p.gen++;
  setState(p, 'empty');
  const box = el('div', 'pmd-sr-start');
  box.append(el('p', 'pmd-sr-start-title', 'Open a source to read beside your document'));
  const form = el('form', 'pmd-sr-start-form');
  const input = el('input', 'pmd-sr-start-input');
  input.type = 'text';
  input.placeholder = 'https://…, a DOI, or an arXiv or PubMed id';
  input.setAttribute('aria-label', 'Web address, DOI or paper id');
  input.autocomplete = 'off';
  input.spellcheck = false;
  const go = el('button', 'pmd-sr-btn pmd-sr-btn-primary pmd-sr-start-go', 'Open');
  go.type = 'submit';
  form.append(input, go);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const v = input.value.trim();
    if (!v) {
      input.focus();
      return;
    }
    const req: ReaderRequest = { source: v };
    p.request = req;
    void load(p, req);
  });
  const or = el('div', 'pmd-sr-start-or');
  or.append(
    button('pmd-sr-btn pmd-sr-start-pdf', 'Open a PDF…', () => pickPdf(p), 'Choose a PDF on this computer (or drop one on the panel)'),
    button('pmd-sr-btn pmd-sr-start-paste', 'Paste text…', () => openPaste(p), 'Paste an article you copied, and fill in its cite'),
  );
  box.append(form, or, el('p', 'pmd-sr-start-hint', 'Or drop a PDF anywhere on this panel.'));
  if (saved) {
    box.append(
      button('pmd-sr-btn pmd-sr-start-back', 'Back to the article', () => {
        setState(p, savedState);
        part(p, 'pmd-sr-body').replaceChildren(saved);
        updateFoot(p);
        renderAllParas(p);
      }),
    );
  } else {
    resetArticle(p);
  }
  part(p, 'pmd-sr-body').replaceChildren(box);
  part(p, 'pmd-sr-bar').hidden = true;
  setFoot(p, '');
  if (focus) setTimeout(() => input.focus(), 0);
}

function showLoading(p: Panel, msg: string): void {
  setState(p, 'loading');
  const box = el('div', 'pmd-sr-status');
  box.setAttribute('role', 'status');
  box.append(el('span', 'pmd-sr-spinner'), el('span', 'pmd-sr-status-text', msg));
  part(p, 'pmd-sr-body').replaceChildren(box);
  setFoot(p, '');
}

function showError(p: Panel, msg: string): void {
  setState(p, 'error');
  const box = el('div', 'pmd-sr-error');
  box.setAttribute('role', 'alert');
  box.append(el('p', 'pmd-sr-error-title', 'The text could not be read here'), el('p', 'pmd-sr-error-msg', msg));
  const actions = el('div', 'pmd-sr-error-actions');
  if (p.browserUrl) {
    const url = p.browserUrl;
    actions.append(button('pmd-sr-btn pmd-sr-btn-primary pmd-sr-error-open', 'Open in browser', () => (p.deps.openExternal ?? defaultOpenExternal)(url)));
  }
  actions.append(button('pmd-sr-btn pmd-sr-error-paste', 'Paste text…', () => openPaste(p)));
  const req = p.request;
  if (req && 'source' in req && req.source.trim()) actions.append(button('pmd-sr-btn pmd-sr-error-retry', 'Try again', () => void load(p, req)));
  box.append(actions);
  part(p, 'pmd-sr-body').replaceChildren(box);
  setFoot(p, '');
  if (mayTakeFocus(p)) (actions.querySelector('button') as HTMLButtonElement | null)?.focus();
}

/** A slow load must not pull focus out of the document the user went back
 *  to: the reader takes focus only when nothing else has it, when focus is
 *  already in the reader, or right after the user opened it (`p.claimFocus`). */
function mayTakeFocus(p: Panel): boolean {
  const a = document.activeElement;
  return p.claimFocus || !a || a === document.body || p.root.contains(a);
}

function showArticle(p: Panel, article: ResolvedArticle, origin: SourceOrigin): void {
  // Every paragraph is shown: the extractor's "unchecked" ones (header lines,
  // short PDF lines) are only unticked in Card from URL, never hidden. A
  // paste's header lines ("By Ann Lee", the date) were read into the cite.
  const paragraphs = readerParagraphs(article.paragraphs, origin.kind === 'pasted' ? article.unchecked : []);
  if (paragraphs.length === 0) {
    showError(p, readerMessage('No free text was found (it may be paywalled, or a PDF that cannot be read).'));
    return;
  }
  setState(p, 'article');
  p.meta = { ...article.meta, authors: article.meta.authors.map((a) => ({ ...a })) };
  p.origin = origin;
  p.paragraphs = paragraphs;

  const art = el('article', 'pmd-sr-article');
  const cite = citeLine({
    meta: () => p.meta!,
    update: (m) => {
      p.meta = m;
      renderHeadline(p);
      setBrowserUrl(p, m.url);
    },
    options: () => citeOptions(p.deps.now ?? new Date()),
    now: () => p.deps.now ?? new Date(),
  });
  p.refreshCite = cite.refresh;
  art.appendChild(cite.root);
  art.appendChild(el('div', 'pmd-sr-headline'));
  // Abstract only: say so (the full text may be in the browser, through a library).
  if (origin.kind === 'abstract') art.appendChild(el('p', 'pmd-sr-note', 'Only the abstract is free. The full text may open in your browser or through your library.'));
  const text = el('div', 'pmd-sr-text');
  paragraphs.forEach((_t, i) => text.appendChild(renderPara(p, i, new Map())));
  art.appendChild(text);
  part(p, 'pmd-sr-body').replaceChildren(art);
  renderHeadline(p);
  part(p, 'pmd-sr-scroll').scrollTop = 0;
  refreshBarTitles(p);
  updateFoot(p);
  // A find bar left open searches the new text, not the old count.
  if (!part(p, 'pmd-sr-find').hidden) runFind(p, part<HTMLInputElement>(p, 'pmd-sr-find-input').value, false);
  if (mayTakeFocus(p)) part(p, 'pmd-sr-scroll').focus({ preventScroll: true });
}

/** Title, byline and dateline from the cite fields (they follow edits). */
function renderHeadline(p: Panel): void {
  const box = p.root.querySelector<HTMLElement>('.pmd-sr-headline');
  const meta = p.meta;
  if (!box || !meta) return;
  box.replaceChildren();
  if (meta.title.trim()) box.appendChild(el('h1', 'pmd-sr-title', meta.title.trim()));
  const names = bylineNames(meta);
  if (names) box.appendChild(el('p', 'pmd-sr-byline', `By ${names}`));
  const line = [meta.date ? formatCiteDate(meta.date, 'long') : '', meta.publication.trim()].filter(Boolean).join(' · ');
  if (line) box.appendChild(el('p', 'pmd-sr-dateline', line));
}

function renderPara(p: Panel, i: number, cutSpans: Map<number, Span[]>): HTMLElement {
  const para = el('p', 'pmd-sr-para');
  para.dataset['para'] = String(i);
  const cut = cutSpans.get(i);
  if (cut?.length) {
    para.classList.add('pmd-sr-para-cut');
    para.title = 'You cut a card from this paragraph';
  }
  for (const s of segments(p.paragraphs[i]!, p.marks.get(i), cut)) {
    if (!s.underline && !s.highlight && !s.cut) {
      para.appendChild(document.createTextNode(s.text));
      continue;
    }
    const span = el('span', [s.underline ? 'pmd-sr-u' : '', s.highlight ? 'pmd-sr-hl' : '', s.cut ? 'pmd-sr-cut' : ''].filter(Boolean).join(' '), s.text);
    para.appendChild(span);
  }
  return para;
}

function rerender(p: Panel, indices: Iterable<number>): void {
  const text = p.root.querySelector<HTMLElement>('.pmd-sr-text');
  if (!text) return;
  const cuts = cutSpansByPara(p.cuts);
  for (const i of indices) {
    const old = text.querySelector<HTMLElement>(`.pmd-sr-para[data-para="${i}"]`);
    if (old) old.replaceWith(renderPara(p, i, cuts));
  }
  if (!part(p, 'pmd-sr-find').hidden) paintFind(p, false);
}

function renderAllParas(p: Panel): void {
  rerender(
    p,
    p.paragraphs.map((_t, i) => i),
  );
}

// ------------------------------------------------------------- selection

function paraOf(node: Node | null, root: HTMLElement): HTMLElement | null {
  let n: Node | null = node;
  while (n && n !== root) {
    if (n instanceof HTMLElement && n.classList.contains('pmd-sr-para')) return n;
    n = n.parentNode;
  }
  return null;
}

/** A DOM boundary as a reader point (characters from the paragraph's start). */
function pointOf(node: Node, offset: number, text: HTMLElement): ReaderPoint | null {
  const para = paraOf(node, text);
  if (!para) return null;
  const r = document.createRange();
  r.selectNodeContents(para);
  r.setEnd(node, offset);
  return { para: Number(para.dataset['para']), offset: r.toString().length };
}

/** The reader selection, or null when there is none in the text. A
 *  selection running past the text's first or last paragraph is clipped. */
function readerSelection(p: Panel): ReaderRange | null {
  const text = p.root.querySelector<HTMLElement>('.pmd-sr-text');
  const sel = document.getSelection();
  if (!text || !sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  if (!text.contains(range.commonAncestorContainer) && !range.intersectsNode(text)) return null;
  const paras = text.querySelectorAll<HTMLElement>('.pmd-sr-para');
  if (paras.length === 0) return null;
  const start = boundaryPoint(p, paras, range.startContainer, range.startOffset, 'start');
  const end = boundaryPoint(p, paras, range.endContainer, range.endOffset, 'end');
  if (!start || !end) return null;
  const r: ReaderRange = { start, end };
  return isEmptyRange(r, p.paragraphs) ? null : orderedRange(r);
}

/**
 * A selection boundary as a reader point. Inside a paragraph: its offset.
 * Between paragraphs, or outside the text (a drag that ends in the margin
 * or past the article): the nearest paragraph edge on the selection's side,
 * so the selection never grows past what it covers.
 */
function boundaryPoint(p: Panel, paras: NodeListOf<HTMLElement>, node: Node, offset: number, side: 'start' | 'end'): ReaderPoint | null {
  const inside = pointOf(node, offset, part(p, 'pmd-sr-text'));
  if (inside) return inside;
  const where = (para: HTMLElement): number => {
    const r = document.createRange();
    r.selectNodeContents(para);
    try {
      return r.comparePoint(node, offset);
    } catch {
      return 1;
    }
  };
  if (side === 'start') {
    // The first paragraph that begins at or after the boundary.
    for (const para of Array.from(paras)) if (where(para) <= 0) return { para: Number(para.dataset['para']), offset: 0 };
    return null;
  }
  // The last paragraph that ends at or before the boundary.
  const list = Array.from(paras);
  for (let i = list.length - 1; i >= 0; i--) {
    const para = list[i]!;
    if (where(para) >= 0) {
      const n = Number(para.dataset['para']);
      return { para: n, offset: p.paragraphs[n]!.length };
    }
  }
  return null;
}

function domPoint(para: HTMLElement, offset: number): { node: Node; offset: number } {
  const walker = document.createTreeWalker(para, NodeFilter.SHOW_TEXT);
  let left = offset;
  let n = walker.nextNode();
  let lastText: Node | null = null;
  while (n) {
    const len = n.textContent?.length ?? 0;
    if (left <= len) return { node: n, offset: left };
    left -= len;
    lastText = n;
    n = walker.nextNode();
  }
  return lastText ? { node: lastText, offset: lastText.textContent?.length ?? 0 } : { node: para, offset: para.childNodes.length };
}

/** A DOM range over reader characters, or null when the paragraphs are not shown. */
function domRange(p: Panel, r: ReaderRange): Range | null {
  const text = p.root.querySelector<HTMLElement>('.pmd-sr-text');
  if (!text) return null;
  const a = text.querySelector<HTMLElement>(`.pmd-sr-para[data-para="${r.start.para}"]`);
  const b = text.querySelector<HTMLElement>(`.pmd-sr-para[data-para="${r.end.para}"]`);
  if (!a || !b) return null;
  const s = domPoint(a, r.start.offset);
  const e = domPoint(b, r.end.offset);
  const range = document.createRange();
  range.setStart(s.node, s.offset);
  range.setEnd(e.node, e.offset);
  return range;
}

function restoreSelection(p: Panel, r: ReaderRange): void {
  const sel = document.getSelection();
  const range = domRange(p, r);
  if (!sel || !range) return;
  sel.removeAllRanges();
  sel.addRange(range);
}

function selectAllText(p: Panel): void {
  if (p.paragraphs.length === 0) return;
  restoreSelection(p, wholeRange(p.paragraphs));
  placeBar(p);
}

const toRect = (r: DOMRect | Rect, o: { top: number; left: number }): Rect => ({ top: r.top - o.top, left: r.left - o.left, right: r.right - o.left, bottom: r.bottom - o.top });

/** Show the floating bar beside the selection (placeBarBox decides where). */
function placeBar(p: Panel): void {
  if (panel !== p) return;
  const bar = part(p, 'pmd-sr-bar');
  const r = p.state === 'article' ? readerSelection(p) : null;
  if (!r) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  const sel = document.getSelection();
  const box = p.root.getBoundingClientRect();
  const scrollBox = part(p, 'pmd-sr-scroll').getBoundingClientRect();
  const rects = sel && sel.rangeCount ? Array.from(sel.getRangeAt(0).getClientRects()).map((x) => toRect(x, box)) : [];
  const area = toRect(scrollBox, box);
  const spot = placeBarBox(rects, area, { width: bar.offsetWidth || 320, height: bar.offsetHeight || 36 });
  bar.dataset['side'] = spot.side;
  bar.style.top = `${spot.top}px`;
  bar.style.left = `${spot.left}px`;
}

// ------------------------------------------------------------------ marks

function touched(r: ReaderRange): number[] {
  const out: number[] = [];
  for (let i = r.start.para; i <= r.end.para; i++) out.push(i);
  return out;
}

function setMarks(p: Panel, next: ReaderMarks, record: boolean): void {
  if (next === p.marks) return;
  if (record) p.history.record(p.marks);
  const changed = changedParas(p.marks, next);
  p.marks = next;
  rerender(p, changed);
}

function markSelection(p: Panel, kind: MarkKind): void {
  const r = readerSelection(p);
  if (!r) {
    showToast('Select text in the reader first.');
    return;
  }
  refreshBarTitles(p);
  setMarks(p, toggleMark(p.marks, kind, p.paragraphs, r), true);
  restoreSelection(p, r);
  placeBar(p);
}

function clearSelectionMarks(p: Panel): void {
  const r = readerSelection(p);
  if (!r) return;
  setMarks(p, clearMarks(p.marks, p.paragraphs, r), true);
  restoreSelection(p, r);
  placeBar(p);
}

/** The reader's own undo: its marks only, never the document. */
function undoMarks(p: Panel): void {
  const r = readerSelection(p);
  const prev = p.history.undo(p.marks);
  if (!prev) return;
  setMarks(p, prev, false);
  if (r) restoreSelection(p, r);
}

function redoMarks(p: Panel): void {
  const r = readerSelection(p);
  const next = p.history.redo(p.marks);
  if (!next) return;
  setMarks(p, next, false);
  if (r) restoreSelection(p, r);
}

// ------------------------------------------------------------------- find

interface HighlightRegistryLike {
  set(name: string, h: unknown): void;
  delete(name: string): void;
}

function highlightApi(): { registry: HighlightRegistryLike; make: (ranges: Range[]) => unknown } | null {
  const g = globalThis as unknown as { CSS?: { highlights?: HighlightRegistryLike }; Highlight?: new (...r: Range[]) => unknown };
  if (!g.CSS?.highlights || typeof g.Highlight !== 'function') return null;
  const H = g.Highlight;
  return { registry: g.CSS.highlights, make: (ranges) => new H(...ranges) };
}

function clearFindHighlights(): void {
  const api = highlightApi();
  api?.registry.delete('pmd-sr-find');
  api?.registry.delete('pmd-sr-find-current');
}

function openFind(p: Panel): void {
  const bar = part(p, 'pmd-sr-find');
  const input = part<HTMLInputElement>(p, 'pmd-sr-find-input');
  bar.hidden = false;
  // A selection of a few words seeds the search, as in a browser.
  const sel = document.getSelection()?.toString().trim() ?? '';
  if (sel && sel.length <= 80 && !sel.includes('\n') && readerSelection(p)) input.value = sel;
  input.focus();
  input.select();
  runFind(p, input.value, true);
}

function closeFind(p: Panel, refocus: boolean): void {
  const bar = part(p, 'pmd-sr-find');
  if (bar.hidden) return;
  bar.hidden = true;
  const m = p.find.matches[p.find.current];
  clearFindHighlights();
  if (refocus) {
    part(p, 'pmd-sr-scroll').focus({ preventScroll: true });
    // The match found stays selected, ready to mark or insert.
    if (m) {
      restoreSelection(p, { start: { para: m.para, offset: m.from }, end: { para: m.para, offset: m.to } });
      placeBar(p);
    }
  }
}

function runFind(p: Panel, query: string, scroll: boolean): void {
  p.find.matches = p.state === 'article' ? findMatches(p.paragraphs, query) : [];
  p.find.current = 0;
  paintFind(p, scroll);
}

function stepFind(p: Panel, dir: 1 | -1): void {
  const n = p.find.matches.length;
  if (n === 0) return;
  p.find.current = (p.find.current + dir + n) % n;
  paintFind(p, true);
}

function paintFind(p: Panel, scroll: boolean): void {
  const { matches, current } = p.find;
  const query = part<HTMLInputElement>(p, 'pmd-sr-find-input').value;
  const count = part(p, 'pmd-sr-find-count');
  count.textContent = matchLabel(matches.length, current, query);
  part(p, 'pmd-sr-find').classList.toggle('pmd-sr-find-none', !!query.trim() && matches.length === 0);
  part(p, 'pmd-sr-find').dataset['current'] = matches.length ? String(current) : '';
  const toRange = (m: FindMatch): Range | null => domRange(p, { start: { para: m.para, offset: m.from }, end: { para: m.para, offset: m.to } });
  const api = highlightApi();
  if (api) {
    const all = matches.map(toRange).filter((r): r is Range => r !== null);
    api.registry.set('pmd-sr-find', api.make(all));
    const cur = matches[current] ? toRange(matches[current]!) : null;
    if (cur) api.registry.set('pmd-sr-find-current', api.make([cur]));
    else api.registry.delete('pmd-sr-find-current');
  }
  const m = matches[current];
  if (scroll && m) {
    const para = p.root.querySelector<HTMLElement>(`.pmd-sr-para[data-para="${m.para}"]`);
    const r = toRange(m);
    const scroller = part(p, 'pmd-sr-scroll');
    const rect = r?.getBoundingClientRect();
    const box = scroller.getBoundingClientRect();
    if (rect && rect.height > 0) {
      if (rect.top < box.top + 40 || rect.bottom > box.bottom - 40) scroller.scrollTop += rect.top - box.top - box.height / 3;
    } else {
      para?.scrollIntoView?.({ block: 'center' });
    }
  }
}

// ------------------------------------------------------------- cut cards

function updateCutCounter(p: Panel): void {
  const n = p.cuts.filter((c) => c.live).length;
  const b = part<HTMLButtonElement>(p, 'pmd-sr-cuts');
  b.hidden = n === 0;
  b.textContent = cutLabel(n);
  b.setAttribute('aria-label', `${cutLabel(n)}. Go to the next one.`);
}

/** Scroll to the next cut passage (in reading order, wrapping). */
function jumpToCut(p: Panel): void {
  const live = p.cuts
    .filter((c) => c.live)
    .map((c) => Math.min(...c.spans.keys()))
    .sort((a, b) => a - b);
  if (live.length === 0) return;
  p.cutCursor = (p.cutCursor + 1) % live.length;
  const para = p.root.querySelector<HTMLElement>(`.pmd-sr-para[data-para="${live[p.cutCursor]}"]`);
  if (!para) return;
  para.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  para.classList.remove('pmd-sr-flash');
  void para.offsetWidth;
  para.classList.add('pmd-sr-flash');
  p.root.dataset['cutAt'] = String(live[p.cutCursor]);
}

/** Untint passages whose card left the document (Undo, a delete), and
 *  tint them again when it comes back (Redo). Each view's document is
 *  read only when it changed since the last look. */
function checkCuts(p: Panel): void {
  if (panel !== p || p.cuts.length === 0) return;
  const changed = new Set<number>();
  const views = new Set(p.cuts.map((c) => c.view));
  for (const v of views) {
    if (v.isDestroyed) continue;
    const doc = v.state.doc;
    if (p.checkedDoc.get(v) === doc) continue;
    p.checkedDoc.set(v, doc);
    const mine = p.cuts.filter((c) => c.view === v);
    const live = liveSignatures(doc, mine.map((c) => c.signature));
    for (const c of mine) {
      const now = live.has(c.signature);
      if (now === c.live) continue;
      c.live = now;
      for (const k of c.spans.keys()) changed.add(k);
    }
  }
  if (changed.size) {
    rerender(p, changed);
    updateCutCounter(p);
  }
}

/** Run the cut check now (tests; the panel runs it on a timer). */
export function checkSourceReaderCuts(): void {
  if (panel) checkCuts(panel);
}

// ----------------------------------------------------------------- insert

const NOT_INSERTED: Record<Exclude<InsertResult, 'ok'>, string> = {
  'read-mode': 'This document is in read mode. Leave read mode to insert the card.',
  refused: 'This document can’t be edited here, so the card was not inserted.',
};

/**
 * Insert the selection as a card at the document's cursor. In "Marked
 * text + context" with nothing selected, every marked paragraph goes in.
 */
export function insertSelection(p: Panel | null = panel): InsertResult | 'no-selection' | 'no-document' {
  if (!p || p.state !== 'article' || !p.meta) return 'no-selection';
  let r = readerSelection(p);
  if (!r && p.mode === 'context' && hasMarks(p.marks)) r = wholeRange(p.paragraphs);
  if (!r) {
    showToast(p.mode === 'context' ? 'Select text, or mark some, in the reader first.' : 'Select the text to cut in the reader first.');
    return 'no-selection';
  }
  const view = currentView(p);
  if (!view) {
    showToast('Open a document to insert the card into.');
    return 'no-document';
  }
  const plan = planReaderCard(p.paragraphs, r, p.marks, p.mode);
  return insertPlanned(p, p.meta, view, plan);
}

/**
 * Where the next card goes: at the caret, except that while the caret is
 * still in the card the reader cut last (its tag, typed or not), the next
 * card goes after that one, so cards cut in a row keep their order.
 */
function insertPos(p: Panel, view: EditorView): number {
  const sel = view.state.selection;
  const last = p.cuts[p.cuts.length - 1];
  if (!last || last.view !== view) return sel.head;
  const $h = sel.$head;
  for (let d = $h.depth; d > 0; d--) {
    const n = $h.node(d);
    if (n.type.name !== 'card') continue;
    return cardSignature(n) === last.signature ? $h.after(d) : sel.head;
  }
  return sel.head;
}

function insertPlanned(p: Panel, meta: ArticleMeta, view: EditorView, plan: ReturnType<typeof planReaderCard>): InsertResult | 'no-selection' {
  const card = buildPlannedCard(
    { meta, paragraphs: p.paragraphs, marks: p.marks, opts: citeOptions(p.deps.now ?? new Date()), highlightColor: settings.get('lastHighlightColor') || 'yellow' },
    plan,
  );
  if (!card) return 'no-selection';
  const result = insertCardsNear(view, [card], insertPos(p, view));
  if (result !== 'ok') {
    showToast(NOT_INSERTED[result]);
    return result;
  }
  const spans = plannedSpans(p.paragraphs, plan);
  p.cuts.push({ spans, signature: cardSignature(card), live: true, view });
  p.checkedDoc.set(view, view.state.doc);
  rerender(p, spans.keys());
  updateCutCounter(p);
  document.getSelection()?.removeAllRanges();
  part(p, 'pmd-sr-bar').hidden = true;
  // The caret is in the empty tag: type it straight away.
  view.focus();
  return 'ok';
}

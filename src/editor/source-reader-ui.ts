/**
 * Read and cut: a reader panel docked to the right of the editor. It shows
 * an article as clean text (title, byline, date, outlet, paragraphs) so the
 * debater can read a source beside the document and cut a card from it
 * without switching windows.
 *
 * The article is read by the same code Card from URL uses (the desktop's
 * checked page fetcher, `resolveSource`, the article extractor). Only the
 * extracted text is shown, always through `textContent`: no remote HTML,
 * script, style or image ever reaches the page.
 *
 * Select text, then Insert as card (the floating bar or Ctrl+Enter): the
 * card is built by source-reader-card.ts and goes in at the cursor as one
 * undoable step. F9 underlines and F11 highlights in the reader first, so
 * the card arrives already cut. Escape closes the panel.
 *
 * The width is remembered; the panel follows the theme, the body font and
 * the Normal size from Settings, and has no animation under reduced motion.
 */

import type { EditorView } from 'prosemirror-view';
import { settings } from './settings.js';
import { showToast } from './toast.js';
import { promptForText } from './text-prompt.js';
import { getElectronHost } from './host/index.js';
import { formatCiteDate } from './cite-parse.js';
import type { ArticleMeta } from './article-extract.js';
import { ResolveError, resolveSource, type Fetcher, type ResolvedArticle, type SourceOrigin } from './card-resolve.js';
import { identifySource } from './source-id.js';
import { citeOptions } from './browser-ext/ext-receive.js';
import { insertCardsNear, type InsertResult } from './browser-ext/insert-cards.js';
import { desktopFetcher } from './card-from-url-ui.js';
import {
  buildReaderCard,
  clearMarks,
  isEmptyRange,
  orderedRange,
  readerParagraphs,
  segments,
  toggleMark,
  type MarkKind,
  type ReaderMarks,
  type ReaderPoint,
  type ReaderRange,
} from './source-reader-card.js';
import './source-reader.css';

export type ReaderRequest = { source: string } | { article: ResolvedArticle; origin: SourceOrigin };

export interface SourceReaderDeps {
  /** The page fetcher; default the desktop's (null: web edition, Lite). */
  fetcher?: Fetcher | null;
  openExternal?: (url: string) => void;
  now?: Date;
}

export const WIDTH_KEY = 'pmd-source-reader-width';
const DEFAULT_WIDTH = 440;
const MIN_WIDTH = 300;
/** Never more than this share of the window: the document stays usable. */
const MAX_SHARE = 0.65;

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

type State = 'empty' | 'loading' | 'error' | 'article';

interface Panel {
  root: HTMLElement;
  state: State;
  /** Bumped by every load: a slow answer for an older request is dropped. */
  gen: number;
  fallbackView: EditorView | null;
  deps: SourceReaderDeps;
  /** The article shown (state 'article'). */
  meta: ArticleMeta | null;
  paragraphs: string[];
  marks: ReaderMarks;
  /** The last request, for Try again. */
  request: ReaderRequest | null;
  browserUrl: string;
  /** True while an article shown at once (no fetch) may take focus. */
  claimFocus: boolean;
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

export function closeSourceReader(opts: { refocus?: boolean } = {}): void {
  const p = panel;
  if (!p) return;
  panel = null;
  p.gen++;
  p.cleanup();
  p.root.remove();
  document.body.classList.remove('pmd-sr-open');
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
 * Open the reader on a source (a web address, DOI, arXiv or PubMed id)
 * or on an article already read (the Card from URL dialog). An open panel
 * is reused: the new article replaces the old one.
 */
export function openSourceReader(view: EditorView | null, req: ReaderRequest, deps: SourceReaderDeps = {}): void {
  const p = panel ?? createPanel();
  p.fallbackView = view ?? p.fallbackView;
  p.deps = deps;
  p.request = req;
  void load(p, req);
}

/** The Read and Cut command: ask for the source, then open the reader. */
export async function promptReadAndCut(view: EditorView | null): Promise<void> {
  const source = await promptForText({
    message: 'Read and cut',
    detail: 'The article opens in a reader beside your document. Select text there to cut a card.',
    placeholder: 'https://…, a DOI, or an arXiv or PubMed id',
    okLabel: 'Open',
  });
  if (source) openSourceReader(view, { source });
}

// ------------------------------------------------------------------ panel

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
  const openBtn = button('pmd-sr-head-btn pmd-sr-open-browser', 'Open in browser', () => p.browserUrl && (p.deps.openExternal ?? defaultOpenExternal)(p.browserUrl), 'Open the original page in your browser');
  const closeBtn = button('pmd-sr-head-btn pmd-sr-close', '×', () => closeSourceReader(), 'Close the reader (Esc)');
  closeBtn.setAttribute('aria-label', 'Close the reader');
  head.append(heading, openBtn, closeBtn);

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
  const insertBtn = button('pmd-sr-bar-btn pmd-sr-insert', 'Insert as card', () => insertSelection(p), 'Insert the selected paragraphs as a card at the cursor (Ctrl+Enter)');
  const ulBtn = button('pmd-sr-bar-btn pmd-sr-underline', 'Underline', () => markSelection(p, 'underline'), 'Underline in the reader; the card keeps it (F9)');
  const hlBtn = button('pmd-sr-bar-btn pmd-sr-highlight', 'Highlight', () => markSelection(p, 'highlight'), 'Highlight in the reader; the card keeps it (F11)');
  const clearBtn = button('pmd-sr-bar-btn pmd-sr-clear', 'Clear', () => clearSelectionMarks(p), 'Remove underline and highlight from the selection');
  bar.append(insertBtn, ulBtn, hlBtn, clearBtn);
  // A press on the bar must not take the text selection away.
  bar.addEventListener('mousedown', (e) => e.preventDefault());

  const foot = el('div', 'pmd-sr-foot');

  root.append(grip, head, scroll, bar, foot);

  const p: Panel = {
    root,
    state: 'empty',
    gen: 0,
    fallbackView: null,
    deps: {},
    meta: null,
    paragraphs: [],
    marks: new Map(),
    request: null,
    browserUrl: '',
    claimFocus: false,
    cleanup: () => {},
  };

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

  root.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeSourceReader();
      return;
    }
    if (p.state !== 'article') return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      insertSelection(p);
    } else if (e.key === 'F9' && !mod && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      markSelection(p, 'underline');
    } else if (e.key === 'F11' && !mod && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      markSelection(p, 'highlight');
    }
  });

  const onSelection = (): void => placeBar(p);
  document.addEventListener('selectionchange', onSelection);
  scroll.addEventListener('scroll', onSelection, { passive: true });
  window.addEventListener('resize', onSelection);
  p.cleanup = () => {
    document.removeEventListener('selectionchange', onSelection);
    window.removeEventListener('resize', onSelection);
  };

  document.body.appendChild(root);
  document.body.classList.add('pmd-sr-open');
  panel = p;
  return p;
}

const part = (p: Panel, cls: string): HTMLElement => p.root.querySelector<HTMLElement>(`.${cls}`)!;

const PASTE_ADVICE = /\s*(?:Copy the article from your browser and paste it here|Paste the (?:article|full) text(?: instead| here)?(?: to cut (?:it|more))?)\.?\s*$/i;

/** The lookup's messages end with advice for the Card from URL dialog
 *  ("paste it here"); the reader offers its own way on instead. */
export function readerMessage(msg: string): string {
  const base = msg.replace(PASTE_ADVICE, '').trim();
  const lead = base ? (/[.!?]$/.test(base) ? base : `${base}.`) : 'The text could not be read.';
  return `${lead} Open it in your browser, or paste the text into Card from URL.`;
}

function setFoot(p: Panel, text: string): void {
  part(p, 'pmd-sr-foot').textContent = text;
}

function setBrowserUrl(p: Panel, url: string): void {
  p.browserUrl = url;
  part(p, 'pmd-sr-open-browser').hidden = !url;
}

async function load(p: Panel, req: ReaderRequest): Promise<void> {
  const gen = ++p.gen;
  p.meta = null;
  p.paragraphs = [];
  p.marks = new Map();
  part(p, 'pmd-sr-bar').hidden = true;
  p.claimFocus = 'article' in req;
  if ('article' in req) {
    setBrowserUrl(p, req.article.meta.url);
    showArticle(p, req.article, req.origin);
    return;
  }
  const source = req.source.trim();
  setBrowserUrl(p, browserUrlFor(source));
  const fetcher = p.deps.fetcher === undefined ? desktopFetcher() : p.deps.fetcher;
  if (!source) {
    showError(p, 'Give a web address, DOI or paper id to read.');
    return;
  }
  const id = identifySource(source);
  if (id.kind === 'text') {
    showError(p, 'That is not a web address or paper id. Paste the article into Card from URL instead.');
    return;
  }
  if (!fetcher) {
    showError(p, 'This edition cannot fetch web pages. Open the page in your browser, or paste the article into Card from URL.');
    return;
  }
  showLoading(p, 'Reading the article…');
  try {
    const resolved = await resolveSource(id, {
      fetch: fetcher,
      now: p.deps.now ?? new Date(),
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

function showLoading(p: Panel, msg: string): void {
  p.state = 'loading';
  p.root.dataset['state'] = 'loading';
  const box = el('div', 'pmd-sr-status');
  box.setAttribute('role', 'status');
  box.append(el('span', 'pmd-sr-spinner'), el('span', 'pmd-sr-status-text', msg));
  part(p, 'pmd-sr-body').replaceChildren(box);
  setFoot(p, '');
}

function showError(p: Panel, msg: string): void {
  p.state = 'error';
  p.root.dataset['state'] = 'error';
  const box = el('div', 'pmd-sr-error');
  box.setAttribute('role', 'alert');
  box.append(el('p', 'pmd-sr-error-title', 'The text could not be read here'), el('p', 'pmd-sr-error-msg', msg));
  const actions = el('div', 'pmd-sr-error-actions');
  if (p.browserUrl) {
    const url = p.browserUrl;
    actions.append(button('pmd-sr-btn pmd-sr-btn-primary pmd-sr-error-open', 'Open in browser', () => (p.deps.openExternal ?? defaultOpenExternal)(url)));
  }
  const req = p.request;
  if (req && 'source' in req && req.source.trim()) actions.append(button('pmd-sr-btn pmd-sr-error-retry', 'Try again', () => void load(p, req)));
  if (actions.childElementCount) box.append(actions);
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
  // short PDF lines) are only unticked in Card from URL, never hidden.
  const paragraphs = readerParagraphs(article.paragraphs);
  if (paragraphs.length === 0) {
    showError(p, readerMessage('No free text was found (it may be paywalled, or a PDF that cannot be read).'));
    return;
  }
  p.state = 'article';
  p.root.dataset['state'] = 'article';
  p.meta = { ...article.meta, authors: article.meta.authors.map((a) => ({ ...a })) };
  p.paragraphs = paragraphs;

  const art = el('article', 'pmd-sr-article');
  const { meta } = article;
  if (meta.title.trim()) art.appendChild(el('h1', 'pmd-sr-title', meta.title.trim()));
  const names = bylineNames(meta);
  if (names) art.appendChild(el('p', 'pmd-sr-byline', `By ${names}`));
  const line = [meta.date ? formatCiteDate(meta.date, 'long') : '', meta.publication.trim()].filter(Boolean).join(' · ');
  if (line) art.appendChild(el('p', 'pmd-sr-dateline', line));
  // Abstract only: say so (the full text may be in the browser, through a library).
  if (origin.kind === 'abstract') art.appendChild(el('p', 'pmd-sr-note', 'Only the abstract is free. The full text may open in your browser or through your library.'));
  const text = el('div', 'pmd-sr-text');
  paragraphs.forEach((_t, i) => text.appendChild(renderPara(p, i)));
  art.appendChild(text);
  part(p, 'pmd-sr-body').replaceChildren(art);
  part(p, 'pmd-sr-scroll').scrollTop = 0;
  setFoot(p, [origin.label, 'Select text to cut a card.'].filter(Boolean).join(' · '));
  if (mayTakeFocus(p)) part(p, 'pmd-sr-scroll').focus({ preventScroll: true });
}

function renderPara(p: Panel, i: number): HTMLElement {
  const para = el('p', 'pmd-sr-para');
  para.dataset['para'] = String(i);
  for (const s of segments(p.paragraphs[i]!, p.marks.get(i))) {
    if (!s.underline && !s.highlight) {
      para.appendChild(document.createTextNode(s.text));
      continue;
    }
    const span = el('span', [s.underline ? 'pmd-sr-u' : '', s.highlight ? 'pmd-sr-hl' : ''].filter(Boolean).join(' '), s.text);
    para.appendChild(span);
  }
  return para;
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

function restoreSelection(p: Panel, r: ReaderRange): void {
  const text = p.root.querySelector<HTMLElement>('.pmd-sr-text');
  const sel = document.getSelection();
  if (!text || !sel) return;
  const a = text.querySelector<HTMLElement>(`.pmd-sr-para[data-para="${r.start.para}"]`);
  const b = text.querySelector<HTMLElement>(`.pmd-sr-para[data-para="${r.end.para}"]`);
  if (!a || !b) return;
  const s = domPoint(a, r.start.offset);
  const e = domPoint(b, r.end.offset);
  const range = document.createRange();
  range.setStart(s.node, s.offset);
  range.setEnd(e.node, e.offset);
  sel.removeAllRanges();
  sel.addRange(range);
}

/** Show the floating bar under the selection (above it near the bottom). */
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
  const rects = sel && sel.rangeCount ? Array.from(sel.getRangeAt(0).getClientRects()) : [];
  const lastRect = rects.length ? rects[rects.length - 1]! : null;
  const firstRect = rects.length ? rects[0]! : null;
  const box = p.root.getBoundingClientRect();
  const scrollBox = part(p, 'pmd-sr-scroll').getBoundingClientRect();
  const barH = bar.offsetHeight || 36;
  const barW = bar.offsetWidth || 320;
  let top = lastRect ? lastRect.bottom - box.top + 8 : scrollBox.bottom - box.top - barH - 8;
  if (top + barH > scrollBox.bottom - box.top - 4 && firstRect) top = firstRect.top - box.top - barH - 8;
  top = Math.max(scrollBox.top - box.top + 4, Math.min(top, scrollBox.bottom - box.top - barH - 4));
  let left = lastRect ? lastRect.right - box.left - barW / 2 : 12;
  left = Math.max(8, Math.min(left, box.width - barW - 8));
  bar.style.top = `${Math.round(top)}px`;
  bar.style.left = `${Math.round(left)}px`;
}

function rerender(p: Panel, indices: Iterable<number>): void {
  const text = p.root.querySelector<HTMLElement>('.pmd-sr-text');
  if (!text) return;
  for (const i of indices) {
    const old = text.querySelector<HTMLElement>(`.pmd-sr-para[data-para="${i}"]`);
    if (old) old.replaceWith(renderPara(p, i));
  }
}

function touched(r: ReaderRange): number[] {
  const out: number[] = [];
  for (let i = r.start.para; i <= r.end.para; i++) out.push(i);
  return out;
}

function markSelection(p: Panel, kind: MarkKind): void {
  const r = readerSelection(p);
  if (!r) {
    showToast('Select text in the reader first.');
    return;
  }
  p.marks = toggleMark(p.marks, kind, p.paragraphs, r);
  rerender(p, touched(r));
  restoreSelection(p, r);
  placeBar(p);
}

function clearSelectionMarks(p: Panel): void {
  const r = readerSelection(p);
  if (!r) return;
  p.marks = clearMarks(p.marks, p.paragraphs, r);
  rerender(p, touched(r));
  restoreSelection(p, r);
  placeBar(p);
}

const NOT_INSERTED: Record<Exclude<InsertResult, 'ok'>, string> = {
  'read-mode': 'This document is in read mode. Leave read mode to insert the card.',
  refused: 'This document can’t be edited here, so the card was not inserted.',
};

/** Insert the selection as a card at the document's cursor. */
export function insertSelection(p: Panel | null = panel): InsertResult | 'no-selection' | 'no-document' {
  if (!p || p.state !== 'article' || !p.meta) return 'no-selection';
  const r = readerSelection(p);
  if (!r) {
    showToast('Select the text to cut in the reader first.');
    return 'no-selection';
  }
  const view = currentView(p);
  if (!view) {
    showToast('Open a document to insert the card into.');
    return 'no-document';
  }
  const card = buildReaderCard({
    meta: p.meta,
    paragraphs: p.paragraphs,
    range: r,
    marks: p.marks,
    opts: citeOptions(p.deps.now ?? new Date()),
    highlightColor: settings.get('lastHighlightColor') || 'yellow',
  });
  if (!card) return 'no-selection';
  const result = insertCardsNear(view, [card], view.state.selection.head);
  if (result !== 'ok') {
    showToast(NOT_INSERTED[result]);
    return result;
  }
  document.getSelection()?.removeAllRanges();
  part(p, 'pmd-sr-bar').hidden = true;
  // The caret is in the empty tag: type it straight away.
  view.focus();
  return 'ok';
}

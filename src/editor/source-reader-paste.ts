/**
 * Read and cut: "Paste text". The user pastes an article (plain text, or
 * a page copied from a browser: the HTML flavour is read when present),
 * confirms or types the source address and the cite fields, and the text
 * opens in the reader like a fetched article.
 *
 * The paste is read by the same code Card from URL uses (`readSource`):
 * a pasted page's metadata and header lines ("By Ann Lee", a date) fill
 * the fields; a field the user typed in is never overwritten. Pasted HTML
 * is only parsed for its text, never shown.
 */

import { pushOverlay, popOverlay } from './overlay-stack.js';
import { isBackdropClick } from './backdrop-click.js';
import { armDialogFocus, captureFocusForDialog, installModalKeys } from './text-prompt.js';
import { formatCiteDate } from './cite-parse.js';
import { parseBylineText, parseLooseDate, splitAuthorEntries, type ArticleMeta } from './article-extract.js';
import { readSource } from './card-from-url.js';
import { identifySource } from './source-id.js';
import type { ResolvedArticle } from './card-resolve.js';

const MAX_PASTE_HTML = 5 * 1024 * 1024;

export interface PastedSource {
  /** The plain text as pasted / typed. */
  text: string;
  /** The clipboard's HTML flavour, when the paste had one and the text
   *  was not edited after it. */
  html: string | null;
  /** The fields as the user left them. */
  fields: PasteFields;
}

export interface PasteFields {
  url: string;
  authors: string;
  date: string;
  title: string;
  publication: string;
}

/**
 * The article a paste opens as: the text read by `readSource`, and the
 * cite from the fields (each one the user left blank keeps what the
 * paste itself named). Null when there is no text.
 */
export function pastedArticle(src: PastedSource, now: Date): ResolvedArticle | null {
  const url = src.fields.url.trim();
  const read = readPaste(src.text, src.html, /^https?:\/\//i.test(url) ? url : '', now);
  if (read.paragraphs.length === 0) return null;
  const f = src.fields;
  const meta: ArticleMeta = {
    authors: f.authors.trim() ? splitAuthorEntries(f.authors) : read.meta.authors,
    date: f.date.trim() ? parseLooseDate(f.date, now.getFullYear()) ?? read.meta.date : read.meta.date,
    title: f.title.trim() || read.meta.title,
    publication: f.publication.trim() || read.meta.publication,
    url: url || read.meta.url,
  };
  return { meta, paragraphs: read.paragraphs, unchecked: read.unchecked };
}

/**
 * `readSource`, plus one thing a paste often starts with that it leaves in
 * the text: a byline line on its own ("By Ann Lee and Bo Park") among the
 * first lines, read into the authors and left out of the body.
 */
export function readPaste(text: string, html: string | null, url: string, now: Date): ReturnType<typeof readSource> {
  const read = readSource({ text, html, url }, now);
  if (read.meta.authors.length > 0) return read;
  const at = read.paragraphs.slice(0, 3).findIndex((p) => /^by\s+\p{Lu}/iu.test(p.trim()) && p.split(/\s+/).length <= 16 && !/[.!?]["”]?$/.test(p.trim()));
  if (at < 0) return read;
  const byline = parseBylineText(read.paragraphs[at]!);
  if (byline.entries.length === 0) return read;
  return { ...read, meta: { ...read.meta, authors: byline.entries }, unchecked: [...new Set([...read.unchecked, at])].sort((a, b) => a - b) };
}

/** The fields a paste suggests (what `readPaste` read from it). */
export function suggestedFields(text: string, html: string | null, now: Date): PasteFields {
  const read = readPaste(text, html, '', now);
  const m = read.meta;
  return {
    url: m.url,
    authors: m.authors.map((a) => a.name).join('; '),
    date: m.date ? formatCiteDate(m.date, 'long') : '',
    title: m.title,
    publication: m.publication,
  };
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

let open = false;

export function isPasteDialogOpen(): boolean {
  return open;
}

/**
 * Open the Paste text dialog. `onOpen` gets the article when the user
 * presses Open in reader; nothing happens on Cancel.
 */
export function openPasteDialog(onOpen: (article: ResolvedArticle) => void, opts: { now?: Date; url?: string } = {}): void {
  if (open) return;
  open = true;
  const now = opts.now ?? new Date();
  const restoreFocus = captureFocusForDialog();
  const overlayToken = pushOverlay();

  const overlay = el('div', 'pmd-route-overlay');
  const dialog = el('div', 'pmd-route-dialog pmd-text-prompt-dialog pmd-sr-paste-dialog');
  dialog.appendChild(el('div', 'pmd-route-header', 'Paste text'));
  dialog.appendChild(
    el('div', 'pmd-text-prompt-detail', 'Paste the article (text, or a page copied from your browser). Check the source and cite below; you can still edit the cite in the reader.'),
  );
  const area = el('textarea', 'pmd-text-prompt-input pmd-sr-paste-text');
  area.placeholder = 'Paste the article here';
  area.spellcheck = false;
  area.setAttribute('aria-label', 'Article text');

  const grid = el('div', 'pmd-sr-paste-fields');
  const inputs = {} as Record<keyof PasteFields, HTMLInputElement>;
  const touched = new Set<keyof PasteFields>();
  const rows: Array<[keyof PasteFields, string, string]> = [
    ['url', 'Source URL', 'https://…'],
    ['authors', 'Authors', 'Ann Lee; Bo Park'],
    ['date', 'Date', 'No date (n.d.)'],
    ['title', 'Title', 'Title'],
    ['publication', 'Outlet', 'Publication'],
  ];
  for (const [key, label, ph] of rows) {
    const id = `pmd-sr-paste-${key}`;
    const l = el('label', 'pmd-sr-paste-label', label);
    l.htmlFor = id;
    const i = el('input', `pmd-text-prompt-input pmd-sr-paste-${key}`);
    i.type = 'text';
    i.id = id;
    i.placeholder = ph;
    i.autocomplete = 'off';
    i.spellcheck = false;
    i.addEventListener('input', () => {
      touched.add(key);
      if (key === 'date') i.classList.toggle('pmd-sr-invalid', !!i.value.trim() && !parseLooseDate(i.value, now.getFullYear()));
    });
    inputs[key] = i;
    grid.append(l, i);
  }
  if (opts.url) {
    inputs.url.value = opts.url;
    touched.add('url');
  }
  const status = el('div', 'pmd-sr-paste-status');
  status.setAttribute('aria-live', 'polite');

  const buttons = el('div', 'pmd-text-prompt-buttons');
  const cancelBtn = el('button', 'pmd-route-cancel', 'Cancel');
  cancelBtn.type = 'button';
  const okBtn = el('button', 'pmd-text-prompt-ok', 'Open in reader');
  okBtn.type = 'button';
  buttons.append(cancelBtn, okBtn);
  dialog.append(area, grid, status, buttons);
  overlay.appendChild(dialog);

  let html: string | null = null;
  let htmlText = '';
  let removeKeys = (): void => {};
  const close = (): void => {
    if (!open) return;
    open = false;
    popOverlay(overlayToken);
    overlay.remove();
    removeKeys();
    restoreFocus();
  };

  /** Fill the fields the user has not typed in from what the paste names. */
  const suggest = (): void => {
    const text = area.value;
    if (!text.trim() && !html) return;
    const s = suggestedFields(text, html, now);
    for (const key of Object.keys(inputs) as Array<keyof PasteFields>) {
      if (!touched.has(key)) inputs[key].value = s[key];
    }
  };

  area.addEventListener('paste', (e) => {
    const h = e.clipboardData?.getData('text/html') ?? '';
    const t = e.clipboardData?.getData('text/plain') ?? '';
    // Only into an empty box: a second paste adds to the text natively.
    if (h && h.length <= MAX_PASTE_HTML && identifySource(t).kind === 'text' && area.value.trim() === '') {
      // A copied page: keep its HTML for the metadata and the paragraphs.
      e.preventDefault();
      html = h;
      htmlText = t;
      area.value = t;
    } else {
      html = null;
    }
    setTimeout(suggest, 0);
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  area.addEventListener('input', () => {
    if (html !== null && area.value !== htmlText) html = null;
    status.textContent = '';
    clearTimeout(timer);
    timer = setTimeout(suggest, 250);
  });

  const submit = (): void => {
    const article = pastedArticle(
      { text: area.value, html, fields: { url: inputs.url.value, authors: inputs.authors.value, date: inputs.date.value, title: inputs.title.value, publication: inputs.publication.value } },
      now,
    );
    if (!article) {
      status.textContent = 'Paste the article text first.';
      area.focus();
      return;
    }
    clearTimeout(timer);
    close();
    onOpen(article);
  };

  cancelBtn.addEventListener('click', close);
  okBtn.addEventListener('click', submit);
  overlay.addEventListener('click', (e) => {
    if (isBackdropClick(e, overlay)) close();
  });
  removeKeys = installModalKeys(dialog, overlayToken, (e) => {
    if (e.key === 'Escape') {
      close();
      return true;
    }
    if (e.key === 'Enter' && !e.isComposing && (e.ctrlKey || e.metaKey || e.target instanceof HTMLInputElement)) {
      submit();
      return true;
    }
    return false;
  });
  document.body.appendChild(overlay);
  armDialogFocus(dialog, 'dialog', 'Paste text');
  setTimeout(() => area.focus(), 0);
}

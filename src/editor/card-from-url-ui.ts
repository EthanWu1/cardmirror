/**
 * Card from URL / text — the dialog.
 *
 * Step 1 takes a web address or the article itself (plain text, or a page
 * copied from a browser: the HTML clipboard flavour is used when present).
 * On the desktop a URL is fetched by the main process (article-fetch.ts);
 * the web edition cannot fetch other sites (CORS) and asks for a paste.
 *
 * Step 2 shows what was read, all of it editable: the tag (empty, focused),
 * authors with quals, date, title, publication, URL, a live preview of the
 * cite line, and the body paragraphs with a tick box each. "Insert card"
 * puts tag + cite + body at the cursor as a normal, uncut card.
 *
 * No model is called at any point.
 */

import type { EditorView } from 'prosemirror-view';
import { pushOverlay, popOverlay } from './overlay-stack.js';
import { isBackdropClick } from './backdrop-click.js';
import { armDialogFocus, captureFocusForDialog, installModalKeys } from './text-prompt.js';
import { settings } from './settings.js';
import { isLiteBuild } from './lite.js';
import { formatCiteDate } from './cite-parse.js';
import { parseLooseDate, type ArticleAuthor, type ArticleDate, type ExtractedArticle } from './article-extract.js';
import { buildCard, buildCite, insertCardTransaction, isSingleUrl, readSource, type CiteFields } from './card-from-url.js';
import './card-from-url.css';

interface FetchResult {
  ok: boolean;
  html?: string;
  finalUrl?: string;
  error?: string;
}
type Fetcher = (url: string) => Promise<FetchResult>;

/** The desktop page fetcher, or null (web edition, Lite, older shell). */
function desktopFetcher(): Fetcher | null {
  if (isLiteBuild()) return null;
  const api = (window as unknown as { electronAPI?: { fetchArticle?: Fetcher } }).electronAPI;
  const fn = api?.fetchArticle;
  return typeof fn === 'function' ? (url) => fn.call(api, url) : null;
}

const MAX_PASTE_HTML = 5 * 1024 * 1024;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function input(cls: string, value: string, placeholder: string, label: string): HTMLInputElement {
  const i = el('input', `pmd-text-prompt-input ${cls}`);
  i.type = 'text';
  i.value = value;
  i.placeholder = placeholder;
  i.autocomplete = 'off';
  i.spellcheck = false;
  i.setAttribute('aria-label', label);
  return i;
}

let open = false;

export function openCardFromUrl(view: EditorView): void {
  if (open) return;
  open = true;
  const now = new Date();
  const fetcher = desktopFetcher();
  const restoreFocus = captureFocusForDialog();
  const overlayToken = pushOverlay();

  const overlay = el('div', 'pmd-route-overlay');
  const dialog = el('div', 'pmd-route-dialog pmd-text-prompt-dialog pmd-cfu-dialog');
  const header = el('div', 'pmd-route-header', 'Card from URL or text');
  dialog.appendChild(header);

  // ---- step 1: source
  const sourceStep = el('div', 'pmd-cfu-step');
  const sourceNote = el(
    'div',
    'pmd-text-prompt-detail',
    fetcher
      ? 'Paste a web address, or the article itself (text or a copied web page). The cite is filled in for you; cutting stays yours.'
      : 'Paste the article itself (text or a copied web page). The cite is filled in for you; cutting stays yours.',
  );
  const source = el('textarea', 'pmd-text-prompt-input pmd-cfu-source');
  source.placeholder = fetcher ? 'https://… or paste the article' : 'Paste the article (a web address can go on the first line)';
  source.spellcheck = false;
  source.setAttribute('aria-label', 'Web address or article text');
  const status = el('div', 'pmd-cfu-status');
  status.setAttribute('aria-live', 'polite');
  sourceStep.append(sourceNote, source, status);

  // ---- step 2: preview
  const previewStep = el('div', 'pmd-cfu-step');
  previewStep.hidden = true;

  const buttons = el('div', 'pmd-text-prompt-buttons');
  const backBtn = el('button', 'pmd-route-cancel pmd-cfu-back', 'Back');
  backBtn.type = 'button';
  backBtn.hidden = true;
  const cancelBtn = el('button', 'pmd-route-cancel', 'Cancel');
  cancelBtn.type = 'button';
  const okBtn = el('button', 'pmd-text-prompt-ok', 'Continue');
  okBtn.type = 'button';
  buttons.append(backBtn, cancelBtn, okBtn);

  dialog.append(sourceStep, previewStep, buttons);
  overlay.appendChild(dialog);

  let pastedHtml: string | null = null;
  let pastedText = '';
  let rememberedUrl = '';
  let busy = false;
  let insert: (() => void) | null = null;

  let removeKeys = (): void => {};
  const close = (): void => {
    if (!open) return;
    open = false;
    popOverlay(overlayToken);
    overlay.remove();
    removeKeys();
    restoreFocus();
  };

  const setStatus = (msg: string, tone: 'info' | 'error' = 'info'): void => {
    status.textContent = msg;
    status.classList.toggle('pmd-cfu-status-error', tone === 'error');
  };

  source.addEventListener('paste', (e) => {
    const html = e.clipboardData?.getData('text/html') ?? '';
    const text = e.clipboardData?.getData('text/plain') ?? '';
    const wasEmpty = !source.value.trim();
    if (html && html.length <= MAX_PASTE_HTML && !isSingleUrl(text)) {
      e.preventDefault();
      pastedHtml = html;
      pastedText = text;
      source.value = text;
    } else {
      pastedHtml = null;
    }
    // A paste into an empty box is the whole source: go straight on.
    if (wasEmpty && (text.trim() || html)) setTimeout(() => void advance(), 0);
  });
  source.addEventListener('input', () => {
    if (pastedHtml !== null && source.value !== pastedText) pastedHtml = null;
    setStatus('');
  });

  async function advance(): Promise<void> {
    if (busy) return;
    const value = source.value.trim();
    if (!value && !pastedHtml) {
      setStatus('Paste a web address or the article first.', 'error');
      return;
    }
    let article: ExtractedArticle & { unchecked: number[] };
    if (isSingleUrl(value)) {
      rememberedUrl = value;
      if (!fetcher) {
        setStatus(
          isLiteBuild()
            ? 'This edition does not go online. Paste the article text instead; the address is kept for the cite.'
            : 'The web edition cannot fetch other sites (the browser blocks it). Paste the article text instead; the address is kept for the cite.',
        );
        source.value = '';
        source.focus();
        return;
      }
      busy = true;
      okBtn.disabled = true;
      setStatus('Fetching the page…');
      let res: FetchResult;
      try {
        res = await fetcher(value);
      } catch (err) {
        res = { ok: false, error: `Could not fetch the page (${err instanceof Error ? err.message : String(err)}). Paste the article text instead.` };
      }
      busy = false;
      okBtn.disabled = false;
      if (!open) return;
      if (!res.ok || typeof res.html !== 'string') {
        setStatus(res.error ?? 'Could not fetch the page. Paste the article text instead.', 'error');
        source.value = '';
        source.focus();
        return;
      }
      article = readSource({ text: '', html: res.html, url: res.finalUrl ?? value }, now);
      if (article.paragraphs.length === 0) {
        setStatus('No article text was found on that page. Copy the article from your browser and paste it here.', 'error');
        source.value = '';
        source.focus();
        return;
      }
    } else {
      article = readSource({ text: source.value, html: pastedHtml, url: rememberedUrl }, now);
      if (article.paragraphs.length === 0) {
        setStatus('No text to make a card from.', 'error');
        return;
      }
    }
    setStatus('');
    showPreview(article);
  }

  function showPreview(article: ExtractedArticle & { unchecked: number[] }): void {
    previewStep.replaceChildren();
    const dateFormat = settings.get('citeDateFormat');
    const shortFormat = settings.get('citeShortFormat');
    const { meta } = article;

    const grid = el('div', 'pmd-cfu-fields');
    const row = (label: string, control: HTMLElement): void => {
      const l = el('label', 'pmd-cfu-label', label);
      const id = `pmd-cfu-${label.toLowerCase().replace(/\W+/g, '-')}`;
      control.id = id;
      l.htmlFor = id;
      grid.append(l, control);
    };

    const tag = input('pmd-cfu-tag', '', 'Write the tag', 'Tag');
    row('Tag', tag);

    // Authors: one row each (name + qual), add / remove.
    const authorsBox = el('div', 'pmd-cfu-authors');
    const authors: ArticleAuthor[] = meta.authors.length > 0 ? meta.authors.map((a) => ({ ...a })) : [{ name: '', qual: '' }];
    const renderAuthors = (): void => {
      authorsBox.replaceChildren();
      authors.forEach((a, i) => {
        const r = el('div', 'pmd-cfu-author');
        const name = input('pmd-cfu-author-name', a.name, 'Author', `Author ${i + 1} name`);
        const qual = input('pmd-cfu-author-qual', a.qual, 'Qualifications', `Author ${i + 1} qualifications`);
        name.addEventListener('input', () => {
          a.name = name.value;
          refresh();
        });
        qual.addEventListener('input', () => {
          a.qual = qual.value;
          refresh();
        });
        const rm = el('button', 'pmd-cfu-icon-btn', '×');
        rm.type = 'button';
        rm.title = 'Remove author';
        rm.setAttribute('aria-label', `Remove author ${i + 1}`);
        rm.addEventListener('click', () => {
          authors.splice(i, 1);
          if (authors.length === 0) authors.push({ name: '', qual: '' });
          renderAuthors();
          refresh();
        });
        r.append(name, qual, rm);
        authorsBox.appendChild(r);
      });
      const add = el('button', 'pmd-cfu-link-btn', '+ Add author');
      add.type = 'button';
      add.addEventListener('click', () => {
        authors.push({ name: '', qual: '' });
        renderAuthors();
        refresh();
        const names = authorsBox.querySelectorAll<HTMLInputElement>('.pmd-cfu-author-name');
        names[names.length - 1]?.focus();
      });
      authorsBox.appendChild(add);
    };
    renderAuthors();
    row('Authors', authorsBox);

    let date: ArticleDate | null = meta.date;
    const dateIn = input('pmd-cfu-date', date ? formatCiteDate(date, dateFormat) : '', 'No date (n.d.)', 'Date');
    dateIn.addEventListener('input', () => {
      const v = dateIn.value.trim();
      date = v ? parseLooseDate(v, now.getFullYear()) : null;
      dateIn.classList.toggle('pmd-cfu-invalid', !!v && !date);
      refresh();
    });
    row('Date', dateIn);
    const title = input('pmd-cfu-title', meta.title, 'Title', 'Title');
    row('Title', title);
    const pub = input('pmd-cfu-pub', meta.publication, 'Publication', 'Publication');
    row('Publication', pub);
    const url = input('pmd-cfu-url', meta.url, 'https://…', 'URL');
    row('URL', url);
    for (const i of [title, pub, url]) i.addEventListener('input', () => refresh());

    const citeLabel = el('div', 'pmd-cfu-section-label', 'Cite');
    const citePreview = el('div', 'pmd-cfu-cite-preview');

    const fields = (): CiteFields => ({ authors: authors.filter((a) => a.name.trim()), date, title: title.value, publication: pub.value, url: url.value.trim() });
    function refresh(): void {
      const cite = buildCite(fields(), { shortFormat, dateFormat, now });
      const short = el('span', 'pmd-cfu-cite-short', cite.text.slice(0, cite.shortLength));
      citePreview.replaceChildren(short, document.createTextNode(cite.text.slice(cite.shortLength)));
    }

    // Paragraphs.
    const unchecked = new Set(article.unchecked);
    const parasHead = el('div', 'pmd-cfu-paras-head');
    const parasLabel = el('span', 'pmd-cfu-section-label');
    const allBtn = el('button', 'pmd-cfu-link-btn', 'All');
    allBtn.type = 'button';
    const noneBtn = el('button', 'pmd-cfu-link-btn', 'None');
    noneBtn.type = 'button';
    parasHead.append(parasLabel, allBtn, noneBtn);
    const list = el('div', 'pmd-cfu-paras');
    const boxes: HTMLInputElement[] = [];
    article.paragraphs.forEach((p, i) => {
      const r = el('label', 'pmd-cfu-para');
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = !unchecked.has(i);
      const span = el('span', 'pmd-cfu-para-text', p);
      cb.addEventListener('change', () => {
        r.classList.toggle('pmd-cfu-para-off', !cb.checked);
        count();
      });
      r.classList.toggle('pmd-cfu-para-off', !cb.checked);
      r.append(cb, span);
      list.appendChild(r);
      boxes.push(cb);
    });
    const count = (): void => {
      const on = boxes.filter((b) => b.checked).length;
      parasLabel.textContent = `Text — ${on} of ${boxes.length} paragraph${boxes.length === 1 ? '' : 's'}`;
    };
    const setAll = (v: boolean): void => {
      boxes.forEach((b) => {
        b.checked = v;
        b.closest('label')?.classList.toggle('pmd-cfu-para-off', !v);
      });
      count();
    };
    allBtn.addEventListener('click', () => setAll(true));
    noneBtn.addEventListener('click', () => setAll(false));

    previewStep.append(grid, citeLabel, citePreview, parasHead, list);
    refresh();
    count();

    sourceStep.hidden = true;
    previewStep.hidden = false;
    backBtn.hidden = false;
    okBtn.textContent = 'Insert card';
    insert = () => {
      const f = fields();
      const cite = buildCite(f, { shortFormat, dateFormat, now });
      const paras = article.paragraphs.filter((_p, i) => boxes[i]!.checked);
      const card = buildCard(tag.value, cite, f.url, paras);
      close();
      if (view.isDestroyed) return;
      view.dispatch(insertCardTransaction(view.state, card));
      view.focus();
    };
    tag.focus();
  }

  const back = (): void => {
    insert = null;
    previewStep.hidden = true;
    sourceStep.hidden = false;
    backBtn.hidden = true;
    okBtn.textContent = 'Continue';
    source.focus();
  };

  const primary = (): void => {
    if (insert) insert();
    else void advance();
  };

  backBtn.addEventListener('click', back);
  cancelBtn.addEventListener('click', close);
  okBtn.addEventListener('click', primary);
  overlay.addEventListener('click', (e) => {
    if (isBackdropClick(e, overlay)) close();
  });
  removeKeys = installModalKeys(dialog, overlayToken, (e) => {
    if (e.key === 'Escape') {
      close();
      return true;
    }
    if (e.key === 'Enter' && !e.isComposing) {
      const t = e.target as HTMLElement | null;
      if (e.ctrlKey || e.metaKey) {
        primary();
        return true;
      }
      if (t instanceof HTMLInputElement && t.type === 'text') {
        primary();
        return true;
      }
      // In the source box, Enter on a lone address fetches it; otherwise newline.
      if (t === source && isSingleUrl(source.value.trim())) {
        primary();
        return true;
      }
    }
    return false;
  });

  document.body.appendChild(overlay);
  armDialogFocus(dialog, 'dialog', 'Card from URL or text');
  setTimeout(() => source.focus(), 0);
}

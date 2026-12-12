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
 * The cite style (classic or standard) is picked in the dialog and
 * remembered (settings `citeStyle`), as is the "<<Title>>" line.
 *
 * No model is called at any point.
 */

import type { EditorView } from 'prosemirror-view';
import { pushOverlay, popOverlay } from './overlay-stack.js';
import { isBackdropClick } from './backdrop-click.js';
import { armDialogFocus, captureFocusForDialog, installModalKeys } from './text-prompt.js';
import { settings } from './settings.js';
import { isLiteBuild } from './lite.js';
import { formatCiteDate, type CiteDateFormat, type ShortCiteFormat } from './cite-parse.js';
import { parseLooseDate, type ArticleAuthor, type ArticleDate, type ArticleMeta } from './article-extract.js';
import { buildCard, buildCite, insertCardTransaction, readSource, type CardBuildOptions, type CiteFields } from './card-from-url.js';
import { ResolveError, resolvePdfBytes, resolveSource, type Fetcher, type Resolved, type ResolvedArticle, type SourceOrigin } from './card-resolve.js';
import { identifySource } from './source-id.js';
import { trimQual, type CiteStyle } from './cite-format.js';
import { omitFigureCaption } from './article-text.js';
import { openSourceReader } from './source-reader-ui.js';
import './card-from-url.css';

/** Classic cites: "Smith 24 [… 3-5-2024 …]". */
const SHORT_FORMAT: ShortCiteFormat = 'yy';
const DATE_FORMAT: CiteDateFormat = 'mdy-dash';

/** The cite options every card cut from a source uses: the remembered
 *  style and title line, the classic style's year and date forms. */
export function cardCiteOptions(now: Date): CardBuildOptions {
  return {
    shortFormat: SHORT_FORMAT,
    dateFormat: DATE_FORMAT,
    now,
    style: settings.get('citeStyle'),
    titleLine: settings.get('cardFromUrlTitleLine'),
  };
}

const STYLE_LABELS: Record<CiteStyle, string> = {
  classic: 'Classic: Smith 24 [John Smith, …]',
  standard: 'Standard: John Smith ’24. …',
};

/** The desktop page fetcher, or null (web edition, Lite, older shell). */
export function desktopFetcher(): Fetcher | null {
  if (isLiteBuild()) return null;
  const api = (window as unknown as { electronAPI?: { fetchArticle?: Fetcher } }).electronAPI;
  const fn = api?.fetchArticle;
  return typeof fn === 'function' ? (url, mode) => fn.call(api, url, mode) : null;
}

const MAX_PASTE_HTML = 5 * 1024 * 1024;
/** Local PDFs: the same cap as a fetched one. */
const MAX_PDF_FILE = 25 * 1024 * 1024;
/** Without the desktop fetcher (web, Lite): no lookups, the PDF's own text only. */
const offline: Fetcher = async () => ({ ok: false, error: 'offline' });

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

export function isCardFromUrlOpen(): boolean {
  return open;
}

export interface CardFromUrlOptions {
  /** Put this in the source box and look it up straight away (Research's "Cut a card"). */
  source?: string;
}

export function openCardFromUrl(view: EditorView, opts: CardFromUrlOptions = {}): void {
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
      ? 'Paste a web address, a DOI, an arXiv or PubMed id, a paper’s title, or the article itself — or drop a PDF here. The cite is filled in even when the text is paywalled; cutting stays yours.'
      : 'Paste the article itself (text or a copied web page), or drop a PDF here. The cite is filled in for you; cutting stays yours.',
  );
  const source = el('textarea', 'pmd-text-prompt-input pmd-cfu-source');
  source.placeholder = fetcher ? 'https://…, 10.1234/…, arXiv:2301.01234, PMID 12345678, a title, or paste the article' : 'Paste the article (a web address can go on the first line)';
  source.spellcheck = false;
  source.setAttribute('aria-label', 'Web address, DOI, paper id, title or article text');
  const status = el('div', 'pmd-cfu-status');
  status.setAttribute('aria-live', 'polite');
  const fileRow = el('div', 'pmd-cfu-file-row');
  const fileBtn = el('button', 'pmd-cfu-link-btn pmd-cfu-file-btn', 'Open a PDF…');
  fileBtn.type = 'button';
  const fileInput = el('input');
  fileInput.type = 'file';
  fileInput.accept = 'application/pdf,.pdf';
  fileInput.hidden = true;
  fileInput.setAttribute('aria-label', 'PDF file');
  // Read and cut: the source in the reader panel beside the document instead.
  const readerBtn = el('button', 'pmd-cfu-link-btn pmd-cfu-reader-btn', 'Open in reader');
  readerBtn.type = 'button';
  readerBtn.title = 'Read the article beside your document and cut cards from it there';
  readerBtn.hidden = !fetcher;
  fileRow.append(fileBtn, fileInput, readerBtn);
  sourceStep.append(sourceNote, source, fileRow, status);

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
  /** The cite from the last lookup: kept when the user then pastes the full text. */
  let lookedUp: ArticleMeta | null = null;
  /** Set only by "Paste the full text…": the next pasted text keeps that cite. */
  let keepLookup = false;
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
    if (html && html.length <= MAX_PASTE_HTML && ['text', 'reference'].includes(identifySource(text).kind)) {
      e.preventDefault();
      pastedHtml = html;
      pastedText = text;
      source.value = text;
    } else {
      pastedHtml = null;
    }
    // A paste into an empty box is the whole source: go straight on.
    if (wasEmpty && (text.trim() || html) && identifySource(text).kind !== 'reference') setTimeout(() => void advance(), 0);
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
    const sniffed = identifySource(value);
    const id = pastedHtml && sniffed.kind !== 'reference' ? ({ kind: 'text' } as const) : sniffed;
    if (id.kind !== 'text') {
      if (!fetcher) {
        if (id.kind === 'url') {
          rememberedUrl = id.url;
          setStatus(
            isLiteBuild()
              ? 'This edition does not go online. Paste the article text instead; the address is kept for the cite.'
              : 'The web edition cannot fetch other sites (the browser blocks it). Paste the article text instead; the address is kept for the cite.',
          );
          source.value = '';
          source.focus();
          return;
        }
        if (id.kind !== 'reference') {
          setStatus(
            isLiteBuild()
              ? 'This edition does not go online, so it cannot look papers up. Paste the article text instead.'
              : 'The web edition cannot look papers up (the browser blocks it). Paste the article text instead.',
            'error',
          );
          return;
        }
      } else {
        const resolved = await runResolve(() => resolveSource(id, { fetch: fetcher, progress: (m) => setStatus(m), now }));
        if (!open) return;
        if (resolved === 'failed') {
          if (id.kind === 'url') source.value = '';
          source.focus();
          return;
        }
        if (resolved) {
          lookedUp = resolved.origin.kind === 'page' ? null : resolved.article.meta;
          setStatus('');
          showPreview(resolved.article, resolved.origin);
          return;
        }
        // A title / reference that matched nothing: it is text after all.
      }
    }
    const article = readSource({ text: source.value, html: pastedHtml, url: rememberedUrl }, now);
    if (article.paragraphs.length === 0) {
      setStatus('No text to make a card from.', 'error');
      return;
    }
    let origin: SourceOrigin = { kind: 'pasted', label: '', note: '' };
    if (lookedUp && keepLookup) {
      // Full text pasted after a lookup: the looked-up cite stands.
      article.meta = { ...lookedUp, authors: lookedUp.authors.map((a) => ({ ...a })) };
      article.unchecked = [];
      origin = { kind: 'pasted', label: 'Pasted text (cite from the lookup)', note: '' };
    }
    setStatus('');
    showPreview(article, origin);
  }

  /** Run a lookup with the dialog busy; 'failed' after showing the error. */
  async function runResolve(job: () => Promise<Resolved | null>): Promise<Resolved | null | 'failed'> {
    busy = true;
    okBtn.disabled = true;
    fileBtn.disabled = true;
    try {
      return await job();
    } catch (err) {
      if (open) {
        const msg = err instanceof ResolveError ? err.message : `Could not read the source (${err instanceof Error ? err.message : String(err)}). Paste the article text instead.`;
        setStatus(msg, 'error');
      }
      return 'failed';
    } finally {
      busy = false;
      okBtn.disabled = false;
      fileBtn.disabled = false;
    }
  }

  async function openPdfFile(file: File): Promise<void> {
    if (busy) return;
    if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') {
      setStatus('Only PDF files can be opened here.', 'error');
      return;
    }
    if (file.size > MAX_PDF_FILE) {
      setStatus('That PDF is over 25 MB. Open it and paste the text instead.', 'error');
      return;
    }
    const resolved = await runResolve(async () => {
      setStatus('Reading the PDF…');
      const bytes = new Uint8Array(await file.arrayBuffer());
      return resolvePdfBytes({ fetch: fetcher ?? offline, progress: (m) => setStatus(m), now }, bytes, '', now);
    });
    if (resolved === 'failed' || !resolved || !open) return;
    lookedUp = null;
    setStatus('');
    showPreview(resolved.article, resolved.origin);
  }

  fileBtn.addEventListener('click', () => fileInput.click());
  readerBtn.addEventListener('click', () => {
    const value = source.value.trim();
    const kind = identifySource(value).kind;
    if (!value || kind === 'text' || kind === 'reference') {
      setStatus('Paste a web address, DOI or paper id to open it in the reader.', 'error');
      source.focus();
      return;
    }
    close();
    openSourceReader(view, { source: value }, { fetcher });
  });
  fileInput.addEventListener('change', () => {
    const f = fileInput.files?.[0];
    fileInput.value = '';
    if (f) void openPdfFile(f);
  });
  dialog.addEventListener('dragover', (e) => {
    if (insert || !e.dataTransfer || !Array.from(e.dataTransfer.types).includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    dialog.classList.add('pmd-cfu-drop');
  });
  dialog.addEventListener('dragleave', (e) => {
    if (!dialog.contains(e.relatedTarget as Node | null)) dialog.classList.remove('pmd-cfu-drop');
  });
  dialog.addEventListener('drop', (e) => {
    dialog.classList.remove('pmd-cfu-drop');
    const f = e.dataTransfer?.files?.[0];
    if (!f || insert) return;
    e.preventDefault();
    void openPdfFile(f);
  });

  function showPreview(article: ResolvedArticle, origin: SourceOrigin): void {
    previewStep.replaceChildren();
    let style: CiteStyle = settings.get('citeStyle');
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
    const dateIn = input('pmd-cfu-date', date ? formatCiteDate(date, DATE_FORMAT) : '', 'No date (n.d.)', 'Date');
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

    // The cite style, remembered for next time.
    const citeHead = el('div', 'pmd-cfu-cite-head');
    const citeLabel = el('label', 'pmd-cfu-section-label', 'Cite');
    const styleSel = el('select', 'pmd-cfu-style');
    styleSel.id = 'pmd-cfu-style';
    citeLabel.htmlFor = styleSel.id;
    styleSel.setAttribute('aria-label', 'Cite style');
    for (const s of Object.keys(STYLE_LABELS) as CiteStyle[]) {
      const o = el('option', '', STYLE_LABELS[s]);
      o.value = s;
      styleSel.appendChild(o);
    }
    styleSel.value = style;
    styleSel.addEventListener('change', () => {
      style = styleSel.value === 'standard' ? 'standard' : 'classic';
      settings.set('citeStyle', style);
      refresh();
    });
    citeHead.append(citeLabel, styleSel);
    const citePreview = el('div', 'pmd-cfu-cite-preview');

    const fields = (): CiteFields => ({ authors: authors.filter((a) => a.name.trim()), date, title: title.value, publication: pub.value, url: url.value.trim() });
    /** The cite fields as the style writes them: standard keeps
     *  qualifications succinct (the first role or two). */
    const styled = (f: CiteFields): CiteFields => (style === 'standard' ? { ...f, authors: f.authors.map((a) => ({ ...a, qual: trimQual(a.qual) })) } : f);
    const citeOpts = () => ({ shortFormat: SHORT_FORMAT, dateFormat: DATE_FORMAT, now, style });
    function refresh(): void {
      const cite = buildCite(styled(fields()), citeOpts());
      const short = el('span', 'pmd-cfu-cite-short', cite.text.slice(cite.markFrom, cite.markTo));
      citePreview.replaceChildren(
        document.createTextNode(cite.text.slice(0, cite.markFrom)),
        short,
        document.createTextNode(cite.text.slice(cite.markTo)),
      );
    }

    // "<<Title>> Title of Article." as the first body paragraph (saved).
    const titleRow = el('label', 'pmd-cfu-title-line');
    const titleCb = el('input');
    titleCb.type = 'checkbox';
    titleCb.checked = settings.get('cardFromUrlTitleLine');
    titleCb.addEventListener('change', () => settings.set('cardFromUrlTitleLine', titleCb.checked));
    titleRow.append(titleCb, document.createTextNode(' Put the title in the card as “<<Title>> …”'));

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
    // Captions of figures already dropped read "<<Figure N Omitted>>" (one for one).
    const paragraphs = article.paragraphs.map(omitFigureCaption);
    paragraphs.forEach((p, i) => {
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

    // Where the text came from (and, for an abstract, how to get more).
    const originRow = el('div', `pmd-cfu-origin pmd-cfu-origin-${origin.kind}`);
    if (origin.label) originRow.appendChild(el('span', 'pmd-cfu-origin-label', origin.label));
    if (origin.note) originRow.appendChild(el('span', 'pmd-cfu-origin-note', origin.note));
    if (origin.kind === 'abstract' || origin.kind === 'none') {
      const pasteBtn = el('button', 'pmd-cfu-link-btn', 'Paste the full text…');
      pasteBtn.type = 'button';
      pasteBtn.addEventListener('click', () => {
        back();
        keepLookup = true;
        source.value = '';
        pastedHtml = null;
        setStatus('Paste the article text; the cite from the lookup is kept.');
        source.focus();
      });
      originRow.appendChild(pasteBtn);
    }
    if (article.paragraphs.length > 0) {
      const readBtn = el('button', 'pmd-cfu-link-btn pmd-cfu-reader-btn', 'Open in reader');
      readBtn.type = 'button';
      readBtn.title = 'Read this beside your document and cut cards from it there';
      readBtn.addEventListener('click', () => {
        // The cite as edited here (authors, date, title…) goes with it.
        const f = fields();
        const edited = { ...article, meta: { authors: f.authors.map((a) => ({ ...a })), date: f.date, title: f.title, publication: f.publication, url: f.url } };
        close();
        openSourceReader(view, { article: edited, origin }, { fetcher });
      });
      originRow.appendChild(readBtn);
    }
    if (!origin.label && !origin.note && article.paragraphs.length === 0) originRow.hidden = true;

    previewStep.append(grid, citeHead, citePreview, titleRow, parasHead, originRow, list);
    refresh();
    count();

    sourceStep.hidden = true;
    previewStep.hidden = false;
    backBtn.hidden = false;
    okBtn.textContent = 'Insert card';
    insert = () => {
      const f = fields();
      const cite = buildCite(styled(f), citeOpts());
      const paras = paragraphs.filter((_p, i) => boxes[i]!.checked);
      const card = buildCard(tag.value, cite, f.url, paras, titleCb.checked ? { title: f.title } : {});
      close();
      if (view.isDestroyed) return;
      view.dispatch(insertCardTransaction(view.state, card));
      view.focus();
    };
    tag.focus();
  }

  const back = (): void => {
    keepLookup = false;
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
      // In the source box, Enter on a lone address / DOI / paper id looks it up; otherwise newline.
      const kind = t === source ? identifySource(source.value).kind : 'text';
      if (t === source && kind !== 'text' && kind !== 'reference') {
        primary();
        return true;
      }
    }
    return false;
  });

  document.body.appendChild(overlay);
  armDialogFocus(dialog, 'dialog', 'Card from URL or text');
  const prefill = opts.source?.trim() ?? '';
  if (prefill) {
    source.value = prefill;
    setTimeout(() => void advance(), 0);
  } else {
    setTimeout(() => source.focus(), 0);
  }
}

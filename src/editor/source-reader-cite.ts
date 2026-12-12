/**
 * Read and cut: the cite line at the top of the reader. It shows the cite
 * every card from this article will carry, built by the shared cite
 * builder in the user's style (`citeFor`), and opens inline into fields
 * (authors with quals, date, title, outlet, URL) to fix what the page got
 * wrong. Each edit changes the reader's article: every card cut after it
 * carries the corrected cite, for as long as the article stays open.
 */

import { formatCiteDate } from './cite-parse.js';
import { parseLooseDate, type ArticleAuthor, type ArticleMeta } from './article-extract.js';
import { citeFor, type CardBuildOptions } from './browser-ext/ext-card.js';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function field(cls: string, value: string, placeholder: string, label: string): HTMLInputElement {
  const i = el('input', `pmd-sr-cite-input ${cls}`);
  i.type = 'text';
  i.value = value;
  i.placeholder = placeholder;
  i.autocomplete = 'off';
  i.spellcheck = false;
  i.setAttribute('aria-label', label);
  return i;
}

export interface CiteLineDeps {
  /** The article's current cite fields (read at every render). */
  meta: () => ArticleMeta;
  /** Store edited fields (the reader keeps them for its next cards). */
  update: (meta: ArticleMeta) => void;
  /** The user's cite style and date settings. */
  options: () => CardBuildOptions;
  now: () => Date;
}

/** The cite line: a preview, an Edit button, and the inline fields. */
export function citeLine(deps: CiteLineDeps): { root: HTMLElement; refresh: () => void; edit: () => void } {
  const root = el('section', 'pmd-sr-cite');
  root.setAttribute('aria-label', 'Cite');
  const head = el('div', 'pmd-sr-cite-head');
  const preview = el('p', 'pmd-sr-cite-text');
  preview.title = 'The cite each card from this article gets. Click to edit.';
  const editBtn = el('button', 'pmd-sr-cite-edit', 'Edit cite');
  editBtn.type = 'button';
  editBtn.setAttribute('aria-expanded', 'false');
  head.append(preview, editBtn);
  const form = el('div', 'pmd-sr-cite-form');
  form.hidden = true;
  root.append(head, form);

  const render = (): void => {
    const cite = citeFor(deps.meta(), deps.options());
    const short = el('span', 'pmd-sr-cite-short', cite.text.slice(cite.markFrom, cite.markTo));
    preview.replaceChildren(document.createTextNode(cite.text.slice(0, cite.markFrom)), short, document.createTextNode(cite.text.slice(cite.markTo)));
  };

  const commit = (patch: Partial<ArticleMeta>): void => {
    const m = deps.meta();
    deps.update({ ...m, authors: m.authors.map((a) => ({ ...a })), ...patch });
    render();
  };

  const buildForm = (): void => {
    const m = deps.meta();
    form.replaceChildren();
    const authors: ArticleAuthor[] = m.authors.length > 0 ? m.authors.map((a) => ({ ...a })) : [{ name: '', qual: '' }];
    const pushAuthors = (): void => commit({ authors: authors.filter((a) => a.name.trim()).map((a) => ({ name: a.name.trim(), qual: a.qual.trim() })) });

    const authorBox = el('div', 'pmd-sr-cite-authors');
    const drawAuthors = (): void => {
      authorBox.replaceChildren();
      authors.forEach((a, i) => {
        const row = el('div', 'pmd-sr-cite-author');
        const name = field('pmd-sr-cite-name', a.name, 'Author', `Author ${i + 1} name`);
        const qual = field('pmd-sr-cite-qual', a.qual, 'Qualifications', `Author ${i + 1} qualifications`);
        name.addEventListener('input', () => {
          a.name = name.value;
          pushAuthors();
        });
        qual.addEventListener('input', () => {
          a.qual = qual.value;
          pushAuthors();
        });
        const rm = el('button', 'pmd-sr-cite-x', '×');
        rm.type = 'button';
        rm.title = 'Remove this author';
        rm.setAttribute('aria-label', `Remove author ${i + 1}`);
        rm.addEventListener('click', () => {
          authors.splice(i, 1);
          if (authors.length === 0) authors.push({ name: '', qual: '' });
          pushAuthors();
          drawAuthors();
        });
        row.append(name, qual, rm);
        authorBox.appendChild(row);
      });
      const add = el('button', 'pmd-sr-cite-add', '+ Author');
      add.type = 'button';
      add.addEventListener('click', () => {
        authors.push({ name: '', qual: '' });
        drawAuthors();
        authorBox.querySelectorAll<HTMLInputElement>('.pmd-sr-cite-name')[authors.length - 1]?.focus();
      });
      authorBox.appendChild(add);
    };
    drawAuthors();

    const date = field('pmd-sr-cite-date', m.date ? formatCiteDate(m.date, 'long') : '', 'No date (n.d.)', 'Date');
    date.addEventListener('input', () => {
      const v = date.value.trim();
      const d = v ? parseLooseDate(v, deps.now().getFullYear()) : null;
      date.classList.toggle('pmd-sr-invalid', !!v && !d);
      // An unreadable date keeps the last good one until it reads.
      if (!v || d) commit({ date: d });
    });
    const title = field('pmd-sr-cite-title', m.title, 'Title', 'Title');
    title.addEventListener('input', () => commit({ title: title.value }));
    const pub = field('pmd-sr-cite-pub', m.publication, 'Outlet', 'Outlet');
    pub.addEventListener('input', () => commit({ publication: pub.value }));
    const url = field('pmd-sr-cite-url', m.url, 'https://…', 'URL');
    url.addEventListener('input', () => commit({ url: url.value.trim() }));

    const grid = el('div', 'pmd-sr-cite-grid');
    const row = (label: string, control: HTMLElement): void => {
      const l = el('span', 'pmd-sr-cite-label', label);
      grid.append(l, control);
    };
    row('Authors', authorBox);
    row('Date', date);
    row('Title', title);
    row('Outlet', pub);
    row('URL', url);
    const done = el('button', 'pmd-sr-cite-done', 'Done');
    done.type = 'button';
    done.addEventListener('click', () => close(true));
    form.append(grid, done);
  };

  const open = (): void => {
    if (!form.hidden) return;
    buildForm();
    form.hidden = false;
    root.classList.add('pmd-sr-cite-editing');
    editBtn.setAttribute('aria-expanded', 'true');
    editBtn.textContent = 'Done';
    form.querySelector<HTMLInputElement>('input')?.focus();
  };
  const close = (refocus: boolean): void => {
    if (form.hidden) return;
    form.hidden = true;
    form.replaceChildren();
    root.classList.remove('pmd-sr-cite-editing');
    editBtn.setAttribute('aria-expanded', 'false');
    editBtn.textContent = 'Edit cite';
    if (refocus) editBtn.focus();
  };
  editBtn.addEventListener('click', () => (form.hidden ? open() : close(true)));
  preview.addEventListener('click', open);
  form.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' || (e.key === 'Enter' && e.target instanceof HTMLInputElement)) {
      e.preventDefault();
      e.stopPropagation();
      close(true);
    }
  });

  render();
  return { root, refresh: render, edit: open };
}

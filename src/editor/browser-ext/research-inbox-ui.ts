/**
 * The Research inbox window: cards cut in the browser, waiting to be
 * placed. A list on the left (newest first); on the right, the selected
 * card as it will be inserted (the cite in today's cite style, the body),
 * with the paragraphs around the selection shown faintly so the card can
 * be widened one paragraph at a time. Insert at cursor, Insert under a
 * heading, or Delete. Inserting removes the card from the inbox.
 */

import { Fragment, type Node as PMNode } from 'prosemirror-model';
import { TextSelection } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { pushOverlay, popOverlay } from '../overlay-stack.js';
import { isBackdropClick } from '../backdrop-click.js';
import { armDialogFocus, captureFocusForDialog, installModalKeys } from '../text-prompt.js';
import { buildCite } from '../card-from-url.js';
import { trimQual } from '../cite-format.js';
import { collectHeadings, computeHeadingRange, TYPE_LABEL, type HeadingEntry } from '../headings.js';
import { insertAtCursorPos } from '../insert-position.js';
import { showToast } from '../toast.js';
import { writeClipboardHtml } from '../clipboard-write.js';
import { buildExtCard } from './ext-card.js';
import { citeOptions, currentView } from './ext-receive.js';
import { itemParagraphs, researchInbox } from './research-inbox-store.js';
import './browser-ext.css';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function button(label: string, cls = 'pmd-route-cancel'): HTMLButtonElement {
  const b = el('button', cls, label);
  b.type = 'button';
  return b;
}

/** Insert a card at the outline slot nearest `pos`; the caret goes to its tag. */
export function insertCardNear(view: EditorView, card: PMNode, pos: number): void {
  const content = Fragment.from(card);
  const at = insertAtCursorPos(view.state.doc, pos, content);
  const tr = view.state.tr.insert(at, content);
  tr.setSelection(TextSelection.create(tr.doc, at + 1 + card.child(0).nodeSize - 1));
  view.dispatch(tr.scrollIntoView());
}

/** Pocket / hat / block headings a card can go under. */
export function sectionHeadings(doc: PMNode): HeadingEntry[] {
  return collectHeadings(doc, { skipCite: true }).filter((h) => h.level <= 3 && h.zonePos == null);
}

const when = (t: number): string => {
  const d = new Date(t);
  const today = new Date();
  return d.toDateString() === today.toDateString()
    ? d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
    : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
};

let openNow = false;

export function openResearchInbox(viewArg?: EditorView | null): void {
  if (openNow) return;
  openNow = true;
  const store = researchInbox();
  const restoreFocus = captureFocusForDialog();
  const overlayToken = pushOverlay();
  const overlay = el('div', 'pmd-route-overlay');
  const dialog = el('div', 'pmd-route-dialog pmd-rin-dialog');
  const header = el('div', 'pmd-rin-header');
  header.append(el('div', 'pmd-route-header', 'Research inbox'), el('div', 'pmd-rin-sub', 'Cards cut in your browser with “Cut to CardMirror”.'));
  const body = el('div', 'pmd-rin-body');
  const list = el('div', 'pmd-rin-list');
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', 'Cards waiting');
  list.tabIndex = 0;
  const pane = el('div', 'pmd-rin-pane');
  body.append(list, pane);
  const footer = el('div', 'pmd-text-prompt-buttons');
  const closeBtn = button('Close');
  footer.append(closeBtn);
  dialog.append(header, body, footer);
  overlay.appendChild(dialog);

  let selected: string | null = store.list()[0]?.id ?? null;
  const view = (): EditorView | null => {
    const v = viewArg && !viewArg.isDestroyed ? viewArg : currentView();
    return v && !v.isDestroyed ? v : null;
  };

  const renderList = (): void => {
    list.replaceChildren();
    const items = store.list();
    if (items.length === 0) {
      list.appendChild(el('div', 'pmd-rin-empty', 'Nothing waiting. Cards you send from the browser to the Research inbox show up here.'));
      return;
    }
    if (!selected || !items.some((i) => i.id === selected)) selected = items[0]!.id;
    for (const it of items) {
      const row = el('div', 'pmd-rin-row');
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(it.id === selected));
      row.dataset['id'] = it.id;
      const top = el('div', 'pmd-rin-row-top');
      top.append(el('span', 'pmd-rin-site', it.site), el('span', 'pmd-rin-when', when(it.receivedAt)));
      const title = el('div', 'pmd-rin-title', it.meta.title || it.pageUrl);
      const snippet = el('div', 'pmd-rin-snippet', it.paragraphs.join(' ').slice(0, 160));
      row.append(top, title, snippet);
      row.addEventListener('click', () => {
        selected = it.id;
        render();
      });
      list.appendChild(row);
    }
  };

  const renderPane = (): void => {
    pane.replaceChildren();
    const it = selected ? store.get(selected) : undefined;
    if (!it) {
      pane.appendChild(el('div', 'pmd-rin-empty', 'Select a card to see it here.'));
      return;
    }
    const opts = citeOptions(new Date());
    const authors = opts.style === 'standard' ? it.meta.authors.map((a) => ({ ...a, qual: trimQual(a.qual, opts.format?.qualMax) })) : it.meta.authors;
    const cite = buildCite({ authors, date: it.meta.date, title: it.meta.title, publication: it.meta.publication, url: it.meta.url }, opts);

    const card = el('div', 'pmd-rin-card');
    const citeEl = el('div', 'pmd-rin-cite');
    citeEl.append(
      document.createTextNode(cite.text.slice(0, cite.markFrom)),
      el('strong', undefined, cite.text.slice(cite.markFrom, cite.markTo)),
      document.createTextNode(cite.text.slice(cite.markTo)),
    );
    card.appendChild(citeEl);

    // Context before (faint), widen / narrow.
    const ctxBtns = (side: 'before' | 'after'): HTMLElement => {
      const n = side === 'before' ? it.widenBefore : it.widenAfter;
      const max = side === 'before' ? it.before.length : it.after.length;
      const row = el('div', 'pmd-rin-widen');
      const more = button(side === 'before' ? '+ Paragraph before' : '+ Paragraph after', 'pmd-cfu-link-btn pmd-rin-link');
      more.disabled = n >= max;
      more.addEventListener('click', () => store.update(it.id, side === 'before' ? { widenBefore: n + 1 } : { widenAfter: n + 1 }));
      const less = button('− Less', 'pmd-cfu-link-btn pmd-rin-link');
      less.hidden = n === 0;
      less.addEventListener('click', () => store.update(it.id, side === 'before' ? { widenBefore: n - 1 } : { widenAfter: n - 1 }));
      row.append(more, less);
      if (max === 0) row.hidden = true;
      return row;
    };
    const para = (text: string, cls: string): HTMLElement => el('p', cls, text);
    card.appendChild(ctxBtns('before'));
    const shownBefore = it.before.slice(it.before.length - it.widenBefore);
    const hiddenBefore = it.before.slice(0, it.before.length - it.widenBefore);
    if (hiddenBefore.length) card.appendChild(para(hiddenBefore[hiddenBefore.length - 1]!, 'pmd-rin-p pmd-rin-ctx'));
    for (const p of shownBefore) card.appendChild(para(p, 'pmd-rin-p pmd-rin-widened'));
    for (const p of it.paragraphs) card.appendChild(para(p, 'pmd-rin-p'));
    const shownAfter = it.after.slice(0, it.widenAfter);
    for (const p of shownAfter) card.appendChild(para(p, 'pmd-rin-p pmd-rin-widened'));
    const nextAfter = it.after[it.widenAfter];
    if (nextAfter) card.appendChild(para(nextAfter, 'pmd-rin-p pmd-rin-ctx'));
    card.appendChild(ctxBtns('after'));
    pane.appendChild(card);

    const facts = el('div', 'pmd-rin-facts');
    const link = el('a', 'pmd-rin-url', it.pageUrl);
    link.href = it.pageUrl;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    facts.appendChild(link);
    if (it.archiveUrl) {
      const arch = el('div', 'pmd-rin-archive');
      arch.append(el('span', undefined, 'Wayback copy: '));
      const a = el('a', 'pmd-rin-url', it.archiveUrl);
      a.href = it.archiveUrl;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      const copy = button('Copy', 'pmd-cfu-link-btn pmd-rin-link');
      copy.addEventListener('click', () => void navigator.clipboard?.writeText(it.archiveUrl!).then(() => showToast('Archive link copied')));
      arch.append(a, copy);
      facts.appendChild(arch);
    }
    pane.appendChild(facts);

    // Actions.
    const actions = el('div', 'pmd-rin-actions');
    const insertBtn = button('Insert at cursor', 'pmd-text-prompt-ok');
    const underBtn = button('Insert under heading…');
    const copyBtn = button('Copy card');
    const delBtn = button('Delete', 'pmd-route-cancel pmd-rin-delete');
    actions.append(insertBtn, underBtn, copyBtn, delBtn);
    pane.appendChild(actions);
    const picker = el('div', 'pmd-rin-picker');
    picker.hidden = true;
    pane.appendChild(picker);

    const v = view();
    insertBtn.disabled = !v;
    underBtn.disabled = !v;
    if (!v) pane.appendChild(el('div', 'pmd-rin-note', 'Open a document to insert this card.'));

    const built = (): PMNode => buildExtCard(it.meta, itemParagraphs(it), citeOptions(new Date()));
    const placed = (): void => {
      store.remove(it.id);
      showToast('Card inserted');
    };
    insertBtn.addEventListener('click', () => {
      const target = view();
      if (!target) return;
      insertCardNear(target, built(), target.state.selection.head);
      placed();
    });
    underBtn.addEventListener('click', () => {
      const target = view();
      if (!target) return;
      picker.replaceChildren();
      const heads = sectionHeadings(target.state.doc);
      if (heads.length === 0) {
        picker.appendChild(el('div', 'pmd-rin-note', 'This document has no pocket, hat or block headings yet.'));
        picker.hidden = false;
        return;
      }
      const select = el('select', 'pmd-rin-select');
      select.setAttribute('aria-label', 'Heading to insert under');
      heads.forEach((h, i) => {
        const o = el('option', undefined, `${' '.repeat(h.level - 1)}${h.text || `(untitled ${TYPE_LABEL[h.type] ?? 'heading'})`}`);
        o.value = String(i);
        select.appendChild(o);
      });
      const go = button('Insert here', 'pmd-text-prompt-ok');
      go.addEventListener('click', () => {
        const t = view();
        const h = heads[Number(select.value)];
        if (!t || !h) return;
        const range = computeHeadingRange(t.state.doc, h);
        if (!range) return;
        insertCardNear(t, built(), range.to);
        placed();
      });
      picker.append(select, go);
      picker.hidden = false;
      select.focus();
    });
    copyBtn.addEventListener('click', () => {
      const node = built();
      const text = node.textBetween(0, node.content.size, '\n\n');
      void writeClipboardHtml(`<pre>${text.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</pre>`, text).then(() => showToast('Card copied'));
    });
    delBtn.addEventListener('click', () => {
      store.remove(it.id);
    });
  };

  const render = (): void => {
    renderList();
    renderPane();
  };

  const unsub = store.subscribe(() => render());
  let removeKeys = (): void => {};
  const close = (): void => {
    if (!openNow) return;
    openNow = false;
    unsub();
    popOverlay(overlayToken);
    overlay.remove();
    removeKeys();
    restoreFocus();
  };
  closeBtn.addEventListener('click', close);
  overlay.addEventListener('click', (e) => {
    if (isBackdropClick(e, overlay)) close();
  });
  removeKeys = installModalKeys(dialog, overlayToken, (e) => {
    if (e.key === 'Escape') {
      close();
      return true;
    }
    const inField = e.target instanceof HTMLSelectElement || e.target instanceof HTMLInputElement;
    if (!inField && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      const items = store.list();
      const i = items.findIndex((x) => x.id === selected);
      const next = items[Math.max(0, Math.min(items.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
      if (next) {
        selected = next.id;
        render();
        list.querySelector<HTMLElement>(`[data-id="${next.id}"]`)?.scrollIntoView({ block: 'nearest' });
      }
      return true;
    }
    return false;
  });
  render();
  document.body.appendChild(overlay);
  armDialogFocus(dialog, 'dialog', 'Research inbox');
  setTimeout(() => list.focus(), 0);
}

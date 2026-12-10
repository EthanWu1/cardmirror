/**
 * Smart Cite Help — the "Cites" list in the navigation pane header.
 *
 * Shown after Check Cites, for the document that ran it, until closed.
 * One row per card that needs attention, in document order: a bar glyph
 * matching the margin marker (solid = error, dashed = warning, short =
 * small fix), the tag, and what's wrong. Click a row to go to the cite;
 * "Fix" runs Fix Cite on that card; "Fix all" runs it on every card. Small
 * fixes (spacing, access date, short-cite format) are hidden behind a
 * toggle so the list leads with what matters.
 */
import type { EditorView } from 'prosemirror-view';
import { TextSelection } from 'prosemirror-state';
import type { CardCiteReport, CiteIssueKind } from './cite-check.js';
import {
  citeCheckState,
  citeOptions,
  closeCiteCheck,
  reportsInScope,
  subscribeCiteReports,
} from './cite-check-plugin.js';
import { buildFixTransaction } from './cite-fix.js';
import { jumpToHeading } from './go-to-card.js';
import { setIcon } from './icons';
import { showToast } from './toast.js';
import { fixAllCitesIn, fixResultMessage } from './cite-help.js';

/** Issues a Fix Cite pass can address (at least in part). */
const FIXABLE = new Set<CiteIssueKind>([
  'unstyled',
  'url-only',
  'short-only',
  'no-short',
  'short-format',
  'short-unstyled',
  'spacing',
  'access-date',
  'dup-cite',
  'url-tracking',
  'cite-formatted',
]);

/** Most rows the list renders; the toast and markers still cover the rest. */
const MAX_ROWS = 300;

export class CiteCheckStrip {
  readonly el: HTMLElement;
  private readonly countEl: HTMLElement;
  private readonly tipsBtn: HTMLButtonElement;
  private fixAllBtn: HTMLButtonElement | null = null;
  private readonly listEl: HTMLElement;
  private view: EditorView | null = null;
  private showTips = false;
  private lastSig = '';
  private unsubscribe: (() => void) | null;

  constructor() {
    this.el = document.createElement('section');
    this.el.className = 'pmd-nav-cites';
    this.el.hidden = true;
    this.el.setAttribute('aria-label', 'Cite check');

    const head = document.createElement('div');
    head.className = 'pmd-nav-cites-head';
    const title = document.createElement('span');
    title.className = 'pmd-nav-cites-title';
    title.textContent = 'Cites';
    this.countEl = document.createElement('span');
    this.countEl.className = 'pmd-nav-cites-count';
    this.countEl.setAttribute('aria-live', 'polite');
    this.tipsBtn = this.textButton('', () => {
      this.showTips = !this.showTips;
      this.lastSig = '';
      this.refresh();
    });
    this.tipsBtn.classList.add('pmd-nav-cites-tips');
    const fixAll = this.textButton('Fix all', () => {
      const v = this.view;
      if (v && !v.isDestroyed) fixAllCitesIn(v);
    });
    fixAll.title = 'Fix every cite in this document (one undo)';
    this.fixAllBtn = fixAll;
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'pmd-nav-pin-remove pmd-nav-cites-close';
    setIcon(close, 'close');
    close.title = 'Close the cite list';
    close.setAttribute('aria-label', 'Close the cite list');
    close.addEventListener('mousedown', (e) => e.preventDefault());
    close.addEventListener('click', () => {
      const v = this.view;
      if (v) closeCiteCheck(v);
    });
    head.append(title, this.countEl, this.tipsBtn, fixAll, close);

    this.listEl = document.createElement('div');
    this.listEl.className = 'pmd-nav-cites-list';
    this.listEl.setAttribute('role', 'list');
    this.el.append(head, this.listEl);

    this.unsubscribe = subscribeCiteReports((v) => {
      if (v === this.view) this.refresh();
    });
  }

  private textButton(label: string, onClick: () => void): HTMLButtonElement {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pmd-nav-cites-action';
    b.textContent = label;
    b.addEventListener('mousedown', (e) => e.preventDefault());
    b.addEventListener('click', onClick);
    return b;
  }

  attach(view: EditorView): void {
    this.view = view;
    this.lastSig = '';
    this.refresh();
  }

  refresh(): void {
    const view = this.view;
    const st = view && !view.isDestroyed ? citeCheckState(view.state) : undefined;
    if (!view || !st || !st.listOpen || !st.reports) {
      this.el.hidden = true;
      this.listEl.replaceChildren();
      this.lastSig = '';
      return;
    }
    this.el.hidden = false;
    const all = reportsInScope(st.reports, st.scope).filter((r) => r.worst !== null);
    const major = all.filter((r) => r.worst !== 'info');
    const tips = all.length - major.length;
    const rows = (this.showTips ? all : major).slice(0, MAX_ROWS);

    this.countEl.textContent = major.length === 0 ? (tips ? 'No problems' : 'All good') : `${major.length} to check`;
    this.tipsBtn.hidden = tips === 0;
    if (this.fixAllBtn) this.fixAllBtn.hidden = all.length === 0;
    this.tipsBtn.textContent = this.showTips ? 'Hide small fixes' : `Small fixes (${tips})`;
    this.tipsBtn.setAttribute('aria-pressed', String(this.showTips));

    const sig = JSON.stringify([this.showTips, rows.map((r) => [r.pos, r.citePos, r.tagText, r.issues.map((i) => i.kind)])]);
    if (sig === this.lastSig) return;
    this.lastSig = sig;
    if (rows.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'pmd-nav-cites-empty';
      empty.textContent = st.scope ? 'Every cite in the selection looks right.' : 'Every cite looks right.';
      this.listEl.replaceChildren(empty);
      return;
    }
    this.listEl.replaceChildren(...rows.map((r) => this.row(r)));
  }

  private row(r: CardCiteReport): HTMLElement {
    const row = document.createElement('div');
    row.className = `pmd-nav-cite pmd-nav-cite-${r.worst}`;
    row.setAttribute('role', 'listitem');
    const shown = this.showTips ? r.issues : r.issues.filter((i) => i.severity !== 'info');
    const jump = document.createElement('button');
    jump.type = 'button';
    jump.className = 'pmd-nav-cite-jump';
    const glyph = document.createElement('span');
    glyph.className = 'pmd-nav-cite-glyph';
    glyph.setAttribute('aria-hidden', 'true');
    const text = document.createElement('span');
    text.className = 'pmd-nav-cite-text';
    const tag = document.createElement('span');
    tag.className = 'pmd-nav-cite-tag';
    tag.textContent = r.tagText || '(untitled card)';
    const what = document.createElement('span');
    what.className = 'pmd-nav-cite-issue';
    what.textContent = shown[0]?.message + (shown.length > 1 ? ` (+${shown.length - 1} more)` : '');
    text.append(tag, what);
    jump.append(glyph, text);
    const level = r.worst === 'error' ? 'Error' : r.worst === 'warn' ? 'Warning' : 'Small fix';
    jump.title = `${r.tagText || 'Untitled card'}\n${shown.map((i) => `• ${i.message}`).join('\n')}`;
    jump.setAttribute('aria-label', `${level}: ${r.tagText || 'untitled card'}. ${shown.map((i) => i.message).join('. ')}`);
    jump.addEventListener('mousedown', (e) => e.preventDefault());
    jump.addEventListener('click', () => {
      const v = this.view;
      if (!v) return;
      const at = r.citePos >= 0 ? r.citePos : r.pos + 1;
      if (jumpToHeading(v, at, null)) return;
      // No nav-history host for this view (or it couldn't be revealed):
      // a plain caret move still gets the user there.
      const node = v.state.doc.nodeAt(at);
      if (!node || !node.isTextblock) return;
      v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, at + 1)).scrollIntoView());
      v.focus();
    });
    row.appendChild(jump);
    if (r.issues.some((i) => FIXABLE.has(i.kind))) {
      const fix = this.textButton('Fix', () => this.fixOne(r));
      fix.classList.add('pmd-nav-cite-fix');
      fix.title = 'Fix this cite (one undo)';
      fix.setAttribute('aria-label', `Fix the cite of ${r.tagText || 'this card'}`);
      row.appendChild(fix);
    }
    return row;
  }

  private fixOne(r: CardCiteReport): void {
    const v = this.view;
    if (!v || v.isDestroyed) return;
    // The row's position was mapped through edits, not re-checked: make
    // sure it still names the same card (its tag) before changing it.
    const node = v.state.doc.nodeAt(r.pos);
    if (!node || node.type.name !== 'card' || node.child(0).textContent.trim() !== r.tagText) {
      showToast('This card changed since the check. The list updates in a moment; try again then.', { durationMs: 2600 });
      return;
    }
    const result = buildFixTransaction(v.state, [r.pos], citeOptions());
    if (result) v.dispatch(result.tr);
    showToast(fixResultMessage(result, 1), { durationMs: 2600 });
  }

  destroy(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.view = null;
    this.el.remove();
  }
}

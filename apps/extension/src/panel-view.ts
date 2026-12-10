/**
 * Drawing the side panel's card: the cite with its mark in bold, the body
 * as paragraphs, and the review view where every clean-up edit sits in
 * place (struck through, like a tracked deletion) and can be restored.
 * DOM only (no chrome.*): tested in jsdom (tests/extension/panel.test.ts).
 */

import { kindLabel, viewParagraphs } from '../../../src/shared/card-clean.js';
import type { CiteEdit } from './bridge-client.js';
import type { CardDraft } from './panel-logic.js';

export function renderCite(el: HTMLElement, cite: CiteEdit | null): void {
  el.replaceChildren();
  if (!cite) return;
  const doc = el.ownerDocument;
  const a = cite.text.slice(0, cite.markFrom);
  const b = cite.text.slice(cite.markFrom, cite.markTo);
  const c = cite.text.slice(cite.markTo);
  if (a) el.append(doc.createTextNode(a));
  if (b) {
    const strong = doc.createElement('b');
    strong.textContent = b;
    el.append(strong);
  }
  if (c) el.append(doc.createTextNode(c));
}

export function renderBody(el: HTMLElement, text: string): void {
  const doc = el.ownerDocument;
  el.replaceChildren(
    ...text.split('\n').map((t) => {
      const p = doc.createElement('p');
      p.textContent = t;
      return p;
    }),
  );
}

/** The paragraphs of an edited body (one per block or line). */
export function readBody(el: HTMLElement): string[] {
  const own = (el as HTMLElement & { innerText?: string }).innerText;
  const text = typeof own === 'string' && own.length ? own : Array.from(el.childNodes, (n) => n.textContent ?? '').join('\n');
  return text.split('\n');
}

/** The review view: kept text plain, each edit a button that restores it
 *  (or takes it away again). */
export function renderReview(el: HTMLElement, d: CardDraft, onToggle: (id: number) => void): void {
  const doc = el.ownerDocument;
  el.replaceChildren();
  const restored = new Set(d.restored);
  const paras = viewParagraphs(d.selection.clean, d.options, restored);
  for (const para of paras) {
    const p = doc.createElement('p');
    for (const piece of para) {
      if (!piece.edit) {
        p.append(doc.createTextNode(piece.text));
        continue;
      }
      const e = piece.edit;
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.dataset['id'] = String(e.id);
      btn.dataset['kind'] = e.kind;
      const isRestored = restored.has(e.id);
      btn.className = piece.active ? 'rm' : isRestored ? 'rs' : 'off';
      const label = kindLabel(e.kind);
      btn.setAttribute('aria-label', piece.active ? `${label}, removed: ${piece.text}. Restore` : `${label}, kept: ${piece.text}. Remove again`);
      btn.title = piece.active ? `Removed ${label}. Select to restore.` : isRestored ? `Restored ${label}. Select to remove again.` : label;
      btn.disabled = !piece.active && !isRestored;
      const del = doc.createElement(piece.active ? 'del' : 'span');
      del.textContent = piece.text || ' ';
      btn.append(del);
      if (piece.active && piece.out && piece.out !== piece.text) {
        const ins = doc.createElement('ins');
        ins.textContent = piece.out.trim() ? piece.out : ' ';
        btn.append(ins);
      }
      btn.addEventListener('click', () => onToggle(e.id));
      p.append(btn);
    }
    el.append(p);
  }
}

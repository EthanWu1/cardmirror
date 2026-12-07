/**
 * The navigation pane's "Pinned" list: the document's pinned cards
 * (card-pins.ts), one click to jump, × to unpin. Lives in the nav panel's
 * header so it stays in sight while the outline scrolls. Hidden when the
 * document has no pins or `navShowPinnedCards` is off.
 */
import type { EditorView } from 'prosemirror-view';
import { locatePins, pinDocKey, pinsFor, subscribeCardPins, unpinCard } from './card-pins.js';
import { jumpToHeading } from './go-to-card.js';
import { setIcon } from './icons';
import { settings } from './settings.js';

export class PinnedCardsStrip {
  readonly el: HTMLElement;
  private readonly listEl: HTMLElement;
  private view: EditorView | null = null;
  private unsubscribePins: (() => void) | null;
  private unsubscribeSettings: (() => void) | null;
  /** Last rendered signature — skips DOM rebuilds when nothing changed
   *  (refresh runs on every debounced outline rebuild). */
  private lastSig = '';

  constructor() {
    this.el = document.createElement('section');
    this.el.className = 'pmd-nav-pins';
    this.el.hidden = true;
    this.el.setAttribute('aria-label', 'Pinned cards');
    const title = document.createElement('div');
    title.className = 'pmd-nav-pins-title';
    title.textContent = 'Pinned';
    this.listEl = document.createElement('div');
    this.listEl.className = 'pmd-nav-pins-list';
    this.el.append(title, this.listEl);
    this.unsubscribePins = subscribeCardPins(() => this.refresh());
    let shown = settings.get('navShowPinnedCards');
    this.unsubscribeSettings = settings.subscribe((s) => {
      if (s.navShowPinnedCards === shown) return;
      shown = s.navShowPinnedCards;
      this.refresh();
    });
  }

  attach(view: EditorView): void {
    this.view = view;
    this.lastSig = '';
    this.refresh();
  }

  /** Re-read the pins and the headings they point at. */
  refresh(): void {
    const view = this.view;
    const key = view && !view.isDestroyed ? pinDocKey(view) : null;
    const pins = key && settings.get('navShowPinnedCards') ? pinsFor(key) : [];
    if (!view || !key || pins.length === 0) {
      this.el.hidden = true;
      this.listEl.replaceChildren();
      this.lastSig = '';
      return;
    }
    const where = locatePins(view.state, new Set(pins.map((p) => p.id)));
    const rows = pins.map((p) => {
      const at = where.get(p.id);
      return { id: p.id, pos: at?.pos ?? -1, text: (at?.text ?? p.label).trim() || '(untitled heading)', gone: !at };
    });
    const sig = JSON.stringify([key, rows.map((r) => [r.id, r.text, r.gone])]);
    this.el.hidden = false;
    if (sig === this.lastSig) return;
    this.lastSig = sig;
    this.listEl.replaceChildren(
      ...rows.map((r) => {
        const row = document.createElement('div');
        row.className = 'pmd-nav-pin';
        if (r.gone) row.classList.add('pmd-nav-pin-gone');
        const jump = document.createElement('button');
        jump.type = 'button';
        jump.className = 'pmd-nav-pin-jump';
        jump.textContent = r.text;
        jump.title = r.gone ? `${r.text} — no longer in this document` : `Go to ${r.text}`;
        jump.disabled = r.gone;
        // Keep the editor's selection until the jump replaces it.
        jump.addEventListener('mousedown', (e) => e.preventDefault());
        jump.addEventListener('click', () => {
          const v = this.view;
          if (v) jumpToHeading(v, r.pos, r.id);
        });
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'pmd-nav-pin-remove';
        setIcon(remove, 'close');
        remove.title = 'Unpin';
        remove.setAttribute('aria-label', `Unpin ${r.text}`);
        remove.addEventListener('mousedown', (e) => e.preventDefault());
        remove.addEventListener('click', () => unpinCard(key, r.id));
        row.append(jump, remove);
        return row;
      }),
    );
  }

  destroy(): void {
    this.unsubscribePins?.();
    this.unsubscribePins = null;
    this.unsubscribeSettings?.();
    this.unsubscribeSettings = null;
    this.view = null;
    this.el.remove();
  }
}

// @vitest-environment jsdom
/**
 * The three-pane "Open X into..." picker rides the shared modal helpers:
 * a press that drifts off a slot button and releases over the backdrop is
 * not a Cancel, and with two pickers stacked (Ctrl+N while one is up) a
 * digit resolves only the top one — not both, which put the new doc AND
 * the original file into the same slot.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { showPaneRouteOverlay, type PaneRouteSlot } from '../../src/editor/pane-route-overlay.js';
import { isAnyOverlayOpen } from '../../src/editor/overlay-stack.js';

type Id = 'slot1' | 'slot2' | 'slot3';

const slots: PaneRouteSlot<Id>[] = [
  { id: 'slot1', label: '1', filename: 'A.cmir', stackCount: 1 },
  { id: 'slot2', label: '2', filename: '', stackCount: 0 },
  { id: 'slot3', label: '3', filename: '', stackCount: 0 },
];

function open(filename = 'X.docx', allowSeparate = false) {
  return showPaneRouteOverlay<Id>({ filename, slots, activeSlotId: 'slot1', allowSeparate });
}

function pressKey(key: string, target: EventTarget = document.activeElement ?? document): void {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}

function overlays(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('.pmd-pane-route-overlay'));
}

afterEach(() => {
  // Escape out of anything a failed test left open, then clear the DOM.
  for (let i = 0; i < 4 && overlays().length > 0; i++) pressKey('Escape', document);
  document.body.innerHTML = '';
});

describe('pane route overlay', () => {
  it('a digit picks that slot and pops the overlay', async () => {
    const p = open();
    expect(isAnyOverlayOpen()).toBe(true);
    pressKey('2');
    await expect(p).resolves.toBe('slot2');
    expect(isAnyOverlayOpen()).toBe(false);
    expect(overlays()).toHaveLength(0);
  });

  it("'s' picks Open separate only when it is offered", async () => {
    const p = open('X.docx', true);
    expect(document.querySelector('.pmd-pane-route-separate')).not.toBeNull();
    pressKey('s');
    await expect(p).resolves.toBe('separate');
  });

  it('a press on a slot button released over the backdrop does not cancel', async () => {
    let settled = false;
    const p = open().then((v) => {
      settled = true;
      return v;
    });
    const overlay = overlays()[0]!;
    const button = overlay.querySelector('.pmd-pane-route-slot')!;
    button.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, detail: 1 }));
    overlay.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(overlays()).toHaveLength(1);
    // A genuine backdrop click still cancels.
    overlay.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, detail: 1 }));
    overlay.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    await expect(p).resolves.toBeNull();
  });

  it('with two pickers stacked, one keypress resolves only the top one', async () => {
    let firstSettled = false;
    const first = open('X.docx').then((v) => {
      firstSettled = true;
      return v;
    });
    const second = open('Untitled');
    expect(overlays()).toHaveLength(2);
    pressKey('1');
    await expect(second).resolves.toBe('slot1');
    await Promise.resolve();
    expect(firstSettled).toBe(false);
    expect(overlays()).toHaveLength(1);
    // The first picker is now on top and answers on its own.
    pressKey('3');
    await expect(first).resolves.toBe('slot3');
  });
});

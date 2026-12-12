// @vitest-environment jsdom
/**
 * The workspace tab strip widget (workspace-tabs.ts) on its own: what it
 * renders from a model, and which intent each gesture reports. The shell
 * side (applying those intents to the slot stacks) is covered by
 * tests/app/tabs-three-pane.test.ts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WorkspaceTabStrip,
  type TabModel,
  type WorkspaceTabStripCallbacks,
} from '../../src/editor/workspace-tabs.js';

function model(opts: { dirty?: boolean; name?: string; split?: boolean } = {}): TabModel {
  const m: TabModel = {
    segments: [
      {
        slotId: 'slot1',
        focused: true,
        tabs: [
          { uid: 'a', filename: opts.name ?? 'Aff.cmir', dirty: opts.dirty ?? false, active: true },
          { uid: 'b', filename: 'Neg.docx', dirty: false, active: false },
          { uid: 'c', filename: 'Notes.cmir', dirty: false, active: false },
        ],
      },
    ],
  };
  if (opts.split) {
    m.segments.push({
      slotId: 'slot2',
      focused: false,
      tabs: [{ uid: 'd', filename: 'Case.cmir', dirty: false, active: true }],
    });
  }
  return m;
}

function makeStrip(): { strip: WorkspaceTabStrip; cb: { [K in keyof WorkspaceTabStripCallbacks]: ReturnType<typeof vi.fn> } } {
  const cb = {
    onSelect: vi.fn(),
    onClose: vi.fn(),
    onReorderSegment: vi.fn(),
    onMoveTabToSegment: vi.fn(),
    onTabContextMenu: vi.fn(),
  };
  const strip = new WorkspaceTabStrip(cb);
  document.body.appendChild(strip.el);
  return { strip, cb };
}

const tabEl = (strip: WorkspaceTabStrip, uid: string): HTMLElement =>
  strip.el.querySelector<HTMLElement>(`.pmd-tab[data-uid="${uid}"]`)!;

/** jsdom has no layout: give every tab a 100px-wide box in strip order,
 *  and each segment the box spanning its tabs. */
function fakeLayout(strip: WorkspaceTabStrip): void {
  const all = [...strip.el.querySelectorAll<HTMLElement>('.pmd-tab')];
  const rect = (left: number, width: number): DOMRect =>
    ({ left, right: left + width, width, top: 0, bottom: 30, height: 30, x: left, y: 0, toJSON() {} }) as DOMRect;
  all.forEach((el, i) => {
    el.getBoundingClientRect = () => rect(i * 100, 100);
  });
  for (const seg of strip.el.querySelectorAll<HTMLElement>('.pmd-tab-seg')) {
    const own = [...seg.querySelectorAll<HTMLElement>('.pmd-tab')].map((t) => all.indexOf(t));
    seg.getBoundingClientRect = () => rect(Math.min(...own) * 100, own.length * 100);
  }
}

function drag(strip: WorkspaceTabStrip, uid: string, toX: number): void {
  const el = tabEl(strip, uid);
  const startX = el.getBoundingClientRect().left + 50;
  el.dispatchEvent(new PointerEvent('pointerdown', { button: 0, clientX: startX, clientY: 10, bubbles: true }));
  window.dispatchEvent(new PointerEvent('pointermove', { clientX: startX + 10, clientY: 10 }));
  window.dispatchEvent(new PointerEvent('pointermove', { clientX: toX, clientY: 10 }));
  window.dispatchEvent(new PointerEvent('pointerup', { button: 0, clientX: toX, clientY: 10 }));
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('WorkspaceTabStrip rendering', () => {
  it('renders one tab per document, the active one marked', () => {
    const { strip } = makeStrip();
    strip.render(model());
    strip.flush();
    const tabs = [...strip.el.querySelectorAll<HTMLElement>('.pmd-tab')];
    expect(tabs.map((t) => t.querySelector('.pmd-tab-name')!.textContent)).toEqual([
      'Aff.cmir',
      'Neg.docx',
      'Notes.cmir',
    ]);
    expect(tabs.map((t) => t.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false']);
    expect(strip.el.classList.contains('pmd-tab-strip-split')).toBe(false);
    expect(strip.el.querySelector('.pmd-tab-seg-badge')).toBeNull();
  });

  it('groups tabs by pane, with pane numbers, once there are several panes', () => {
    const { strip } = makeStrip();
    strip.render(model({ split: true }));
    strip.flush();
    expect(strip.el.classList.contains('pmd-tab-strip-split')).toBe(true);
    const badges = [...strip.el.querySelectorAll('.pmd-tab-seg-badge')].map((b) => b.textContent);
    expect(badges).toEqual(['1', '2']);
    expect(strip.el.querySelectorAll('.pmd-tab-seg-divider')).toHaveLength(1);
  });

  it('coalesces renders and keeps the elements when the model is unchanged', () => {
    const { strip } = makeStrip();
    strip.render(model());
    strip.flush();
    const before = tabEl(strip, 'a');
    strip.render(model());
    strip.flush();
    // A rebuild would replace the × a press may be straddling.
    expect(tabEl(strip, 'a')).toBe(before);
  });

  it('repaints a changed model (unsaved dot, rename)', () => {
    const { strip } = makeStrip();
    strip.render(model({ dirty: true }));
    strip.flush();
    expect(tabEl(strip, 'a').querySelector<HTMLElement>('.pmd-tab-dirty')!.hidden).toBe(false);
    strip.render(model({ dirty: false, name: 'Case.cmir' }));
    strip.flush();
    expect(tabEl(strip, 'a').querySelector<HTMLElement>('.pmd-tab-dirty')!.hidden).toBe(true);
    expect(tabEl(strip, 'a').querySelector('.pmd-tab-name')!.textContent).toBe('Case.cmir');
  });
});

describe('WorkspaceTabStrip gestures', () => {
  it('a click selects, × and a middle click close, right-click asks for the menu', () => {
    const { strip, cb } = makeStrip();
    strip.render(model());
    strip.flush();
    const b = tabEl(strip, 'b');
    b.dispatchEvent(new PointerEvent('pointerdown', { button: 0, clientX: 1, clientY: 1, bubbles: true }));
    window.dispatchEvent(new PointerEvent('pointerup', { button: 0, clientX: 1, clientY: 1 }));
    expect(cb.onSelect).toHaveBeenCalledWith('slot1', 'b');

    b.querySelector<HTMLButtonElement>('.pmd-tab-close')!.click();
    expect(cb.onClose).toHaveBeenCalledWith('slot1', 'b');

    tabEl(strip, 'c').dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true }));
    expect(cb.onClose).toHaveBeenCalledWith('slot1', 'c');

    tabEl(strip, 'a').dispatchEvent(new MouseEvent('contextmenu', { clientX: 7, clientY: 9, bubbles: true }));
    expect(cb.onTabContextMenu).toHaveBeenCalledWith('slot1', 'a', 7, 9);
    expect(cb.onSelect).toHaveBeenCalledTimes(1);
  });

  it('a press on × never selects', () => {
    const { strip, cb } = makeStrip();
    strip.render(model());
    strip.flush();
    const close = tabEl(strip, 'b').querySelector<HTMLButtonElement>('.pmd-tab-close')!;
    close.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }));
    window.dispatchEvent(new PointerEvent('pointerup', { button: 0 }));
    expect(cb.onSelect).not.toHaveBeenCalled();
  });

  it('dragging a tab past its neighbour reorders the pane', () => {
    const { strip, cb } = makeStrip();
    strip.render(model());
    strip.flush();
    fakeLayout(strip);
    // "a" (0–100) dropped right of the middle of "c" (200–300).
    drag(strip, 'a', 280);
    expect(cb.onReorderSegment).toHaveBeenCalledWith('slot1', ['b', 'c', 'a']);
    expect(cb.onSelect).not.toHaveBeenCalled();
    expect(document.querySelector('.pmd-tab-drag-proxy')).toBeNull();
  });

  it("dragging a tab onto another pane's tabs moves it there", () => {
    const { strip, cb } = makeStrip();
    strip.render(model({ split: true }));
    strip.flush();
    fakeLayout(strip);
    // Segment 2 holds "d" at 300–400; drop "b" left of its middle.
    drag(strip, 'b', 320);
    expect(cb.onMoveTabToSegment).toHaveBeenCalledWith('b', 'slot1', 'slot2', ['b', 'd']);
    expect(cb.onReorderSegment).not.toHaveBeenCalled();
  });

  it('a cancelled drag reports nothing, and a later release does not replay it', () => {
    const { strip, cb } = makeStrip();
    strip.render(model());
    strip.flush();
    fakeLayout(strip);
    tabEl(strip, 'a').dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, clientX: 50, clientY: 10, bubbles: true }),
    );
    window.dispatchEvent(new PointerEvent('pointermove', { clientX: 60, clientY: 10 }));
    window.dispatchEvent(new PointerEvent('pointermove', { clientX: 280, clientY: 10 }));
    window.dispatchEvent(new PointerEvent('pointercancel', {}));
    expect(document.querySelector('.pmd-tab-drag-proxy')).toBeNull();
    // A tap somewhere else afterwards.
    window.dispatchEvent(new PointerEvent('pointerup', { button: 0, clientX: 280, clientY: 10 }));
    expect(cb.onReorderSegment).not.toHaveBeenCalled();
    expect(cb.onSelect).not.toHaveBeenCalled();
    // The strip renders again (no drag holding rebuilds back).
    strip.render(model({ name: 'Renamed.cmir' }));
    strip.flush();
    expect(tabEl(strip, 'a').querySelector('.pmd-tab-name')!.textContent).toBe('Renamed.cmir');
  });

  it('holds a rebuild while a tab is dragged and applies it on drop', () => {
    const { strip } = makeStrip();
    strip.render(model());
    strip.flush();
    fakeLayout(strip);
    const el = tabEl(strip, 'a');
    el.dispatchEvent(new PointerEvent('pointerdown', { button: 0, clientX: 50, clientY: 10, bubbles: true }));
    window.dispatchEvent(new PointerEvent('pointermove', { clientX: 70, clientY: 10 }));
    strip.render(model({ name: 'Renamed.cmir' }));
    strip.flush();
    expect(tabEl(strip, 'a')).toBe(el); // the dragged element survives
    window.dispatchEvent(new PointerEvent('pointerup', { button: 0, clientX: 70, clientY: 10 }));
    strip.flush();
    expect(tabEl(strip, 'a').querySelector('.pmd-tab-name')!.textContent).toBe('Renamed.cmir');
  });
});

// @vitest-environment jsdom
/**
 * The three-pane shell asks the tab strip to render on every caret move and
 * every heavy update. An unchanged model must leave the tab elements alone —
 * a rebuild replaces every tab and × button, so a × press that straddled one
 * never reached its click handler — while a real change (a save clearing the
 * unsaved dot, a rename) still repaints.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { WorkspaceTabStrip, type TabModel } from '../../src/editor/workspace-tabs.js';

function model(opts: { dirty?: boolean; name?: string } = {}): TabModel {
  return {
    segments: [
      {
        slotId: 'slot1',
        focused: true,
        tabs: [
          { uid: 'a', filename: opts.name ?? 'A.cmir', dirty: opts.dirty ?? false, active: true, kind: 'doc' },
          { uid: 'b', filename: 'B.docx', dirty: false, active: false, kind: 'doc' },
        ],
      },
    ],
  };
}

function makeStrip(): WorkspaceTabStrip {
  const strip = new WorkspaceTabStrip({
    onSelect: () => {},
    onClose: () => {},
    onReorderSegment: () => {},
  });
  document.body.appendChild(strip.el);
  return strip;
}

const tabA = (strip: WorkspaceTabStrip): HTMLElement =>
  strip.el.querySelector<HTMLElement>('.pmd-tab[data-uid="a"]')!;

afterEach(() => {
  document.body.innerHTML = '';
});

describe('WorkspaceTabStrip render', () => {
  it('an unchanged model keeps the existing tab elements', () => {
    const strip = makeStrip();
    strip.render(model());
    strip.flush();
    const before = tabA(strip);
    expect(before).not.toBeNull();
    strip.render(model());
    strip.flush();
    expect(tabA(strip)).toBe(before);
  });

  it('a changed model repaints (unsaved dot clears, rename shows)', () => {
    const strip = makeStrip();
    strip.render(model({ dirty: true }));
    strip.flush();
    expect(tabA(strip).querySelector<HTMLElement>('.pmd-tab-dirty')!.hidden).toBe(false);
    strip.render(model({ dirty: false }));
    strip.flush();
    expect(tabA(strip).querySelector<HTMLElement>('.pmd-tab-dirty')!.hidden).toBe(true);
    strip.render(model({ name: 'Case.cmir' }));
    strip.flush();
    expect(tabA(strip).querySelector('.pmd-tab-name')!.textContent).toBe('Case.cmir');
  });
});

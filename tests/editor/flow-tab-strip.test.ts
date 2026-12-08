import { describe, expect, it } from 'vitest';
import {
  revealScrollLeft,
  stepSheet,
  TAB_INK_BASE_PX,
  tabInkTransform,
  tabStripEdges,
} from '../../src/editor/flow/flow-tab-strip.js';

describe('Flow sheet tab strip geometry', () => {
  it('says which ends hide tabs; a strip that fits has none', () => {
    expect(tabStripEdges(0, 400, 400)).toEqual({ start: false, end: false });
    expect(tabStripEdges(0, 400.6, 400)).toEqual({ start: false, end: false });
    expect(tabStripEdges(0, 900, 400)).toEqual({ start: false, end: true });
    expect(tabStripEdges(200, 900, 400)).toEqual({ start: true, end: true });
    expect(tabStripEdges(500, 900, 400)).toEqual({ start: true, end: false });
    // Not laid out yet.
    expect(tabStripEdges(0, 0, 0)).toEqual({ start: false, end: false });
  });

  it('scrolls a cut-off tab into view clear of the fades, and leaves a visible one alone', () => {
    const strip = { scrollLeft: 0, clientWidth: 400, scrollWidth: 1000 };
    // Already whole and clear of the edge.
    expect(revealScrollLeft({ left: 100, width: 120 }, strip)).toBe(0);
    // Past the right end: just far enough, plus the margin.
    expect(revealScrollLeft({ left: 500, width: 120 }, strip)).toBe(500 + 120 + 24 - 400);
    // Before the left end.
    expect(revealScrollLeft({ left: 300, width: 100 }, { ...strip, scrollLeft: 450 })).toBe(276);
    // Clamped to the scroll range.
    expect(revealScrollLeft({ left: 930, width: 70 }, strip)).toBe(600);
    expect(revealScrollLeft({ left: 4, width: 90 }, { ...strip, scrollLeft: 200 })).toBe(0);
  });

  it('places the ink inset under a tab by transform only', () => {
    expect(TAB_INK_BASE_PX).toBe(100);
    expect(tabInkTransform(40, 120)).toBe('translateX(50px) scaleX(1)');
    expect(tabInkTransform(0, 70)).toBe('translateX(10px) scaleX(0.5)');
    // Never narrower than 8px, centred.
    expect(tabInkTransform(10, 12)).toBe('translateX(12px) scaleX(0.08)');
  });

  it('steps through sheets, wrapping; nothing to step with one', () => {
    const ids = ['a', 'b', 'c'];
    expect(stepSheet(ids, 'a', 1)).toBe('b');
    expect(stepSheet(ids, 'c', 1)).toBe('a');
    expect(stepSheet(ids, 'a', -1)).toBe('c');
    expect(stepSheet(['a'], 'a', 1)).toBeNull();
    // An unknown active id counts as the first.
    expect(stepSheet(ids, 'zzz', 1)).toBe('b');
  });
});

/**
 * Geometry for the sheet tab strip at the bottom of a Flow (flow-view.ts).
 * Pure, so the overflow rules are unit-tested without layout.
 *
 *   - The strip scrolls sideways when the sheets do not fit; its edges fade
 *     where tabs are cut off, and the sheet list button shows.
 *   - Switching sheets scrolls the active tab into view, with a margin so
 *     it never sits under a faded edge.
 *   - The active tab's ink (a short line in its side's colour) glides
 *     between tabs: it is placed with a transform only.
 */

/** Below this many px of hidden content an edge counts as flush (sub-pixel
 *  rounding at high zoom). */
const EDGE_SLACK = 1;

/** Which ends of the strip hide tabs. */
export function tabStripEdges(scrollLeft: number, scrollWidth: number, clientWidth: number): { start: boolean; end: boolean } {
  if (clientWidth <= 0 || scrollWidth - clientWidth <= EDGE_SLACK) return { start: false, end: false };
  return {
    start: scrollLeft > EDGE_SLACK,
    end: scrollLeft + clientWidth < scrollWidth - EDGE_SLACK,
  };
}

/** The scroll position that shows a tab at `left`..`left + width` whole,
 *  `margin` px clear of the strip's edges (the fades); unchanged when it
 *  already is. */
export function revealScrollLeft(
  tab: { left: number; width: number },
  strip: { scrollLeft: number; clientWidth: number; scrollWidth: number },
  margin = 24,
): number {
  const max = Math.max(0, strip.scrollWidth - strip.clientWidth);
  let next = strip.scrollLeft;
  if (tab.left - margin < next) next = tab.left - margin;
  else if (tab.left + tab.width + margin > next + strip.clientWidth) next = tab.left + tab.width + margin - strip.clientWidth;
  return Math.round(Math.max(0, Math.min(max, next)));
}

/** Base width of the ink element; it is scaled to the tab. */
export const TAB_INK_BASE_PX = 100;

/** The ink's transform under a tab: inset `inset` px each side, never
 *  narrower than 8 px. */
export function tabInkTransform(left: number, width: number, inset = 10): string {
  const w = Math.max(8, width - inset * 2);
  const x = left + (width - w) / 2;
  return `translateX(${Math.round(x * 10) / 10}px) scaleX(${Math.round((w / TAB_INK_BASE_PX) * 1000) / 1000})`;
}

/** The sheet `delta` steps from `activeId`, wrapping; null with one sheet. */
export function stepSheet(ids: readonly string[], activeId: string, delta: number): string | null {
  if (ids.length < 2) return null;
  const at = Math.max(0, ids.indexOf(activeId));
  const n = ids.length;
  return ids[(((at + delta) % n) + n) % n] ?? null;
}

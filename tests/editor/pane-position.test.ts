// @vitest-environment jsdom
/**
 * Tab / slot-stack switches must bring a document back to the exact spot
 * it showed — same top block, same pixel offset, same selection — on a
 * long document whose cards lay out lazily (`content-visibility: auto`).
 *
 * jsdom has no layout, so the pane is a simulated lazy layout: every
 * top-level block has a real height and a placeholder height; a block
 * shows its placeholder until it has been near the viewport during a
 * rendering update (then keeps its real height, like `contain-intrinsic-
 * size: auto`). A detach loses every remembered size — the worst case.
 * Frames run in browser order: rAF callbacks, then layout (blocks near
 * the viewport materialize), then ResizeObserver callbacks, then paint.
 */
import { describe, expect, it } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorState, TextSelection } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { schema } from '../../src/schema/index.js';
import { makeDocRef, resolveDocRef } from '../../src/editor/doc-anchor.js';
import {
  capturePanePosition,
  restorePanePosition,
  type PaneGeometry,
  type RestoreScheduler,
} from '../../src/editor/pane-position.js';

const LINE = 20;
/** The restore holds for several stable frames before letting go. */
const STABLE_FRAMES_AT_LEAST = 3;

function card(id: string, text: string, bodyText: string): PMNode {
  return schema.nodes['card']!.create(null, [
    schema.nodes['tag']!.create({ id }, schema.text(text)),
    schema.nodes['card_body']!.create(null, schema.text(bodyText)),
  ]);
}

function longDoc(n: number, prefix = 'c'): PMNode {
  const cards: PMNode[] = [];
  for (let i = 0; i < n; i++) {
    cards.push(card(`${prefix}${i}`, `Tag ${i}`, `Body text of card ${i} `.repeat(3 + (i % 7))));
  }
  return schema.nodes['doc']!.create(null, cards);
}

/** Deterministic "real" heights, 60–460px. */
function realHeight(i: number): number {
  return 60 + ((i * 7919) % 401);
}

class LazyPane {
  scrollTop = 0;
  readonly viewport = 600;
  /** How far beyond the viewport cards count as relevant. */
  readonly margin = 300;
  materialized = new Set<number>();
  private frameQueue: Array<() => void> = [];
  private resizeCbs = new Set<() => void>();
  private scrollCbs = new Set<() => void>();
  /** Anchor y at each paint (for the flash check). */
  painted: number[] = [];

  constructor(public doc: PMNode) {}

  private starts(): number[] {
    const out: number[] = [];
    let p = 0;
    this.doc.forEach((child) => {
      out.push(p);
      p += child.nodeSize;
    });
    return out;
  }
  height(i: number): number {
    return this.materialized.has(i) ? realHeight(i) : 200;
  }
  blockTop(i: number): number {
    let y = 0;
    for (let j = 0; j < i; j++) y += this.height(j);
    return y;
  }
  total(): number {
    return this.blockTop(this.doc.childCount);
  }
  blockOfPos(pos: number): number {
    const s = this.starts();
    let i = 0;
    while (i + 1 < s.length && s[i + 1]! <= pos) i++;
    return i;
  }
  /** Document y of the line holding `pos`. Inside a block, 40 positions
   *  per line; a placeholder-sized block still lays out its lines (forced
   *  layout of a skipped subtree), clipped to its box. */
  docY(pos: number): number {
    const i = this.blockOfPos(pos);
    const offset = pos - this.starts()[i]!;
    const lines = Math.max(1, Math.floor(this.height(i) / LINE));
    return this.blockTop(i) + Math.min(Math.floor(offset / 40), lines - 1) * LINE;
  }
  clamp(v: number): number {
    return Math.max(0, Math.min(v, Math.max(0, this.total() - this.viewport)));
  }
  geometry(): PaneGeometry {
    return {
      getScrollTop: () => this.scrollTop,
      setScrollTop: (v) => {
        this.scrollTop = this.clamp(v);
      },
      measure: (pos) => this.docY(pos) - this.scrollTop,
      posAtOffset: (dy) => {
        const y = this.scrollTop + dy;
        const s = this.starts();
        for (let i = 0; i < this.doc.childCount; i++) {
          const top = this.blockTop(i);
          if (y < top + this.height(i)) {
            const line = Math.floor((y - top) / LINE);
            return s[i]! + 1 + line * 40;
          }
        }
        return null;
      },
    };
  }
  scheduler(): RestoreScheduler {
    return {
      frame: (cb) => {
        this.frameQueue.push(cb);
        return () => {
          this.frameQueue = this.frameQueue.filter((f) => f !== cb);
        };
      },
      observeResize: (cb) => {
        this.resizeCbs.add(cb);
        return () => this.resizeCbs.delete(cb);
      },
      observeUserScroll: (cb) => {
        this.scrollCbs.add(cb);
        return () => this.scrollCbs.delete(cb);
      },
    };
  }
  /** Mark every block near the viewport materialized; true if any height
   *  changed. */
  private layout(): boolean {
    let changed = false;
    for (let i = 0; i < this.doc.childCount; i++) {
      const top = this.blockTop(i);
      const bottom = top + this.height(i);
      if (bottom >= this.scrollTop - this.margin && top <= this.scrollTop + this.viewport + this.margin) {
        if (!this.materialized.has(i)) {
          this.materialized.add(i);
          changed = true;
        }
      }
    }
    return changed;
  }
  runFrame(anchorPos: number | null): void {
    const queued = this.frameQueue;
    this.frameQueue = [];
    for (const cb of queued) cb();
    // Layout + ResizeObserver rounds (browsers loop RO deliveries).
    for (let round = 0; round < 8; round++) {
      if (!this.layout()) break;
      for (const cb of [...this.resizeCbs]) cb();
    }
    if (anchorPos !== null) this.painted.push(this.docY(anchorPos) - this.scrollTop);
  }
  pending(): boolean {
    return this.frameQueue.length > 0;
  }
  userScroll(by: number): void {
    for (const cb of [...this.scrollCbs]) cb();
    this.scrollTop = this.clamp(this.scrollTop + by);
  }
  /** Settle as a long-visited document would be: everything near the
   *  current spot materialized (scrolling there materialized the path). */
  visitTo(scrollTop: number): void {
    for (let i = 0; i < this.doc.childCount; i++) this.materialized.add(i);
    this.scrollTop = this.clamp(scrollTop);
  }
  /** Detach + reattach: remembered sizes lost (worst case). */
  forgetLayout(): void {
    this.materialized.clear();
    this.scrollTop = 0;
  }
}

function topBlockAndOffset(pane: LazyPane): { block: number; offset: number } {
  const y = pane.scrollTop;
  for (let i = 0; i < pane.doc.childCount; i++) {
    const top = pane.blockTop(i);
    if (y < top + pane.height(i)) return { block: i, offset: y - top };
  }
  return { block: -1, offset: 0 };
}

describe('doc-anchor references', () => {
  it('resolves to the raw position for the same snapshot', () => {
    const doc = longDoc(5);
    const ref = makeDocRef(doc, 30);
    expect(resolveDocRef(ref, doc)).toBe(30);
  });

  it('follows its card when content is inserted above it', () => {
    const doc = longDoc(10);
    let target = 0;
    doc.forEach((child, offset, i) => {
      if (i === 6) target = offset + 5;
    });
    const ref = makeDocRef(doc, target);
    expect(ref.blockId).toBe('c6');
    const extra = card('new', 'Inserted', 'Inserted body text that is long');
    const edited = schema.nodes['doc']!.create(null, [extra, ...childrenOf(doc)]);
    const moved = resolveDocRef(ref, edited);
    expect(moved).toBe(target + extra.nodeSize);
    expect(edited.resolve(moved).parent.textContent).toBe(doc.resolve(target).parent.textContent);
  });

  it('a loose paragraph is referenced from the heading before it', () => {
    const para = schema.nodes['paragraph']!.create(null, schema.text('loose text here'));
    const doc = schema.nodes['doc']!.create(null, [card('a', 'A', 'body'), para]);
    const pos = doc.child(0).nodeSize + 3;
    const ref = makeDocRef(doc, pos);
    expect(ref.blockId).toBe('a');
    expect(ref.viaChild).toBe(true);
    expect(resolveDocRef(ref, doc.copy(doc.content))).toBe(pos);
  });
});

describe('restorePanePosition on a lazily laid-out document', () => {
  function scenario(scrollTo: number) {
    const doc = longDoc(300);
    const pane = new LazyPane(doc);
    pane.visitTo(scrollTo);
    const captured = capturePanePosition(doc, pane.geometry())!;
    expect(captured).not.toBeNull();
    const before = topBlockAndOffset(pane);
    pane.forgetLayout();
    return { doc, pane, captured, before };
  }

  it('brings back the same top block and pixel offset, without a visible jump', () => {
    for (const scrollTo of [12_345, 40_000, 3_210, 61_777]) {
      const { doc, pane, captured, before } = scenario(scrollTo);
      const handle = restorePanePosition(captured, doc, pane.geometry(), {
        isCurrent: () => true,
        scheduler: pane.scheduler(),
      });
      // The first paint already shows the right spot (sync passes).
      pane.painted = [];
      let frames = 0;
      while (pane.pending() && frames < 200) {
        pane.runFrame(resolveDocRef(captured.ref, doc));
        frames++;
      }
      expect(handle.done).toBe(true);
      const after = topBlockAndOffset(pane);
      expect(after.block).toBe(before.block);
      expect(Math.abs(after.offset - before.offset)).toBeLessThanOrEqual(1);
      expect(pane.painted.length).toBeGreaterThan(STABLE_FRAMES_AT_LEAST);
      // Every painted frame had the anchor where it was captured: no flash.
      for (const y of pane.painted) expect(Math.abs(y - captured.topBefore)).toBeLessThanOrEqual(1);
    }
  });

  it('the old single correction drifts in the same scenario (root cause)', () => {
    const { doc, pane, captured, before } = scenario(40_000);
    const geom = pane.geometry();
    // Old behaviour: raw scrollTop, correct until within 1px once, stop.
    geom.setScrollTop(captured.scrollTop);
    const pos = resolveDocRef(captured.ref, doc);
    for (let i = 0; i < 6; i++) {
      const d = geom.measure(pos)! - captured.topBefore;
      if (Math.abs(d) < 1) break;
      geom.setScrollTop(geom.getScrollTop() + d);
    }
    pane.runFrame(null); // cards near the viewport materialize afterwards
    const after = topBlockAndOffset(pane);
    const drift = Math.abs(geom.measure(pos)! - captured.topBefore);
    expect(after.block !== before.block || drift > 1).toBe(true);
  });

  it('re-resolves by heading id after a background edit above the spot', () => {
    const { doc, pane, captured, before } = scenario(20_000);
    // A co-editor inserts a card at the very top while the tab is hidden.
    const extra = card('remote', 'Remote', 'Remote body');
    const edited = schema.nodes['doc']!.create(null, [extra, ...childrenOf(doc)]);
    pane.doc = edited;
    restorePanePosition(captured, edited, pane.geometry(), {
      isCurrent: () => true,
      scheduler: pane.scheduler(),
    });
    for (let f = 0; f < 200 && pane.pending(); f++) pane.runFrame(null);
    const after = topBlockAndOffset(pane);
    // Same card on top — one index later, because a card was added above.
    expect(after.block).toBe(before.block + 1);
    const pos = resolveDocRef(captured.ref, edited);
    expect(Math.abs(pane.geometry().measure(pos)! - captured.topBefore)).toBeLessThanOrEqual(1);
  });

  it("stops at the user's first scroll gesture", () => {
    const { doc, pane, captured } = scenario(30_000);
    const handle = restorePanePosition(captured, doc, pane.geometry(), {
      isCurrent: () => true,
      scheduler: pane.scheduler(),
    });
    pane.userScroll(-500);
    expect(handle.done).toBe(true);
    const at = pane.scrollTop;
    for (let f = 0; f < 20; f++) pane.runFrame(null);
    // Only layout changes from here; the restore never writes again.
    expect(pane.pending()).toBe(false);
    expect(pane.scrollTop).toBe(at);
  });

  it('stands down when another document takes the pane', () => {
    const { doc, pane, captured } = scenario(30_000);
    let current = true;
    const handle = restorePanePosition(captured, doc, pane.geometry(), {
      isCurrent: () => current,
      scheduler: pane.scheduler(),
    });
    current = false;
    pane.runFrame(null);
    expect(handle.done).toBe(true);
  });
});

describe('tab switch keeps the selection', () => {
  it('detaching and remounting a retained view leaves its selection alone', () => {
    const doc = longDoc(50);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const view = new EditorView(host, { state: EditorState.create({ doc }) });
    const sel = TextSelection.create(doc, 400, 420);
    view.dispatch(view.state.tr.setSelection(sel));
    const pane = new LazyPane(doc);
    pane.visitTo(5_000);
    const captured = capturePanePosition(doc, pane.geometry())!;
    host.removeChild(view.dom);
    pane.forgetLayout();
    host.appendChild(view.dom);
    restorePanePosition(captured, view.state.doc, pane.geometry(), {
      isCurrent: () => true,
      scheduler: pane.scheduler(),
    });
    for (let f = 0; f < 100 && pane.pending(); f++) pane.runFrame(null);
    expect(view.state.selection.eq(sel)).toBe(true);
    view.destroy();
    host.remove();
  });
});

function childrenOf(doc: PMNode): PMNode[] {
  const out: PMNode[] = [];
  doc.forEach((c) => out.push(c));
  return out;
}

describe('three-pane shell wiring', () => {
  it('mounts through the settling restore, keyed by heading id, not the old one-shot refine', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(resolve(process.cwd(), 'src/editor/multi-pane-shell.ts'), 'utf8');
    expect(src).toContain('restorePanePosition(');
    expect(src).toContain('capturePanePosition(');
    expect(src).not.toContain('refineScrollToAnchor');
    // A detach retires a restore still settling for the outgoing doc.
    const detach = src.slice(src.indexOf('private detachVisible(): void {'));
    expect(detach.slice(0, detach.indexOf('removeChild(rec.editorEl)'))).toContain('this.paneRestore?.cancel()');
  });
});

describe('a caret move ends a settling restore', () => {
  it('the doc record cancels the pane restore on a selection change or scrollIntoView', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(resolve(process.cwd(), 'src/editor/multi-pane-shell.ts'), 'utf8');
    expect(src).toMatch(
      /\(tx\.selectionSet && !prevState\.selection\.eq\(next\.selection\)\) \|\| tx\.scrolledIntoView\)\s*\{\s*record\.owner\.cancelPaneRestore\(\);/,
    );
  });
});

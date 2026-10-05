/**
 * Live views: the per-transaction re-derive is skipped when no step can change
 * what any view shows. It used to run on every doc change (a heading walk per
 * source, a copy and a deep compare per view), so with live views in a large
 * doc every keystroke anywhere, and every received co-edit batch, paid it.
 *
 * The gate tracks the spans the views read (each view's node and its source
 * section, heading included). These pin the edits that must still re-derive:
 * mark steps (empty StepMaps), edits at a section's boundary, a missing source
 * coming back, a new view, and a nested view's source.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EditorState, type Transaction } from 'prosemirror-state';
import { history, undo } from 'prosemirror-history';
import { type Node as PMNode } from 'prosemirror-model';
import { schema, newHeadingId } from '../../src/schema/index.js';
import { createSelfRefNode, isSelfRef, makeProjectionResolver } from '../../src/editor/self-transclusion.js';
import { rewriteHeadingIdsInFragment } from '../../src/editor/transclusion.js';
import { makeSelfRefPlugin } from '../../src/editor/self-transclusion-plugin.js';

const resolvers = vi.hoisted(() => ({ made: 0 }));
vi.mock('../../src/editor/self-transclusion.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../src/editor/self-transclusion.js')>();
  return {
    ...mod,
    makeProjectionResolver: (doc: PMNode) => {
      resolvers.made++;
      return mod.makeProjectionResolver(doc);
    },
  };
});

const block = (t: string, id: string = newHeadingId()): PMNode =>
  schema.nodes['block']!.create({ id }, schema.text(t));
function card(tag: string, body: string): PMNode {
  return schema.nodes['card']!.createChecked(null, [
    schema.nodes['tag']!.create({ id: newHeadingId() }, schema.text(tag)),
    schema.nodes['card_body']!.create(null, schema.text(body)),
  ]);
}
const view = (src: string): PMNode => createSelfRefNode(schema, src, `↳ ${src}`);

function apply(state: EditorState, tr: Transaction): EditorState {
  return state.applyTransaction(tr).state;
}

/** A state whose views are already filled, with history so undo can be
 *  exercised. The first doc change runs the full re-derive (as an
 *  EditorView's mount pass would). */
function create(children: PMNode[]): EditorState {
  const state = EditorState.create({
    doc: schema.nodes['doc']!.create(null, children),
    plugins: [history(), makeSelfRefPlugin()],
  });
  return apply(state, state.tr.insert(0, block('Top')).setMeta('addToHistory', false));
}

/** Text of each live view's mirrored card bodies, in doc order. */
function viewBodies(doc: PMNode): string[][] {
  const out: string[][] = [];
  doc.descendants((n) => {
    if (!isSelfRef(n)) return true;
    const bodies: string[] = [];
    n.descendants((c) => {
      if (c.type.name === 'card_body') bodies.push(c.textContent);
      return true;
    });
    out.push(bodies);
    return false;
  });
  return out;
}

/** Position just inside the end of the first card_body whose text is `text`
 *  (outside any view). */
function bodyEnd(doc: PMNode, text: string): number {
  let at = -1;
  doc.descendants((n, pos) => {
    if (at >= 0 || isSelfRef(n)) return false;
    if (n.type.name === 'card_body' && n.textContent === text) at = pos + 1 + n.content.size;
    return at < 0;
  });
  expect(at, `card body "${text}"`).toBeGreaterThan(0);
  return at;
}

function headingPos(doc: PMNode, id: string): number {
  let at = -1;
  doc.descendants((n, pos) => {
    if (at >= 0 || isSelfRef(n)) return false;
    if (n.attrs['id'] === id) at = pos;
    return at < 0;
  });
  expect(at, `heading ${id}`).toBeGreaterThanOrEqual(0);
  return at;
}

beforeEach(() => {
  resolvers.made = 0;
});

describe('live view re-derive gate', () => {
  const docWithView = (): EditorState =>
    create([block('Src', 'src'), card('Alpha', 'alpha'), block('Mid', 'mid'), card('Beta', 'beta'), block('Home'), view('src'), card('Far', 'far')]);

  it('typing outside every view and source does not re-derive', () => {
    let state = docWithView();
    expect(viewBodies(state.doc)).toEqual([['alpha']]);
    resolvers.made = 0;
    state = apply(state, state.tr.insertText('!', bodyEnd(state.doc, 'far')));
    state = apply(state, state.tr.insertText('?', bodyEnd(state.doc, 'beta')));
    expect(resolvers.made).toBe(0);
    expect(viewBodies(state.doc)).toEqual([['alpha']]);
  });

  it('typing inside the source re-derives the view', () => {
    let state = docWithView();
    state = apply(state, state.tr.insertText(' EDIT', bodyEnd(state.doc, 'alpha')));
    expect(viewBodies(state.doc)).toEqual([['alpha EDIT']]);
    // …and the carried spans stay right after the view's children grew.
    resolvers.made = 0;
    state = apply(state, state.tr.insertText('!', bodyEnd(state.doc, 'far')));
    expect(resolvers.made).toBe(0);
    state = apply(state, state.tr.insertText('2', bodyEnd(state.doc, 'alpha EDIT')));
    expect(viewBodies(state.doc)).toEqual([['alpha EDIT2']]);
  });

  it('bolding a run inside a source updates the view (a mark step has an empty StepMap)', () => {
    let state = docWithView();
    const end = bodyEnd(state.doc, 'alpha');
    state = apply(state, state.tr.addMark(end - 5, end, schema.marks['bold']!.create()));
    let bold = false;
    state.doc.descendants((n) => {
      if (!isSelfRef(n)) return true;
      n.descendants((c) => {
        if (c.isText && c.marks.some((m) => m.type.name === 'bold')) bold = true;
      });
      return false;
    });
    expect(bold).toBe(true);
  });

  it("deleting the next heading (the source section's end) grows the view", () => {
    let state = docWithView();
    const mid = headingPos(state.doc, 'mid');
    state = apply(state, state.tr.delete(mid, mid + state.doc.nodeAt(mid)!.nodeSize));
    expect(viewBodies(state.doc)).toEqual([['alpha', 'beta']]);
  });

  it('inserting a block heading inside a source section shrinks the view', () => {
    let state = docWithView();
    const src = headingPos(state.doc, 'src');
    state = apply(state, state.tr.insert(src + state.doc.nodeAt(src)!.nodeSize, block('Split')));
    expect(viewBodies(state.doc)).toEqual([[]]);
  });

  it('undoing the deletion of a source heading refills a "missing" view', () => {
    let state = docWithView();
    const src = headingPos(state.doc, 'src');
    state = apply(state, state.tr.delete(src, src + state.doc.nodeAt(src)!.nodeSize));
    expect(viewBodies(state.doc)).toEqual([[]]); // source not found
    // An unrelated keystroke in between must not lose track of the missing view.
    state = apply(state, state.tr.insertText('!', bodyEnd(state.doc, 'far')));
    undo(state, (tr) => {
      state = apply(state, tr);
    }); // the keystroke
    undo(state, (tr) => {
      state = apply(state, tr);
    }); // the heading deletion
    expect(viewBodies(state.doc)).toEqual([['alpha']]);
  });

  it('a heading arriving elsewhere with a missing source id fills the view', () => {
    let state = create([block('Home'), view('later'), card('Far', 'far')]);
    expect(viewBodies(state.doc)).toEqual([[]]);
    state = apply(state, state.tr.insert(state.doc.content.size, [block('Later', 'later'), card('Gamma', 'gamma')]));
    expect(viewBodies(state.doc)).toEqual([['gamma']]);
  });

  it('a newly inserted view is filled', () => {
    let state = docWithView();
    state = apply(state, state.tr.insert(state.doc.content.size, view('mid')));
    expect(viewBodies(state.doc)).toEqual([['alpha'], ['beta']]);
  });

  it("editing a nested view's source updates the outer view", () => {
    // Outer view → A; A's section holds a view → B.
    let state = create([
      block('A', 'a'),
      card('In A', 'in a'),
      view('b'),
      block('B', 'b'),
      card('In B', 'in b'),
      block('Home'),
      view('a'),
      card('Far', 'far'),
    ]);
    expect(viewBodies(state.doc)).toEqual([['in b'], ['in a', 'in b']]);
    state = apply(state, state.tr.insertText('!', bodyEnd(state.doc, 'in b')));
    expect(viewBodies(state.doc)).toEqual([['in b!'], ['in a', 'in b!']]);
  });
});

describe('live view re-derive gate — randomized', () => {
  /** Every view equals its freshly resolved projection (ids blanked) — what a
   *  full re-derive would produce (one shared-memo resolver, as it uses, so a
   *  cycle breaks at the same point). */
  function viewsAreFresh(doc: PMNode): boolean {
    const resolve = makeProjectionResolver(doc);
    let fresh = true;
    doc.descendants((n) => {
      if (!fresh) return false;
      if (!isSelfRef(n)) return true;
      const target = rewriteHeadingIdsInFragment(
        resolve(String(n.attrs['source_heading_id'] ?? '')).content,
        () => '',
      );
      if (!n.content.eq(target)) fresh = false;
      return false;
    });
    return fresh;
  }

  /** Positions inside textblocks, outside any view. */
  function textPositions(doc: PMNode): number[] {
    const out: number[] = [];
    doc.descendants((n, pos) => {
      if (isSelfRef(n)) return false;
      if (n.isTextblock) {
        for (let i = 0; i <= n.content.size; i++) out.push(pos + 1 + i);
        return false;
      }
      return true;
    });
    return out;
  }

  function topBoundaries(doc: PMNode): number[] {
    const out = [0];
    doc.forEach((n, off) => out.push(off + n.nodeSize));
    return out;
  }

  function blockIds(doc: PMNode): string[] {
    const ids: string[] = [];
    doc.forEach((n) => {
      if (n.type.name === 'block' && typeof n.attrs['id'] === 'string') ids.push(n.attrs['id']);
    });
    return ids;
  }

  it('keeps every view equal to its source across random edits', () => {
    for (let seed = 1; seed <= 8; seed++) {
      // mulberry32
      let t = seed * 0x9e3779b9;
      const rand = (n: number): number => {
        t = (t + 0x6d2b79f5) | 0;
        let r = Math.imul(t ^ (t >>> 15), 1 | t);
        r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
        return (((r ^ (r >>> 14)) >>> 0) / 4294967296) * n | 0;
      };
      const pick = <T>(xs: T[]): T => xs[rand(xs.length)]!;
      let state = create([
        block('A', 'a'),
        card('A1', 'a one'),
        view('c'),
        block('B', 'b'),
        card('B1', 'b one'),
        card('B2', 'b two'),
        block('C', 'c'),
        card('C1', 'c one'),
        view('a'),
        block('D', 'd'),
        view('b'),
        view('ghost'),
        card('D1', 'd one'),
        // Unwatched until a view points here.
        block('E', 'e'),
        card('E1', 'e one'),
        card('E2', 'e two'),
        block('F', 'f'),
        card('F1', 'f one'),
        block('G', 'g'),
        card('G1', 'g one'),
      ]);
      expect(viewsAreFresh(state.doc), `seed ${seed}: initial fill`).toBe(true);
      for (let step = 0; step < 150; step++) {
        const doc = state.doc;
        let tr: Transaction | null = null;
        try {
          switch (rand(9)) {
            case 0:
            case 1:
              tr = state.tr.insertText(pick(['x', 'yz', ' ']), pick(textPositions(doc)));
              break;
            case 2: {
              const a = pick(textPositions(doc));
              tr = state.tr.delete(a, Math.min(pick(textPositions(doc).filter((b) => b >= a)), a + 6));
              break;
            }
            case 3: {
              const a = pick(textPositions(doc));
              tr = state.tr.addMark(a, Math.min(a + 4, doc.content.size), schema.marks['bold']!.create());
              break;
            }
            case 4:
              // A new heading, sometimes carrying a missing source's id.
              tr = state.tr.insert(pick(topBoundaries(doc)), [
                block(`N${step}`, rand(4) === 0 ? 'ghost' : newHeadingId()),
                card(`N${step} card`, `n${step}`),
              ]);
              break;
            case 5: {
              // Delete a top-level node — often a heading, i.e. a section boundary.
              const at = pick(topBoundaries(doc).slice(0, -1));
              tr = state.tr.delete(at, at + doc.nodeAt(at)!.nodeSize);
              break;
            }
            case 6: {
              const ids = blockIds(doc);
              if (ids.length) tr = state.tr.insert(pick(topBoundaries(doc)), view(pick(ids)));
              break;
            }
            case 7: {
              // Retype a top-level block heading (moves its section's end).
              const at = pick(topBoundaries(doc).slice(0, -1));
              const n = doc.nodeAt(at)!;
              if (n.type.name === 'block' || n.type.name === 'hat') {
                tr = state.tr.setNodeMarkup(at, schema.nodes[n.type.name === 'block' ? 'hat' : 'block'], n.attrs);
              }
              break;
            }
            case 8:
              undo(state, (u) => {
                tr = u;
              });
              break;
          }
        } catch {
          tr = null; // an invalid random edit — skip it
        }
        if (!tr) continue;
        state = apply(state, tr);
        expect(viewsAreFresh(state.doc), `seed ${seed}, step ${step}`).toBe(true);
      }
    }
  });
});

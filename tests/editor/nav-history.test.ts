// @vitest-environment jsdom
/**
 * Back / forward navigation history (nav-history.ts): which caret moves
 * record, browser-style back / forward, Next/Previous-heading runs as one
 * entry, cross-document entries, and entries that survive edits.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { AllSelection, EditorState, TextSelection } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { schema } from '../../src/schema/index.js';
import {
  installNavHistory,
  isBigJump,
  markNavJump,
  markNavStep,
  navHistory,
  navHistoryPlugin,
  navigateBack,
  navigateForward,
  noteViewSwitch,
  setNavRevealer,
} from '../../src/editor/nav-history.js';
import { moveToHeadingOfType } from '../../src/editor/word-selection-keymap.js';

function card(id: string, text: string, body: string): PMNode {
  return schema.nodes['card']!.create(null, [
    schema.nodes['tag']!.create({ id }, schema.text(text)),
    schema.nodes['card_body']!.create(null, schema.text(body)),
  ]);
}

function makeDoc(prefix: string, n = 12): PMNode {
  const cards: PMNode[] = [];
  for (let i = 0; i < n; i++) cards.push(card(`${prefix}${i}`, `Tag ${prefix}${i}`, `body ${i}`));
  return schema.nodes['doc']!.create(null, cards);
}

/** Position inside the tag of card `i`. */
function inTag(doc: PMNode, i: number): number {
  let pos = 0;
  for (let j = 0; j < i; j++) pos += doc.child(j).nodeSize;
  return pos + 2;
}

let active: EditorView | null = null;
const views: EditorView[] = [];

function mkView(prefix: string): EditorView {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const view = new EditorView(host, {
    state: EditorState.create({ doc: makeDoc(prefix), plugins: [navHistoryPlugin()] }),
  });
  views.push(view);
  return view;
}

function caretTo(view: EditorView, pos: number, mark?: 'jump' | 'step'): void {
  let tr = view.state.tr.setSelection(TextSelection.create(view.state.doc, pos));
  if (mark === 'jump') tr = markNavJump(tr);
  if (mark === 'step') tr = markNavStep(tr);
  view.dispatch(tr);
}

/** Which card index holds the caret. */
function cardAt(view: EditorView): number {
  return view.state.doc.resolve(view.state.selection.head).index(0);
}

beforeEach(() => {
  navHistory.clear();
  // jsdom has no layout; the post-jump scroll is not under test here.
  vi.stubGlobal('requestAnimationFrame', () => 0);
  Element.prototype.scrollIntoView = () => {};
  installNavHistory({ getActiveView: () => active });
  setNavRevealer((v) => {
    const prev = active;
    active = v;
    noteViewSwitch(prev, v);
    return true;
  });
});

afterEach(() => {
  for (const v of views.splice(0)) {
    v.dom.parentElement?.remove();
    v.destroy();
  }
  active = null;
  setNavRevealer(null);
  vi.unstubAllGlobals();
});

describe('isBigJump', () => {
  const doc = makeDoc('x');
  it('ignores moves within a block or to the next block', () => {
    expect(isBigJump(doc, inTag(doc, 3), inTag(doc, 3) + 2)).toBe(false);
    expect(isBigJump(doc, inTag(doc, 3), inTag(doc, 4))).toBe(false);
  });
  it('counts moves two or more blocks away', () => {
    expect(isBigJump(doc, inTag(doc, 3), inTag(doc, 5))).toBe(true);
    expect(isBigJump(doc, inTag(doc, 9), inTag(doc, 1))).toBe(true);
  });
});

describe('recording', () => {
  it('records far caret moves, not near ones, typing, or selection extension', () => {
    const v = mkView('a');
    active = v;
    caretTo(v, inTag(v.state.doc, 0));
    caretTo(v, inTag(v.state.doc, 1)); // adjacent: no
    expect(navHistory.back).toHaveLength(0);
    caretTo(v, inTag(v.state.doc, 8)); // far: yes
    expect(navHistory.back).toHaveLength(1);
    v.dispatch(v.state.tr.insertText('typed')); // edit: no
    // Extending the selection far away keeps its anchor: no.
    v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, v.state.selection.anchor, inTag(v.state.doc, 1))));
    v.dispatch(v.state.tr.setSelection(new AllSelection(v.state.doc)));
    expect(navHistory.back).toHaveLength(1);
  });

  it('markNavJump records even a short jump (nav-pane click, Go to Card)', () => {
    const v = mkView('a');
    active = v;
    caretTo(v, inTag(v.state.doc, 2));
    navHistory.clear();
    caretTo(v, inTag(v.state.doc, 3), 'jump');
    expect(navHistory.back).toHaveLength(1);
  });
});

describe('back and forward', () => {
  it('goes back and forward like a browser; a new jump clears forward', () => {
    const v = mkView('a');
    active = v;
    caretTo(v, inTag(v.state.doc, 0));
    caretTo(v, inTag(v.state.doc, 5));
    caretTo(v, inTag(v.state.doc, 10));
    expect(navigateBack()).toBe(true);
    expect(cardAt(v)).toBe(5);
    expect(navigateBack()).toBe(true);
    expect(cardAt(v)).toBe(0);
    expect(navigateBack()).toBe(false);
    expect(navigateForward()).toBe(true);
    expect(cardAt(v)).toBe(5);
    expect(navigateForward()).toBe(true);
    expect(cardAt(v)).toBe(10);
    expect(navigateForward()).toBe(false);
    // Back, then a fresh jump: forward is gone.
    navigateBack();
    caretTo(v, inTag(v.state.doc, 2), 'jump');
    expect(navigateForward()).toBe(false);
  });

  it("history's own moves don't record new entries", () => {
    const v = mkView('a');
    active = v;
    caretTo(v, inTag(v.state.doc, 0));
    caretTo(v, inTag(v.state.doc, 9));
    navigateBack();
    expect(navHistory.back).toHaveLength(0);
    expect(navHistory.forward).toHaveLength(1);
  });

  it('entries follow their card through edits above them', () => {
    const v = mkView('a');
    active = v;
    caretTo(v, inTag(v.state.doc, 6));
    caretTo(v, inTag(v.state.doc, 0), 'jump');
    // Insert two cards at the top, as a co-editor might.
    v.dispatch(v.state.tr.insert(0, [card('n1', 'New 1', 'b'), card('n2', 'New 2', 'b')]));
    navigateBack();
    expect(v.state.doc.resolve(v.state.selection.head).parent.textContent).toBe('Tag a6');
  });

  it('Next / Previous heading runs are one entry', () => {
    const v = mkView('a');
    active = v;
    caretTo(v, inTag(v.state.doc, 0));
    const next = moveToHeadingOfType('tag', 'next');
    for (let i = 0; i < 5; i++) next(v.state, v.dispatch.bind(v), v);
    expect(cardAt(v)).toBe(5);
    expect(navHistory.back).toHaveLength(1);
    navigateBack();
    expect(cardAt(v)).toBe(0);
  });
});

describe('across documents', () => {
  it('a document switch records where you were; Back switches back', () => {
    const a = mkView('a');
    const b = mkView('b');
    active = a;
    caretTo(a, inTag(a.state.doc, 7));
    // The user clicks into document B (setActiveView → noteViewSwitch).
    noteViewSwitch(a, b);
    active = b;
    caretTo(b, inTag(b.state.doc, 0));
    caretTo(b, inTag(b.state.doc, 9), 'jump');
    expect(navigateBack()).toBe(true);
    expect(active).toBe(b);
    expect(cardAt(b)).toBe(0);
    expect(navigateBack()).toBe(true);
    expect(active).toBe(a);
    expect(cardAt(a)).toBe(7);
    expect(navigateForward()).toBe(true);
    expect(active).toBe(b);
  });

  it('skips entries whose document was closed', () => {
    const a = mkView('a');
    const b = mkView('b');
    active = a;
    caretTo(a, inTag(a.state.doc, 2));
    noteViewSwitch(a, b);
    active = b;
    caretTo(b, inTag(b.state.doc, 1));
    caretTo(b, inTag(b.state.doc, 8), 'jump');
    a.destroy();
    expect(navigateBack()).toBe(true);
    expect(cardAt(b)).toBe(1);
    expect(navigateBack()).toBe(false);
  });
});

describe('review fixes', () => {
  it('the click that focuses another pane does not add a second entry', () => {
    const a = mkView('a');
    const b = mkView('b');
    active = a;
    caretTo(a, inTag(a.state.doc, 7));
    navHistory.clear();
    // Focus moves to B, then the click lands far from B's old caret.
    noteViewSwitch(a, b);
    active = b;
    caretTo(b, inTag(b.state.doc, 9));
    expect(navHistory.back).toHaveLength(1);
    expect(navigateBack()).toBe(true);
    expect(active).toBe(a);
    expect(cardAt(a)).toBe(7);
  });

  it('a failed reveal does not push the tab it showed onto forward', () => {
    const a = mkView('a');
    const b = mkView('b');
    active = a;
    caretTo(a, inTag(a.state.doc, 3));
    noteViewSwitch(a, b);
    active = b;
    caretTo(b, inTag(b.state.doc, 6), 'jump');
    // Revealing A switches tabs but fails to take focus.
    setNavRevealer((v) => {
      active = v === a ? b : v;
      return false;
    });
    expect(navigateBack()).toBe(true); // lands on B's earlier spot instead
    expect(navHistory.forward.filter((e) => e.view === a)).toHaveLength(0);
  });

  it('recording drops entries of closed documents', () => {
    const a = mkView('a');
    const b = mkView('b');
    active = a;
    caretTo(a, inTag(a.state.doc, 3));
    noteViewSwitch(a, b);
    active = b;
    a.destroy();
    caretTo(b, inTag(b.state.doc, 9), 'jump');
    expect(navHistory.back.some((e) => e.view === a)).toBe(false);
  });
});

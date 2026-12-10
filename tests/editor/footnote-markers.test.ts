/** The guide's footnote markers: "<<Footnote N Begins>>" / "<<Footnote N
 *  Ends>>" around an included footnote. Invented text only. */
import { describe, expect, it } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorState, TextSelection } from 'prosemirror-state';
import { schema, newHeadingId } from '../../src/schema/index.js';
import { insertFootnoteMarkers, leadingFootnoteNumber } from '../../src/editor/footnote-markers.js';

const tag = (t: string) => schema.nodes['tag']!.create({ id: newHeadingId() }, schema.text(t));
const cite = (t: string) => schema.nodes['cite_paragraph']!.create(null, schema.text(t));
const body = (t: string) => schema.nodes['card_body']!.create(null, schema.text(t));

/** Caret inside the card's child `idx`; returns the card's paragraphs after the command. */
function run(children: PMNode[], idx: number, toIdx = idx): { ok: boolean; lines: string[] } {
  const card = schema.nodes['card']!.createChecked(null, children);
  const doc = schema.nodes['doc']!.createChecked(null, [card]);
  const posIn = (i: number): number => {
    let p = 1;
    for (let k = 0; k < i; k++) p += card.child(k).nodeSize;
    return p + 1;
  };
  let state = EditorState.create({ doc, selection: TextSelection.create(doc, posIn(idx), posIn(toIdx) + 1) });
  const ok = insertFootnoteMarkers()(state, (tr) => (state = state.apply(tr)));
  const lines: string[] = [];
  state.doc.firstChild!.forEach((c) => lines.push(c.textContent));
  return { ok, lines };
}

describe('footnote markers', () => {
  it('wraps the footnote, takes its leading number as N and drops it from the text', () => {
    const r = run([tag('T'), cite('Quill ’25. Cite.'), body('Grid prices rose sharply.[4]'), body('4 See, e.g., Ashby Review data.')], 3);
    expect(r.ok).toBe(true);
    expect(r.lines.slice(2)).toEqual(['Grid prices rose sharply.[4]', '<<Footnote 4 Begins>>', 'See, e.g., Ashby Review data.', '<<Footnote 4 Ends>>']);
  });

  it('no number: the next number the card has not used', () => {
    const r = run([tag('T'), cite('C'), body('First.'), body('<<Footnote 1 Begins>>'), body('Note one.'), body('<<Footnote 1 Ends>>'), body('Second.'), body('Unnumbered note.')], 7);
    expect(r.lines.slice(-3)).toEqual(['<<Footnote 2 Begins>>', 'Unnumbered note.', '<<Footnote 2 Ends>>']);
  });

  it('several paragraphs become one footnote', () => {
    const r = run([tag('T'), cite('C'), body('Text.'), body('[2] Part one.'), body('Part two.')], 3, 4);
    expect(r.lines.slice(3)).toEqual(['<<Footnote 2 Begins>>', 'Part one.', 'Part two.', '<<Footnote 2 Ends>>']);
  });

  it('never the footnote alone: refuses with no body paragraph above, or on the cite', () => {
    expect(run([tag('T'), cite('C'), body('4 Lonely note.')], 2).ok).toBe(false);
    expect(run([tag('T'), cite('C'), body('Text.')], 1).ok).toBe(false);
  });

  it('reads the leading number forms', () => {
    expect(leadingFootnoteNumber('4 See')).toEqual({ n: 4, cut: 2 });
    expect(leadingFootnoteNumber('[12] See')!.n).toBe(12);
    expect(leadingFootnoteNumber('3. See')!.n).toBe(3);
    expect(leadingFootnoteNumber('2025 was a year')).toBeNull();
    expect(leadingFootnoteNumber('See 4')).toBeNull();
  });
});

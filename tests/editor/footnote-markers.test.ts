/** The guide's footnote markers: "<<Footnote N Begins>>" / "<<Footnote N
 *  Ends>>" around an included footnote. Only markers are added; the
 *  user's words are never changed. Invented text only. */
import { describe, expect, it } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorState, TextSelection } from 'prosemirror-state';
import { schema, newHeadingId } from '../../src/schema/index.js';
import { citesFootnote, insertFootnoteMarkers, leadingFootnoteNumber } from '../../src/editor/footnote-markers.js';

const tag = (t: string) => schema.nodes['tag']!.create({ id: newHeadingId() }, schema.text(t));
const cite = (t: string) => schema.nodes['cite_paragraph']!.create(null, schema.text(t));
const body = (t: string) => schema.nodes['card_body']!.create(null, schema.text(t));

/** Position of the start of the card's child `i` content (`end`: its end). */
function at(card: PMNode, i: number, end = false): number {
  let p = 1;
  for (let k = 0; k < i; k++) p += card.child(k).nodeSize;
  return end ? p + card.child(i).nodeSize - 1 : p + 1;
}

function runSel(children: PMNode[], sel: (card: PMNode) => [number, number]): { ok: boolean; lines: string[] } {
  const card = schema.nodes['card']!.createChecked(null, children);
  const doc = schema.nodes['doc']!.createChecked(null, [card]);
  const [a, b] = sel(card);
  let state = EditorState.create({ doc, selection: TextSelection.between(doc.resolve(a), doc.resolve(b)) });
  let ok = false;
  expect(() => {
    ok = insertFootnoteMarkers()(state, (tr) => (state = state.apply(tr)));
  }).not.toThrow();
  const lines: string[] = [];
  state.doc.firstChild!.forEach((c) => lines.push(c.textContent));
  return { ok, lines };
}
/** Select from the start of child `idx` to the end of child `toIdx`. */
const run = (children: PMNode[], idx: number, toIdx = idx) => runSel(children, (c) => [at(c, idx), at(c, toIdx, true)]);

describe('footnote markers', () => {
  it('wraps the footnote and keeps its text exactly; "4 " counts as N when the paragraph above cites 4', () => {
    const r = run([tag('T'), cite('Quill ’25. Cite.'), body('Grid prices rose sharply.4'), body('4 See, e.g., Ashby Review data.')], 3);
    expect(r.ok).toBe(true);
    expect(r.lines.slice(2)).toEqual(['Grid prices rose sharply.4', '<<Footnote 4 Begins>>', '4 See, e.g., Ashby Review data.', '<<Footnote 4 Ends>>']);
  });

  it('never removes or renumbers the user\'s words: "12 states have…" is text, N is the next unused', () => {
    const r = run([tag('T'), cite('C'), body('Grid prices rose.'), body('12 states have passed grid laws.')], 3);
    expect(r.lines.slice(3)).toEqual(['<<Footnote 1 Begins>>', '12 states have passed grid laws.', '<<Footnote 1 Ends>>']);
  });

  it('no number: the next number the card has not used', () => {
    const r = run([tag('T'), cite('C'), body('First.'), body('<<Footnote 1 Begins>>'), body('Note one.'), body('<<Footnote 1 Ends>>'), body('Second.'), body('Unnumbered note.')], 7);
    expect(r.lines.slice(-3)).toEqual(['<<Footnote 2 Begins>>', 'Unnumbered note.', '<<Footnote 2 Ends>>']);
  });

  it('several paragraphs become one footnote; a bracketed number is N', () => {
    const r = run([tag('T'), cite('C'), body('Text.'), body('[2] Part one.'), body('Part two.')], 3, 4);
    expect(r.lines.slice(3)).toEqual(['<<Footnote 2 Begins>>', '[2] Part one.', 'Part two.', '<<Footnote 2 Ends>>']);
  });

  it('a selection ending at the start of the next paragraph does not take that paragraph in', () => {
    const r = runSel([tag('T'), cite('C'), body('Text.'), body('Note.'), body('More text.')], (c) => [at(c, 3), at(c, 4)]);
    expect(r.lines.slice(2)).toEqual(['Text.', '<<Footnote 1 Begins>>', 'Note.', '<<Footnote 1 Ends>>', 'More text.']);
  });

  it('a selection ending between paragraphs (at card depth) does not throw', () => {
    const r = runSel([tag('T'), cite('C'), body('Text.'), body('Note.')], (c) => [at(c, 3), at(c, 3, true) + 1]);
    expect(r.ok).toBe(true);
    expect(r.lines.slice(-3)).toEqual(['<<Footnote 1 Begins>>', 'Note.', '<<Footnote 1 Ends>>']);
  });

  it('never the footnote alone: refuses with no body paragraph above, or on the cite', () => {
    expect(run([tag('T'), cite('C'), body('4 Lonely note.')], 2).ok).toBe(false);
    expect(run([tag('T'), cite('C'), body('Text.')], 1).ok).toBe(false);
  });

  it('reads the leading number forms and the reference above', () => {
    expect(leadingFootnoteNumber('4 See')).toMatchObject({ n: 4, bracketed: false });
    expect(leadingFootnoteNumber('[12] See')).toMatchObject({ n: 12, bracketed: true });
    expect(leadingFootnoteNumber('2025 was a year')).toBeNull();
    expect(leadingFootnoteNumber('See 4')).toBeNull();
    expect(citesFootnote('Prices rose.[4]', 4)).toBe(true);
    expect(citesFootnote('Prices rose.” 4', 4)).toBe(true);
    expect(citesFootnote('Prices rose in 14', 4)).toBe(false);
  });
});

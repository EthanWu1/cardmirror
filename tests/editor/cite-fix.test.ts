/**
 * Smart Cite Help — the one-key fixes. Each runs as one transaction, so
 * one undo puts the card back.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorState, TextSelection } from 'prosemirror-state';
import { history, undo } from 'prosemirror-history';
import { schema, newHeadingId } from '../../src/schema/index.js';
import {
  allCards,
  buildCiteFromMeta,
  buildFixTransaction,
  cardsInSelection,
  extractUrlMeta,
  fixCard,
  fixCitesCommand,
  outletFromUrl,
  type CiteFixOptions,
} from '../../src/editor/cite-fix.js';
import { checkCardLocal } from '../../src/editor/cite-check.js';

const NOW = new Date(2026, 11, 7);
const OPTS: CiteFixOptions = { shortFormat: 'yy', requireUrl: true, now: NOW, dateFormat: 'mdy-dash' };

const cite = schema.marks['cite_mark']!.create();
const tag = (t: string) => schema.nodes['tag']!.create({ id: newHeadingId() }, schema.text(t));
const body = (t: string) => schema.nodes['card_body']!.create(null, t ? schema.text(t) : []);
function citeP(src: string): PMNode {
  const parts: PMNode[] = [];
  const re = /\[\[(.+?)\]\]/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    if (m.index > last) parts.push(schema.text(src.slice(last, m.index)));
    parts.push(schema.text(m[1]!, [cite]));
    last = m.index + m[0].length;
  }
  if (last < src.length) parts.push(schema.text(src.slice(last)));
  return schema.nodes['cite_paragraph']!.create(null, parts);
}
const card = (...k: PMNode[]) => schema.nodes['card']!.createChecked(null, k);
const doc = (...k: PMNode[]) => schema.nodes['doc']!.createChecked(null, k);

/** The cite paragraph's text with `[[...]]` around cite-marked runs. */
function show(p: PMNode): string {
  let out = '';
  p.forEach((c) => {
    const t = c.text ?? '';
    out += c.marks.some((m) => m.type.name === 'cite_mark') ? `[[${t}]]` : t;
  });
  return out.replace(/\]\]\[\[/g, '');
}

function fixAll(d: PMNode, opts = OPTS): { state: EditorState; before: EditorState; kinds: string[] } {
  const before = EditorState.create({ doc: d, plugins: [history()] });
  const r = buildFixTransaction(before, allCards(d), opts);
  const state = r ? before.apply(r.tr) : before;
  return { state, before, kinds: r ? [...r.kinds] : [] };
}

const firstCite = (d: PMNode, cardIndex = 0): PMNode => {
  const c = d.child(cardIndex);
  for (let i = 0; i < c.childCount; i++) if (c.child(i).type.name === 'cite_paragraph') return c.child(i);
  throw new Error('no cite paragraph');
};

describe('fixes', () => {
  it('normalizes the short cite and styles it', () => {
    const { state, kinds } = fixAll(doc(card(tag('T'), citeP('SMITH, 2020 [John Smith, "T," Example Review, 2020, https://example.com/a, accessed 1-1-2021]'), body('x'))));
    expect(show(firstCite(state.doc))).toBe('[[Smith 20]] [John Smith, "T," Example Review, 2020, https://example.com/a, accessed 1-1-2021]');
    expect(kinds).toEqual(expect.arrayContaining(['normalize', 'style']));
  });

  it('follows the short-cite format setting', () => {
    const d = doc(card(tag('T'), citeP('[[Smith 20]] [John Smith, "T," Example Review, 2020, https://example.com/a, accessed 1-1-2021]'), body('x')));
    expect(show(firstCite(fixAll(d, { ...OPTS, shortFormat: 'yyyy' }).state.doc))).toMatch(/^\[\[Smith 2020\]\] \[John/);
    expect(show(firstCite(fixAll(d, { ...OPTS, shortFormat: 'apos' }).state.doc))).toMatch(/^\[\[Smith '20\]\] \[John/);
  });

  it('never shortens an out-of-range year into a different one', () => {
    const d = doc(card(tag('T'), citeP('[[Jones 2035]] [Bo Jones, "O," Example Affairs, 2035, https://example.com/o, accessed 1-1-2021]'), body('x')));
    expect(show(firstCite(fixAll(d).state.doc))).toMatch(/^\[\[Jones 2035\]\] \[/);
  });

  it('normalizes connectors: and → &, three authors → et al.', () => {
    const { state } = fixAll(doc(
      card(tag('A'), citeP('[[Smith and Jones 2019]] [Ann Smith and Bo Jones, "G," Policy Brief, 2019, https://example.org/g, accessed 1-1-2021]'), body('x')),
      card(tag('B'), citeP('[[Smith, Jones, and Lee 2021]] [Ann Smith, "M," Example Journal, 2021, https://example.org/m, accessed 1-1-2022]'), body('y')),
    ));
    expect(show(firstCite(state.doc, 0))).toMatch(/^\[\[Smith & Jones 19\]\] \[/);
    expect(show(firstCite(state.doc, 1))).toMatch(/^\[\[Smith et al\. 21\]\] \[/);
  });

  it('puts the cite mark on the short cite only (Verbatim convention)', () => {
    const { state } = fixAll(doc(card(tag('T'), citeP('[[Smith 20 [John Smith, "T," Example Review, 2020, https://example.com/a, accessed 1-1-2021]]]'), body('x'))));
    expect(show(firstCite(state.doc))).toBe('[[Smith 20]] [John Smith, "T," Example Review, 2020, https://example.com/a, accessed 1-1-2021]');
  });

  it('inline cites: marks last names + date, first names stay plain', () => {
    const { state } = fixAll(doc(card(tag('T'), citeP('Laura Weiss and John Bresnahan 3/26, reporters, "Hill," Example News, 3/26/2026, https://example.com/h, accessed 3-27-2026'), body('x'))));
    expect(show(firstCite(state.doc))).toBe('Laura [[Weiss & ]]John [[Bresnahan 3/26]], reporters, "Hill," Example News, 3/26/2026, https://example.com/h, accessed 3-27-2026');
  });

  it('styles an unstyled cite and makes it a cite paragraph', () => {
    const { state } = fixAll(doc(card(tag('T'), body('Smith 20 [John Smith, "T," Example Review, 2020, https://example.com/a, accessed 1-1-2021]'), body('x'))));
    const c = state.doc.child(0).child(1);
    expect(c.type.name).toBe('cite_paragraph');
    expect(show(c)).toMatch(/^\[\[Smith 20\]\] \[John/);
  });

  it('fills the access date after the URL, in the chosen format', () => {
    const d = doc(card(tag('T'), citeP('[[Smith 20]] [John Smith, "T," Example Review, 2020, https://example.com/a]'), body('x')));
    expect(show(firstCite(fixAll(d).state.doc))).toBe('[[Smith 20]] [John Smith, "T," Example Review, 2020, https://example.com/a, accessed 12-7-2026]');
    expect(show(firstCite(fixAll(d, { ...OPTS, dateFormat: 'long' }).state.doc))).toMatch(/accessed December 7, 2026\]$/);
    // A trailing signature stays last.
    const sig = doc(card(tag('T'), citeP('[[Smith 20]] [John Smith, "T," Example Review, 2020, https://example.com/a] //EW'), body('x')));
    expect(show(firstCite(fixAll(sig).state.doc))).toBe('[[Smith 20]] [John Smith, "T," Example Review, 2020, https://example.com/a, accessed 12-7-2026] //EW');
  });

  it('access date goes before the closing bracket when the URL is not last', () => {
    const d = doc(card(tag('T'), citeP('[[Smith 20]] [John Smith, https://example.com/a, "T," Example Review, 2020]'), body('x')));
    expect(show(firstCite(fixAll(d).state.doc))).toBe('[[Smith 20]] [John Smith, https://example.com/a, "T," Example Review, 2020, accessed 12-7-2026]');
  });

  it('fixes spacing and punctuation, never inside the URL', () => {
    const d = doc(card(tag('T'), citeP('[[Smith 20]] [John  Smith ,Professor,"T," Example Review ,, 2020, https://example.com/a,b  , accessed 1-1-2021 ]'), body('x')));
    expect(show(firstCite(fixAll(d).state.doc))).toBe('[[Smith 20]] [John Smith, Professor, "T," Example Review, 2020, https://example.com/a,b, accessed 1-1-2021]');
  });

  it('adds a space between the short cite and a glued bracket', () => {
    const d = doc(card(tag('T'), citeP('[[Smith 20]][John Smith, "T," Example Review, 2020, https://example.com/a, accessed 1-1-2021]'), body('x')));
    expect(show(firstCite(fixAll(d).state.doc))).toBe('[[Smith 20]] [John Smith, "T," Example Review, 2020, https://example.com/a, accessed 1-1-2021]');
  });

  it('builds a missing short cite from the author and year', () => {
    const d = doc(card(tag('T'), citeP('[[John Smith]], Professor, "T," Example Review, 2020, https://example.com/a, accessed 1-1-2021'), body('x')));
    expect(show(firstCite(fixAll(d).state.doc))).toBe('[[Smith 20]] [John Smith, Professor, "T," Example Review, 2020, https://example.com/a, accessed 1-1-2021]');
    const br = doc(card(tag('T'), citeP('[[[John Smith, "T," Example Review, 2020, https://example.com/a, accessed 1-1-2021]]]'), body('x')));
    expect(show(firstCite(fixAll(br).state.doc))).toBe('[[Smith 20]] [John Smith, "T," Example Review, 2020, https://example.com/a, accessed 1-1-2021]');
  });

  it('splits a URL-only cite using the byline and date under it', () => {
    const d = doc(card(
      tag('T'),
      citeP('[[https://www.nytimes.com/2020/03/03/world/story.html]]'),
      body('The Long Road Back'),
      body('By John Smith'),
      body('March 3, 2020'),
      body('The article body begins here, and it is long enough to read as prose rather than a header line.'),
    ));
    const { state, kinds } = fixAll(d);
    expect(kinds).toContain('split');
    const c = state.doc.child(0);
    expect(show(c.child(1))).toBe('[[Smith 20]] [John Smith, "The Long Road Back," New York Times, 3-3-2020, https://www.nytimes.com/2020/03/03/world/story.html, accessed 12-7-2026]');
    // The header lines were folded in; the body stays.
    expect(c.childCount).toBe(3);
    expect(c.child(2).textContent).toMatch(/^The article body begins/);
  });

  it('a URL-only cite with nothing to read stays as it is', () => {
    const d = doc(card(tag('T'), citeP('[[https://example.com/a]]'), body('A long body paragraph that is just evidence text, nothing like a byline or a date at all.')));
    const { kinds } = fixAll(d);
    expect(kinds).not.toContain('split');
  });

  it('copies the cite from the card above when the author matches', () => {
    const full = '[[Smith 20]] [John Smith, "T," Example Review, 2020, https://example.com/a, accessed 1-1-2021]';
    const d = doc(
      card(tag('A'), citeP(full), body('first')),
      card(tag('B'), citeP('[[Jones 19]] [Ann Jones, "U," Other Review, 2019, https://example.com/b, accessed 1-1-2021]'), body('second')),
      card(tag('C'), citeP('[[Smith 20]]'), body('third')),
      card(tag('D'), citeP('[[Lee 20]]'), body('fourth')),
    );
    const { state } = fixAll(d);
    expect(show(firstCite(state.doc, 2))).toBe(full);
    // No author above matches Lee: left alone.
    expect(show(firstCite(state.doc, 3))).toBe('[[Lee 20]]');
  });

  it('does not copy when the short cite has no year, or two sources fit', () => {
    const full = '[[Smith 20]] [John Smith, "T," Example Review, 2020, https://example.com/a, accessed 1-1-2021]';
    const other = '[[Smith 20]] [Jane Smith, "Other," Other Review, 2020, https://example.com/z, accessed 1-1-2021]';
    const noYear = fixAll(doc(card(tag('A'), citeP(full), body('a')), card(tag('B'), citeP('[[Smith n.d.]]'), body('b'))));
    expect(show(firstCite(noYear.state.doc, 1))).toBe('[[Smith n.d.]]');
    const twoSmiths = fixAll(doc(card(tag('A'), citeP(full), body('a')), card(tag('B'), citeP(other), body('b')), card(tag('C'), citeP('[[Smith 20]]'), body('c'))));
    expect(show(firstCite(twoSmiths.state.doc, 2))).toBe('[[Smith 20]]');
    // The same source repeated above is not ambiguous.
    const same = fixAll(doc(card(tag('A'), citeP(full), body('a')), card(tag('B'), citeP(full), body('b')), card(tag('C'), citeP('[[Smith 20]]'), body('c'))));
    expect(show(firstCite(same.state.doc, 2))).toBe(full);
  });

  it('leaves a cite mark that already reads right (a marked trailing space) alone', () => {
    const d = doc(card(tag('T'), citeP('[[Smith 20 ]][John Smith, "T," Example Review, 2020, https://example.com/a, accessed 1-1-2021]'), body('x')));
    expect(checkCardLocal(d.child(0), OPTS).issues.map((i) => i.kind)).not.toContain('short-unstyled');
    const before = EditorState.create({ doc: d });
    const r = buildFixTransaction(before, allCards(d), OPTS);
    expect(r ? [...r.kinds] : []).not.toContain('style');
  });

  it('a whole cite in cite style is flagged, and the fix narrows it to the short cite', () => {
    const c = card(tag('T'), citeP('[[Smith 20 [John Smith, "T," Example Review, 2020, https://example.com/a, accessed 1-1-2021]]]'), body('x'));
    expect(checkCardLocal(c, OPTS).issues.map((i) => i.kind)).toContain('short-unstyled');
  });

  it('a fix that throws part-way leaves no half-applied steps', () => {
    const d = doc(card(
      tag('T'),
      citeP('[[https://www.nytimes.com/2020/03/03/world/story.html]]'),
      body('The Long Road Back'),
      body('By John Smith'),
      body('March 3, 2020'),
      body('Body text that is long enough to be prose, not a header line, for this test.'),
    ));
    const state = EditorState.create({ doc: d });
    const tr = state.tr;
    const realReplace = tr.replaceWith.bind(tr);
    let calls = 0;
    // The split deletes the header lines, then replaces the cite: fail there.
    (tr as unknown as { replaceWith: typeof tr.replaceWith }).replaceWith = (...args) => {
      calls++;
      if (calls === 1) throw new Error('boom');
      return realReplace(...args);
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const done = fixCard(tr, 0, OPTS);
    warn.mockRestore();
    expect(done).not.toContain('split');
    // The header lines are still there.
    expect(tr.doc.child(0).childCount).toBe(6);
  });

  it('removes a repeated cite paragraph', () => {
    const full = '[[Smith 20]] [John Smith, "T," Example Review, 2020, https://example.com/a, accessed 1-1-2021]';
    const { state } = fixAll(doc(card(tag('T'), citeP(full), citeP(full), body('x'))));
    expect(state.doc.child(0).childCount).toBe(3);
  });

  it('a clean cite is left untouched', () => {
    const d = doc(card(tag('T'), citeP('[[Smith 20]] [John Smith, "T," Example Review, 2020, https://example.com/a, accessed 1-1-2021]'), body('x')));
    const before = EditorState.create({ doc: d });
    expect(buildFixTransaction(before, allCards(d), OPTS)).toBeNull();
  });

  it('a fixed card checks clean (or only with what cannot be fixed)', () => {
    const { state } = fixAll(doc(card(tag('T'), citeP('SMITH, 2020 [John  Smith ,"T," Example Review, 2020, https://example.com/a]'), body('x'))));
    expect(checkCardLocal(state.doc.child(0), OPTS).issues).toEqual([]);
  });

  it('keeps other marks: highlight stays, the link does not grow', () => {
    const link = schema.marks['link']!.create({ href: 'https://example.com/a' });
    const p = schema.nodes['cite_paragraph']!.create(null, [
      schema.text('Smith 20', [cite]),
      schema.text(' [John Smith, "T," Example Review, 2020, '),
      schema.text('https://example.com/a', [link]),
      schema.text(']'),
    ]);
    const { state } = fixAll(doc(card(tag('T'), p, body('x'))));
    const out = state.doc.child(0).child(1);
    let linked = '';
    out.forEach((c) => {
      if (c.marks.some((m) => m.type.name === 'link')) linked += c.text;
    });
    expect(linked).toBe('https://example.com/a');
    expect(out.textContent).toMatch(/example\.com\/a, accessed 12-7-2026\]$/);
  });
});

describe('one undo step', () => {
  it('Fix All is a single undoable transaction', () => {
    const d = doc(
      card(tag('A'), citeP('SMITH, 2020 [John Smith, "T," Example Review, 2020, https://example.com/a]'), body('x')),
      card(tag('B'), citeP('[[Jones 19]] [Ann  Jones, "U," Other Review, 2019, https://example.com/b]'), body('y')),
    );
    const { state, before } = fixAll(d);
    expect(state.doc.eq(before.doc)).toBe(false);
    let undone: EditorState | null = null;
    undo(state, (tr) => {
      undone = state.apply(tr);
    });
    expect(undone!.doc.eq(before.doc)).toBe(true);
  });

  it('Fix at cursor fixes only the caret card', () => {
    const d = doc(
      card(tag('A'), citeP('SMITH, 2020 [John Smith, "T," Example Review, 2020, https://example.com/a]'), body('x')),
      card(tag('B'), citeP('JONES, 2019 [Ann Jones, "U," Other Review, 2019, https://example.com/b]'), body('y')),
    );
    let state = EditorState.create({ doc: d, plugins: [history()] });
    const inB = d.child(0).nodeSize + 3;
    state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, inB)));
    expect(cardsInSelection(state)).toEqual([d.child(0).nodeSize]);
    let reported = -1;
    const cmd = fixCitesCommand(cardsInSelection, () => OPTS, (r) => {
      reported = r?.fixedCards ?? 0;
    });
    let next = state;
    expect(cmd(state, (tr) => (next = state.apply(tr)))).toBe(true);
    expect(reported).toBe(1);
    expect(firstCite(next.doc, 0).textContent).toMatch(/^SMITH, 2020/);
    expect(firstCite(next.doc, 1).textContent).toMatch(/^Jones 19 \[/);
    let undone: EditorState | null = null;
    undo(next, (tr) => (undone = next.apply(tr)));
    expect(undone!.doc.eq(d)).toBe(true);
  });

  it('outside any card the command reports nothing to do', () => {
    const d = doc(schema.nodes['paragraph']!.create(null, schema.text('loose')), card(tag('A'), body('x')));
    const state = EditorState.create({ doc: d, selection: TextSelection.create(d, 2) });
    let called = false;
    const cmd = fixCitesCommand(cardsInSelection, () => OPTS, (r, n) => {
      called = r === null && n === 0;
    });
    expect(cmd(state)).toBe(false);
    expect(cmd(state, () => {})).toBe(true);
    expect(called).toBe(true);
  });
});

describe('URL metadata', () => {
  it('reads byline + date on one line, and an outlet from the URL', () => {
    const meta = extractUrlMeta(['By Ann Smith and Bo Jones | Updated June 2, 2021 at 4:15 p.m. EDT', 'Body text of the article that goes on.'], 'https://www.washingtonpost.com/x', NOW);
    expect(meta?.author).toBe('Ann Smith and Bo Jones');
    expect(meta?.date?.year).toBe(2021);
    expect(meta?.publication).toBe('Washington Post');
    expect(meta?.consumed).toEqual([0]);
    const built = buildCiteFromMeta(meta!, 'https://www.washingtonpost.com/x', OPTS, null);
    expect(built.text).toBe('Smith & Jones 21 [Ann Smith and Bo Jones, Washington Post, 6-2-2021, https://www.washingtonpost.com/x, accessed 12-7-2026]');
    expect(built.text.slice(0, built.shortLength)).toBe('Smith & Jones 21');
  });

  it('falls back to the outlet as author when there is no byline', () => {
    const meta = extractUrlMeta(['Published 2020-03-04'], 'https://www.reuters.com/a', NOW);
    expect(meta?.author).toBeNull();
    expect(buildCiteFromMeta(meta!, 'https://www.reuters.com/a', OPTS, null).text).toMatch(/^Reuters 20 \[Reuters, 3-4-2020,/);
  });

  it('needs a date', () => {
    expect(extractUrlMeta(['By John Smith'], 'https://example.com/a', NOW)).toBeNull();
  });

  it('unknown hosts read as the host name', () => {
    expect(outletFromUrl('https://www.example.org/a/b')).toBe('example.org');
    expect(outletFromUrl('https://edition.cnn.com/x')).toBe('CNN');
  });
});

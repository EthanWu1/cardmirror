import { describe, expect, it } from 'vitest';
import { schema } from '../../src/schema/index.js';
import {
  constructiveSeeds,
  headingAt,
  outlineOf,
  positionSheets,
  sideFromText,
  type OutlineItem,
} from '../../src/editor/flow/flow-outline.js';

const n = schema.nodes;
const heading = (type: 'pocket' | 'hat' | 'block', text: string, id: string) =>
  n[type]!.create({ id }, schema.text(text));
const card = (tag: string, id: string) =>
  n.card!.create(null, [n.tag!.create({ id }, schema.text(tag)), n.card_body!.create(null, schema.text('body text'))]);

function speechDoc() {
  return n.doc!.create(null, [
    heading('pocket', '1NC', 'p1'),
    heading('hat', 'Cap K', 'h1'),
    heading('block', 'Links', 'b1'),
    card('Capitalism causes war', 't1'),
    card('Alt solves', 't2'),
    heading('hat', 'Politics DA', 'h2'),
    card('Bill passes now', 't3'),
  ]);
}

const item = (type: string, text: string, id: string, pos: number): OutlineItem => ({
  type,
  text,
  level: { pocket: 1, hat: 2, block: 3, tag: 4, analytic: 4 }[type]!,
  id,
  pos,
});

describe('Flow outline seeds', () => {
  it('reads headings in order with their ids', () => {
    const items = outlineOf(speechDoc());
    expect(items.map((i) => `${i.type}:${i.text}:${i.id}`)).toEqual([
      'pocket:1NC:p1',
      'hat:Cap K:h1',
      'block:Links:b1',
      'tag:Capitalism causes war:t1',
      'tag:Alt solves:t2',
      'hat:Politics DA:h2',
      'tag:Bill passes now:t3',
    ]);
  });

  it('fills a constructive: hats and blocks bold, tags plain, pockets skipped', () => {
    const seeds = constructiveSeeds(outlineOf(speechDoc()));
    expect(seeds.map((s) => `${s.bold ? '*' : ''}${s.text}`)).toEqual([
      '*Cap K',
      '*Links',
      'Capitalism causes war',
      'Alt solves',
      '*Politics DA',
      'Bill passes now',
    ]);
    expect(seeds[2]!.sourceHeadingId).toBe('t1');
  });

  it('imports one sheet per hat, side from the pocket', () => {
    const sheets = positionSheets(outlineOf(speechDoc()), 'Doc');
    expect(sheets.map((s) => [s.title, s.side, s.entries.map((e) => e.text)])).toEqual([
      ['Cap K', 'neg', ['Links', 'Capitalism causes war', 'Alt solves']],
      ['Politics DA', 'neg', ['Bill passes now']],
    ]);
  });

  it('uses pockets as sheets when there are no hats, and a fallback for loose tags', () => {
    const sheets = positionSheets(
      [item('tag', 'Loose', 'x', 0), item('pocket', 'Framework', 'p', 5), item('tag', 'Util', 'u', 9)],
      'My file',
    );
    expect(sheets.map((s) => [s.title, s.entries.map((e) => e.text)])).toEqual([
      ['My file', ['Loose']],
      ['Framework', ['Util']],
    ]);
  });

  it('finds the heading at the cursor and its side', () => {
    const items = [
      item('pocket', '2AC', 'p', 0),
      item('block', 'AT: Cap K', 'b', 10),
      item('tag', 'Perm solves', 't', 20),
    ];
    expect(headingAt(items, 25)).toEqual({ text: 'AT: Cap K', side: 'aff', id: 'b' });
    expect(headingAt(items, 5)).toEqual({ text: '2AC', side: 'aff', id: 'p' });
    expect(headingAt([], 5)).toBeNull();
  });

  it('reads sides from speech names', () => {
    expect(sideFromText('1NC')).toBe('neg');
    expect(sideFromText('Speech 2AC 5-15')).toBe('aff');
    expect(sideFromText('Advantage one')).toBeNull();
    expect(sideFromText('Neg - Block')).toBe('neg');
  });
});

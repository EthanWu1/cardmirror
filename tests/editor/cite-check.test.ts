/**
 * Smart Cite Help — the cite checker over real documents.
 */
import { describe, expect, it } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { schema, newHeadingId } from '../../src/schema/index.js';
import {
  CiteCheckCache,
  checkCardLocal,
  checkCites,
  readCardCite,
  spacingEdits,
  summarizeReports,
  type CiteCheckOptions,
  type CiteIssueKind,
} from '../../src/editor/cite-check.js';

const NOW = new Date(2026, 11, 7);
const OPTS: CiteCheckOptions = { shortFormat: 'yy', requireUrl: true, now: NOW };

const cite = schema.marks['cite_mark']!.create();
const tag = (t: string) => schema.nodes['tag']!.create({ id: newHeadingId() }, schema.text(t));
const body = (t: string) => schema.nodes['card_body']!.create(null, t ? schema.text(t) : []);
const undertag = (t: string) => schema.nodes['undertag']!.create(null, schema.text(t));
/** A cite paragraph; `[[...]]` marks the cite-styled part. */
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

const GOOD = '[[Smith 20]] [John Smith, Professor of Law, "The Long Peace," Example Law Review, 3-4-2020, https://example.edu/peace, accessed 5-6-2021]';

const kinds = (c: PMNode, opts = OPTS): CiteIssueKind[] => checkCardLocal(c, opts).issues.map((i) => i.kind);

describe('checkCardLocal', () => {
  it('a complete, styled cite is clean', () => {
    expect(kinds(card(tag('T'), citeP(GOOD), body('Evidence.')))).toEqual([]);
  });

  it('flags a tag with no cite, but not a bare tag', () => {
    expect(kinds(card(tag('T'), body('Evidence without a cite.')))).toEqual(['no-cite']);
    expect(kinds(card(tag('T')))).toEqual([]);
  });

  it('finds a cite below undertags', () => {
    expect(kinds(card(tag('T'), undertag('note'), citeP(GOOD), body('x')))).toEqual([]);
  });

  it('flags missing author, date, source and URL', () => {
    expect(kinds(card(tag('T'), citeP('[["Some Title,"]] Example Review'), body('x')))).toEqual(
      expect.arrayContaining(['missing-author', 'missing-date', 'missing-url']),
    );
    const k = kinds(card(tag('T'), citeP('[[Smith 20]] [John Smith, professor, 2020]'), body('x')));
    expect(k).toContain('missing-source');
    expect(k).toContain('missing-url');
    expect(k).not.toContain('missing-author');
  });

  it('URL is optional when the setting says so', () => {
    const c = card(tag('T'), citeP('[[Smith 20]] [John Smith, "Book Title," Example Press, 2020]'), body('x'));
    expect(kinds(c)).toContain('missing-url');
    expect(kinds(c, { ...OPTS, requireUrl: false })).not.toContain('missing-url');
  });

  it('flags a cite with no short cite before the long cite', () => {
    const k = kinds(card(tag('T'), citeP('[[John Smith]], Professor, "Title," Example Review, 2020, https://example.com/a, accessed 1-1-2021'), body('x')));
    expect(k).toContain('no-short');
  });

  it('flags n.d., out-of-range years and short/long year mismatches', () => {
    expect(kinds(card(tag('T'), citeP('[[Smith n.d.]] [John Smith, "T," Example Org, https://example.org/a, accessed 1-1-2021]'), body('x')))).toContain('nd');
    expect(kinds(card(tag('T'), citeP('[[Smith 2035]] [John Smith, "T," Example Org, 2035, https://example.org/a, accessed 1-1-2021]'), body('x')))).toContain('year-range');
    expect(kinds(card(tag('T'), citeP('[[Smith 20]] [John Smith, "T," Example Org, 2019, https://example.org/a, accessed 1-1-2021]'), body('x')))).toContain('year-mismatch');
  });

  it('flags a URL-only cite', () => {
    expect(kinds(card(tag('T'), citeP('[[https://example.com/a]]'), body('x')))).toContain('url-only');
    // An unmarked bare URL under the tag reads as an unstyled cite too.
    expect(kinds(card(tag('T'), body('https://example.com/a'), body('x')))).toEqual(expect.arrayContaining(['unstyled', 'url-only']));
  });

  it('flags an unstyled cite (body paragraph that reads as a cite)', () => {
    const k = kinds(card(tag('T'), body('Smith 20 [John Smith, "T," Example Review, 2020, https://example.com/a, accessed 1-1-2021]'), body('x')));
    expect(k).toContain('unstyled');
    expect(k).not.toContain('no-cite');
  });

  it('flags short-cite-only cites', () => {
    expect(kinds(card(tag('T'), citeP('[[Smith 20]]'), body('x')))).toContain('short-only');
    expect(kinds(card(tag('T'), body('Smith 20'), body('x')))).toEqual(expect.arrayContaining(['unstyled', 'short-only']));
  });

  it('flags a repeated cite inside a card', () => {
    expect(kinds(card(tag('T'), citeP(GOOD), citeP(GOOD), body('x')))).toContain('dup-cite');
  });

  it('flags short-cite format and style, spacing, and a missing access date', () => {
    const k = kinds(card(tag('T'), citeP('[[Smith]] 2020 [John Smith,  "T," Example Review , 2020, https://example.com/a]'), body('x')));
    expect(k).toEqual(expect.arrayContaining(['short-format', 'short-unstyled', 'spacing', 'access-date']));
    // The short-cite format follows the setting.
    const four = card(tag('T'), citeP('[[Smith 2020]] [John Smith, "T," Example Review, 2020, https://example.com/a, accessed 1-1-2021]'), body('x'));
    expect(kinds(four)).toContain('short-format');
    expect(kinds(four, { ...OPTS, shortFormat: 'yyyy' })).not.toContain('short-format');
  });

  it('a cite split over two cite paragraphs is one cite', () => {
    const c = card(tag('T'), citeP('[[Smith 20]]'), citeP('[John Smith, "T," Example Review, 2020, https://example.com/a, accessed 1-1-2021]'), body('x'));
    expect(readCardCite(c, NOW)!.indices).toEqual([1, 2]);
    expect(kinds(c)).toEqual([]);
  });

  it('inline (AI-style) cites with first names are fine', () => {
    const c = card(tag('T'), citeP('Michael [[Townsend 25]], Senior Fellow, "Budget Talk," Example Policy, 5/1/2025, https://example.org/budget, accessed 6-1-2025'), body('x'));
    expect(kinds(c)).toEqual([]);
  });
});

describe('checkCites', () => {
  it('reports per card with positions, and cross-card findings', () => {
    const d = doc(
      card(tag('A'), citeP(GOOD), body('Same body.')),
      card(tag('A'), citeP(GOOD), body('Same body.')),
      card(tag('B'), citeP('[[Smith 20]] [Jane Smith, "Other Piece," Other Review, 2020, https://other.example.com/b, accessed 1-1-2021]'), body('y')),
      card(tag('C'), body('no cite')),
    );
    const reports = checkCites(d, OPTS);
    expect(reports).toHaveLength(4);
    expect(reports[1]!.issues.map((i) => i.kind)).toContain('dup-card');
    expect(reports[2]!.issues.map((i) => i.kind)).toContain('short-collision');
    expect(reports[3]!.worst).toBe('error');
    // citePos points at the cite paragraph.
    expect(d.nodeAt(reports[0]!.citePos)!.type.name).toBe('cite_paragraph');
    expect(reports[3]!.citePos).toBe(-1);
    expect(summarizeReports(reports)).toMatch(/need/);
  });

  it('limits the report to a range', () => {
    const d = doc(card(tag('A'), body('x')), card(tag('B'), body('y')));
    const second = d.child(0).nodeSize;
    const r = checkCites(d, OPTS, undefined, { from: second + 1, to: second + 2 });
    expect(r.map((x) => x.tagText)).toEqual(['B']);
  });

  it('re-reads only the cards that changed', () => {
    const a = card(tag('A'), citeP(GOOD), body('x'));
    const b = card(tag('B'), body('no cite'));
    const cache = new CiteCheckCache();
    const first = cache.get(a, OPTS);
    expect(cache.get(a, OPTS)).toBe(first);
    const d1 = doc(a, b);
    checkCites(d1, OPTS, cache);
    // A doc that shares the first card node reuses its findings.
    const d2 = doc(a, card(tag('B'), citeP(GOOD), body('fixed')));
    checkCites(d2, OPTS, cache);
    expect(cache.get(a, OPTS)).toBe(first);
    // Different options start over.
    expect(cache.get(a, { ...OPTS, requireUrl: false })).not.toBe(first);
  });

  it('checks 2000 cards quickly', () => {
    const cards: PMNode[] = [];
    for (let i = 0; i < 2000; i++) cards.push(card(tag(`T${i}`), citeP(GOOD.replace('Smith', `Smith${i}`)), body('Evidence body text.')));
    const d = doc(...cards);
    const cache = new CiteCheckCache();
    const t0 = performance.now();
    checkCites(d, OPTS, cache);
    const cold = performance.now() - t0;
    const t1 = performance.now();
    checkCites(d, OPTS, cache);
    const warm = performance.now() - t1;
    expect(cold).toBeLessThan(3000);
    expect(warm).toBeLessThan(cold);
  });
});

describe('spacingEdits', () => {
  const apply = (t: string): string => {
    let out = t;
    for (const e of [...spacingEdits(t, [])].reverse()) out = out.slice(0, e.from) + e.insert + out.slice(e.to);
    return out;
  };
  it('collapses spaces, moves punctuation, adds missing spaces', () => {
    expect(apply('Smith 20 [John  Smith ,Professor,"T," Review ,, 2020 ]')).toBe('Smith 20 [John Smith, Professor, "T," Review, 2020]');
    expect(apply('( John Smith)')).toBe('(John Smith)');
    expect(apply('  lead and trail  ')).toBe('lead and trail');
  });
  it('stays fast on long adversarial runs', () => {
    for (const t of [`a${' '.repeat(10_000)}b`, `a${' \t'.repeat(5_000)}`, ', '.repeat(5_000), '( '.repeat(5_000), ',a'.repeat(5_000)]) {
      const t0 = performance.now();
      spacingEdits(t, []);
      expect(performance.now() - t0).toBeLessThan(50);
    }
    // And a whole card check on a 10k-char cite line.
    const long = card(tag('T'), citeP(`[[Smith 20]] [${'Van '.repeat(2_500)}]`), body('x'));
    const t0 = performance.now();
    checkCardLocal(long, OPTS);
    expect(performance.now() - t0).toBeLessThan(50);
  });

  it('leaves numbers and URLs alone', () => {
    expect(apply('pp. 1,000-1,200')).toBe('pp. 1,000-1,200');
    const t = 'see https://example.com/a,b;c  ok';
    const urls = [{ from: 4, to: 29 }];
    let out = t;
    for (const e of [...spacingEdits(t, urls)].reverse()) out = out.slice(0, e.from) + e.insert + out.slice(e.to);
    expect(out).toBe('see https://example.com/a,b;c ok');
  });
});

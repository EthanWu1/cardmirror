/**
 * "Sources teams already cut" (apps/desktop/src/card-library/source-group.ts
 * and the core's sources / sourceCards ops): URL and title normalization,
 * grouping, ranking, and the op over a small invented library. Every cite,
 * URL and docx here is made up in the test; nothing goes online.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { zipSync, type Zippable } from 'fflate';
import type { Node as PMNode } from 'prosemirror-model';
import { schema, newHeadingId } from '../../src/schema/index.js';
import { toDocx } from '../../src/export/index.js';
import { extractLibraryCards, cardJsonAt } from '../../apps/desktop/src/card-library/extract.js';
import { createCardLibraryCore, type CardLibraryCore } from '../../apps/desktop/src/card-library/core.js';
import {
  firstSurname,
  groupSources,
  normalizeSourceTitle,
  normalizeSourceUrl,
  sourceKeyOf,
  sourceRow,
  type SourceCard,
} from '../../apps/desktop/src/card-library/source-group.js';
import type { CardLibraryCiteFields } from '../../src/editor/card-library-protocol.js';

// ── pure: normalization ─────────────────────────────────────────────────

describe('source URL normalization', () => {
  it('drops scheme, www, tracking parameters, fragment and trailing slash', () => {
    const want = 'example.org/2024/05/tariffs';
    for (const u of [
      'https://www.example.org/2024/05/tariffs/',
      'http://example.org/2024/05/tariffs',
      'https://WWW.Example.org/2024/05/tariffs?utm_source=x&utm_medium=email',
      'https://example.org/2024/05/tariffs#section-2',
      'https://example.org/2024/05/tariffs/?fbclid=abc',
      'example.org/2024/05/tariffs',
      'https://web.archive.org/web/20240101000000/https://www.example.org/2024/05/tariffs/',
    ]) {
      expect(normalizeSourceUrl(u), u).toBe(want);
    }
  });

  it('keeps parameters that name the content', () => {
    expect(normalizeSourceUrl('https://example.org/view?id=42&utm_campaign=z')).toBe('example.org/view?id=42');
    expect(normalizeSourceUrl('https://example.org/view?id=42')).not.toBe(normalizeSourceUrl('https://example.org/view?id=43'));
  });

  it('spells every DOI one way', () => {
    const want = 'doi.org/10.1000/abc.123';
    expect(normalizeSourceUrl('https://doi.org/10.1000/ABC.123')).toBe(want);
    expect(normalizeSourceUrl('http://dx.doi.org/10.1000/abc.123')).toBe(want);
    expect(normalizeSourceUrl('doi:10.1000/abc.123')).toBe(want);
  });

  it('is empty for a home page or something that is not an address', () => {
    expect(normalizeSourceUrl('https://www.example.org/')).toBe('');
    expect(normalizeSourceUrl('https://example.org/?utm_source=x')).toBe('');
    expect(normalizeSourceUrl('Ch. 4, p. 65')).toBe('');
    expect(normalizeSourceUrl('')).toBe('');
  });

  it('reads titles and surnames plainly', () => {
    expect(normalizeSourceTitle('“The Cost of Tariffs: A Review”')).toBe('the cost of tariffs a review');
    expect(firstSurname({ a: [{ n: 'José García Jr.', q: '' }] })).toBe('garcia');
    expect(firstSurname({ a: [] })).toBe('');
  });

  it('keys by URL, else title plus surname, else nothing', () => {
    expect(sourceKeyOf({ a: [{ n: 'Jane Smith', q: '' }], t: 'Tariffs and Trade', u: 'https://example.org/t' })).toBe('u:example.org/t');
    expect(sourceKeyOf({ a: [{ n: 'Jane Smith', q: '' }], t: 'Tariffs and Trade' })).toBe('t:tariffs and trade|smith');
    expect(sourceKeyOf({ a: [{ n: 'Jane Smith', q: '' }], y: 2024 })).toBe('');
    expect(sourceKeyOf(null)).toBe('');
  });
});

// ── pure: grouping and ranking ─────────────────────────────────────────

const F = (t: string, u?: string, name = 'Jane Smith', y = 2024, q = ''): CardLibraryCiteFields => ({ a: [{ n: name, q }], t, y, ...(u ? { u } : {}) });
let nextId = 1;
const card = (fields: CardLibraryCiteFields | null, team: number, extra: Partial<SourceCard> = {}): SourceCard => ({
  id: nextId++,
  fields,
  team,
  teams: 1,
  season: 2025,
  quality: 70,
  ...extra,
});

describe('grouping cards by source', () => {
  it('groups one article cut under different URL spellings and a title-only cite', () => {
    const groups = groupSources([
      card(F('Tariffs and Trade', 'https://www.example.org/t?utm_source=a'), 1),
      card(F('Tariffs and Trade', 'http://example.org/t/'), 2),
      card(F('Tariffs and Trade', undefined, 'Jane Smith', 2024, 'professor of economics at Example University'), 3),
      card(F('Something Else Entirely', 'https://other.example.net/x'), 1),
    ]);
    expect(groups).toHaveLength(2);
    expect(groups[0]!.key).toBe('u:example.org/t');
    expect(groups[0]!.cards).toBe(3);
    expect(groups[0]!.teams).toBe(3);
    // The shown author gets quals from the card that had them.
    expect(groups[0]!.fields.a[0]!.q).toBe('professor of economics at Example University');
  });

  it('skips cards with no URL and no title', () => {
    const groups = groupSources([card({ a: [{ n: 'Jane Smith', q: '' }], y: 2024 }, 1), card(null, 2)]);
    expect(groups).toEqual([]);
  });

  it('ranks by distinct teams, then cards, then recency, then quality', () => {
    const groups = groupSources([
      // A: 1 team, 3 cards.
      card(F('Alpha Article', 'https://a.example/1'), 1),
      card(F('Alpha Article', 'https://a.example/1'), 1),
      card(F('Alpha Article', 'https://a.example/1'), 1),
      // B: 2 teams, 2 cards.
      card(F('Bravo Article', 'https://b.example/1'), 1),
      card(F('Bravo Article', 'https://b.example/1'), 2),
      // C and D: 1 team, 1 card; D is newer.
      card(F('Charlie Article', 'https://c.example/1', 'Ann Lee', 2019), 1),
      card(F('Delta Article', 'https://d.example/1', 'Ann Lee', 2023), 1),
      // E: same as D but lower quality and same year as D.
      card(F('Echo Article', 'https://e.example/1', 'Ann Lee', 2023), 1, { quality: 40 }),
    ]);
    expect(groups.map((g) => g.fields.t)).toEqual(['Bravo Article', 'Alpha Article', 'Delta Article', 'Echo Article', 'Charlie Article']);
  });

  it('counts at least the teams of its most-cut card (a group of near copies)', () => {
    const [g] = groupSources([card(F('Alpha Article', 'https://a.example/1'), 1, { teams: 7 }), card(F('Alpha Article', 'https://a.example/1'), 2)]);
    expect(g!.teams).toBe(7);
  });

  it('sends the row the protocol expects, with a DOI when the URL is one', () => {
    const [g] = groupSources([card({ ...F('A Paper', 'https://doi.org/10.1000/XyZ'), p: 'Journal of Examples', m: 1 }, 1)]);
    const row = sourceRow(g!);
    expect(row).toMatchObject({ title: 'A Paper', publication: 'Journal of Examples', author: 'Jane Smith', moreAuthors: true, year: 2024, doi: '10.1000/xyz', teams: 1, cards: 1 });
  });

  it('groups a large matched set quickly', () => {
    const many: SourceCard[] = [];
    for (let i = 0; i < 3000; i++) many.push(card(F(`Article number ${i % 400}`, `https://example.org/a/${i % 400}`), i % 37));
    const t0 = performance.now();
    const groups = groupSources(many);
    expect(groups).toHaveLength(400);
    expect(performance.now() - t0).toBeLessThan(500);
  });
});

// ── the core's sources op ───────────────────────────────────────────────

const plain = (t: string) => schema.text(t);
const u = (t: string) => schema.text(t, [schema.marks['underline_mark']!.create()]);

function cardNode(tag: string, short: string, rest: string, body: string): PMNode {
  return schema.nodes['card']!.createChecked(null, [
    schema.nodes['tag']!.create({ id: newHeadingId() }, plain(tag)),
    schema.nodes['cite_paragraph']!.create(null, [schema.text(short, [schema.marks['cite_mark']!.create()]), plain(rest)]),
    schema.nodes['card_body']!.create(null, [u(body)]),
  ]);
}

async function docxOf(cards: PMNode[]): Promise<Uint8Array> {
  return toDocx(schema.node('doc', null, cards));
}

const TRADE = ', Jane Smith, professor of economics at Example University, "Tariffs and Trade", Example Review, 3-4-2024, ';
const SHIP = ', Ann Lee, senior fellow at Example Institute, "Shipping Lanes Under Strain", Example Monthly, 6-1-2023, https://monthly.example.net/shipping';

describe('card library core: sources op', () => {
  let tmp: string;
  let core: CardLibraryCore;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-cardlib-src-'));
  });
  afterEach(async () => {
    await core?.close().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('groups the latest result by source, ranks it, and lists one source’s cards', async () => {
    const files: Zippable = {
      'Camp/TeamA/aff.docx': await docxOf([
        cardNode('Tariffs raise prices', 'Smith 24', `${TRADE}https://www.example.org/tariffs?utm_source=news`, 'Tariffs raise consumer prices across the whole economy for years to come'),
        cardNode('Tariffs shipping risk', 'Lee 23', SHIP, 'Shipping lanes carry a fifth of world oil and tariffs make closures worse'),
      ]),
      'Camp/TeamB/neg.docx': await docxOf([
        cardNode('Tariffs slow growth', 'Smith 24', `${TRADE}https://example.org/tariffs/`, 'Growth slows when tariffs climb because firms stop investing in new plants'),
      ]),
      'Camp/TeamC/aff.docx': await docxOf([
        cardNode('Tariffs cut jobs', 'Smith 24', TRADE.replace(/, $/, ''), 'Tariffs cut manufacturing jobs as input costs rise for every exporter in town'),
      ]),
    };
    const zip = path.join(tmp, 'openev-2025.zip');
    fs.writeFileSync(zip, zipSync(files, { level: 1 }));
    core = createCardLibraryCore({
      dataDir: path.join(tmp, 'data'),
      extract: extractLibraryCards,
      cardJson: cardJsonAt,
      concurrency: 2,
      flushRows: 3,
      flushDelayMs: 10,
      retireDelayMs: 0,
      sleep: async () => {},
    });
    expect((await core.addPaths([zip])).errors).toEqual([]);
    await core.idle();

    const res = await core.query('s', { qid: 1, query: 'tariffs', limit: 30 });
    expect(res.total).toBe(4);
    // Asked together with a page of the same result: each gets the whole answer.
    const [src, pg] = await Promise.all([core.sources('s', { qid: 1, limit: 10 }), core.page('s', { qid: 1, offset: 0, limit: 30 })]);
    expect(pg.hits).toHaveLength(4);
    expect(src.cancelled).toBe(false);
    expect(src.scanned).toBe(4);
    expect(src.capped).toBe(false);
    expect(src.total).toBe(2);
    const [top, second] = src.sources;
    expect(top!.key).toBe('u:example.org/tariffs');
    expect(top!.title).toBe('Tariffs and Trade');
    expect(top!.teams).toBe(3);
    expect(top!.cards).toBe(3);
    expect(top!.author).toBe('Jane Smith');
    expect(top!.year).toBe(2024);
    expect(second!.key).toBe('u:monthly.example.net/shipping');
    expect(second!.teams).toBe(1);

    const cards = await core.sourceCards('s', { qid: 1, key: top!.key, limit: 50 });
    expect(cards.cancelled).toBe(false);
    expect(cards.total).toBe(3);
    expect(cards.hits.map((h) => h.tagRaw).sort()).toEqual(['Tariffs cut jobs', 'Tariffs raise prices', 'Tariffs slow growth']);

    // A stale query id gets nothing.
    expect((await core.sources('s', { qid: 99, limit: 10 })).cancelled).toBe(true);
    expect((await core.sourceCards('s', { qid: 1, key: 'u:nope', limit: 10 })).cancelled).toBe(true);
    // Another session has no result.
    expect((await core.sources('other', { qid: 1, limit: 10 })).cancelled).toBe(true);
  });
});

// The Sources tab's one list: library sources (teams' cuts) merged with the
// search's papers and articles. Invented sample data only.
import { describe, expect, it } from 'vitest';
import type { CardLibrarySource } from '../../src/editor/card-library-protocol.js';
import { emptyWork, type RankedWork, type SearchFilters } from '../../src/editor/research/research-api.js';
import type { RankedArticle } from '../../src/editor/research/news-api.js';
import { LIBRARY_TOP, isOpenUrl, mergeSources, sourceCutUrl, sourceOpenUrl, type LibraryRow } from '../../src/editor/research/library-sources.js';

const NOW = new Date('2026-12-10T00:00:00Z');
const ANY: SearchFilters = { date: 'any', type: 'any', freeOnly: false };

const src = (o: Partial<CardLibrarySource>): CardLibrarySource => ({
  key: o.key ?? `u:${o.url ?? o.title}`,
  title: '',
  publication: '',
  author: '',
  quals: '',
  moreAuthors: false,
  year: 2024,
  url: '',
  doi: '',
  teams: 3,
  cards: 5,
  quality: 0,
  ...o,
});

const paper = (o: Partial<ReturnType<typeof emptyWork>>): RankedWork => ({
  work: { ...emptyWork(), group: 'papers', type: 'article', date: { year: 2025, month: null, day: null }, ...o },
  score: 1,
  parts: {} as RankedWork['parts'],
  why: '',
});

const article = (title: string, url: string): RankedArticle => ({
  article: { title, url, outlet: 'Example News', domain: 'news.example.com', author: '', date: { year: 2026 }, seen: null, snippet: '', language: 'english', country: '', alsoIn: [], source: 'gdelt', rel: 1 },
  score: 1,
  strong: false,
  label: 'Article · Example News',
  why: '',
} as unknown as RankedArticle);

describe('library sources in the Sources list', () => {
  it('library sources come first, then the papers and articles mixed as before', () => {
    const lib = [src({ title: 'Zorbium and the Grid', url: 'https://think.example.org/zorbium-grid' }), src({ title: 'Levy Notes Volume Two', url: 'https://blog.example.net/levy' })];
    const papers = [paper({ title: 'Quark Pricing in Small Markets', doi: '10.9999/qp.1' }), paper({ title: 'Another Paper On Things', doi: '10.9999/ap.2' })];
    const rows = mergeSources(lib, papers, [article('Zorbium news story today', 'https://news.example.com/z')], ANY, NOW, 60);
    expect(rows.map((r) => r.kind)).toEqual(['library', 'library', 'paper', 'paper', 'article']);
  });

  it('merges a library source with the same paper by DOI, URL or title; the paper keeps its free copy', () => {
    const byDoi = paper({ title: 'Different Title Here For Doi', doi: '10.9999/zz.7', free: [{ url: 'https://repo.example.edu/zz7.pdf', kind: 'openalex-best', via: 'Repo', pdf: true }] });
    const byUrl = paper({ title: 'Landing Page Paper Title', landingUrl: 'https://journal.example.com/article/55?utm_source=x' });
    const byTitle = paper({ title: 'The Long Peace and Zorbium Deterrence' });
    const lib = [
      src({ key: 'a', title: 'Something', doi: '10.9999/ZZ.7' }),
      src({ key: 'b', title: 'Other', url: 'http://www.journal.example.com/article/55/' }),
      src({ key: 'c', title: 'The long peace and zorbium deterrence!', url: '' }),
    ];
    const rows = mergeSources(lib, [byDoi, byUrl, byTitle], [], ANY, NOW, 60);
    expect(rows).toHaveLength(3);
    const lr = rows as LibraryRow[];
    expect(lr.map((r) => r.kind)).toEqual(['library', 'library', 'library']);
    expect(lr[0]!.paper).toBe(byDoi);
    expect(lr[1]!.paper).toBe(byUrl);
    expect(lr[2]!.paper).toBe(byTitle);
  });

  it('merges with an article by URL, and a short title never merges', () => {
    const a = article('Zorbium levy cuts emissions', 'https://news.example.com/2026/zorbium?utm_campaign=y');
    const short = paper({ title: 'Nuclear War' });
    const lib = [src({ key: 'n', title: 'x', url: 'https://news.example.com/2026/zorbium' }), src({ key: 's', title: 'nuclear war' })];
    const rows = mergeSources(lib, [short], [a], ANY, NOW, 60);
    expect(rows.map((r) => r.kind)).toEqual(['library', 'library', 'paper']);
    expect((rows[0] as LibraryRow).article).toBe(a);
    expect((rows[1] as LibraryRow).paper).toBeUndefined();
  });

  it('respects the date filter: an old or undated library source is left out, a merged one follows its paper', () => {
    const recent = paper({ title: 'A Recent Paper About Zorbium', doi: '10.9999/r.1', date: { year: 2026, month: null, day: null } });
    const lib = [src({ key: 'old', title: 'Old Source', year: 2019 }), src({ key: 'none', title: 'Undated Source', year: 0 }), src({ key: 'new', title: 'New Source', year: 2026 }), src({ key: 'm', title: 'x', year: 2010, doi: '10.9999/r.1' })];
    const rows = mergeSources(lib, [recent], [], { ...ANY, date: '1y' }, NOW, 60) as LibraryRow[];
    expect(rows.map((r) => r.source?.key)).toEqual(['new', 'm']);
    // No date filter: all of them.
    expect(mergeSources(lib, [recent], [], ANY, NOW, 60).filter((r) => r.kind === 'library')).toHaveLength(4);
  });

  it('a type filter keeps only library sources that are a paper of that type', () => {
    const p = paper({ title: 'A Report Kind Of Thing', doi: '10.9999/t.1', type: 'report' });
    const lib = [src({ key: 'p', doi: '10.9999/t.1' }), src({ key: 'lone', title: 'Lone Source' })];
    const rows = mergeSources(lib, [p], [], { ...ANY, type: 'report' }, NOW, 60) as LibraryRow[];
    expect(rows.map((r) => r.source.key)).toEqual(['p']);
  });

  it('"Free full text only" keeps an open URL or a merged paper with a free copy', () => {
    const paywalled = paper({ title: 'A Paywalled Journal Article', doi: '10.9999/pw.1' });
    const free = paper({ title: 'An Open Journal Article Here', doi: '10.9999/fr.1', free: [{ url: 'https://repo.example.edu/fr.pdf', kind: 'openalex-best', via: 'Repo', pdf: true }] });
    const lib = [
      src({ key: 'open', url: 'https://think.example.org/report' }),
      src({ key: 'jstor', url: 'https://www.jstor.org/stable/123' }),
      src({ key: 'doi', url: 'https://doi.org/10.9999/x', doi: '10.9999/x' }),
      src({ key: 'pw', doi: '10.9999/pw.1' }),
      src({ key: 'fr', doi: '10.9999/fr.1' }),
    ];
    const rows = mergeSources(lib, [paywalled, free], [], { ...ANY, freeOnly: true }, NOW, 60);
    expect(rows.filter((r): r is LibraryRow => r.kind === 'library').map((r) => r.source.key)).toEqual(['open', 'fr']);
  });

  it(`puts at most ${LIBRARY_TOP} library sources on top, the rest after the papers, and keeps the article cap`, () => {
    const lib = Array.from({ length: LIBRARY_TOP + 5 }, (_, i) => src({ key: `k${i}`, title: `Library Source Number ${i}`, url: `https://site${i}.example.org/a` }));
    const papers = Array.from({ length: 60 }, (_, i) => paper({ title: `Paper Number ${i} About Things`, doi: `10.9999/p.${i}` }));
    const articles = Array.from({ length: 40 }, (_, i) => article(`Article number ${i} about things`, `https://news${i}.example.com/x`));
    const rows = mergeSources(lib, papers, articles, ANY, NOW, 60);
    expect(rows).toHaveLength(60);
    expect(rows.slice(0, LIBRARY_TOP).every((r) => r.kind === 'library')).toBe(true);
    expect(rows[LIBRARY_TOP]!.kind).not.toBe('library');
    // Articles stay about a third of the papers' part of the page.
    const mix = rows.filter((r) => r.kind !== 'library').length;
    expect(rows.filter((r) => r.kind === 'article').length).toBeLessThanOrEqual(Math.ceil(mix / 3));
    expect(rows.filter((r) => r.kind === 'library')).toHaveLength(LIBRARY_TOP + 5);
    expect(rows.slice(-5).every((r) => r.kind === 'library')).toBe(true);
  });

  it('few papers: articles fill in, but the other library sources still show', () => {
    const lib = Array.from({ length: LIBRARY_TOP + 5 }, (_, i) => src({ key: `k${i}`, title: `Library Source Number ${i}`, url: `https://site${i}.example.org/a` }));
    const papers = [paper({ title: 'The Only Paper About Things', doi: '10.9999/only' })];
    const articles = Array.from({ length: 80 }, (_, i) => article(`Article number ${i} about things`, `https://news${i}.example.com/x`));
    const rows = mergeSources(lib, papers, articles, ANY, NOW, 60);
    expect(rows).toHaveLength(60);
    expect(rows.filter((r) => r.kind === 'library')).toHaveLength(LIBRARY_TOP + 5);
  });

  it('open, cut and paywall addresses', () => {
    expect(isOpenUrl('https://think.example.org/r')).toBe(true);
    expect(isOpenUrl('https://www.nytimes.com/2025/x.html')).toBe(false);
    expect(isOpenUrl('https://doi.org/10.1/x')).toBe(false);
    expect(isOpenUrl('think.example.org/r')).toBe(false);
    expect(sourceCutUrl({ url: 'https://a.example.org/x', doi: '10.1/y' })).toBe('https://doi.org/10.1/y');
    expect(sourceCutUrl({ url: 'www.a.example.org/x', doi: '' })).toBe('https://www.a.example.org/x');
    expect(sourceOpenUrl({ url: 'https://a.example.org/x', doi: '10.1/y' })).toBe('https://a.example.org/x');
    expect(sourceOpenUrl({ url: '', doi: '' })).toBe('');
  });
});

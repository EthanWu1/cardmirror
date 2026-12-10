/**
 * Research news articles (news-api.ts): the GDELT request, the parser on
 * fake answers in the live shape (news-fixtures.ts), merging, ranking,
 * mixing with papers, and the request's pacing and failures. The fetcher
 * is a fake: nothing leaves the test.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  __resetNewsForTests,
  canonicalUrl,
  cleanNewsTitle,
  gdeltUrl,
  isPaywalledOutlet,
  MAGAZINES,
  magazineUrl,
  mixResults,
  NEWS_GAP_MS,
  NEWS_SOURCES,
  NewsGate,
  newsTerms,
  outletName,
  parseGdelt,
  parseMagazine,
  parseSeenDate,
  rankArticles,
  searchNews,
  type NewsArticle,
  type NewsSource,
} from '../../src/editor/research/news-api.js';
import { Cancelled, DEFAULT_FILTERS, newHandle } from '../../src/editor/research/research-api.js';
import type { FetchResult } from '../../src/editor/card-resolve.js';
import { GDELT_ARTLIST, GDELT_BUSY_TEXT, GDELT_EMPTY, GRIST_DUP_GDELT, GRIST_POSTS } from './news-fixtures.js';

const NOW = new Date(Date.UTC(2026, 11, 10, 12));
const GDELT_ONLY: readonly NewsSource[] = ['gdelt'];

/** A gate whose waits pass at once; `t` shows how far time jumped. */
function fakeGate() {
  const clock = { t: 0 };
  const gate = new NewsGate({
    now: () => clock.t,
    sleep: async (ms) => {
      clock.t += ms;
    },
  });
  return { gate, clock };
}

const ok = (text: string): FetchResult => ({ ok: true, kind: 'json', text, finalUrl: 'https://api.gdeltproject.org/api/v2/doc/doc?x' });

beforeEach(() => __resetNewsForTests());

describe('query', () => {
  it('keeps the topic words, drops short and common ones, keeps quoted phrases', () => {
    expect(newsTerms('Does nuclear war cause extinction?')).toEqual(['nuclear', 'war', 'cause', 'extinction']);
    expect(newsTerms('"carbon tax" and the EU')).toEqual(['"carbon tax"']);
    expect(newsTerms('a an of')).toEqual([]);
    // A quoted single word is checked like any other (GDELT refuses very short ones).
    expect(newsTerms('"ai" deterrence')).toEqual(['deterrence']);
    expect(newsTerms('"zorbium" levy')).toEqual(['zorbium', 'levy']);
  });

  it('asks GDELT for an English article list as JSON, with the query words only', () => {
    const u = new URL(gdeltUrl('nuclear war causes extinction')!);
    expect(u.origin).toBe('https://api.gdeltproject.org');
    expect(u.pathname).toBe('/api/v2/doc/doc');
    expect(u.searchParams.get('query')).toBe('nuclear war causes extinction sourcelang:english');
    expect(u.searchParams.get('mode')).toBe('artlist');
    expect(u.searchParams.get('format')).toBe('json');
    expect(u.searchParams.get('sort')).toBe('hybridrel');
    // Nothing about the user: only these parameters.
    expect([...u.searchParams.keys()].sort()).toEqual(['format', 'maxrecords', 'mode', 'query', 'sort']);
    expect(gdeltUrl('of a')).toBeNull();
  });
});

describe('parse', () => {
  it('reads the artlist shape: title, address, outlet, date, language, country', () => {
    const list = parseGdelt(GDELT_ARTLIST)!;
    const first = list[0]!;
    expect(first.title).toBe('Zorbium levy cuts emissions, study finds');
    expect(first.url).toBe('https://news.example.com/2026/12/zorbium-levy-cuts-emissions');
    expect(first.outlet).toBe('news.example.com');
    expect(first.date).toEqual({ year: 2026, month: 12, day: 5 });
    expect(first.language).toBe('English');
    expect(first.country).toBe('United States');
    expect(first.author).toBe('');
    expect(first.snippet).toBe('');
    expect(list.find((a) => a.domain === 'nytimes.com')!.outlet).toBe('The New York Times');
  });

  it('drops a hostile or odd address and a headline too short to be one', () => {
    const list = parseGdelt(GDELT_ARTLIST)!;
    expect(list.some((a) => a.url.startsWith('javascript:'))).toBe(false);
    expect(list.some((a) => a.title === 'Short')).toBe(false);
  });

  it('keeps markup in a headline as plain text (rendered with textContent)', () => {
    const a = parseGdelt(GDELT_ARTLIST)!.find((x) => x.domain === 'theguardian.com')!;
    expect(a.title).toContain('<b>for you</b>');
  });

  it('an empty answer is no articles; a plain-text note is not an answer', () => {
    expect(parseGdelt(GDELT_EMPTY)).toEqual([]);
    expect(parseGdelt(GDELT_BUSY_TEXT)).toBeNull();
    expect(parseGdelt('[1,2]')).toBeNull();
  });

  it('cleans GDELT headlines and reads its dates', () => {
    expect(cleanNewsTitle('Laws , rejecting it . Says panel - Trak . in - Indian Business', 'trak.in')).toBe('Laws, rejecting it. Says panel');
    expect(cleanNewsTitle('War - and peace - in 2026', 'example.com')).toBe('War - and peace - in 2026');
    expect(parseSeenDate('20261020T211500Z')!.toISOString()).toBe('2026-10-20T21:15:00.000Z');
    expect(parseSeenDate('yesterday')).toBeNull();
    expect(outletName('edition.cnn.com')).toBe('CNN');
    expect(isPaywalledOutlet('www.wsj.com')).toBe(true);
    expect(isPaywalledOutlet('news.example.com')).toBe(false);
    expect(canonicalUrl('https://www.a.example/x/amp/?utm=1#top')).toBe(canonicalUrl('http://a.example/x'));
  });
});

describe('magazines', () => {
  it('asks each magazine’s own WordPress search, best match first, with the query words only', () => {
    const u = new URL(magazineUrl('grist', '"carbon tax" effects on growth', { ...DEFAULT_FILTERS, date: '1y' }, NOW)!);
    expect(u.origin).toBe('https://grist.org');
    expect(u.pathname).toBe('/wp-json/wp/v2/posts');
    expect(u.searchParams.get('search')).toBe('carbon tax effects growth');
    expect(u.searchParams.get('orderby')).toBe('relevance');
    expect(u.searchParams.get('after')).toBe('2025-12-10T12:00:00');
    expect([...u.searchParams.keys()].sort()).toEqual(['_fields', 'after', 'orderby', 'per_page', 'search']);
    expect(magazineUrl('reason', 'of a', DEFAULT_FILTERS, NOW)).toBeNull();
    // Every magazine is https and checked (a terms link, or none found).
    for (const m of Object.values(MAGAZINES)) expect(m.base.startsWith('https://')).toBe(true);
    expect(NEWS_SOURCES[NEWS_SOURCES.length - 1]).toBe('gdelt');
  });

  it('reads posts: plain title, the publisher’s own link, date and a short excerpt; other sites dropped', () => {
    const list = parseMagazine('grist', GRIST_POSTS)!;
    expect(list).toHaveLength(2);
    const first = list[0]!;
    expect(first.title).toBe('Three states weigh a zorbium levy – and its critics');
    expect(first.url).toBe('https://grist.org/climate/zorbium-levy-states/');
    expect(first.outlet).toBe('Grist');
    expect(first.date).toEqual({ year: 2026, month: 12, day: 8 });
    expect(first.snippet).toBe('Lawmakers in three states are weighing a zorbium levy that backers say would cut emissions fast…');
    expect(first.source).toBe('grist');
    expect(list.some((a) => a.url.includes('elsewhere.example'))).toBe(false);
    expect(parseMagazine('grist', '{"code":"rest_cannot_access"}')).toBeNull();
    expect(parseMagazine('grist', 'not json')).toBeNull();
  });

  it('asks every source in parallel; a busy or failed one is left out, a copy keeps the magazine’s row', async () => {
    const calls: string[] = [];
    const fetch = async (u: string): Promise<FetchResult> => {
      calls.push(u);
      const host = new URL(u).hostname;
      if (host === 'grist.org') return { ok: true, kind: 'json', text: GRIST_POSTS, finalUrl: u };
      if (host === 'api.gdeltproject.org') return { ok: true, kind: 'json', text: GRIST_DUP_GDELT, finalUrl: u };
      if (host === 'reason.com') return { ok: false, status: 429, error: 'busy' };
      return { ok: false, error: 'offline' };
    };
    const o = await searchNews('zorbium levy', DEFAULT_FILTERS, { fetch, gate: fakeGate().gate, now: NOW }, newHandle());
    expect(new Set(calls.map((u) => new URL(u).hostname))).toEqual(
      new Set(['www.carbonbrief.org', 'grist.org', 'reason.com', 'econofact.org', 'api.gdeltproject.org']),
    );
    expect(o.ok).toBe(true);
    if (!o.ok) return;
    const same = o.articles.filter((a) => /cuts emissions/.test(a.article.title));
    expect(same).toHaveLength(1);
    expect(same[0]!.article.source).toBe('grist');
    expect(same[0]!.label).toBe('Article · Grist');
  });

  it('an answer from another host is not used', async () => {
    const fetch = async (u: string): Promise<FetchResult> => ({ ok: true, kind: 'json', text: GRIST_POSTS, finalUrl: 'https://elsewhere.example/wp-json' });
    expect(await searchNews('zorbium levy', DEFAULT_FILTERS, { fetch, gate: fakeGate().gate, now: NOW, sources: ['grist'] }, newHandle())).toEqual({ ok: false, reason: 'failed' });
  });

  it('each source keeps its own pace (Carbon Brief asks 10 seconds between requests)', () => {
    expect(MAGAZINES.carbonbrief.gapMs).toBe(10_000);
    expect(Object.values(MAGAZINES).every((m) => m.gapMs >= 3000)).toBe(true);
  });
});

describe('rank', () => {
  const list = (): NewsArticle[] => parseGdelt(GDELT_ARTLIST)!;

  it('merges copies of one page and one story, saying where else it ran', () => {
    const r = rankArticles(list(), 'zorbium levy emissions', DEFAULT_FILTERS, NOW);
    const same = r.filter((x) => /cuts emissions/i.test(x.article.title));
    expect(same).toHaveLength(1);
    expect(same[0]!.article.alsoIn).toEqual(['wire.example.org']);
    expect(same[0]!.why).toBe('5 Dec 2026 · also in wire.example.org');
    expect(same[0]!.label).toBe('Article · news.example.com');
  });

  it('puts English first, then relevance, headline match and recency', () => {
    const r = rankArticles(list(), 'zorbium levy emissions', DEFAULT_FILTERS, NOW);
    expect(r[r.length - 1]!.article.language).toBe('German');
    expect(r[0]!.article.title).toBe('Zorbium levy cuts emissions, study finds');
    expect(r[0]!.strong).toBe(true);
    // The old, weakly matching one ranks below the recent, matching ones.
    const old = r.findIndex((x) => x.article.domain === 'old.example.net');
    const nyt = r.findIndex((x) => x.article.domain === 'nytimes.com');
    expect(old).toBeGreaterThan(nyt);
  });

  it('Free full text only leaves out outlets that usually ask for a subscription', () => {
    const r = rankArticles(list(), 'zorbium levy', { ...DEFAULT_FILTERS, freeOnly: true }, NOW);
    expect(r.some((x) => x.article.domain === 'nytimes.com')).toBe(false);
    expect(r.some((x) => x.article.domain === 'theguardian.com')).toBe(true);
  });

  it('the date filter leaves out older articles', () => {
    const r = rankArticles(list(), 'zorbium levy', { ...DEFAULT_FILTERS, date: '6m' }, new Date(Date.UTC(2027, 3, 1)));
    expect(r.some((x) => x.article.domain === 'old.example.net')).toBe(false);
    expect(r.some((x) => x.article.domain === 'news.example.com')).toBe(true);
  });
});

describe('mix with papers', () => {
  const P = (n: number) => Array.from({ length: n }, (_, i) => `p${i}`);
  const A = (n: number, strong = false) => Array.from({ length: n }, (_, i) => ({ id: `a${i}`, strong: strong && i === 0 }));
  const kinds = (rows: { kind: string }[]) => rows.map((r) => (r.kind === 'paper' ? 'P' : 'A')).join('');

  it('every third row is an article, and news never passes a third of the page while there are papers', () => {
    const rows = mixResults(P(60), A(50), 60);
    expect(rows).toHaveLength(60);
    expect(kinds(rows).slice(0, 9)).toBe('PPAPPAPPA');
    expect(rows.filter((r) => r.kind === 'article')).toHaveLength(20);
  });

  it('a strong top article takes the second row', () => {
    expect(kinds(mixResults(P(6), A(3, true), 60)).slice(0, 6)).toBe('PAPPAP');
  });

  it('with few papers, articles fill the rest; with no news, papers only', () => {
    expect(kinds(mixResults(P(2), A(5), 60))).toBe('PPAAAAA');
    expect(kinds(mixResults(P(0), A(3), 60))).toBe('AAA');
    expect(kinds(mixResults(P(3), A(0), 60))).toBe('PPP');
  });
});

describe('request', () => {
  it('asks once, ranks the answer and keeps it for the session', async () => {
    const calls: string[] = [];
    const { gate } = fakeGate();
    const fetch = async (u: string, mode?: string): Promise<FetchResult> => {
      calls.push(`${mode}:${u}`);
      return ok(GDELT_ARTLIST);
    };
    const o = await searchNews('zorbium levy', DEFAULT_FILTERS, { sources: GDELT_ONLY, fetch, gate, now: NOW }, newHandle());
    expect(o.ok && o.articles.length).toBeGreaterThan(3);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.startsWith('api:https://api.gdeltproject.org/')).toBe(true);
    await searchNews('zorbium levy', DEFAULT_FILTERS, { sources: GDELT_ONLY, fetch, gate, now: NOW }, newHandle());
    expect(calls).toHaveLength(1);
  });

  it('spaces requests 5 seconds apart', async () => {
    const { gate, clock } = fakeGate();
    const fetch = async (): Promise<FetchResult> => ok(GDELT_EMPTY);
    await searchNews('alpha levy', DEFAULT_FILTERS, { sources: GDELT_ONLY, fetch, gate, now: NOW }, newHandle());
    await searchNews('beta levy', DEFAULT_FILTERS, { sources: GDELT_ONLY, fetch, gate, now: NOW }, newHandle());
    expect(clock.t).toBe(NEWS_GAP_MS);
  });

  it('a busy answer (429) leaves GDELT alone for a while, quietly', async () => {
    const { gate } = fakeGate();
    let n = 0;
    const fetch = async (): Promise<FetchResult> => {
      n++;
      return { ok: false, status: 429, error: 'The site answered 429' };
    };
    expect(await searchNews('alpha levy', DEFAULT_FILTERS, { sources: GDELT_ONLY, fetch, gate, now: NOW }, newHandle())).toEqual({ ok: false, reason: 'busy' });
    expect(await searchNews('beta levy', DEFAULT_FILTERS, { sources: GDELT_ONLY, fetch, gate, now: NOW }, newHandle())).toEqual({ ok: false, reason: 'busy' });
    expect(n).toBe(1);
  });

  it('gives up after its budget, and on a non-JSON or foreign answer', async () => {
    const { gate } = fakeGate();
    const slow = (): Promise<FetchResult> => new Promise(() => {});
    expect(await searchNews('alpha levy', DEFAULT_FILTERS, { sources: GDELT_ONLY, fetch: slow, gate, now: NOW, timeoutMs: 5 }, newHandle())).toEqual({ ok: false, reason: 'failed' });
    const text = async (): Promise<FetchResult> => ok(GDELT_BUSY_TEXT);
    expect(await searchNews('beta levy', DEFAULT_FILTERS, { sources: GDELT_ONLY, fetch: text, gate, now: NOW }, newHandle())).toEqual({ ok: false, reason: 'failed' });
    const moved = async (): Promise<FetchResult> => ({ ...ok(GDELT_ARTLIST), finalUrl: 'https://elsewhere.example/doc' });
    expect(await searchNews('gamma levy', DEFAULT_FILTERS, { sources: GDELT_ONLY, fetch: moved, gate, now: NOW }, newHandle())).toEqual({ ok: false, reason: 'failed' });
  });

  it('is not asked when a journal-type filter is on or no word is usable', async () => {
    let n = 0;
    const fetch = async (): Promise<FetchResult> => {
      n++;
      return ok(GDELT_ARTLIST);
    };
    const { gate } = fakeGate();
    expect(await searchNews('zorbium levy', { ...DEFAULT_FILTERS, type: 'article' }, { sources: GDELT_ONLY, fetch, gate }, newHandle())).toEqual({ ok: false, reason: 'skipped' });
    expect(await searchNews('of a', DEFAULT_FILTERS, { sources: GDELT_ONLY, fetch, gate }, newHandle())).toEqual({ ok: false, reason: 'skipped' });
    expect(n).toBe(0);
  });

  it('an answer that lands after the search was dropped is still kept for the same words', async () => {
    let n = 0;
    const h = newHandle();
    const fetch = async (): Promise<FetchResult> => {
      n++;
      h.cancel();
      return ok(GDELT_ARTLIST);
    };
    const { gate } = fakeGate();
    await expect(searchNews('zorbium levy', DEFAULT_FILTERS, { sources: GDELT_ONLY, fetch, gate, now: NOW }, h)).rejects.toBeInstanceOf(Cancelled);
    const again = await searchNews('zorbium levy', DEFAULT_FILTERS, { sources: GDELT_ONLY, fetch, gate, now: NOW }, newHandle());
    expect(again.ok).toBe(true);
    expect(n).toBe(1);
  });

  it('a cancelled search throws Cancelled and sends nothing', async () => {
    let n = 0;
    const fetch = async (): Promise<FetchResult> => {
      n++;
      return ok(GDELT_ARTLIST);
    };
    const h = newHandle();
    h.cancel();
    await expect(searchNews('zorbium levy', DEFAULT_FILTERS, { sources: GDELT_ONLY, fetch, gate: fakeGate().gate }, h)).rejects.toBeInstanceOf(Cancelled);
    expect(n).toBe(0);
  });
});

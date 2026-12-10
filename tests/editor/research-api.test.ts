// @vitest-environment jsdom
/** Research panel: parsing invented answers from each service, merge, ranking, free-copy order, library link, mailto, rate limits. */
import { describe, expect, it, vi } from 'vitest';
import {
  ALL_SOURCES_DOWN,
  ARXIV_TIMEOUT_MS,
  CORE_GRACE_MS,
  S2_REST_MS,
  type SearchOutcome,
  RateLimiter,
  applyFilters,
  arxivSearchUrl,
  askAuthorMailto,
  bestFreeCopy,
  cardSource,
  citeFieldsOf,
  crossrefSearchUrl,
  emptyWork,
  follow,
  freeCopies,
  libraryUrl,
  mergeWorks,
  newHandle,
  openAlexSearchUrl,
  parseArxivList,
  parseCrossrefList,
  parseOpenAlexAuthors,
  parseOpenAlexList,
  parseSemanticScholarList,
  plainTitle,
  rankWorks,
  sanitizeLibraryPrefix,
  searchAll,
  semanticScholarSearchUrl,
  whyLine,
  addAuthorStats,
  Cancelled,
  type Clock,
  type ResearchWork,
  type SearchFilters,
} from '../../src/editor/research/research-api.js';
import type { FetchResult } from '../../src/editor/card-resolve.js';
import {
  ARXIV_SEARCH,
  CROSSREF_SEARCH,
  OPENALEX_AUTHORS,
  OPENALEX_REFERENCES,
  OPENALEX_SEARCH,
  SEMANTIC_SCHOLAR_SEARCH,
} from './research-fixtures.js';

const NOW = new Date('2026-12-09T12:00:00Z');
const ANY: SearchFilters = { date: 'any', type: 'any', freeOnly: false };

/** A clock that never waits but records every requested sleep. */
function fakeClock(): Clock & { slept: number[]; t: number } {
  const c = {
    t: 1_000_000,
    slept: [] as number[],
    now: () => c.t,
    sleep: async (ms: number) => {
      c.slept.push(ms);
      c.t += ms;
    },
  };
  return c;
}

const withRanks = (ws: ResearchWork[], src: 'openalex' | 'semanticscholar' | 'crossref' | 'arxiv'): ResearchWork[] => ws.map((w, i) => ({ ...w, ranks: { [src]: i } }));

describe('parsing each service', () => {
  it('reads OpenAlex works', () => {
    const [a, b] = parseOpenAlexList(OPENALEX_SEARCH);
    expect(a!.title).toBe('Imaginary Levies and the Invented Economy');
    expect(a!.doi).toBe('10.5555/zz.2025.001');
    expect(a!.openalexId).toBe('W1000000001');
    expect(a!.authors[0]).toEqual({ name: 'Wren Quillfeather', institution: 'University of Nowhere', openalexId: 'A900000001' });
    expect(a!.date).toEqual({ year: 2025, month: 3, day: 14 });
    expect(a!.type).toBe('article');
    expect(a!.venue).toBe('Journal of Pretend Economics');
    expect(a!.venueKind).toBe('journal');
    expect(a!.citedBy).toBe(41);
    expect(a!.pages).toBe('45-67');
    expect(a!.pmcid).toBe('PMC1234567');
    expect(a!.arxivId).toBe('2501.00001');
    expect(a!.abstract).toBe('We study imaginary levies');
    expect(a!.free[0]).toMatchObject({ url: 'https://repo.example.edu/bitstream/77/paper.pdf', kind: 'openalex-best', pdf: true });
    expect(b!.free).toEqual([]);
    expect(b!.inDoaj).toBe(true);
  });

  it('reads Semantic Scholar search answers', () => {
    const [a, b] = parseSemanticScholarList(SEMANTIC_SCHOLAR_SEARCH);
    expect(a!.doi).toBe('10.5555/zz.2025.001');
    expect(a!.arxivId).toBe('2501.00001');
    expect(a!.type).toBe('article');
    expect(a!.venue).toBe('Journal of Pretend Economics');
    expect(a!.free).toEqual([{ url: 'https://s2.example.org/pdf/abc123.pdf', kind: 'semanticscholar', via: 'Semantic Scholar', pdf: true }]);
    expect(b!.type).toBe('preprint');
    expect(b!.pmcid).toBe('PMC7654321');
    expect(b!.date).toEqual({ year: 2024, month: null, day: null });
  });

  it('reads Crossref search answers', () => {
    const [a, b] = parseCrossrefList(CROSSREF_SEARCH);
    expect(a!.authors[0]).toEqual({ name: 'Ozzie Tumbleweed', institution: 'Institute of Hypotheticals', openalexId: '' });
    expect(a!.citedBy).toBe(880);
    expect(a!.venueKind).toBe('journal');
    expect(b!.title).toBe('Field Notes on Fake Fiscal Policy: A Working Paper');
    expect(b!.type).toBe('report');
  });

  it('reads arXiv Atom feeds', () => {
    const [a, b] = parseArxivList(ARXIV_SEARCH);
    expect(a!.arxivId).toBe('2402.09999');
    expect(a!.title).toBe('Toy Models of Pretend Pricing');
    expect(a!.authors[0]!.institution).toBe('Polytechnic of Elsewhere');
    expect(a!.type).toBe('preprint');
    expect(b!.doi).toBe('10.5555/zz.dream.1');
  });

  it('reads OpenAlex author stats', () => {
    const m = parseOpenAlexAuthors(OPENALEX_AUTHORS);
    expect(m.get('A900000001')).toEqual({ hIndex: 21, worksCount: 58 });
  });

  it('strips HTML / JATS tags and entities from titles everywhere they are used', () => {
    expect(plainTitle('Effects of <i>Bt</i> maize on CO<jats:sub>2</jats:sub> &amp; yield &#8212; a &lt;pretend&gt; study')).toBe(
      'Effects of Bt maize on CO2 & yield — a <pretend> study',
    );
    const oa = parseOpenAlexList(JSON.stringify({ results: [{ id: 'https://openalex.org/W1', title: 'Effects of <i>Bt</i> maize', doi: 'https://doi.org/10.5555/bt.1' }] }))[0]!;
    const s2 = parseSemanticScholarList(JSON.stringify({ data: [{ paperId: 'p', title: 'Effects of <i>Bt</i> maize' }] }))[0]!;
    const cr = parseCrossrefList(JSON.stringify({ message: { items: [{ DOI: '10.5555/bt.2', title: ['Effects of <i>Bt</i> maize'], subtitle: ['A <b>pretend</b> trial'] }] } }))[0]!;
    const ax = parseArxivList(
      '<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>http://arxiv.org/abs/2501.00002v1</id><title>Effects of &lt;i&gt;Bt&lt;/i&gt; maize</title></entry></feed>',
    )[0]!;
    expect([oa.title, s2.title, ax.title]).toEqual(['Effects of Bt maize', 'Effects of Bt maize', 'Effects of Bt maize']);
    expect(cr.title).toBe('Effects of Bt maize: A pretend trial');
    expect(citeFieldsOf(oa).title).toBe('Effects of Bt maize');
    const subject = new URLSearchParams(askAuthorMailto(oa).slice('mailto:?'.length)).get('subject')!;
    expect(subject).toBe('Request for a copy of “Effects of Bt maize”');
  });

  it('survives junk', () => {
    expect(parseOpenAlexList('not json')).toEqual([]);
    expect(parseSemanticScholarList('{"data": 5}')).toEqual([]);
    expect(parseCrossrefList('[]')).toEqual([]);
    expect(parseArxivList('<nope')).toEqual([]);
  });
});

describe('merge and dedupe', () => {
  it('merges by DOI, arXiv id and normalized title', () => {
    const merged = mergeWorks([
      withRanks(parseOpenAlexList(OPENALEX_SEARCH), 'openalex'),
      withRanks(parseSemanticScholarList(SEMANTIC_SCHOLAR_SEARCH), 'semanticscholar'),
      withRanks(parseCrossrefList(CROSSREF_SEARCH), 'crossref'),
      withRanks(parseArxivList(ARXIV_SEARCH), 'arxiv'),
    ]);
    const titles = merged.map((w) => w.title);
    expect(titles).toEqual([
      'Imaginary Levies and the Invented Economy',
      'A Paywalled Survey of Make-Believe Markets',
      'Toy Models of Pretend Pricing',
      'Field Notes on Fake Fiscal Policy: A Working Paper',
      'Speculative Taxation in Dream Worlds',
    ]);
    const levies = merged[0]!;
    expect(levies.ranks).toEqual({ openalex: 0, semanticscholar: 0 });
    expect(levies.citedBy).toBe(44);
    expect(levies.free.map((f) => f.kind)).toContain('semanticscholar');
    const survey = merged[1]!;
    expect(survey.ranks).toEqual({ openalex: 1, crossref: 0 });
    // The Crossref affiliation fills the OpenAlex author with none.
    expect(survey.authors[0]!.institution).toBe('Institute of Hypotheticals');
    const toy = merged[2]!;
    expect(toy.ranks).toEqual({ semanticscholar: 1, arxiv: 0 });
    expect(toy.authors[0]!.institution).toBe('Polytechnic of Elsewhere');
  });

  it('keeps two published papers with the same title and different DOIs apart', () => {
    const a = { ...emptyWork(), title: 'Commentary on the Imaginary Levy', doi: '10.5555/a', type: 'article' as const };
    const b = { ...emptyWork(), title: 'Commentary on the imaginary levy', doi: '10.5555/b', type: 'article' as const };
    expect(mergeWorks([[a], [b]])).toHaveLength(2);
  });
});

describe('free copy order', () => {
  it('tries OpenAlex best, oa_url, other locations, arXiv, PMC, then Semantic Scholar', () => {
    const merged = mergeWorks([
      withRanks(parseSemanticScholarList(SEMANTIC_SCHOLAR_SEARCH), 'semanticscholar'),
      withRanks(parseOpenAlexList(OPENALEX_SEARCH), 'openalex'),
    ]);
    const levies = merged.find((w) => w.doi === '10.5555/zz.2025.001')!;
    expect(freeCopies(levies).map((f) => f.kind)).toEqual([
      'openalex-best',
      'openalex-best',
      'openalex-oa-url',
      'openalex-location',
      'openalex-location',
      'pmc',
      'semanticscholar',
    ]);
    expect(bestFreeCopy(levies)!.url).toBe('https://repo.example.edu/bitstream/77/paper.pdf');
  });

  it('derives arXiv and PMC copies from ids', () => {
    const w = { ...emptyWork(), title: 'x', arxivId: '2402.09999', pmcid: 'PMC7654321' };
    expect(freeCopies(w).map((f) => f.url)).toEqual(['https://arxiv.org/pdf/2402.09999', 'https://pmc.ncbi.nlm.nih.gov/articles/PMC7654321/']);
  });

  it('has none for a paywalled paper', () => {
    const survey = parseOpenAlexList(OPENALEX_SEARCH)[1]!;
    expect(bestFreeCopy(survey)).toBeNull();
  });
});

describe('ranking and the why line', () => {
  const works = mergeWorks([withRanks(parseOpenAlexList(OPENALEX_SEARCH), 'openalex'), withRanks(parseCrossrefList(CROSSREF_SEARCH), 'crossref')]);

  it('writes a short reasons line', () => {
    const levies = works[0]!;
    expect(whyLine(levies)).toBe('2025 · Journal of Pretend Economics · 41 citations · free PDF · author at University of Nowhere');
    expect(whyLine({ ...levies, firstAuthorStats: { hIndex: 21, worksCount: 58 } })).toContain('lead author h-index 21');
    expect(whyLine({ ...emptyWork(), title: 't', citedBy: 1 })).toBe('1 citation');
  });

  it('puts the free recent paper above the older paywalled one, and says why', () => {
    const ranked = rankWorks(works, ANY, NOW);
    expect(ranked[0]!.work.title).toBe('Imaginary Levies and the Invented Economy');
    expect(ranked[0]!.parts.free).toBeGreaterThan(0);
    const survey = ranked.find((r) => r.work.doi === '10.5555/zz.2019.777')!;
    expect(survey.parts.free).toBe(0);
    expect(survey.parts.citations).toBeGreaterThan(ranked[0]!.parts.citations);
  });

  it('weights recency by the date filter', () => {
    // A tight window separates newer from older papers more sharply.
    const newer = { ...emptyWork(), title: 'x', date: { year: 2026, month: 11, day: 1 } };
    const older = { ...emptyWork(), title: 'y', date: { year: 2026, month: 2, day: 1 } };
    const gap = (f: SearchFilters): number => {
      const r = rankWorks([newer, older], f, NOW);
      return r.find((x) => x.work.title === 'x')!.parts.recency - r.find((x) => x.work.title === 'y')!.parts.recency;
    };
    expect(gap({ ...ANY, date: '1y' })).toBeGreaterThan(gap(ANY));
    expect(gap(ANY)).toBeGreaterThan(0);
  });

  it('counts an author h-index', () => {
    const levies = works[0]!;
    const plain = rankWorks([levies], ANY, NOW)[0]!.parts.author;
    const withH = rankWorks([{ ...levies, firstAuthorStats: { hIndex: 30, worksCount: 80 } }], ANY, NOW)[0]!.parts.author;
    expect(withH).toBeGreaterThan(plain);
  });
});

describe('filters', () => {
  const works = mergeWorks([withRanks(parseOpenAlexList(OPENALEX_SEARCH), 'openalex'), withRanks(parseCrossrefList(CROSSREF_SEARCH), 'crossref'), withRanks(parseArxivList(ARXIV_SEARCH), 'arxiv')]);
  it('drops papers older than the date preset', () => {
    const titles = applyFilters(works, { ...ANY, date: '3y' }, NOW).map((w) => w.title);
    expect(titles).toContain('Imaginary Levies and the Invented Economy');
    expect(titles).not.toContain('A Paywalled Survey of Make-Believe Markets');
    // Past year: the March 2025 paper is too old by December 2026.
    expect(applyFilters(works, { ...ANY, date: '1y' }, NOW)).toEqual([]);
  });
  it('filters by type and free text', () => {
    expect(applyFilters(works, { ...ANY, type: 'report' }, NOW).map((w) => w.title)).toEqual(['Field Notes on Fake Fiscal Policy: A Working Paper']);
    expect(applyFilters(works, { ...ANY, freeOnly: true }, NOW).map((w) => w.title)).not.toContain('A Paywalled Survey of Make-Believe Markets');
  });
});

describe('query URLs', () => {
  it('never carries a mailto or anything about the user', () => {
    const urls = [
      openAlexSearchUrl('carbon tax', { date: '6m', type: 'article', freeOnly: true }, NOW),
      semanticScholarSearchUrl('carbon tax', { date: '3y', type: 'any', freeOnly: true }, NOW)!,
      crossrefSearchUrl('carbon tax', { date: 'any', type: 'report', freeOnly: false }, NOW)!,
      arxivSearchUrl('carbon tax', ANY)!,
    ];
    for (const u of urls) {
      expect(u).toMatch(/^https:\/\//);
      expect(u).not.toMatch(/mailto|email|api_key/i);
    }
    expect(urls[0]).toContain('from_publication_date%3A2026-06-09');
    expect(urls[0]).toContain('is_oa%3Atrue');
    expect(urls[1]).toContain('publicationDateOrYear=2023-12-09%3A');
    expect(urls[3]).toContain('search_query=all%3Acarbon+AND+all%3Atax');
  });
  it('asks Semantic Scholar and arXiv for a light answer: fewer rows, only the fields read', () => {
    const s2 = new URL(semanticScholarSearchUrl('carbon tax', ANY, NOW)!);
    expect(s2.searchParams.get('limit')).toBe('15');
    const fields = s2.searchParams.get('fields')!.split(',');
    expect(fields).not.toContain('journal');
    expect(fields).not.toContain('url');
    expect(fields).toEqual(expect.arrayContaining(['title', 'authors', 'externalIds', 'openAccessPdf', 'abstract']));
    expect(new URL(arxivSearchUrl('carbon tax', ANY)!).searchParams.get('max_results')).toBe('10');
  });
  it('skips services that cannot answer the filters', () => {
    expect(crossrefSearchUrl('x', { ...ANY, freeOnly: true }, NOW)).toBeNull();
    expect(arxivSearchUrl('x', { ...ANY, type: 'article' })).toBeNull();
    expect(semanticScholarSearchUrl('x', { ...ANY, type: 'report' }, NOW)).toBeNull();
  });
});

describe('library sign-in link', () => {
  it('appends the encoded paper address', () => {
    expect(libraryUrl('https://login.proxy.example.edu/login?url=', 'https://doi.org/10.5555/zz.2019.777')).toBe(
      'https://login.proxy.example.edu/login?url=https%3A%2F%2Fdoi.org%2F10.5555%2Fzz.2019.777',
    );
  });
  it('rejects anything that is not http(s)', () => {
    expect(libraryUrl('javascript:alert(1)//', 'https://doi.org/10.1/x')).toBeNull();
    expect(libraryUrl('file:///C:/x?url=', 'https://doi.org/10.1/x')).toBeNull();
    expect(libraryUrl('https://proxy.example.edu/login?url=', 'javascript:alert(1)')).toBeNull();
    expect(libraryUrl('https://user:pw@proxy.example.edu/?url=', 'https://doi.org/10.1/x')).toBeNull();
    expect(libraryUrl('', 'https://doi.org/10.1/x')).toBeNull();
    expect(libraryUrl('https://proxy example.edu/?url=', 'https://doi.org/10.1/x')).toBeNull();
    expect(sanitizeLibraryPrefix(' ftp://x/ ')).toBe('');
    expect(sanitizeLibraryPrefix(' https://login.proxy.example.edu/login?url= ')).toBe('https://login.proxy.example.edu/login?url=');
  });
});

describe('ask the author', () => {
  it('drafts a polite mailto with no address', () => {
    const survey = parseOpenAlexList(OPENALEX_SEARCH)[1]!;
    const m = askAuthorMailto(survey);
    expect(m.startsWith('mailto:?subject=')).toBe(true);
    const params = new URLSearchParams(m.slice('mailto:?'.length));
    expect(params.get('subject')).toBe('Request for a copy of “A Paywalled Survey of Make-Believe Markets”');
    const body = params.get('body')!;
    expect(body).toContain('Dear Dr. Tumbleweed,');
    expect(body).toContain('https://doi.org/10.5555/zz.2019.777');
    expect(body).toContain('Would you be willing to send me a copy?');
    expect(body).not.toMatch(/@/);
  });
});

describe('cite and card source', () => {
  it('builds cite fields from the metadata', () => {
    const levies = parseOpenAlexList(OPENALEX_SEARCH)[0]!;
    const f = citeFieldsOf(levies);
    expect(f.publication).toBe('Journal of Pretend Economics, vol. 12, no. 3, p. 45–67');
    expect(f.url).toBe('https://doi.org/10.5555/zz.2025.001');
    expect(f.authors[0]).toEqual({ name: 'Wren Quillfeather', qual: 'University of Nowhere' });
  });
  it('sends a DOI, an arXiv copy, or the free copy to Card from URL', () => {
    const [levies, survey] = parseOpenAlexList(OPENALEX_SEARCH);
    expect(cardSource(levies!)).toBe('https://doi.org/10.5555/zz.2025.001');
    expect(cardSource(survey!)).toBe('https://doi.org/10.5555/zz.2019.777');
    const toy = parseArxivList(ARXIV_SEARCH)[0]!;
    expect(cardSource(toy)).toBe('https://arxiv.org/pdf/2402.09999');
    const bare = { ...emptyWork(), title: 'x', free: [{ url: 'https://repo.example.edu/x.pdf', kind: 'openalex-best' as const, via: 'r', pdf: true }] };
    expect(cardSource(bare)).toBe('https://repo.example.edu/x.pdf');
  });
});

describe('rate limits', () => {
  it('spaces requests per service', async () => {
    const clock = fakeClock();
    const lim = new RateLimiter(clock);
    for (let i = 0; i < 3; i++) await lim.turn('arxiv', () => false);
    await lim.turn('openalex', () => false);
    await lim.turn('openalex', () => false);
    expect(clock.slept).toEqual([3100, 3100, 110]);
  });
  it('gives no slot to cancelled searches, so later searches are not pushed back', async () => {
    // A clock whose sleeps resolve only when the test moves time on.
    let t = 0;
    const sleepers: Array<{ at: number; wake: () => void }> = [];
    const clock: Clock = { now: () => t, sleep: (ms) => new Promise<void>((wake) => sleepers.push({ at: t + ms, wake })) };
    const advance = async (ms: number): Promise<void> => {
      t += ms;
      const due = sleepers.filter((x) => x.at <= t);
      sleepers.splice(0, sleepers.length, ...sleepers.filter((x) => x.at > t));
      for (const s of due) s.wake();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    };
    const lim = new RateLimiter(clock);
    expect(await lim.turn('arxiv', () => false)).toBe(true);
    // Three re-searches queue behind it, then are replaced (cancelled).
    let cancelled = false;
    const waiting = Promise.all([lim.turn('arxiv', () => cancelled), lim.turn('arxiv', () => cancelled), lim.turn('arxiv', () => cancelled)]);
    cancelled = true;
    await advance(3100);
    expect(await waiting).toEqual([false, false, false]);
    // The live search goes straight out: no slots were booked for the cancelled ones.
    let fired = false;
    void lim.turn('arxiv', () => false).then((ok) => (fired = ok));
    await advance(0);
    expect(fired).toBe(true);
    expect(sleepers).toHaveLength(0);
  });

  it('does not fire a queued request after cancel', async () => {
    const clock = fakeClock();
    const lim = new RateLimiter(clock);
    await lim.turn('semanticscholar', () => false);
    expect(await lim.turn('semanticscholar', () => true)).toBe(false);
  });
});

function routeFetch(routes: Array<[RegExp, FetchResult]>): { fetch: (u: string) => Promise<FetchResult>; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    fetch: async (u: string) => {
      calls.push(u);
      const hit = routes.find(([re]) => re.test(u));
      return hit ? hit[1] : { ok: false, error: 'no route' };
    },
  };
}

describe('searchAll', () => {
  it('merges every service; a busy one is dropped without a note', async () => {
    const f = routeFetch([
      [/api\.openalex\.org\/works\?/, { ok: true, kind: 'json', text: OPENALEX_SEARCH }],
      [/semanticscholar/, { ok: false, status: 429, error: 'The site answered 429' }],
      [/crossref/, { ok: true, kind: 'json', text: CROSSREF_SEARCH }],
      [/arxiv/, { ok: true, kind: 'xml', text: ARXIV_SEARCH }],
    ]);
    const partials: number[] = [];
    // Papers only here; the policy sources have their own tests (research-policy.test.ts).
    const groups = { thinktanks: false, government: false };
    const out = await searchAll('imaginary levies', ANY, { fetch: f.fetch, limiter: new RateLimiter(fakeClock()), now: NOW, groups }, newHandle(), (o) => partials.push(o.results.length));
    expect(out.status).toEqual({
      openalex: 'ok',
      semanticscholar: 'busy',
      crossref: 'ok',
      arxiv: 'ok',
      rand: 'skipped',
      chathamhouse: 'skipped',
      atlanticcouncil: 'skipped',
      niskanen: 'skipped',
      fedregister: 'skipped',
      osti: 'skipped',
    });
    expect(out.notes).toEqual([]);
    expect(out.results.length).toBe(5);
    expect(partials).toHaveLength(4);
    expect(f.calls.every((u) => !/mailto/i.test(u))).toBe(true);
  });

  it('leaves Semantic Scholar alone for about two minutes after a 429, quietly', async () => {
    const clock = fakeClock();
    const limiter = new RateLimiter(clock);
    const f = routeFetch([
      [/api\.openalex\.org\/works\?/, { ok: true, kind: 'json', text: OPENALEX_SEARCH }],
      [/semanticscholar/, { ok: false, status: 429, error: 'The site answered 429' }],
      [/crossref/, { ok: true, kind: 'json', text: CROSSREF_SEARCH }],
      [/arxiv/, { ok: true, kind: 'xml', text: ARXIV_SEARCH }],
    ]);
    const groups = { thinktanks: false, government: false };
    const run = () => searchAll('imaginary levies', ANY, { fetch: f.fetch, limiter, now: NOW, groups }, newHandle());
    await run();
    const s2Calls = (): number => f.calls.filter((u) => /semanticscholar/.test(u)).length;
    expect(s2Calls()).toBe(1);
    clock.t += 60_000;
    const second = await run();
    expect(s2Calls()).toBe(1); // still resting
    expect(second.status.semanticscholar).toBe('skipped');
    expect(second.notes).toEqual([]);
    clock.t += S2_REST_MS;
    await run();
    expect(s2Calls()).toBe(2); // asked again after the rest
  });

  it('one line, only when every source asked failed', async () => {
    const f = routeFetch([[/./, { ok: false, error: 'The site took too long to answer.' }]]);
    const groups = { thinktanks: false, government: false };
    const notes: string[][] = [];
    const out = await searchAll('x', ANY, { fetch: f.fetch, limiter: new RateLimiter(fakeClock()), now: NOW, groups }, newHandle(), (o) => notes.push(o.notes));
    expect(out.notes).toEqual([ALL_SOURCES_DOWN]);
    expect(ALL_SOURCES_DOWN).toBe('Search sources didn’t answer. Try again.');
    // Partial answers while some sources were still out never carried it.
    expect(notes.slice(0, -1).every((n) => n.length === 0)).toBe(true);
  });

  it('arXiv gets a longer timeout but never holds the core answer', async () => {
    vi.useFakeTimers();
    try {
      let arxivAsked = false;
      const fetch = async (u: string): Promise<FetchResult> => {
        if (/arxiv/.test(u)) {
          arxivAsked = true;
          return new Promise<FetchResult>(() => {}); // never answers
        }
        if (/openalex/.test(u)) return { ok: true, kind: 'json', text: OPENALEX_SEARCH };
        if (/crossref/.test(u)) return { ok: true, kind: 'json', text: CROSSREF_SEARCH };
        return { ok: true, kind: 'json', text: SEMANTIC_SCHOLAR_SEARCH };
      };
      const groups = { thinktanks: false, government: false };
      let core: SearchOutcome | null = null;
      const done = searchAll('x', ANY, { fetch, limiter: new RateLimiter(fakeClock()), now: NOW, groups }, newHandle(), undefined, (o) => (core = o));
      await vi.advanceTimersByTimeAsync(CORE_GRACE_MS + 50);
      expect(arxivAsked).toBe(true);
      expect(core).not.toBeNull();
      expect(core!.status.arxiv).toBeUndefined();
      expect(core!.notes).toEqual([]);
      // Still out at 11 s; given up at ARXIV_TIMEOUT_MS, quietly.
      await vi.advanceTimersByTimeAsync(ARXIV_TIMEOUT_MS);
      const out = await done;
      expect(out.status.arxiv).toBe('failed');
      expect(out.notes).toEqual([]);
      expect(out.results.length).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('throws Cancelled when a newer search replaces it', async () => {
    const f = routeFetch([[/./, { ok: true, kind: 'json', text: '{}' }]]);
    const h = newHandle();
    const p = searchAll('x', ANY, { fetch: f.fetch, limiter: new RateLimiter(fakeClock()), now: NOW }, h);
    h.cancel();
    await expect(p).rejects.toBeInstanceOf(Cancelled);
  });

  it('adds lead author h-index and re-ranks', async () => {
    const f = routeFetch([
      [/openalex\.org\/authors/, { ok: true, kind: 'json', text: OPENALEX_AUTHORS }],
      [/api\.openalex\.org\/works\?/, { ok: true, kind: 'json', text: OPENALEX_SEARCH }],
    ]);
    const deps = { fetch: f.fetch, limiter: new RateLimiter(fakeClock()), now: NOW };
    const out = await searchAll('x', { ...ANY, freeOnly: true, type: 'article' }, deps, newHandle());
    const ranked = await addAuthorStats(out.results, ANY, deps, newHandle());
    expect(ranked[0]!.work.firstAuthorStats).toEqual({ hIndex: 21, worksCount: 58 });
    expect(ranked[0]!.why).toContain('lead author h-index 21');
  });
});

describe('follow citations', () => {
  it('lists references through OpenAlex', async () => {
    const f = routeFetch([
      [/works\/W1000000001\?select=id%2Creferenced_works|works\/W1000000001\?select=id,referenced_works/, { ok: true, kind: 'json', text: OPENALEX_REFERENCES }],
      [/filter=openalex%3AW1000000002%7CW1000000003/, { ok: true, kind: 'json', text: OPENALEX_SEARCH }],
    ]);
    const levies = parseOpenAlexList(OPENALEX_SEARCH)[0]!;
    const out = await follow(levies, 'references', { fetch: f.fetch, limiter: new RateLimiter(fakeClock()), now: NOW }, newHandle());
    expect(out).toHaveLength(2);
    expect(f.calls).toHaveLength(2);
  });

  it('lists citing papers, looking the id up by DOI when needed', async () => {
    const f = routeFetch([
      [/works\/doi:10\.5555\/zz\.2019\.777/, { ok: true, kind: 'json', text: '{"id":"https://openalex.org/W1000000002"}' }],
      [/filter=cites%3AW1000000002/, { ok: true, kind: 'json', text: OPENALEX_SEARCH }],
    ]);
    const survey = { ...parseCrossrefList(CROSSREF_SEARCH)[0]! };
    const out = await follow(survey, 'citedBy', { fetch: f.fetch, limiter: new RateLimiter(fakeClock()), now: NOW }, newHandle());
    expect(out.map((r) => r.work.title)).toContain('Imaginary Levies and the Invented Economy');
  });
});

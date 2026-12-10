// @vitest-environment jsdom
/**
 * Research panel, policy sources: parsing invented answers shaped like
 * each endpoint (RAND / Chatham House via Crossref prefixes, WordPress
 * search at the Atlantic Council and Niskanen Center, the Federal
 * Register, OSTI), the search addresses, hostile answers, and how a slow
 * or failing source leaves the others alone.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CORE_GRACE_MS,
  CROSSREF_TIMEOUT_MS,
  RateLimiter,
  cardSource,
  citeFieldsOf,
  emptyWork,
  mergeWorks,
  newHandle,
  parseCrossrefList,
  WEIGHTS,
  rankWorks,
  scoreWork,
  searchAll,
  whyLine,
  type Clock,
  type ResearchWork,
  type SearchFilters,
  type SearchOutcome,
} from '../../src/editor/research/research-api.js';
import {
  POLICY_TIMEOUT_MS,
  crossrefPrefixUrl,
  fedRegisterUrl,
  ostiUrl,
  parseCrossrefPrefix,
  parseFedRegister,
  parseOsti,
  parseWordpress,
  policyUrl,
  shortOrg,
  wordpressUrl,
} from '../../src/editor/research/policy-sources.js';
import type { FetchResult } from '../../src/editor/card-resolve.js';
import { CHATHAM_PREFIX, FED_REGISTER, OSTI_RECORDS, RAND_PREFIX, WP_ATLANTIC, WP_NISKANEN } from './research-policy-fixtures.js';

const NOW = new Date('2026-12-09T12:00:00Z');
const ANY: SearchFilters = { date: 'any', type: 'any', freeOnly: false };

const fakeClock = (): Clock => {
  let t = 1_000_000;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
  };
};

afterEach(() => {
  vi.useRealTimers();
});

describe('parsing each policy source', () => {
  it('RAND: keeps only RAND DOIs, labels them, marks them free, keeps a press book apart', () => {
    const ws = parseCrossrefPrefix('rand', RAND_PREFIX);
    expect(ws.map((w) => w.doi)).toEqual(['10.7249/rra9999-1', '10.7249/cbz1234']);
    const [report, book] = ws as [(typeof ws)[0], (typeof ws)[0]];
    expect(report.group).toBe('thinktanks');
    expect(report.kindLabel).toBe('RAND report');
    expect(report.type).toBe('report');
    expect(report.venue).toBe('RAND Corporation');
    expect(report.free[0]).toMatchObject({ url: 'https://doi.org/10.7249/rra9999-1', kind: 'source-site', via: 'RAND' });
    expect(book.venue).toBe('Oxford University Press');
    expect(book.free).toEqual([]);
    expect(cardSource(report)).toBe('https://doi.org/10.7249/rra9999-1');
  });

  it('RAND: the cite builder gets authors, date, title and the think tank as publication', () => {
    const c = citeFieldsOf(parseCrossrefPrefix('rand', RAND_PREFIX)[0]!);
    expect(c.authors.map((a) => a.name)).toEqual(['Marlo Fenwhistle', 'Tibby Quorne']);
    expect(c.date).toEqual({ year: 2024, month: 5, day: null });
    expect(c.title).toBe('Pretend Deterrence in an Imaginary Strait');
    expect(c.publication).toBe('RAND Corporation');
    expect(c.url).toBe('https://doi.org/10.7249/rra9999-1');
  });

  it('Chatham House: its DOI prefix, cited as Chatham House', () => {
    const [w] = parseCrossrefPrefix('chathamhouse', CHATHAM_PREFIX);
    expect(w!.kindLabel).toBe('Chatham House paper');
    expect(citeFieldsOf(w!).publication).toBe('Chatham House');
    expect(w!.date).toEqual({ year: 2023, month: 3, day: 6 });
  });

  it('WordPress (Atlantic Council): title tags dropped, staff notes and other hosts skipped', () => {
    const ws = parseWordpress('atlanticcouncil', WP_ATLANTIC);
    expect(ws).toHaveLength(1);
    const w = ws[0]!;
    expect(w.title).toBe('Imaginary alliance burden‑sharing is overdue');
    expect(w.title).not.toMatch(/[<>]/);
    expect(w.abstract).toBe('An invented argument about pretend allies and the money they do not spend…');
    expect(w.date).toEqual({ year: 2025, month: 2, day: 11 });
    expect(w.kindLabel).toBe('Atlantic Council analysis');
    expect(w.free[0]!.url).toBe(w.landingUrl);
    // No DOI: Card from URL gets the page itself (its byline and date fill the cite).
    expect(cardSource(w)).toBe('https://www.atlanticcouncil.org/blogs/new-atlanticist/imaginary-alliance-burden-sharing/');
    const c = citeFieldsOf(w);
    expect(c.publication).toBe('Atlantic Council');
    expect(c.title).toBe(w.title);
  });

  it('WordPress (Niskanen Center): entities decoded', () => {
    const [w] = parseWordpress('niskanen', WP_NISKANEN);
    expect(w!.title).toBe('A pretend carbon levy for Nowhere’s budget');
    expect(citeFieldsOf(w!).publication).toBe('Niskanen Center');
  });

  it('Federal Register: agency as author, kind from the document type, PDF from GovInfo only', () => {
    const ws = parseFedRegister(FED_REGISTER);
    expect(ws).toHaveLength(1);
    const w = ws[0]!;
    expect(w.group).toBe('government');
    expect(w.kindLabel).toBe('Federal Register notice');
    expect(w.authors.map((a) => a.name)).toEqual(['Commission of Make-Believe']);
    expect(w.free.map((f) => f.url)).toEqual([w.landingUrl, 'https://www.govinfo.gov/content/pkg/FR-2025-06-04/pdf/2025-99999.pdf']);
    expect(cardSource(w)).toBe(w.landingUrl);
    const c = citeFieldsOf(w);
    expect(c.publication).toBe('Federal Register');
    expect(c.date).toEqual({ year: 2025, month: 6, day: 4 });
  });

  it('OSTI: authors flipped with their lab, the lab as publication, the full-text PDF', () => {
    const ws = parseOsti(OSTI_RECORDS);
    expect(ws).toHaveLength(1);
    const w = ws[0]!;
    expect(w.authors).toEqual([
      { name: 'Ada Mae Quillon', institution: 'Nowhere National Laboratory', openalexId: '' },
      { name: 'Tovin Brask', institution: 'Nowhere National Laboratory', openalexId: '' },
    ]);
    expect(w.doi).toBe('10.2172/9999999');
    expect(w.kindLabel).toBe('DOE technical report');
    expect(w.free[0]).toMatchObject({ url: 'https://www.osti.gov/servlets/purl/9999999', pdf: true, via: 'OSTI' });
    expect(citeFieldsOf(w).publication).toBe('Nowhere National Laboratory');
    expect(whyLine(w)).toContain('free PDF');
    expect(whyLine(w)).not.toContain('citations');
    expect(shortOrg('Big Lab (BL), Town, ST (United States)')).toBe('Big Lab');
  });

  it('a RAND report Crossref also lists becomes one result, labelled RAND', () => {
    const general = parseCrossrefList(RAND_PREFIX).filter((w) => w.doi === '10.7249/rra9999-1');
    expect(general[0]!.group).toBe('papers');
    const merged = mergeWorks([general, parseCrossrefPrefix('rand', RAND_PREFIX)]);
    const hits = merged.filter((w) => w.doi === '10.7249/rra9999-1');
    expect(hits).toHaveLength(1);
    expect(hits[0]!.group).toBe('thinktanks');
    expect(hits[0]!.kindLabel).toBe('RAND report');
  });
});

describe('hostile answers', () => {
  const parsers = [
    (t: string) => parseCrossrefPrefix('rand', t),
    (t: string) => parseWordpress('atlanticcouncil', t),
    (t: string) => parseFedRegister(t),
    (t: string) => parseOsti(t),
  ];

  it('malformed JSON, wrong shapes and empty answers give no results', () => {
    for (const p of parsers) {
      for (const t of ['', 'not json', '{"message":', 'null', '42', '"x"', '{"results":"nope"}', '[1,2,3]', '{"message":{"items":{}}}']) {
        expect(p(t)).toEqual([]);
      }
    }
  });

  it('an answer over the size cap is not read', () => {
    const huge = JSON.stringify(new Array(200_000).fill({ link: 'https://www.atlanticcouncil.org/x/', title: { rendered: 'x'.repeat(10) } }));
    expect(huge.length).toBeGreaterThan(3_000_000);
    expect(parseWordpress('atlanticcouncil', huge)).toEqual([]);
  });

  it('long lists and long fields are cut', () => {
    const many = JSON.stringify(
      Array.from({ length: 200 }, (_, i) => ({ link: `https://www.niskanencenter.org/p${i}/`, title: { rendered: `T${i} ${'word '.repeat(400)}` }, excerpt: { rendered: 'e'.repeat(5000) } })),
    );
    expect(many.length).toBeLessThan(3_000_000);
    const ws = parseWordpress('niskanen', many);
    expect(ws.length).toBeLessThanOrEqual(50);
    for (const w of ws) {
      expect(w.title.length).toBeLessThanOrEqual(600);
      expect(w.abstract.length).toBeLessThanOrEqual(1500);
    }
  });

  it('script and data links are never kept', () => {
    const t = JSON.stringify({
      results: [{ title: 'X', html_url: 'javascript:alert(1)', type: 'Rule' }, { title: 'Y', html_url: 'data:text/html,hi', type: 'Rule' }],
    });
    expect(parseFedRegister(t)).toEqual([]);
    const o = JSON.stringify([{ title: 'Z', links: [{ rel: 'citation', href: 'javascript:alert(1)' }] }]);
    expect(parseOsti(o)).toEqual([]);
  });
});

describe('search addresses', () => {
  it('carry the query, a row cap and the date floor; nothing about the user', () => {
    const f: SearchFilters = { date: '1y', type: 'any', freeOnly: false };
    const urls = [
      crossrefPrefixUrl('rand', 'pretend deterrence', f, NOW),
      crossrefPrefixUrl('chathamhouse', 'pretend deterrence', f, NOW),
      wordpressUrl('atlanticcouncil', 'pretend deterrence', f, NOW),
      wordpressUrl('niskanen', 'pretend deterrence', f, NOW),
      fedRegisterUrl('pretend deterrence', f, NOW),
      ostiUrl('pretend deterrence', f, NOW),
    ];
    expect(urls[0]).toMatch(/^https:\/\/api\.crossref\.org\/prefixes\/10\.7249\/works\?/);
    expect(urls[0]).toContain('from-pub-date%3A2025-12-09');
    expect(urls[1]).toContain('/prefixes/10.55317/works');
    expect(urls[2]).toMatch(/^https:\/\/www\.atlanticcouncil\.org\/wp-json\/wp\/v2\/posts\?search=pretend\+deterrence&orderby=relevance&per_page=15/);
    expect(urls[2]).toContain('after=2025-12-09T12%3A00%3A00');
    expect(urls[4]).toContain('conditions%5Bpublication_date%5D%5Bgte%5D=2025-12-09');
    expect(urls[5]).toContain('publication_date_start=12%2F09%2F2025');
    expect(urls[5]).toContain('product_type=Technical+Report');
    for (const u of urls) expect(u).not.toMatch(/mailto|email|api_key|apikey/i);
  });

  it('only "any type" and "Report" ask the policy sources', () => {
    expect(policyUrl('rand', 'x', { ...ANY, type: 'article' }, NOW)).toBeNull();
    expect(policyUrl('osti', 'x', { ...ANY, type: 'preprint' }, NOW)).toBeNull();
    expect(policyUrl('fedregister', 'x', { ...ANY, type: 'report' }, NOW)).not.toBeNull();
  });
});

function routes(table: Array<[RegExp, (() => Promise<FetchResult>) | FetchResult]>): { fetch: (u: string) => Promise<FetchResult>; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    fetch: (u: string) => {
      calls.push(u);
      const hit = table.find(([re]) => re.test(u));
      if (!hit) return Promise.resolve({ ok: false, error: 'no route' });
      return typeof hit[1] === 'function' ? hit[1]() : Promise.resolve(hit[1]);
    },
  };
}

const POLICY_ROUTES: Array<[RegExp, FetchResult]> = [
  [/prefixes\/10\.7249\//, { ok: true, kind: 'json', text: RAND_PREFIX }],
  [/prefixes\/10\.55317\//, { ok: true, kind: 'json', text: CHATHAM_PREFIX }],
  [/atlanticcouncil\.org\/wp-json/, { ok: true, kind: 'json', text: WP_ATLANTIC }],
  [/niskanencenter\.org\/wp-json/, { ok: true, kind: 'json', text: WP_NISKANEN }],
  [/federalregister\.gov\/api/, { ok: true, kind: 'json', text: FED_REGISTER }],
  [/osti\.gov\/api/, { ok: true, kind: 'json', text: OSTI_RECORDS }],
];

describe('ranking policy results against papers', () => {
  const paper = (rank: number, citedBy: number): ResearchWork => ({
    ...emptyWork(),
    title: 'An Invented Study of Pretend Deterrence',
    doi: '10.5555/pretend.1',
    type: 'article',
    venue: 'Journal of Imaginary Studies',
    venueKind: 'journal',
    citedBy,
    date: { year: 2020, month: 6, day: null },
    ranks: { openalex: rank },
  });
  const policy = (rank: number): ResearchWork => ({
    ...emptyWork(),
    title: 'A Short Invented Post on Pretend Deterrence',
    type: 'report',
    group: 'thinktanks',
    kindLabel: 'Atlantic Council analysis',
    venue: 'Atlantic Council',
    venueKind: 'policy',
    landingUrl: 'https://www.atlanticcouncil.org/blogs/pretend-post/',
    free: [{ url: 'https://www.atlanticcouncil.org/blogs/pretend-post/', kind: 'source-site', via: 'Atlantic Council', pdf: false }],
    date: { year: 2026, month: 10, day: 1 },
    ranks: { atlanticcouncil: rank },
  });

  it('a strong, well-cited paywalled paper beats a weak policy hit that is free on its own site', () => {
    const ranked = rankWorks([policy(6), paper(2, 120)], ANY, NOW);
    expect(ranked[0]!.work.venueKind).toBe('journal');
    expect(ranked[1]!.parts.free).toBeLessThan(3);
    // With the old weights (full free bonus, policy venue 1.4) the weak post came first.
    const old = { ...WEIGHTS, sourceSiteFree: 1, venue: { ...WEIGHTS.venue, policy: 1.4 } };
    expect(scoreWork(policy(6), ANY, NOW, old).score).toBeGreaterThan(scoreWork(paper(2, 120), ANY, NOW, old).score);
  });

  it('a top policy hit still beats a weak paper', () => {
    const ranked = rankWorks([paper(10, 5), policy(0)], ANY, NOW);
    expect(ranked[0]!.work.venueKind).toBe('policy');
  });

  it('a paper with a repository copy keeps the full free bonus', () => {
    const w: ResearchWork = { ...paper(2, 0), free: [{ url: 'https://repo.example/x.pdf', kind: 'openalex-oa-url', via: 'Example Repository', pdf: true }] };
    expect(rankWorks([w], ANY, NOW)[0]!.parts.free).toBe(3);
  });
});

describe('searchAll with the policy sources', () => {
  it('asks each policy source once, labels every result, and ranks them with the papers', async () => {
    const f = routes(POLICY_ROUTES);
    const out = await searchAll('pretend', ANY, { fetch: f.fetch, limiter: new RateLimiter(fakeClock()), now: NOW, groups: { papers: false } }, newHandle());
    for (const re of POLICY_ROUTES.map((r) => r[0])) expect(f.calls.filter((u) => re.test(u))).toHaveLength(1);
    expect(f.calls.some((u) => /openalex|semanticscholar|arxiv|api\.crossref\.org\/works/.test(u))).toBe(false);
    expect(out.status.openalex).toBe('skipped');
    expect(out.status.rand).toBe('ok');
    const labels = out.results.map((r) => r.work.kindLabel);
    expect(labels).toEqual(expect.arrayContaining(['RAND report', 'Chatham House paper', 'Atlantic Council analysis', 'Niskanen Center analysis', 'Federal Register notice', 'DOE technical report']));
    expect(out.results.every((r) => r.work.group !== 'papers')).toBe(true);
    expect(out.notes).toEqual([]);
  });

  it('a source that never answers is dropped after the time limit; the rest still show', async () => {
    vi.useFakeTimers();
    const f = routes([[/niskanencenter/, () => new Promise<FetchResult>(() => {})], ...POLICY_ROUTES]);
    const partials: number[] = [];
    const p = searchAll('pretend', ANY, { fetch: f.fetch, limiter: new RateLimiter(fakeClock()), now: NOW, groups: { papers: false } }, newHandle(), (o) => partials.push(o.results.length));
    await vi.advanceTimersByTimeAsync(POLICY_TIMEOUT_MS + 10);
    const out = await p;
    expect(out.status.niskanen).toBe('failed');
    expect(out.notes).toEqual(['Niskanen Center did not answer, showing other sources.']);
    expect(out.results.some((r) => r.work.kindLabel === 'RAND report')).toBe(true);
    expect(out.results.some((r) => r.work.kindLabel === 'Niskanen Center analysis')).toBe(false);
    expect(partials.length).toBe(6);
  });

  it('failures, thrown errors and garbage from some sources never break the others', async () => {
    const f = routes([
      [/prefixes\/10\.7249\//, () => Promise.reject(new Error('socket hang up'))],
      [/atlanticcouncil/, { ok: false, status: 503, error: 'The site answered 503' }],
      [/federalregister/, { ok: true, kind: 'json', text: '{"results": [ {"title": ' }],
      [/osti/, { ok: true, kind: 'json', text: '<html>not json</html>' }],
      ...POLICY_ROUTES,
    ]);
    const out = await searchAll('pretend', ANY, { fetch: f.fetch, limiter: new RateLimiter(fakeClock()), now: NOW, groups: { papers: false } }, newHandle());
    expect(out.status.rand).toBe('failed');
    expect(out.status.atlanticcouncil).toBe('busy');
    expect(out.status.fedregister).toBe('ok');
    expect(out.notes).toEqual(['RAND, Atlantic Council did not answer, showing other sources.']);
    expect(out.results.map((r) => r.work.kindLabel).sort()).toEqual(['Chatham House paper', 'Niskanen Center analysis']);
  });

  it('Crossref is asked one request at a time (its public pool allows one)', async () => {
    let inFlight = 0;
    let most = 0;
    const slow = (text: string) => async (): Promise<FetchResult> => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return { ok: true, kind: 'json', text };
    };
    const f = routes([
      [/prefixes\/10\.7249\//, slow(RAND_PREFIX)],
      [/prefixes\/10\.55317\//, slow(CHATHAM_PREFIX)],
      [/api\.crossref\.org\/works/, slow('{"message":{"items":[]}}')],
    ]);
    const out = await searchAll('pretend', ANY, { fetch: f.fetch, limiter: new RateLimiter(fakeClock()), now: NOW, groups: { thinktanks: true, papers: true, government: false } }, newHandle());
    expect(f.calls.filter((u) => /crossref/.test(u))).toHaveLength(3);
    expect(most).toBe(1);
    expect(out.status.rand).toBe('ok');
    expect(out.status.chathamhouse).toBe('ok');
  });

  it('the time limit runs from when a request goes out, not while it waits its turn', async () => {
    vi.useFakeTimers();
    // The paper Crossref search takes 6 s; RAND and Chatham House queue behind it and still answer.
    const slowCrossref = (): Promise<FetchResult> => new Promise((r) => setTimeout(() => r({ ok: true, kind: 'json', text: '{"message":{"items":[]}}' }), 6000));
    const f = routes([[/api\.crossref\.org\/works/, slowCrossref], ...POLICY_ROUTES]);
    const p = searchAll('pretend', ANY, { fetch: f.fetch, limiter: new RateLimiter(fakeClock()), now: NOW, groups: { government: false } }, newHandle());
    await vi.advanceTimersByTimeAsync(7000);
    const out = await p;
    expect(out.status.rand).toBe('ok');
    expect(out.status.chathamhouse).toBe('ok');
  });

  it('a pooled request that times out gives the pool to the next one at its time limit', async () => {
    vi.useFakeTimers();
    const sentAt: Record<string, number> = {};
    const start = Date.now();
    const tracked = (name: string, ms: number, text: string) => (): Promise<FetchResult> => {
      sentAt[name] = Date.now() - start;
      return new Promise((r) => setTimeout(() => r({ ok: true, kind: 'json', text }), ms));
    };
    // RAND answers after 30 s (far past its 8 s limit); Chatham House goes out at RAND's limit, not after 30 s.
    const f = routes([
      [/prefixes\/10\.7249\//, tracked('rand', 30_000, RAND_PREFIX)],
      [/prefixes\/10\.55317\//, tracked('chatham', 10, CHATHAM_PREFIX)],
      ...POLICY_ROUTES,
    ]);
    const p = searchAll('pretend', ANY, { fetch: f.fetch, limiter: new RateLimiter(fakeClock()), now: NOW, groups: { papers: false, government: false } }, newHandle());
    await vi.advanceTimersByTimeAsync(POLICY_TIMEOUT_MS + 100);
    expect(sentAt['chatham']).toBeGreaterThanOrEqual(POLICY_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(30_000);
    const out = await p;
    expect(out.status.rand).toBe('failed');
    expect(out.status.chathamhouse).toBe('ok');
    expect(out.notes).toEqual(['RAND did not answer, showing other sources.']);
  });

  it('a slow Crossref paper search has its own limit, frees RAND and Chatham House, and the note names Crossref', async () => {
    vi.useFakeTimers();
    const f = routes([
      [/api\.crossref\.org\/works/, () => new Promise<FetchResult>(() => {})],
      [/openalex|semanticscholar|arxiv/, { ok: true, kind: 'json', text: '{}' }],
      ...POLICY_ROUTES,
    ]);
    const p = searchAll('pretend', ANY, { fetch: f.fetch, limiter: new RateLimiter(fakeClock()), now: NOW, groups: { government: false } }, newHandle());
    await vi.advanceTimersByTimeAsync(CROSSREF_TIMEOUT_MS + POLICY_TIMEOUT_MS);
    const out = await p;
    expect(out.status.crossref).toBe('failed');
    expect(out.status.rand).toBe('ok');
    expect(out.status.chathamhouse).toBe('ok');
    expect(out.notes).toEqual(['Crossref did not answer in time, showing other sources.']);
  });

  it('the core answer comes once the papers and quick sources are in; a slow source only arrives later', async () => {
    vi.useFakeTimers();
    let answerNiskanen: (r: FetchResult) => void = () => {};
    const f = routes([
      [/niskanencenter/, () => new Promise<FetchResult>((r) => (answerNiskanen = r))],
      [/openalex|semanticscholar|arxiv|api\.crossref\.org\/works/, { ok: true, kind: 'json', text: '{}' }],
      ...POLICY_ROUTES,
    ]);
    const cores: SearchOutcome[] = [];
    let settled = false;
    const p = searchAll('pretend', ANY, { fetch: f.fetch, limiter: new RateLimiter(fakeClock()), now: NOW }, newHandle(), undefined, (o) => cores.push(o)).then((o) => {
      settled = true;
      return o;
    });
    await vi.advanceTimersByTimeAsync(CORE_GRACE_MS + 50);
    expect(cores).toHaveLength(1);
    expect(settled).toBe(false);
    expect(cores[0]!.status.niskanen).toBeUndefined();
    expect(cores[0]!.results.some((r) => r.work.kindLabel === 'RAND report')).toBe(true);
    expect(cores[0]!.results.some((r) => r.work.kindLabel === 'Niskanen Center analysis')).toBe(false);
    answerNiskanen({ ok: true, kind: 'json', text: WP_NISKANEN });
    const out = await p;
    expect(cores).toHaveLength(1);
    expect(out.status.niskanen).toBe('ok');
    expect(out.results.some((r) => r.work.kindLabel === 'Niskanen Center analysis')).toBe(true);
  });

  it('with every source quick, the core answer is the whole answer', async () => {
    const f = routes(POLICY_ROUTES);
    const cores: SearchOutcome[] = [];
    const out = await searchAll('pretend', ANY, { fetch: f.fetch, limiter: new RateLimiter(fakeClock()), now: NOW, groups: { papers: false } }, newHandle(), undefined, (o) => cores.push(o));
    expect(cores).toHaveLength(1);
    expect(cores[0]!.results.length).toBe(out.results.length);
  });

  it('a group turned off in Settings is not asked', async () => {
    const f = routes(POLICY_ROUTES);
    const out = await searchAll('pretend', ANY, { fetch: f.fetch, limiter: new RateLimiter(fakeClock()), now: NOW, groups: { papers: false, government: false } }, newHandle());
    expect(f.calls.some((u) => /federalregister|osti/.test(u))).toBe(false);
    expect(out.status.fedregister).toBe('skipped');
    expect(out.results.every((r) => r.work.group === 'thinktanks')).toBe(true);
  });
});

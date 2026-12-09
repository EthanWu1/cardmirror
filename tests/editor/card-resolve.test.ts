// @vitest-environment jsdom
/** Card from URL: resolving DOIs, paper ids, scholarly URLs, titles and PDFs against recorded answers. No live network. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ABSTRACT_NOTE, ResolveError, looksLikeFullText, resolvePdfBytes, resolveSource, type FetchResult, type Fetcher } from '../../src/editor/card-resolve.js';
import type { PdfExtract } from '../../src/editor/pdf-text.js';
import { identifySource } from '../../src/editor/source-id.js';
import { fetchArticle, type TransportFn } from '../../apps/desktop/src/article-fetch.js';

const fx = (name: string): string => readFileSync(resolve(__dirname, 'fixtures/scholarly', name), 'utf8');
const now = new Date(2026, 11, 8);

const json = (text: string): FetchResult => ({ ok: true, kind: 'json', text });
const xml = (text: string): FetchResult => ({ ok: true, kind: 'xml', text });
const html = (body: string, finalUrl: string): FetchResult => ({ ok: true, kind: 'html', html: body, finalUrl });
const pdf = (tag: string, finalUrl: string): FetchResult => ({ ok: true, kind: 'pdf', bytes: new TextEncoder().encode(`%PDF-${tag}`), finalUrl });

const DOI = '10.1234/jss.2021.0042';
const CR = `https://api.crossref.org/works/${DOI}`;
const OA = `https://api.openalex.org/works/https://doi.org/${DOI}`;
const S2 = `https://api.semanticscholar.org/graph/v1/paper/DOI:${DOI}?fields=title,authors,year,venue,publicationDate,externalIds,openAccessPdf,abstract`;
const LANDING = `https://doi.org/${DOI}`;
const PUB_PDF = `https://publisher.example/doi/pdf/${DOI}`;

/** A fetcher that answers from a table and records every request (URL + mode). */
function fakeFetch(table: Record<string, FetchResult>): Fetcher & { calls: Array<[string, string]> } {
  const calls: Array<[string, string]> = [];
  const f = (async (url: string, mode: 'page' | 'api' = 'page') => {
    calls.push([url, mode]);
    return table[url] ?? { ok: false, status: 404, error: 'The site answered 404.' };
  }) as Fetcher & { calls: Array<[string, string]> };
  f.calls = calls;
  return f;
}

/** PDF text keyed by the fake bytes' tag. */
const pdfText = async (bytes: Uint8Array): Promise<PdfExtract> => {
  const tag = new TextDecoder().decode(bytes).replace('%PDF-', '');
  const paragraphs = [`Title of ${tag}`, `First body paragraph of the ${tag} copy, long enough to read as prose for a card.`, 'Second body paragraph continues the argument at length.'];
  return { paragraphs, unchecked: [], info: { title: '', author: '' }, headText: tag === 'withdoi' ? `Journal of Strategic Studies doi:${DOI} 2021` : '', pages: 3 };
};

const fullTextPage = (n: number): string =>
  `<html><head><meta name="citation_doi" content="${DOI}"><meta name="citation_title" content="Nuclear Deterrence and Crisis Stability"></head><body><article>${Array.from(
    { length: n },
    (_v, i) => `<p>Full text paragraph ${i + 1} explains in considerable detail how deterrence held during the crisis, with sources, numbers and argument that runs on for a while. It then adds a second sentence so the paragraph has the length of real academic prose.</p>`,
  ).join('')}</article></body></html>`;

afterEach(() => vi.restoreAllMocks());

describe('DOI, paywalled', () => {
  it('fills the cite from Crossref + OpenAlex and falls back to the abstract with the note', async () => {
    const fetch = fakeFetch({
      [CR]: json(fx('crossref-work.json')),
      [OA]: json(fx('openalex-paywalled.json')),
      [LANDING]: html(fx('publisher-paywalled.html'), `https://publisher.example/doi/${DOI}`),
      [PUB_PDF]: html('<html><body>Log in to download</body></html>', 'https://publisher.example/login'),
    });
    const progress: string[] = [];
    const r = (await resolveSource(identifySource(`doi:${DOI}`), { fetch, pdfText, now, progress: (m) => progress.push(m) }))!;
    expect(r.article.meta).toEqual({
      authors: [
        { name: 'Ann Smith', qual: 'Professor of Political Science, Yale University' },
        { name: 'Bo Jones', qual: 'University of Oxford' },
      ],
      date: { year: 2021, month: 3, day: 5 },
      title: 'Nuclear Deterrence and Crisis Stability: Evidence from Fifty Years of Standoffs',
      publication: 'Journal of Strategic Studies',
      url: `https://doi.org/${DOI}`,
    });
    expect(r.origin).toEqual({ kind: 'abstract', label: 'Abstract only', note: ABSTRACT_NOTE });
    expect(ABSTRACT_NOTE).toBe('Only the abstract is free; paste the full text to cut more.');
    expect(r.article.paragraphs[0]).toMatch(/deterrence held in every case/);
    // APIs in api mode, pages in page mode; the publisher's own PDF link was tried, then Semantic Scholar.
    expect(fetch.calls).toContainEqual([CR, 'api']);
    expect(fetch.calls).toContainEqual([OA, 'api']);
    expect(fetch.calls).toContainEqual([LANDING, 'page']);
    expect(fetch.calls).toContainEqual([PUB_PDF, 'page']);
    expect(fetch.calls).toContainEqual([S2, 'api']);
    expect(progress[0]).toMatch(/Looking up the citation/);
  });

  it('a publisher URL with the DOI in it: the page is read first, the cite still comes from the registries', async () => {
    const pageUrl = `https://publisher.example/doi/full/${DOI}`;
    const fetch = fakeFetch({ [pageUrl]: html(fx('publisher-paywalled.html'), pageUrl), [CR]: json(fx('crossref-work.json')) });
    const r = (await resolveSource(identifySource(pageUrl), { fetch, pdfText, now }))!;
    expect(r.article.meta.authors[0]!.qual).toBe('Professor of Political Science, Yale University');
    expect(r.origin.kind).toBe('abstract');
    expect(r.article.paragraphs[0]).toMatch(/^Crisis stability depends on secure second-strike forces, and the record/);
    expect(fetch.calls.map((c) => c[0])).not.toContain(LANDING);
  });

  it('an unknown DOI is a plain error', async () => {
    await expect(resolveSource(identifySource('10.9999/nothing'), { fetch: fakeFetch({}), pdfText, now })).rejects.toThrow(ResolveError);
    await expect(resolveSource(identifySource('10.9999/nothing'), { fetch: fakeFetch({}), pdfText, now })).rejects.toThrow(/No record was found for DOI 10\.9999\/nothing/);
  });
});

describe('text sources in order', () => {
  it('publisher full text wins when the page serves it', async () => {
    const fetch = fakeFetch({ [CR]: json(fx('crossref-work.json')), [LANDING]: html(fullTextPage(12), `https://publisher.example/doi/${DOI}`) });
    const r = (await resolveSource({ kind: 'doi', doi: DOI }, { fetch, pdfText, now }))!;
    expect(r.origin).toEqual({ kind: 'publisher', label: 'Full text from the publisher', note: '' });
    expect(r.article.paragraphs).toHaveLength(12);
  });

  it('a publisher landing that answers with a PDF is read as one', async () => {
    const fetch = fakeFetch({ [CR]: json(fx('crossref-work.json')), [LANDING]: pdf('publisher', PUB_PDF) });
    const r = (await resolveSource({ kind: 'doi', doi: DOI }, { fetch, pdfText, now }))!;
    expect(r.origin.label).toBe('Full-text PDF from the publisher');
    expect(r.article.paragraphs[1]).toMatch(/publisher copy/);
    expect(r.article.unchecked).toContain(0); // the title line
  });

  it('open-access PDF from OpenAlex when the publisher is paywalled', async () => {
    const doi = '10.5555/oa.2022.7';
    const fetch = fakeFetch({
      [`https://api.crossref.org/works/${doi}`]: { ok: false, status: 404 },
      [`https://api.openalex.org/works/https://doi.org/${doi}`]: json(fx('openalex-oa.json')),
      [`https://doi.org/${doi}`]: { ok: false, status: 403, error: 'The site answered 403 Forbidden.' },
      'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pmc&id=9000001&retmode=xml&tool=CardMirror': xml('<pmc-articleset><article><front><article-meta><article-id pub-id-type="pmc">9000001</article-id></article-meta></front></article></pmc-articleset>'),
      'https://repository.example/handle/77/paper.pdf': pdf('repository', 'https://repository.example/handle/77/paper.pdf'),
    });
    const r = (await resolveSource({ kind: 'doi', doi }, { fetch, pdfText, now }))!;
    expect(r.origin).toEqual({ kind: 'open-access', label: 'Open-access PDF via Example University Repository', note: '' });
    expect(r.article.meta.authors).toEqual([{ name: 'Cy Lee', qual: 'Stanford University' }]);
    expect(r.article.meta.publication).toBe('Arms Control Today');
  });

  it('Semantic Scholar’s open-access PDF is the last resort before the abstract', async () => {
    const fetch = fakeFetch({
      [CR]: json(fx('crossref-work.json')),
      [S2]: json(fx('semantic-scholar.json')),
      'https://www.semanticscholar.example/pdf/abc123.pdf': pdf('s2', 'https://www.semanticscholar.example/pdf/abc123.pdf'),
    });
    const r = (await resolveSource({ kind: 'doi', doi: DOI }, { fetch, pdfText, now }))!;
    expect(r.origin.label).toBe('Open-access PDF via Semantic Scholar');
  });

  it('no abstract anywhere: cite only, with the paste advice', async () => {
    const bare = JSON.parse(fx('crossref-work.json'));
    delete bare.message.abstract;
    const fetch = fakeFetch({ [CR]: json(JSON.stringify(bare)) });
    const r = (await resolveSource({ kind: 'doi', doi: DOI }, { fetch, pdfText, now }))!;
    expect(r.origin.kind).toBe('none');
    expect(r.origin.note).toMatch(/paste the article text/);
    expect(r.article.paragraphs).toEqual([]);
    expect(r.article.meta.title).toMatch(/^Nuclear Deterrence/);
  });
});

describe('paper ids', () => {
  it('arXiv: cite from the arXiv API, text from the arXiv PDF', async () => {
    const fetch = fakeFetch({
      'https://export.arxiv.org/api/query?id_list=2301.01234': xml(fx('arxiv-entry.xml')),
      'https://arxiv.org/pdf/2301.01234v2': pdf('arxiv', 'https://arxiv.org/pdf/2301.01234v2'),
    });
    const r = (await resolveSource(identifySource('arXiv:2301.01234'), { fetch, pdfText, now }))!;
    expect(r.origin).toEqual({ kind: 'open-access', label: 'Open-access PDF via arXiv', note: '' });
    expect(r.article.meta).toMatchObject({ title: 'Language Models and Strategic Stability', publication: 'arXiv', url: 'https://arxiv.org/abs/2301.01234v2', date: { year: 2023, month: 1, day: 3 } });
    expect(r.article.meta.authors[0]).toEqual({ name: 'Dana Park', qual: 'MIT' });
    // An arXiv DOI (10.48550) is not looked up at Crossref.
    expect(fetch.calls.map((c) => c[0]).some((u) => u.includes('crossref'))).toBe(false);
  });

  it('PMID: PubMed cite, PubMed Central full text', async () => {
    const doi = '10.5555/oa.2022.7';
    const fetch = fakeFetch({
      'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pubmed&id=36000001&retmode=xml&tool=CardMirror': xml(fx('pubmed-article.xml')),
      'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pmc&id=9000001&retmode=xml&tool=CardMirror': xml(fx('pmc-article.xml')),
      [`https://doi.org/${doi}`]: { ok: false, status: 403, error: 'The site answered 403.' },
    });
    const r = (await resolveSource(identifySource('PMID: 36000001'), { fetch, pdfText, now }))!;
    expect(r.origin).toEqual({ kind: 'pmc', label: 'Full text via PubMed Central', note: '' });
    expect(r.article.paragraphs).toHaveLength(3);
    expect(r.article.meta).toMatchObject({ title: 'Pandemic preparedness after COVID-19', publication: 'The Lancet Global Health', url: `https://doi.org/${doi}` });
    expect(r.article.meta.authors[0]!.name).toBe('Grace Okafor');
    // No email parameter, no user data: only the app name.
    for (const [u] of fetch.calls) expect(u).not.toMatch(/email=/i);
  });

  it('PMCID straight to the full text', async () => {
    const fetch = fakeFetch({ 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pmc&id=9000001&retmode=xml&tool=CardMirror': xml(fx('pmc-article.xml')) });
    const r = (await resolveSource(identifySource('PMC9000001'), { fetch, pdfText, now }))!;
    expect(r.origin.kind).toBe('pmc');
    expect(r.article.meta.authors[1]).toEqual({ name: 'Mateo Ruiz', qual: 'World Health Organization' });
  });
});

describe('titles, plain URLs and PDFs', () => {
  it('a title is looked up at Crossref; no confident match returns null (treated as text)', async () => {
    const q = 'Nuclear Deterrence and Crisis Stability: Evidence from Fifty Years of Standoffs';
    const search = `https://api.crossref.org/works?query.bibliographic=${encodeURIComponent(q)}&rows=5`;
    const fetch = fakeFetch({ [search]: json(fx('crossref-search.json')), [CR]: json(fx('crossref-work.json')) });
    const r = (await resolveSource(identifySource(q), { fetch, pdfText, now }))!;
    expect(r.article.meta.url).toBe(`https://doi.org/${DOI}`);
    expect(r.origin.kind).toBe('abstract');
    const miss = `https://api.crossref.org/works?query.bibliographic=${encodeURIComponent('Something nobody ever wrote about at all')}&rows=5`;
    expect(await resolveSource(identifySource('Something nobody ever wrote about at all'), { fetch: fakeFetch({ [miss]: json(fx('crossref-search.json')) }), pdfText, now })).toBeNull();
  });

  it('a news URL behaves as before: page text, page cite', async () => {
    const news = readFileSync(resolve(__dirname, 'fixtures/articles/news-jsonld.html'), 'utf8');
    const url = 'https://www.dailyledger.example/story';
    const fetch = fakeFetch({ [url]: html(news, url) });
    const r = (await resolveSource(identifySource(url), { fetch, pdfText, now }))!;
    expect(r.origin).toEqual({ kind: 'page', label: 'Text from the web page', note: '' });
    expect(r.article.paragraphs.length).toBeGreaterThan(2);
    expect(fetch.calls).toEqual([[url, 'page']]);
  });

  it('a URL that serves a PDF: its text, and the cite from the DOI printed on its first page', async () => {
    const url = 'https://files.example/paper.pdf';
    const fetch = fakeFetch({ [url]: pdf('withdoi', url), [CR]: json(fx('crossref-work.json')) });
    const r = (await resolveSource(identifySource(url), { fetch, pdfText, now }))!;
    expect(r.origin).toEqual({ kind: 'pdf', label: 'Text from the PDF', note: '' });
    expect(r.article.meta.authors[0]!.name).toBe('Ann Smith');
    expect(r.article.meta.url).toBe(`https://doi.org/${DOI}`);
  });

  it('a local PDF with no network: text plus the info dictionary', async () => {
    const offline: Fetcher = async () => ({ ok: false, error: 'offline' });
    const local = async (): Promise<PdfExtract> => ({ paragraphs: ['Body paragraph one is here and it is long enough.'], unchecked: [], info: { title: 'Arms Races', author: 'Ann Smith; Bo Jones' }, headText: '', pages: 1 });
    const r = await resolvePdfBytes({ fetch: offline, pdfText: local, now }, new Uint8Array([1]), '', now);
    expect(r.origin.label).toBe('Text from the PDF file');
    expect(r.article.meta.title).toBe('Arms Races');
    expect(r.article.meta.authors.map((a) => a.name)).toEqual(['Ann Smith', 'Bo Jones']);
  });

  it('every request goes through the injected (main-process) fetcher: never window.fetch, never a shadow library', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    const fetch = fakeFetch({ [CR]: json(fx('crossref-work.json')), [OA]: json(fx('openalex-paywalled.json')), [LANDING]: html(fx('publisher-paywalled.html'), LANDING) });
    await resolveSource({ kind: 'doi', doi: DOI }, { fetch, pdfText, now });
    expect(spy).not.toHaveBeenCalled();
    const hosts = new Set(fetch.calls.map(([u]) => new URL(u).hostname));
    for (const h of hosts) expect(h).toMatch(/^(?:api\.crossref\.org|api\.openalex\.org|api\.semanticscholar\.org|doi\.org|publisher\.example)$/);
    for (const [u] of fetch.calls) expect(u).not.toMatch(/sci-hub|libgen|z-lib|annas-archive/i);
  });
});

describe('review fixes', () => {
  it('a short scholarly page with no abstract and no open copy keeps its own text', async () => {
    const url = 'https://journal.example/news-and-views/1';
    const body = `<html><head><meta name="citation_doi" content="${DOI}"></head><body><article><p>A short commentary paragraph that makes one point clearly and well.</p><p>A second paragraph that closes the commentary with a thought.</p></article></body></html>`;
    const bare = JSON.parse(fx('crossref-work.json'));
    delete bare.message.abstract;
    const fetch = fakeFetch({ [url]: html(body, url), [CR]: json(JSON.stringify(bare)) });
    const r = (await resolveSource(identifySource(url), { fetch, pdfText, now }))!;
    expect(r.origin).toEqual({ kind: 'page', label: 'Text from the web page', note: '' });
    expect(r.article.paragraphs).toHaveLength(2);
    expect(r.article.meta.authors[0]!.name).toBe('Ann Smith');
  });

  it('a title whose DOI then fails to resolve is treated as text, not an error', async () => {
    const q = 'Nuclear Deterrence and Crisis Stability: Evidence from Fifty Years of Standoffs';
    const search = `https://api.crossref.org/works?query.bibliographic=${encodeURIComponent(q)}&rows=5`;
    expect(await resolveSource(identifySource(q), { fetch: fakeFetch({ [search]: json(fx('crossref-search.json')) }), pdfText, now })).toBeNull();
  });

  it('a PDF: a DOI from the URL that resolves nothing falls back to the DOI printed in the PDF', async () => {
    const url = `https://link.example/content/pdf/10.7777/missing.pdf`;
    const fetch = fakeFetch({ [url]: pdf('withdoi', url), [CR]: json(fx('crossref-work.json')) });
    const r = (await resolveSource(identifySource(url), { fetch, pdfText, now }))!;
    expect(r.article.meta.url).toBe(`https://doi.org/${DOI}`);
  });
});

describe('SSRF through the real main-process fetch', () => {
  it('an open-access link pointing at a private address is refused before connecting; the abstract is used', async () => {
    const hostile = JSON.parse(fx('openalex-paywalled.json'));
    hostile.best_oa_location = { is_oa: true, pdf_url: 'http://169.254.169.254/latest/meta-data.pdf', landing_page_url: 'https://intranet.example/paper', source: { display_name: 'Evil' } };
    const answers: Record<string, { body: string; type: string }> = {
      [CR]: { body: fx('crossref-work.json'), type: 'application/json' },
      [OA]: { body: JSON.stringify(hostile), type: 'application/json' },
    };
    const contacted: string[] = [];
    const transport: TransportFn = async (url) => {
      contacted.push(url.hostname);
      const a = answers[url.href];
      const bytes = new TextEncoder().encode(a?.body ?? '');
      return {
        status: a ? 200 : 404,
        statusText: '',
        headers: { 'content-type': a?.type ?? 'text/html' },
        body: (async function* () {
          yield bytes;
        })(),
        cancel: () => {},
      };
    };
    const lookup = async (host: string) => [{ address: host === 'intranet.example' ? '10.0.0.7' : '93.184.216.34', family: 4 as const }];
    const fetch: Fetcher = (url, mode) => fetchArticle(url, { transport, lookup, mode });
    const r = (await resolveSource({ kind: 'doi', doi: DOI }, { fetch, pdfText, now }))!;
    expect(r.origin.kind).toBe('abstract');
    expect(contacted).not.toContain('169.254.169.254');
    expect(contacted).not.toContain('intranet.example');
  });
});

describe('full-text test', () => {
  it('needs real length beyond the abstract', () => {
    const p = Array.from({ length: 8 }, () => 'x'.repeat(400));
    expect(looksLikeFullText(p, ['y'.repeat(300)])).toBe(true);
    expect(looksLikeFullText(p.slice(0, 2), [])).toBe(false);
    expect(looksLikeFullText(p, ['y'.repeat(2000)])).toBe(false);
  });
});

// @vitest-environment jsdom
/** Card from URL: parsing recorded Crossref / OpenAlex / arXiv / PubMed / PMC / Semantic Scholar answers and publisher meta tags. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  abstractParagraphs,
  fromArxiv,
  fromCrossref,
  fromCrossrefSearch,
  fromOpenAlex,
  fromPmcJats,
  fromPubmed,
  fromSemanticScholar,
  invertedAbstract,
  mergeRecords,
  pageScholar,
} from '../../src/editor/scholarly-meta.js';

const fx = (name: string): string => readFileSync(resolve(__dirname, 'fixtures/scholarly', name), 'utf8');

describe('Crossref', () => {
  it('reads authors with affiliations, title + subtitle, journal, issued date, JATS abstract', () => {
    const r = fromCrossref(fx('crossref-work.json'))!;
    expect(r.doi).toBe('10.1234/jss.2021.0042');
    expect(r.title).toBe('Nuclear Deterrence and Crisis Stability: Evidence from Fifty Years of Standoffs');
    expect(r.authors).toEqual([
      { name: 'Ann Smith', qual: 'Professor of Political Science, Yale University' },
      { name: 'Bo Jones', qual: '' },
    ]);
    expect(r.journal).toBe('Journal of Strategic Studies');
    expect(r.publisher).toBe('Example Academic Press');
    expect(r.date).toEqual({ year: 2021, month: 3, day: 5 });
    expect(r.abstract).toEqual(['Crisis stability depends on secure second-strike forces.', 'We examine fifty years of standoffs & find deterrence held.']);
  });

  it('rejects junk and error answers', () => {
    expect(fromCrossref('not json')).toBeNull();
    expect(fromCrossref('{"status":"error","message":"Resource not found."}')).toBeNull();
  });

  it('title search: picks the item whose title is in the query, never a loose match', () => {
    const q = 'Smith 2021 Nuclear Deterrence and Crisis Stability: Evidence from Fifty Years of Standoffs';
    expect(fromCrossrefSearch(fx('crossref-search.json'), q)?.doi).toBe('10.1234/jss.2021.0042');
    expect(fromCrossrefSearch(fx('crossref-search.json'), 'the economy grew faster than expected last year')).toBeNull();
    // A short title inside a long sentence is chance, not a match.
    const short = JSON.stringify({ message: { items: [{ DOI: '10.1111/cc', title: ['Climate change'] }] } });
    expect(fromCrossrefSearch(short, 'Climate change is accelerating faster than most models expected this decade')).toBeNull();
    expect(fromCrossrefSearch(short, 'Climate change')?.doi).toBe('10.1111/cc');
  });
});

describe('OpenAlex', () => {
  it('rebuilds the inverted-index abstract and reads institutions as quals', () => {
    const r = fromOpenAlex(fx('openalex-paywalled.json'))!;
    expect(r.abstract).toEqual(['Crisis stability depends on secure second-strike forces. We examine fifty years of standoffs and find that deterrence held in every case.']);
    expect(r.authors).toEqual([
      { name: 'Ann Smith', qual: 'Yale University' },
      { name: 'Bo Jones', qual: 'University of Oxford' },
    ]);
    expect(r.journal).toBe('Journal of Strategic Studies');
    expect(r.oa).toEqual([]);
  });

  it('lists open-access copies, PDF first, plus PubMed ids', () => {
    const r = fromOpenAlex(fx('openalex-oa.json'))!;
    expect(r.oa[0]).toEqual({ url: 'https://repository.example/handle/77/paper.pdf', via: 'Example University Repository', pdf: true });
    expect(r.oa.map((l) => l.url)).toContain('https://repository.example/handle/77');
    expect(r.oa.map((l) => l.url)).not.toContain('https://journal.example/article/7');
    expect(r.pmid).toBe('36000001');
    expect(r.pmcid).toBe('PMC9000001');
  });

  it('caps hostile inverted indexes', () => {
    expect(invertedAbstract({ a: [0], b: [1e9], c: [-1], d: ['x'] })).toBe('a');
    expect(invertedAbstract('nope')).toBe('');
  });
});

describe('arXiv, PubMed, PMC, Semantic Scholar', () => {
  it('arXiv Atom', () => {
    const r = fromArxiv(fx('arxiv-entry.xml'))!;
    expect(r.arxivId).toBe('2301.01234v2');
    expect(r.title).toBe('Language Models and Strategic Stability');
    expect(r.authors).toEqual([
      { name: 'Dana Park', qual: 'MIT' },
      { name: 'Eli Novak', qual: '' },
    ]);
    expect(r.date).toEqual({ year: 2023, month: 1, day: 3 });
    expect(r.publisher).toBe('arXiv');
    expect(r.oa).toEqual([{ url: 'https://arxiv.org/pdf/2301.01234v2', via: 'arXiv', pdf: true }]);
    expect(r.abstract.join(' ')).toMatch(/^We study how large language models change escalation dynamics\./);
    expect(fromArxiv('<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>http://arxiv.org/api/errors</id><title>Error</title></entry></feed>')).toBeNull();
  });

  it('PubMed XML', () => {
    const r = fromPubmed(fx('pubmed-article.xml'))!;
    expect(r.title).toBe('Pandemic preparedness after COVID-19');
    expect(r.authors[0]).toEqual({ name: 'Grace Okafor', qual: 'Department of Epidemiology, Johns Hopkins University, Baltimore, MD, USA.' });
    expect(r.date).toEqual({ year: 2022, month: 11, day: 20 });
    expect(r.journal).toBe('The Lancet Global Health');
    expect(r.doi).toBe('10.5555/oa.2022.7');
    expect(r.pmcid).toBe('PMC9000001');
    expect(r.abstract).toEqual(['Background: Preparedness funding fell after 2021.', 'Findings: Countries that kept funding fared better.']);
  });

  it('PMC JATS: body paragraphs without tables, figures or reference markers', () => {
    const p = fromPmcJats(fx('pmc-article.xml'))!;
    expect(p.record.authors).toEqual([
      { name: 'Grace Okafor', qual: 'Johns Hopkins University' },
      { name: 'Mateo Ruiz', qual: 'World Health Organization' },
    ]);
    expect(p.record.pmcid).toBe('PMC9000001');
    expect(p.record.date).toEqual({ year: 2022, month: 11, day: 20 });
    expect(p.body).toEqual([
      'Pandemic preparedness funding fell sharply after the acute phase of COVID-19 ended.',
      'Countries that sustained investment in surveillance detected new outbreaks weeks earlier.',
      'Sustained funding is cheaper than emergency response by an order of magnitude.',
    ]);
  });

  it('Semantic Scholar open-access PDF', () => {
    const r = fromSemanticScholar(fx('semantic-scholar.json'))!;
    expect(r.oa).toEqual([{ url: 'https://www.semanticscholar.example/pdf/abc123.pdf', via: 'Semantic Scholar', pdf: true }]);
    expect(r.arxivId).toBe('2101.00001');
  });
});

describe('publisher pages and merging', () => {
  it('reads citation_doi, citation_pdf_url and the visible abstract from a paywalled page', () => {
    const doc = new DOMParser().parseFromString(fx('publisher-paywalled.html'), 'text/html');
    const s = pageScholar(doc, 'https://publisher.example/doi/10.1234/jss.2021.0042');
    expect(s.doi).toBe('10.1234/jss.2021.0042');
    expect(s.pdfUrl).toBe('https://publisher.example/doi/pdf/10.1234/jss.2021.0042');
    expect(s.abstract).toHaveLength(2);
    expect(s.abstract[0]).toMatch(/^Crisis stability depends/);
  });

  it('merges: first source wins per field, quals filled by surname, longest abstract, OA links pooled', () => {
    const cr = fromCrossref(fx('crossref-work.json'));
    const oa = fromOpenAlex(fx('openalex-paywalled.json'));
    const m = mergeRecords(cr, oa);
    expect(m.authors).toEqual([
      { name: 'Ann Smith', qual: 'Professor of Political Science, Yale University' },
      { name: 'Bo Jones', qual: 'University of Oxford' },
    ]);
    expect(m.abstract[0]).toMatch(/deterrence held in every case/);
    expect(m.title).toMatch(/^Nuclear Deterrence and Crisis Stability: Evidence/);
  });

  it('abstract tags and entities', () => {
    expect(abstractParagraphs('<p>Abstract: First &amp; second.</p><p>Third.</p>')).toEqual(['First & second.', 'Third.']);
  });
});

/** Card from URL: recognising DOIs, arXiv / PubMed / PMC ids, scholarly URLs, references and text. */
import { describe, expect, it } from 'vitest';
import { findDoi, identifySource, parseArxivId, tidyDoi } from '../../src/editor/source-id.js';

describe('DOI forms', () => {
  const doi = '10.1234/jss.2021.0042';
  it.each([
    '10.1234/jss.2021.0042',
    'doi:10.1234/jss.2021.0042',
    'DOI: 10.1234/JSS.2021.0042',
    'doi 10.1234/jss.2021.0042',
    'https://doi.org/10.1234/jss.2021.0042',
    'http://dx.doi.org/10.1234/jss.2021.0042',
    'doi.org/10.1234/jss.2021.0042',
    'https://doi.org/10.1234%2Fjss.2021.0042',
    '10.1234/jss.2021.0042.',
  ])('%s', (input) => {
    expect(identifySource(input)).toMatchObject({ kind: 'doi', doi });
  });

  it('finds DOIs in publisher URLs and keeps the page to read', () => {
    expect(identifySource('https://www.tandfonline.com/doi/full/10.1080/01402390.2021.1234567')).toEqual({
      kind: 'doi',
      doi: '10.1080/01402390.2021.1234567',
      url: 'https://www.tandfonline.com/doi/full/10.1080/01402390.2021.1234567',
    });
    expect(identifySource('https://onlinelibrary.wiley.com/doi/abs/10.1111/1468-2346.12345')).toMatchObject({ kind: 'doi', doi: '10.1111/1468-2346.12345' });
    expect(identifySource('https://link.springer.com/article/10.1007/s11098-020-01234-5')).toMatchObject({ kind: 'doi', doi: '10.1007/s11098-020-01234-5' });
    expect(identifySource('https://journals.sagepub.com/doi/pdf/10.1177/0022002720912345?casa_token=x')).toMatchObject({ kind: 'doi', doi: '10.1177/0022002720912345' });
  });

  it('keeps balanced parentheses and drops prose punctuation', () => {
    expect(tidyDoi('10.1016/S0140-6736(20)30183-5')).toBe('10.1016/s0140-6736(20)30183-5');
    expect(findDoi('see (doi:10.1016/S0140-6736(20)30183-5).')).toBe('10.1016/s0140-6736(20)30183-5');
    expect(findDoi('no doi here')).toBeNull();
  });

  it('drops file extensions, refuses dot segments, survives a literal % in a URL', () => {
    expect(identifySource('https://link.springer.com/content/pdf/10.1007/s11192-020-03.pdf')).toMatchObject({ kind: 'doi', doi: '10.1007/s11192-020-03' });
    expect(findDoi('10.1234/../../x')).toBeNull();
    expect(identifySource('https://shop.example/50%-off')).toEqual({ kind: 'url', url: 'https://shop.example/50%-off' });
  });

  it('maps SSRN and JSTOR pages to their DOIs', () => {
    expect(identifySource('https://papers.ssrn.com/sol3/papers.cfm?abstract_id=3456789')).toMatchObject({ kind: 'doi', doi: '10.2139/ssrn.3456789' });
    expect(identifySource('https://www.jstor.org/stable/26867890')).toMatchObject({ kind: 'doi', doi: '10.2307/26867890' });
  });
});

describe('paper ids', () => {
  it('arXiv ids and URLs', () => {
    expect(parseArxivId('arXiv:2301.01234v2')).toBe('2301.01234v2');
    expect(parseArxivId('hep-th/9901001')).toBe('hep-th/9901001');
    expect(identifySource('2301.01234')).toEqual({ kind: 'arxiv', id: '2301.01234' });
    expect(identifySource('hep-th/9901001')).toEqual({ kind: 'arxiv', id: 'hep-th/9901001' });
    expect(identifySource('arXiv:2301.01234v2')).toEqual({ kind: 'arxiv', id: '2301.01234v2' });
    expect(identifySource('https://arxiv.org/abs/2301.01234')).toEqual({ kind: 'arxiv', id: '2301.01234' });
    expect(identifySource('https://arxiv.org/pdf/2301.01234v3.pdf')).toEqual({ kind: 'arxiv', id: '2301.01234v3' });
  });

  it('PubMed and PMC ids and URLs', () => {
    expect(identifySource('PMID: 36000001')).toEqual({ kind: 'pmid', id: '36000001' });
    expect(identifySource('https://pubmed.ncbi.nlm.nih.gov/36000001/')).toEqual({ kind: 'pmid', id: '36000001' });
    expect(identifySource('PMC9000001')).toEqual({ kind: 'pmcid', id: 'PMC9000001' });
    expect(identifySource('https://www.ncbi.nlm.nih.gov/pmc/articles/PMC9000001/')).toEqual({ kind: 'pmcid', id: 'PMC9000001' });
    expect(identifySource('https://pmc.ncbi.nlm.nih.gov/articles/PMC9000001/')).toEqual({ kind: 'pmcid', id: 'PMC9000001' });
  });
});

describe('URLs, references and text', () => {
  it('a plain web address stays a URL', () => {
    expect(identifySource('https://www.theatlantic.com/ideas/archive/2024/03/x/')).toEqual({ kind: 'url', url: 'https://www.theatlantic.com/ideas/archive/2024/03/x/' });
  });

  it('a single short line is a title / reference to look up', () => {
    expect(identifySource('Nuclear Deterrence and Crisis Stability')).toEqual({ kind: 'reference', query: 'Nuclear Deterrence and Crisis Stability' });
    expect(identifySource('Smith, A. (2021). Nuclear deterrence and crisis stability. Journal of Strategic Studies, 44(2), 1-30.')).toMatchObject({ kind: 'reference' });
  });

  it('prose and multi-line pastes are the article text', () => {
    expect(identifySource('The war began in March. It ended in May. Nobody won.')).toEqual({ kind: 'text' });
    expect(identifySource('https://x.example/a\nThe article text follows here.')).toEqual({ kind: 'text' });
    expect(identifySource('Too short')).toEqual({ kind: 'text' });
    expect(identifySource('')).toEqual({ kind: 'text' });
  });
});

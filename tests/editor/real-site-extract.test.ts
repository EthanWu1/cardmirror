// @vitest-environment jsdom
/** Read and cut on real page structures: each fixture keeps the markup of
 *  a page the reader once read badly (BBC, Substack, RAND, Brookings,
 *  Wikipedia, GAO; trimmed, Dec 2026) with invented prose. No network. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { extractArticle } from '../../src/editor/article-extract.js';

const dir = resolve(__dirname, 'fixtures/articles/real');
const page = (f: string): string => readFileSync(resolve(dir, f), 'utf8');
const now = new Date(2026, 11, 11);

describe('real page structures', () => {
  it('BBC: paragraphs each in their own deep wrapper are all read, not just the longest', () => {
    const { meta, paragraphs } = extractArticle(page('bbc-wrapped.html'), 'https://www.bbc.com/news/articles/x', now);
    expect(meta.title).toBe('Harbour towns agree winter ferry truce');
    expect(paragraphs).toHaveLength(6);
    expect(paragraphs[0]).toMatch(/^Two rival harbour towns/);
    expect(paragraphs[2]).toBe('<<Figure 1 Omitted>>');
    expect(paragraphs[5]).toMatch(/^Local businesses welcomed/);
    expect(paragraphs.join(' ')).not.toMatch(/More on this story|All rights reserved|winter mooring/);
  });

  it('Substack: an embedded post (title, teaser, likes line) is not article text', () => {
    const { paragraphs } = extractArticle(page('substack-embed.html'), 'https://quill.example/p/roundup-7', now);
    const all = paragraphs.join('\n');
    expect(all).not.toMatch(/likes · |good news on toll prices|everyone agrees the toll boards|Subscribe for free/);
    expect(paragraphs[0]).toMatch(/^My list of things/);
    expect(paragraphs[paragraphs.length - 1]).toMatch(/^Whatever the reason/);
  });

  it('think tanks: the "More About This Commentary" bio and the funder note are dropped', () => {
    const { paragraphs } = extractArticle(page('thinktank-footers.html'), 'https://harbor.example/commentary/1', now);
    expect(paragraphs).toHaveLength(3);
    expect(paragraphs.join(' ')).not.toMatch(/More About|committed to quality|diverse array of funders/);
  });

  it('Wikipedia: the article name, last-edited date and "Wikipedia"; no captions, hatnotes or apparatus', () => {
    const { meta, paragraphs } = extractArticle(page('wikipedia.html'), 'https://en.wikipedia.org/wiki/Tidal_deterrence', now);
    expect(meta.title).toBe('Tidal deterrence');
    expect(meta.publication).toBe('Wikipedia');
    expect(meta.date).toEqual({ year: 2026, month: 11, day: 4 });
    expect(meta.authors).toEqual([]);
    expect(paragraphs).toEqual([
      expect.stringMatching(/^Tidal deterrence is the study/),
      expect.stringMatching(/^Deterrence is widely defined/),
      expect.stringMatching(/^The first recorded use/),
    ]);
  });

  it('GAO: a report title posing as the site name; the "U.S. GAO - " prefix; alt text repeated as a paragraph', () => {
    const { meta, paragraphs } = extractArticle(page('gao-product.html'), 'https://www.gao.gov/products/gao-26-100001', now);
    expect(meta.title).toBe('Harbor Safety: Managing Risks in Federally Funded, Town-Run Ferry Programs');
    expect(meta.publication).not.toMatch(/Harbor Safety/);
    expect(paragraphs).toHaveLength(3);
    expect(paragraphs.join(' ')).not.toMatch(/bold outline/);
  });

  it('a "Related stories" heading mid-article does not end it; a hidden long body is kept', () => {
    const para = (n: number): string => `<p>Paragraph ${n} of the story runs long enough to count as real article text for the reader, with a second clause so that four of them pass the length a hidden body needs.</p>`;
    const html = `<html><head><title>Ferry fares</title></head><body><article><h1>Ferry fares</h1>
      ${para(1)}${para(2)}<h2>Related stories</h2>${para(3)}${para(4)}
      <div style="display:none">${para(5)}${para(6)}${para(7)}${para(8)}</div></article></body></html>`;
    const { paragraphs } = extractArticle(html, 'https://news.example/fares', now);
    expect(paragraphs.map((p) => p.match(/Paragraph (\d)/)?.[1])).toEqual(['1', '2', '3', '4', '5', '6', '7', '8']);
  });
});

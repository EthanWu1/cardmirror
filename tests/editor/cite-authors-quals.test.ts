// @vitest-environment jsdom
/** Every author and each author's qualification, from every place a page
 *  names them: citation_* tags, JSON-LD, Dublin Core, article:author,
 *  bylines, bio boxes, the extension's byline / bio hints, registries.
 *  All names, outlets and URLs are invented. */
import { describe, expect, it } from 'vitest';
import {
  extractMeta,
  firstSentence,
  isOrgName,
  qualFromBio,
  sameAuthor,
  shortenAffiliation,
  splitAuthorEntries,
} from '../../src/editor/article-extract.js';
import { mergeRecords, emptyRecord } from '../../src/editor/scholarly-meta.js';

const now = new Date(2026, 11, 9);
const doc = (head: string, body = ''): Document => new DOMParser().parseFromString(`<!doctype html><html><head>${head}</head><body>${body}</body></html>`, 'text/html');
const ld = (o: unknown): string => `<script type="application/ld+json">${JSON.stringify(o)}</script>`;
const URL0 = 'https://lantern.example/2025/grid';
const names = (d: Document): string[] => extractMeta(d, URL0, now).authors.map((a) => a.name);
const quals = (d: Document): string[] => extractMeta(d, URL0, now).authors.map((a) => a.qual);

describe('every author', () => {
  it('repeated citation_author tags, in order, institutions paired by position', () => {
    const d = doc(
      '<meta name="citation_author" content="Quill, Mara"><meta name="citation_author_institution" content="Fenwick University">' +
        '<meta name="citation_author" content="Teo Vance">' +
        '<meta name="citation_author" content="Ines Okafor"><meta name="citation_author_institution" content="Ashby Institute">',
    );
    expect(names(d)).toEqual(['Mara Quill', 'Teo Vance', 'Ines Okafor']);
    expect(quals(d)).toEqual(['Fenwick University', '', 'Ashby Institute']);
  });

  it('a JSON-LD author array of Person objects and strings, inside @graph, givenName/familyName', () => {
    const d = doc(
      ld({
        '@context': 'https://schema.org',
        '@graph': [
          { '@type': 'WebSite', name: 'The Lantern' },
          {
            '@type': 'NewsArticle',
            headline: 'Grid',
            author: [
              { '@type': 'Person', name: 'Mara Quill', jobTitle: 'Senior Fellow', worksFor: { '@type': 'Organization', name: 'Grid Lab' } },
              'Teo Vance',
              { '@type': 'Person', givenName: 'Ines', familyName: 'Okafor', affiliation: [{ name: 'Ashby Institute' }] },
              { '@type': 'Organization', name: 'The Lantern' },
            ],
          },
        ],
      }),
    );
    expect(names(d)).toEqual(['Mara Quill', 'Teo Vance', 'Ines Okafor']);
    expect(quals(d)).toEqual(['Senior Fellow at Grid Lab', '', 'Ashby Institute']);
  });

  it('a JSON-LD author referenced by @id, with a bio description', () => {
    const d = doc(
      ld({
        '@graph': [
          { '@type': 'Article', headline: 'Grid', author: { '@id': '#p1' } },
          { '@id': '#p1', '@type': 'Person', name: 'Mara Quill', description: 'Mara Quill is a professor of economics at Fenwick University. She writes often.' },
        ],
      }),
    );
    expect(extractMeta(d, URL0, now).authors).toEqual([{ name: 'Mara Quill', qual: 'Professor of economics at Fenwick University' }]);
  });

  it('dc.creator and article:author tags, each one an author; profile URLs skipped', () => {
    const d1 = doc('<meta name="DC.creator" content="Mara Quill"><meta name="DC.creator" content="Teo Vance">');
    expect(names(d1)).toEqual(['Mara Quill', 'Teo Vance']);
    const d2 = doc('<meta property="article:author" content="https://lantern.example/staff/quill"><meta property="article:author" content="Mara Quill and Teo Vance">');
    expect(names(d2)).toEqual(['Mara Quill', 'Teo Vance']);
  });

  it('a weaker source naming the same people and more replaces a short list', () => {
    const d = doc('<meta name="author" content="Mara Quill">' + ld({ '@type': 'Article', author: [{ name: 'Mara Quill' }, { name: 'Teo Vance' }] }));
    expect(names(d)).toEqual(['Mara Quill', 'Teo Vance']);
  });

  it('quals pool across sources for the same person; initials meet full names', () => {
    const d = doc('<meta name="citation_author" content="M. Quill">' + ld({ '@type': 'Article', author: { name: 'Mara Quill', jobTitle: 'Analyst at Grid Lab' } }));
    expect(extractMeta(d, URL0, now).authors).toEqual([{ name: 'Mara Quill', qual: 'Analyst at Grid Lab' }]);
  });

  it('bylines: "By A, B and C", "A and B", with dates and pipes stripped', () => {
    expect(names(doc('', '<div class="byline">By Mara Quill, Teo Vance and Ines Okafor | May 3, 2025</div>'))).toEqual(['Mara Quill', 'Teo Vance', 'Ines Okafor']);
    expect(names(doc('', '<p>By Mara Quill and Teo Vance</p><p>Body text that is long enough to be a paragraph.</p>'))).toEqual(['Mara Quill', 'Teo Vance']);
  });

  it('drops emails, handles, "Staff Writer" and outlet names posing as authors', () => {
    const d = doc('<meta property="og:site_name" content="The Lantern">', '<div class="byline">By Mara Quill (mquill@lantern.example), Staff Writer, and The Lantern Staff</div>');
    expect(names(d)).toEqual(['Mara Quill']);
    expect(names(doc('<meta property="og:site_name" content="The Lantern"><meta name="author" content="The Lantern">'))).toEqual([]);
    expect(names(doc('<meta name="author" content="Lantern Editorial Board">'))).toEqual([]);
    expect(names(doc('<meta name="author" content="@maraquill Mara Quill">'))).toEqual(['Mara Quill']);
  });

  it('a job title glued onto a name becomes the qual', () => {
    expect(splitAuthorEntries('Mara Quill Senior Fellow at Grid Lab')).toEqual([{ name: 'Mara Quill', qual: 'Senior Fellow at Grid Lab' }]);
    expect(splitAuthorEntries('Mara Quill, Professor of Law, Fenwick University, and Teo Vance')).toEqual([
      { name: 'Mara Quill', qual: 'Professor of Law, Fenwick University' },
      { name: 'Teo Vance', qual: '' },
    ]);
  });

  it('byline candidates sent by the extension (cm:byline) are read', () => {
    const d = doc('<meta name="cm:byline" content="By Mara Quill and Teo Vance">');
    expect(names(d)).toEqual(['Mara Quill', 'Teo Vance']);
  });
});

describe('qualifications', () => {
  it('per author from a bio box naming each of them', () => {
    const d = doc(
      '<meta name="citation_author" content="Mara Quill"><meta name="citation_author" content="Teo Vance">',
      '<div class="author-bio">Mara Quill is a senior fellow at the Grid Lab. Teo Vance is an assistant professor of history at Ashby College.</div>',
    );
    expect(quals(d)).toEqual(['Senior fellow at the Grid Lab', 'Assistant professor of history at Ashby College']);
  });

  it('from the bio line that ends the article, full name only', () => {
    const body = '<article><p>Quill is wrong about everything, says a rival.</p><p><em>Mara Quill is a nonresident fellow at the U.S. Grid Institute. Her book is out.</em></p></article>';
    const d = doc('<meta name="author" content="Mara Quill">', body);
    expect(quals(d)).toEqual(['Nonresident fellow at the U.S. Grid Institute']);
  });

  it('from the extension bio hint (cm:bio)', () => {
    const d = doc('<meta name="author" content="Mara Quill"><meta name="cm:bio" content="Mara Quill, a professor of economics at Fenwick University, wrote this.">');
    expect(quals(d)).toEqual(['Professor of economics at Fenwick University']);
  });

  it('never invents one: no role in the text leaves it empty', () => {
    const d = doc('<meta name="author" content="Mara Quill">', '<div class="author-bio">Mara Quill is on vacation this week.</div>');
    expect(quals(d)).toEqual(['']);
    expect(qualFromBio('Mara Quill is happy.', 'Mara Quill')).toBe('');
  });

  it('a registry affiliation keeps only the institution', () => {
    expect(shortenAffiliation('Department of Economics, Fenwick University, Ashby, MA 02138, USA')).toBe('Department of Economics, Fenwick University');
    expect(shortenAffiliation('School of Law, Fenwick University, Ashby')).toBe('School of Law, Fenwick University');
    expect(shortenAffiliation('Grid Lab')).toBe('Grid Lab');
  });

  it('registry records merge quals by person, not by last name alone', () => {
    const a = { ...emptyRecord(), authors: [{ name: 'Mara Quill', qual: '' }, { name: 'Bo Quill', qual: '' }] };
    const b = { ...emptyRecord(), authors: [{ name: 'B. Quill', qual: 'Ashby Institute' }] };
    expect(mergeRecords(a, b).authors).toEqual([{ name: 'Mara Quill', qual: '' }, { name: 'Bo Quill', qual: 'Ashby Institute' }]);
  });
});

describe('hostile input stays fast (1 MB+)', () => {
  const MB = 1_100_000;
  const fast = (fn: () => unknown): void => {
    const t0 = performance.now();
    fn();
    expect(performance.now() - t0).toBeLessThan(50);
  };

  it('firstSentence over many periods and no sentence end', () => {
    fast(() => firstSentence('a. '.repeat(MB / 3)));
    fast(() => firstSentence('x'.repeat(MB)));
  });

  it('qualFromBio over a huge bio and a huge name', () => {
    fast(() => qualFromBio('Mara Quill is a. '.repeat(MB / 17), 'Mara Quill'));
    fast(() => qualFromBio('Mara Quill is a fellow.', 'Q'.repeat(MB)));
  });

  it('author strings full of email-like runs, commas and dots', () => {
    fast(() => splitAuthorEntries(`${'a.'.repeat(MB / 2)}@`));
    fast(() => splitAuthorEntries('a@b.'.repeat(MB / 4)));
    fast(() => shortenAffiliation(',a'.repeat(MB / 2)));
  });

  it('extractMeta with huge author meta, JSON-LD description, bio hint and byline', () => {
    const big = 'a.b@c.'.repeat(MB / 6);
    const d = doc(
      `<meta name="author" content="${big}"><meta name="citation_author" content="${big}"><meta name="cm:bio" content="${'Mara Quill is a. '.repeat(MB / 17)}"><meta name="cm:byline" content="${big}">` +
        ld({ '@type': 'Article', author: { '@type': 'Person', name: 'Mara Quill', description: 'U.S. '.repeat(MB / 5) } }),
    );
    fast(() => extractMeta(d, URL0, now));
    expect(names(d)).toEqual(['Mara Quill']);
  });
});

describe('helpers', () => {
  it('sameAuthor', () => {
    expect(sameAuthor('M. Quill', 'Mara Quill')).toBe(true);
    expect(sameAuthor('Mara Quill', 'Bo Quill')).toBe(false);
    expect(sameAuthor('Quill', 'Mara Quill')).toBe(true);
  });
  it('isOrgName', () => {
    expect(isOrgName('The Lantern', ['The Lantern'])).toBe(true);
    expect(isOrgName('Lantern', ['lantern.example'])).toBe(true);
    expect(isOrgName('Reuters')).toBe(true);
    expect(isOrgName('Mara Quill', ['The Lantern'])).toBe(false);
  });
  it('firstSentence keeps abbreviations', () => {
    expect(firstSentence('A fellow at the U.S. Grid Institute. She writes.')).toBe('A fellow at the U.S. Grid Institute.');
    expect(firstSentence('Holds a Ph.D. from Ashby. Later.')).toBe('Holds a Ph.D. from Ashby.');
  });
});

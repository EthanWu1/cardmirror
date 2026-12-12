// @vitest-environment jsdom
/** Card from URL: metadata and body extraction from fixture pages that
 *  imitate real structures (news + JSON-LD, journal citation_* tags,
 *  think-tank byline + bio, og-only blog, no metadata, PDF-style paste). */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  cleanName,
  extractArticle,
  parseBylineText,
  parseLooseDate,
  qualFromBio,
  splitNames,
  stripSiteSuffix,
} from '../../src/editor/article-extract.js';
import { cleanPastedText } from '../../src/editor/article-text.js';

const dir = resolve(__dirname, 'fixtures/articles');
const page = (f: string): string => readFileSync(resolve(dir, f), 'utf8');
const now = new Date(2026, 11, 8);
const JUNK = /cookies|Share on|Getty|Advertisement|Related|power bill|Sign up|newsletter|reader comment|All rights reserved|Most read|Tweet|Read more|Share this|Tags:|Jervis|Abstract|Introduction|Donate/i;

describe('news site with JSON-LD', () => {
  const { meta, paragraphs } = extractArticle(page('news-jsonld.html'), 'https://www.dailyledger.example/energy/x?utm=1', now);

  it('reads authors (title-cased, no By), date, title, site and canonical URL', () => {
    expect(meta.authors.map((a) => a.name)).toEqual(['Maria Gonzalez', 'Peter van der Berg']);
    expect(meta.authors[0]!.qual).toBe('Energy Correspondent');
    expect(meta.date).toEqual({ year: 2024, month: 6, day: 12 });
    expect(meta.title).toBe('Grid Operators Brace for Record Summer Demand');
    expect(meta.publication).toBe('The Daily Ledger');
    expect(meta.url).toBe('https://www.dailyledger.example/energy/2024/06/12/grid-summer-demand');
  });

  it('keeps the four article paragraphs and drops the junk', () => {
    expect(paragraphs).toHaveLength(4);
    expect(paragraphs[0]).toMatch(/^Electric grid operators/);
    expect(paragraphs[3]).toMatch(/weather cooperates\.$/);
    for (const p of paragraphs) expect(p).not.toMatch(JUNK);
  });

  it('strips the <sup> footnote marker but keeps the curly quotes', () => {
    expect(paragraphs[1]).toMatch(/^“We are planning/);
    expect(paragraphs[1]).toMatch(/last decade\.$/);
  });
});

describe('academic page with citation_* tags', () => {
  const { meta, paragraphs } = extractArticle(page('academic-citation.html'), 'https://journals.example.org/doi/abs/1', now);

  it('flips "Last, First" names and pairs institutions as quals', () => {
    expect(meta.authors).toEqual([
      { name: 'Chidi Okafor', qual: "Department of War Studies, King's College London" },
      { name: 'Anna Lindqvist', qual: 'Swedish Defence University' },
      { name: 'Hiro Tanaka', qual: '' },
    ]);
  });

  it('prefers the journal title over the platform name', () => {
    expect(meta.publication).toBe('Journal of Strategic Studies');
    expect(meta.title).toBe('Deterrence Stability Under Hypersonic Competition');
    expect(meta.date).toEqual({ year: 2023, month: 9, day: 18 });
    expect(meta.url).toBe('https://journals.example.org/doi/full/10.1080/01402390.2023.0001');
  });

  it('keeps abstract and body, drops references, headings and markers', () => {
    expect(paragraphs).toHaveLength(3);
    expect(paragraphs[0]).toMatch(/^Hypersonic glide vehicles/);
    expect(paragraphs[1]).toContain('deterrence stability. The arrival');
    expect(paragraphs[2]).toContain('worst-case assumptions. Third');
    for (const p of paragraphs) expect(p).not.toMatch(JUNK);
  });
});

describe('think-tank page with byline and author bio', () => {
  const { meta, paragraphs } = extractArticle(page('thinktank-byline.html'), 'https://policyfutures.example.org/research/cbam', now);

  it('reads the author without "Dr." and the qual from the byline', () => {
    expect(meta.authors).toEqual([
      { name: 'Samuel Whitaker', qual: 'Senior Fellow in Climate Economics at the Center for Policy Futures' },
    ]);
  });

  it('reads the visible date line and the site name from the title suffix', () => {
    expect(meta.date).toEqual({ year: 2025, month: 3, day: 4 });
    expect(meta.title).toBe('The Case for a Carbon Border Adjustment');
    expect(meta.publication).toBe('Center for Policy Futures');
    expect(meta.url).toBe('https://policyfutures.example.org/research/cbam');
  });

  it('keeps the three body paragraphs; byline, date line, sidebar and bio go', () => {
    expect(paragraphs).toHaveLength(3);
    expect(paragraphs[0]).toMatch(/^A carbon border adjustment/);
    for (const p of paragraphs) {
      expect(p).not.toMatch(JUNK);
      expect(p).not.toMatch(/^By |^Published|is a senior fellow/);
    }
  });
});

describe('blog with only og tags', () => {
  const { meta, paragraphs } = extractArticle(page('blog-og-only.html'), 'https://wiredtowns.example.net/p?id=4', now);

  it('reads og title, site, URL and published time; author from twitter:data1, not the profile URL', () => {
    expect(meta.title).toBe('Why Municipal Broadband Works');
    expect(meta.publication).toBe('Wired Towns');
    expect(meta.url).toBe('https://wiredtowns.example.net/posts/why-municipal-broadband-works/');
    expect(meta.date).toEqual({ year: 2022, month: 11, day: 30 });
    expect(meta.authors).toEqual([{ name: 'Jordan Lee', qual: '' }]);
  });

  it('drops "Read more" and "Share this post"', () => {
    expect(paragraphs).toHaveLength(2);
    for (const p of paragraphs) expect(p).not.toMatch(JUNK);
  });
});

describe('page with no metadata', () => {
  const { meta, paragraphs } = extractArticle(page('no-metadata.html'), 'https://notes.example.com/a', now);

  it('leaves the missing fields empty; the publication falls back to the domain', () => {
    expect(meta.authors).toEqual([]);
    expect(meta.date).toBeNull();
    expect(meta.title).toBe('');
    expect(meta.publication).toBe('notes.example.com');
    expect(meta.url).toBe('https://notes.example.com/a');
  });

  it('keeps the two prose paragraphs, not the short label', () => {
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs[0]).toMatch(/^Groundwater depletion/);
  });
});

describe('PDF-style pasted text', () => {
  const paras = cleanPastedText(page('pdf-paste.txt'));

  it('joins hard-wrapped lines, de-hyphenates, drops page numbers and running headers', () => {
    expect(paras).toEqual([
      "The decline of verification regimes has made states less confident that rivals are complying with their commitments. Without on-site inspection, each side assumes the worst about the other's stockpile.",
      'This dynamic is not new. During the late Cold War, the INF Treaty succeeded precisely because inspectors could count missiles at the factory gate. Today no such access exists.',
      'Restoring verification will require new tools, including satellite imagery and open-source monitoring, that do not depend on the goodwill of the inspected party.',
      'Policymakers should fund these tools now, before the next crisis makes cooperation impossible.',
      'Analysts at several universities have already shown that commercial imagery can detect new missile bases within weeks of construction.',
    ]);
  });
});

describe('name, byline and date helpers', () => {
  it('cleans names', () => {
    expect(cleanName('By JOHN SMITH')).toBe('John Smith');
    expect(cleanName('Smith, John A.')).toBe('John A. Smith');
    expect(cleanName('Prof. Ann Lee, PhD')).toBe('Ann Lee');
    expect(splitNames('By Ann Smith, Bo Jones and Cy Lee')).toEqual(['Ann Smith', 'Bo Jones', 'Cy Lee']);
    expect(splitNames('ANN SMITH & BO JONES')).toEqual(['Ann Smith', 'Bo Jones']);
  });

  it('reads a byline with a qual and one with a date', () => {
    expect(parseBylineText('By Ann Smith, Professor of Law at Yale')).toMatchObject({ names: ['Ann Smith'], qual: 'Professor of Law at Yale' });
    expect(parseBylineText('By Ann Smith and Bo Jones | March 3, 2024').names).toEqual(['Ann Smith', 'Bo Jones']);
  });

  it('reads a qual from a bio sentence', () => {
    expect(qualFromBio('Jane Doe is an associate professor of history at Rice University. She writes…', 'Jane Doe')).toBe('Associate professor of history at Rice University');
  });

  it('parses loose dates', () => {
    expect(parseLooseDate('2024-03-05T10:00:00Z')).toEqual({ year: 2024, month: 3, day: 5 });
    expect(parseLooseDate('2023/09')).toEqual({ year: 2023, month: 9, day: null });
    expect(parseLooseDate('Published March 4, 2025')).toEqual({ year: 2025, month: 3, day: 4 });
    expect(parseLooseDate('nothing here')).toBeNull();
  });

  it('strips a site suffix but not a headline dash', () => {
    expect(stripSiteSuffix('Big Story | The Site', 'The Site')).toBe('Big Story');
    expect(stripSiteSuffix('War in Ukraine — what comes next', '')).toBe('War in Ukraine — what comes next');
    expect(stripSiteSuffix('A Long Paper Title - Journal of X - Volume 4, Issue 2', '')).toBe('A Long Paper Title');
  });
});

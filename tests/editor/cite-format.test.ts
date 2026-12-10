/**
 * The standard cite style (team formatting guide) and the cite URL sanitizer.
 * All names, outlets and addresses here are invented.
 */
import { describe, expect, it } from 'vitest';
import {
  buildStandardCite,
  longDateText,
  oralDateToken,
  isTimeSensitive,
  journalPublication,
  trimQual,
  type CiteFields,
} from '../../src/editor/cite-format.js';
import { isTrackingParam, sanitizeCiteUrl, sanitizeUrlsInText } from '../../src/editor/cite-url.js';

const NOW = new Date(2026, 11, 8); // December 8, 2026

const base = (over: Partial<CiteFields> = {}): CiteFields => ({
  authors: [{ name: 'Mara Quill', qual: 'Undergraduate student at Fenwick University' }],
  date: { year: 2025, month: 4, day: 28 },
  title: 'Debate Team Wins Big, Led by Coach Ortiz',
  publication: 'The Lantern',
  url: 'https://lantern.example/debate-wins/',
  ...over,
});

const marked = (c: { text: string; markFrom: number; markTo: number }) => c.text.slice(c.markFrom, c.markTo);

describe('buildStandardCite', () => {
  it('one author: the template, curly marks, oral cite marked alone', () => {
    const c = buildStandardCite(base(), NOW);
    expect(c.text).toBe(
      'Mara Quill ’25. Undergraduate student at Fenwick University. “Debate Team Wins Big, Led by Coach Ortiz.” The Lantern. April 28, 2025. https://lantern.example/debate-wins/.',
    );
    expect(marked(c)).toBe('Quill ’25');
    expect(c.text.slice(c.urlAt, c.urlAt + c.url.length)).toBe('https://lantern.example/debate-wins/');
  });

  it('two authors: the second follows the first one’s quals, no ampersand', () => {
    const c = buildStandardCite(base({ authors: [{ name: 'Mara Quill', qual: 'Student at Fenwick' }, { name: 'Ivo Brandt', qual: 'Student at Calder College' }] }), NOW);
    expect(c.text.startsWith('Mara Quill ’25. Student at Fenwick. Ivo Brandt. Student at Calder College. “Debate')).toBe(true);
    expect(c.text).not.toContain('&');
    expect(marked(c)).toBe('Quill ’25');
  });

  it('three authors, and a second author with no quals', () => {
    const c = buildStandardCite(
      base({
        authors: [
          { name: 'Mara Quill', qual: 'Student at Fenwick' },
          { name: 'Ivo Brandt', qual: '' },
          { name: 'Tess Arden', qual: 'Student at Lyle High School' },
        ],
      }),
      NOW,
    );
    // The default leaves missing quals out (the placeholder is an option).
    expect(c.text.startsWith('Mara Quill ’25. Student at Fenwick. Ivo Brandt. Tess Arden. Student at Lyle High School. “Debate')).toBe(true);
    expect(c.text).not.toContain('et. al.');
  });

  it('four or more authors: three listed, then "et. al."', () => {
    const authors = ['Mara Quill', 'Ivo Brandt', 'Tess Arden', 'Ken Osei', 'Lu Fen'].map((name, i) => ({ name, qual: `Role ${i + 1}` }));
    const c = buildStandardCite(base({ authors }), NOW);
    expect(c.text.startsWith('Mara Quill ’25. Role 1. Ivo Brandt. Role 2. Tess Arden. Role 3. et. al. “Debate')).toBe(true);
    expect(c.text).not.toContain('Ken Osei');
    // moreAuthors adds it even with three listed.
    expect(buildStandardCite(base({ moreAuthors: true }), NOW).text).toContain('Fenwick University. et. al. “Debate');
  });

  it('time sensitive: within the previous two months the oral cite uses month-day', () => {
    const c = buildStandardCite(base({ date: { year: 2026, month: 11, day: 9 } }), NOW);
    expect(marked(c)).toBe('Quill ’11-9');
    expect(c.text).toContain('November 9, 2026.');
    expect(marked(buildStandardCite(base({ date: { year: 2026, month: 10, day: 8 } }), NOW))).toBe('Quill ’10-8');
    expect(marked(buildStandardCite(base({ date: { year: 2026, month: 10, day: 7 } }), NOW))).toBe('Quill ’26');
    // Month and year only, or a future date, is never time sensitive.
    expect(marked(buildStandardCite(base({ date: { year: 2026, month: 11, day: null } }), NOW))).toBe('Quill ’26');
    expect(isTimeSensitive({ year: 2026, month: 12, day: 25 }, NOW)).toBe(false);
  });

  it('date element: full month name, month + year, or year', () => {
    expect(longDateText({ year: 2025, month: 4, day: 28 })).toBe('April 28, 2025');
    expect(longDateText({ year: 2021, month: 3, day: null })).toBe('March 2021');
    expect(longDateText({ year: 2023, month: null, day: null })).toBe('2023');
    expect(buildStandardCite(base({ date: { year: 2021, month: 3, day: null } }), NOW).text).toContain(' March 2021. https');
  });

  it('journal: vol. / no. / p. in the publication, the DOI link as the URL', () => {
    const c = buildStandardCite(
      base({
        kind: 'journal',
        authors: [{ name: 'Hal Verity', qual: 'Professor of Ecology at Westbrook University' }],
        date: { year: 2023, month: null, day: null },
        title: 'Reef Recovery After Bleaching',
        publication: 'Journal of Marine Systems',
        volume: '41',
        issue: '2',
        pages: '112-130',
        doi: '10.5555/jms.2023.0412',
        url: 'https://publisher.example/article/123?utm_source=feed',
      }),
      NOW,
    );
    expect(c.text).toBe(
      'Hal Verity ’23. Professor of Ecology at Westbrook University. “Reef Recovery After Bleaching.” Journal of Marine Systems, vol. 41, no. 2, p. 112–130. 2023. https://doi.org/10.5555/jms.2023.0412.',
    );
    expect(journalPublication('Law Quarterly', '70')).toBe('Law Quarterly, vol. 70');
    expect(journalPublication('Law Quarterly, vol. 9', '70')).toBe('Law Quarterly, vol. 9');
  });

  it('book: chapter title quoted, the book as publication, Ch. / p. instead of a URL', () => {
    const ch = buildStandardCite(
      base({
        kind: 'book',
        authors: [{ name: 'Priya Natarajan', qual: 'Professor of Law at Eastvale Law School' }],
        date: { year: 2021, month: null, day: null },
        title: 'The Treaty Clause in Practice',
        publication: 'Eastvale University Press',
        chapter: '4',
        url: 'https://books.example/x',
      }),
      NOW,
    );
    expect(ch.text).toBe(
      'Priya Natarajan ’21. Professor of Law at Eastvale Law School. “The Treaty Clause in Practice.” Eastvale University Press. 2021. Ch. 4.',
    );
    expect(ch.urlAt).toBe(-1);
    const pages = buildStandardCite(base({ kind: 'book', authors: [{ name: 'Owen Hale', qual: '' }], date: { year: 2020, month: null, day: null }, title: 'Ending Pacts', publication: 'A Guide to Pacts', bookPages: '48', url: '' }), NOW);
    expect(pages.text).toBe('Owen Hale ’20. “Ending Pacts.” A Guide to Pacts. 2020. p. 48.');
  });

  it('court case: judge as author, unquoted case name, reporter + court', () => {
    const c = buildStandardCite(
      {
        kind: 'court',
        authors: [{ name: 'Rosa Lindqvist', qual: 'Judge of the Court of Appeals' }],
        date: { year: 2019, month: null, day: null },
        title: 'Avery v. Morrow',
        publication: '',
        reporter: '912 F.3d 220',
        court: 'Court of Appeals for the Ninth Circuit',
        url: '',
      },
      NOW,
    );
    expect(c.text).toBe('Rosa Lindqvist ’19. Judge of the Court of Appeals. Avery v. Morrow. 912 F.3d 220, Court of Appeals for the Ninth Circuit. 2019.');
    expect(marked(c)).toBe('Lindqvist ’19');
    // An old case keeps two digits ("’56").
    expect(oralDateToken({ year: 1956, month: null, day: null }, NOW)).toBe('’56');
    // No judge: the court is the author and the oral cite.
    const court = buildStandardCite({ kind: 'court', authors: [], date: { year: 1999, month: null, day: null }, title: 'Ex parte Pell Co.', publication: '', reporter: '512 A.2d 880', court: 'Supreme Court of Vermont', url: '' }, NOW);
    expect(court.text).toBe('Supreme Court of Vermont ’99. Ex parte Pell Co. 512 A.2d 880, Supreme Court of Vermont. 1999.');
    expect(marked(court)).toBe('Supreme Court of Vermont ’99');
  });

  it('missing pieces are dropped (quals too, by default); no author → publication is the oral cite', () => {
    const noAuthor = buildStandardCite(base({ authors: [] }), NOW);
    expect(noAuthor.text).toBe('The Lantern ’25. “Debate Team Wins Big, Led by Coach Ortiz.” April 28, 2025. https://lantern.example/debate-wins/.');
    expect(marked(noAuthor)).toBe('The Lantern ’25');
    const bare = buildStandardCite({ authors: [{ name: 'Mara Quill', qual: '' }], date: null, title: '', publication: '', url: '' }, NOW);
    expect(bare.text).toBe('Mara Quill.');
    expect(bare.text).not.toMatch(/n\.d\.|undefined|null|“”/);
    expect(marked(bare)).toBe('Quill');
  });

  it('a title ending in ? keeps it in place of the period; quotes are not doubled', () => {
    expect(buildStandardCite(base({ title: '“Does Nature Have Rights?”' }), NOW).text).toContain('“Does Nature Have Rights?” The Lantern.');
  });

  it('particles stay with the last name in the oral cite', () => {
    expect(marked(buildStandardCite(base({ authors: [{ name: 'Alba van Dijk', qual: '' }] }), NOW))).toBe('van Dijk ’25');
  });
});

describe('trimQual', () => {
  it('keeps the first two roles and stays short', () => {
    expect(trimQual('Professor of Law; Director of the Center; Editor of the Review; Author of six books')).toBe('Professor of Law, Director of the Center');
    const long = `Senior Fellow at the Example Institute, ${'adviser to many groups and boards, '.repeat(8)}author`;
    expect(trimQual(long).length).toBeLessThanOrEqual(160);
    expect(trimQual('Reporter.')).toBe('Reporter');
  });
});

describe('sanitizeCiteUrl', () => {
  // The guide's three bad → good patterns, re-created with invented sites.
  it('drops utm parameters and a text fragment', () => {
    expect(
      sanitizeCiteUrl('https://www.newsdesk.example/news/2025/04/11/arms-race-00278790?utm_source=newsdesk_email#:~:text=He%20fears%20weapons%2C%20so%20why'),
    ).toBe('https://www.newsdesk.example/news/2025/04/11/arms-race-00278790');
  });

  it('drops an &utm tail glued onto the path (and &amp; from HTML)', () => {
    expect(
      sanitizeCiteUrl('https://www.lawcenter.example/research/what-courts-can-do&amp;utm_campaign=Update_20250411&amp;utm_term=Courts%20and%20Law#:~:text=Courts%20possess%20tools'),
    ).toBe('https://www.lawcenter.example/research/what-courts-can-do');
  });

  it('drops mod, page=1 and shareToken', () => {
    expect(sanitizeCiteUrl('https://www.ledger.example/politics/debt-limit-2c45575d?mod=hp_lead_pos1&page=1&shareToken=ST-7e3d2efb-c236')).toBe(
      'https://www.ledger.example/politics/debt-limit-2c45575d',
    );
  });

  it('drops other trackers but keeps parameters that identify the content', () => {
    expect(sanitizeCiteUrl('https://site.example/article.php?id=42&fbclid=abc&gclid=x&mc_cid=1&mc_eid=2&ref=tw&cmpid=rss&smid=nytcore')).toBe(
      'https://site.example/article.php?id=42',
    );
    expect(sanitizeCiteUrl('https://www.youtube.com/watch?v=abc123&si=TRACK&feature=shared')).toBe('https://www.youtube.com/watch?v=abc123');
    expect(sanitizeCiteUrl('https://blog.example/?p=981&utm_medium=social')).toBe('https://blog.example/?p=981');
    expect(sanitizeCiteUrl('https://site.example/a?page=2')).toBe('https://site.example/a?page=2');
    // A real anchor stays; a text directive after it goes.
    expect(sanitizeCiteUrl('https://site.example/report#section-3:~:text=foo')).toBe('https://site.example/report#section-3');
    // GitHub's ref names a branch.
    expect(sanitizeCiteUrl('https://github.com/acme/tool/blob/x.md?ref=main')).toBe('https://github.com/acme/tool/blob/x.md?ref=main');
  });

  it('trims trailing junk and normalizes DOIs; leaves non-URLs alone', () => {
    expect(sanitizeCiteUrl('https://site.example/a?utm_source=x&')).toBe('https://site.example/a');
    expect(sanitizeCiteUrl('https://site.example/a/.')).toBe('https://site.example/a/');
    expect(sanitizeCiteUrl('https://en.wiki.example/wiki/Foo_(bar)')).toBe('https://en.wiki.example/wiki/Foo_(bar)');
    expect(sanitizeCiteUrl('doi:10.5555/abc.123')).toBe('https://doi.org/10.5555/abc.123');
    expect(sanitizeCiteUrl('https://dx.doi.org/10.5555/abc.123')).toBe('https://doi.org/10.5555/abc.123');
    expect(sanitizeCiteUrl('Ch. 4')).toBe('Ch. 4');
    expect(sanitizeCiteUrl('')).toBe('');
  });

  it('a glued tail with a content parameter is left alone', () => {
    expect(sanitizeCiteUrl('https://site.example/a&id=3')).toBe('https://site.example/a&id=3');
  });

  it('tracking checks are case-insensitive', () => {
    expect(isTrackingParam('UTM_Source')).toBe(true);
    expect(isTrackingParam('ShareToken')).toBe(true);
    expect(isTrackingParam('id')).toBe(false);
  });

  it('sanitizes every address in a cite, keeping sentence punctuation', () => {
    expect(sanitizeUrlsInText('Pub. 2025. https://x.example/a?utm_source=y. Next')).toBe('Pub. 2025. https://x.example/a. Next');
    expect(sanitizeUrlsInText('(see https://x.example/a?fbclid=1)')).toBe('(see https://x.example/a)');
  });
});

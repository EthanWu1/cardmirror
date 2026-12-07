/**
 * Smart Cite Help — the cite parser against a fixture set of real-world
 * cite shapes (all names and sources are made up or public-figure-free).
 */
import { describe, expect, it } from 'vitest';
import {
  expandTwoDigitYear,
  findDates,
  findUrls,
  formatCiteDate,
  formatShortYear,
  joinShortNames,
  parseCite,
  titleCaseName,
} from '../../src/editor/cite-parse.js';

const NOW = new Date(2026, 11, 7);
const parse = (t: string, marked?: Array<[number, number]>) => parseCite(t, { now: NOW, marked });

interface Fixture {
  cite: string;
  short?: string | null; // expected short-cite text (null = none)
  authors?: string[];
  year?: number | null;
  inline?: boolean;
  author?: string | null;
  title?: string | null;
  hasSource?: boolean;
  source?: string | null;
  urls?: number;
  access?: boolean;
  noDate?: boolean;
  urlOnly?: boolean;
  pubYear?: number | null;
  signature?: string;
}

const FIXTURES: Fixture[] = [
  // ---- lead (Verbatim) short cites
  { cite: 'Smith 20 [John Smith, Professor of Law at Example University, "The Long Peace," Example Law Review, 3-4-2020, https://example.edu/peace, accessed 5-6-2021]', short: 'Smith 20', authors: ['Smith'], year: 2020, inline: false, author: 'John Smith', title: 'The Long Peace', hasSource: true, source: 'Example Law Review', urls: 1, access: true, pubYear: 2020 },
  { cite: 'Smith 20 (John Smith, Professor of Law, "The Long Peace," Example Law Review, March 4, 2020)', short: 'Smith 20', year: 2020, author: 'John Smith', title: 'The Long Peace', urls: 0, pubYear: 2020 },
  { cite: "Smith '20 [John Smith, \"Title Here,\" Example Times, 2020]", short: "Smith '20", year: 2020, title: 'Title Here', hasSource: true },
  { cite: 'Smith 2020 [John Smith, "Title Here," Example Times, 2020]', short: 'Smith 2020', year: 2020 },
  { cite: 'Smith & Jones 19 [Ann Smith and Bo Jones, fellows at the Example Institute, "Grid Risk," Policy Brief, 2019, https://example.org/grid]', short: 'Smith & Jones 19', authors: ['Smith', 'Jones'], year: 2019, author: 'Ann Smith and Bo Jones', urls: 1 },
  { cite: 'Smith and Jones 19 [Ann Smith and Bo Jones, "Grid Risk," 2019]', short: 'Smith and Jones 19', authors: ['Smith', 'Jones'], year: 2019 },
  { cite: 'Smith et al. 21 [Ann Smith, Bo Jones, and Cy Lee, "Many Hands," Example Journal of Policy, vol. 3, 2021, pp. 1-20]', short: 'Smith et al. 21', authors: ['Smith'], year: 2021, title: 'Many Hands', hasSource: true },
  { cite: 'Smith et al 21 [Ann Smith et al., "Many Hands," 2021]', short: 'Smith et al 21', year: 2021 },
  { cite: 'Van Buren 18 [Martin Van Buren, historian, "Old Things," Example Press, 2018]', short: 'Van Buren 18', authors: ['Van Buren'], year: 2018, inline: false },
  { cite: "O'Neil 22 [Cathy O'Neil, data scientist, \"Weapons,\" Example Books, 2022]", short: "O'Neil 22", authors: ["O'Neil"], year: 2022 },
  { cite: 'Smith-Jones 17 [Kay Smith-Jones, "Hyphens," Example Review, 2017]', short: 'Smith-Jones 17', authors: ['Smith-Jones'], year: 2017 },
  { cite: 'al-Rashid 23 [Omar al-Rashid, "Water Wars," Example Affairs, 2023]', short: 'al-Rashid 23', authors: ['al-Rashid'], year: 2023 },
  { cite: 'SMITH 20 [JOHN SMITH, PROFESSOR, "TITLE," EXAMPLE REVIEW, 2020]', short: 'SMITH 20', authors: ['SMITH'], year: 2020 },
  { cite: 'CBO 21 [Congressional Budget Office, "The Budget Outlook," 2021, https://cbo.example.gov/outlook]', short: 'CBO 21', authors: ['CBO'], year: 2021, urls: 1 },
  { cite: 'Human Rights Watch 20 [Human Rights Watch, "Report Title," 2020]', source: null, short: 'Human Rights Watch 20', authors: ['Human Rights Watch'], inline: false },
  { cite: 'Kant 1785 [Immanuel Kant, "Groundwork," 1785]', short: 'Kant 1785', year: 1785 },
  { cite: 'Smith 9/23 [John Smith, "Fresh News," Example Post, 9/23/2026, https://example.com/news]', short: 'Smith 9/23', year: null, pubYear: 2026 },
  { cite: 'Smith 09 [John Smith, "Old," 2009]', short: 'Smith 09', year: 2009 },
  { cite: 'Smith 26 [John Smith, "Now," Example Wire, December 1, 2026]', short: 'Smith 26', year: 2026 },
  { cite: 'Smith 99 [John Smith, "Last Century," 1999]', short: 'Smith 99', year: 1999 },
  { cite: 'Smith n.d. [John Smith, "Undated Page," Example Org, https://example.org/page]', short: 'Smith n.d.', year: null, noDate: true },
  { cite: 'Smith 20, John Smith is a professor at Example University, "Title," Example Review, 2020', short: 'Smith 20', author: 'John Smith', title: 'Title' },
  { cite: 'Smith 20 — John Smith, reporter, "Title," Example Daily, 1/2/2020', short: 'Smith 20', author: 'John Smith', pubYear: 2020 },
  { cite: 'Smith 20 [John Smith, "Title," Example Review, 2020] //EW', short: 'Smith 20', signature: '//EW' },
  { cite: 'Smith 20 [John Smith, "Title," Example Review, 2020, https://example.com/a] // AJ', signature: '// AJ', urls: 1 },
  { cite: 'Smith 20[John Smith, "No Space," 2020]', short: 'Smith 20', year: 2020 },

  // ---- inline (AI creator) short cites
  { cite: 'Michael Townsend 25, Senior Fellow at the Example Center, "Budget Talk," Example Policy, 5/1/2025, https://example.org/budget', short: 'Michael Townsend 25', authors: ['Townsend'], year: 2025, inline: true, author: 'Michael Townsend', hasSource: true, source: 'Example Policy', urls: 1 },
  { cite: 'Laura Weiss & John Bresnahan 3/26, reporters at Example News, "Hill Talk," Example News, 3/26/2026, https://example.com/hill', short: 'Laura Weiss & John Bresnahan 3/26', authors: ['Weiss', 'Bresnahan'], inline: true, pubYear: 2026 },
  { cite: 'Carla Norrlof et al. 24, professor at Example University, "Dollar Power," Example Affairs, 2024', short: 'Carla Norrlof et al. 24', authors: ['Norrlof'], inline: true, year: 2024 },
  { cite: 'J. D. Tuccille 23, Contributing Editor at Example.com, "Shutdown Theater," Example Mag, 9/25/23, https://example.com/2023/09/25/shutdown/', authors: ['Tuccille'], inline: true, year: 2023, pubYear: 2023, urls: 1 },
  { cite: 'Robert N. Stavins 18, Professor of Energy, "Environmental Economics," Example Dictionary of Economics, Example Press, 2018, pp. 3782-3795', authors: ['Stavins'], inline: true, year: 2018 },
  { cite: 'Yael Parag & Sarah Darby 9, Parag is a dean; Darby is an associate professor, "Consumer Relations," Energy Policy, vol. 37, no. 10, 10/01/2009', authors: ['Parag', 'Darby'], year: 2009, inline: true, pubYear: 2009 },

  // ---- no short cite (malformed)
  { cite: 'John Smith, Professor of Law, "The Long Peace," Example Law Review, 2020, https://example.edu/peace', short: null, author: 'John Smith', title: 'The Long Peace', pubYear: 2020, urls: 1 },
  { cite: '[John Smith, "Bracket First," Example Review, 2020]', short: null, author: 'John Smith', pubYear: 2020 },
  { cite: '"An Untitled Author Piece," Example Times, June 2019, https://example.com/x', short: null, author: null, title: 'An Untitled Author Piece', hasSource: true, source: 'Example Times', pubYear: 2019 },
  { cite: 'Professor at Example University, explains things, 2018', short: null, author: null, pubYear: 2018 },
  { cite: 'In 2020, the government did a thing', short: null },

  // ---- URL-only and URL shapes
  { cite: 'https://www.example.com/2020/03/03/article-title', short: null, urlOnly: true, urls: 1 },
  { cite: '[https://example.org/report.pdf]', short: null, urlOnly: true, urls: 1 },
  { cite: 'https://example.com/a accessed 3-4-2021', urlOnly: true, access: true },
  { cite: 'example.com/news/story-123', urlOnly: true, urls: 1 },
  { cite: 'Smith 20 [John Smith, "DOI Piece," Example Journal, 2020, doi:10.1234/abcd.5678]', urls: 1 },
  { cite: 'Smith 20 [John Smith, "Two Links," 2020, https://a.example.com/x, https://b.example.com/y]', urls: 2 },

  // ---- dates
  { cite: 'Smith 20 [John Smith, "Season," Example Quarterly, Spring 2020]', pubYear: 2020, hasSource: true },
  { cite: 'Smith 20 [John Smith, "ISO," Example Review, 2020-03-04, Date Accessed: 2021-01-02]', pubYear: 2020, access: true },
  { cite: 'Smith 20 [John Smith, "Day Month," Example Review, 4 March 2020, DOA 1/2/21]', pubYear: 2020, access: true },
  { cite: 'Smith 20 [John Smith, "Retrieved," Example Review, Mar. 4, 2020, retrieved on 2021-01-02]', pubYear: 2020, access: true },
  { cite: 'Smith 35 [John Smith, "Future," Example Review, 2035]', year: 1935, pubYear: 2035 },
  { cite: 'Smith 20 [John Smith, "No Date Given," Example Review, n.d.]', noDate: true, pubYear: null },
  { cite: 'Smith 20 [John Smith, "Undated," Example Review, undated]', noDate: true },
];

describe('parseCite fixtures', () => {
  it('has a broad fixture set', () => {
    expect(FIXTURES.length).toBeGreaterThanOrEqual(40);
  });
  for (const f of FIXTURES) {
    it(f.cite.slice(0, 70), () => {
      const p = parse(f.cite);
      if (f.short !== undefined) expect(p.short?.text ?? null).toBe(f.short);
      if (f.authors !== undefined) expect(p.short?.authors).toEqual(f.authors);
      if (f.year !== undefined) expect(p.short?.year ?? null).toBe(f.year);
      if (f.inline !== undefined) expect(p.short?.inline).toBe(f.inline);
      if (f.author !== undefined) expect(p.author).toBe(f.author);
      if (f.title !== undefined) expect(p.title?.text ?? null).toBe(f.title);
      if (f.hasSource !== undefined) expect(!!(p.source || p.title || p.urls.length)).toBe(f.hasSource);
      if (f.source !== undefined) expect(p.source).toBe(f.source);
      if (f.urls !== undefined) expect(p.urls.length).toBe(f.urls);
      if (f.access !== undefined) expect(!!p.accessDate).toBe(f.access);
      if (f.noDate !== undefined) expect(!!p.noDate).toBe(f.noDate);
      if (f.urlOnly !== undefined) expect(p.urlOnly).toBe(f.urlOnly);
      if (f.pubYear !== undefined) expect(p.pubDate?.year ?? null).toBe(f.pubYear);
      if (f.signature !== undefined) expect(p.signature?.text).toBe(f.signature);
    });
  }
});

describe('parseCite stays fast on adversarial input', () => {
  const N = 10_000;
  const shapes: Array<[string, string]> = [
    ['particles', 'Van '.repeat(N / 4)],
    ['particle names', 'Van De '.repeat(N / 7) + 'x'],
    ['initials', 'A. '.repeat(N / 3)],
    ['capital words', 'Aaa '.repeat(N / 4) + ','],
    ['names and connectors', 'John Smith & '.repeat(N / 13)],
    ['name segment', `[${'John Smith and '.repeat(N / 15)}, "T," 2020]`],
    ['dotted host', `${'a.'.repeat(N / 2)}`],
    ['dotted host words', `${'ab-cd.'.repeat(N / 6)}com`],
    ['digits', '1/'.repeat(N / 2)],
    ['quotes', '“'.repeat(N)],
    ['commas', ', '.repeat(N / 2)],
    ['slashes', '//'.repeat(N / 2)],
    ['hyphen words', 'Aa-'.repeat(N / 3) + ' 20'],
    ['long url', `https://example.com/${'a'.repeat(N)}`],
    ['access keywords', 'accessed '.repeat(N / 9)],
    ['n.d. runs', 'n.d. '.repeat(N / 5)],
    ['short cites', 'Smith 20 '.repeat(N / 9)],
    ['month words', 'March '.repeat(N / 6) + '2020'],
    ['spaces', `Smith 20${' '.repeat(N)}x`],
  ];
  for (const [name, text] of shapes) {
    it(`${name} (${text.length} chars) parses in < 50 ms`, () => {
      const marked: Array<[number, number]> = [[0, text.length]];
      parseCite(text.slice(0, 200), { now: NOW }); // warm the regexes
      const t0 = performance.now();
      parseCite(text, { now: NOW, marked });
      expect(performance.now() - t0).toBeLessThan(50);
    });
  }
});

describe('parseCite details', () => {
  it('mark ranges: lead covers name + date; inline skips first names', () => {
    const lead = parse('Smith & Jones 19 [x]');
    expect(lead.short!.markRanges).toEqual([[0, 16]]);
    const t = 'Laura Weiss & John Bresnahan 3/26, reporters';
    const inl = parse(t);
    const ranges = inl.short!.markRanges.map(([a, b]) => t.slice(a, b));
    expect(ranges).toEqual(['Weiss & ', 'Bresnahan 3/26']);
    const one = 'Michael Townsend 25, fellow';
    expect(parse(one).short!.markRanges.map(([a, b]) => one.slice(a, b))).toEqual(['Townsend 25']);
  });

  it('falls back to the cite-marked run for odd short cites', () => {
    const t = 'smith 20 [john smith, "lowercase," 2020]';
    expect(parse(t).short).toBeNull();
    const p = parse(t, [[0, 8]]);
    expect(p.short?.text).toBe('smith 20');
    expect(p.short?.year).toBe(2020);
  });

  it('long cite starts after the separator', () => {
    const p = parse('Smith 20 [John Smith, "T," 2020]');
    expect(p.long.startsWith('[John')).toBe(true);
    expect(p.lastNames).toEqual(['Smith']);
  });

  it('URL trailing punctuation is not part of the URL', () => {
    expect(findUrls('see https://example.com/a. next').map((u) => u.text)).toEqual(['https://example.com/a']);
    expect(findUrls('(https://example.com/a)').map((u) => u.text)).toEqual(['https://example.com/a']);
  });

  it('dates skip URLs', () => {
    const t = 'https://example.com/2020/03/04/x, 5-6-2021';
    const urls = findUrls(t);
    expect(findDates(t, urls).map((d) => d.year)).toEqual([2021]);
  });

  it('two-digit years resolve to the nearest non-future century', () => {
    expect(expandTwoDigitYear(26, 2026)).toBe(2026);
    expect(expandTwoDigitYear(27, 2026)).toBe(2027);
    expect(expandTwoDigitYear(28, 2026)).toBe(1928);
  });

  it('formats short years and dates', () => {
    expect(formatShortYear(2020, 'yy', 2026)).toBe('20');
    expect(formatShortYear(2009, 'yy', 2026)).toBe('09');
    expect(formatShortYear(2020, 'apos', 2026)).toBe("'20");
    expect(formatShortYear(2020, 'yyyy', 2026)).toBe('2020');
    expect(formatShortYear(1910, 'yy', 2026)).toBe('1910');
    // A future year never shrinks to a token that reads as last century.
    expect(formatShortYear(2035, 'yy', 2026)).toBe('2035');
    expect(formatShortYear(2027, 'apos', 2026)).toBe("'27");
    const d = { year: 2026, month: 12, day: 7 };
    expect(formatCiteDate(d, 'mdy-dash')).toBe('12-7-2026');
    expect(formatCiteDate(d, 'mdy-slash')).toBe('12/7/2026');
    expect(formatCiteDate(d, 'iso')).toBe('2026-12-07');
    expect(formatCiteDate(d, 'long')).toBe('December 7, 2026');
  });

  it('joins and title-cases names', () => {
    expect(joinShortNames(['Smith'], false)).toBe('Smith');
    expect(joinShortNames(['Smith', 'Jones'], false)).toBe('Smith & Jones');
    expect(joinShortNames(['Smith', 'Jones', 'Lee'], false)).toBe('Smith et al.');
    expect(joinShortNames(['Smith'], true)).toBe('Smith et al.');
    expect(titleCaseName("O'NEIL")).toBe("O'Neil");
    expect(titleCaseName('SMITH-JONES')).toBe('Smith-Jones');
  });
});

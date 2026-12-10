// @vitest-environment jsdom
/**
 * "More from this author" and "Newer work citing this" (author-works.ts,
 * author-ui.ts): the OpenAlex author pick, the works and citing-works
 * parsers, the request URLs (nothing about the user in them), and the panel
 * a row opens. All names, institutions and works are invented; the fetcher
 * is a fake, nothing goes online.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../src/editor/toast.js', () => ({ showToast: vi.fn() }));

import { EditorState } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { schema } from '../../src/schema/index.js';
import {
  affiliationMatch,
  findAuthor,
  nameMatch,
  newestCiting,
  openAlexAuthorSearchUrl,
  openAlexAuthorWorksUrl,
  openAlexCitingNewestUrl,
  parseAuthorCandidates,
  parseNewestWorks,
  pickAuthor,
  worksOfAuthor,
  type AuthorCandidate,
} from '../../src/editor/research/author-works.js';
import { citingButton, moreFromAuthorButton, workLine } from '../../src/editor/research/author-ui.js';
import { RateLimiter, newHandle } from '../../src/editor/research/research-api.js';
import type { FetchResult } from '../../src/editor/card-resolve.js';

const noWait = (): RateLimiter => {
  let t = 0;
  return new RateLimiter({
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
  });
};

const AUTHORS = JSON.stringify({
  results: [
    {
      id: 'https://openalex.org/A111',
      display_name: 'Mara Quill',
      works_count: 40,
      cited_by_count: 900,
      last_known_institutions: [{ display_name: 'Northfield University' }],
      affiliations: [{ institution: { display_name: 'Northfield University' } }, { institution: { display_name: 'Lakeside College' } }],
    },
    {
      id: 'https://openalex.org/A222',
      display_name: 'Mara J. Quill',
      works_count: 55,
      cited_by_count: 300,
      last_known_institutions: [{ display_name: 'Massachusetts Institute of Technology' }],
      affiliations: [],
    },
    { id: 'https://openalex.org/A333', display_name: 'Peter Quill', works_count: 500, last_known_institutions: [] },
    { id: 'not-an-id', display_name: 'Broken Row' },
    'junk',
  ],
});

const work = (id: string, title: string, date: string, extra: Record<string, unknown> = {}) => ({
  id: `https://openalex.org/${id}`,
  title,
  publication_date: date,
  authorships: [{ author: { display_name: 'Mara Quill', id: 'https://openalex.org/A111' }, institutions: [{ display_name: 'Northfield University' }] }],
  primary_location: { source: { display_name: 'Journal of Examples', type: 'journal' }, landing_page_url: `https://journal.example/${id}` },
  ...extra,
});

const WORKS = JSON.stringify({
  results: [
    work('W1', 'Older Findings on Grain Storage', '2019-03-01'),
    work('W2', 'Newest Findings on Grain Storage', '2025-11-20', {
      best_oa_location: { is_oa: true, pdf_url: 'https://repo.example/w2.pdf', source: { display_name: 'Example Repository' } },
    }),
    work('W3', 'Middle Findings', '2022-06-15', { doi: 'https://doi.org/10.1000/w3' }),
    { id: 'https://openalex.org/W4' },
  ],
});

const cand = (id: string, name: string, institutions: string[], worksCount: number): AuthorCandidate => ({ id, name, institutions, worksCount, citedBy: 0 });

describe('OpenAlex author pick', () => {
  it('reads candidates and skips unreadable rows', () => {
    const c = parseAuthorCandidates(AUTHORS);
    expect(c.map((x) => x.id)).toEqual(['A111', 'A222', 'A333']);
    expect(c[0]!.institutions).toEqual(['Northfield University', 'Lakeside College']);
    expect(parseAuthorCandidates('not json')).toEqual([]);
    expect(parseAuthorCandidates('{"results": 5}')).toEqual([]);
  });

  it('matches names by surname, then first name or initial', () => {
    expect(nameMatch('Mara Quill', 'Mara Quill')).toBe(2);
    expect(nameMatch('M. Quill', 'Mara Quill')).toBe(1);
    expect(nameMatch('Mara Quill', 'M Quill')).toBe(1);
    expect(nameMatch('Quill', 'Mara Quill')).toBe(1);
    expect(nameMatch('Mara Quill', 'Peter Quill')).toBe(-1);
    expect(nameMatch('Mara Quill', 'Mara Quillen')).toBe(-1);
  });

  it('prefers the institution named in the quals, by words or acronym', () => {
    const c = parseAuthorCandidates(AUTHORS);
    expect(affiliationMatch({ name: 'Mara Quill', quals: 'professor of history at Northfield University' }, c[0]!)).toBeGreaterThan(0);
    expect(affiliationMatch({ name: 'Mara Quill', quals: 'professor of history at Northfield University' }, c[1]!)).toBe(0);
    expect(affiliationMatch({ name: 'Mara Quill', quals: 'engineer at MIT' }, c[1]!)).toBeGreaterThan(0);
    // "University" alone says nothing.
    expect(affiliationMatch({ name: 'Mara Quill', quals: 'a university professor' }, c[0]!)).toBe(0);

    const byQuals = pickAuthor(c, { name: 'Mara Quill', quals: 'research scientist at MIT' });
    expect(byQuals).toMatchObject({ sure: true, chosen: { id: 'A222' } });
    const byInst = pickAuthor(c, { name: 'Mara Quill', institution: 'Lakeside College' });
    expect(byInst).toMatchObject({ sure: true, chosen: { id: 'A111' } });
  });

  it('offers the top two when nothing settles it', () => {
    const pick = pickAuthor(
      [cand('A1', 'Sam Reed', ['Alpha University'], 30), cand('A2', 'Sam Reed', ['Beta College'], 25), cand('A3', 'Sam Reed', [], 2)],
      { name: 'Sam Reed', quals: 'columnist' },
    );
    expect(pick.sure).toBe(false);
    expect(pick.candidates.map((c) => c.id)).toEqual(['A1', 'A2']);
    expect(pick.chosen?.id).toBe('A1');
  });

  it('is sure when one profile is far bigger, or only one fits the name', () => {
    expect(pickAuthor([cand('A1', 'Sam Reed', [], 300), cand('A2', 'Sam Reed', [], 4)], { name: 'Sam Reed' }).sure).toBe(true);
    expect(pickAuthor([cand('A1', 'Sam Reed', [], 3), cand('A2', 'Tom Reed', [], 400)], { name: 'Sam Reed' })).toMatchObject({ sure: true, chosen: { id: 'A1' } });
    expect(pickAuthor([cand('A2', 'Tom Reed', [], 400)], { name: 'Sam Reed' })).toEqual({ chosen: null, candidates: [], sure: false });
  });
});

describe('works lists', () => {
  it('parses works newest first', () => {
    const list = parseNewestWorks(WORKS);
    expect(list.map((w) => w.title)).toEqual(['Newest Findings on Grain Storage', 'Middle Findings', 'Older Findings on Grain Storage']);
    expect(list[0]!.free[0]!.url).toBe('https://repo.example/w2.pdf');
    expect(workLine(list[0]!)).toBe('2025-11 · Journal of Examples · Mara Quill · free PDF');
    expect(parseNewestWorks('<html>')).toEqual([]);
  });

  it('asks OpenAlex for the name or id only, newest first', () => {
    const s = new URL(openAlexAuthorSearchUrl('  Mara   Quill '));
    expect(s.hostname).toBe('api.openalex.org');
    expect(s.searchParams.get('search')).toBe('Mara Quill');
    expect(s.searchParams.has('mailto')).toBe(false);
    const w = new URL(openAlexAuthorWorksUrl('A111'));
    expect(w.searchParams.get('filter')).toBe('author.id:A111');
    expect(w.searchParams.get('sort')).toBe('publication_date:desc');
    const c = new URL(openAlexCitingNewestUrl('W9'));
    expect(c.searchParams.get('filter')).toBe('cites:W9');
    expect(c.searchParams.get('sort')).toBe('publication_date:desc');
  });
});

function fakeFetch(routes: Array<[RegExp, FetchResult]>) {
  const calls: string[] = [];
  return {
    calls,
    fetch: async (u: string): Promise<FetchResult> => {
      calls.push(u);
      for (const [re, r] of routes) if (re.test(u)) return r;
      return { ok: false, error: 'no route' };
    },
  };
}

describe('lookups through the fetcher', () => {
  it('finds the author, then their works', async () => {
    const f = fakeFetch([
      [/\/authors\?/, { ok: true, kind: 'json', text: AUTHORS }],
      [/author\.id%3AA111/, { ok: true, kind: 'json', text: WORKS }],
    ]);
    const deps = { fetch: f.fetch, limiter: noWait() };
    const pick = await findAuthor({ name: 'Mara Quill', quals: 'Northfield University historian' }, deps, newHandle());
    expect(pick.chosen?.id).toBe('A111');
    const works = await worksOfAuthor('A111', deps, newHandle());
    expect(works).toHaveLength(3);
    // A known id skips the search.
    const known = await findAuthor({ name: 'Mara Quill', openalexId: 'A111' }, deps, newHandle());
    expect(known.chosen?.id).toBe('A111');
    expect(f.calls.filter((u) => /\/authors\?/.test(u))).toHaveLength(1);
  });

  it('finds citing works by DOI, and says when OpenAlex does not know the work', async () => {
    const f = fakeFetch([
      [/works\/doi:10\.1000\/known/, { ok: true, kind: 'json', text: '{"id":"https://openalex.org/W77"}' }],
      [/works\/doi:10\.1000\/unknown/, { ok: false, status: 404, error: 'The site answered 404' }],
      [/cites%3AW77/, { ok: true, kind: 'json', text: WORKS }],
    ]);
    const deps = { fetch: f.fetch, limiter: noWait() };
    const list = await newestCiting({ doi: '10.1000/known' }, deps, newHandle());
    expect(list?.[0]?.title).toBe('Newest Findings on Grain Storage');
    expect(await newestCiting({ doi: '10.1000/unknown' }, deps, newHandle())).toBeNull();
  });

  it('turns a busy or failed answer into a plain message', async () => {
    const busy = fakeFetch([[/./, { ok: false, status: 429, error: 'busy' }]]);
    await expect(findAuthor({ name: 'Mara Quill' }, { fetch: busy.fetch, limiter: noWait() }, newHandle())).rejects.toThrow('OpenAlex is busy');
    const down = fakeFetch([]);
    await expect(worksOfAuthor('A1', { fetch: down.fetch, limiter: noWait() }, newHandle())).rejects.toThrow('OpenAlex didn’t answer');
  });
});

describe('author and citing panels', () => {
  let view: EditorView | null = null;
  afterEach(() => {
    view?.destroy();
    view = null;
    document.body.replaceChildren();
  });
  const makeView = (): EditorView => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const doc = schema.nodes['doc']!.createChecked(null, [schema.nodes['paragraph']!.create(null, schema.text('Notes'))]);
    view = new EditorView(el, { state: EditorState.create({ doc }) });
    return view;
  };
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
  };

  it('is left out without a fetcher or a name', () => {
    const row = document.createElement('li');
    const v = makeView();
    expect(moreFromAuthorButton(row, { name: 'Mara Quill' }, { view: v, fetch: null, openExternal: () => {} })).toBeNull();
    expect(moreFromAuthorButton(row, { name: '  ' }, { view: v, fetch: async () => ({ ok: false }), openExternal: () => {} })).toBeNull();
    expect(citingButton(row, {}, { view: v, fetch: async () => ({ ok: false }), openExternal: () => {} })).toBeNull();
  });

  it('lists the author’s newest works with Open and Cut a card, and lets the user pick when unsure', async () => {
    const authors = JSON.stringify({
      results: [
        { id: 'https://openalex.org/A101', display_name: 'Sam Reed', works_count: 30, last_known_institutions: [{ display_name: 'Alpha University' }] },
        { id: 'https://openalex.org/A202', display_name: 'Sam Reed', works_count: 25, last_known_institutions: [{ display_name: 'Beta College' }] },
      ],
    });
    const f = fakeFetch([
      [/\/authors\?/, { ok: true, kind: 'json', text: authors }],
      [/author\.id%3AA101&/, { ok: true, kind: 'json', text: WORKS }],
      [/author\.id%3AA202&/, { ok: true, kind: 'json', text: '{"results":[]}' }],
    ]);
    const opened: string[] = [];
    const cut: string[] = [];
    const row = document.createElement('li');
    document.body.append(row);
    const b = moreFromAuthorButton(row, { name: 'Sam Reed', quals: 'columnist' }, { view: makeView(), fetch: f.fetch, limiter: noWait(), openExternal: (u) => opened.push(u), cutCard: (u) => cut.push(u) })!;
    row.append(b);
    b.click();
    await flush();
    const panel = row.querySelector('.pmd-research-more')!;
    expect(panel.textContent, f.calls.join(' ')).toContain('Alpha University');
    expect(panel.querySelector('.pmd-research-more-pick')?.textContent).toContain('Alpha University');
    expect(panel.querySelector('.pmd-research-more-status')?.textContent).toBe('Newest work by Sam Reed (Alpha University):');
    const titles = [...panel.querySelectorAll('.pmd-research-more-title')].map((e) => e.textContent);
    expect(titles[0]).toBe('Newest Findings on Grain Storage');
    const first = panel.querySelector('.pmd-research-more-work')!;
    const buttons = [...first.querySelectorAll('button')];
    buttons.find((x) => x.textContent === 'Open')!.click();
    buttons.find((x) => x.textContent === 'Cut a card')!.click();
    expect(opened).toEqual(['https://repo.example/w2.pdf']);
    expect(cut).toEqual(['https://repo.example/w2.pdf']);

    // The other candidate: an empty list says so quietly.
    [...panel.querySelectorAll<HTMLButtonElement>('.pmd-research-more-pick button')][1]!.click();
    await flush();
    expect(panel.querySelector('.pmd-research-more-status')?.textContent).toBe('OpenAlex lists no works for Sam Reed (Beta College).');

    // A second click closes it.
    b.click();
    expect(row.querySelector('.pmd-research-more')).toBeNull();
  });

  it('shows an error line when OpenAlex is down, and an empty line when nothing cites the work', async () => {
    const row = document.createElement('li');
    const down = fakeFetch([]);
    const b = citingButton(row, { openalexId: 'W5' }, { view: makeView(), fetch: down.fetch, limiter: noWait(), openExternal: () => {} })!;
    b.click();
    await flush();
    const status = row.querySelector('.pmd-research-more-status')!;
    expect(status.textContent).toBe('OpenAlex didn’t answer. Try again in a moment.');
    expect(status.classList.contains('pmd-research-status-error')).toBe(true);

    const row2 = document.createElement('li');
    const none = fakeFetch([[/cites%3AW6/, { ok: true, kind: 'json', text: '{"results":[]}' }]]);
    citingButton(row2, { openalexId: 'W6' }, { view: view!, fetch: none.fetch, limiter: noWait(), openExternal: () => {} })!.click();
    await flush();
    expect(row2.querySelector('.pmd-research-more-status')?.textContent).toBe('OpenAlex knows of no work citing this yet.');
  });
});

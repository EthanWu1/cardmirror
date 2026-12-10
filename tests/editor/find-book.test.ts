// @vitest-environment jsdom
/**
 * Find this book: the Open Library query and parser, the links, the
 * ranking, the 8-second budget, the panel's states, and that requests carry
 * the book and nothing about the user. All answers are invented samples in
 * Open Library's search.json shape; nothing touches the network.
 */
import { describe, expect, it } from 'vitest';
import {
  FETCH_HOSTS,
  HCPL_ILL_URL,
  LINK_HOSTS,
  OL_FIELDS,
  bookQueryOf,
  cleanIsbn,
  findBook,
  isBookPublisher,
  isBookUrl,
  isbnFromUrl,
  onHosts,
  openLibraryOption,
  openLibrarySearchUrl,
  parseOpenLibrary,
  rankOptions,
  searchLinks,
  RequestGate,
  type BookOption,
  type BookQuery,
} from '../../src/editor/research/find-book.js';
import { findBookButton } from '../../src/editor/research/find-book-ui.js';
import type { FetchResult } from '../../src/editor/card-resolve.js';

/** No spacing between requests (the spacing has its own test). */
const G = new RequestGate(0);

const doc = (o: Record<string, unknown>): Record<string, unknown> => ({ key: '/works/OL100W', title: 'The Sample Book', author_name: ['Ann Example'], first_publish_year: 1999, ...o });
const answer = (...docs: Record<string, unknown>[]): string => JSON.stringify({ numFound: docs.length, start: 0, docs });
const Q: BookQuery = { title: 'The Sample Book', author: 'Example', isbn: '' };

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};

describe('the query', () => {
  it('drops the subtitle, keeps the surname, and checks ISBNs', () => {
    expect(bookQueryOf('The Precipice: Existential Risk and the Future of Humanity', 'Toby Ord')).toEqual({ title: 'The Precipice', author: 'Ord', isbn: '' });
    expect(bookQueryOf('  The Tragedy of Great Power Politics ', 'John J. Mearsheimer, professor at Chicago')).toEqual({ title: 'The Tragedy of Great Power Politics', author: 'Mearsheimer', isbn: '' });
    expect(bookQueryOf('Title', 'Martin Luther King Jr.')!.author).toBe('King');
    expect(bookQueryOf('   ', 'X')).toBeNull();
    expect(cleanIsbn('978-0-393-97839-1')).toBe('9780393978391');
    expect(cleanIsbn('9780393978392')).toBe('');
    expect(cleanIsbn('031648492X')).toBe('031648492X');
    expect(isbnFromUrl('https://books.google.com/books?vid=ISBN9780393978391')).toBe('9780393978391');
    expect(isbnFromUrl('https://example.org/article')).toBe('');
    expect(isBookUrl('https://books.google.com/books?id=abc')).toBe(true);
    expect(isBookUrl('https://archive.org/details/foo')).toBe(true);
    expect(isBookUrl('https://think.example.org/brief')).toBe(false);
  });

  it('asks Open Library for title and author, or the ISBN, and the needed fields only', () => {
    const u = new URL(openLibrarySearchUrl({ title: 'The Precipice', author: 'Ord', isbn: '' }));
    expect(u.origin + u.pathname).toBe('https://openlibrary.org/search.json');
    expect([...u.searchParams.keys()].sort()).toEqual(['author', 'fields', 'limit', 'title']);
    expect(u.searchParams.get('fields')).toBe(OL_FIELDS);
    const i = new URL(openLibrarySearchUrl({ title: 'X', author: 'Y', isbn: '9780393978391' }));
    expect([...i.searchParams.keys()].sort()).toEqual(['fields', 'isbn', 'limit']);
  });

  it('isBookPublisher: a press or a books imprint, never a journal or an outlet', () => {
    for (const p of ['Example Press', 'Oxford University Press', 'Invented Books', 'Pretend Publishing', 'Editions Fictives', 'Random House', 'W. W. Norton', 'Monthly Review Press', 'Routledge', 'Simon & Schuster']) expect(isBookPublisher(p), p).toBe(true);
    for (const p of ['', 'BioScience', 'Journal of Pretend Economics', 'The Pretend Press Review', 'The Washington Post', 'Example Institute']) expect(isBookPublisher(p), p).toBe(false);
  });
});

describe('the Open Library answer', () => {
  it('picks the matching work with the most open access', () => {
    const m = parseOpenLibrary(answer(doc({ ebook_access: 'printdisabled' }), doc({ key: '/works/OL200W', ebook_access: 'borrowable', lending_edition_s: 'OL5M', isbn: ['bad', '9780393978391'] })), Q);
    expect(m).toMatchObject({ key: '/works/OL200W', access: 'borrowable', edition: 'OL5M', isbn: '9780393978391', year: 1999 });
  });

  it('ignores other titles, other authors, and junk', () => {
    expect(parseOpenLibrary(answer(doc({ title: 'A Different Book', ebook_access: 'public' })), Q)).toBeNull();
    expect(parseOpenLibrary(answer(doc({ author_name: ['Someone Else'], ebook_access: 'public' })), Q)).toBeNull();
    expect(parseOpenLibrary(answer(doc({ key: 'javascript:alert(1)' })), Q)).toBeNull();
    expect(parseOpenLibrary('<html>not json</html>', Q)).toBeNull();
    expect(parseOpenLibrary('{"docs": 5}', Q)).toBeNull();
    // A longer title with the same start still matches ("The Sample Book, 2nd ed").
    expect(parseOpenLibrary(answer(doc({ title: 'The Sample Book 2nd ed' })), Q)).not.toBeNull();
    // An odd edition id is dropped rather than put in a link.
    expect(parseOpenLibrary(answer(doc({ ebook_access: 'public', lending_edition_s: '../x' })), Q)!.edition).toBe('');
  });

  it('turns access into the right action', () => {
    const base = { key: '/works/OL1W', title: 't', authors: [], year: 0, edition: 'OL9M', isbn: '' };
    expect(openLibraryOption({ ...base, access: 'public' }).option).toMatchObject({ kind: 'read-free', label: 'Read free', url: 'https://openlibrary.org/books/OL9M' });
    expect(openLibraryOption({ ...base, access: 'borrowable', edition: '' }).option).toMatchObject({ kind: 'ol-borrow', label: 'Borrow on Open Library', url: 'https://openlibrary.org/works/OL1W' });
    expect(openLibraryOption({ ...base, access: 'printdisabled' })).toEqual({ option: null, note: 'Not on Open Library to borrow (print-disabled readers only).' });
    expect(openLibraryOption({ ...base, access: 'no_ebook' })).toEqual({ option: null, note: 'Not on Open Library (no e-book).' });
    expect(openLibraryOption(null)).toEqual({ option: null, note: 'Not on Open Library.' });
  });
});

describe('links and ranking', () => {
  it('builds the HCPL, Libby, interlibrary loan and Google Books links on known hosts', () => {
    const links = searchLinks({ title: 'The Precipice', author: 'Ord', isbn: '' });
    expect(links.map((l) => l.label)).toEqual(['Search HCPL catalog', 'Search HCPL e-books (Libby)', 'Interlibrary loan (HCPL)', 'Google Books preview']);
    expect(links[0]!.url).toBe('https://hcpl.bibliocommons.com/v2/search?query=The+Precipice+Ord&searchType=smart');
    expect(links[1]!.url).toBe('https://hcpl.overdrive.com/search?query=The+Precipice+Ord');
    expect(links[2]!.url).toBe(HCPL_ILL_URL);
    expect(links[3]!.url).toBe('https://www.google.com/search?tbm=bks&q=The+Precipice+Ord');
    expect(searchLinks({ title: 'T', author: '', isbn: '' }, '9780393978391')[3]!.url).toBe('https://books.google.com/books?vid=ISBN9780393978391');
    for (const l of links) expect(onHosts(l.url, LINK_HOSTS)).toBe(true);
  });

  it('ranks read free, HCPL e-book, Open Library borrow, HCPL print, then search links', () => {
    const o = (kind: BookOption['kind'], label: string): BookOption => ({ kind, label, url: 'https://openlibrary.org/', hint: '' });
    const ranked = rankOptions([o('search', 's1'), o('hcpl-print', 'print'), o('ol-borrow', 'borrow'), o('search', 's2'), o('hcpl-ebook', 'ebook'), o('read-free', 'free')]);
    expect(ranked.map((x) => x.label)).toEqual(['free', 'ebook', 'borrow', 'print', 's1', 's2']);
  });

  it('allows only exact https hosts', () => {
    expect(onHosts('https://openlibrary.org/search.json?q=x', FETCH_HOSTS)).toBe(true);
    for (const u of ['http://openlibrary.org/x', 'https://openlibrary.org.evil.example/x', 'https://evil.example/openlibrary.org', 'https://openlibrary.org:8443/x', 'https://u:p@openlibrary.org/', 'not a url', 'https://hcpl.bibliocommons.com/v2/search']) {
      expect(onHosts(u, FETCH_HOSTS)).toBe(false);
    }
    expect(FETCH_HOSTS).toEqual(['openlibrary.org']);
  });
});

describe('findBook', () => {
  it('fetches only Open Library, in api mode, with the book and nothing else', async () => {
    const calls: Array<{ url: string; mode: string | undefined; args: number }> = [];
    const fetch = async (...a: [string, ('page' | 'api')?]): Promise<FetchResult> => {
      calls.push({ url: a[0], mode: a[1], args: a.length });
      return { ok: true, kind: 'json', text: answer(doc({ ebook_access: 'public', lending_edition_s: 'OL7M' })) };
    };
    const r = await findBook(Q, { gate: G, fetch });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.mode).toBe('api');
    expect(calls[0]!.args).toBe(2);
    const u = new URL(calls[0]!.url);
    expect(u.hostname).toBe('openlibrary.org');
    expect(Object.fromEntries(u.searchParams)).toEqual({ title: 'The Sample Book', author: 'Example', fields: OL_FIELDS, limit: '5' });
    expect(r.openLibrary.state).toBe('found');
    expect(r.options.map((o) => o.label)).toEqual(['Read free', 'Search HCPL catalog', 'Search HCPL e-books (Libby)', 'Interlibrary loan (HCPL)', 'Google Books preview']);
  });

  it('gives up on Open Library after the budget and still offers the links', async () => {
    const r = await findBook(Q, { gate: G, fetch: () => new Promise<FetchResult>(() => {}), budgetMs: 20 });
    expect(r.openLibrary.state).toBe('timeout');
    expect(r.openLibrary.note).toMatch(/didn’t answer within/);
    expect(r.options).toHaveLength(4);
  });

  it('reports a failed or busy Open Library, and the web edition with no fetch path', async () => {
    expect((await findBook(Q, { gate: G, fetch: async () => ({ ok: false, status: 429, error: 'x' }) })).openLibrary).toMatchObject({ state: 'error', note: expect.stringMatching(/busy/) });
    expect((await findBook(Q, { gate: G, fetch: () => Promise.reject(new Error('boom')) })).openLibrary.state).toBe('error');
    const off = await findBook(Q, { gate: G, fetch: null });
    expect(off.openLibrary.state).toBe('offline');
    expect(off.options).toHaveLength(4);
  });

  it('does not read an answer that was redirected off Open Library', async () => {
    const r = await findBook(Q, { gate: G, fetch: async () => ({ ok: true, kind: 'json', text: answer(doc({ ebook_access: 'public' })), finalUrl: 'https://elsewhere.example/search.json' }) });
    expect(r.openLibrary.state).toBe('error');
    expect(r.options.map((o) => o.kind)).not.toContain('read-free');
  });

  it('spaces Open Library requests a second apart, and sends none once out of time', async () => {
    let t = 0;
    const waits: number[] = [];
    const gate = new RequestGate(1000, () => t, async (ms) => {
      // The slot each waiting request goes out at.
      waits.push(t + ms);
      t += ms;
    });
    let sent = 0;
    const fetch = async (): Promise<FetchResult> => (sent++, { ok: true, kind: 'json', text: answer() });
    await Promise.all([findBook(Q, { gate, fetch }), findBook(Q, { gate, fetch }), findBook(Q, { gate, fetch })]);
    // The first goes at once, the next two wait for their slots (1 s and 2 s on).
    expect(waits).toEqual([1000, 2000]);
    expect(sent).toBe(3);
    // A slot later than the budget: timed out, and the request never goes.
    let release: () => void = () => {};
    const slowGate = new RequestGate(0);
    slowGate.turn = () => new Promise<void>((res) => (release = res));
    const calls: string[] = [];
    const r = await findBook(Q, { gate: slowGate, budgetMs: 10, fetch: async (u) => (calls.push(u), { ok: true, kind: 'json', text: answer() }) });
    expect(r.openLibrary.state).toBe('timeout');
    release();
    await flush();
    expect(calls).toHaveLength(0);
  });

  it('says Not on Open Library when nothing matches', async () => {
    const r = await findBook(Q, { gate: G, fetch: async () => ({ ok: true, kind: 'json', text: answer() }) });
    expect(r.openLibrary).toMatchObject({ state: 'none', note: 'Not on Open Library.' });
  });
});

describe('the panel', () => {
  it('shows checking, then the ranked ways, opens links, and closes on a second click', async () => {
    let release: (r: FetchResult) => void = () => {};
    let asked = 0;
    const fetch = (): Promise<FetchResult> => (asked++, new Promise((res) => (release = res)));
    const opened: string[] = [];
    const row = document.createElement('li');
    document.body.append(row);
    const b = findBookButton(row, Q, { gate: G, fetch, openExternal: (u) => opened.push(u) });
    row.append(b);
    b.click();
    const panel = row.querySelector('.pmd-research-book') as HTMLElement;
    expect(panel.dataset['openLibrary']).toBe('checking');
    expect(panel.textContent).toContain('Checking Open Library…');
    expect(b.getAttribute('aria-expanded')).toBe('true');
    await flush();
    expect(asked).toBe(1);
    release({ ok: true, kind: 'json', text: answer(doc({ ebook_access: 'borrowable', lending_edition_s: 'OL3M' })) });
    await flush();
    expect(panel.dataset['openLibrary']).toBe('found');
    const buttons = Array.from(panel.querySelectorAll('.pmd-research-book-list button')) as HTMLButtonElement[];
    expect(buttons.map((x) => x.textContent)).toEqual(['Borrow on Open Library', 'Search HCPL catalog', 'Search HCPL e-books (Libby)', 'Interlibrary loan (HCPL)', 'Google Books preview']);
    buttons[0]!.click();
    buttons[3]!.click();
    expect(opened).toEqual(['https://openlibrary.org/books/OL3M', HCPL_ILL_URL]);
    b.click();
    expect(row.querySelector('.pmd-research-book')).toBeNull();
    expect(b.getAttribute('aria-expanded')).toBe('false');
    // Reopening shows the same answer without asking again.
    b.click();
    await flush();
    expect(asked).toBe(1);
    expect(row.querySelector('.pmd-research-book-list button')!.textContent).toBe('Borrow on Open Library');
    row.remove();
  });

  it('shows Not on Open Library and the timeout as states', async () => {
    const row = document.createElement('li');
    const none = findBookButton(row, Q, { gate: G, fetch: async () => ({ ok: true, kind: 'json', text: answer() }), openExternal: () => {} });
    none.click();
    await flush();
    let panel = row.querySelector('.pmd-research-book') as HTMLElement;
    expect(panel.dataset['openLibrary']).toBe('none');
    expect(panel.querySelector('.pmd-research-more-status')!.textContent).toBe('Not on Open Library.');
    none.click();

    const slow = findBookButton(row, Q, { gate: G, fetch: () => new Promise<FetchResult>(() => {}), openExternal: () => {}, budgetMs: 10 });
    slow.click();
    await new Promise((r) => setTimeout(r, 30));
    await flush();
    panel = row.querySelector('.pmd-research-book') as HTMLElement;
    expect(panel.dataset['openLibrary']).toBe('timeout');
    expect(panel.querySelector('.pmd-research-status-error')).toBeTruthy();
    expect(panel.querySelectorAll('.pmd-research-book-list button')).toHaveLength(4);
  });

  it('drops an answer that arrives after the panel was closed', async () => {
    let release: (r: FetchResult) => void = () => {};
    const row = document.createElement('li');
    let asked = 0;
    const b = findBookButton(row, Q, { gate: G, fetch: () => (asked++, new Promise((res) => (release = res))), openExternal: () => {} });
    b.click();
    await flush();
    b.click();
    expect(asked).toBe(1);
    release({ ok: true, kind: 'json', text: answer(doc({ ebook_access: 'public' })) });
    await flush();
    expect(row.querySelector('.pmd-research-book')).toBeNull();
  });

  it('renders a hostile title as text and never opens a link off the allowed hosts', async () => {
    const opened: string[] = [];
    const row = document.createElement('li');
    const b = findBookButton(row, { title: '<img src=x onerror=alert(1)>', author: '', isbn: '' }, { gate: G, fetch: null, openExternal: (u) => opened.push(u) });
    b.click();
    await flush();
    expect(row.querySelector('img')).toBeNull();
    for (const x of Array.from(row.querySelectorAll('.pmd-research-book-list button')) as HTMLButtonElement[]) x.click();
    expect(opened).toHaveLength(4);
    for (const u of opened) expect(onHosts(u, LINK_HOSTS)).toBe(true);
  });
});

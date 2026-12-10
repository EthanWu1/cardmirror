// @vitest-environment jsdom
/**
 * Research panel in a live editor: opens from the ribbon command, searches
 * through a mocked fetcher (no network), renders ranked results with their
 * reasons, free-copy and library links, follows references, and hands a
 * paper to Card from URL. All data is invented (research-fixtures.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../src/editor/toast.js', () => ({ showToast: vi.fn() }));

import { EditorState } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { schema } from '../../src/schema/index.js';
import { settings } from '../../src/editor/settings.js';
import { openResearch, __resetResearchForTests } from '../../src/editor/research/research-ui.js';
import { RateLimiter } from '../../src/editor/research/research-api.js';
import { RequestGate } from '../../src/editor/research/find-book.js';
import { DEFAULT_RIBBON_KEYS, RIBBON_COMMAND_IDS, RIBBON_COMMAND_LABELS } from '../../src/editor/ribbon-commands.js';
import type { FetchResult } from '../../src/editor/card-resolve.js';
import type { CardLibraryClient } from '../../src/editor/card-library-client.js';
import type { CardLibraryHit, CardLibrarySource } from '../../src/editor/card-library-protocol.js';
import { ARXIV_SEARCH, CROSSREF_SEARCH, OPENALEX_AUTHORS, OPENALEX_REFERENCES, OPENALEX_SEARCH } from './research-fixtures.js';
import { CHATHAM_PREFIX, FED_REGISTER, OSTI_RECORDS, RAND_PREFIX, WP_ATLANTIC, WP_NISKANEN } from './research-policy-fixtures.js';
import { GDELT_ARTLIST, GRIST_POSTS } from './news-fixtures.js';
import { NewsGate, __resetNewsForTests } from '../../src/editor/research/news-api.js';
import { __resetSignInHintForTests } from '../../src/editor/research/library-ui.js';
import type { LibraryApi } from '../../src/editor/research/library-api.js';

/** A limiter whose waits pass at once (time jumps forward instead of passing). */
const noWait = (): RateLimiter => {
  let t = 0;
  return new RateLimiter({
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
  });
};

function makeView(): EditorView {
  const doc = schema.nodes['doc']!.createChecked(null, [schema.nodes['paragraph']!.create(null, schema.text('Notes'))]);
  const el = document.createElement('div');
  document.body.appendChild(el);
  return new EditorView(el, { state: EditorState.create({ doc }) });
}

function fakeFetch(): { fetch: (u: string) => Promise<FetchResult>; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    fetch: async (u: string) => {
      calls.push(u);
      if (/openalex\.org\/authors/.test(u)) return { ok: true, kind: 'json', text: OPENALEX_AUTHORS };
      if (/referenced_works/.test(u)) return { ok: true, kind: 'json', text: OPENALEX_REFERENCES };
      if (/api\.openalex\.org\/works/.test(u)) return { ok: true, kind: 'json', text: OPENALEX_SEARCH };
      if (/semanticscholar/.test(u)) return { ok: false, status: 429, error: 'The site answered 429' };
      if (/crossref/.test(u)) return { ok: true, kind: 'json', text: CROSSREF_SEARCH };
      if (/arxiv/.test(u)) return { ok: true, kind: 'xml', text: ARXIV_SEARCH };
      return { ok: false, error: 'no route' };
    },
  };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};

const dialog = (): HTMLElement => document.querySelector('.pmd-research-dialog') as HTMLElement;
const buttonsNamed = (root: ParentNode, text: string): HTMLButtonElement[] =>
  Array.from(root.querySelectorAll('button')).filter((b) => b.textContent === text) as HTMLButtonElement[];

let view: EditorView;
beforeEach(() => {
  __resetResearchForTests();
  settings.set('researchLibraryPrefix', '');
  // The paper tests below ask only the paper indexes; the policy sources
  // have their own block at the end.
  settings.set('researchPapers', true);
  settings.set('researchThinkTanks', false);
  settings.set('researchGovernment', false);
  view = makeView();
});
afterEach(() => {
  document.querySelectorAll('.pmd-route-overlay').forEach((o) => o.remove());
  view.destroy();
  __resetResearchForTests();
  settings.set('researchPapers', true);
  settings.set('researchThinkTanks', true);
  settings.set('researchGovernment', true);
});

describe('Research command', () => {
  it('is registered with a label and a free default key', () => {
    expect(RIBBON_COMMAND_IDS).toContain('research');
    expect(RIBBON_COMMAND_LABELS.research).toBe('Research');
    expect(DEFAULT_RIBBON_KEYS.research).toBe('Mod-Alt-j');
  });
});

describe('Research panel', () => {
  it('searches and renders ranked results with reasons and access links', async () => {
    const f = fakeFetch();
    const opened: string[] = [];
    openResearch(view, { fetch: f.fetch, limiter: noWait(), openExternal: (u) => opened.push(u) });
    expect(dialog()).toBeTruthy();
    expect(dialog().getAttribute('aria-label')).toBe('Research');
    const input = dialog().querySelector('.pmd-research-input') as HTMLInputElement;
    input.value = 'imaginary levies';
    (dialog().querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    await flush();

    const items = dialog().querySelectorAll('.pmd-research-result');
    expect(items.length).toBe(5);
    const first = items[0]!;
    expect(first.querySelector('.pmd-research-title')!.textContent).toBe('Imaginary Levies and the Invented Economy');
    expect(first.querySelector('.pmd-research-why')!.textContent).toContain('41 citations · free PDF · author at University of Nowhere');
    expect(first.querySelector('.pmd-research-why')!.textContent).toContain('lead author h-index 21');
    expect(first.querySelector('.pmd-research-badge-free')).toBeTruthy();
    // Semantic Scholar was busy: no note about it, the other sources just show.
    expect(dialog().querySelector('.pmd-research-notes')!.textContent).toBe('');
    expect(dialog().textContent).not.toMatch(/is busy|did not answer|showing other sources/);
    // No intro paragraph above the search box.
    expect(dialog().querySelector('.pmd-research-blurb')).toBeNull();
    expect(dialog().querySelector('.pmd-research-status')!.textContent).toBe('5 results');

    buttonsNamed(first, 'Open PDF (Nowhere Repository)')[0]!.click();
    expect(opened).toEqual(['https://repo.example.edu/bitstream/77/paper.pdf']);
    // OpenAlex follow-ups on every paper: the lead author's newer work, and newer work citing it.
    expect(buttonsNamed(first, 'More from this author')).toHaveLength(1);
    expect(buttonsNamed(first, 'Newer work citing this')).toHaveLength(1);

    // Paywalled: no library link until one is set; Ask the author drafts a mailto.
    const paywalled = Array.from(items).find((li) => li.querySelector('.pmd-research-badge-paywalled'))!;
    expect(buttonsNamed(paywalled, 'Open through library')).toHaveLength(0);
    expect(dialog().querySelector('.pmd-research-foot')!.textContent).toContain('Settings');
    // Find this book: only books and chapters, so not on a journal article, paywalled or free.
    expect(buttonsNamed(paywalled, 'Find this book')).toHaveLength(0);
    expect(buttonsNamed(first, 'Find this book')).toHaveLength(0);
    // The row's one action is Cut a card; the rest sit in its ⋯ menu, closed until asked for.
    expect(first.querySelector('.pmd-research-primary')!.textContent).toBe('Cut a card');
    const menu = first.querySelector('.pmd-research-menu') as HTMLElement;
    expect(menu.hidden).toBe(true);
    expect(buttonsNamed(menu, 'More from this author')).toHaveLength(1);
    const trigger = first.querySelector('.pmd-research-menu-btn') as HTMLButtonElement;
    trigger.click();
    expect(menu.hidden).toBe(false);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    // Escape closes the menu first, leaving the dialog open.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(menu.hidden).toBe(true);
    expect(dialog()).toBeTruthy();
    // The title opens the free copy.
    (first.querySelector('.pmd-research-title') as HTMLButtonElement).click();
    expect(opened.at(-1)).toBe(opened[0]);
    opened.pop();
    buttonsNamed(paywalled, 'Ask the author')[0]!.click();
    expect(opened[1]!.startsWith('mailto:?subject=')).toBe(true);
    expect(f.calls.some((u) => /mailto/i.test(u))).toBe(false);
  });

  it('lists the sources teams cut first (merged with the same paper), with no counts, and Show its cards opens the Cards tab', async () => {
    const lone: CardLibrarySource = {
      key: 'u:think.example.org/levy-brief', title: 'The Levy Brief', publication: 'Example Institute', author: 'Pat Doe', quals: 'fellow at Example Institute',
      moreAuthors: false, year: 2025, url: 'https://think.example.org/levy-brief', doi: '', teams: 9, cards: 14, quality: 70,
    };
    const merged: CardLibrarySource = {
      key: 't:imaginary levies and the invented economy|x', title: 'Imaginary levies and the invented economy', publication: '', author: 'A. Person', quals: '',
      moreAuthors: false, year: 2024, url: '', doi: '', teams: 5, cards: 6, quality: 0,
    };
    const hit: CardLibraryHit = {
      id: 3, tag: 'Levies help.', tagRaw: 'levies help', cite: 'Doe 25', citeMark: [0, 6], citeFields: { a: [{ n: 'Pat Doe', q: '' }], y: 2025, t: 'The Levy Brief' },
      citeRaw: 'Doe 25', shortCite: 'Doe 25', preview: 'Levies help a lot.', source: 'Invented camp', season: 2025, teams: 2, words: 4, tier: 0, quality: 60, highlighted: false,
    };
    const asked: string[] = [];
    const client = {
      status: async () => ({ ready: true, paused: false, busy: false, sources: [], cards: 2, unique: 2, diskBytes: 1 }),
      query: async (p: { qid: number; query: string }) => (asked.push(`query:${p.query}`), { qid: p.qid, cancelled: false, total: 2, offset: 0, hits: [hit], tookMs: 1 }),
      sources: async (p: { qid: number }) => (asked.push('sources'), { qid: p.qid, cancelled: false, sources: [lone, merged], total: 2, scanned: 2, capped: false, tookMs: 1 }),
      sourceCards: async (p: { qid: number; key: string }) => (asked.push(`cards:${p.key}`), { qid: p.qid, cancelled: false, total: 1, offset: 0, hits: [hit], tookMs: 1 }),
      page: async (p: { qid: number }) => ({ qid: p.qid, cancelled: false, total: 1, offset: 0, hits: [], tookMs: 1 }),
      stance: async (p: { qid: number }) => ({ qid: p.qid, cancelled: false, state: 'missing', hits: [], total: 1, scored: 0, hidden: 0, tookMs: 0 }),
      stanceStatus: async () => ({ installed: false, downloading: false, got: 0, total: 0, bytes: 1 }),
      onChanged: () => () => {},
      onStatus: () => () => {},
    } as unknown as CardLibraryClient;
    openResearch(view, { fetch: fakeFetch().fetch, limiter: noWait(), openExternal: () => {}, cardLibrary: async () => client });
    const input = dialog().querySelector('.pmd-research-input') as HTMLInputElement;
    input.value = 'imaginary levies';
    (dialog().querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    await flush();

    const items = Array.from(dialog().querySelectorAll('#pmd-research-pane-papers .pmd-research-result'));
    // Both library sources first; the merged one is the paper's own row (free copy and all).
    expect(items.slice(0, 2).map((li) => (li as HTMLElement).dataset['source'])).toEqual([lone.key, merged.key]);
    expect(items[0]!.querySelector('.pmd-research-title')!.textContent).toBe('The Levy Brief');
    expect(items[1]!.querySelector('.pmd-research-title')!.textContent).toBe('Imaginary Levies and the Invented Economy');
    expect(items[1]!.querySelector('.pmd-research-badge-free')).toBeTruthy();
    // The paper is not listed twice: 5 papers, one merged, plus the lone source.
    expect(items).toHaveLength(6);
    expect(dialog().querySelector('.pmd-research-status')!.textContent).toBe('6 results');
    // No team or card counts anywhere.
    expect(dialog().textContent).not.toMatch(/cut by|\bteams?\b|\d+ cards?\b/i);
    for (const name of ['Cut a card', 'Open', 'Show its cards', 'More from this author']) expect(buttonsNamed(items[0]!, name)).toHaveLength(1);
    expect(buttonsNamed(items[1]!, 'Show its cards')).toHaveLength(1);
    expect(buttonsNamed(items[1]!, 'Newer work citing this')).toHaveLength(1);
    // A web brief with its own link is not a book; the free paper is not either.
    expect(buttonsNamed(items[0]!, 'Find this book')).toHaveLength(0);
    expect(buttonsNamed(items[1]!, 'Find this book')).toHaveLength(0);

    buttonsNamed(items[0]!, 'Show its cards')[0]!.click();
    await flush();
    expect((dialog().querySelector('#pmd-research-pane-cards') as HTMLElement).hidden).toBe(false);
    expect((dialog().querySelector('#pmd-research-pane-papers') as HTMLElement).hidden).toBe(true);
    expect(asked.slice(-3)).toEqual(['query:imaginary levies', 'sources', `cards:${lone.key}`]);
    const filter = dialog().querySelector('.pmd-card-library-filter') as HTMLElement;
    expect(filter.hidden).toBe(false);
    expect(filter.textContent).toContain('Cards cut from “The Levy Brief”');
    expect(dialog().querySelectorAll('.pmd-card-library-card')).toHaveLength(1);
    expect(dialog().querySelector('.pmd-card-library-switch')).toBeNull();
  });

  it('a book teams cut (no link) gets Find this book, which checks Open Library with the title and surname only', async () => {
    const book: CardLibrarySource = {
      key: 't:the invented tome|roe', title: 'The Invented Tome: A Study', publication: 'Example Press', author: 'Jo Roe', quals: 'professor at Nowhere',
      moreAuthors: false, year: 2001, url: '', doi: '', teams: 3, cards: 4, quality: 0,
    };
    const client = {
      status: async () => ({ ready: true, paused: false, busy: false, sources: [], cards: 1, unique: 1, diskBytes: 1 }),
      query: async (p: { qid: number }) => ({ qid: p.qid, cancelled: false, total: 1, offset: 0, hits: [], tookMs: 1 }),
      sources: async (p: { qid: number }) => ({ qid: p.qid, cancelled: false, sources: [book], total: 1, scanned: 1, capped: false, tookMs: 1 }),
      onChanged: () => () => {},
      onStatus: () => () => {},
    } as unknown as CardLibraryClient;
    const f = fakeFetch();
    const fetchBook = async (u: string): Promise<FetchResult> => {
      if (u.startsWith('https://openlibrary.org/')) {
        f.calls.push(u);
        return { ok: true, kind: 'json', text: JSON.stringify({ docs: [{ key: '/works/OL1W', title: 'The Invented Tome', author_name: ['Jo Roe'], ebook_access: 'borrowable', lending_edition_s: 'OL2M' }] }) };
      }
      return f.fetch(u);
    };
    const opened: string[] = [];
    openResearch(view, { fetch: fetchBook, limiter: noWait(), bookGate: new RequestGate(0), openExternal: (u) => opened.push(u), cardLibrary: async () => client });
    const input = dialog().querySelector('.pmd-research-input') as HTMLInputElement;
    input.value = 'imaginary levies';
    (dialog().querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    await flush();
    const row = Array.from(dialog().querySelectorAll<HTMLElement>('.pmd-research-library-source')).find((li) => li.dataset['source'] === book.key)!;
    expect(row).toBeTruthy();
    buttonsNamed(row, 'Find this book')[0]!.click();
    await flush();
    const ol = f.calls.filter((u) => u.includes('openlibrary.org'));
    expect(ol).toHaveLength(1);
    const sent = new URL(ol[0]!);
    expect(sent.searchParams.get('title')).toBe('The Invented Tome');
    expect(sent.searchParams.get('author')).toBe('Roe');
    expect(ol[0]).not.toMatch(/Nowhere|professor|Jo%20Roe|Jo\+Roe/);
    const labels = Array.from(row.querySelectorAll('.pmd-research-book-list button')).map((b) => b.textContent);
    expect(labels[0]).toBe('Borrow on Open Library');
    buttonsNamed(row, 'Borrow on Open Library')[0]!.click();
    expect(opened).toEqual(['https://openlibrary.org/books/OL2M']);
  });

  it('Find this book on a chapter looks for the book it is in, with no author', async () => {
    const chapter = JSON.stringify({
      status: 'ok',
      message: {
        items: [
          {
            DOI: '10.5555/zz.chap.1',
            title: ['Imaginary Levies in Wartime'],
            author: [{ given: 'Cy', family: 'Chapterwright' }],
            issued: { 'date-parts': [[2010]] },
            'container-title': ['The Handbook of Invented Taxes'],
            type: 'book-chapter',
          },
        ],
      },
    });
    const calls: string[] = [];
    const fetch = async (u: string): Promise<FetchResult> => {
      calls.push(u);
      if (/crossref/.test(u)) return { ok: true, kind: 'json', text: chapter };
      if (u.startsWith('https://openlibrary.org/')) return { ok: true, kind: 'json', text: JSON.stringify({ docs: [] }) };
      return { ok: false, error: 'no route' };
    };
    openResearch(view, { fetch, limiter: noWait(), bookGate: new RequestGate(0), openExternal: () => {} });
    const input = dialog().querySelector('.pmd-research-input') as HTMLInputElement;
    input.value = 'imaginary levies';
    (dialog().querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    await flush();
    const row = Array.from(dialog().querySelectorAll<HTMLElement>('.pmd-research-result')).find((li) => li.querySelector('.pmd-research-title')!.textContent === 'Imaginary Levies in Wartime')!;
    expect(row).toBeTruthy();
    buttonsNamed(row, 'Find this book')[0]!.click();
    await flush();
    const ol = calls.filter((u) => u.startsWith('https://openlibrary.org/'));
    expect(ol).toHaveLength(1);
    const sent = new URL(ol[0]!);
    expect(sent.searchParams.get('title')).toBe('The Handbook of Invented Taxes');
    expect(sent.searchParams.has('author')).toBe(false);
  });

  it('offers Open through library when a sign-in link is set', async () => {
    settings.set('researchLibraryPrefix', 'https://login.proxy.example.edu/login?url=');
    const opened: string[] = [];
    openResearch(view, { fetch: fakeFetch().fetch, limiter: noWait(), openExternal: (u) => opened.push(u) });
    (dialog().querySelector('.pmd-research-input') as HTMLInputElement).value = 'make-believe markets';
    (dialog().querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    await flush();
    const lib = buttonsNamed(dialog(), 'Open through library')[0]!;
    lib.click();
    expect(opened[0]).toMatch(/^https:\/\/login\.proxy\.example\.edu\/login\?url=https%3A%2F%2Fdoi\.org%2F/);
  });

  it('lists references in the same panel and goes back', async () => {
    openResearch(view, { fetch: fakeFetch().fetch, limiter: noWait(), openExternal: () => {} });
    (dialog().querySelector('.pmd-research-input') as HTMLInputElement).value = 'imaginary levies';
    (dialog().querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    await flush();
    const first = dialog().querySelector('.pmd-research-result')!;
    buttonsNamed(first, 'References')[0]!.click();
    await flush();
    expect(dialog().querySelector('.pmd-research-crumb-text')!.textContent).toContain('References of “Imaginary Levies');
    expect(dialog().querySelectorAll('.pmd-research-result').length).toBe(2);
    buttonsNamed(dialog(), '← Back to results')[0]!.click();
    expect(dialog().querySelectorAll('.pmd-research-result').length).toBe(5);
  });

  it('a journal article teams cut with no link gets no Find this book; its long author list sits behind "more"', async () => {
    const article: CardLibrarySource = {
      key: 't:pretend winter|quill', title: 'Pretend winter and imaginary crops', publication: 'BioScience', author: 'Avery Quill',
      quals: 'Professor at Nowhere; with Bo Rook (Fellow, Invented Institute), Cy Lark and Di Wren', moreAuthors: true, year: 2024, url: '', doi: '', teams: 2, cards: 3, quality: 0,
    };
    const client = {
      status: async () => ({ ready: true, paused: false, busy: false, sources: [], cards: 1, unique: 1, diskBytes: 1 }),
      query: async (p: { qid: number }) => ({ qid: p.qid, cancelled: false, total: 1, offset: 0, hits: [], tookMs: 1 }),
      sources: async (p: { qid: number }) => ({ qid: p.qid, cancelled: false, sources: [article], total: 1, scanned: 1, capped: false, tookMs: 1 }),
      onChanged: () => () => {},
      onStatus: () => () => {},
    } as unknown as CardLibraryClient;
    openResearch(view, { fetch: fakeFetch().fetch, limiter: noWait(), openExternal: () => {}, cardLibrary: async () => client });
    (dialog().querySelector('.pmd-research-input') as HTMLInputElement).value = 'imaginary levies';
    (dialog().querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    await flush();
    const row = Array.from(dialog().querySelectorAll<HTMLElement>('.pmd-research-library-source')).find((li) => li.dataset['source'] === article.key)!;
    expect(buttonsNamed(row, 'Find this book')).toHaveLength(0);
    expect(buttonsNamed(row, 'Show its cards')).toHaveLength(1);
    // One meta line: the lead author and the first part of the qualification.
    expect(row.querySelector('.pmd-research-authors')!.textContent).toBe('Avery Quill et al., Professor at Nowhere');
    const full = row.querySelector('.pmd-research-authors-full') as HTMLElement;
    expect(full.hidden).toBe(true);
    expect(full.textContent).toContain('Cy Lark and Di Wren');
    buttonsNamed(row, 'more')[0]!.click();
    expect(full.hidden).toBe(false);
  });

  it('the HCPL sign-in is a quiet hint that can be dismissed for the session', async () => {
    settings.set('researchLibraryPrefix', 'https://lib.example.org/login?url=');
    settings.set('librarySearch', false);
    settings.set('librarySearchChosen', false);
    const signIn = vi.fn(async () => true);
    const library = {
      libraryStatus: async () => ({ signedIn: 'no', databases: [{ id: 'db1', label: 'Pretend Index', vendor: 'ebsco', defaultOn: true }] }),
      libraryConfigure: async () => ({ signedIn: 'no', databases: [] }),
      librarySearch: async () => ({ status: 'signed-out', results: [] }),
      librarySignIn: signIn,
    } as unknown as LibraryApi;
    __resetSignInHintForTests();
    const search = async (): Promise<void> => {
      (dialog().querySelector('.pmd-research-input') as HTMLInputElement).value = 'imaginary levies';
      (dialog().querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
      await flush();
    };
    openResearch(view, { fetch: fakeFetch().fetch, limiter: noWait(), openExternal: () => {}, library });
    await search();
    const hint = dialog().querySelector('.pmd-research-library-signin') as HTMLElement;
    expect(hint.textContent).toContain('Sign in to HCPL to include library databases');
    expect(hint.closest('.pmd-research-note, .pmd-research-notes > .pmd-research-note')).toBeNull();
    buttonsNamed(hint, 'Sign in')[0]!.click();
    expect(signIn).toHaveBeenCalledTimes(1);
    buttonsNamed(hint, '×')[0]!.click();
    expect(dialog().querySelector('.pmd-research-library-signin')).toBeNull();
    await search();
    expect(dialog().querySelector('.pmd-research-library-signin')).toBeNull();
    // With library search on, a search that finds the session signed out still says so.
    settings.set('librarySearch', true);
    await search();
    expect(dialog().querySelector('.pmd-research-library-signin')!.textContent).toContain('Sign in to HCPL');
    settings.set('librarySearch', false);
    __resetSignInHintForTests();
    settings.set('researchLibraryPrefix', '');
  });

  it('the kinds chip folds Papers / News into one menu and names what is shown', async () => {
    openResearch(view, { fetch: fakeFetch().fetch, limiter: noWait(), openExternal: () => {} });
    const trigger = dialog().querySelector('.pmd-research-kinds .pmd-research-menu-btn') as HTMLButtonElement;
    expect(trigger.textContent).toBe('All kinds');
    const news = dialog().querySelector('.pmd-research-chip[data-group="news"]') as HTMLButtonElement;
    expect(news.getAttribute('role')).toBe('menuitemcheckbox');
    trigger.click();
    news.click();
    // The menu stays open while picking.
    expect((dialog().querySelector('.pmd-research-kinds .pmd-research-menu') as HTMLElement).hidden).toBe(false);
    expect(news.getAttribute('aria-checked')).toBe('false');
    expect(trigger.textContent).toBe('Papers');
    news.click();
    expect(trigger.textContent).toBe('All kinds');
    // Free only is a toggle chip.
    const free = dialog().querySelector('#pmd-research-free') as HTMLButtonElement;
    expect(free.getAttribute('aria-pressed')).toBe('false');
    free.click();
    expect(free.getAttribute('aria-pressed')).toBe('true');
  });

  it('Back returns to the newer search, even when it was still loading', async () => {
    const base = fakeFetch();
    let second = false;
    const fetch = (u: string): Promise<FetchResult> => {
      // The second search: OpenAlex answers, Crossref never does.
      if (second && /crossref/.test(u)) return new Promise<FetchResult>(() => {});
      if (second && /arxiv|semanticscholar/.test(u)) return Promise.resolve({ ok: false, error: 'offline' });
      return base.fetch(u);
    };
    openResearch(view, { fetch, limiter: noWait(), bookGate: new RequestGate(0), openExternal: () => {} });
    const input = dialog().querySelector('.pmd-research-input') as HTMLInputElement;
    const submit = (): void => void (dialog().querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    input.value = 'first query';
    submit();
    await flush();
    expect(dialog().querySelectorAll('.pmd-research-result').length).toBe(5);
    second = true;
    input.value = 'second query';
    submit();
    await flush();
    // Partial: OpenAlex's two papers are on screen; Crossref is still pending.
    expect(dialog().querySelectorAll('.pmd-research-result').length).toBe(2);
    buttonsNamed(dialog().querySelector('.pmd-research-result')!, 'Cited by')[0]!.click();
    await flush();
    buttonsNamed(dialog(), '← Back to results')[0]!.click();
    expect(dialog().querySelectorAll('.pmd-research-result').length).toBe(2);
  });

  it('hands a paper to Card from URL', async () => {
    openResearch(view, { fetch: fakeFetch().fetch, limiter: noWait(), openExternal: () => {} });
    (dialog().querySelector('.pmd-research-input') as HTMLInputElement).value = 'imaginary levies';
    (dialog().querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    await flush();
    buttonsNamed(dialog().querySelector('.pmd-research-result')!, 'Cut a card')[0]!.click();
    const cfu = document.querySelector('.pmd-cfu-dialog') as HTMLElement;
    expect(cfu).toBeTruthy();
    expect((cfu.querySelector('.pmd-cfu-source') as HTMLTextAreaElement).value).toBe('https://doi.org/10.5555/zz.2025.001');
    (Array.from(cfu.querySelectorAll('button')).find((b) => b.textContent === 'Cancel') as HTMLButtonElement).click();
  });

  it('says it needs the desktop app when there is no fetch path', () => {
    openResearch(view, { fetch: null });
    expect(dialog().querySelector('.pmd-research-status')!.textContent).toContain('available in the desktop app');
    expect((dialog().querySelector('.pmd-research-input') as HTMLInputElement).disabled).toBe(true);
  });

  it('closes on Escape', () => {
    openResearch(view, { fetch: null });
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(dialog()).toBeNull();
  });
});

describe('Research panel: think tanks and government', () => {
  /** The paper routes plus every policy source. */
  function policyFetch(): { fetch: (u: string) => Promise<FetchResult>; calls: string[] } {
    const base = fakeFetch();
    const calls: string[] = [];
    return {
      calls,
      fetch: async (u: string) => {
        calls.push(u);
        if (/prefixes\/10\.7249\//.test(u)) return { ok: true, kind: 'json', text: RAND_PREFIX };
        if (/prefixes\/10\.55317\//.test(u)) return { ok: true, kind: 'json', text: CHATHAM_PREFIX };
        if (/atlanticcouncil\.org\/wp-json/.test(u)) return { ok: true, kind: 'json', text: WP_ATLANTIC };
        if (/niskanencenter\.org\/wp-json/.test(u)) return { ok: true, kind: 'json', text: WP_NISKANEN };
        if (/federalregister\.gov\/api/.test(u)) return { ok: true, kind: 'json', text: FED_REGISTER };
        if (/osti\.gov\/api/.test(u)) return { ok: true, kind: 'json', text: OSTI_RECORDS };
        return base.fetch(u);
      },
    };
  }
  const search = async (q: string): Promise<void> => {
    (dialog().querySelector('.pmd-research-input') as HTMLInputElement).value = q;
    (dialog().querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    await flush();
  };
  const chip = (name: string): HTMLButtonElement => buttonsNamed(dialog().querySelector('.pmd-research-chips')!, name)[0]!;
  const kinds = (): string[] => Array.from(dialog().querySelectorAll('.pmd-research-kind')).map((k) => k.textContent ?? '');

  beforeEach(() => {
    settings.set('researchThinkTanks', true);
    settings.set('researchGovernment', true);
  });

  it('shows labelled policy results with the papers, and the chips hide and show each group', async () => {
    openResearch(view, { fetch: policyFetch().fetch, limiter: noWait(), openExternal: () => {} });
    expect(['Papers', 'Think tanks', 'Government'].map((n) => chip(n).getAttribute('aria-pressed'))).toEqual(['true', 'true', 'true']);
    await search('pretend policy');
    expect(kinds()).toEqual(expect.arrayContaining(['RAND report', 'Atlantic Council analysis', 'Federal Register notice', 'DOE technical report']));
    const all = dialog().querySelectorAll('.pmd-research-result').length;

    chip('Think tanks').click();
    expect(chip('Think tanks').getAttribute('aria-pressed')).toBe('false');
    expect(dialog().querySelectorAll('.pmd-research-result[data-group="thinktanks"]').length).toBe(0);
    expect(dialog().querySelectorAll('.pmd-research-result[data-group="government"]').length).toBeGreaterThan(0);
    chip('Papers').click();
    chip('Government').click();
    expect(dialog().querySelectorAll('.pmd-research-result').length).toBe(0);
    for (const n of ['Papers', 'Think tanks', 'Government']) chip(n).click();
    expect(dialog().querySelectorAll('.pmd-research-result').length).toBe(all);
  });

  it('renders a title with HTML in it as text only', async () => {
    openResearch(view, { fetch: policyFetch().fetch, limiter: noWait(), openExternal: () => {} });
    await search('pretend policy');
    expect(dialog().querySelector('.pmd-research-results img, .pmd-research-results script')).toBeNull();
    const titles = Array.from(dialog().querySelectorAll('.pmd-research-title')).map((t) => t.textContent);
    expect(titles).toContain('Imaginary alliance burden‑sharing is overdue');
  });

  it('Cut a card on a think-tank page pre-fills Card from URL with the page', async () => {
    openResearch(view, { fetch: policyFetch().fetch, limiter: noWait(), openExternal: () => {} });
    await search('pretend policy');
    const li = dialog().querySelector('.pmd-research-result[data-group="thinktanks"] .pmd-research-kind')!.closest('li')!;
    const ac = Array.from(dialog().querySelectorAll('.pmd-research-result')).find((x) => x.querySelector('.pmd-research-kind')?.textContent === 'Atlantic Council analysis')!;
    expect(li).toBeTruthy();
    // No DOI: no References / Cited by (OpenAlex cannot follow it).
    expect(buttonsNamed(ac, 'References')).toHaveLength(0);
    buttonsNamed(ac, 'Cut a card')[0]!.click();
    const cfu = document.querySelector('.pmd-cfu-dialog') as HTMLElement;
    expect((cfu.querySelector('.pmd-cfu-source') as HTMLTextAreaElement).value).toBe('https://www.atlanticcouncil.org/blogs/new-atlanticist/imaginary-alliance-burden-sharing/');
    (Array.from(cfu.querySelectorAll('button')).find((b) => b.textContent === 'Cancel') as HTMLButtonElement).click();
  });

  it('a group turned off in Settings has no chip and is not asked', async () => {
    settings.set('researchGovernment', false);
    const f = policyFetch();
    openResearch(view, { fetch: f.fetch, limiter: noWait(), openExternal: () => {} });
    expect(buttonsNamed(dialog().querySelector('.pmd-research-chips')!, 'Government')).toHaveLength(0);
    await search('pretend policy');
    expect(f.calls.some((u) => /federalregister|osti/.test(u))).toBe(false);
    expect(kinds()).not.toContain('Federal Register notice');
  });

  it('says so when every source group is off', async () => {
    settings.set('researchPapers', false);
    settings.set('researchThinkTanks', false);
    settings.set('researchGovernment', false);
    const f = policyFetch();
    openResearch(view, { fetch: f.fetch, limiter: noWait(), openExternal: () => {} });
    await search('anything');
    expect(f.calls).toHaveLength(0);
    expect(dialog().querySelector('.pmd-research-status')!.textContent).toContain('turned off');
  });

  it('the chips do not filter References / Cited by, and the count counts only what is shown', async () => {
    const base = policyFetch();
    const fetch = (u: string): Promise<FetchResult> =>
      /api\.openalex\.org\/works\/doi:/.test(u) ? Promise.resolve({ ok: true, kind: 'json', text: '{"id":"https://openalex.org/W9990001"}' }) : base.fetch(u);
    openResearch(view, { fetch, limiter: noWait(), bookGate: new RequestGate(0), openExternal: () => {} });
    await search('pretend policy');
    const status = (): string => dialog().querySelector('.pmd-research-status')!.textContent ?? '';
    const shown = (): number => dialog().querySelectorAll('.pmd-research-result').length;

    chip('Papers').click();
    const visible = shown();
    expect(dialog().querySelectorAll('.pmd-research-result[data-group="papers"]').length).toBe(0);
    expect(status()).toMatch(new RegExp(`^${visible} results \\(\\d+ hidden by the kind filter\\)$`));

    // A RAND report has a DOI, so its References can be listed: they are papers, shown although Papers is off.
    const rand = Array.from(dialog().querySelectorAll('.pmd-research-result')).find((x) => x.querySelector('.pmd-research-kind')?.textContent === 'RAND report')!;
    buttonsNamed(rand, 'References')[0]!.click();
    await flush();
    expect(dialog().querySelector('.pmd-research-crumb-text')!.textContent).toContain('References of');
    expect(shown()).toBe(2);
    expect(status()).toBe('2 papers');
    // A chip clicked while References is open leaves that list alone.
    chip('Think tanks').click();
    expect(shown()).toBe(2);
    chip('Think tanks').click();

    buttonsNamed(dialog(), '← Back to results')[0]!.click();
    expect(shown()).toBe(visible);
    expect(status()).toMatch(new RegExp(`^${visible} results \\(`));
  });

  describe('a slow source', () => {
    afterEach(() => vi.useRealTimers());

    /** Niskanen answers only when `answer` is called. */
    function slowNiskanen(): { fetch: (u: string) => Promise<FetchResult>; answer: () => void } {
      const base = policyFetch();
      let answer: () => void = () => {};
      return {
        fetch: (u: string) =>
          /niskanencenter/.test(u) ? new Promise<FetchResult>((r) => (answer = () => r({ ok: true, kind: 'json', text: WP_NISKANEN }))) : base.fetch(u),
        answer: () => answer(),
      };
    }
    const titles = (): string[] => Array.from(dialog().querySelectorAll('.pmd-research-title')).map((t) => t.textContent ?? '');
    const submit = (): void => {
      (dialog().querySelector('.pmd-research-input') as HTMLInputElement).value = 'pretend policy';
      (dialog().querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    };

    it('does not hold up the count and ranking, and lands below what the user has scrolled to', async () => {
      vi.useFakeTimers();
      const s = slowNiskanen();
      openResearch(view, { fetch: s.fetch, limiter: noWait(), openExternal: () => {} });
      submit();
      await vi.advanceTimersByTimeAsync(2500);
      const status = dialog().querySelector('.pmd-research-status')!.textContent ?? '';
      expect(status).toMatch(/^\d+ results$/);
      expect(kinds()).not.toContain('Niskanen Center analysis');
      const before = titles();

      // The user scrolls down; then Niskanen answers.
      Object.defineProperty(dialog(), 'scrollTop', { configurable: true, value: 120 });
      s.answer();
      await vi.advanceTimersByTimeAsync(50);
      const after = titles();
      expect(after.slice(0, before.length)).toEqual(before.slice(0, Math.min(before.length, 60)));
      expect(kinds()).toContain('Niskanen Center analysis');
      const n = dialog().querySelectorAll('.pmd-research-result').length;
      expect(dialog().querySelector('.pmd-research-status')!.textContent).toBe(`${n} results`);
    });

    it('is ranked in place when the user has not scrolled', async () => {
      vi.useFakeTimers();
      const s = slowNiskanen();
      openResearch(view, { fetch: s.fetch, limiter: noWait(), openExternal: () => {} });
      submit();
      await vi.advanceTimersByTimeAsync(2500);
      s.answer();
      await vi.advanceTimersByTimeAsync(50);
      const items = Array.from(dialog().querySelectorAll('.pmd-research-result'));
      const isNisk = (x: Element): boolean => x.querySelector('.pmd-research-kind')?.textContent === 'Niskanen Center analysis';
      const nisk = items.findIndex(isNisk);
      expect(nisk).toBeGreaterThanOrEqual(0);
      // Ranked among the rest, not simply put at the end.
      expect(items.slice(nisk).some((x) => !isNisk(x))).toBe(true);
    });
  });
});

describe('Research panel: tabs and news articles', () => {
  /** The paper routes, plus GDELT answering the fake article list. */
  function newsFetch(gdelt: FetchResult | null = { ok: true, kind: 'json', text: GDELT_ARTLIST, finalUrl: 'https://api.gdeltproject.org/api/v2/doc/doc' }) {
    const base = fakeFetch();
    const calls: string[] = [];
    return {
      calls,
      fetch: async (u: string) => {
        calls.push(u);
        if (/api\.gdeltproject\.org/.test(u)) return gdelt ?? { ok: false, status: 429, error: 'The site answered 429' };
        return base.fetch(u);
      },
    };
  }
  const gate = (): NewsGate => {
    let t = 0;
    return new NewsGate({ now: () => t, sleep: async (ms) => void (t += ms) });
  };
  const search = async (q: string): Promise<void> => {
    (dialog().querySelector('.pmd-research-input') as HTMLInputElement).value = q;
    (dialog().querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    await flush();
  };
  beforeEach(() => __resetNewsForTests());

  it('the tabs are "Sources" and "Cards", with no openCaselist sign-in line or button', () => {
    openResearch(view, { fetch: newsFetch().fetch, limiter: noWait(), newsGate: gate() });
    const tabs = Array.from(dialog().querySelectorAll('[role="tab"]')).map((t) => t.textContent);
    expect(tabs).toEqual(['Sources', 'Cards']);
    (dialog().querySelector('#pmd-research-tab-cards') as HTMLButtonElement).click();
    expect(dialog().textContent).not.toMatch(/openCaselist|Cards on this/);
    expect(buttonsNamed(dialog(), 'Also search openCaselist')).toHaveLength(0);
    expect(buttonsNamed(dialog(), 'Sign in')).toHaveLength(0);
    expect(dialog().querySelector('.pmd-research-cards-signin, .pmd-research-caselist')).toBeNull();
    expect((dialog().querySelector('#pmd-research-pane-papers') as HTMLElement).hidden).toBe(true);
    (dialog().querySelector('#pmd-research-tab-papers') as HTMLButtonElement).click();
    expect((dialog().querySelector('#pmd-research-pane-papers') as HTMLElement).hidden).toBe(false);
    expect((dialog().querySelector('#pmd-research-pane-cards') as HTMLElement).hidden).toBe(true);
  });

  it('mixes labelled articles into the papers, and Cut a card opens Card from URL on the article', async () => {
    const f = newsFetch();
    const opened: string[] = [];
    openResearch(view, { fetch: f.fetch, limiter: noWait(), newsGate: gate(), openExternal: (u) => opened.push(u) });
    await search('zorbium levy emissions');
    const rows = Array.from(dialog().querySelectorAll('.pmd-research-result'));
    const articles = rows.filter((r) => r.classList.contains('pmd-research-article'));
    expect(articles.length).toBeGreaterThan(0);
    // Papers lead; articles sit among them, not in a block of their own.
    expect(rows[0]!.classList.contains('pmd-research-article')).toBe(false);
    expect(rows.slice(-1)[0]!.classList.contains('pmd-research-article') || rows.length > articles.length).toBe(true);
    const top = articles[0]!;
    expect(top.querySelector('.pmd-research-kind')!.textContent).toBe('Article · news.example.com');
    expect(top.querySelector('.pmd-research-title')!.textContent).toBe('Zorbium levy cuts emissions, study finds');
    expect(top.querySelector('.pmd-research-why')!.textContent).toContain('also in wire.example.org');
    // A headline with markup is shown as text.
    const g = articles.find((a) => a.textContent!.includes('Zorbium levy: what it means'))!;
    expect(g.querySelector('b')).toBeNull();
    expect(dialog().querySelector('.pmd-research-status')!.textContent).toBe(`${rows.length} results`);
    // The request carried the query words only.
    const req = new URL(f.calls.find((u) => /gdeltproject/.test(u))!);
    expect(req.searchParams.get('query')).toBe('zorbium levy emissions sourcelang:english');

    buttonsNamed(top, 'Open article')[0]!.click();
    expect(opened).toEqual(['https://news.example.com/2026/12/zorbium-levy-cuts-emissions']);
    buttonsNamed(top, 'Cut a card')[0]!.click();
    const cfu = document.querySelector('.pmd-cfu-dialog') as HTMLElement;
    expect((cfu.querySelector('.pmd-cfu-source') as HTMLTextAreaElement).value).toBe('https://news.example.com/2026/12/zorbium-levy-cuts-emissions');
    (Array.from(cfu.querySelectorAll('button')).find((b) => b.textContent === 'Cancel') as HTMLButtonElement).click();
  });

  it('a magazine article shows its outlet and excerpt, and Cut a card gets the publisher’s own page', async () => {
    const base = fakeFetch();
    const fetch = async (u: string): Promise<FetchResult> =>
      new URL(u).hostname === 'grist.org' ? { ok: true, kind: 'json', text: GRIST_POSTS, finalUrl: u } : /gdeltproject/.test(u) ? { ok: false, error: 'offline' } : base.fetch(u);
    openResearch(view, { fetch, limiter: noWait(), newsGate: gate() });
    await search('zorbium levy');
    const row = Array.from(dialog().querySelectorAll('.pmd-research-article')).find((r) => r.textContent!.includes('Three states weigh'))!;
    expect(row.querySelector('.pmd-research-kind')!.textContent).toBe('Article · Grist');
    expect(row.querySelector('.pmd-research-snippet')!.textContent).toContain('Lawmakers in three states');
    buttonsNamed(row, 'Cut a card')[0]!.click();
    const cfu = document.querySelector('.pmd-cfu-dialog') as HTMLElement;
    expect((cfu.querySelector('.pmd-cfu-source') as HTMLTextAreaElement).value).toBe('https://grist.org/climate/zorbium-levy-states/');
    (Array.from(cfu.querySelectorAll('button')).find((b) => b.textContent === 'Cancel') as HTMLButtonElement).click();
  });

  it('the News chip hides and shows the articles', async () => {
    openResearch(view, { fetch: newsFetch().fetch, limiter: noWait(), newsGate: gate() });
    await search('zorbium levy emissions');
    const n = (): number => dialog().querySelectorAll('.pmd-research-article').length;
    const before = n();
    expect(before).toBeGreaterThan(0);
    const chip = dialog().querySelector('.pmd-research-chip[data-group="news"]') as HTMLButtonElement;
    chip.click();
    expect(n()).toBe(0);
    expect(chip.getAttribute('aria-pressed')).toBe('false');
    expect(dialog().querySelector('.pmd-research-status')!.textContent).toContain('hidden by the kind filter');
    chip.click();
    expect(n()).toBe(before);
  });

  it('a journal-type filter leaves news out without asking for it', async () => {
    const f = newsFetch();
    openResearch(view, { fetch: f.fetch, limiter: noWait(), newsGate: gate() });
    (dialog().querySelector('#pmd-research-type') as HTMLSelectElement).value = 'article';
    await search('zorbium levy emissions');
    expect(f.calls.some((u) => /gdeltproject/.test(u))).toBe(false);
    expect(dialog().querySelectorAll('.pmd-research-article')).toHaveLength(0);
  });

  /** GDELT answers only when `release` is called. */
  function heldNews() {
    let release: () => void = () => {};
    const held = new Promise<void>((r) => (release = r));
    const base = fakeFetch();
    const calls: string[] = [];
    const fetch = async (u: string): Promise<FetchResult> => {
      calls.push(u);
      if (/gdeltproject/.test(u)) {
        await held;
        return { ok: true, kind: 'json', text: GDELT_ARTLIST, finalUrl: 'https://api.gdeltproject.org/api/v2/doc/doc' };
      }
      return base.fetch(u);
    };
    return { fetch, calls, release: () => release() };
  }

  it('articles that arrive while References is open show after Back', async () => {
    const n = heldNews();
    openResearch(view, { fetch: n.fetch, limiter: noWait(), newsGate: gate() });
    await search('zorbium levy emissions');
    expect(dialog().querySelectorAll('.pmd-research-article')).toHaveLength(0);
    buttonsNamed(dialog().querySelector('.pmd-research-result')!, 'References')[0]!.click();
    await flush();
    n.release();
    await flush();
    // Not mixed into the references list.
    expect(dialog().querySelectorAll('.pmd-research-article')).toHaveLength(0);
    buttonsNamed(dialog(), '← Back to results')[0]!.click();
    expect(dialog().querySelectorAll('.pmd-research-article').length).toBeGreaterThan(0);
  });

  it('an answer for an older search is dropped', async () => {
    const n = heldNews();
    openResearch(view, { fetch: n.fetch, limiter: noWait(), newsGate: gate() });
    await search('zorbium levy emissions');
    (dialog().querySelector('#pmd-research-type') as HTMLSelectElement).value = 'preprint';
    await search('imaginary levies');
    n.release();
    await flush();
    expect(dialog().querySelectorAll('.pmd-research-article')).toHaveLength(0);
    expect(n.calls.filter((u) => /gdeltproject/.test(u))).toHaveLength(1);
  });

  it('articles that arrive after the user scrolled go below the papers, not between them', async () => {
    const n = heldNews();
    openResearch(view, { fetch: n.fetch, limiter: noWait(), newsGate: gate() });
    await search('zorbium levy emissions');
    const papers = dialog().querySelectorAll('.pmd-research-result').length;
    dialog().scrollTop = 200;
    n.release();
    await flush();
    const rows = Array.from(dialog().querySelectorAll('.pmd-research-result'));
    expect(rows.length).toBeGreaterThan(papers);
    expect(rows.slice(0, papers).some((r) => r.classList.contains('pmd-research-article'))).toBe(false);
    expect(rows.slice(papers).every((r) => r.classList.contains('pmd-research-article'))).toBe(true);
  });

  it('when every paper source fails, the articles still show with a count', async () => {
    const fetch = async (u: string): Promise<FetchResult> =>
      /gdeltproject/.test(u) ? { ok: true, kind: 'json', text: GDELT_ARTLIST, finalUrl: 'https://api.gdeltproject.org/x' } : { ok: false, error: 'offline' };
    openResearch(view, { fetch, limiter: noWait(), newsGate: gate() });
    await search('zorbium levy emissions');
    const n = dialog().querySelectorAll('.pmd-research-article').length;
    expect(n).toBeGreaterThan(0);
    expect(dialog().querySelector('.pmd-research-status')!.textContent).toBe(`${n} results`);
  });

  it('a busy news source is left out quietly: the papers and the count show as usual', async () => {
    openResearch(view, { fetch: newsFetch(null).fetch, limiter: noWait(), newsGate: gate() });
    await search('imaginary levies');
    expect(dialog().querySelectorAll('.pmd-research-article')).toHaveLength(0);
    expect(dialog().querySelector('.pmd-research-status')!.textContent).toBe('5 results');
    expect(dialog().querySelector('.pmd-research-notes')!.textContent).toBe('');
    expect(dialog().textContent).not.toMatch(/GDELT|busy|didn.t answer|did not answer/i);
  });
});

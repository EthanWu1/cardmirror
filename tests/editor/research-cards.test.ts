// @vitest-environment jsdom
/**
 * Research → Cards on this: openCaselist's search, then the matching
 * open-source documents read with Scout's paced puller, then cards on the
 * topic shown with Insert and Copy.
 *
 * Every .docx is synthetic (built here from schema nodes and exported with
 * the app's own exporter); every school, team and caselist name is made
 * up. The client's fetch is mocked: no request leaves the test, and no
 * real account or file is used.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../src/editor/toast.js', () => ({ showToast: vi.fn() }));
const clip = vi.hoisted(() => ({ html: [] as string[] }));
vi.mock('../../src/editor/clipboard-write.js', () => ({
  CLIPBOARD_BUSY_MESSAGE: 'busy',
  writeClipboardText: vi.fn(async () => true),
  writeClipboardHtml: vi.fn(async (html: string) => {
    clip.html.push(html);
    return true;
  }),
}));

import type { Node as PMNode, Mark } from 'prosemirror-model';
import { EditorState, TextSelection } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { schema } from '../../src/schema/index.js';
import { newHeadingId } from '../../src/schema/ids.js';
import { toDocx } from '../../src/export/index.js';
import { fromDocx } from '../../src/import/index.js';
import { CaselistClient, CaselistError } from '../../src/editor/caselist/caselist-api.js';
import { DownloadPacer } from '../../src/editor/caselist/scout-cards.js';
import {
  __resetResearchCardsForTests,
  cleanCaselistQuery,
  DOCS_PER_LOAD,
  queryTerms,
  readCardsFrom,
  readSearchHits,
  scoreCard,
  searchCaselistFiles,
  SEARCH_PACE_MAX,
  type CardsDeps,
} from '../../src/editor/research/research-cards.js';
import { __resetCardsTabForTests, mountCardsTab, type CardsUiDeps } from '../../src/editor/research/research-cards-ui.js';

// ─── Synthetic Word files ─────────────────────────────────────────────

const N = schema.nodes;
const mk = (name: string, attrs?: Record<string, unknown>): Mark => schema.marks[name]!.create(attrs);
const t = (s: string, ...marks: Mark[]): PMNode => schema.text(s, marks);
const U = (): Mark => mk('underline_mark');
const H = (): Mark => mk('highlight', { color: 'cyan' });
const E = (): Mark => mk('emphasis_mark');

function card(tag: string, author: string, rest: string, body: PMNode[]): PMNode {
  return N['card']!.create(null, [
    N['tag']!.create({ id: newHeadingId() }, [t(tag)]),
    N['cite_paragraph']!.create(null, [t(author, mk('cite_mark')), t(rest)]),
    N['card_body']!.create(null, body),
  ]);
}

const taxCard = (): PMNode =>
  card('Carbon tax cuts emissions fast', 'Vale 25', ' (Mira Vale, Professor of Economics, 2025)', [
    t('A carbon tax '),
    t('cuts emissions', U()),
    t(' within years ', U(), H()),
    t('without', E(), H()),
    t(' slowing growth.'),
  ]);

async function docx(...cards: PMNode[]): Promise<Uint8Array> {
  const doc = N['doc']!.create(null, [N['pocket']!.create({ id: newHeadingId() }, [t('1AC')]), ...cards]);
  return toDocx(doc);
}

const PATH = (n: number): string => `samplepolicy25/ExampleHigh/ExampleAB/samplepolicy25-ExampleHigh-ExampleAB-Aff-Round${n}.docx`;

function hitRow(n: number, year = 2025): Record<string, unknown> {
  return {
    shard: 'samplepolicy25',
    year,
    type: 'file',
    caselist: 'samplepolicy25',
    caselist_display_name: 'Sample Policy 2025',
    school: 'ExampleHigh',
    school_display_name: 'Example High',
    team: 'ExampleAB',
    team_display_name: 'Example AB',
    path: PATH(n),
    download_path: PATH(n),
    title: `Round${n}.docx`,
    snippet: 'a <b>carbon</b> <b>tax</b>',
  };
}

/** A fetch serving /search and /download from tables; records requests. */
function mockFetch(search: unknown, files: Record<string, Uint8Array>): { fetch: typeof fetch; searches: string[]; downloads: string[]; auth: string[] } {
  const searches: string[] = [];
  const downloads: string[] = [];
  const auth: string[] = [];
  const fn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    auth.push(String((init?.headers as Record<string, string> | undefined)?.['Authorization'] ?? ''));
    if (url.pathname === '/v1/search') {
      searches.push(url.searchParams.get('q') ?? '');
      return new Response(JSON.stringify(search), { status: 200 });
    }
    if (url.pathname === '/v1/download') {
      const path = url.searchParams.get('path')!;
      downloads.push(path);
      const f = files[path];
      if (!f) return new Response('nope', { status: 404 });
      return new Response(f.slice().buffer as ArrayBuffer, { status: 200 });
    }
    return new Response('no route', { status: 404 });
  };
  return { fetch: fn as typeof fetch, searches, downloads, auth };
}

const noWait = (): DownloadPacer => new DownloadPacer(100, 60_000, 0);
const parse = (b: Uint8Array): Promise<PMNode> => fromDocx(b);

function depsFor(mock: ReturnType<typeof mockFetch>, extra: Partial<CardsDeps> = {}): CardsDeps {
  const client = new CaselistClient({ fetch: mock.fetch, token: () => 'test-token' });
  return { search: (q) => client.search(q), download: (p) => client.download(p), parse, pacer: noWait(), searchPacer: noWait(), ...extra };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 0));
};

beforeEach(() => {
  __resetResearchCardsForTests();
  __resetCardsTabForTests();
  clip.html.length = 0;
});

// ─── The pure parts ───────────────────────────────────────────────────

describe('query and search answer', () => {
  it('strips the characters openCaselist refuses', () => {
    expect(cleanCaselistQuery('  carbon | tax; now?! 100% $ + = ~^* & more ')).toBe('carbon tax now 100 more');
    expect(cleanCaselistQuery('a\u0000b')).toBe('a b');
    expect(cleanCaselistQuery('x'.repeat(300))).toHaveLength(200);
  });

  it('strips Solr syntax but keeps hyphens and apostrophes inside words', () => {
    expect(cleanCaselistQuery('"carbon tax" AND title:(cost-benefit) [1 TO 5] {x} a\\b c/d')).toBe(
      'carbon tax AND title cost-benefit 1 TO 5 x a b c d',
    );
    expect(cleanCaselistQuery("the nation's -carbon tax- 'quoted' don’t")).toBe("the nation's carbon tax quoted don’t");
    expect(cleanCaselistQuery('-- \' ’ :')).toBe('');
  });

  it('sends the search with the session token and the cleaned topic', async () => {
    const mock = mockFetch([], {});
    const hits = await searchCaselistFiles('carbon; tax', depsFor(mock));
    expect(hits).toEqual([]);
    expect(mock.searches).toEqual(['carbon tax']);
    expect(mock.auth).toEqual(['Bearer test-token']);
  });

  it('keeps only Word files, each once, newest year first', () => {
    const hits = readSearchHits([
      { type: 'team', team: 'ExampleAB', path: 'samplepolicy25/ExampleHigh/ExampleAB' },
      hitRow(1, 2023),
      hitRow(2, 2025),
      hitRow(2, 2025),
      { ...hitRow(3), download_path: 'samplepolicy25/x/y/notes.pdf' },
      { ...hitRow(4), download_path: '../../etc/passwd.docx' },
      null,
      'junk',
    ]);
    expect(hits.map((h) => h.downloadPath)).toEqual([PATH(2), PATH(1)]);
    expect(hits[0]).toMatchObject({ team: 'Example AB', school: 'Example High', caselist: 'Sample Policy 2025', year: 2025 });
    expect(() => readSearchHits({ error: 'x' })).toThrow(CaselistError);
  });

  it('scores cards by the topic words, tag first', () => {
    const terms = queryTerms('the carbon tax');
    expect(terms).toEqual(['carbon', 'tax']);
    const inTag = scoreCard({ tag: 'Carbon tax works', cite: '', body: '' }, terms);
    const inBody = scoreCard({ tag: 'Other', cite: '', body: 'a carbon taxes story' }, terms);
    expect(inTag).toBeGreaterThan(inBody);
    expect(inBody).toBeGreaterThan(0);
    expect(scoreCard({ tag: 'Unrelated', cite: '', body: 'nothing here' }, terms)).toBe(0);
  });
});

// ─── Pacing ───────────────────────────────────────────────────────────

describe('pacing', () => {
  it('reads at most DOCS_PER_LOAD documents per ask, spaced by the download pacer', async () => {
    const files: Record<string, Uint8Array> = {};
    for (let i = 1; i <= 6; i++) files[PATH(i)] = await docx(card(`Carbon tax point ${i}`, 'Vale 25', ' (2025)', [t(`Body ${i} about a carbon tax`)]));
    const mock = mockFetch([], files);
    let clock = 0;
    const startedAt: number[] = [];
    const pacer = new DownloadPacer(2, 60_000, 1_000, () => clock);
    const deps = depsFor(mock, {
      pacer,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      download: async (p) => {
        startedAt.push(clock);
        return new CaselistClient({ fetch: mock.fetch, token: () => 't' }).download(p);
      },
    });
    const hits = readSearchHits([1, 2, 3, 4, 5, 6].map((n) => hitRow(n)));
    const load = await readCardsFrom(hits, 'carbon tax', deps, new Set());
    expect(mock.downloads).toHaveLength(DOCS_PER_LOAD);
    expect(load!.read).toBe(DOCS_PER_LOAD);
    expect(load!.cards).toHaveLength(DOCS_PER_LOAD);
    // At most 2 downloads start in any 60 s, and never under 1 s apart.
    for (let i = 0; i < startedAt.length; i++) {
      expect(startedAt.filter((s) => s >= startedAt[i]! && s < startedAt[i]! + 60_000).length).toBeLessThanOrEqual(2);
      if (i > 0) expect(startedAt[i]! - startedAt[i - 1]!).toBeGreaterThanOrEqual(1_000);
    }
  });

  it('waits for the search limit and searches a topic once per session', async () => {
    const mock = mockFetch([hitRow(1)], {});
    let clock = 0;
    const waits: number[] = [];
    const searchPacer = new DownloadPacer(SEARCH_PACE_MAX, 60_000, 0, () => clock);
    const deps = depsFor(mock, {
      searchPacer,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    const stamps: number[] = [];
    for (const q of ['alpha topic', 'beta topic', 'gamma topic', 'delta topic', 'alpha topic']) {
      await searchCaselistFiles(q, deps, () => false, (ms) => waits.push(ms));
      stamps.push(clock);
    }
    expect(mock.searches).toEqual(['alpha topic', 'beta topic', 'gamma topic', 'delta topic']);
    expect(waits.length).toBeGreaterThan(0);
    expect(stamps[3]).toBeGreaterThanOrEqual(60_000);
    // The cached repeat did not wait or ask.
    expect(stamps[4]).toBe(stamps[3]);
  });

  it('stops when cancelled during the wait', async () => {
    const mock = mockFetch([hitRow(1)], {});
    const searchPacer = new DownloadPacer(1, 60_000, 0, () => 0);
    searchPacer.mark();
    const out = await searchCaselistFiles('topic', depsFor(mock, { searchPacer, sleep: async () => {} }), () => true);
    expect(out).toBeNull();
    expect(mock.searches).toEqual([]);
  });
});

// ─── The tab ──────────────────────────────────────────────────────────

function makeView(): EditorView {
  const doc = schema.nodes['doc']!.createChecked(null, [schema.nodes['paragraph']!.create(null, schema.text('Notes'))]);
  const el = document.createElement('div');
  document.body.appendChild(el);
  const view = new EditorView(el, { state: EditorState.create({ doc }) });
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 3)));
  return view;
}

interface Harness {
  root: HTMLElement;
  input: HTMLInputElement;
  form: HTMLFormElement;
  view: EditorView;
  destroy: () => void;
}

function mount(deps: Partial<CardsUiDeps>, query = 'carbon tax', enabled = true): Harness {
  const root = document.createElement('div');
  const form = document.createElement('form');
  const input = document.createElement('input');
  input.value = query;
  form.append(input);
  const papers = document.createElement('ol');
  root.append(form, papers);
  document.body.append(root);
  const view = makeView();
  const tab = mountCardsTab({ view, form, input, papers: [papers], enabled, deps });
  return {
    root,
    input,
    form,
    view,
    destroy: () => {
      tab.destroy();
      view.destroy();
      root.remove();
    },
  };
}

const cardsTab = (root: HTMLElement): HTMLButtonElement => root.querySelector('#pmd-research-tab-cards') as HTMLButtonElement;
const pane = (root: HTMLElement): HTMLElement => root.querySelector('.pmd-research-cards') as HTMLElement;
const named = (root: ParentNode, text: string): HTMLButtonElement[] =>
  Array.from(root.querySelectorAll('button')).filter((b) => b.textContent === text) as HTMLButtonElement[];

let h: Harness | null = null;
afterEach(() => {
  h?.destroy();
  h = null;
});

describe('Cards tab', () => {
  it('signed out: one line with a button that opens the sign-in, and no request', async () => {
    const mock = mockFetch([hitRow(1)], { [PATH(1)]: await docx(taxCard()) });
    let signedIn = false;
    const signIn = vi.fn(async () => {
      signedIn = true;
      return true;
    });
    h = mount({ ...depsFor(mock), signedIn: () => signedIn, signIn });
    expect(pane(h.root).hidden).toBe(true);
    cardsTab(h.root).click();
    await flush();
    expect(pane(h.root).hidden).toBe(false);
    const line = h.root.querySelector('.pmd-research-cards-signin') as HTMLElement;
    expect(line.hidden).toBe(false);
    expect(line.textContent).toContain('Sign in to openCaselist');
    expect(mock.searches).toEqual([]);
    expect(mock.downloads).toEqual([]);
    // The tab never shows a credential field of its own.
    expect(h.root.querySelector('input[type="password"], input[type="email"]')).toBeNull();

    named(line, 'Sign in')[0]!.click();
    await flush();
    await flush();
    expect(signIn).toHaveBeenCalledTimes(1);
    expect(line.hidden).toBe(true);
    expect(mock.searches).toEqual(['carbon tax']);
    expect(h.root.querySelectorAll('.pmd-research-card')).toHaveLength(1);
  });

  it('empty results: says so and downloads nothing', async () => {
    const mock = mockFetch([], {});
    h = mount({ ...depsFor(mock), signedIn: () => true });
    cardsTab(h.root).click();
    await flush();
    expect(mock.searches).toEqual(['carbon tax']);
    expect(mock.downloads).toEqual([]);
    expect(pane(h.root).querySelector('.pmd-research-status')!.textContent).toContain('No open-source documents');
    expect(h.root.querySelectorAll('.pmd-research-card')).toHaveLength(0);
  });

  it('loads only when asked: not on typing, and the Papers tab never fetches', async () => {
    const mock = mockFetch([], {});
    h = mount({ ...depsFor(mock), signedIn: () => true });
    h.input.value = 'carbon';
    h.input.dispatchEvent(new Event('input'));
    h.input.value = 'carbon tax';
    h.input.dispatchEvent(new Event('input'));
    h.form.dispatchEvent(new Event('submit', { cancelable: true }));
    await flush();
    expect(mock.searches).toEqual([]);
    cardsTab(h.root).click();
    await flush();
    expect(mock.searches).toEqual(['carbon tax']);
  });

  it('renders hostile text from a document as text, never as HTML', async () => {
    const hostile = card('<img src=x onerror="window.__pwned=1"> carbon tax', '<script>window.__pwned=2</script> Vale 25', ' <b>bold</b>', [
      t('<iframe src="javascript:alert(1)"></iframe> a carbon tax body'),
    ]);
    const row = { ...hitRow(1), team_display_name: '<a href="javascript:alert(1)">Example AB</a>' };
    const mock = mockFetch([row], { [PATH(1)]: await docx(hostile) });
    h = mount({ ...depsFor(mock), signedIn: () => true });
    cardsTab(h.root).click();
    await flush();
    const li = h.root.querySelector('.pmd-research-card') as HTMLElement;
    expect(li).not.toBeNull();
    expect(li.querySelector('img, script, iframe, a, b')).toBeNull();
    expect(li.querySelector('.pmd-research-title')!.textContent).toBe('<img src=x onerror="window.__pwned=1"> carbon tax');
    expect(li.textContent).toContain('<a href="javascript:alert(1)">Example AB</a>');
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
  });

  it('Insert puts a real card at the cursor with underline, highlight, emphasis and cite kept; Copy keeps them too', async () => {
    const mock = mockFetch([hitRow(1)], { [PATH(1)]: await docx(taxCard(), card('Unrelated point', 'Other 20', ' (2020)', [t('nothing to see')])) });
    h = mount({ ...depsFor(mock), signedIn: () => true });
    cardsTab(h.root).click();
    await flush();
    const items = h.root.querySelectorAll('.pmd-research-card');
    expect(items).toHaveLength(1);
    const li = items[0] as HTMLElement;
    expect(li.querySelector('.pmd-research-title')!.textContent).toBe('Carbon tax cuts emissions fast');
    expect(li.querySelector('.pmd-research-card-cite')!.textContent).toContain('Vale 25');
    expect(li.querySelector('.pmd-research-card-source')!.textContent).toBe('Example AB · Example High · Sample Policy 2025');
    expect(li.querySelector('.pmd-research-card-preview')!.textContent).toContain('A carbon tax cuts emissions');

    named(li, 'Insert')[0]!.click();
    const doc = h.view.state.doc;
    const cards: PMNode[] = [];
    doc.forEach((n) => {
      if (n.type.name === 'card') cards.push(n);
    });
    expect(cards).toHaveLength(1);
    const inserted = cards[0]!;
    expect(inserted.child(0).type.name).toBe('tag');
    expect(inserted.child(0).textContent).toBe('Carbon tax cuts emissions fast');
    const marksOn = (text: string): string[] => {
      let names: string[] = [];
      inserted.descendants((n) => {
        if (n.isText && n.text === text) names = n.marks.map((m) => m.type.name).sort();
      });
      return names;
    };
    expect(marksOn('cuts emissions')).toContain('underline_mark');
    expect(marksOn(' within years ')).toEqual(expect.arrayContaining(['underline_mark', 'highlight']));
    expect(marksOn('without')).toEqual(expect.arrayContaining(['emphasis_mark', 'highlight']));
    expect(marksOn('Vale 25')).toContain('cite_mark');
    // The caret sits in the inserted card's tag.
    expect(h.view.state.selection.$from.parent.type.name).toBe('tag');

    named(li, 'Copy')[0]!.click();
    await flush();
    expect(clip.html).toHaveLength(1);
    const copied = document.createElement('div');
    copied.innerHTML = clip.html[0]!;
    expect(copied.textContent).toContain('Carbon tax cuts emissions fast');
    // Formatting travels as markup, not just text.
    expect(copied.querySelector('.pmd-underline')?.textContent).toContain('cuts emissions');
    expect(copied.querySelector('.pmd-emphasis')?.textContent).toBe('without');
    expect(copied.querySelector('.pmd-cite')?.textContent).toBe('Vale 25');
  });

  it('Read more documents continues past the first batch, without searching again', async () => {
    const files: Record<string, Uint8Array> = {};
    const rows = [];
    for (let i = 1; i <= DOCS_PER_LOAD + 2; i++) {
      files[PATH(i)] = await docx(card(`Carbon tax point ${i}`, 'Vale 25', ' (2025)', [t(`A carbon tax body ${i}`)]));
      rows.push(hitRow(i));
    }
    const mock = mockFetch(rows, files);
    h = mount({ ...depsFor(mock), signedIn: () => true });
    cardsTab(h.root).click();
    await flush();
    expect(mock.downloads).toHaveLength(DOCS_PER_LOAD);
    const more = named(h.root, 'Read 2 more documents')[0]!;
    expect(more.hidden).toBe(false);
    more.click();
    await flush();
    expect(mock.searches).toHaveLength(1);
    expect(mock.downloads).toHaveLength(DOCS_PER_LOAD + 2);
    expect(h.root.querySelectorAll('.pmd-research-card')).toHaveLength(DOCS_PER_LOAD + 2);
  });

  it('a sign-in that expires mid-search shows the sign-in line', async () => {
    let signedIn = true;
    const deps: Partial<CardsUiDeps> = {
      signedIn: () => signedIn,
      search: async () => {
        signedIn = false;
        throw new CaselistError('auth', 401);
      },
      download: async () => {
        throw new Error('no');
      },
      parse,
      searchPacer: noWait(),
      pacer: noWait(),
    };
    h = mount(deps);
    cardsTab(h.root).click();
    await flush();
    expect((h.root.querySelector('.pmd-research-cards-signin') as HTMLElement).hidden).toBe(false);
  });

  it('a document that failed because the sign-in expired is read again after signing in', async () => {
    const mock = mockFetch([hitRow(1)], { [PATH(1)]: await docx(taxCard()) });
    const client = new CaselistClient({ fetch: mock.fetch, token: () => 'test-token' });
    let signedIn = true;
    let downloads = 0;
    h = mount({
      ...depsFor(mock),
      signedIn: () => signedIn,
      signIn: async () => {
        signedIn = true;
        return true;
      },
      download: async (p) => {
        downloads += 1;
        if (downloads === 1) {
          signedIn = false;
          throw new CaselistError('auth', 401);
        }
        return client.download(p);
      },
    });
    cardsTab(h.root).click();
    await flush();
    const line = h.root.querySelector('.pmd-research-cards-signin') as HTMLElement;
    expect(line.hidden).toBe(false);
    expect(h.root.querySelectorAll('.pmd-research-card')).toHaveLength(0);
    named(line, 'Sign in')[0]!.click();
    await flush();
    await flush();
    expect(downloads).toBe(2);
    expect(mock.searches).toHaveLength(1);
    expect(h.root.querySelectorAll('.pmd-research-card')).toHaveLength(1);
  });

  it('says which failures can recover: auth, then the rest not tried', async () => {
    const mock = mockFetch([], {});
    const deps = depsFor(mock, {
      download: async () => {
        throw new CaselistError('auth', 401);
      },
    });
    const load = await readCardsFrom(readSearchHits([1, 2].map((n) => hitRow(n))), 'carbon tax', deps, new Set());
    expect(load!.failures).toEqual([
      { path: PATH(1), kind: 'auth' },
      { path: PATH(2), kind: 'not-tried' },
    ]);
  });

  it('never downloads again a missing file, a non-Word file, or one the reader refuses', async () => {
    const files: Record<string, Uint8Array> = {
      // PATH(1) is missing (404).
      [PATH(2)]: new TextEncoder().encode('not a zip at all'),
      [PATH(3)]: await docx(taxCard()),
    };
    const mock = mockFetch([1, 2, 3].map((n) => hitRow(n)), files);
    h = mount({
      ...depsFor(mock),
      signedIn: () => true,
      // Stands in for the zip-bomb check refusing the file.
      parse: async () => {
        throw new Error('Document too large to read safely');
      },
    });
    cardsTab(h.root).click();
    await flush();
    expect([...mock.downloads].sort()).toEqual([PATH(1), PATH(2), PATH(3)].sort());
    expect(named(h.root, 'Find cards')[0]!.hidden).toBe(false);
    named(h.root, 'Find cards')[0]!.click();
    await flush();
    cardsTab(h.root).click();
    await flush();
    expect(mock.downloads).toHaveLength(3);
    expect(Array.from(h.root.querySelectorAll('button')).some((b) => /more document/.test(b.textContent ?? '') && !b.hidden)).toBe(false);
  });

  it('closed mid-load and reopened: idle, not "0 documents read"', async () => {
    const mock = mockFetch([hitRow(1)], {});
    const never = new Promise<never>(() => {});
    h = mount({ ...depsFor(mock), signedIn: () => true, download: () => never });
    cardsTab(h.root).click();
    await flush();
    expect(pane(h.root).querySelector('.pmd-research-status')!.textContent).toMatch(/Reading document/);
    h.destroy();
    h = mount({ ...depsFor(mock), signedIn: () => true });
    const status = pane(h.root).querySelector('.pmd-research-status')!.textContent ?? '';
    expect(status).toBe('');
    expect(status).not.toMatch(/0 documents/);
    expect(h.root.querySelectorAll('.pmd-research-card')).toHaveLength(0);
  });

  it('is off, with a note, where the edition cannot go online', async () => {
    const mock = mockFetch([], {});
    h = mount({ ...depsFor(mock), signedIn: () => true }, 'carbon tax', false);
    cardsTab(h.root).click();
    await flush();
    expect(mock.searches).toEqual([]);
    expect(named(h.root, 'Find cards')[0]!.disabled).toBe(true);
  });
});

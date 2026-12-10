// @vitest-environment jsdom
/**
 * The card library in the renderer: the Cards tab section searches as the
 * user types and Insert puts the real card (marks kept) at the cursor
 * through the Cards tab's insert path; the port client; and resolving an
 * openCaselist bulk download with the user's session (mocked: 401, 429).
 * All data is invented.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../src/editor/toast.js', () => ({ showToast: vi.fn() }));

import { EditorState } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import type { Mark, Node as PMNode } from 'prosemirror-model';
import { schema, newHeadingId } from '../../src/schema/index.js';
import { insertCardsNear } from '../../src/editor/browser-ext/insert-cards.js';
import { showToast } from '../../src/editor/toast.js';
import { libraryCardNode, mountCardLibraryResults, sourceCutText, sourceCutUrl, sourcesSummary, teamsText } from '../../src/editor/research/card-library-ui.js';
import { wrapCardLibraryPort, type CardLibraryClient } from '../../src/editor/card-library-client.js';
import { resolveBulkDownload } from '../../src/editor/card-library-download.js';
import { CaselistError } from '../../src/editor/caselist/caselist-api.js';
import type { CardLibraryHit, CardLibraryQueryParams, CardLibrarySource, CardLibraryStatus } from '../../src/editor/card-library-protocol.js';
import { sourceStatusText, formatBytes } from '../../src/editor/research/card-library-settings-ui.js';
import { insertCite, withLibraryHead } from '../../src/editor/card-library-cite.js';

function makeView(): EditorView {
  const doc = schema.nodes['doc']!.createChecked(null, [schema.nodes['paragraph']!.create(null, schema.text('Notes'))]);
  const el = document.createElement('div');
  document.body.appendChild(el);
  return new EditorView(el, { state: EditorState.create({ doc }) });
}

function libraryCard(): PMNode {
  return schema.nodes['card']!.createChecked(null, [
    schema.nodes['tag']!.create({ id: newHeadingId() }, schema.text('Tariffs hurt growth')),
    schema.nodes['cite_paragraph']!.create(null, [schema.text('Smith 24', [schema.marks['cite_mark']!.create()]), schema.text(', Jane Smith, Example Review, 2024')]),
    schema.nodes['card_body']!.create(null, [
      schema.text('Tariffs', [schema.marks['underline_mark']!.create(), schema.marks['highlight']!.create({ color: 'cyan' })]),
      schema.text(' raise prices', [schema.marks['underline_mark']!.create()]),
      schema.text(' for everyone.'),
    ]),
  ]);
}

const HIT: CardLibraryHit = {
  id: 7,
  tag: 'Tariffs hurt growth.',
  tagRaw: 'tariffs hurt growth',
  cite: 'Smith 24. Jane Smith. 2024. “Tariff Notes.” Example Review.',
  citeMark: [0, 8],
  citeFields: { a: [{ n: 'Jane Smith', q: '' }], y: 2024, t: 'Tariff Notes', p: 'Example Review' },
  citeRaw: 'Smith 24, Jane Smith, Example Review, 2024 zz 🥬',
  shortCite: 'Smith 24',
  preview: 'Tariffs raise prices for everyone.',
  source: 'OpenEv 2025 · Camp',
  season: 2025,
  teams: 4,
  words: 5,
  tier: 0,
  quality: 70,
  highlighted: false,
};

const SOURCE: CardLibrarySource = {
  key: 'u:example.org/tariff-notes',
  title: 'Tariff Notes',
  publication: 'Example Review',
  author: 'Jane Smith',
  quals: 'professor of economics at Example University',
  moreAuthors: false,
  year: 2024,
  url: 'https://example.org/tariff-notes',
  doi: '',
  teams: 4,
  cards: 3,
  quality: 80,
};

const STATUS: CardLibraryStatus ={ ready: true, paused: false, busy: false, sources: [], cards: 10, unique: 8, diskBytes: 1024 };

function fakeClient(): CardLibraryClient & { queries: CardLibraryQueryParams[] } {
  const queries: CardLibraryQueryParams[] = [];
  return {
    queries,
    status: async () => STATUS,
    query: async (p) => {
      queries.push(p);
      const hits = /tariff/i.test(p.query) ? [HIT] : [];
      return { qid: p.qid, cancelled: false, total: hits.length, offset: 0, hits, tookMs: 3 };
    },
    page: async (p) => ({ qid: p.qid, cancelled: false, total: 1, offset: p.offset, hits: [], tookMs: 1 }),
    cancel: () => {},
    card: async (id) => ({ json: id === 7 ? libraryCard().toJSON() : null }),
    download: async () => ({ started: true }),
    cancelDownload: async () => {},
    remove: async () => {},
    rebuild: async () => {},
    pause: async () => {},
    downloadPack: async () => ({ started: true }),
    cancelExport: async () => {},
    stance: async (p) => ({ qid: p.qid, cancelled: false, state: 'missing', hits: [], total: 1, scored: 0, hidden: 0, tookMs: 0 }),
    stanceStatus: async () => ({ installed: false, downloading: false, got: 0, total: 0, bytes: 95_903_138 }),
    stanceDownload: async () => ({ started: true }),
    sources: async (p) => ({ qid: p.qid, cancelled: false, sources: [SOURCE], total: 1, scanned: 1, capped: false, tookMs: 1 }),
    sourceCards: async (p) => ({ qid: p.qid, cancelled: false, total: p.key === SOURCE.key ? 1 : 0, offset: 0, hits: p.key === SOURCE.key ? [HIT] : [], tookMs: 1 }),
    onChanged: () => () => {},
    onStatus: () => () => {},
  };
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

describe('Cards tab: card library section', () => {
  let view: EditorView;
  let pane: HTMLElement;
  let form: HTMLFormElement;
  let input: HTMLInputElement;

  beforeEach(() => {
    view = makeView();
    pane = document.createElement('div');
    pane.append(document.createElement('section'));
    form = document.createElement('form');
    input = document.createElement('input');
    form.append(input);
    document.body.append(form, pane);
    vi.mocked(showToast).mockClear();
  });
  afterEach(() => {
    view.destroy();
    document.body.replaceChildren();
  });

  it('comes first, searches as the user types, and shows the teams count', async () => {
    const client = fakeClient();
    const lib = mountCardLibraryResults({
      pane,
      input,
      form,
      view,
      insert: (v, c) => insertCardsNear(v, [c], v.state.selection.head),
      copy: async () => true,
      client: async () => client,
      showAll: () => false,
      debounceMs: 0,
    });
    expect(lib.active).toBe(true);
    expect(pane.firstElementChild?.className).toContain('pmd-card-library');
    input.value = 'tariffs';
    input.dispatchEvent(new Event('input'));
    await tick(5);
    expect(client.queries).toHaveLength(1);
    expect(client.queries[0]!.all).toBe(false);
    const rows = pane.querySelectorAll('.pmd-card-library-card');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toContain('Tariffs hurt growth.');
    expect(rows[0]!.textContent).toContain('cut by 4 teams');
    expect(rows[0]!.textContent).toContain('Not highlighted');
    // No "where it came from" line.
    expect(rows[0]!.textContent).not.toContain('OpenEv 2025');
    // The cite is rebuilt in the user's style (Default: "Smith ’24").
    expect(rows[0]!.querySelector('.pmd-card-library-cite-mark')?.textContent).toBe('Smith ’24');
    expect(pane.textContent).toContain('1 matching card.');
    expect(pane.textContent).not.toMatch(/\d\s*ms\b/);
    // The model is not downloaded: a one-time download button, no toggle.
    const dl = pane.querySelector<HTMLButtonElement>('.pmd-card-library-stance-download')!;
    expect(dl.hidden).toBe(false);
    expect(dl.textContent).toBe('Download the “for my argument” filter (~96 MB)');
    expect(pane.querySelector<HTMLElement>('.pmd-card-library-against-toggle')!.hidden).toBe(true);
    lib.destroy();
    expect(pane.querySelector('.pmd-card-library')).toBeNull();
  });

  it('switches to Sources: the most-cut articles, with Open, Cut a card and Show its cards', async () => {
    const client = fakeClient();
    const asked: number[] = [];
    const sources = client.sources;
    client.sources = async (p) => {
      asked.push(p.qid);
      return sources(p);
    };
    const opened: string[] = [];
    const cut: string[] = [];
    const lib = mountCardLibraryResults({
      pane,
      input,
      form,
      view,
      insert: (v, c) => insertCardsNear(v, [c], v.state.selection.head),
      copy: async () => true,
      client: async () => client,
      showAll: () => false,
      debounceMs: 0,
      research: { fetch: null, openExternal: (u) => opened.push(u), cutCard: (u) => cut.push(u) },
    });
    const viewBtn = (label: string) => [...pane.querySelectorAll<HTMLButtonElement>('.pmd-card-library-switch button')].find((b) => b.textContent === label)!;
    expect(viewBtn('Cards').getAttribute('aria-pressed')).toBe('true');
    expect(viewBtn('Sources').getAttribute('aria-pressed')).toBe('false');
    input.value = 'tariffs';
    lib.search();
    await tick(5);
    // Sources are asked for only when that view is opened.
    expect(asked).toEqual([]);
    viewBtn('Sources').click();
    await tick(5);
    expect(asked).toHaveLength(1);
    expect(viewBtn('Sources').getAttribute('aria-pressed')).toBe('true');
    expect(pane.querySelector<HTMLElement>('.pmd-card-library-results')!.hidden).toBe(true);
    const row = pane.querySelector<HTMLElement>('.pmd-card-library-source')!;
    expect(row.querySelector('.pmd-research-title')?.textContent).toBe('Tariff Notes');
    expect(row.textContent).toContain('Example Review · 2024');
    expect(row.textContent).toContain('Jane Smith, professor of economics at Example University');
    expect(row.textContent).toContain('cut by 4 teams in 3 cards');
    expect(pane.querySelector('.pmd-card-library-status')?.textContent).toBe('1 source from 1 matching card, most-cut first.');
    // No network here: no OpenAlex buttons.
    expect(row.textContent).not.toContain('More from this author');
    const rowBtn = (label: string) => [...row.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === label)!;
    rowBtn('Open').click();
    rowBtn('Cut a card').click();
    expect(opened).toEqual(['https://example.org/tariff-notes']);
    expect(cut).toEqual(['https://example.org/tariff-notes']);
    // Switching back and forth does not ask again.
    viewBtn('Cards').click();
    viewBtn('Sources').click();
    await tick(5);
    expect(asked).toHaveLength(1);

    rowBtn('Show its cards').click();
    await tick(5);
    expect(viewBtn('Cards').getAttribute('aria-pressed')).toBe('true');
    const filter = pane.querySelector<HTMLElement>('.pmd-card-library-filter')!;
    expect(filter.hidden).toBe(false);
    expect(filter.textContent).toContain('Cards cut from “Tariff Notes”');
    expect(pane.querySelectorAll('.pmd-card-library-card')).toHaveLength(1);
    expect(pane.querySelector('.pmd-card-library-status')?.textContent).toBe('1 card from this source.');
    // Show all cards: the search again, no filter.
    [...filter.querySelectorAll('button')].find((b) => b.textContent === 'Show all cards')!.click();
    await tick(5);
    expect(filter.hidden).toBe(true);
    expect(client.queries).toHaveLength(2);
    expect(pane.querySelector('.pmd-card-library-status')?.textContent).toBe('1 matching card.');
    lib.destroy();
  });

  it('Sources view: a new search refreshes it, and an empty answer says why', async () => {
    const client = fakeClient();
    client.sources = async (p) => ({ qid: p.qid, cancelled: false, sources: [], total: 0, scanned: 1, capped: false, tookMs: 1 });
    const lib = mountCardLibraryResults({
      pane,
      input,
      form,
      view,
      insert: () => 'ok',
      copy: async () => true,
      client: async () => client,
      showAll: () => false,
      debounceMs: 0,
    });
    [...pane.querySelectorAll<HTMLButtonElement>('.pmd-card-library-switch button')].find((b) => b.textContent === 'Sources')!.click();
    input.value = 'tariffs';
    lib.search();
    await tick(5);
    expect(pane.querySelector('.pmd-card-library-status')?.textContent).toBe('The matching cards name no article or book (no URL or title in their cites).');
    input.value = 'nothing here';
    lib.search();
    await tick(5);
    expect(pane.querySelector('.pmd-card-library-status')?.textContent).toBe('No cards in the library match this.');
    lib.destroy();
  });

  it('words for the Sources view', () => {
    expect(sourceCutText(1, 1)).toBe('cut by 1 team in 1 card');
    expect(sourceCutText(5, 12)).toBe('cut by 5 teams in 12 cards');
    expect(sourceCutUrl({ url: 'https://example.org/x', doi: '10.1000/y' })).toBe('https://doi.org/10.1000/y');
    expect(sourceCutUrl({ url: 'www.example.org/x', doi: '' })).toBe('https://www.example.org/x');
    expect(sourceCutUrl({ url: 'Ch. 4', doi: '' })).toBe('');
    expect(sourcesSummary({ total: 12, scanned: 3000, capped: true }, 9000)).toBe('12 sources from the first 3,000 matching cards, most-cut first.');
  });

  it('Insert puts the real card at the cursor with its marks', async () => {
    const lib = mountCardLibraryResults({
      pane,
      input,
      form,
      view,
      insert: (v, c) => insertCardsNear(v, [c], v.state.selection.head),
      copy: async () => true,
      client: async () => fakeClient(),
      debounceMs: 0,
      showAll: () => false,
    });
    input.value = 'tariffs';
    lib.search();
    await tick(5);
    const insert = [...pane.querySelectorAll('button')].find((b) => b.textContent === 'Insert')!;
    insert.click();
    await tick(5);
    let card: PMNode | null = null;
    view.state.doc.forEach((n) => {
      if (n.type.name === 'card') card = n;
    });
    expect(card).not.toBeNull();
    const marks = new Set<string>();
    card!.descendants((n) => {
      n.marks.forEach((m: Mark) => marks.add(m.type.name));
    });
    expect(marks).toEqual(new Set(['cite_mark', 'underline_mark', 'highlight']));
    // The cleaned tag and the library cite replace the originals; the body
    // and its marks are untouched.
    expect(card!.child(0).textContent).toBe('Tariffs hurt growth.');
    const cite = card!.child(1);
    expect(cite.type.name).toBe('cite_paragraph');
    expect(cite.textContent).not.toContain('🥬');
    expect(cite.textContent).not.toContain('[Qualifications]');
    expect(cite.textContent).toContain('Smith ’24');
    expect(cite.textContent).toContain('Tariff Notes');
    const marked: string[] = [];
    cite.forEach((t) => {
      if (t.marks.some((m) => m.type.name === 'cite_mark')) marked.push(t.textContent);
    });
    expect(marked.join('')).toContain('Smith ’24');
    expect(card!.child(2).textContent).toBe('Tariffs raise prices for everyone.');
    expect(vi.mocked(showToast)).toHaveBeenCalledWith('Card inserted.');
    lib.destroy();
  });

  it('reorders with the "for my argument" filter and can show cards against too', async () => {
    const client = fakeClient();
    const against: boolean[] = [];
    const forHit = { ...HIT, id: 8, tag: 'Tariffs do hurt growth.', stance: 'for' as const };
    const antiHit = { ...HIT, id: 9, tag: 'Tariffs help growth.', stance: 'against' as const };
    client.stance = async (p) => {
      against.push(p.against === true);
      const hits = p.against ? [forHit, antiHit] : [forHit];
      return { qid: p.qid, cancelled: false, state: 'ok', hits, total: hits.length, scored: 2, hidden: p.against ? 0 : 1, tookMs: 40 };
    };
    const lib = mountCardLibraryResults({ pane, input, form, view, insert: () => 'ok', copy: async () => true, client: async () => client, debounceMs: 0, showAll: () => false });
    input.value = 'tariffs';
    lib.search();
    await tick(10);
    let rows = pane.querySelectorAll('.pmd-card-library-card');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toContain('Tariffs do hurt growth.');
    expect(pane.textContent).toContain('1 against this hidden');
    const toggle = pane.querySelector<HTMLElement>('.pmd-card-library-against-toggle')!;
    expect(toggle.hidden).toBe(false);
    expect(pane.querySelector<HTMLElement>('.pmd-card-library-stance-download')!.hidden).toBe(true);
    const box = toggle.querySelector('input')!;
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    await tick(10);
    rows = pane.querySelectorAll('.pmd-card-library-card');
    expect(rows).toHaveLength(2);
    expect(rows[1]!.textContent).toContain('Against');
    expect(against).toEqual([false, true]);
    lib.destroy();
  });

  it('keeps raising query ids after the panel is closed and opened again', async () => {
    const client = fakeClient();
    const mount = () =>
      mountCardLibraryResults({ pane, input, form, view, insert: () => 'ok', copy: async () => true, client: async () => client, debounceMs: 0, showAll: () => false });
    const a = mount();
    for (const q of ['t', 'ta', 'tar', 'tariffs']) {
      input.value = q;
      a.search();
      await tick(2);
    }
    a.destroy();
    const b = mount();
    input.value = 'tariff';
    b.search();
    await tick(2);
    const ids = client.queries.map((q) => q.qid);
    expect(ids[ids.length - 1]).toBeGreaterThan(Math.max(...ids.slice(0, -1)));
    b.destroy();
  });

  it('is absent where the shell has no card library', () => {
    const lib = mountCardLibraryResults({ pane, input, form, view, insert: () => 'ok', copy: async () => true });
    expect(lib.active).toBe(false);
    expect(pane.querySelector('.pmd-card-library')).toBeNull();
  });

  it('words', () => {
    expect(teamsText(1)).toBe('');
    expect(teamsText(3)).toBe('cut by 3 teams');
    expect(formatBytes(1.5 * 1024 ** 3)).toBe('1.5 GB');
    expect(
      sourceStatusText({ id: 1, kind: 'caselist', label: 'hspolicy25', season: 2025, status: 'downloading', files: 0, filesDone: 0, filesFailed: 0, cards: 0, bytes: 0, addedAt: 0, download: { name: 'x', got: 512 * 1024 ** 2, total: 1024 ** 3 } }),
    ).toBe('Downloading 50% (512.0 MB of 1.0 GB)');
  });
});

describe('card library port client', () => {
  it('answers requests and passes pushes on', async () => {
    const ch = new MessageChannel();
    const service = ch.port2;
    service.onmessage = (e: MessageEvent) => {
      const m = e.data as { id: number; op: string; args: unknown };
      if (m.op === 'status') service.postMessage({ id: m.id, ok: true, result: STATUS });
      else if (m.op === 'sources') service.postMessage({ id: m.id, ok: true, result: { qid: (m.args as { qid: number }).qid, cancelled: false, sources: [SOURCE], total: 1, scanned: 3, capped: false, tookMs: 1 } });
      else if (m.op === 'sourceCards') {
        const a = m.args as { qid: number; key: string; limit: number };
        service.postMessage({ id: m.id, ok: true, result: { qid: a.qid, cancelled: a.key !== SOURCE.key, total: 1, offset: 0, hits: [HIT], tookMs: 1 } });
      } else service.postMessage({ id: m.id, ok: false, error: 'nope' });
    };
    const client = wrapCardLibraryPort(ch.port1);
    expect((await client.status()).unique).toBe(8);
    expect((await client.sources({ qid: 4, limit: 10 })).sources[0]!.key).toBe(SOURCE.key);
    expect((await client.sourceCards({ qid: 4, key: SOURCE.key, limit: 10 })).hits[0]!.id).toBe(HIT.id);
    expect((await client.sourceCards({ qid: 4, key: 'u:other', limit: 10 })).cancelled).toBe(true);
    await expect(client.rebuild()).rejects.toThrow('nope');
    const seen: number[] = [];
    client.onStatus((s) => seen.push(s.unique));
    service.postMessage({ push: 'status', status: { ...STATUS, unique: 9 } });
    await tick(10);
    expect(seen).toEqual([9]);
    ch.port1.close();
    ch.port2.close();
  });
});

describe('resolving an openCaselist bulk download', () => {
  const LIST = [
    { name: 'hsld25-all-2026-11-24.zip', url: 'https://b.example.com/weekly/hsld25/hsld25-all-2026-11-24.zip' },
    { name: 'hsld25-all-2026-12-01.zip', url: 'https://b.example.com/weekly/hsld25/hsld25-all-2026-12-01.zip' },
  ];

  it('picks the newest all zip', async () => {
    const r = await resolveBulkDownload('hsld25', { list: async () => LIST });
    expect(r).toEqual({ ok: true, request: { caselist: 'hsld25', name: 'hsld25-all-2026-12-01.zip', url: LIST[1]!.url } });
  });

  it('reports a signed-out session (401) without retrying', async () => {
    let calls = 0;
    const r = await resolveBulkDownload('hsld25', {
      list: async () => {
        calls++;
        throw new CaselistError('auth', 401);
      },
    });
    expect(r).toMatchObject({ ok: false, kind: 'auth' });
    expect(calls).toBe(1);
  });

  it('waits on 429, one request at a time, then succeeds', async () => {
    const waits: number[] = [];
    let calls = 0;
    const r = await resolveBulkDownload('hsld25', {
      sleep: async (ms) => void waits.push(ms),
      list: async () => {
        calls++;
        if (calls < 3) throw new CaselistError('rate-limit', 429);
        return LIST;
      },
    });
    expect(r.ok).toBe(true);
    expect(waits).toEqual([30_000, 60_000]);
  });

  it('says when there is no bulk file yet', async () => {
    const r = await resolveBulkDownload('hsld25', { list: async () => [] });
    expect(r).toMatchObject({ ok: false, kind: 'none' });
  });
});

describe('withLibraryHead', () => {
  const make = (tagText: string, citeText: string) =>
    schema.nodes['card']!.createChecked(null, [
      schema.nodes['tag']!.create({ id: newHeadingId() }, tagText ? schema.text(tagText) : null),
      schema.nodes['cite_paragraph']!.create(null, schema.text(citeText)),
      schema.nodes['card_body']!.create(null, schema.text('Body', [schema.marks['highlight']!.create({ color: 'cyan' })])),
    ]);

  it('cleans the card’s own tag, keeps an empty tag empty, keeps the body marks', () => {
    const a = withLibraryHead(make('1AC — tariffs hurt growth', 'Old cite'), { text: 'New cite', markFrom: 0, markTo: 3 });
    expect(a.child(0).textContent).toBe('Tariffs hurt growth.');
    expect(a.child(1).textContent).toBe('New cite');
    expect(a.child(2).firstChild!.marks.map((m) => m.type.name)).toEqual(['highlight']);
    const b = withLibraryHead(make('', 'Old cite'), null);
    expect(b.child(0).textContent).toBe('');
    expect(b.child(1).textContent).toBe('Old cite');
  });

  it('keeps the original cite when the library only sent a shortened copy', () => {
    const long = `${'x'.repeat(598)}…`;
    expect(insertCite({ cite: long, citeMark: [0, 0], citeFields: null })).toBeNull();
    expect(insertCite({ cite: 'Short cite', citeMark: [0, 5], citeFields: null })).toEqual({ text: 'Short cite', markFrom: 0, markTo: 5 });
  });
});

describe('libraryCardNode', () => {
  const card = (marks: Mark[] = []) =>
    schema.nodes['card']!.createChecked(null, [
      schema.nodes['tag']!.create({ id: newHeadingId() }, schema.text('Invented tag')),
      schema.nodes['card_body']!.create(null, schema.text('Invented body text', marks)),
    ]);

  it('accepts a card and drops comment marks', () => {
    const withComment = card([schema.marks['comment_range']!.create({ threadId: 'someone-elses-thread' })]);
    const node = libraryCardNode(withComment.toJSON())!;
    expect(node.type.name).toBe('card');
    let comments = 0;
    node.descendants((n) => {
      if (n.marks.some((m) => m.type.name === 'comment_range')) comments++;
      return true;
    });
    expect(comments).toBe(0);
    expect(node.textContent).toContain('Invented body text');
  });

  it('refuses anything that is not a card', () => {
    const para = schema.nodes['card_body']!.create(null, schema.text('Loose text'));
    expect(libraryCardNode(para.toJSON())).toBeNull();
  });
});

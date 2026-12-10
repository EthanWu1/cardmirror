// @vitest-environment jsdom
/** Cut to CardMirror (browser extension): metadata from the page head the
 *  extension sends, the card built from a selection, duplicate keys, the
 *  Research inbox store, and filing a payload. All data is invented. */
import { beforeEach, describe, expect, it } from 'vitest';
import { EditorState, TextSelection } from 'prosemirror-state';
import { schema } from '../../src/schema/index.js';
import { DEFAULT_CITE_FORMAT } from '../../src/editor/cite-format.js';
import {
  buildExtCard,
  headHtml,
  metaFromPage,
  selectionParagraphs,
  withPage,
  type ExtCardsPayload,
  type ExtPage,
} from '../../src/editor/browser-ext/ext-card.js';
import { citeKeys, docSourceKeys, doiKey, isHomepage, sourceKeys, urlKey } from '../../src/editor/browser-ext/source-key.js';
import { itemParagraphs, researchInbox, ResearchInboxStore, STORAGE_KEY, type ResearchItem } from '../../src/editor/browser-ext/research-inbox-store.js';
import { buildPreview, findDuplicate, receivePayload, saveToWayback } from '../../src/editor/browser-ext/ext-receive.js';
import { sectionHeadings, insertCardNear } from '../../src/editor/browser-ext/research-inbox-ui.js';
import { PMD_READ_MODE_TOGGLE, readModePlugin } from '../../src/editor/read-mode-plugin.js';

const now = new Date(2026, 11, 9);
const standard = { shortFormat: 'yy' as const, dateFormat: 'mdy-dash' as const, now, style: 'standard' as const, format: DEFAULT_CITE_FORMAT };

const page = (over: Partial<ExtPage> = {}): ExtPage => ({
  url: 'https://lantern.example/2025/grid-summer?utm_source=feed',
  canonicalUrl: 'https://lantern.example/2025/grid-summer',
  title: 'Grid Operators Brace for a Record Summer | The Lantern',
  meta: [],
  jsonLd: [],
  pageNumber: '',
  isPdf: false,
  ...over,
});

describe('metadata from the page head', () => {
  it('reads citation_* tags (authors, date, journal, DOI)', () => {
    const m = metaFromPage(
      page({
        url: 'https://journal.example/article/42',
        canonicalUrl: '',
        meta: [
          ['citation_title', 'Storage and the Evening Peak'],
          ['citation_author', 'Quill, Mara'],
          ['citation_author', 'Teo Vance'],
          ['citation_publication_date', '2025/04/28'],
          ['citation_journal_title', 'Journal of Invented Energy'],
          ['citation_doi', '10.5555/inv.2025.42'],
          ['citation_pdf_url', 'https://journal.example/article/42.pdf'],
          ['citation_firstpage', '12'],
        ],
      }),
      now,
    );
    expect(m.meta.title).toBe('Storage and the Evening Peak');
    expect(m.meta.authors.map((a) => a.name)).toEqual(['Mara Quill', 'Teo Vance']);
    expect(m.meta.date).toEqual({ year: 2025, month: 4, day: 28 });
    expect(m.meta.publication).toContain('Journal of Invented Energy');
    expect(m.doi).toBe('10.5555/inv.2025.42');
  });

  it('reads JSON-LD (NewsArticle author, datePublished, publisher)', () => {
    const ld = JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'NewsArticle',
      headline: 'Grid Operators Brace for a Record Summer',
      author: [{ '@type': 'Person', name: 'Mara Quill' }],
      datePublished: '2025-04-28T09:00:00Z',
      publisher: { '@type': 'Organization', name: 'The Lantern' },
    });
    const m = metaFromPage(page({ jsonLd: [ld] }), now);
    expect(m.meta.authors.map((a) => a.name)).toEqual(['Mara Quill']);
    expect(m.meta.date).toEqual({ year: 2025, month: 4, day: 28 });
    expect(m.meta.title).toBe('Grid Operators Brace for a Record Summer');
    expect(m.meta.publication).toBe('The Lantern');
    expect(m.meta.url).toBe('https://lantern.example/2025/grid-summer');
  });

  it('reads og: tags and Dublin Core', () => {
    const m = metaFromPage(
      page({
        meta: [
          ['og:title', 'Grid Operators Brace for a Record Summer'],
          ['og:site_name', 'The Lantern'],
          ['article:published_time', '2025-04-28'],
          ['dc.creator', 'Mara Quill'],
        ],
      }),
      now,
    );
    expect(m.meta.title).toBe('Grid Operators Brace for a Record Summer');
    expect(m.meta.publication).toBe('The Lantern');
    expect(m.meta.authors[0]?.name).toBe('Mara Quill');
    expect(m.site).toBe('The Lantern');
  });

  it('JSON-LD cannot break out of its script tag', () => {
    const html = headHtml(page({ jsonLd: ['{"headline":"</script><img src=x onerror=alert(1)>"}'] }));
    const doc = new DOMParser().parseFromString(html, 'text/html');
    expect(doc.querySelectorAll('img').length).toBe(0);
    expect(doc.querySelectorAll('script').length).toBe(1);
  });

  it('a bare page still gets a title, publication and site', () => {
    const m = metaFromPage(page({ title: 'Plain Page', meta: [], url: 'https://plain.example/a', canonicalUrl: '' }), now);
    expect(m.meta.title).toBe('Plain Page');
    expect(m.meta.url).toBe('https://plain.example/a');
    expect(m.site).toBe('plain.example');
  });

  it('a typed page number goes after the publication', () => {
    expect(withPage('Journal of Invented Energy, vol. 3, no. 2, p. 10–20', '12')).toBe('Journal of Invented Energy, vol. 3, no. 2, p. 12');
    expect(withPage('The Lantern', 'p. 4')).toBe('The Lantern, p. 4');
    expect(withPage('', '7')).toBe('p. 7');
    const m = metaFromPage(page({ meta: [['og:site_name', 'The Lantern']], pageNumber: '4' }), now);
    expect(m.meta.publication).toBe('The Lantern, p. 4');
  });
});

describe('the card', () => {
  it('body is exactly the selected paragraphs; cite in the default (standard) style', () => {
    const paras = selectionParagraphs('  First selected paragraph.\n\nSecond   paragraph, as selected.\r\n');
    expect(paras).toEqual(['First selected paragraph.', 'Second paragraph, as selected.']);
    const card = buildExtCard(
      { authors: [{ name: 'Mara Quill', qual: 'Professor of Energy Policy at Fenwick University' }], date: { year: 2025, month: 4, day: 28 }, title: 'Grid Operators Brace for a Record Summer', publication: 'The Lantern', url: 'https://lantern.example/2025/grid-summer?utm_source=feed' },
      paras,
      standard,
    );
    expect(card.type.name).toBe('card');
    expect(card.child(0).type.name).toBe('tag');
    expect(card.child(0).textContent).toBe('');
    const cite = card.child(1);
    expect(cite.type.name).toBe('cite_paragraph');
    expect(cite.textContent).toBe(
      'Mara Quill ’25. Professor of Energy Policy at Fenwick University. “Grid Operators Brace for a Record Summer.” The Lantern. April 28, 2025. https://lantern.example/2025/grid-summer.',
    );
    // The cite mark covers the oral cite only.
    const marked: string[] = [];
    cite.forEach((n) => {
      if (n.marks.some((m) => m.type.name === 'cite_mark')) marked.push(n.textContent);
    });
    expect(marked).toEqual(['Quill ’25']);
    expect([card.child(2).textContent, card.child(3).textContent]).toEqual(paras);
    expect(card.childCount).toBe(4);
  });
});

describe('duplicate keys', () => {
  it('normalizes URLs and DOIs', () => {
    expect(urlKey('http://www.Lantern.example/2025/grid-summer/?utm_source=x&id=3#top')).toBe('url:lantern.example/2025/grid-summer?id=3');
    expect(urlKey('https://lantern.example/2025/grid-summer')).toBe('url:lantern.example/2025/grid-summer');
    expect(urlKey('file:///C:/x')).toBeNull();
    expect(urlKey('https://doi.org/10.5555/INV.2025.42')).toBe('doi:10.5555/inv.2025.42');
    expect(doiKey('doi: 10.5555/inv.2025.42')).toBe('doi:10.5555/inv.2025.42');
    expect(sourceKeys(['https://a.example/x', 'https://a.example/x/'], '10.5555/z')).toEqual(['url:a.example/x', 'doi:10.5555/z']);
  });
  it('finds a cite already in a document', () => {
    const card = buildExtCard({ authors: [], date: null, title: 'T', publication: 'The Lantern', url: 'https://lantern.example/2025/grid-summer' }, ['Body.'], standard);
    const doc = schema.nodes['doc']!.create(null, [card]);
    expect(citeKeys(card.child(1))).toContain('url:lantern.example/2025/grid-summer');
    expect(docSourceKeys(doc).has('url:lantern.example/2025/grid-summer')).toBe(true);
    const state = EditorState.create({ doc });
    const fakeView = { state, isDestroyed: false } as unknown as import('prosemirror-view').EditorView;
    expect(findDuplicate(sourceKeys(['https://www.lantern.example/2025/grid-summer?utm_campaign=z'], ''), [fakeView])).toBe('document');
    expect(findDuplicate(sourceKeys(['https://other.example/'], ''), [fakeView])).toBe('');
  });
});

function item(over: Partial<ResearchItem> = {}): ResearchItem {
  return {
    id: 'i1',
    receivedAt: 1,
    pageUrl: 'https://lantern.example/a',
    site: 'The Lantern',
    doi: '',
    meta: { authors: [], date: null, title: 'T', publication: 'The Lantern', url: 'https://lantern.example/a' },
    paragraphs: ['Sel.'],
    before: ['B1', 'B2'],
    after: ['A1', 'A2'],
    widenBefore: 0,
    widenAfter: 0,
    keys: ['url:lantern.example/a'],
    ...over,
  };
}

describe('Research inbox store', () => {
  beforeEach(() => localStorage.clear());
  it('adds newest first, persists, widens, removes', () => {
    const s = new ResearchInboxStore(localStorage);
    s.add([item()]);
    s.add([item({ id: 'i2' })]);
    expect(s.list().map((i) => i.id)).toEqual(['i2', 'i1']);
    expect(new ResearchInboxStore(localStorage).list()).toHaveLength(2);
    s.update('i1', { widenBefore: 1, widenAfter: 2 });
    expect(itemParagraphs(s.get('i1')!)).toEqual(['B2', 'Sel.', 'A1', 'A2']);
    expect(s.hasAny(['url:lantern.example/a'])).toBe(true);
    s.remove('i1');
    s.remove('i2');
    expect(s.hasAny(['url:lantern.example/a'])).toBe(false);
  });
  it('ignores malformed stored data', () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([{ id: 3 }, 'x', item()]));
    expect(new ResearchInboxStore(localStorage).list()).toHaveLength(1);
    localStorage.setItem(STORAGE_KEY, '{nope');
    expect(new ResearchInboxStore(localStorage).list()).toHaveLength(0);
  });
});

describe('storage full and front-page canonicals', () => {
  const item = (id: string, ctx: number): ResearchItem => ({
    id,
    receivedAt: 1,
    pageUrl: `https://a.example/${id}`,
    site: 'A',
    doi: '',
    meta: { authors: [], date: null, title: id, publication: 'A', url: `https://a.example/${id}` },
    paragraphs: ['Body.'],
    before: Array.from({ length: ctx }, () => 'c'.repeat(100)),
    after: [],
    widenBefore: 0,
    widenAfter: 0,
    keys: [`url:a.example/${id}`],
  });
  /** localStorage that refuses anything over `limit` characters. */
  const tight = (limit: number): Storage => {
    const m = new Map<string, string>();
    return {
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => {
        if (v.length > limit) throw new DOMException('full', 'QuotaExceededError');
        m.set(k, v);
      },
      removeItem: (k: string) => void m.delete(k),
      clear: () => m.clear(),
      key: () => null,
      length: 0,
    } as Storage;
  };

  it('gives up unused context before any card, and says when cards must go', () => {
    const s = new ResearchInboxStore(tight(3000));
    const dropped: number[] = [];
    s.onDropped = (n) => dropped.push(n);
    s.add([item('one', 10)]);
    s.add([item('two', 10)]);
    s.add([item('three', 10)]);
    // Context of the older cards went; every card stayed.
    expect(s.list().map((i) => i.id)).toEqual(['three', 'two', 'one']);
    expect(dropped).toEqual([]);
    expect(s.list()[2]!.before).toEqual([]);
    // Far too small: cards go, and the user is told.
    const t = new ResearchInboxStore(tight(700));
    t.onDropped = (n) => dropped.push(n);
    for (const id of ['a', 'b', 'c', 'd']) t.add([item(id, 0)]);
    expect(dropped.length).toBeGreaterThan(0);
    expect(t.list()[0]!.id).toBe('d');
  });

  it('a canonical that is only the front page does not make every article a duplicate', () => {
    const a = metaFromPage(page({ url: 'https://lantern.example/2026/grid', canonicalUrl: 'https://lantern.example/' }), now);
    expect(a.meta.url).toBe('https://lantern.example/2026/grid');
    expect(sourceKeys(['https://lantern.example/2026/grid', 'https://lantern.example/'], '')).toEqual(['url:lantern.example/2026/grid']);
    expect(sourceKeys(['https://lantern.example/'], '')).toEqual(['url:lantern.example']);
    expect(isHomepage('https://www.lantern.example/?utm_source=x')).toBe(true);
    expect(isHomepage('https://lantern.example/?p=12')).toBe(false);
  });
});

describe('filing a payload', () => {
  beforeEach(() => {
    for (const i of [...researchInbox().list()]) researchInbox().remove(i.id);
  });
  const payload = (target: 'inbox' | 'document'): ExtCardsPayload => ({
    target,
    page: page({ meta: [['og:site_name', 'The Lantern'], ['og:title', 'Grid Operators Brace for a Record Summer']] }),
    cards: [
      { text: 'One.\nTwo.', before: ['Earlier.'], after: ['Later.'] },
      { text: 'Three.', before: [], after: [] },
    ],
  });

  it('to the inbox: one item per selection, a toast naming the site', async () => {
    const toasts: string[] = [];
    const r = await receivePayload(payload('inbox'), { activeView: () => null, fetcher: null, now, wayback: false, toast: (m) => toasts.push(m) });
    expect(r).toEqual({ inserted: 0, filed: 2, site: 'The Lantern' });
    expect(researchInbox().list().map((i) => i.paragraphs)).toEqual([['One.', 'Two.'], ['Three.']]);
    expect(researchInbox().list()[0]!.before).toEqual(['Earlier.']);
    expect(toasts).toEqual(['2 cards received from The Lantern (Research inbox)']);
  });

  it('to the current document: cards at the cursor', async () => {
    let state = EditorState.create({ schema });
    const view = {
      get state() {
        return state;
      },
      isDestroyed: false,
      dispatch: (tr: import('prosemirror-state').Transaction) => {
        state = state.apply(tr);
      },
    } as unknown as import('prosemirror-view').EditorView;
    const r = await receivePayload(payload('document'), { activeView: () => view, fetcher: null, now, wayback: false, toast: () => {} });
    expect(r.inserted).toBe(2);
    const cards: string[] = [];
    state.doc.forEach((n) => {
      if (n.type.name === 'card') cards.push(n.textContent);
    });
    expect(cards).toHaveLength(2);
    // In the order they were cut.
    expect(cards[0]).toContain('One.');
    expect(cards[1]).toContain('Three.');
    expect(researchInbox().list()).toHaveLength(0);
    // A second payload lands at the cursor, and its own cards keep their order.
    await receivePayload(payload('document'), { activeView: () => view, fetcher: null, now, wayback: false, toast: () => {} });
    const all: string[] = [];
    state.doc.forEach((n) => {
      if (n.type.name === 'card') all.push(n.lastChild!.textContent);
    });
    expect(all).toHaveLength(4);
    expect(all.indexOf('Two.')).toBeLessThan(all.indexOf('Three.'));
    expect(all.lastIndexOf('Two.')).toBeLessThan(all.lastIndexOf('Three.'));
  });

  it('a document that refuses the edit (view only) keeps the cards in the inbox', async () => {
    const state = EditorState.create({ schema });
    const view = {
      state,
      isDestroyed: false,
      dispatch: () => {
        /* filterTransaction drops it */
      },
    } as unknown as import('prosemirror-view').EditorView;
    const toasts: string[] = [];
    const r = await receivePayload(payload('document'), { activeView: () => view, fetcher: null, now, wayback: false, toast: (m) => toasts.push(m) });
    expect(r).toEqual({ inserted: 0, filed: 2, site: 'The Lantern' });
    expect(researchInbox().list()).toHaveLength(2);
    expect(toasts[0]).toMatch(/view only/);
  });

  it('in read mode the cards go to the inbox, untouched document', async () => {
    const state = EditorState.create({ schema, plugins: [readModePlugin] });
    const on = state.apply(state.tr.setMeta(PMD_READ_MODE_TOGGLE, true));
    expect(readModePlugin.getState(on)?.on).toBe(true);
    let dispatched = 0;
    const view = { state: on, isDestroyed: false, dispatch: () => void dispatched++ } as unknown as import('prosemirror-view').EditorView;
    const toasts: string[] = [];
    const r = await receivePayload(payload('document'), { activeView: () => view, fetcher: null, now, wayback: false, toast: (m) => toasts.push(m) });
    expect(r.filed).toBe(2);
    expect(dispatched).toBe(0);
    expect(toasts[0]).toMatch(/read mode/);
    // The inbox's own insert keeps the item too.
    expect(insertCardNear(view, buildExtCard({ authors: [], date: null, title: 't', publication: 'P', url: 'https://p.example/' }, ['x'], standard), 0)).toBe('read-mode');
  });

  it('with no document open, a "document" card goes to the inbox', async () => {
    const r = await receivePayload(payload('document'), { activeView: () => null, fetcher: null, now, wayback: false, toast: () => {} });
    expect(r.filed).toBe(2);
  });

  it('a scholarly page takes its cite from the DOI registries when online', async () => {
    const crossref = JSON.stringify({
      message: {
        DOI: '10.5555/inv.2025.42',
        title: ['Storage and the Evening Peak'],
        author: [{ given: 'Mara', family: 'Quill' }],
        'container-title': ['Journal of Invented Energy'],
        issued: { 'date-parts': [[2025, 4, 28]] },
      },
    });
    const asked: string[] = [];
    const fetcher = async (url: string) => {
      asked.push(url);
      return url.includes('api.crossref.org') ? { ok: true, kind: 'json' as const, text: crossref, finalUrl: url } : { ok: false, error: 'offline' };
    };
    await receivePayload(
      { target: 'inbox', page: page({ meta: [['citation_doi', '10.5555/inv.2025.42']] }), cards: [{ text: 'Sel.', before: [], after: [] }] },
      { activeView: () => null, fetcher, now, wayback: false, toast: () => {} },
    );
    const it = researchInbox().list()[0]!;
    expect(asked.some((u) => u.includes('api.crossref.org/works/10.5555'))).toBe(true);
    expect(it.meta.title).toBe('Storage and the Evening Peak');
    expect(it.meta.url).toBe('https://doi.org/10.5555/inv.2025.42');
    expect(it.keys).toContain('doi:10.5555/inv.2025.42');
  });
});

describe('Wayback and headings', () => {
  it('takes the archived copy from the final address only', async () => {
    const ok = await saveToWayback(async (u) => ({ ok: true, kind: 'html', html: '', finalUrl: `https://web.archive.org/web/20261209101010/${u.split('/save/')[1]}` }), 'https://lantern.example/a');
    expect(ok).toBe('https://web.archive.org/web/20261209101010/https://lantern.example/a');
    expect(await saveToWayback(async () => ({ ok: true, kind: 'html', html: '', finalUrl: 'https://web.archive.org/save/x' }), 'https://lantern.example/a')).toBeNull();
    expect(await saveToWayback(async () => ({ ok: false, error: 'x' }), 'https://lantern.example/a')).toBeNull();
  });

  it('inserts under a heading at the end of its section', () => {
    const block = (t: string) => schema.nodes['block']!.create({ id: `b-${t}` }, schema.text(t));
    const card = (t: string) => buildExtCard({ authors: [], date: null, title: t, publication: 'P', url: 'https://p.example/' }, [t], standard);
    const doc = schema.nodes['doc']!.create(null, [block('Alpha'), card('a1'), block('Beta'), card('b1')]);
    let state = EditorState.create({ doc, selection: undefined });
    state = state.apply(state.tr.setSelection(TextSelection.atStart(state.doc)));
    const view = {
      get state() {
        return state;
      },
      dispatch: (tr: import('prosemirror-state').Transaction) => {
        state = state.apply(tr);
      },
    } as unknown as import('prosemirror-view').EditorView;
    const heads = sectionHeadings(state.doc);
    expect(heads.map((h) => h.text)).toEqual(['Alpha', 'Beta']);
    const alphaEnd = 0 + state.doc.child(0).nodeSize + state.doc.child(1).nodeSize;
    expect(insertCardNear(view, card('new'), alphaEnd)).toBe('ok');
    const order: string[] = [];
    state.doc.forEach((n) => order.push(n.type.name === 'card' ? n.lastChild!.textContent : n.textContent));
    expect(order).toEqual(['Alpha', 'a1', 'new', 'Beta', 'b1']);
  });
});

describe('extension v2: raw metadata, edited cite and tag, heading, preview', () => {
  beforeEach(() => {
    for (const i of [...researchInbox().list()]) researchInbox().remove(i.id);
  });

  it('the extension’s raw metadata gives every author with their qual (institutions by position)', () => {
    const p = page({
      meta: [
        ['citation_author', 'Quill, Mara'],
        ['citation_author_institution', 'Lantern Institute for Grid Studies'],
        ['citation_author', 'Vance, Teo'],
        ['citation_author_institution', 'Harbor College'],
        ['cm:byline', 'By Mara Quill and Teo Vance'],
        ['cm:bio', 'Mara Quill is a senior fellow at the Lantern Institute for Grid Studies.'],
      ],
    });
    const authors = metaFromPage(p, now).meta.authors;
    expect(authors.map((a) => a.name)).toEqual(['Mara Quill', 'Teo Vance']);
    expect(authors.every((a) => a.qual.length > 0)).toBe(true);
    expect(authors[1]!.qual).toContain('Harbor College');
  });

  it('with only bylines and bios (no citation tags), cm:byline names the authors', () => {
    const p = page({ meta: [['cm:byline', 'By Mara Quill and Teo Vance'], ['cm:bio', 'Mara Quill is a senior fellow at the Lantern Institute.']] });
    expect(metaFromPage(p, now).meta.authors.map((a) => a.name)).toEqual(['Mara Quill', 'Teo Vance']);
  });

  it('bylines and author bios reach the reader as cm:byline / cm:bio meta', () => {
    const p = page({ meta: [['cm:byline', 'By Mara Quill and Teo Vance'], ['cm:bio', 'Mara Quill is a senior fellow at the Lantern Institute.']] });
    const doc = new DOMParser().parseFromString(headHtml(p), 'text/html');
    expect(doc.querySelector('meta[name="cm:byline"]')?.getAttribute('content')).toBe('By Mara Quill and Teo Vance');
    expect(doc.querySelector('meta[name="cm:bio"]')?.getAttribute('content')).toContain('senior fellow');
    // Markup in a byline stays an attribute value.
    const evil = new DOMParser().parseFromString(headHtml(page({ meta: [['cm:byline', '"><img src=x onerror=alert(1)>']] })), 'text/html');
    expect(evil.querySelector('img')).toBeNull();
  });

  it('a typed tag and an edited cite go into the card as given', () => {
    const m = metaFromPage(page(), now);
    const card = buildExtCard(m.meta, ['Body.'], standard, { tag: 'Storage fails', cite: { text: 'Quill 25 [edited cite]', markFrom: 0, markTo: 8 } });
    expect(card.child(0).textContent).toBe('Storage fails');
    expect(card.child(1).textContent).toBe('Quill 25 [edited cite]');
    let marked = '';
    card.child(1).forEach((t) => {
      if (t.marks.some((mk) => mk.type.name === 'cite_mark')) marked += t.text;
    });
    expect(marked).toBe('Quill 25');
  });

  it('to the document under a heading; to the inbox keeping tag, cite and heading', async () => {
    let state = EditorState.create({ schema });
    const view = {
      get state() {
        return state;
      },
      isDestroyed: false,
      dispatch: (tr: import('prosemirror-state').Transaction) => {
        state = state.apply(tr);
      },
    } as unknown as import('prosemirror-view').EditorView;
    const p: ExtCardsPayload = {
      target: 'document',
      heading: 'Storage answers',
      page: page(),
      cards: [{ text: 'One.', before: [], after: [], tag: 'Tag A' }],
    };
    const r = await receivePayload(p, { activeView: () => view, fetcher: null, now, wayback: false, toast: () => {} });
    expect(r.inserted).toBe(1);
    const order: string[] = [];
    state.doc.forEach((n) => order.push(`${n.type.name}:${n.type.name === 'card' ? n.firstChild!.textContent : n.textContent}`));
    expect(order.filter((o) => !o.startsWith('paragraph'))).toEqual(['block:Storage answers', 'card:Tag A']);

    const inboxCard = { ...p.cards[0]!, cite: { text: 'Edited', markFrom: 0, markTo: 6 } };
    await receivePayload({ ...p, target: 'inbox', cards: [inboxCard] }, { activeView: () => null, fetcher: null, now, wayback: false, toast: () => {} });
    const it0 = researchInbox().list()[0]!;
    expect(it0.tag).toBe('Tag A');
    expect(it0.cite?.text).toBe('Edited');
    expect(it0.heading).toBe('Storage answers');
  });

  it('the preview builds the cite in the user’s style and splits the body, filing nothing', async () => {
    const p = page({ meta: [['og:site_name', 'The Lantern'], ['citation_author', 'Quill, Mara'], ['citation_publication_date', '2025/04/28']] });
    const a = await buildPreview({ page: p, text: 'First.\nSecond.' }, null, now);
    expect(a.paragraphs).toEqual(['First.', 'Second.']);
    expect(a.site).toBe('The Lantern');
    expect(a.cite.text).toContain('Quill');
    expect(a.cite.markTo).toBeGreaterThan(a.cite.markFrom);
    expect(researchInbox().list()).toHaveLength(0);
  });
});

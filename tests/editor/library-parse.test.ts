// @vitest-environment jsdom
/**
 * Library search, renderer side: parsing invented vendor pages, hostile
 * HTML staying text, the cite taken from the vendor page (not "Gale"),
 * the Research section (sign-in line, source labels, Cut a card) and the
 * settings editor (the card goes one way; only "Saved" comes back).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorState } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { schema } from '../../src/schema/index.js';
import { settings } from '../../src/editor/settings.js';
import { SETTINGS_DEFAULTS } from '../../src/editor/settings.js';
import {
  citeAddress,
  isVendorOrOrg,
  mergeHits,
  normTitle,
  parseResults,
  proxiedLink,
  readLibraryDocument,
  unproxyHost,
  type LibraryHit,
} from '../../src/editor/research/library-parse.js';
import { createLibrarySection, SIGN_IN_LINE } from '../../src/editor/research/library-ui.js';
import { buildLibrarySettingsEditor } from '../../src/editor/research/library-settings-ui.js';
import { noteLibraryStatus, type LibraryApi, type LibraryStatus, type SearchReply } from '../../src/editor/research/library-api.js';
import {
  EBSCO_BASE,
  EBSCO_DOC,
  EBSCO_RESULTS,
  GALE_BASE,
  GALE_DOC,
  GALE_DOC_URL,
  GALE_RESULTS,
  GALE_UNKNOWN_MARKUP,
  HOSTILE_RESULTS,
  NEWSBANK_BASE,
  NEWSBANK_RESULTS,
  PROQUEST_BASE,
  PROQUEST_RESULTS,
} from './library-fixtures.js';

const P = 'hcpl.idm.oclc.org';

describe('parseResults', () => {
  it('Gale: title, authors, publication, date, snippet, proxied link', () => {
    const hits = parseResults(GALE_RESULTS, GALE_BASE, 'gale', 'gale-aone', 'Gale Academic OneFile');
    expect(hits).toHaveLength(2);
    const h = hits[0]!;
    expect(h.title).toBe('Carbon Pricing and Growth: An Invented Study');
    expect(h.authors).toEqual(['Alda Fictional', 'Bram Madeup']);
    expect(h.publication).toBe('Journal of Imaginary Economics');
    expect(h.date).toBe('Mar. 3, 2021');
    expect(h.snippet).toBe('A made-up abstract about carbon pricing.');
    expect(h.source).toBe('Gale Academic OneFile');
    expect(new URL(h.url).hostname).toBe(`go-gale-com.${P}`);
    expect(h.url).toContain('/ps/retrieve.do');
  });

  it('NewsBank, EBSCO and ProQuest shapes', () => {
    const nb = parseResults(NEWSBANK_RESULTS, NEWSBANK_BASE, 'newsbank', 'newsbank-houston', 'NewsBank: Houston Chronicle')[0]!;
    expect(nb.title).toBe('Bayou flood plan invented headline');
    expect(nb.publication).toBe('Houston Chronicle (TX)');
    expect(nb.date).toBe('June 2, 2022');
    expect(nb.authors).toEqual(['Casey Invented']);
    expect(nb.url).toMatch(new RegExp(`^https://infoweb-newsbank-com\\.${P.replace(/\./g, '\\.')}/apps/news/document-view`));

    const eb = parseResults(EBSCO_RESULTS, EBSCO_BASE, 'ebsco', 'ebsco-tma', 'EBSCO: Time Magazine Archive')[0]!;
    expect(eb.title).toBe('The Invented Cover Story');
    expect(eb.authors).toEqual(['Dana Notreal']);
    expect(eb.publication).toBe('Time');
    expect(eb.date).toBe('3/12/1999');

    const pq = parseResults(PROQUEST_RESULTS, PROQUEST_BASE, 'proquest', 'proquest-naturalscience', 'ProQuest SciTech')[0]!;
    expect(pq.title).toBe('Invented Natural Science Paper');
    expect(pq.snippet).toBe('Invented abstract text.');
    expect(pq.url).toContain('/docview/123456789');
  });

  it('falls back to document-shaped links on unknown markup', () => {
    const hits = parseResults(GALE_UNKNOWN_MARKUP, GALE_BASE, 'gale', 'gale-aone', 'Gale Academic OneFile');
    expect(hits.map((h) => h.title)).toEqual(['Fallback Found Title']);
  });

  it('caps at 20 results (first page only)', () => {
    const items = Array.from({ length: 35 }, (_, i) => `<li class="document-list-item"><h3><a class="documentLink" href="/ps/retrieve.do?id=${i}">T${i}</a></h3></li>`).join('');
    expect(parseResults(`<ol class="documentList">${items}</ol>`, GALE_BASE, 'gale', 'g', 'G')).toHaveLength(20);
  });

  it('hostile HTML: text only, no script runs, unsafe links dropped', () => {
    const hits = parseResults(HOSTILE_RESULTS, GALE_BASE, 'gale', 'gale-aone', 'Gale');
    expect(hits).toHaveLength(1);
    expect(hits[0]!.title).toContain('<img src=x onerror=alert(1)>Title');
    expect(hits[0]!.authors).toEqual(['<b>Mallory</b>']);
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
    expect(proxiedLink('javascript:alert(1)', GALE_BASE)).toBeNull();
    expect(proxiedLink('https://evil.example.com/', GALE_BASE)).toBeNull();
    expect(proxiedLink(`http://go-gale-com.${P}/x`, GALE_BASE)).toBeNull();
  });
});

describe('document pages', () => {
  it('Gale: the cite is the original journal and author, not Gale; text is cleaned', () => {
    const a = readLibraryDocument(GALE_DOC, GALE_DOC_URL, new Date('2026-12-01'));
    expect(a.meta.title).toBe('Carbon Pricing and Growth: An Invented Study');
    expect(a.meta.authors.map((x) => x.name)).toEqual(['Alda Fictional']);
    expect(a.meta.publication).toBe('Journal of Imaginary Economics');
    expect(a.meta.date).toMatchObject({ year: 2021, month: 3, day: 3 });
    expect(a.meta.url.startsWith('https://go.gale.com/ps/i.do')).toBe(true);
    expect(a.paragraphs.length).toBe(3);
    expect(a.paragraphs.join(' ')).not.toMatch(/newsletter/i);
  });

  it('EBSCO: "Source: Time; date, Vol." -> Time, the date, and the author flipped', () => {
    const a = readLibraryDocument(EBSCO_DOC, `https://web-p-ebscohost-com.${P}/ehost/detail/detail?vid=2`, new Date('2026-12-01'));
    expect(a.meta.publication).toBe('Time');
    expect(a.meta.authors.map((x) => x.name)).toEqual(['Dana Notreal']);
    expect(a.meta.date?.year).toBe(1999);
    expect(a.paragraphs).toHaveLength(2);
  });

  it('cite addresses drop the proxy', () => {
    expect(unproxyHost(`web-p-ebscohost-com.${P}`)).toBe('web.p.ebscohost.com');
    expect(citeAddress(`https://link-gale-com.${P}/apps/doc/A1/AONE?u=x`)).toBe('https://link.gale.com/apps/doc/A1/AONE?u=x');
  });
});

// ---------------------------------------------------------------- UI

function statusOf(over: Partial<LibraryStatus> = {}): LibraryStatus {
  return {
    enabled: true,
    signedIn: 'unknown',
    cardSaved: false,
    encryptionAvailable: true,
    stoppedVendors: [],
    databases: [
      { id: 'gale-aone', label: 'Gale Academic OneFile', vendor: 'gale', vendorLabel: 'Gale', defaultOn: true, confidence: 'medium' },
      { id: 'proquest-newsweek', label: 'ProQuest: Newsweek Archive', vendor: 'proquest', vendorLabel: 'ProQuest', defaultOn: false, confidence: 'low' },
    ],
    ...over,
  };
}

function fakeApi(reply: SearchReply, st: LibraryStatus = statusOf()): LibraryApi & { calls: Array<[string, unknown[]]> } {
  const calls: Array<[string, unknown[]]> = [];
  const rec =
    <T>(name: string, v: T) =>
    async (...args: unknown[]): Promise<T> => {
      calls.push([name, args]);
      return v;
    };
  return {
    calls,
    libraryStatus: rec('status', st),
    libraryConfigure: rec('configure', st),
    librarySearch: rec('search', reply),
    librarySignIn: rec('signIn', true),
    librarySignOut: rec('signOut', st),
    libraryOpen: rec('open', true),
    libraryCut: rec('cut', { ok: true as const, url: GALE_DOC_URL, html: GALE_DOC }),
    libraryCardSave: rec('cardSave', { ok: true as const }),
    libraryCardForget: rec('cardForget', { ok: true as const }),
  };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};

const HCPL_PREFIX = 'https://hcpl.idm.oclc.org/login?auth=test&url=';

let view: EditorView;
beforeEach(() => {
  settings.set('librarySearch', true);
  settings.set('librarySearchChosen', false);
  settings.set('researchLibraryPrefix', HCPL_PREFIX);
  settings.set('libraryDatabases', {});
  const doc = schema.nodes['doc']!.createChecked(null, [schema.nodes['paragraph']!.create(null, schema.text('Notes'))]);
  const host = document.createElement('div');
  document.body.appendChild(host);
  view = new EditorView(host, { state: EditorState.create({ doc }) });
});
afterEach(() => {
  view.destroy();
  document.body.replaceChildren();
  settings.set('researchLibraryPrefix', '');
  settings.set('librarySearch', false);
  settings.set('librarySearchChosen', false);
});

describe('defaults and the first sign-in (R5)', () => {
  it('library search starts off', () => {
    expect(SETTINGS_DEFAULTS.librarySearch).toBe(false);
  });

  it('turns on at the first sign-in unless the user chose', () => {
    settings.set('librarySearch', false);
    noteLibraryStatus({ signedIn: 'no' });
    expect(settings.get('librarySearch')).toBe(false);
    noteLibraryStatus({ signedIn: 'yes' });
    expect(settings.get('librarySearch')).toBe(true);
    settings.set('librarySearch', false);
    settings.set('librarySearchChosen', true);
    noteLibraryStatus({ signedIn: 'yes' });
    expect(settings.get('librarySearch')).toBe(false);
  });

  it('off and never chosen: the sign-in line only when the library link is set, and no request', async () => {
    settings.set('librarySearch', false);
    const api = fakeApi({ status: 'done', signedIn: 'yes', results: [] });
    const sec = createLibrarySection(view, { api })!;
    sec.search('carbon tax');
    await flush();
    expect(sec.el.hidden).toBe(false);
    expect(sec.el.textContent).toContain(SIGN_IN_LINE);
    expect(api.calls).toHaveLength(0);

    settings.set('researchLibraryPrefix', '');
    sec.search('carbon tax');
    await flush();
    expect(sec.el.hidden).toBe(true);
    expect(sec.el.textContent).not.toContain(SIGN_IN_LINE);
  });

  it('signed out with no library link set: no sign-in line', async () => {
    settings.set('researchLibraryPrefix', '');
    const api = fakeApi({ status: 'signed-out', signedIn: 'no', results: [] });
    const sec = createLibrarySection(view, { api })!;
    sec.search('carbon tax');
    await flush();
    expect(sec.el.hidden).toBe(true);
    expect(sec.el.textContent).not.toContain(SIGN_IN_LINE);
  });
});

describe('duplicates (R6)', () => {
  const hit = (dbId: string, source: string, title: string, date = 'May 1, 2023', doi = ''): LibraryHit => ({
    dbId,
    source,
    sources: [{ dbId, label: source, url: `https://go-gale-com.${P}/ps/retrieve.do?id=${dbId}` }],
    vendor: 'gale',
    doi,
    title,
    authors: [],
    date,
    publication: 'AP',
    snippet: '',
    url: `https://go-gale-com.${P}/ps/retrieve.do?id=${dbId}`,
  });

  it('the same story in two databases shows once, listing both sources', () => {
    const merged = mergeHits([
      hit('gale-aone', 'Gale Academic OneFile', 'Invented Storm Hits the Gulf Coast'),
      hit('gale-stnd', 'Gale OneFile: News', 'Invented storm hits the Gulf coast.'),
      hit('gale-stnd', 'Gale OneFile: News', 'A Different Invented Story'),
      hit('gale-itof', 'Gale General OneFile', 'Other title, same paper', '2020', '10.9999/fake.1'),
      hit('gale-aone', 'Gale Academic OneFile', 'Other title again', '2021', '10.9999/FAKE.1'),
    ]);
    expect(merged).toHaveLength(3);
    expect(merged[0]!.sources.map((s) => s.label)).toEqual(['Gale Academic OneFile', 'Gale OneFile: News']);
    expect(merged[2]!.sources.map((s) => s.label)).toEqual(['Gale General OneFile', 'Gale Academic OneFile']);
    // Same title, different year: two items.
    expect(mergeHits([hit('a', 'A', 'Invented Annual Report', '2020'), hit('b', 'B', 'Invented Annual Report', '2021')])).toHaveLength(2);
    expect(normTitle('The Café: “Prices”!')).toBe('cafe prices');
  });

  it('a hit that is also a paper in the main list folds into that row with its source label', async () => {
    const api = fakeApi({
      status: 'done',
      signedIn: 'yes',
      results: [{ dbId: 'gale-aone', label: 'Gale Academic OneFile', vendor: 'gale', status: 'ok', html: GALE_RESULTS, finalUrl: GALE_BASE }],
    });
    const sec = createLibrarySection(view, { api })!;
    const main = document.createElement('ol');
    const row = document.createElement('li');
    row.textContent = 'Main result';
    main.append(row);
    document.body.append(main, sec.el);
    sec.setPapers(main, [{ title: 'Carbon pricing and growth: an invented study', year: 2021, doi: '' }]);
    sec.search('carbon tax');
    await flush();
    const also = row.querySelector('.pmd-research-library-also')!;
    expect(also.textContent).toContain('Also in HCPL: Gale Academic OneFile');
    // The other hit is appended to the main list, below the ranked row, with its label.
    expect(Array.from(main.children).map((c) => c.querySelector('.pmd-research-title')?.textContent ?? c.firstChild?.textContent)).toEqual(['Main result', 'Second Invented Article']);
    expect(main.lastElementChild!.querySelector('.pmd-research-library-source')!.textContent).toBe('Gale Academic OneFile');
    expect(sec.el.querySelectorAll('.pmd-research-library-result')).toHaveLength(0);
    expect(sec.el.textContent).toContain('listed with the results (1 already there)');
    // Redrawing the main list re-folds and re-appends without duplicating.
    sec.setPapers(main, [{ title: 'Carbon pricing and growth: an invented study', year: 2021, doi: '' }]);
    expect(row.querySelectorAll('.pmd-research-library-also')).toHaveLength(1);
    expect(main.querySelectorAll('.pmd-research-library-result')).toHaveLength(1);
  });

  it('library hits arrive late: a later re-rank (the list redrawn) keeps them below the ranked rows', async () => {
    const api = fakeApi({
      status: 'done',
      signedIn: 'yes',
      results: [{ dbId: 'gale-aone', label: 'Gale Academic OneFile', vendor: 'gale', status: 'ok', html: GALE_RESULTS, finalUrl: GALE_BASE }],
    });
    const sec = createLibrarySection(view, { api })!;
    const main = document.createElement('ol');
    document.body.append(sec.el, main);
    // Library answers before any paper is on screen.
    sec.setPapers(main, []);
    sec.search('carbon tax');
    await flush();
    expect(main.querySelectorAll('.pmd-research-library-result')).toHaveLength(2);
    // A slow source answers: research-ui redraws the list (replaceChildren) and calls setPapers.
    const a = document.createElement('li');
    a.textContent = 'Policy report';
    const b = document.createElement('li');
    b.textContent = 'Carbon pricing and growth: an invented study';
    main.replaceChildren(a, b);
    sec.setPapers(main, [
      { title: 'Policy report', year: null, doi: '' },
      { title: 'Carbon pricing and growth: an invented study', year: 2021, doi: '' },
    ]);
    expect(main.children[0]).toBe(a);
    expect(main.children[1]).toBe(b);
    expect(b.querySelector('.pmd-research-library-also')).not.toBeNull();
    expect(main.querySelectorAll('.pmd-research-library-result')).toHaveLength(1);
    expect(main.lastElementChild!.classList.contains('pmd-research-library-result')).toBe(true);
    // References / Cited by on screen: the hits wait in the section instead.
    main.replaceChildren();
    sec.setPapers(null, []);
    expect(main.childElementCount).toBe(0);
    expect(sec.el.querySelectorAll('.pmd-research-library-result')).toHaveLength(2);
    // clear() takes them out of the main list too.
    sec.setPapers(main, []);
    sec.clear();
    expect(main.childElementCount).toBe(0);
  });
});

describe('a search on another tab (R7)', () => {
  it('clear() drops the old library results and cancels main', async () => {
    const api = fakeApi({
      status: 'done',
      signedIn: 'yes',
      results: [{ dbId: 'gale-aone', label: 'Gale Academic OneFile', vendor: 'gale', status: 'ok', html: GALE_RESULTS, finalUrl: GALE_BASE }],
    });
    let cancelled = 0;
    api.libraryCancel = async () => {
      cancelled++;
      return true;
    };
    const sec = createLibrarySection(view, { api })!;
    document.body.append(sec.el);
    sec.search('carbon tax');
    await flush();
    expect(sec.el.querySelectorAll('.pmd-research-library-result').length).toBeGreaterThan(0);
    sec.clear();
    expect(sec.el.querySelectorAll('.pmd-research-library-result')).toHaveLength(0);
    expect(sec.el.hidden).toBe(true);
    expect(cancelled).toBe(1);
  });
});

describe('vendor never becomes the author (R9)', () => {
  it('meta and labelled authors that are vendors or companies are dropped', () => {
    const html = `<html><head>
      <meta name="citation_author" content="Gale, a Cengage Company">
      <meta name="citation_author" content="EBSCO Industries">
      <meta name="dc.creator" content="ProQuest LLC">
      <meta name="citation_title" content="An Invented Title"></head><body>
      <p>Author: Fictional, Alda</p><p>From: Journal of Imaginary Economics</p></body></html>`;
    const a = readLibraryDocument(html, GALE_DOC_URL, new Date('2026-12-01'));
    expect(a.meta.authors.map((x) => x.name)).toEqual(['Alda Fictional']);
    const onlyVendors = readLibraryDocument('<html><head><meta name="citation_author" content="Gale"></head><body><p>x</p></body></html>', GALE_DOC_URL);
    expect(onlyVendors.meta.authors).toEqual([]);
    expect(isVendorOrOrg('Gale, a Cengage Company')).toBe(true);
    expect(isVendorOrOrg('EBSCO Industries')).toBe(true);
    expect(isVendorOrOrg('Dana Notreal')).toBe(false);
  });
});

describe('Research library section', () => {
  it('signed out: one line with a Sign in button, no results', async () => {
    const api = fakeApi({ status: 'signed-out', signedIn: 'no', results: [] });
    const sec = createLibrarySection(view, { api })!;
    document.body.append(sec.el);
    sec.search('carbon tax');
    await flush();
    expect(sec.el.hidden).toBe(false);
    expect(sec.el.textContent).toContain(SIGN_IN_LINE);
    const signIn = Array.from(sec.el.querySelectorAll('button')).find((b) => b.textContent === 'Sign in')!;
    signIn.click();
    expect(api.calls.some(([n]) => n === 'signIn')).toBe(true);
    // Only databases that are on are asked for: the default-off ProQuest is not.
    const search = api.calls.find(([n]) => n === 'search')!;
    expect(search[1]).toEqual(['carbon tax', ['gale-aone']]);
  });

  it('lists hits with the source label, renders hostile text as text, and shows block lines', async () => {
    const api = fakeApi({
      status: 'done',
      signedIn: 'yes',
      results: [
        { dbId: 'gale-aone', label: 'Gale Academic OneFile', vendor: 'gale', status: 'ok', html: HOSTILE_RESULTS, finalUrl: GALE_BASE },
        { dbId: 'proquest-newsweek', label: 'ProQuest: Newsweek Archive', vendor: 'proquest', status: 'blocked', message: 'ProQuest showed a block or CAPTCHA page, so library search stopped asking ProQuest for this session.' },
      ],
    });
    const sec = createLibrarySection(view, { api })!;
    document.body.append(sec.el);
    sec.search('carbon tax');
    await flush();
    const items = sec.el.querySelectorAll('.pmd-research-library-result');
    expect(items).toHaveLength(1);
    expect(items[0]!.querySelector('.pmd-research-library-source')!.textContent).toBe('Gale Academic OneFile');
    expect(sec.el.querySelector('img, script, iframe')).toBeNull();
    expect(items[0]!.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(sec.el.textContent).toContain('ProQuest showed a block or CAPTCHA page');
  });

  it('the kill switch off (chosen by the user): nothing is asked, nothing shown', async () => {
    settings.set('librarySearch', false);
    settings.set('librarySearchChosen', true);
    const api = fakeApi({ status: 'done', signedIn: 'yes', results: [] });
    const sec = createLibrarySection(view, { api })!;
    sec.search('carbon tax');
    await flush();
    expect(api.calls).toHaveLength(0);
    expect(sec.el.hidden).toBe(true);
  });

  it('Cut a card opens Card from URL with the vendor page cite and cleaned text', async () => {
    const api = fakeApi({
      status: 'done',
      signedIn: 'yes',
      results: [{ dbId: 'gale-aone', label: 'Gale Academic OneFile', vendor: 'gale', status: 'ok', html: GALE_RESULTS, finalUrl: GALE_BASE }],
    });
    const openCard = vi.fn();
    const sec = createLibrarySection(view, { api, openCard })!;
    document.body.append(sec.el);
    sec.search('carbon tax');
    await flush();
    const cut = sec.el.querySelector('.pmd-research-library-result .pmd-research-cut') as HTMLButtonElement;
    cut.click();
    await flush();
    const cutCall = api.calls.find(([n]) => n === 'cut')!;
    expect(String(cutCall[1][0])).toContain(`go-gale-com.${P}/ps/retrieve.do`);
    expect(openCard).toHaveBeenCalledTimes(1);
    const opts = openCard.mock.calls[0]![1] as { article: { article: { meta: { publication: string; authors: Array<{ name: string }> }; paragraphs: string[] } } };
    expect(opts.article.article.meta.publication).toBe('Journal of Imaginary Economics');
    expect(opts.article.article.meta.authors[0]!.name).toBe('Alda Fictional');
    expect(opts.article.article.paragraphs).toHaveLength(3);
  });
});

describe('library settings editor', () => {
  it('sends the card once, clears the boxes, and shows only "Saved"', async () => {
    const api = fakeApi({ status: 'done', signedIn: 'no', results: [] }, statusOf({ cardSaved: true }));
    const row = document.createElement('div');
    const ed = buildLibrarySettingsEditor(row, api);
    row.append(ed);
    document.body.append(row);
    await flush();
    const [cardIn, pinIn] = Array.from(ed.querySelectorAll<HTMLInputElement>('.pmd-library-card-row input'));
    cardIn!.value = '29999000FAKE01';
    pinIn!.value = 'zz9fakepin';
    (Array.from(ed.querySelectorAll('button')).find((b) => b.textContent === 'Save') as HTMLButtonElement).click();
    await flush();
    expect(api.calls.find(([n]) => n === 'cardSave')![1]).toEqual(['29999000FAKE01', 'zz9fakepin']);
    expect(cardIn!.value).toBe('');
    expect(pinIn!.value).toBe('');
    expect(ed.textContent).toContain('Saved');
    expect(ed.innerHTML).not.toContain('29999000FAKE01');
    expect(JSON.stringify(settings.get('libraryDatabases'))).not.toContain('FAKE');
    expect(localStorage.length === 0 || !Object.values({ ...localStorage }).join('').includes('zz9fakepin')).toBe(true);
  });

  it('per-database toggles and the kill switch reach settings and main', async () => {
    const api = fakeApi({ status: 'done', signedIn: 'no', results: [] });
    const row = document.createElement('div');
    const ed = buildLibrarySettingsEditor(row, api);
    document.body.append(ed);
    await flush();
    const boxes = Array.from(ed.querySelectorAll<HTMLInputElement>('.pmd-library-db input'));
    expect(boxes.map((b) => b.checked)).toEqual([true, false]);
    boxes[1]!.click();
    expect(settings.get('libraryDatabases')).toEqual({ 'proquest-newsweek': true });
    const kill = ed.querySelector<HTMLInputElement>('.pmd-library-toggle input')!;
    kill.click();
    expect(settings.get('librarySearch')).toBe(false);
    expect(api.calls.find(([n]) => n === 'configure')![1]).toEqual([false]);
  });

  it('safeStorage unavailable: the save box is disabled with a note', async () => {
    const api = fakeApi({ status: 'done', signedIn: 'no', results: [] }, statusOf({ encryptionAvailable: false }));
    const ed = buildLibrarySettingsEditor(document.createElement('div'), api);
    await flush();
    const save = Array.from(ed.querySelectorAll('button')).find((b) => b.textContent === 'Save') as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(ed.textContent).toContain('cannot encrypt');
  });
});

// @vitest-environment jsdom
/** Read and cut: the card built from a reader selection (cite, body,
 *  marks), the span bookkeeping behind underline / highlight, and the
 *  reader panel's open, loading, error, insert and close states. All
 *  articles, people and sites here are invented. */
import { afterEach, describe, expect, it } from 'vitest';
import { EditorState, TextSelection } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import type { Node as PMNode } from 'prosemirror-model';
import { schema } from '../../src/schema/index.js';
import { DEFAULT_CITE_FORMAT } from '../../src/editor/cite-format.js';
import { citeFor } from '../../src/editor/browser-ext/ext-card.js';
import type { ArticleMeta } from '../../src/editor/article-extract.js';
import type { FetchResult, Fetcher } from '../../src/editor/card-resolve.js';
import {
  addSpan,
  buildReaderCard,
  clearMarks,
  coversSpan,
  orderedRange,
  readerParagraphs,
  removeSpan,
  segments,
  toggleMark,
  type ReaderMarks,
  type ReaderRange,
} from '../../src/editor/source-reader-card.js';
import {
  browserUrlFor,
  readerMessage,
  closeSourceReader,
  insertSelection,
  isSourceReaderOpen,
  openSourceReader,
  readSavedWidth,
  sourceReaderState,
  WIDTH_KEY,
} from '../../src/editor/source-reader-ui.js';
import { CARD_FROM_URL_DEFAULT_KEYS, CARD_FROM_URL_LABELS } from '../../src/editor/card-from-url-commands.js';
import { RIBBON_COMMAND_IDS, DEFAULT_RIBBON_KEYS } from '../../src/editor/ribbon-commands.js';

const now = new Date(2026, 11, 10);
const classic = { shortFormat: 'yy' as const, dateFormat: 'mdy-dash' as const, now, style: 'classic' as const };
const standard = { ...classic, style: 'standard' as const, format: DEFAULT_CITE_FORMAT };

const meta: ArticleMeta = {
  authors: [{ name: 'Mara Quill', qual: 'Senior Fellow at the Harbor Institute' }],
  date: { year: 2025, month: 6, day: 2 },
  title: 'Tidal Grids and the Coming Storm Season',
  publication: 'The Lantern',
  url: 'https://lantern.example/2025/tidal-grids',
};
const paras = [
  'Coastal grids face a harder summer than any on record.',
  'Operators say storage, not generation, is the weak point. Batteries drain in hours.',
  'Regulators have until March to act.',
];

const range = (sp: number, so: number, ep: number, eo: number): ReaderRange => ({ start: { para: sp, offset: so }, end: { para: ep, offset: eo } });
const bodyOf = (card: PMNode): PMNode[] => {
  const out: PMNode[] = [];
  card.forEach((c) => {
    if (c.type.name === 'card_body') out.push(c);
  });
  return out;
};
const runs = (p: PMNode): Array<[string, string[]]> => {
  const out: Array<[string, string[]]> = [];
  p.forEach((t) => out.push([t.text ?? '', t.marks.map((m) => (m.type.name === 'highlight' ? `highlight:${String(m.attrs['color'])}` : m.type.name))]));
  return out;
};

describe('reader paragraphs', () => {
  it('collapse whitespace, drop the header lines read into the cite, keep figure placeholders', () => {
    expect(readerParagraphs(['By Mara Quill', '  Coastal   grids\nface it. ', '', 'Figure 2: Storm tracks over the bay.'], [0])).toEqual([
      'Coastal grids face it.',
      '<<Figure 2 Omitted>>',
    ]);
  });
});

describe('spans', () => {
  it('merge, subtract and cover', () => {
    expect(addSpan([{ from: 0, to: 4 }], { from: 3, to: 9 })).toEqual([{ from: 0, to: 9 }]);
    expect(addSpan([{ from: 10, to: 12 }], { from: 0, to: 4 })).toEqual([{ from: 0, to: 4 }, { from: 10, to: 12 }]);
    expect(removeSpan([{ from: 0, to: 10 }], { from: 3, to: 5 })).toEqual([{ from: 0, to: 3 }, { from: 5, to: 10 }]);
    expect(coversSpan([{ from: 0, to: 3 }, { from: 3, to: 8 }], { from: 1, to: 7 })).toBe(true);
    expect(coversSpan([{ from: 0, to: 3 }], { from: 1, to: 7 })).toBe(false);
  });

  it('toggle on, then off, across paragraphs', () => {
    const r = range(0, 8, 1, 9);
    let m: ReaderMarks = toggleMark(new Map(), 'underline', paras, r);
    expect(m.get(0)!.underline).toEqual([{ from: 8, to: paras[0]!.length }]);
    expect(m.get(1)!.underline).toEqual([{ from: 0, to: 9 }]);
    m = toggleMark(m, 'underline', paras, r);
    expect(m.size).toBe(0);
  });

  it('a backward selection reads the same as a forward one', () => {
    expect(orderedRange(range(1, 4, 0, 2))).toEqual(range(0, 2, 1, 4));
  });

  it('clear removes both marks from the range only', () => {
    let m = toggleMark(new Map(), 'highlight', paras, range(1, 0, 1, 20));
    m = toggleMark(m, 'underline', paras, range(1, 0, 1, 20));
    m = clearMarks(m, paras, range(1, 0, 1, 5));
    expect(m.get(1)).toEqual({ underline: [{ from: 5, to: 20 }], highlight: [{ from: 5, to: 20 }] });
  });

  it('segments split at every mark edge', () => {
    expect(segments('abcdef', { underline: [{ from: 1, to: 4 }], highlight: [{ from: 2, to: 3 }] })).toEqual([
      { text: 'a', underline: false, highlight: false },
      { text: 'b', underline: true, highlight: false },
      { text: 'c', underline: true, highlight: true },
      { text: 'd', underline: true, highlight: false },
      { text: 'ef', underline: false, highlight: false },
    ]);
  });
});

describe('building a card from a selection', () => {
  it('empty tag, the cite from the shared builder, the touched paragraphs whole', () => {
    const card = buildReaderCard({ meta, paragraphs: paras, range: range(1, 10, 1, 30), marks: new Map(), opts: classic, highlightColor: 'yellow' })!;
    expect(card.type.name).toBe('card');
    expect(card.child(0).type.name).toBe('tag');
    expect(card.child(0).textContent).toBe('');
    const cite = card.child(1);
    expect(cite.type.name).toBe('cite_paragraph');
    expect(cite.textContent).toBe(citeFor(meta, classic).text);
    expect(cite.textContent).toMatch(/^Quill 25 \[Mara Quill, Senior Fellow at the Harbor Institute, "Tidal Grids/);
    // The short cite carries the cite mark; the URL is a link.
    expect(cite.child(0).text).toBe('Quill 25');
    expect(cite.child(0).marks.map((m) => m.type.name)).toEqual(['cite_mark']);
    let linked = '';
    cite.forEach((t) => {
      const l = t.marks.find((m) => m.type.name === 'link');
      if (l) linked = String(l.attrs['href']);
    });
    expect(linked).toBe(meta.url);
    // A selection inside one paragraph takes that whole paragraph, nothing more.
    expect(bodyOf(card).map((p) => p.textContent)).toEqual([paras[1]]);
  });

  it('a selection across paragraphs takes each one, in order', () => {
    const card = buildReaderCard({ meta, paragraphs: paras, range: range(2, 4, 0, 20), marks: new Map(), opts: standard, highlightColor: 'yellow' })!;
    expect(bodyOf(card).map((p) => p.textContent)).toEqual(paras);
    expect(card.child(1).textContent).toBe(citeFor(meta, standard).text);
  });

  it('carries reader underline and highlight as the app marks', () => {
    let marks: ReaderMarks = toggleMark(new Map(), 'underline', paras, range(1, 0, 1, 26));
    marks = toggleMark(marks, 'highlight', paras, range(1, 10, 1, 26));
    const card = buildReaderCard({ meta, paragraphs: paras, range: range(1, 0, 1, 5), marks, opts: classic, highlightColor: 'green' })!;
    expect(runs(bodyOf(card)[0]!)).toEqual([
      ['Operators ', ['underline_mark']],
      ['say storage, not', ['underline_mark', 'highlight:green']],
      [paras[1]!.slice(26), []],
    ]);
  });

  it('leads with the title line when that setting is on', () => {
    const card = buildReaderCard({ meta, paragraphs: paras, range: range(0, 0, 0, 5), marks: new Map(), opts: { ...classic, titleLine: true }, highlightColor: 'yellow' })!;
    expect(bodyOf(card)[0]!.textContent).toBe('<<Title>> Tidal Grids and the Coming Storm Season.');
  });

  it('a triple-click that ends at the start of the next paragraph takes one paragraph', () => {
    const card = buildReaderCard({ meta, paragraphs: paras, range: range(0, 0, 1, 0), marks: new Map(), opts: classic, highlightColor: 'yellow' })!;
    expect(bodyOf(card).map((p) => p.textContent)).toEqual([paras[0]]);
  });

  it('nothing selected builds nothing', () => {
    expect(buildReaderCard({ meta, paragraphs: paras, range: range(1, 4, 1, 4), marks: new Map(), opts: classic, highlightColor: 'yellow' })).toBeNull();
  });
});

describe('the Read and Cut command', () => {
  it('is registered with a key no other command uses', () => {
    expect(RIBBON_COMMAND_IDS).toContain('readAndCut');
    expect(CARD_FROM_URL_LABELS.readAndCut).toBe('Read and Cut');
    expect(DEFAULT_RIBBON_KEYS['readAndCut']).toBe(CARD_FROM_URL_DEFAULT_KEYS.readAndCut);
    expect(CARD_FROM_URL_DEFAULT_KEYS.readAndCut).toBe('Mod-Alt-Shift-w');
  });
});

// ------------------------------------------------------------------ panel

const ARTICLE_HTML = `<!doctype html><html><head>
<title>Tidal Grids and the Coming Storm Season | The Lantern</title>
<meta property="og:title" content="Tidal Grids and the Coming Storm Season">
<meta property="og:site_name" content="The Lantern">
<meta name="author" content="Mara Quill">
<meta property="article:published_time" content="2025-06-02T09:00:00Z">
<script>window.evil = true;</script>
</head><body><article>
<h1>Tidal Grids and the Coming Storm Season</h1>
<p>Coastal grids face a harder summer than any on record, and the operators who run them have said so in plain terms for months.</p>
<p>Operators say storage, not generation, is the weak point. Batteries drain in hours when a storm parks over the bay for two days.</p>
<p>Regulators have until March to act on the storage plan, and <img src="x" onerror="window.evil=true"> three of five commissioners have not said how they will vote.</p>
</article></body></html>`;

const fakeFetcher =
  (html: string | null): Fetcher =>
  async (url: string): Promise<FetchResult> =>
    html !== null && url.startsWith('https://lantern.example/') ? { ok: true, kind: 'html', html, finalUrl: url, status: 200 } : { ok: false, error: 'The site refused the request (HTTP 403).', status: 403 };

function fakeView(): { view: EditorView; doc: () => PMNode; focused: () => boolean; dispatches: () => number } {
  let state = EditorState.create({ schema });
  state = state.apply(state.tr.setSelection(TextSelection.atStart(state.doc)));
  let focused = false;
  let dispatches = 0;
  const view = {
    get state() {
      return state;
    },
    isDestroyed: false,
    dispatch(tr: import('prosemirror-state').Transaction) {
      dispatches++;
      state = state.apply(tr);
    },
    focus() {
      focused = true;
    },
  } as unknown as EditorView;
  return { view, doc: () => state.doc, focused: () => focused, dispatches: () => dispatches };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};

const q = <T extends Element = HTMLElement>(sel: string): T | null => document.querySelector<T>(sel);

function selectText(paraIndex: number, from: number, toPara: number, to: number): void {
  const a = q(`.pmd-sr-para[data-para="${paraIndex}"]`)!.firstChild!;
  const b = q(`.pmd-sr-para[data-para="${toPara}"]`)!.firstChild!;
  const r = document.createRange();
  r.setStart(a, from);
  r.setEnd(b, to);
  const sel = document.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(r);
}

describe('the reader panel', () => {
  afterEach(() => {
    closeSourceReader({ refocus: false });
    localStorage.clear();
  });

  it('opens with a loading state, then shows the article as text only', async () => {
    const { view } = fakeView();
    openSourceReader(view, { source: 'https://lantern.example/2025/tidal-grids' }, { fetcher: fakeFetcher(ARTICLE_HTML), now });
    expect(isSourceReaderOpen()).toBe(true);
    expect(document.body.classList.contains('pmd-sr-open')).toBe(true);
    expect(sourceReaderState()).toBe('loading');
    expect(q('.pmd-sr-status')).not.toBeNull();
    await flush();
    expect(sourceReaderState()).toBe('article');
    expect(q('.pmd-sr-title')!.textContent).toBe('Tidal Grids and the Coming Storm Season');
    expect(q('.pmd-sr-byline')!.textContent).toBe('By Mara Quill');
    expect(q('.pmd-sr-dateline')!.textContent).toContain('2025');
    expect(q('.pmd-sr-dateline')!.textContent).toContain('The Lantern');
    const shown = [...document.querySelectorAll('.pmd-sr-para')].map((p) => p.textContent);
    expect(shown[0]).toMatch(/^Coastal grids face a harder summer/);
    // Nothing from the page but its text reaches the panel.
    const panelEl = q('.pmd-sr')!;
    expect(panelEl.querySelectorAll('img, script, iframe, a, style').length).toBe(0);
    expect((window as unknown as { evil?: boolean }).evil).toBeUndefined();
  });

  it('shows a clear error with Open in browser when the text cannot be read', async () => {
    const opened: string[] = [];
    openSourceReader(null, { source: 'https://lantern.example/paywalled' }, { fetcher: fakeFetcher(null), openExternal: (u) => opened.push(u), now });
    await flush();
    expect(sourceReaderState()).toBe('error');
    expect(q('.pmd-sr-error')!.getAttribute('role')).toBe('alert');
    expect(q('.pmd-sr-error-msg')!.textContent).toBe('The site refused the request (HTTP 403). Open it in your browser, or copy the text there and use Paste text.');
    q<HTMLButtonElement>('.pmd-sr-error-open')!.click();
    expect(opened).toEqual(['https://lantern.example/paywalled']);
    expect(q('.pmd-sr-error-retry')).not.toBeNull();
  });

  it('without a page fetcher (web edition) says so and offers the browser', async () => {
    openSourceReader(null, { source: 'https://lantern.example/a' }, { fetcher: null, now });
    await flush();
    expect(sourceReaderState()).toBe('error');
    expect(q('.pmd-sr-error-msg')!.textContent).toMatch(/cannot fetch/);
    expect(q('.pmd-sr-error-open')).not.toBeNull();
  });

  it('Insert as card puts the selection at the cursor as one undoable card', async () => {
    const { view, doc, focused, dispatches } = fakeView();
    openSourceReader(view, { source: 'https://lantern.example/2025/tidal-grids' }, { fetcher: fakeFetcher(ARTICLE_HTML), now });
    await flush();
    selectText(1, 0, 1, 9);
    expect(insertSelection()).toBe('ok');
    let card: PMNode | null = null;
    doc().descendants((n) => {
      if (n.type.name === 'card') card = n;
      return !card;
    });
    expect(card).not.toBeNull();
    const c = card as unknown as PMNode;
    expect(c.child(0).textContent).toBe('');
    expect(c.child(1).textContent).toMatch(/Quill/);
    expect(bodyOf(c).map((p) => p.textContent)).toEqual([expect.stringMatching(/^Operators say storage/)]);
    expect(focused()).toBe(true);
    // One transaction: one undo step.
    expect(dispatches()).toBe(1);
  });

  it('F9 in the reader underlines, and the card keeps it', async () => {
    const { view, doc } = fakeView();
    openSourceReader(view, { source: 'https://lantern.example/2025/tidal-grids' }, { fetcher: fakeFetcher(ARTICLE_HTML), now });
    await flush();
    selectText(1, 0, 1, 9);
    q('.pmd-sr-scroll')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'F9', bubbles: true }));
    expect(q('.pmd-sr-para[data-para="1"] .pmd-sr-u')!.textContent).toBe('Operators');
    // The selection survives the re-render.
    expect(document.getSelection()!.toString()).toBe('Operators');
    q('.pmd-sr-scroll')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
    let body: PMNode | null = null;
    doc().descendants((n) => {
      if (n.type.name === 'card_body') body = n;
      return !body;
    });
    const first = (body as unknown as PMNode).child(0);
    expect(first.text).toBe('Operators');
    expect(first.marks.map((m) => m.type.name)).toEqual(['underline_mark']);
  });

  it('Escape closes the panel; the width is remembered', async () => {
    localStorage.setItem(WIDTH_KEY, '520');
    expect(readSavedWidth()).toBe(520);
    openSourceReader(null, { source: 'https://lantern.example/2025/tidal-grids' }, { fetcher: fakeFetcher(ARTICLE_HTML), now });
    expect(document.documentElement.style.getPropertyValue('--pmd-sr-width')).toBe('520px');
    await flush();
    q('.pmd-sr-scroll')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(isSourceReaderOpen()).toBe(false);
    expect(q('.pmd-sr')).toBeNull();
    expect(document.body.classList.contains('pmd-sr-open')).toBe(false);
  });

  it('a selection that ends between paragraphs stops at the last one it covers', async () => {
    const { view, doc } = fakeView();
    openSourceReader(view, { source: 'https://lantern.example/2025/tidal-grids' }, { fetcher: fakeFetcher(ARTICLE_HTML), now });
    await flush();
    const text = q('.pmd-sr-text')!;
    const r = document.createRange();
    r.setStart(q('.pmd-sr-para[data-para="0"]')!.firstChild!, 5);
    // The end in the text container itself, after the first paragraph.
    r.setEnd(text, 1);
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(r);
    expect(insertSelection()).toBe('ok');
    const bodies: string[] = [];
    doc().descendants((n) => {
      if (n.type.name === 'card_body') bodies.push(n.textContent);
      return true;
    });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatch(/^Coastal grids/);
  });

  it('a slow load does not take focus from the document the user went back to', async () => {
    let release: (r: FetchResult) => void = () => {};
    const slow: Fetcher = () => new Promise((res) => (release = res));
    openSourceReader(null, { source: 'https://lantern.example/2025/tidal-grids' }, { fetcher: slow, now });
    const other = document.createElement('input');
    document.body.appendChild(other);
    other.focus();
    release({ ok: true, kind: 'html', html: ARTICLE_HTML, finalUrl: 'https://lantern.example/2025/tidal-grids', status: 200 });
    await flush();
    expect(sourceReaderState()).toBe('article');
    expect(document.activeElement).toBe(other);
    other.remove();
  });

  it('a newer source replaces an older one still loading', async () => {
    openSourceReader(null, { source: 'https://lantern.example/paywalled' }, { fetcher: fakeFetcher(null), now });
    openSourceReader(null, { source: 'https://lantern.example/2025/tidal-grids' }, { fetcher: fakeFetcher(ARTICLE_HTML), now });
    await flush();
    expect(sourceReaderState()).toBe('article');
    expect(document.querySelectorAll('.pmd-sr').length).toBe(1);
  });

  it('error messages drop the dialog’s paste advice for the reader’s own', () => {
    expect(readerMessage('No article text was found on that page. Copy the article from your browser and paste it here.')).toBe(
      'No article text was found on that page. Open it in your browser, or copy the text there and use Paste text.',
    );
    expect(readerMessage('Could not fetch the page. Paste the article text instead.')).toBe('Could not fetch the page. Open it in your browser, or copy the text there and use Paste text.');
  });

  it('Open in browser goes to the paper page for an id', () => {
    expect(browserUrlFor('10.1234/abc.5')).toBe('https://doi.org/10.1234/abc.5');
    expect(browserUrlFor('https://lantern.example/a')).toBe('https://lantern.example/a');
    expect(browserUrlFor('just some words')).toBe('');
  });
});

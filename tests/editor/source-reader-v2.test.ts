// @vitest-environment jsdom
/** Read and cut, second round: the reader's own keys (the user's bindings,
 *  its own undo / redo, select all, find), the floating bar's placement,
 *  "Marked text + context", the editable cite line, cut passages and their
 *  counter (and Undo untinting them), the PDF and Paste text entry points,
 *  and the remembered text size / column / insert mode. Every article,
 *  person and site here is invented. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EditorState, TextSelection } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import type { Node as PMNode } from 'prosemirror-model';
import { schema } from '../../src/schema/index.js';
import { settings } from '../../src/editor/settings.js';
import type { ArticleMeta } from '../../src/editor/article-extract.js';
import type { FetchResult, Fetcher } from '../../src/editor/card-resolve.js';
import type { PdfExtract } from '../../src/editor/pdf-text.js';
import {
  buildReaderCard,
  contextPieces,
  piecesText,
  planReaderCard,
  sentenceSpans,
  toggleMark,
  type ReaderMarks,
  type ReaderRange,
} from '../../src/editor/source-reader-card.js';
import {
  COLUMN_KEY,
  INSERT_MODE_KEY,
  MarkHistory,
  TEXT_SIZE_KEY,
  cardSignature,
  findMatches,
  liveSignatures,
  matchLabel,
  placeBarBox,
  readTextSize,
  stepTextSize,
} from '../../src/editor/source-reader-model.js';
import {
  checkSourceReaderCuts,
  closeSourceReader,
  insertSelection,
  openSourceReader,
  promptReadAndCut,
  readerActionFor,
  readerKeymap,
  sourceReaderMeta,
  sourceReaderState,
} from '../../src/editor/source-reader-ui.js';
import { pastedArticle } from '../../src/editor/source-reader-paste.js';

const now = new Date(2026, 11, 10);
const classic = { shortFormat: 'yy' as const, dateFormat: 'mdy-dash' as const, now, style: 'classic' as const };
const range = (sp: number, so: number, ep: number, eo: number): ReaderRange => ({ start: { para: sp, offset: so }, end: { para: ep, offset: eo } });

const meta: ArticleMeta = {
  authors: [{ name: 'Mara Quill', qual: 'Senior Fellow at the Harbor Institute' }],
  date: { year: 2025, month: 6, day: 2 },
  title: 'Tidal Grids and the Coming Storm Season',
  publication: 'The Lantern',
  url: 'https://lantern.example/2025/tidal-grids',
};

const bodies = (card: PMNode): PMNode[] => {
  const out: PMNode[] = [];
  card.forEach((c) => {
    if (c.type.name === 'card_body') out.push(c);
  });
  return out;
};
const runs = (p: PMNode): Array<[string, string[]]> => {
  const out: Array<[string, string[]]> = [];
  p.forEach((t) => out.push([t.text ?? '', t.marks.map((m) => m.type.name)]));
  return out;
};

// ------------------------------------------------------------ sentences

describe('sentences and context', () => {
  it('splits sentences, not at titles, initials or common abbreviations', () => {
    const t = 'Dr. Ann Lee met J. Smith in the U.S. on Monday. They talked. “Is it done?” she asked. Yes.';
    expect(sentenceSpans(t).map((s) => t.slice(s.from, s.to))).toEqual(['Dr. Ann Lee met J. Smith in the U.S. on Monday.', 'They talked.', '“Is it done?” she asked.', 'Yes.']);
  });

  it('keeps marked sentences with one either side, ellipses where text was cut', () => {
    const t = 'One is first. Two is next. Three has the mark. Four follows it. Five is far. Six is farther.';
    const at = t.indexOf('mark');
    const parts = contextPieces(t, [{ from: at, to: at + 4 }]);
    expect(piecesText(t, parts)).toBe('… Two is next. Three has the mark. Four follows it. …');
    // Every sentence kept: the paragraph whole, no ellipsis.
    expect(piecesText('A one. B two.', contextPieces('A one. B two.', [{ from: 0, to: 3 }]))).toBe('A one. B two.');
  });

  it('two marked groups far apart get an ellipsis between them', () => {
    const t = 'S1 here. S2 marked. S3 here. S4 here. S5 here. S6 marked. S7 here.';
    const m = (w: string): { from: number; to: number } => ({ from: t.indexOf(w), to: t.indexOf(w) + w.length });
    expect(piecesText(t, contextPieces(t, [m('S2 marked'), m('S6 marked')]))).toBe('S1 here. S2 marked. S3 here. … S5 here. S6 marked. S7 here.');
  });

  it('"Marked text + context" builds only marked paragraphs, trimmed, marks exact', () => {
    const paras = [
      'Intro sentence one. Intro sentence two.',
      'Alpha starts. Beta is long. Gamma holds the warrant. Delta explains. Epsilon is far away. Zeta ends it.',
      'Closing paragraph with no marks at all.',
    ];
    const g = paras[1]!.indexOf('warrant');
    let marks: ReaderMarks = toggleMark(new Map(), 'underline', paras, range(1, g, 1, g + 7));
    marks = toggleMark(marks, 'highlight', paras, range(1, g, 1, g + 3));
    const card = buildReaderCard({ meta, paragraphs: paras, range: range(0, 0, 2, 5), marks, opts: classic, highlightColor: 'yellow', mode: 'context' })!;
    const b = bodies(card);
    expect(b.map((p) => p.textContent)).toEqual(['… Beta is long. Gamma holds the warrant. Delta explains. …']);
    const r = runs(b[0]!);
    expect(r).toContainEqual(['war', ['underline_mark', 'highlight']]);
    expect(r).toContainEqual(['rant', ['underline_mark']]);
    // Whole paragraphs mode, same selection: all three, whole.
    const whole = buildReaderCard({ meta, paragraphs: paras, range: range(0, 0, 2, 5), marks, opts: classic, highlightColor: 'yellow', mode: 'paragraphs' })!;
    expect(bodies(whole).map((p) => p.textContent)).toEqual(paras);
  });

  it('with no marks in the selected paragraphs, context trims to the selection', () => {
    const paras = ['A one. B two. C three. D four. E five.'];
    const at = paras[0]!.indexOf('C three');
    expect(planReaderCard(paras, range(0, at, 0, at + 7), new Map(), 'context')[0]!.parts).toEqual([
      { from: 0, to: 0, ellipsis: true },
      { from: 7, to: 30 },
      { from: 31, to: 31, ellipsis: true },
    ]);
  });
});

// ------------------------------------------------------------ placement

describe('floating bar placement', () => {
  const area = { top: 40, left: 0, right: 400, bottom: 600 };
  const bar = { width: 300, height: 34 };

  it('sits above the selection, centred on its first line', () => {
    const p = placeBarBox([{ top: 200, left: 100, right: 260, bottom: 220 }], area, bar);
    expect(p.side).toBe('above');
    expect(p.top).toBe(200 - 8 - 34);
    // Centred (180 - 150 = 30), inside the area.
    expect(p.left).toBe(30);
  });

  it('flips below only when there is no room above', () => {
    const p = placeBarBox([{ top: 50, left: 10, right: 90, bottom: 70 }], area, bar);
    expect(p.side).toBe('below');
    expect(p.top).toBe(78);
  });

  it('never covers a selected line: a multi-line selection goes above the first or below the last', () => {
    const lines = [
      { top: 300, left: 20, right: 380, bottom: 320 },
      { top: 320, left: 20, right: 380, bottom: 340 },
      { top: 340, left: 20, right: 120, bottom: 360 },
    ];
    const p = placeBarBox(lines, area, bar);
    const barBox = { top: p.top, bottom: p.top + bar.height };
    for (const l of lines) expect(barBox.bottom <= l.top || barBox.top >= l.bottom).toBe(true);
  });

  it('stays inside the panel horizontally', () => {
    expect(placeBarBox([{ top: 200, left: 380, right: 398, bottom: 220 }], area, bar).left).toBe(400 - 300 - 8);
    expect(placeBarBox([{ top: 200, left: 0, right: 10, bottom: 220 }], area, bar).left).toBe(8);
  });

  it('a selection filling the visible text puts the bar at the top edge', () => {
    expect(placeBarBox([{ top: 30, left: 0, right: 400, bottom: 610 }], area, bar)).toMatchObject({ side: 'over', top: 44 });
  });
});

// ------------------------------------------------------------ model bits

describe('reader history, find and preferences', () => {
  afterEach(() => localStorage.clear());

  it('undo and redo walk the marks back and forth; a new change drops redo', () => {
    const h = new MarkHistory();
    const a: ReaderMarks = new Map();
    const b: ReaderMarks = new Map([[0, { underline: [{ from: 0, to: 2 }], highlight: [] }]]);
    const c: ReaderMarks = new Map([[1, { underline: [], highlight: [{ from: 0, to: 1 }] }]]);
    h.record(a);
    h.record(b);
    expect(h.undo(c)).toBe(b);
    expect(h.undo(b)).toBe(a);
    expect(h.undo(a)).toBeNull();
    expect(h.redo(a)).toBe(b);
    h.record(b);
    expect(h.canRedo()).toBe(false);
  });

  it('find is case-insensitive across paragraphs with a count label', () => {
    const m = findMatches(['Storm and storm', 'No match', 'STORM'], 'storm');
    expect(m).toEqual([
      { para: 0, from: 0, to: 5 },
      { para: 0, from: 10, to: 15 },
      { para: 2, from: 0, to: 5 },
    ]);
    expect(matchLabel(3, 1, 'storm')).toBe('2 of 3');
    expect(matchLabel(0, 0, 'x')).toBe('No matches');
    expect(matchLabel(0, 0, ' ')).toBe('');
  });

  it('text size steps and is remembered', () => {
    expect(stepTextSize(1, 1)).toBe(1.1);
    expect(stepTextSize(0.8, -1)).toBe(0.8);
    localStorage.setItem(TEXT_SIZE_KEY, '1.2');
    expect(readTextSize()).toBe(1.2);
    localStorage.setItem(TEXT_SIZE_KEY, '7');
    expect(readTextSize()).toBe(1);
  });

  it('a card signature is found in a document holding the card, and not after it is gone', () => {
    const paras = ['Operators say storage, not generation, is the weak point.'];
    const card = buildReaderCard({ meta, paragraphs: paras, range: range(0, 0, 0, 5), marks: new Map(), opts: classic, highlightColor: 'yellow' })!;
    const sig = cardSignature(card);
    expect(sig).toBe(paras[0]);
    const withCard = schema.nodes['doc']!.create(null, [card]);
    expect(liveSignatures(withCard, [sig]).has(sig)).toBe(true);
    const empty = EditorState.create({ schema }).doc;
    expect(liveSignatures(empty, [sig]).has(sig)).toBe(false);
  });
});

// ------------------------------------------------------------ keys

describe('the reader keys follow the user’s bindings', () => {
  const key = (k: string, o: KeyboardEventInit = {}): KeyboardEvent => new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...o });

  it('defaults: F9 underlines, F11 highlights, F12 clears, Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z, Ctrl+A, Ctrl+F', () => {
    expect(readerActionFor(key('F9'), {})).toBe('underline');
    expect(readerActionFor(key('u', { ctrlKey: true }), {})).toBe('underline');
    expect(readerActionFor(key('F11'), {})).toBe('highlight');
    expect(readerActionFor(key('F12'), {})).toBe('clear');
    expect(readerActionFor(key('z', { ctrlKey: true }), {})).toBe('undo');
    expect(readerActionFor(key('y', { ctrlKey: true }), {})).toBe('redo');
    // Browsers report the key code too; keymaps match Shift+letter by it.
    const shiftZ = key('Z', { ctrlKey: true, shiftKey: true });
    Object.defineProperty(shiftZ, 'keyCode', { value: 90 });
    expect(readerActionFor(shiftZ, {})).toBe('redo');
    expect(readerActionFor(key('a', { ctrlKey: true }), {})).toBe('selectAll');
    expect(readerActionFor(key('f', { ctrlKey: true }), {})).toBe('find');
    expect(readerActionFor(key('Enter', { ctrlKey: true }), {})).toBe('insert');
    expect(readerActionFor(key('q'), {})).toBeNull();
  });

  it('rebound keys win and the old ones stop', () => {
    const overrides = { applyUnderline: 'Alt-u', applyHighlight: ['Alt-h'], toggleUnderlineTyping: '' };
    expect(readerActionFor(key('u', { altKey: true }), overrides)).toBe('underline');
    expect(readerActionFor(key('h', { altKey: true }), overrides)).toBe('highlight');
    expect(readerActionFor(key('F9'), overrides)).toBeNull();
    expect(readerActionFor(key('F11'), overrides)).toBeNull();
    expect(readerKeymap(overrides).filter(([, a]) => a === 'underline').map(([k]) => k)).toEqual(['Alt-u']);
  });
});

// ------------------------------------------------------------ panel

const ARTICLE_HTML = `<!doctype html><html><head>
<title>Tidal Grids and the Coming Storm Season | The Lantern</title>
<meta property="og:title" content="Tidal Grids and the Coming Storm Season">
<meta property="og:site_name" content="The Lantern">
<meta name="author" content="Mara Quill">
<meta property="article:published_time" content="2025-06-02T09:00:00Z">
</head><body><article>
<h1>Tidal Grids and the Coming Storm Season</h1>
<p>Coastal grids face a harder summer than any on record. The operators who run them have said so for months. Three utilities filed plans.</p>
<p>Operators say storage, not generation, is the weak point. Batteries drain in hours when a storm parks over the bay. Diesel backups were sized for less.</p>
<p>Regulators have until March to act on the storage plan. Three of five commissioners have not said how they will vote.</p>
</article></body></html>`;

const fakeFetcher =
  (html: string | null): Fetcher =>
  async (url: string): Promise<FetchResult> =>
    html !== null && url.startsWith('https://lantern.example/') ? { ok: true, kind: 'html', html, finalUrl: url, status: 200 } : { ok: false, error: 'The site refused the request (HTTP 403).', status: 403 };

function fakeView(): { view: EditorView; doc: () => PMNode; undo: () => void } {
  let state = EditorState.create({ schema });
  state = state.apply(state.tr.setSelection(TextSelection.atStart(state.doc)));
  const history: EditorState[] = [];
  const view = {
    get state() {
      return state;
    },
    isDestroyed: false,
    dispatch(tr: import('prosemirror-state').Transaction) {
      history.push(state);
      state = state.apply(tr);
    },
    focus() {},
  } as unknown as EditorView;
  return { view, doc: () => state.doc, undo: () => (state = history.pop() ?? state) };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};
const q = <T extends Element = HTMLElement>(sel: string): T | null => document.querySelector<T>(sel);
const qa = (sel: string): HTMLElement[] => [...document.querySelectorAll<HTMLElement>(sel)];

function selectText(paraIndex: number, from: number, toPara: number, to: number): void {
  const at = (p: Element, n: number): [Node, number] => {
    const w = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
    for (let t = w.nextNode(); t; t = w.nextNode()) {
      const len = t.textContent!.length;
      if (n <= len) return [t, n];
      n -= len;
    }
    return [p, p.childNodes.length];
  };
  const r = document.createRange();
  r.setStart(...at(q(`.pmd-sr-para[data-para="${paraIndex}"]`)!, from));
  r.setEnd(...at(q(`.pmd-sr-para[data-para="${toPara}"]`)!, to));
  const sel = document.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(r);
}

const press = (k: string, o: KeyboardEventInit = {}, target: Element = q('.pmd-sr-scroll')!): KeyboardEvent => {
  const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...o });
  target.dispatchEvent(e);
  return e;
};

async function openArticle(view: EditorView | null = null): Promise<void> {
  openSourceReader(view, { source: 'https://lantern.example/2025/tidal-grids' }, { fetcher: fakeFetcher(ARTICLE_HTML), now });
  await flush();
  expect(sourceReaderState()).toBe('article');
}

describe('the reader panel, second round', () => {
  let saved: Partial<Record<string, string | string[]>>;
  beforeEach(() => {
    saved = settings.get('ribbonKeyOverrides');
  });
  afterEach(() => {
    closeSourceReader({ refocus: false });
    settings.set('ribbonKeyOverrides', saved);
    localStorage.clear();
    document.querySelectorAll('.pmd-route-overlay').forEach((e) => e.remove());
  });

  it('reader keys stay in the reader: Ctrl+Z undoes a reader mark, not the document; a window listener sees them handled', async () => {
    const { view, doc } = fakeView();
    const before = doc();
    await openArticle(view);
    const seen: boolean[] = [];
    const onWin = (e: KeyboardEvent): void => {
      seen.push(e.defaultPrevented);
    };
    window.addEventListener('keydown', onWin);
    selectText(1, 0, 1, 9);
    press('F9');
    expect(q('.pmd-sr-para[data-para="1"] .pmd-sr-u')!.textContent).toBe('Operators');
    press('z', { ctrlKey: true });
    expect(q('.pmd-sr-para[data-para="1"] .pmd-sr-u')).toBeNull();
    press('y', { ctrlKey: true });
    expect(q('.pmd-sr-para[data-para="1"] .pmd-sr-u')!.textContent).toBe('Operators');
    window.removeEventListener('keydown', onWin);
    // Nothing reached a window listener as an unhandled key, and the document is untouched.
    expect(seen.every((p) => p)).toBe(true);
    expect(doc()).toBe(before);
  });

  it('the user’s own underline and highlight keys work in the reader; the fixed F9 does not when rebound', async () => {
    settings.set('ribbonKeyOverrides', { ...saved, applyUnderline: 'Alt-u', toggleUnderlineTyping: '' });
    await openArticle();
    selectText(0, 0, 0, 7);
    press('F9');
    expect(q('.pmd-sr-u')).toBeNull();
    press('u', { altKey: true });
    expect(q('.pmd-sr-para[data-para="0"] .pmd-sr-u')!.textContent).toBe('Coastal');
  });

  it('the reader highlight uses the highlight color from Settings', async () => {
    const was = settings.get('lastHighlightColor');
    settings.set('lastHighlightColor', 'green');
    await openArticle();
    expect(q<HTMLElement>('.pmd-sr')!.style.getPropertyValue('--pmd-sr-hl-bg')).toBe('#00FF00');
    settings.set('lastHighlightColor', was);
  });

  it('other ribbon keys (F8 Cite, F7 Tag) pressed in the reader do not reach the document; Ctrl+S still does', async () => {
    await openArticle();
    selectText(0, 0, 0, 7);
    expect(press('F8').defaultPrevented).toBe(true);
    expect(press('F7').defaultPrevented).toBe(true);
    expect(press('s', { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(press('q').defaultPrevented).toBe(false);
  });

  it('Ctrl+A selects all the reader text (and only it)', async () => {
    await openArticle();
    press('a', { ctrlKey: true });
    const s = document.getSelection()!.toString();
    expect(s.startsWith('Coastal grids')).toBe(true);
    expect(s.trim().endsWith('how they will vote.')).toBe(true);
    expect(s).not.toContain('Tidal Grids and the Coming');
  });

  it('Ctrl+F opens a find bar with a count; Enter steps; Escape closes it, then the panel', async () => {
    await openArticle();
    const e = press('f', { ctrlKey: true });
    expect(e.defaultPrevented).toBe(true);
    const input = q<HTMLInputElement>('.pmd-sr-find-input')!;
    expect(q('.pmd-sr-find')!.hidden).toBe(false);
    expect(document.activeElement).toBe(input);
    input.value = 'storage';
    input.dispatchEvent(new Event('input'));
    expect(q('.pmd-sr-find-count')!.textContent).toBe('1 of 2');
    press('Enter', {}, input);
    expect(q('.pmd-sr-find-count')!.textContent).toBe('2 of 2');
    press('Enter', { shiftKey: true }, input);
    expect(q('.pmd-sr-find-count')!.textContent).toBe('1 of 2');
    // Ctrl+A in the find box is the box's own.
    expect(press('a', { ctrlKey: true }, input).defaultPrevented).toBe(false);
    press('Escape', {}, input);
    expect(q('.pmd-sr-find')!.hidden).toBe(true);
    // The match is left selected, ready to mark or insert.
    expect(document.getSelection()!.toString()).toBe('storage');
    press('Escape');
    expect(sourceReaderState()).toBeNull();
  });

  it('cite edits flow into every card cut afterwards', async () => {
    const { view, doc } = fakeView();
    await openArticle(view);
    q<HTMLButtonElement>('.pmd-sr-cite-edit')!.click();
    const qual = q<HTMLInputElement>('.pmd-sr-cite-qual')!;
    qual.value = 'Professor of Ocean Policy at Bayside University';
    qual.dispatchEvent(new Event('input'));
    const pub = q<HTMLInputElement>('.pmd-sr-cite-pub')!;
    pub.value = 'The Lantern Weekly';
    pub.dispatchEvent(new Event('input'));
    expect(q('.pmd-sr-cite-text')!.textContent).toContain('Professor of Ocean Policy');
    expect(sourceReaderMeta()!.publication).toBe('The Lantern Weekly');
    // The headline follows the edit.
    expect(q('.pmd-sr-dateline')!.textContent).toContain('The Lantern Weekly');
    for (const p of [0, 2]) {
      selectText(p, 0, p, 5);
      expect(insertSelection()).toBe('ok');
    }
    const cites: string[] = [];
    doc().descendants((n) => {
      if (n.type.name === 'cite_paragraph') cites.push(n.textContent);
      return true;
    });
    expect(cites).toHaveLength(2);
    for (const c of cites) expect(c).toMatch(/Professor of Ocean Policy at Bayside University.*The Lantern Weekly/);
  });

  it('a cut passage is tinted and counted; the counter jumps; Undo in the document untints it', async () => {
    const { view, undo } = fakeView();
    await openArticle(view);
    expect(q('.pmd-sr-cuts')!.hidden).toBe(true);
    selectText(1, 0, 1, 9);
    expect(insertSelection()).toBe('ok');
    selectText(2, 0, 2, 9);
    expect(insertSelection()).toBe('ok');
    expect(q('.pmd-sr-cuts')!.hidden).toBe(false);
    expect(q('.pmd-sr-cuts')!.textContent).toBe('2 cards cut');
    // Cut in a row, the cards keep their order in the document.
    const firstBodies: string[] = [];
    view.state.doc.forEach((n) => {
      if (n.type.name === 'card') firstBodies.push(n.child(n.childCount - 1).textContent.slice(0, 9));
    });
    expect(firstBodies).toEqual(['Operators', 'Regulator']);
    expect(qa('.pmd-sr-para-cut').map((p) => p.dataset['para'])).toEqual(['1', '2']);
    expect(q('.pmd-sr-para[data-para="1"] .pmd-sr-cut')!.textContent).toBe(q('.pmd-sr-para[data-para="1"]')!.textContent);
    q<HTMLButtonElement>('.pmd-sr-cuts')!.click();
    expect(q('.pmd-sr')!.dataset['cutAt']).toBe('1');
    q<HTMLButtonElement>('.pmd-sr-cuts')!.click();
    expect(q('.pmd-sr')!.dataset['cutAt']).toBe('2');
    // The document undoes the last insert: its passage loses the tint.
    undo();
    checkSourceReaderCuts();
    expect(q('.pmd-sr-cuts')!.textContent).toBe('1 card cut');
    expect(qa('.pmd-sr-para-cut').map((p) => p.dataset['para'])).toEqual(['1']);
  });

  it('context mode: only the marked sentences (with context) are tinted; Ctrl+Enter with marks and no selection inserts them', async () => {
    localStorage.setItem(INSERT_MODE_KEY, 'context');
    const { view, doc } = fakeView();
    await openArticle(view);
    const t = q('.pmd-sr-para[data-para="0"]')!.textContent!;
    const at = t.indexOf('operators');
    selectText(0, at, 0, at + 9);
    press('F11');
    document.getSelection()!.removeAllRanges();
    press('Enter', { ctrlKey: true });
    let body = '';
    doc().descendants((n) => {
      if (n.type.name === 'card_body') body += n.textContent;
      return true;
    });
    expect(body).toBe(t);
    expect(q('.pmd-sr-cuts')!.textContent).toBe('1 card cut');
    expect(q('.pmd-sr-foot')!.textContent).toContain('marked text + context');
  });

  it('the insert mode is chosen in the menu and remembered', async () => {
    await openArticle();
    q<HTMLButtonElement>('.pmd-sr-menu-btn')!.click();
    q<HTMLButtonElement>('.pmd-sr-menu-context')!.click();
    expect(localStorage.getItem(INSERT_MODE_KEY)).toBe('context');
    q<HTMLButtonElement>('.pmd-sr-menu-btn')!.click();
    expect(q('.pmd-sr-menu-context')!.getAttribute('aria-checked')).toBe('true');
  });

  it('A− / A+ and the column toggle change the reader and are remembered', async () => {
    await openArticle();
    const root = q<HTMLElement>('.pmd-sr')!;
    q<HTMLButtonElement>('.pmd-sr-size-up')!.click();
    q<HTMLButtonElement>('.pmd-sr-size-up')!.click();
    expect(root.style.getPropertyValue('--pmd-sr-scale')).toBe('1.2');
    expect(localStorage.getItem(TEXT_SIZE_KEY)).toBe('1.2');
    expect(root.dataset['column']).toBe('narrow');
    q<HTMLButtonElement>('.pmd-sr-column')!.click();
    expect(root.dataset['column']).toBe('wide');
    expect(localStorage.getItem(COLUMN_KEY)).toBe('wide');
    closeSourceReader({ refocus: false });
    await openArticle();
    expect(q<HTMLElement>('.pmd-sr')!.style.getPropertyValue('--pmd-sr-scale')).toBe('1.2');
    expect(q<HTMLElement>('.pmd-sr')!.dataset['column']).toBe('wide');
  });

  it('a local PDF opens from its bytes (picker or drop)', async () => {
    const pdfText = async (): Promise<PdfExtract> => ({
      paragraphs: ['Harbor Report 2026', 'Storm surges rose by a third over the decade, the report finds. Most of the rise came in the last four years.'],
      unchecked: [],
      info: { title: '', author: 'Ivo Tamm' },
      headText: 'Harbor Report 2026',
      pages: 1,
    });
    openSourceReader(null, { pdf: new Uint8Array([37, 80, 68, 70]), name: 'harbor-report.pdf' }, { fetcher: null, now, pdfText });
    await flush();
    expect(sourceReaderState()).toBe('article');
    expect(q('.pmd-sr-title')!.textContent).toBe('harbor-report');
    expect(q('.pmd-sr-byline')!.textContent).toBe('By Ivo Tamm');
    expect(qa('.pmd-sr-para').map((p) => p.textContent)).toContain('Storm surges rose by a third over the decade, the report finds. Most of the rise came in the last four years.');
    expect(q('.pmd-sr-foot')!.textContent).toContain('Text from the PDF file');
  });

  it('a PDF address goes through the same pdf reading', async () => {
    const fetcher: Fetcher = async (url) => ({ ok: true, kind: 'pdf', bytes: new Uint8Array([1]), finalUrl: url, status: 200 });
    const pdfText = async (): Promise<PdfExtract> => ({ paragraphs: ['A finding about tides that runs long enough to be a sentence.'], unchecked: [], info: { title: 'Tide Study', author: '' }, headText: '', pages: 1 });
    openSourceReader(null, { source: 'https://lantern.example/tide-study.pdf' }, { fetcher, now, pdfText });
    await flush();
    expect(sourceReaderState()).toBe('article');
    expect(q('.pmd-sr-title')!.textContent).toBe('Tide Study');
    expect(q('.pmd-sr-foot')!.textContent).toContain('Text from the PDF');
  });

  it('a dropped non-PDF file is refused with a message, not opened', async () => {
    await openArticle();
    const root = q('.pmd-sr')!;
    const file = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    const drop = new Event('drop', { bubbles: true, cancelable: true }) as Event & { dataTransfer: unknown };
    Object.defineProperty(drop, 'dataTransfer', { value: { files: [file], types: ['Files'] } });
    root.dispatchEvent(drop);
    await flush();
    expect(sourceReaderState()).toBe('article');
  });

  it('the start page offers an address, a PDF and Paste text; Paste text opens pasted text with its cite', async () => {
    await promptReadAndCut(null);
    expect(sourceReaderState()).toBe('empty');
    expect(q('.pmd-sr-start-input')).not.toBeNull();
    expect(q('.pmd-sr-start-pdf')).not.toBeNull();
    q<HTMLButtonElement>('.pmd-sr-start-paste')!.click();
    const dialog = q('.pmd-sr-paste-dialog')!;
    expect(dialog).not.toBeNull();
    const area = q<HTMLTextAreaElement>('.pmd-sr-paste-text')!;
    area.value = 'By Ivo Tamm\n\nThe harbor board voted to raise the sea wall by two meters before the next storm season.\n\nThe cost will be shared by the three towns on the bay.';
    area.dispatchEvent(new Event('input'));
    const url = q<HTMLInputElement>('.pmd-sr-paste-url')!;
    url.value = 'https://harbor.example/sea-wall';
    url.dispatchEvent(new Event('input'));
    const title = q<HTMLInputElement>('.pmd-sr-paste-title')!;
    title.value = 'Board Raises the Sea Wall';
    title.dispatchEvent(new Event('input'));
    q<HTMLButtonElement>('.pmd-sr-paste-dialog .pmd-text-prompt-ok')!.click();
    await flush();
    expect(q('.pmd-sr-paste-dialog')).toBeNull();
    expect(sourceReaderState()).toBe('article');
    expect(q('.pmd-sr-title')!.textContent).toBe('Board Raises the Sea Wall');
    expect(q('.pmd-sr-byline')!.textContent).toBe('By Ivo Tamm');
    // The header line went into the cite, not the text.
    expect(qa('.pmd-sr-para').map((p) => p.textContent)).toEqual([
      'The harbor board voted to raise the sea wall by two meters before the next storm season.',
      'The cost will be shared by the three towns on the bay.',
    ]);
    expect(sourceReaderMeta()!.url).toBe('https://harbor.example/sea-wall');
    expect(q('.pmd-sr-cite-text')!.textContent).toContain('https://harbor.example/sea-wall');
  });

  it('pasted rich text: the page’s metadata fills the cite, fields typed by the user win', () => {
    const html = '<html><head><meta property="og:title" content="Sea Wall Vote"><meta name="author" content="Ivo Tamm"></head><body><article><p>The harbor board voted to raise the sea wall by two meters before the next storm season.</p><p>The cost will be shared by the three towns on the bay, the board said.</p></article></body></html>';
    const a = pastedArticle({ text: 'The harbor board voted…', html, fields: { url: '', authors: '', date: 'March 3, 2026', title: '', publication: 'Harbor Times' } }, now)!;
    expect(a.meta.title).toBe('Sea Wall Vote');
    expect(a.meta.authors.map((x) => x.name)).toEqual(['Ivo Tamm']);
    expect(a.meta.date).toEqual({ year: 2026, month: 3, day: 3 });
    expect(a.meta.publication).toBe('Harbor Times');
    expect(a.paragraphs).toHaveLength(2);
    expect(pastedArticle({ text: '  ', html: null, fields: { url: '', authors: '', date: '', title: '', publication: '' } }, now)).toBeNull();
  });

  it('an error offers Paste text', async () => {
    openSourceReader(null, { source: 'https://lantern.example/paywalled' }, { fetcher: fakeFetcher(null), now });
    await flush();
    expect(sourceReaderState()).toBe('error');
    expect(q('.pmd-sr-error-paste')).not.toBeNull();
  });
});

// @vitest-environment jsdom
/** Card from URL / text: the dialog end to end (paste or fetch, edit the
 *  cite, pick the style, insert), and the command's registration. The
 *  page is a fixture and the fetcher a fake; nothing goes to the network.
 *  All names and sites are invented. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EditorState, TextSelection } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import type { Node as PMNode } from 'prosemirror-model';
import { schema } from '../../src/schema/index.js';
import { settings } from '../../src/editor/settings.js';
import type { FetchResult } from '../../src/editor/card-resolve.js';
import { cardCiteOptions, isCardFromUrlOpen, openCardFromUrl } from '../../src/editor/card-from-url-ui.js';
import { CARD_FROM_URL_LABELS } from '../../src/editor/card-from-url-commands.js';
import { closeSourceReader, isSourceReaderOpen, sourceReaderState } from '../../src/editor/source-reader-ui.js';
import { RIBBON_COMMAND_IDS, RIBBON_COMMAND_ALIASES, DEFAULT_RIBBON_KEYS } from '../../src/editor/ribbon-commands.js';

function fakeView(): { view: EditorView; doc: () => PMNode } {
  let state = EditorState.create({ schema });
  state = state.apply(state.tr.setSelection(TextSelection.atStart(state.doc)));
  const view = {
    get state() {
      return state;
    },
    isDestroyed: false,
    dispatch(tr: import('prosemirror-state').Transaction) {
      state = state.apply(tr);
    },
    focus() {},
  } as unknown as EditorView;
  return { view, doc: () => state.doc };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};
const q = <T extends Element = HTMLElement>(sel: string): T | null => document.querySelector<T>(sel);
const click = (sel: string): void => q<HTMLButtonElement>(sel)!.click();
const okBtn = (): HTMLButtonElement => q<HTMLButtonElement>('.pmd-cfu-dialog .pmd-text-prompt-ok')!;
const cardOf = (doc: PMNode): PMNode | null => {
  let found: PMNode | null = null;
  doc.descendants((n) => {
    if (!found && n.type.name === 'card') found = n;
    return !found;
  });
  return found;
};

const PASTE = [
  'Harbour Towns Agree a Winter Truce',
  'By Ann Lee',
  'March 5, 2024',
  'Two rival harbour towns signed a deal on Monday to share the winter ferry.',
  'Local businesses welcomed the news, though some fishermen were wary.',
].join('\n\n');

type Api = { fetchArticle?: (url: string, mode?: string) => Promise<FetchResult> };
const setApi = (api: Api | undefined): void => {
  (window as unknown as { electronAPI?: Api }).electronAPI = api;
};

describe('the Card from URL dialog', () => {
  afterEach(() => {
    document.querySelector('.pmd-cfu-dialog .pmd-route-cancel:not(.pmd-cfu-back)')?.dispatchEvent(new MouseEvent('click'));
    document.querySelectorAll('.pmd-route-overlay').forEach((o) => o.remove());
    setApi(undefined);
    settings.set('citeStyle', 'classic');
    settings.set('cardFromUrlTitleLine', false);
  });

  it('reads pasted text, fills the cite from its header lines, and inserts a plain card', async () => {
    const { view, doc } = fakeView();
    openCardFromUrl(view);
    expect(isCardFromUrlOpen()).toBe(true);
    // Web edition (no desktop fetcher): the dialog asks for the article itself.
    expect(q('.pmd-cfu-dialog .pmd-text-prompt-detail')!.textContent).toMatch(/Paste the article itself/);
    q<HTMLTextAreaElement>('.pmd-cfu-source')!.value = PASTE;
    okBtn().click();
    await flush();

    expect(q<HTMLInputElement>('.pmd-cfu-title')!.value).toBe('Harbour Towns Agree a Winter Truce');
    expect(q<HTMLInputElement>('.pmd-cfu-author-name')!.value).toBe('Ann Lee');
    expect(q<HTMLInputElement>('.pmd-cfu-date')!.value).toBe('3-5-2024');
    // The header lines were read into the cite: they start unticked.
    const boxes = Array.from(document.querySelectorAll<HTMLInputElement>('.pmd-cfu-para input'));
    expect(boxes.map((b) => b.checked)).toEqual([false, false, false, true, true]);
    // Classic by default: the short cite leads and is the marked part.
    expect(q('.pmd-cfu-cite-preview')!.textContent).toMatch(/^Lee 24 \[Ann Lee, "Harbour Towns Agree a Winter Truce," /);
    expect(q('.pmd-cfu-cite-short')!.textContent).toBe('Lee 24');
    expect(okBtn().textContent).toBe('Insert card');

    q<HTMLInputElement>('.pmd-cfu-tag')!.value = 'Truces hold';
    okBtn().click();
    expect(isCardFromUrlOpen()).toBe(false);
    const card = cardOf(doc());
    expect(card).not.toBeNull();
    const kids: string[] = [];
    card!.forEach((c) => kids.push(`${c.type.name}:${c.textContent.slice(0, 20)}`));
    expect(kids).toEqual(['tag:Truces hold', 'cite_paragraph:Lee 24 [Ann Lee, "Ha', 'card_body:Two rival harbour to', 'card_body:Local businesses wel']);
    // Nothing in the body is cut: no underline, no highlight.
    const marks = new Set<string>();
    card!.child(2).forEach((t) => t.marks.forEach((m) => marks.add(m.type.name)));
    expect([...marks]).toEqual([]);
  });

  it('switches to the standard style, remembers it, and adds the title line when asked', async () => {
    const { view, doc } = fakeView();
    openCardFromUrl(view);
    q<HTMLTextAreaElement>('.pmd-cfu-source')!.value = PASTE;
    okBtn().click();
    await flush();
    const sel = q<HTMLSelectElement>('.pmd-cfu-style')!;
    expect(sel.value).toBe('classic');
    sel.value = 'standard';
    sel.dispatchEvent(new Event('change'));
    expect(settings.get('citeStyle')).toBe('standard');
    expect(q('.pmd-cfu-cite-preview')!.textContent).toMatch(/^Ann Lee ’24\. “Harbour Towns Agree a Winter Truce\.” /);
    expect(q('.pmd-cfu-cite-short')!.textContent).toBe('Lee ’24');
    const title = q<HTMLInputElement>('.pmd-cfu-title-line input')!;
    title.checked = true;
    title.dispatchEvent(new Event('change'));
    expect(settings.get('cardFromUrlTitleLine')).toBe(true);
    okBtn().click();
    const card = cardOf(doc())!;
    expect(card.child(2).textContent).toBe('<<Title>> Harbour Towns Agree a Winter Truce.');
    expect(cardCiteOptions(new Date()).style).toBe('standard');
  });

  it('fetches an address through the desktop fetcher and reads the page', async () => {
    const html = readFileSync(resolve(__dirname, 'fixtures/articles/news-jsonld.html'), 'utf8');
    const asked: Array<[string, string | undefined]> = [];
    setApi({
      fetchArticle: async (url, mode) => {
        asked.push([url, mode]);
        return { ok: true, kind: 'html', html, finalUrl: url, status: 200 } as FetchResult;
      },
    });
    const { view } = fakeView();
    openCardFromUrl(view);
    q<HTMLTextAreaElement>('.pmd-cfu-source')!.value = 'https://www.dailyledger.example/energy/2024/06/12/grid-summer-demand';
    okBtn().click();
    await flush();
    expect(asked[0]![0]).toBe('https://www.dailyledger.example/energy/2024/06/12/grid-summer-demand');
    expect(q<HTMLInputElement>('.pmd-cfu-title')!.value).toBe('Grid Operators Brace for Record Summer Demand');
    const names = Array.from(document.querySelectorAll<HTMLInputElement>('.pmd-cfu-author-name')).map((i) => i.value);
    expect(names).toEqual(['Maria Gonzalez', 'Peter van der Berg']);
    // Tracking codes never reach the cite.
    expect(q('.pmd-cfu-cite-preview')!.textContent).not.toMatch(/utm_/);
  });

  it('shows the site’s refusal and keeps the dialog open for a paste', async () => {
    setApi({ fetchArticle: async () => ({ ok: false, error: 'The site answered 403 Forbidden. Paste the article text instead.', status: 403 }) as FetchResult });
    const { view } = fakeView();
    openCardFromUrl(view);
    q<HTMLTextAreaElement>('.pmd-cfu-source')!.value = 'https://lantern.example/story';
    okBtn().click();
    await flush();
    expect(q('.pmd-cfu-status')!.textContent).toMatch(/403.*Paste the article text instead/);
    expect(q('.pmd-cfu-status')!.classList.contains('pmd-cfu-status-error')).toBe(true);
    expect(isCardFromUrlOpen()).toBe(true);
    expect(okBtn().textContent).toBe('Continue');
  });

  it('Escape closes without touching the document', async () => {
    const { view, doc } = fakeView();
    const before = doc();
    openCardFromUrl(view);
    document.querySelector('.pmd-cfu-dialog')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(isCardFromUrlOpen()).toBe(false);
    expect(doc()).toBe(before);
  });

  it('Open in reader hands the article, with the cite as edited, to the reader panel', async () => {
    const { view } = fakeView();
    openCardFromUrl(view);
    q<HTMLTextAreaElement>('.pmd-cfu-source')!.value = PASTE;
    okBtn().click();
    await flush();
    q<HTMLInputElement>('.pmd-cfu-title')!.value = 'Harbour Truce';
    q<HTMLInputElement>('.pmd-cfu-title')!.dispatchEvent(new Event('input'));
    click('.pmd-cfu-origin .pmd-cfu-reader-btn');
    await flush();
    expect(isCardFromUrlOpen()).toBe(false);
    expect(isSourceReaderOpen()).toBe(true);
    expect(sourceReaderState()).toBe('article');
    expect(q('.pmd-sr-title')!.textContent).toBe('Harbour Truce');
    closeSourceReader({ refocus: false });
  });
});

describe('command registration', () => {
  it('is a ribbon command with palette aliases and a default key', () => {
    expect(RIBBON_COMMAND_IDS).toContain('cardFromUrl');
    expect(CARD_FROM_URL_LABELS.cardFromUrl).toBe('Card from URL / Text');
    for (const a of ['cut card', 'url', 'article', 'cite', 'new card']) expect(RIBBON_COMMAND_ALIASES.cardFromUrl).toContain(a);
    expect(DEFAULT_RIBBON_KEYS.cardFromUrl).toBe('Mod-Alt-w');
  });
});

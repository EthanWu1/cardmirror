// @vitest-environment jsdom
/**
 * Home screen polish: preview cards for the latest files (pinned first,
 * skeleton until the picture lands, cached per file version, quiet when a
 * file is missing, arrow keys together with the box and the list), the
 * pinned files set apart by a rule, first run says how to start, and the
 * entrance plays on the first showing only.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { homeScreen, type HomeScreenCallbacks } from '../../src/editor/home-screen.js';
import type { FileStamp, PreviewSource } from '../../src/editor/home-preview.js';
import type { FilePreview } from '../../src/editor/home-thumbnail.js';

function seed(): void {
  const now = Date.now();
  localStorage.setItem(
    'pmd-recent-files',
    JSON.stringify([
      { handle: 'C:\\Cases\\Aff\\1AC.docx', filename: '1AC.docx', format: 'docx', lastOpenedAt: now - 60e3 },
      { handle: 'C:\\Cases\\Neg\\States CP.cmir', filename: 'States CP.cmir', format: 'cmir', lastOpenedAt: now - 120e3, pinned: true },
      { handle: 'C:\\Flows\\R3.cmflow', filename: 'R3.cmflow', format: 'cmflow', lastOpenedAt: now - 180e3 },
    ]),
  );
}

/** More files than the shelf holds, one of them opened in a browser (no path). */
function seedMany(): void {
  const now = Date.now();
  localStorage.setItem(
    'pmd-recent-files',
    JSON.stringify([
      { handle: 'C:\\A\\One.docx', filename: 'One.docx', format: 'docx', lastOpenedAt: now - 1e3 },
      { handle: null, filename: 'Web.docx', format: 'docx', lastOpenedAt: now - 2e3 },
      { handle: 'C:\\A\\Two.cmir', filename: 'Two.cmir', format: 'cmir', lastOpenedAt: now - 3e3 },
      { handle: 'C:\\A\\Three.docx', filename: 'Three.docx', format: 'docx', lastOpenedAt: now - 4e3 },
      { handle: 'C:\\A\\Four.docx', filename: 'Four.docx', format: 'docx', lastOpenedAt: now - 5e3 },
      { handle: 'C:\\A\\Pinned.docx', filename: 'Pinned.docx', format: 'docx', lastOpenedAt: now - 6e3, pinned: true },
    ]),
  );
}

function callbacks(extra: Partial<HomeScreenCallbacks> = {}): HomeScreenCallbacks {
  return {
    newDoc: vi.fn(),
    newSpeechDoc: vi.fn(),
    newFlow: vi.fn(),
    open: vi.fn(),
    openRecent: vi.fn(),
    manageQuickCards: vi.fn(),
    ...extra,
  };
}

const rowNamed = (name: string): HTMLButtonElement =>
  [...document.querySelectorAll<HTMLButtonElement>('.pmd-home-recent')].find(
    (b) => b.querySelector('.pmd-home-recent-name')!.textContent === name,
  )!;

const cards = (): HTMLButtonElement[] => [...document.querySelectorAll<HTMLButtonElement>('.pmd-home-card')];
const cardNamed = (name: string): HTMLButtonElement =>
  cards().find((c) => c.querySelector('.pmd-home-card-name')!.textContent === name)!;
const thumbOf = (name: string): HTMLElement => cardNamed(name).querySelector<HTMLElement>('.pmd-home-thumb')!;

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
};

const DOC: FilePreview = {
  kind: 'doc',
  blocks: [
    { kind: 'pocket', runs: [{ text: '1AC' }] },
    { kind: 'tag', runs: [{ text: 'Warming is real' }] },
    { kind: 'cite', runs: [{ text: 'Smith 24', cite: true }, { text: ' — Nature' }] },
    { kind: 'body', runs: [{ text: 'It is ' }, { text: 'very hot', u: true, hl: 'yellow' }] },
  ],
};
const FLOW: FilePreview = {
  kind: 'flow',
  title: 'Aff',
  side: 'aff',
  columns: [
    { label: '1AC', entries: ['Adv 1', 'Plan'] },
    { label: '1NC', entries: ['T'] },
  ],
};

describe('home screen — preview cards', () => {
  let stamps: Map<string, FileStamp | null>;
  let stat: ReturnType<typeof vi.fn>;
  let load: ReturnType<typeof vi.fn>;
  let openRecent: ReturnType<typeof vi.fn>;

  const mount = (extra: Partial<HomeScreenCallbacks> = {}): void => {
    document.body.innerHTML = '';
    const source: PreviewSource = { stat: stat as PreviewSource['stat'], load: load as PreviewSource['load'] };
    homeScreen.mount(document.body, callbacks({ previewSource: source, openRecent: openRecent as HomeScreenCallbacks['openRecent'], ...extra }));
    homeScreen.show();
  };

  beforeEach(() => {
    localStorage.clear();
    seed();
    stamps = new Map();
    stat = vi.fn(async (path: string) => (stamps.has(path) ? stamps.get(path)! : { mtimeMs: 1, size: 10 }));
    load = vi.fn(async (path: string) => (path.endsWith('.cmflow') ? FLOW : DOC));
    openRecent = vi.fn();
  });

  afterEach(() => homeScreen.hide());

  it('shows a card per reopenable recent file, pinned first, at most four', () => {
    localStorage.clear();
    seedMany();
    mount();
    expect(cards().map((c) => c.querySelector('.pmd-home-card-name')!.textContent)).toEqual([
      'Pinned',
      'One',
      'Two',
      'Three',
    ]);
    const pinned = cardNamed('Pinned');
    expect(pinned.querySelector('.pmd-home-card-pin')).not.toBeNull();
    expect(pinned.querySelector('.pmd-home-recent-format')!.textContent).toBe('DOCX');
    expect(pinned.getAttribute('aria-label')).toMatch(/^Pinned, Word document, opened .+, pinned$/);
    // The cards sit between the actions and the list.
    const column = document.querySelector('.pmd-home-column')!;
    const order = [...column.children].map((el) => el.className.split(' ')[0]);
    expect(order.indexOf('pmd-home-shelf')).toBe(order.indexOf('pmd-home-actions') + 1);
  });

  it('shows a skeleton, then the miniature page in its debate styles, with one fade', async () => {
    mount();
    expect(thumbOf('1AC').classList.contains('pmd-home-thumb-loading')).toBe(true);
    await flush();
    const thumb = thumbOf('1AC');
    expect(thumb.classList.contains('pmd-home-thumb-loading')).toBe(false);
    expect(thumb.classList.contains('pmd-home-thumb-doc')).toBe(true);
    expect(thumb.classList.contains('pmd-home-thumb-in')).toBe(true);
    const kinds = [...thumb.querySelectorAll('.pmd-home-tb')].map((b) => b.className.replace('pmd-home-tb pmd-home-tb-', ''));
    expect(kinds).toEqual(['pocket', 'tag', 'cite', 'body']);
    expect(thumb.querySelector('.pmd-home-tr-cite')!.textContent).toBe('Smith 24');
    const hl = thumb.querySelector<HTMLElement>('.pmd-highlight')!;
    expect(hl.textContent).toBe('very hot');
    expect(hl.dataset.highlight).toBe('yellow');
    expect(hl.classList.contains('pmd-home-tr-u')).toBe(true);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('a flow gets a mini grid of its first columns', async () => {
    mount();
    await flush();
    const thumb = thumbOf('R3');
    expect(thumb.classList.contains('pmd-home-thumb-flow')).toBe(true);
    expect([...thumb.querySelectorAll('.pmd-home-tf-head')].map((h) => h.textContent)).toEqual(['1AC', '1NC']);
    expect([...thumb.querySelectorAll('.pmd-home-tf-cell')].map((h) => h.textContent)).toEqual(['Adv 1', 'Plan', 'T']);
  });

  it('a missing or unreadable file gets a quiet placeholder and is not read', async () => {
    stamps.set('C:\\Cases\\Aff\\1AC.docx', null);
    load.mockImplementation(async (path: string) => (path.endsWith('.cmir') ? { kind: 'none' } : DOC));
    mount();
    await flush();
    expect(thumbOf('1AC').classList.contains('pmd-home-thumb-empty')).toBe(true);
    expect(thumbOf('1AC').querySelector('.pmd-home-thumb-icon')).not.toBeNull();
    expect(thumbOf('States CP').classList.contains('pmd-home-thumb-empty')).toBe(true);
    expect(load.mock.calls.map((c) => c[0])).not.toContain('C:\\Cases\\Aff\\1AC.docx');
  });

  it('showing again paints at once from the cache and reads only a changed file', async () => {
    mount();
    await flush();
    expect(load).toHaveBeenCalledTimes(3);
    homeScreen.hide();
    stamps.set('C:\\Flows\\R3.cmflow', { mtimeMs: 2, size: 10 });
    homeScreen.show();
    // No skeleton: the last picture is drawn right away, without a fade.
    expect(thumbOf('1AC').classList.contains('pmd-home-thumb-doc')).toBe(true);
    expect(thumbOf('1AC').classList.contains('pmd-home-thumb-in')).toBe(false);
    await flush();
    expect(load).toHaveBeenCalledTimes(4);
    expect(load.mock.calls[3]![0]).toBe('C:\\Flows\\R3.cmflow');
    expect(thumbOf('1AC').classList.contains('pmd-home-thumb-in')).toBe(false);
  });

  it('hiding home aborts a read in flight and drops its late answer', async () => {
    let release: (p: FilePreview) => void = () => {};
    load.mockImplementation((_path: string, _stamp: FileStamp, signal: AbortSignal) => {
      const p = new Promise<FilePreview>((r) => (release = r));
      (load as unknown as { lastSignal: AbortSignal }).lastSignal = signal;
      return p;
    });
    mount();
    await flush();
    const signal = (load as unknown as { lastSignal: AbortSignal }).lastSignal;
    homeScreen.hide();
    expect(signal.aborted).toBe(true);
    release(DOC);
    await flush();
    expect(document.querySelectorAll('.pmd-home-thumb-doc')).toHaveLength(0);
  });

  it('clicking a card (Enter on the button) opens the file', () => {
    mount();
    cardNamed('1AC').click();
    expect(openRecent).toHaveBeenCalledTimes(1);
    expect(openRecent.mock.calls[0]![0].handle).toBe('C:\\Cases\\Aff\\1AC.docx');
  });

  it('the arrow keys move between the box, the cards and the list', () => {
    mount();
    const input = document.querySelector<HTMLInputElement>('.pmd-home-file-search-input')!;
    const key = (el: Element, k: string): void => {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
    };
    input.focus();
    key(input, 'ArrowDown');
    expect(document.activeElement).toBe(cardNamed('States CP'));
    key(document.activeElement!, 'ArrowLeft'); // first card: stays
    expect(document.activeElement).toBe(cardNamed('States CP'));
    key(document.activeElement!, 'ArrowRight');
    expect(document.activeElement).toBe(cardNamed('1AC'));
    key(document.activeElement!, 'End');
    expect(document.activeElement).toBe(cardNamed('R3'));
    key(document.activeElement!, 'ArrowLeft');
    expect(document.activeElement).toBe(cardNamed('1AC'));
    key(document.activeElement!, 'ArrowDown');
    expect(document.activeElement).toBe(rowNamed('States CP'));
    key(document.activeElement!, 'ArrowDown');
    expect(document.activeElement).toBe(rowNamed('1AC'));
    key(document.activeElement!, 'ArrowUp');
    key(document.activeElement!, 'ArrowUp'); // first row: back to the card last used
    expect(document.activeElement).toBe(cardNamed('1AC'));
    key(document.activeElement!, 'ArrowUp');
    expect(document.activeElement).toBe(input);
  });

  it('focus stays on the shelf when the cards are rebuilt under it', async () => {
    mount();
    const { removeRecent, setRecentPinned } = await import('../../src/editor/recents-store.js');
    cardNamed('R3').focus();
    setRecentPinned('C:\\Flows\\R3.cmflow', true); // moves the card: same file keeps focus
    expect(document.activeElement).toBe(cardNamed('R3'));
    removeRecent('C:\\Flows\\R3.cmflow'); // the file is gone: another card takes focus
    expect(document.activeElement!.classList.contains('pmd-home-card')).toBe(true);
  });

  it('the cards step aside while searching', () => {
    mount();
    const shelf = document.querySelector<HTMLElement>('.pmd-home-shelf')!;
    const input = document.querySelector<HTMLInputElement>('.pmd-home-file-search-input')!;
    input.value = '1ac';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(shelf.classList.contains('pmd-home-shelf-off')).toBe(true);
    input.focus();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    expect(document.activeElement!.classList.contains('pmd-home-search-result')).toBe(true);
  });

  it('without a way to read files the cards show plain placeholders, no skeletons', () => {
    document.body.innerHTML = '';
    homeScreen.mount(document.body, callbacks());
    homeScreen.show();
    expect(cards()).toHaveLength(3);
    expect(document.querySelectorAll('.pmd-home-thumb-loading')).toHaveLength(0);
    expect(document.querySelectorAll('.pmd-home-thumb-empty')).toHaveLength(3);
  });

  it('no cards on first run or when no recent file has a path', () => {
    localStorage.clear();
    mount();
    expect(document.querySelector<HTMLElement>('.pmd-home-shelf')!.hidden).toBe(true);
  });
});

describe('home screen — list, first run, entrance', () => {
  afterEach(() => homeScreen.hide());

  it('sets the pinned files apart with one rule', () => {
    localStorage.clear();
    seed();
    document.body.innerHTML = '';
    homeScreen.mount(document.body, callbacks());
    homeScreen.show();
    const list = document.querySelector('.pmd-home-recents')!;
    const kids = [...list.children].map((el) =>
      el.classList.contains('pmd-home-recents-rule') ? '|' : el.querySelector('.pmd-home-recent-name')!.textContent,
    );
    expect(kids).toEqual(['States CP', '|', '1AC', 'R3']);
  });

  it('first run says how to start, with the keys', () => {
    localStorage.clear();
    document.body.innerHTML = '';
    homeScreen.mount(document.body, callbacks());
    homeScreen.show();
    expect(document.querySelector('.pmd-home-recents-empty-title')!.textContent).toBe('No recent files yet');
    const keys = [...document.querySelectorAll('.pmd-home-recents-empty .pmd-home-keycap')].map((k) => k.textContent);
    expect(keys).toEqual(['2', '1']);
  });

  it('the entrance plays on the first showing only', () => {
    localStorage.clear();
    document.body.innerHTML = '';
    homeScreen.mount(document.body, callbacks());
    const column = document.querySelector('.pmd-home-column')!;
    homeScreen.show();
    expect(column.classList.contains('pmd-home-enter')).toBe(true);
    column.dispatchEvent(new Event('animationend'));
    expect(column.classList.contains('pmd-home-enter')).toBe(false);
    homeScreen.hide();
    homeScreen.show();
    expect(column.classList.contains('pmd-home-enter')).toBe(false);
  });

  it('the primary action is New document', () => {
    localStorage.clear();
    document.body.innerHTML = '';
    homeScreen.mount(document.body, callbacks());
    homeScreen.show();
    const primary = document.querySelectorAll('.pmd-home-action-primary');
    expect(primary).toHaveLength(1);
    expect(primary[0]!.querySelector('.pmd-home-action-title')!.textContent).toBe('New document');
  });
});

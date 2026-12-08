// @vitest-environment jsdom
/**
 * Home screen start page (simple home): the three start actions run the
 * same runners as keys 2 / 4 / 1, the one Recent list shows name, folder
 * and time with pinned files first (flows included), the pin toggle and
 * "Clear unpinned" go through the recents store, and the search box
 * filters recents plus folder files and takes Enter / Down / Esc.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { homeScreen, type HomeScreenCallbacks } from '../../src/editor/home-screen.js';
import { listRecents } from '../../src/editor/recents-store.js';

const KEY = 'pmd-recent-files';

function seed(): void {
  const now = Date.now();
  localStorage.setItem(
    KEY,
    JSON.stringify([
      { handle: 'C:\\Cases\\Aff\\1AC.docx', filename: '1AC.docx', format: 'docx', lastOpenedAt: now - 5 * 60e3 },
      { handle: 'C:\\Cases\\Neg\\States CP.cmir', filename: 'States CP.cmir', format: 'cmir', lastOpenedAt: now - 3 * 3600e3, pinned: true },
      { handle: '/Users/d/Flows/R3.cmflow', filename: 'R3.cmflow', format: 'cmflow', lastOpenedAt: now - 2 * 86400e3 },
      { handle: null, filename: 'Web.docx', format: 'docx', lastOpenedAt: now - 60e3 },
    ]),
  );
}

function makeCallbacks(extra: Partial<HomeScreenCallbacks> = {}) {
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

const names = (root: ParentNode): string[] =>
  [...root.querySelectorAll('.pmd-home-recent-name')].map((el) => el.textContent ?? '');

describe('home screen — start row and recents', () => {
  let cb: ReturnType<typeof makeCallbacks>;

  beforeEach(() => {
    localStorage.clear();
    seed();
    document.body.innerHTML = '';
    cb = makeCallbacks();
    homeScreen.mount(document.body, cb);
    homeScreen.show();
  });

  afterEach(() => homeScreen.hide());

  it('the three start actions run New document, New flow and Open', () => {
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('.pmd-home-actions .pmd-home-action')];
    expect(buttons.map((b) => b.querySelector('.pmd-home-action-title')!.textContent)).toEqual([
      'New document',
      'New flow',
      'Open…',
    ]);
    buttons[0]!.click();
    buttons[1]!.click();
    buttons[2]!.click();
    expect(cb.newDoc).toHaveBeenCalledTimes(1);
    expect(cb.newFlow).toHaveBeenCalledTimes(1);
    expect(cb.open).toHaveBeenCalledTimes(1);
  });

  it('lists files pinned first, with folder and relative time; flows in the same list', () => {
    const recents = document.querySelector('.pmd-home-recents')!;
    expect(names(recents)).toEqual(['States CP', '1AC', 'R3', 'Web']);
    const first = recents.querySelector('.pmd-home-recent-row')!;
    expect(first.classList.contains('pmd-home-recent-pinned')).toBe(true);
    expect(first.querySelector('.pmd-home-recent-path')!.textContent).toContain('C:\\Cases\\Neg');
    expect(first.querySelector('.pmd-home-recent-path')!.textContent).not.toContain('States CP');
    expect(first.querySelector('.pmd-home-recent-when')!.textContent).toBe('3h ago');
    // A flow is told apart by its badge.
    const rows = [...recents.querySelectorAll('.pmd-home-recent-row')];
    expect(rows[2]!.querySelector('.pmd-home-recent-format')!.textContent).toBe('FLOW');
    expect(document.querySelectorAll('.pmd-home-recents')).toHaveLength(1);
  });

  it('a browser-only entry is shown dimmed, with no pin', () => {
    const rows = [...document.querySelectorAll('.pmd-home-recents .pmd-home-recent-row')];
    const web = rows[3]!;
    expect(web.querySelector<HTMLButtonElement>('.pmd-home-recent')!.disabled).toBe(true);
    expect(web.querySelector('.pmd-home-recent-pin')).toBeNull();
  });

  it('clicking a row reopens it', () => {
    document.querySelector<HTMLButtonElement>('.pmd-home-recent')!.click();
    expect(cb.openRecent).toHaveBeenCalledWith(expect.objectContaining({ filename: 'States CP.cmir' }));
  });

  it('the pin toggle pins and unpins through the store and re-sorts', () => {
    const pinOf = (name: string): HTMLButtonElement =>
      [...document.querySelectorAll('.pmd-home-recent-row')]
        .find((r) => r.querySelector('.pmd-home-recent-name')!.textContent === name)!
        .querySelector<HTMLButtonElement>('.pmd-home-recent-pin')!;
    expect(pinOf('1AC').getAttribute('aria-pressed')).toBe('false');
    pinOf('1AC').click();
    expect(listRecents().find((r) => r.filename === '1AC.docx')!.pinned).toBe(true);
    // Both pinned now: store order (newest first) among the pinned.
    expect(names(document.querySelector('.pmd-home-recents')!)).toEqual(['1AC', 'States CP', 'R3', 'Web']);
    pinOf('States CP').click();
    expect(listRecents().find((r) => r.filename === 'States CP.cmir')!.pinned).toBeUndefined();
  });

  it('"Clear unpinned" keeps pinned files', () => {
    const clear = document.querySelector<HTMLButtonElement>('.pmd-home-recents-clear:not([title^="Forget"])')!;
    expect(clear.textContent).toBe('Clear unpinned');
    clear.click();
    expect(listRecents().map((r) => r.filename)).toEqual(['States CP.cmir']);
    expect(names(document.querySelector('.pmd-home-recents')!)).toEqual(['States CP']);
    // Nothing left to clear: the button hides.
    expect(clear.hidden).toBe(true);
  });

  it('an empty list says what will appear there', () => {
    localStorage.clear();
    homeScreen.hide();
    homeScreen.show();
    expect(document.querySelector('.pmd-home-recents-empty')!.textContent).toContain('open or save');
  });
});

describe('home screen — search keyboard', () => {
  afterEach(() => homeScreen.hide());

  it('Enter opens the best match, Down steps into the list, Esc clears', async () => {
    localStorage.clear();
    document.body.innerHTML = '';
    const openFilePath = vi.fn();
    homeScreen.mount(
      document.body,
      makeCallbacks({
        openFilePath,
        searchFiles: vi.fn(async () => [
          { path: 'C:\\c\\A.cmir', relPath: 'A.cmir', mtimeMs: 2 },
          { path: 'C:\\c\\B.cmir', relPath: 'B.cmir', mtimeMs: 1 },
        ]),
      }),
    );
    homeScreen.show();
    const input = document.querySelector<HTMLInputElement>('.pmd-home-file-search-input')!;
    input.value = 'x';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 0));

    input.focus();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    const rows = document.querySelectorAll<HTMLButtonElement>('.pmd-home-search-result');
    expect(document.activeElement).toBe(rows[0]);
    rows[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(rows[1]);

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(openFilePath).toHaveBeenCalledWith('C:\\c\\A.cmir', 'A.cmir');

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(input.value).toBe('');
    expect(document.querySelectorAll('.pmd-home-search-result')).toHaveLength(0);
  });
});

describe('home screen — search Enter waits for its own results', () => {
  afterEach(() => homeScreen.hide());

  it('does not open the previous query\'s top hit', async () => {
    localStorage.clear();
    document.body.innerHTML = '';
    const openFilePath = vi.fn();
    let release: (rows: unknown[]) => void = () => {};
    const searchFiles = vi
      .fn()
      .mockResolvedValueOnce([{ path: '/c/Aff.cmir', relPath: 'Aff.cmir', mtimeMs: 1 }])
      .mockImplementationOnce(() => new Promise((r) => (release = r)));
    homeScreen.mount(document.body, makeCallbacks({ openFilePath, searchFiles }));
    homeScreen.show();
    const input = document.querySelector<HTMLInputElement>('.pmd-home-file-search-input')!;
    input.value = 'aff';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 0));
    input.value = 'neg';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(openFilePath).not.toHaveBeenCalled();
    release([{ path: '/c/Neg.cmir', relPath: 'Neg.cmir', mtimeMs: 1 }]);
    await new Promise((r) => setTimeout(r, 0));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(openFilePath).toHaveBeenCalledWith('/c/Neg.cmir', 'Neg.cmir');
  });
});

describe('home screen — one box for recents and folder files', () => {
  afterEach(() => homeScreen.hide());

  const type = (input: HTMLInputElement, value: string): void => {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };

  it('lists matching recents first, at once, and Enter opens the top one before the folder reply', async () => {
    localStorage.clear();
    seed();
    document.body.innerHTML = '';
    const openFilePath = vi.fn();
    let release: (rows: unknown[]) => void = () => {};
    const searchFiles = vi.fn(() => new Promise((r) => (release = r)));
    const cb = makeCallbacks({ openFilePath, searchFiles: searchFiles as HomeScreenCallbacks['searchFiles'] });
    homeScreen.mount(document.body, cb);
    homeScreen.show();
    const input = document.querySelector<HTMLInputElement>('.pmd-home-file-search-input')!;
    type(input, 'states');
    // Recent is replaced by the matches while the box holds a query.
    expect(document.querySelector<HTMLElement>('.pmd-home-recents-section')!.hidden).toBe(true);
    const rows = () => [...document.querySelectorAll<HTMLButtonElement>('.pmd-home-search-result')];
    expect(rows().map((r) => r.querySelector('.pmd-home-search-name')!.textContent)).toEqual(['States CP']);
    expect(rows()[0]!.classList.contains('pmd-home-search-top')).toBe(true);

    // The folder reply adds files, skipping the one already listed as recent.
    release([
      { path: 'C:\\Cases\\Neg\\States CP.cmir', relPath: 'Neg\\States CP.cmir', mtimeMs: 2 },
      { path: 'C:\\Cases\\Neg\\States CP 2.cmir', relPath: 'Neg\\States CP 2.cmir', mtimeMs: 1 },
    ]);
    await new Promise((r) => setTimeout(r, 0));
    expect(rows().map((r) => r.querySelector('.pmd-home-search-name')!.textContent)).toEqual([
      'States CP',
      'States CP 2',
    ]);

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(cb.openRecent).toHaveBeenCalledWith(expect.objectContaining({ filename: 'States CP.cmir' }));
    expect(openFilePath).not.toHaveBeenCalled();

    // Clearing the box brings Recent back.
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(document.querySelector<HTMLElement>('.pmd-home-recents-section')!.hidden).toBe(false);
  });

  it('filters recent files on a host without folder search (the web edition)', () => {
    localStorage.clear();
    seed();
    document.body.innerHTML = '';
    homeScreen.mount(document.body, makeCallbacks());
    homeScreen.show();
    const input = document.querySelector<HTMLInputElement>('.pmd-home-file-search-input')!;
    expect(document.querySelector<HTMLElement>('.pmd-home-search-section')!.hidden).toBe(false);
    expect(input.placeholder).toBe('Search recent files…');
    type(input, 'r3');
    expect([...document.querySelectorAll('.pmd-home-search-name')].map((e) => e.textContent)).toEqual(['R3']);
    type(input, 'zzz');
    expect(document.querySelector('.pmd-home-search-status')!.textContent).toBe('No matches.');
  });

  it('Down from the empty box steps through the cards into Recent, and Up comes back the same way', () => {
    localStorage.clear();
    seed();
    document.body.innerHTML = '';
    homeScreen.mount(document.body, makeCallbacks());
    homeScreen.show();
    const input = document.querySelector<HTMLInputElement>('.pmd-home-file-search-input')!;
    const down = (el: Element): void => {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    };
    const up = (el: Element): void => {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
    };
    input.focus();
    down(input);
    const firstCard = document.querySelector<HTMLButtonElement>('.pmd-home-card')!;
    expect(document.activeElement).toBe(firstCard);
    down(firstCard);
    const rows = [...document.querySelectorAll<HTMLButtonElement>('.pmd-home-recent:not(:disabled)')];
    expect(document.activeElement).toBe(rows[0]);
    down(rows[0]!);
    expect(document.activeElement).toBe(rows[1]);
    up(rows[1]!);
    up(rows[0]!);
    expect(document.activeElement).toBe(firstCard);
    up(firstCard);
    expect(document.activeElement).toBe(input);
  });

  it('typing a letter anywhere on home moves focus to the box; digits stay shortcuts', () => {
    localStorage.clear();
    document.body.innerHTML = '';
    const cb = makeCallbacks();
    homeScreen.mount(document.body, cb);
    homeScreen.show();
    const input = document.querySelector<HTMLInputElement>('.pmd-home-file-search-input')!;
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true, cancelable: true }));
    expect(cb.newDoc).toHaveBeenCalledTimes(1);
    expect(document.activeElement).not.toBe(input);
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(input);
  });
});

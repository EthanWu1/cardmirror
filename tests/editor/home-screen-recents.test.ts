// @vitest-environment jsdom
/**
 * Home screen start page (2026-12 redesign): the Start row runs the same
 * actions as sidebar keys 2 / 4 / 1, Recent lists name · folder · when
 * with pinned files first, the pin toggle and "Clear unpinned" go
 * through the recents store, and the search box takes Enter / Down / Esc.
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

  it('the Start tiles run New document, New flow and Open', () => {
    const tiles = [...document.querySelectorAll<HTMLButtonElement>('.pmd-home-start-tile')];
    expect(tiles.map((t) => t.textContent)).toEqual(['Blank document', 'Blank flow', 'Open a file…']);
    tiles[0]!.click();
    tiles[1]!.click();
    tiles[2]!.click();
    expect(cb.newDoc).toHaveBeenCalledTimes(1);
    expect(cb.newFlow).toHaveBeenCalledTimes(1);
    expect(cb.open).toHaveBeenCalledTimes(1);
  });

  it('lists documents pinned first, with folder and relative time; flows apart', () => {
    const recents = document.querySelector('.pmd-home-recents:not(.pmd-home-flows)')!;
    expect(names(recents)).toEqual(['States CP', '1AC', 'Web']);
    const first = recents.querySelector('.pmd-home-recent-row')!;
    expect(first.classList.contains('pmd-home-recent-pinned')).toBe(true);
    expect(first.querySelector('.pmd-home-recent-path')!.textContent).toContain('C:\\Cases\\Neg');
    expect(first.querySelector('.pmd-home-recent-path')!.textContent).not.toContain('States CP');
    expect(first.querySelector('.pmd-home-recent-when')!.textContent).toBe('3h ago');
    expect(names(document.querySelector('.pmd-home-flows')!)).toEqual(['R3']);
  });

  it('a browser-only entry is shown dimmed, with no pin', () => {
    const rows = [...document.querySelectorAll('.pmd-home-recents:not(.pmd-home-flows) .pmd-home-recent-row')];
    const web = rows[2]!;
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
    expect(names(document.querySelector('.pmd-home-recents:not(.pmd-home-flows)')!)).toEqual(['1AC', 'States CP', 'Web']);
    pinOf('States CP').click();
    expect(listRecents().find((r) => r.filename === 'States CP.cmir')!.pinned).toBeUndefined();
  });

  it('"Clear unpinned" keeps pinned files', () => {
    const clear = document.querySelector<HTMLButtonElement>('.pmd-home-recents-clear:not([title^="Forget"])')!;
    expect(clear.textContent).toBe('Clear unpinned');
    clear.click();
    expect(listRecents().map((r) => r.filename)).toEqual(['States CP.cmir']);
    expect(names(document.querySelector('.pmd-home-recents:not(.pmd-home-flows)')!)).toEqual(['States CP']);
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

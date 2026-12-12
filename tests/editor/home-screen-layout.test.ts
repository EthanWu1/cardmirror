// @vitest-environment jsdom
/**
 * Home screen layout (direction A, "side list"): the side list with every
 * action and its key, the white sheet with the heading, the search box and
 * the "New" tiles, the Recent / Pinned / Co-editing tabs, the arrow keys
 * between the box, the tabs and the rows, the pinned files set apart by a
 * rule, first run says how to start, and the entrance plays once.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { homeScreen, type HomeScreenCallbacks } from '../../src/editor/home-screen.js';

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

function mount(extra: Partial<HomeScreenCallbacks> = {}): void {
  document.body.innerHTML = '';
  homeScreen.mount(document.body, callbacks(extra));
  homeScreen.show();
}

const rowNamed = (name: string): HTMLButtonElement =>
  [...document.querySelectorAll<HTMLButtonElement>('.pmd-home-recent')].find(
    (b) => b.querySelector('.pmd-home-recent-name')!.textContent === name,
  )!;
const rowNames = (): string[] =>
  [...document.querySelectorAll('.pmd-home-recents .pmd-home-recent-name')].map((el) => el.textContent ?? '');
const tab = (id: string): HTMLButtonElement => document.querySelector<HTMLButtonElement>(`.pmd-home-tab[data-tab="${id}"]`)!;
const key = (el: Element, k: string): void => {
  el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
};

describe('home screen — side list and sheet', () => {
  afterEach(() => homeScreen.hide());

  it('the side list holds Home and every action with its key, in key order', () => {
    localStorage.clear();
    mount({ bulkConvert: vi.fn(), openSettings: vi.fn() });
    const items = [...document.querySelectorAll('.pmd-home-side .pmd-home-side-item')].map((el) => [
      el.querySelector('.pmd-home-side-label')!.textContent,
      el.querySelector('.pmd-home-side-key')?.textContent ?? '',
    ]);
    expect(items).toEqual([
      ['Home', ''],
      ['New document', '1'],
      ['New flow', '2'],
      ['Open…', '3'],
      ['Quick cards', '4'],
      ['Convert files', '5'],
      ['Settings', '6'],
    ]);
    expect(document.querySelector('.pmd-home-side-current')!.getAttribute('aria-current')).toBe('page');
    // Update button and the version sit at the foot.
    expect(document.querySelector('.pmd-home-side-foot .pmd-home-update')).not.toBeNull();
    expect(document.querySelector('.pmd-home-side-foot .pmd-home-version')!.textContent).toMatch(/^v/);
  });

  it('side-list items run their actions', () => {
    localStorage.clear();
    const newFlow = vi.fn();
    const manageQuickCards = vi.fn();
    mount({ newFlow, manageQuickCards });
    const item = (label: string): HTMLButtonElement =>
      [...document.querySelectorAll<HTMLButtonElement>('.pmd-home-side-item')].find(
        (b) => b.querySelector('.pmd-home-side-label')!.textContent === label,
      )!;
    item('New flow').click();
    item('Quick cards').click();
    expect(newFlow).toHaveBeenCalledTimes(1);
    expect(manageQuickCards).toHaveBeenCalledTimes(1);
  });

  it('the sheet: heading and search box, then the New tiles, then the files', () => {
    localStorage.clear();
    seed();
    mount();
    const column = document.querySelector('.pmd-home-main .pmd-home-column')!;
    const order = [...column.children].map((el) => el.className.split(' ')[0]);
    expect(order).toEqual(['pmd-home-head', 'pmd-home-new-section', 'pmd-home-results-section', 'pmd-home-recents-section']);
    expect(document.querySelector('.pmd-home-head .pmd-home-heading')!.textContent).toBe('Home');
    expect(document.querySelector('.pmd-home-head .pmd-home-file-search-input')).not.toBeNull();
  });

  it('the New tiles: Document (primary, first), Flow, Open…', () => {
    localStorage.clear();
    mount();
    const tiles = [...document.querySelectorAll<HTMLButtonElement>('.pmd-home-action')];
    expect(tiles.map((t) => t.getAttribute('aria-label'))).toEqual(['New document', 'New flow', 'Open']);
    expect(tiles.map((t) => t.querySelector('.pmd-home-action-key')!.textContent)).toEqual(['1', '2', '3']);
    const primary = document.querySelectorAll('.pmd-home-action-primary');
    expect(primary).toHaveLength(1);
    expect(primary[0]).toBe(tiles[0]);
    // Each tile draws its page (the flow's four columns).
    expect(tiles[1]!.querySelectorAll('.pmd-home-action-page > span')).toHaveLength(4);
  });
});

describe('home screen — tabs', () => {
  afterEach(() => homeScreen.hide());

  it('Recent lists every file, pinned first and set apart with one rule', () => {
    localStorage.clear();
    seed();
    mount();
    expect(tab('recent').getAttribute('aria-selected')).toBe('true');
    const list = document.querySelector('.pmd-home-recents')!;
    const kids = [...list.children].map((el) =>
      el.classList.contains('pmd-home-recents-rule') ? '|' : el.querySelector('.pmd-home-recent-name')!.textContent,
    );
    expect(kids).toEqual(['States CP', '|', '1AC', 'R3']);
    expect(document.querySelector<HTMLElement>('.pmd-home-list-head')!.hidden).toBe(false);
  });

  it('Pinned lists only the pinned files and hides Clear unpinned', () => {
    localStorage.clear();
    seed();
    mount();
    const clear = document.querySelector<HTMLButtonElement>('.pmd-home-recents-clear')!;
    expect(clear.hidden).toBe(false);
    tab('pinned').click();
    expect(tab('pinned').getAttribute('aria-selected')).toBe('true');
    expect(tab('recent').getAttribute('aria-selected')).toBe('false');
    expect(rowNames()).toEqual(['States CP']);
    expect(clear.hidden).toBe(true);
  });

  it('Pinned with nothing pinned says how to pin', () => {
    localStorage.clear();
    const now = Date.now();
    localStorage.setItem(
      'pmd-recent-files',
      JSON.stringify([{ handle: 'C:\\A\\One.docx', filename: 'One.docx', format: 'docx', lastOpenedAt: now }]),
    );
    mount();
    tab('pinned').click();
    expect(document.querySelector('.pmd-home-recents-empty-title')!.textContent).toBe('Nothing pinned yet');
    expect(document.querySelector<HTMLElement>('.pmd-home-list-head')!.hidden).toBe(true);
  });

  it('the Co-editing tab is hidden when no session exists', () => {
    localStorage.clear();
    seed();
    mount();
    expect(tab('rooms').hidden).toBe(true);
    expect(document.querySelector<HTMLElement>('.pmd-home-sessions-section')!.hidden).toBe(true);
  });

  it('Left / Right move between the visible tabs; Down goes to the first row', () => {
    localStorage.clear();
    seed();
    mount();
    tab('recent').focus();
    key(tab('recent'), 'ArrowRight');
    expect(document.activeElement).toBe(tab('pinned'));
    expect(tab('pinned').getAttribute('aria-selected')).toBe('true');
    key(tab('pinned'), 'ArrowRight'); // Co-editing is hidden: wraps to Recent
    expect(document.activeElement).toBe(tab('recent'));
    key(tab('recent'), 'ArrowDown');
    expect(document.activeElement).toBe(rowNamed('States CP'));
  });

  it('tabs and panels are linked for screen readers; an empty panel can take focus', () => {
    localStorage.clear();
    seed();
    mount();
    const files = document.querySelector<HTMLElement>('.pmd-home-recents')!;
    expect(tab('recent').getAttribute('aria-controls')).toBe(files.id);
    expect(files.getAttribute('aria-labelledby')).toBe(tab('recent').id);
    expect(files.tabIndex).toBe(-1);
    tab('pinned').click();
    expect(files.getAttribute('aria-labelledby')).toBe(tab('pinned').id);
    localStorage.setItem('pmd-recent-files', '[]');
    homeScreen.hide();
    homeScreen.show();
    expect(files.tabIndex).toBe(0);
  });

  it('unpinning on Pinned keeps focus in the list, then on the tab once it is empty', () => {
    localStorage.clear();
    const now = Date.now();
    localStorage.setItem(
      'pmd-recent-files',
      JSON.stringify([
        { handle: 'C:\\A\\One.docx', filename: 'One.docx', format: 'docx', lastOpenedAt: now, pinned: true },
        { handle: 'C:\\A\\Two.docx', filename: 'Two.docx', format: 'docx', lastOpenedAt: now - 1, pinned: true },
      ]),
    );
    mount();
    tab('pinned').click();
    const pins = (): HTMLButtonElement[] => [...document.querySelectorAll<HTMLButtonElement>('.pmd-home-recent-pin')];
    pins()[0]!.focus();
    pins()[0]!.click();
    expect(rowNames()).toEqual(['Two']);
    expect(document.activeElement).toBe(pins()[0]);
    pins()[0]!.click();
    expect(document.activeElement).toBe(tab('pinned'));
  });

  it('with nothing to list, a remembered Pinned tab falls back to Recent', () => {
    localStorage.clear();
    seed();
    mount();
    tab('pinned').click();
    localStorage.setItem('pmd-recent-files', '[]');
    homeScreen.hide();
    homeScreen.show();
    expect(tab('recent').getAttribute('aria-selected')).toBe('true');
    expect(document.querySelector('.pmd-home-recents-empty-title')!.textContent).toBe('No recent files yet');
  });
});

describe('home screen — keys, first run, entrance', () => {
  afterEach(() => homeScreen.hide());

  it('the arrow keys move between the box, the rows and the tabs', () => {
    localStorage.clear();
    seed();
    mount();
    const input = document.querySelector<HTMLInputElement>('.pmd-home-file-search-input')!;
    input.focus();
    key(input, 'ArrowDown');
    expect(document.activeElement).toBe(rowNamed('States CP'));
    key(document.activeElement!, 'ArrowDown');
    expect(document.activeElement).toBe(rowNamed('1AC'));
    key(document.activeElement!, 'ArrowUp');
    key(document.activeElement!, 'ArrowUp'); // first row: up to the selected tab
    expect(document.activeElement).toBe(tab('recent'));
    key(document.activeElement!, 'ArrowUp');
    expect(document.activeElement).toBe(input);
  });

  it('the file list steps aside while searching', () => {
    localStorage.clear();
    seed();
    mount();
    const input = document.querySelector<HTMLInputElement>('.pmd-home-file-search-input')!;
    input.value = '1ac';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(document.querySelector<HTMLElement>('.pmd-home-recents-section')!.hidden).toBe(true);
    input.focus();
    key(input, 'ArrowDown');
    expect(document.activeElement!.classList.contains('pmd-home-search-result')).toBe(true);
  });

  it('first run says how to start, with the keys', () => {
    localStorage.clear();
    mount();
    expect(document.querySelector('.pmd-home-recents-empty-title')!.textContent).toBe('No recent files yet');
    const keys = [...document.querySelectorAll('.pmd-home-recents-empty .pmd-home-keycap')].map((k) => k.textContent);
    expect(keys).toEqual(['1', '3']);
    // Nothing to list: no tabs yet.
    expect(document.querySelector<HTMLElement>('.pmd-home-recents-header')!.hidden).toBe(true);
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
});

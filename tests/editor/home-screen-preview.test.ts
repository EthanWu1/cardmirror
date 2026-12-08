// @vitest-environment jsdom
/**
 * Home screen polish: the outline preview follows the focused / hovered
 * recent row (never for flows or while searching), the pinned files are set
 * apart by a rule, first run says how to start, and the entrance plays on
 * the first showing only.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { homeScreen, type HomeScreenCallbacks } from '../../src/editor/home-screen.js';
import type { OutlineEntry } from '../../src/editor/home-outline.js';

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

const rowNamed = (name: string): HTMLButtonElement =>
  [...document.querySelectorAll<HTMLButtonElement>('.pmd-home-recent')].find(
    (b) => b.querySelector('.pmd-home-recent-name')!.textContent === name,
  )!;

const settle = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(400);
};

describe('home screen — outline preview', () => {
  let load: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    seed();
    document.body.innerHTML = '';
    load = vi.fn(async (path: string): Promise<OutlineEntry[]> =>
      Array.from({ length: 16 }, (_, i) => ({ level: ((i % 3) + 1) as 1 | 2 | 3, text: `${path} h${i}` })),
    );
    homeScreen.mount(document.body, callbacks({ loadOutline: load as HomeScreenCallbacks['loadOutline'] }));
    homeScreen.show();
  });

  afterEach(() => {
    homeScreen.hide();
    vi.useRealTimers();
  });

  const preview = (): HTMLElement => document.querySelector<HTMLElement>('.pmd-home-preview')!;

  it('shows the focused row\'s headings beside the list, capped with "n more"', async () => {
    expect(preview().hidden).toBe(true);
    rowNamed('1AC').focus();
    await settle();
    expect(load).toHaveBeenCalledTimes(1);
    expect(load.mock.calls[0]![0]).toBe('C:\\Cases\\Aff\\1AC.docx');
    expect(preview().hidden).toBe(false);
    expect(preview().getAttribute('aria-label')).toBe('Outline of 1AC');
    expect(preview().querySelector('.pmd-home-preview-title')!.textContent).toBe('1AC');
    expect(preview().querySelectorAll('.pmd-home-preview-h')).toHaveLength(14);
    expect(preview().querySelector('.pmd-home-preview-h1')).not.toBeNull();
    expect(preview().querySelector('.pmd-home-preview-more')!.textContent).toBe('2 more');
  });

  it('hover wins over focus, and leaving the list returns to the focused row', async () => {
    rowNamed('1AC').focus();
    await settle();
    rowNamed('States CP').parentElement!.dispatchEvent(new MouseEvent('mouseenter'));
    await settle();
    expect(preview().querySelector('.pmd-home-preview-title')!.textContent).toBe('States CP');
    document.querySelector('.pmd-home-recents')!.dispatchEvent(new MouseEvent('mouseleave'));
    expect(preview().querySelector('.pmd-home-preview-title')!.textContent).toBe('1AC');
    // Both outlines came from one read each (the return was cached).
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('arrowing with the pointer resting on the list follows the keyboard', async () => {
    rowNamed('States CP').parentElement!.dispatchEvent(new MouseEvent('mouseenter'));
    await settle();
    rowNamed('1AC').focus();
    await settle();
    expect(preview().querySelector('.pmd-home-preview-title')!.textContent).toBe('1AC');
  });

  it('hovering a row with no outline clears the preview instead of keeping the last one', async () => {
    rowNamed('1AC').parentElement!.dispatchEvent(new MouseEvent('mouseenter'));
    await settle();
    expect(preview().hidden).toBe(false);
    rowNamed('R3').parentElement!.dispatchEvent(new MouseEvent('mouseenter'));
    expect(preview().hidden).toBe(true);
  });

  it('reads nothing for a flow, and nothing while searching or once hidden', async () => {
    rowNamed('R3').focus();
    await settle();
    expect(load).not.toHaveBeenCalled();
    expect(preview().hidden).toBe(true);

    rowNamed('1AC').focus();
    const input = document.querySelector<HTMLInputElement>('.pmd-home-file-search-input')!;
    input.value = '1ac';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
    expect(load).not.toHaveBeenCalled();
    expect(preview().hidden).toBe(true);
  });

  it('a read still running when home hides is dropped', async () => {
    let release: (o: OutlineEntry[]) => void = () => {};
    load.mockImplementationOnce(() => new Promise((r) => (release = r)));
    rowNamed('1AC').focus();
    await settle();
    const signal = load.mock.calls[0]![1] as AbortSignal;
    homeScreen.hide();
    expect(signal.aborted).toBe(true);
    release([{ level: 1, text: 'late' }]);
    await settle();
    expect(preview().hidden).toBe(true);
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

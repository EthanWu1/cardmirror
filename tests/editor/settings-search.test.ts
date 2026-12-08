// @vitest-environment jsdom

/**
 * Settings dialog search box: typing filters every tab down to the
 * matching rows. "search" should surface the Find / File search rows,
 * and "customize toolbar" the ribbon rows — the UI says "ribbon", not
 * "toolbar", so the match has to go through a synonym.
 */

import { describe, expect, it, vi, afterEach } from 'vitest';

vi.mock('../../src/editor/toast.js', () => ({ showToast: vi.fn() }));
// benchmark-ui transitively imports editor/index.ts, whose module body
// wires the real app's DOM at import time — fatal in a bare jsdom.
vi.mock('../../src/editor/benchmark-ui.js', () => ({ launchBenchmarkOverlay: vi.fn() }));
// Host kind is switchable per test: the File search rows are desktop-only.
const hostState = vi.hoisted(() => {
  const state = { kind: 'electron' as 'electron' | 'browser' };
  const host = new Proxy(
    {},
    {
      get(_t, prop: string) {
        if (prop === 'kind') return state.kind;
        return () => Promise.resolve({});
      },
    },
  );
  return Object.assign(state, { host });
});
vi.mock('../../src/editor/host/index.js', () => ({
  getElectronHost: () => hostState.host,
  getHost: () => hostState.host,
  isWindowsHost: () => false,
}));

import { openSettings, closeSettings } from '../../src/editor/settings-ui.js';
import { compileSettingsQuery } from '../../src/editor/settings-search.js';

// jsdom lacks ResizeObserver (the modal's tab-strip arrows use one).
class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= FakeResizeObserver;

// The dialog is a singleton that stays mounted (just hidden) between
// opens, so only close it — clearing <body> would orphan it.
afterEach(() => {
  closeSettings();
  hostState.kind = 'electron';
});

describe('compileSettingsQuery', () => {
  it('requires every word, in any order, case-insensitively', () => {
    const m = compileSettingsQuery('search file');
    expect(m('File search: exclusions')).toBe(true);
    expect(m('File formats')).toBe(false);
  });

  it('matches "toolbar" against ribbon rows', () => {
    expect(compileSettingsQuery('toolbar')('Ribbon tooltips')).toBe(true);
    expect(compileSettingsQuery('toolb')('Ribbon tooltips')).toBe(true);
  });

  it('drops filler words when something more specific is typed', () => {
    const m = compileSettingsQuery('customize toolbar');
    expect(m('Show doc name in ribbon')).toBe(true);
    expect(m('Custom dash')).toBe(false);
  });

  it('keeps a filler word when it is the whole query', () => {
    const m = compileSettingsQuery('customize');
    expect(m('Custom ribbon buttons')).toBe(true);
    expect(m('Theme')).toBe(false);
  });

  it('matches everything on an empty query', () => {
    expect(compileSettingsQuery('  ')('anything')).toBe(true);
  });

  it('does not expand one- or two-letter fragments into synonyms', () => {
    expect(compileSettingsQuery('ri')('Ribbon tooltips')).toBe(true);
    expect(compileSettingsQuery('se')('Ribbon tooltips')).toBe(false);
  });
});

function search(query: string): void {
  const input = document.querySelector<HTMLInputElement>('.pmd-settings-search')!;
  input.value = query;
  input.dispatchEvent(new Event('input'));
}

/** Titles of the setting rows the search left visible. */
function visibleRowTitles(): string[] {
  return [...document.querySelectorAll<HTMLElement>('.pmd-settings-panel')]
    .filter((p) => !p.hidden)
    .flatMap((p) => [
      ...p.querySelectorAll<HTMLElement>(':scope > .pmd-settings-row:not(.pmd-settings-search-miss)'),
    ])
    .map((r) => r.querySelector('.pmd-settings-row-title')?.textContent ?? '');
}

describe('settings dialog search', () => {
  it('opens with the search box focused', () => {
    openSettings();
    expect(document.activeElement).toBe(document.querySelector('.pmd-settings-search'));
  });

  it('"search" lists the Find and File search rows across tabs', () => {
    openSettings();
    search('search');
    const dialog = document.querySelector('.pmd-settings-dialog')!;
    expect(dialog.classList.contains('pmd-settings-searching')).toBe(true);
    const titles = visibleRowTitles();
    expect(titles).toContain('Find: remember the last search query');
    expect(titles).toContain('File search: exclusions');
    expect(titles).not.toContain('Theme');
  });

  it('"search" on web lists Find but not the desktop-only File search rows', () => {
    hostState.kind = 'browser';
    openSettings();
    search('search');
    const titles = visibleRowTitles();
    expect(titles).toContain('Find: remember the last search query');
    expect(titles.some((t) => t.startsWith('File search'))).toBe(false);
  });

  it('"customize toolbar" lists the ribbon rows', () => {
    openSettings();
    search('customize toolbar');
    const titles = visibleRowTitles();
    expect(titles).toContain('Custom ribbon buttons');
    expect(titles).toContain('Ribbon tooltips');
    expect(titles.every((t) => /ribbon/i.test(t))).toBe(true);
  });

  it('hides section headings with no matches under them', () => {
    openSettings();
    search('file search');
    const headings = [...document.querySelectorAll<HTMLElement>('.pmd-settings-section-title')]
      .filter((h) => !h.classList.contains('pmd-settings-search-miss'))
      .filter((h) => !h.closest<HTMLElement>('.pmd-settings-panel')!.hidden)
      .map((h) => h.textContent);
    expect(headings).toEqual(['File search']);
  });

  it('shows the empty message when nothing matches', () => {
    openSettings();
    search('zzzz-no-such-setting');
    expect(document.querySelector<HTMLElement>('.pmd-settings-search-empty')!.hidden).toBe(false);
    expect(
      [...document.querySelectorAll<HTMLElement>('.pmd-settings-panel')].every((p) => p.hidden),
    ).toBe(true);
  });

  it('clearing the search restores the tabbed view on the active tab', () => {
    openSettings();
    search('ribbon');
    search('');
    const dialog = document.querySelector('.pmd-settings-dialog')!;
    expect(dialog.classList.contains('pmd-settings-searching')).toBe(false);
    expect(document.querySelectorAll('.pmd-settings-search-miss')).toHaveLength(0);
    const shown = [...document.querySelectorAll<HTMLElement>('.pmd-settings-panel')].filter(
      (p) => !p.hidden,
    );
    expect(shown).toHaveLength(1);
  });

  it('closing mid-search and reopening shows the normal tabbed view', () => {
    openSettings();
    search('ribbon');
    const dialog = document.querySelector('.pmd-settings-dialog')!;
    expect(dialog.classList.contains('pmd-settings-searching')).toBe(true);
    closeSettings();
    openSettings();
    expect(document.querySelector<HTMLInputElement>('.pmd-settings-search')!.value).toBe('');
    expect(dialog.classList.contains('pmd-settings-searching'), 'the tab strip is back').toBe(false);
    expect(document.querySelectorAll('.pmd-settings-search-miss')).toHaveLength(0);
    expect(
      [...document.querySelectorAll<HTMLElement>('.pmd-settings-panel')].filter((p) => !p.hidden),
    ).toHaveLength(1);
  });

  it('a self-headed block does not light up the setting section before it', () => {
    openSettings();
    search('benchmark');
    const headings = [...document.querySelectorAll<HTMLElement>('.pmd-settings-panel > .pmd-settings-section-title')]
      .filter((h) => !h.classList.contains('pmd-settings-search-miss'))
      .filter((h) => !h.closest<HTMLElement>('.pmd-settings-panel')!.hidden)
      .map((h) => h.textContent);
    expect(headings).toEqual([]);
  });

  it('Escape clears an active search before it closes the dialog', () => {
    openSettings();
    search('ribbon');
    const input = document.querySelector<HTMLInputElement>('.pmd-settings-search')!;
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(input.value).toBe('');
    const overlay = document.querySelector<HTMLElement>('.pmd-settings-overlay')!;
    expect(overlay.style.display).toBe('');
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(overlay.style.display).toBe('none');
  });
});

describe('settings dialog layout', () => {
  it('puts the title, search box and section list in the sidebar, the panels in the main sheet', () => {
    openSettings();
    const side = document.querySelector('.pmd-settings-dialog > .pmd-settings-side')!;
    expect(side.querySelector('.pmd-settings-search')).not.toBeNull();
    expect(side.querySelector('.pmd-settings-tabs [role="tab"]')).not.toBeNull();
    const main = document.querySelector('.pmd-settings-dialog > .pmd-settings-main')!;
    expect(main.querySelector('.pmd-settings-close')).not.toBeNull();
    expect(main.querySelectorAll(':scope > .pmd-settings-panel').length).toBeGreaterThan(3);
  });

  it('picking a section while searching ends the search and opens that section', () => {
    openSettings();
    search('ribbon');
    const dialog = document.querySelector('.pmd-settings-dialog')!;
    expect(dialog.classList.contains('pmd-settings-searching')).toBe(true);
    const tab = [...document.querySelectorAll<HTMLButtonElement>('.pmd-settings-tab')].find(
      (t) => t.textContent === 'Editing',
    )!;
    tab.click();
    expect(document.querySelector<HTMLInputElement>('.pmd-settings-search')!.value).toBe('');
    expect(dialog.classList.contains('pmd-settings-searching')).toBe(false);
    expect(document.querySelectorAll('.pmd-settings-search-miss')).toHaveLength(0);
    const shown = [...document.querySelectorAll<HTMLElement>('.pmd-settings-panel')].filter((p) => !p.hidden);
    expect(shown.map((p) => p.dataset['tabLabel'])).toEqual(['Editing']);
    expect(tab.getAttribute('aria-selected')).toBe('true');
  });

  it('the search matches a setting by words in any order and keeps its section heading', () => {
    openSettings();
    search('query last');
    expect(visibleRowTitles()).toContain('Find: remember the last search query');
    expect(visibleRowTitles().every((t) => /query|last/i.test(t) || t === '')).toBe(true);
    const row = document.querySelector<HTMLElement>('.pmd-settings-row[data-setting-key="findRememberQuery"]')
      ?? [...document.querySelectorAll<HTMLElement>('.pmd-settings-row')].find(
        (r) => r.querySelector('.pmd-settings-row-title')?.textContent === 'Find: remember the last search query',
      )!;
    let heading = row.previousElementSibling;
    while (heading && !heading.classList.contains('pmd-settings-section-title')) heading = heading.previousElementSibling;
    expect(heading?.classList.contains('pmd-settings-search-miss')).toBe(false);
  });

  it('long descriptions clamp to two lines with a More / Less toggle that does not flip the switch', () => {
    openSettings();
    const row = document.querySelector<HTMLElement>('.pmd-settings-row[data-setting-key="multiDocMode"]')
      ?? [...document.querySelectorAll<HTMLElement>('.pmd-settings-row')].find((r) =>
        r.querySelector('.pmd-settings-row-more') && r.querySelector('.pmd-settings-toggle'),
      )!;
    const desc = row.querySelector<HTMLElement>('.pmd-settings-row-desc')!;
    const more = row.querySelector<HTMLElement>('.pmd-settings-row-more')!;
    const toggle = row.querySelector<HTMLInputElement>('.pmd-settings-toggle')!;
    expect(desc.classList.contains('pmd-settings-row-desc-clamp')).toBe(true);
    const before = toggle.checked;
    more.click();
    expect(desc.classList.contains('pmd-settings-row-desc-open')).toBe(true);
    expect(more.textContent).toBe('Less');
    expect(more.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.checked).toBe(before);
    more.click();
    expect(desc.classList.contains('pmd-settings-row-desc-open')).toBe(false);
    expect(more.textContent).toBe('More');
  });

  it('clicking a long row\'s title still flips its switch (More does not take over the label)', () => {
    openSettings();
    const row = [...document.querySelectorAll<HTMLElement>('.pmd-settings-row')].find(
      (r) => r.querySelector('.pmd-settings-row-more') && r.querySelector('.pmd-settings-toggle:not(:disabled)'),
    )!;
    const label = row.querySelector<HTMLLabelElement>('.pmd-settings-row-label')!;
    const toggle = row.querySelector<HTMLInputElement>('.pmd-settings-toggle')!;
    expect(label.control).toBe(toggle);
    const before = toggle.checked;
    row.querySelector<HTMLElement>('.pmd-settings-row-title')!.click();
    expect(toggle.checked).toBe(!before);
    toggle.click(); // put it back
  });

  it('More opens with Enter / Space from the keyboard', () => {
    openSettings();
    const more = document.querySelector<HTMLElement>('.pmd-settings-row-more')!;
    expect(more.getAttribute('role')).toBe('button');
    expect(more.tabIndex).toBe(0);
    more.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(more.getAttribute('aria-expanded')).toBe('true');
    more.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
    expect(more.getAttribute('aria-expanded')).toBe('false');
  });

  it('boolean settings keep a real checkbox (drawn as a switch) wired to the setting', () => {
    openSettings();
    const toggles = document.querySelectorAll<HTMLInputElement>('.pmd-settings-row .pmd-settings-toggle');
    expect(toggles.length).toBeGreaterThan(10);
    for (const t of toggles) expect(t.type).toBe('checkbox');
  });
});

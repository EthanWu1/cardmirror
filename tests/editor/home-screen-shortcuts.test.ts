// @vitest-environment jsdom
/**
 * Home-screen number shortcuts (1-9) must stand down while a modal or the
 * command bar is layered over the home screen — otherwise they fire over the
 * modal and swallow number input meant for it.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { homeScreen, type HomeScreenCallbacks } from '../../src/editor/home-screen.js';
import { pushOverlay, popOverlay } from '../../src/editor/overlay-stack.js';

const styleCss = await fs.readFile(path.join(process.cwd(), 'src', 'editor', 'style.css'), 'utf8');

function ruleBody(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`${escaped}\\s*\\{([\\s\\S]*?)\\n\\}`, 'm').exec(styleCss);
  if (!match?.[1]) throw new Error(`missing CSS rule: ${selector}`);
  return match[1];
}

function makeCallbacks(): HomeScreenCallbacks & {
  newDoc: ReturnType<typeof vi.fn>;
  openFilePath: ReturnType<typeof vi.fn>;
  searchFiles?: ReturnType<typeof vi.fn>;
} {
  return {
    newDoc: vi.fn(),
    newSpeechDoc: vi.fn(),
    newFlow: vi.fn(),
    open: vi.fn(),
    openRecent: vi.fn(),
    manageQuickCards: vi.fn(),
    openFilePath: vi.fn(),
  };
}

function press(key: string, target: EventTarget = document.body): void {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}

function changeInput(input: HTMLInputElement, value: string): void {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('home-screen number shortcuts', () => {
  let cb: ReturnType<typeof makeCallbacks>;

  beforeEach(() => {
    document.body.innerHTML = '';
    cb = makeCallbacks();
    homeScreen.mount(document.body, cb);
    homeScreen.show();
  });

  afterEach(() => {
    homeScreen.hide();
  });

  it('fires the action when the home screen is the active layer', () => {
    press('3');
    expect(cb.open).toHaveBeenCalledTimes(1);
  });

  it('does not render the startup title/header block', () => {
    expect(document.querySelector('.pmd-home-header')).toBeNull();
    expect(document.querySelector('.pmd-home-title')).toBeNull();
    expect(document.querySelector('.pmd-home-tagline')).toBeNull();
    expect(document.querySelector('.pmd-home-mark')).toBeNull();
    expect(document.body.textContent).not.toContain('CardMirror');
  });

  it('a side list and one sheet: a box, three New tiles; no speech, clean, or learn tiles', () => {
    expect(document.querySelector('.pmd-home-side')).not.toBeNull();
    expect(document.querySelector('.pmd-home-main .pmd-home-column')).not.toBeNull();
    expect(document.querySelector('.pmd-home-file-search-input')).not.toBeNull();
    // No folder search here (makeCallbacks has no searchFiles): the box filters recents.
    expect(document.querySelector<HTMLInputElement>('.pmd-home-file-search-input')?.placeholder).toBe('Search recent files…');
    expect(document.querySelector('.pmd-home-file-search-icon')).not.toBeNull();
    expect(document.querySelector('.pmd-home-search-status')?.textContent).toBe('');
    // Three New tiles, each with the number key that runs it.
    expect(Array.from(document.querySelectorAll('.pmd-home-action-title')).map((el) => el.textContent)).toEqual([
      'Document',
      'Flow',
      'Open…',
    ]);
    expect(Array.from(document.querySelectorAll('.pmd-home-action-key')).map((el) => el.textContent)).toEqual([
      '1',
      '2',
      '3',
    ]);
    // The side list: Quick cards on key 4. No bulkConvert or Settings here
    // (the web edition), so no dead Convert or Settings item.
    expect(
      Array.from(document.querySelectorAll('.pmd-home-side-item[aria-keyshortcuts]')).map((el) => [
        el.querySelector('.pmd-home-side-label')!.textContent,
        el.getAttribute('aria-keyshortcuts'),
      ]),
    ).toEqual([
      ['New document', '1'],
      ['New flow', '2'],
      ['Open…', '3'],
      ['Quick cards', '4'],
    ]);
    expect(document.querySelector('.pmd-home-qc-section')).toBeNull();
    expect(document.querySelector('.pmd-home-learn')).toBeNull();
    expect(document.body.textContent).not.toContain('New speech document');
    expect(document.body.textContent).not.toContain('Clean styles');
    expect(document.body.textContent).not.toContain('Learn');
  });

  it('keeps the back affordance visually secondary', () => {
    expect(document.querySelector('.pmd-home-back-small')).not.toBeNull();
  });

  it('shows a back arrow when home can return to an open document', () => {
    homeScreen.hide();
    homeScreen.show({ canReturnToDoc: true });

    const back = document.querySelector<HTMLButtonElement>('.pmd-home-back')!;
    expect(back.hidden).toBe(false);
    expect(back.querySelector('.pmd-home-back-arrow')).not.toBeNull();
    expect(back.textContent).toContain('Back to document');
  });

  it('uses a gray surface with one white sheet that the box and lists share', () => {
    expect(ruleBody('.pmd-home-screen')).toContain('background: var(--pmd-c-surface);');
    expect(ruleBody('.pmd-home-main')).toContain('background: var(--pmd-home-paper);');
    expect(ruleBody('.pmd-home-column')).toContain('max-width: var(--pmd-home-col);');
    expect(ruleBody('.pmd-home-file-search-label')).toContain('width: 100%;');
    // On the sheet the box sits in the recessed track color.
    expect(ruleBody('.pmd-home-file-search-input')).toContain('background: var(--pmd-home-track);');
    // Recent, the search list and the workspace link all live in the column.
    const column = document.querySelector('.pmd-home-column')!;
    expect(column.querySelector('.pmd-home-recents')).not.toBeNull();
    expect(column.querySelector('.pmd-home-search-results')).not.toBeNull();
    expect(column.querySelector('.pmd-home-workspace-section')).not.toBeNull();
  });

  it('searches configured docx/cmir files and opens the selected result', async () => {
    const listing = [
      {
        path: 'C:\\Cases\\Aff\\Healthcare costs.docx',
        relPath: 'Aff\\Healthcare costs.docx',
        mtimeMs: 20,
      },
      {
        path: 'C:\\Cases\\Neg\\States CP.cmir',
        relPath: 'Neg\\States CP.cmir',
        mtimeMs: 10,
      },
    ];
    // The host ranks per query (the file-index service in Electron).
    cb.searchFiles = vi.fn(async (query: string) =>
      listing.filter((f) => f.relPath.toLowerCase().includes(query.toLowerCase())),
    );
    homeScreen.hide();
    document.body.innerHTML = '';
    homeScreen.mount(document.body, cb);
    homeScreen.show();

    const input = document.querySelector<HTMLInputElement>('.pmd-home-file-search-input')!;
    changeInput(input, 'health');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(cb.searchFiles).toHaveBeenLastCalledWith('health');
    const results = document.querySelectorAll<HTMLButtonElement>('.pmd-home-search-result');
    expect(results).toHaveLength(1);
    const result = results[0]!;
    expect(result.textContent).toContain('Healthcare costs');
    expect(result.textContent).toContain('DOCX');
    result.click();
    expect(cb.openFilePath).toHaveBeenCalledWith(
      'C:\\Cases\\Aff\\Healthcare costs.docx',
      'Healthcare costs.docx',
    );

    changeInput(input, 'nothing like this');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.querySelectorAll('.pmd-home-search-result')).toHaveLength(0);
    expect(document.querySelector('.pmd-home-search-status')?.textContent).toBe('No matches.');
  });

  it('drops a reply that arrives after a newer query', async () => {
    let releaseFirst: (rows: unknown[]) => void = () => {};
    cb.searchFiles = vi
      .fn()
      .mockImplementationOnce(() => new Promise((resolve) => (releaseFirst = resolve)))
      .mockResolvedValueOnce([{ path: 'C:\\b\\New.cmir', relPath: 'New.cmir', mtimeMs: 2 }]);
    homeScreen.hide();
    document.body.innerHTML = '';
    homeScreen.mount(document.body, cb);
    homeScreen.show();

    const input = document.querySelector<HTMLInputElement>('.pmd-home-file-search-input')!;
    changeInput(input, 'o');
    changeInput(input, 'ne');
    await new Promise((resolve) => setTimeout(resolve, 0));
    releaseFirst([{ path: 'C:\\a\\Old.cmir', relPath: 'Old.cmir', mtimeMs: 1 }]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const names = [...document.querySelectorAll('.pmd-home-search-name')].map((el) => el.textContent);
    expect(names).toEqual(['New']);
  });

  it('says how to set up search when no search folders are configured', async () => {
    cb.searchFiles = vi.fn().mockResolvedValue(null);
    homeScreen.hide();
    document.body.innerHTML = '';
    homeScreen.mount(document.body, cb);
    homeScreen.show();

    changeInput(document.querySelector<HTMLInputElement>('.pmd-home-file-search-input')!, 'aff');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.querySelector('.pmd-home-search-status')?.textContent).toContain('Settings');
  });

  it('fills in a query on screen when the listing changes (folder added, cold scan landed)', async () => {
    // First reply: no folders yet; then the folder is added but its scan
    // hasn't landed; then the scan lands.
    cb.searchFiles = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ path: 'C:\\Cases\\Aff.cmir', relPath: 'Aff.cmir', mtimeMs: 1 }]);
    homeScreen.hide();
    document.body.innerHTML = '';
    homeScreen.mount(document.body, cb);
    homeScreen.show();

    changeInput(document.querySelector<HTMLInputElement>('.pmd-home-file-search-input')!, 'aff');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.querySelector('.pmd-home-search-status')?.textContent).toContain('Settings');

    homeScreen.refreshSearch();
    // A background refresh doesn't flash "Searching..." over the status.
    expect(document.querySelector('.pmd-home-search-status')?.textContent).toContain('Settings');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.querySelector('.pmd-home-search-status')?.textContent).toBe('No matches.');

    homeScreen.refreshSearch();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(cb.searchFiles).toHaveBeenLastCalledWith('aff');
    const names = [...document.querySelectorAll('.pmd-home-search-name')].map((el) => el.textContent);
    expect(names).toEqual(['Aff']);
  });

  it('does not refresh an idle search box or a hidden home screen', () => {
    cb.searchFiles = vi.fn().mockResolvedValue([]);
    homeScreen.hide();
    document.body.innerHTML = '';
    homeScreen.mount(document.body, cb);
    homeScreen.show();

    homeScreen.refreshSearch(); // empty, unfocused box
    changeInput(document.querySelector<HTMLInputElement>('.pmd-home-file-search-input')!, 'aff');
    homeScreen.hide();
    homeScreen.refreshSearch(); // home hidden
    expect(cb.searchFiles).toHaveBeenCalledTimes(1); // the typed query only
  });

  it('never asks the host for files on a host that cannot search them', () => {
    // makeCallbacks supplies no searchFiles (the web edition): the box stays
    // (it filters recents) but says nothing about search folders.
    changeInput(document.querySelector<HTMLInputElement>('.pmd-home-file-search-input')!, 'aff');
    expect(document.querySelector('.pmd-home-search-status')?.textContent).toBe('No matches.');
  });

  it('does NOT fire while a modal overlay is open', () => {
    const token = pushOverlay();
    try {
      press('3');
      expect(cb.open).not.toHaveBeenCalled();
    } finally {
      popOverlay(token);
    }
  });

  it('does NOT fire when focus is in a text input (e.g. the command bar)', () => {
    const input = document.createElement('input');
    input.type = 'text';
    document.body.appendChild(input);
    input.focus();
    press('3', input);
    expect(cb.open).not.toHaveBeenCalled();
  });

  it('resumes firing once the overlay closes', () => {
    const token = pushOverlay();
    press('3');
    popOverlay(token);
    press('3');
    expect(cb.open).toHaveBeenCalledTimes(1);
  });
});

describe('home-screen shortcuts reflow around the gated Compress tile', () => {
  afterEach(() => homeScreen.hide());

  function mountWith(extra: Partial<HomeScreenCallbacks>) {
    document.body.innerHTML = '';
    const cb = {
      newDoc: vi.fn(),
      newSpeechDoc: vi.fn(),
      open: vi.fn(),
      openRecent: vi.fn(),
      manageQuickCards: vi.fn(),
      newFlow: vi.fn(),
      clean: vi.fn(),
      bulkConvert: vi.fn(),
      openFilePath: vi.fn(),
      ...extra,
    } as HomeScreenCallbacks & { manageQuickCards: ReturnType<typeof vi.fn> };
    homeScreen.mount(document.body, cb);
    homeScreen.show();
    return cb;
  }

  it('keys run the actions in the side list order: 1 New document, 2 New flow, 3 Open, 4 Quick cards', () => {
    const cb = mountWith({});
    press('1');
    expect(cb.newDoc).toHaveBeenCalledTimes(1);
    press('2');
    expect(cb.newFlow).toHaveBeenCalledTimes(1);
    press('3');
    expect(cb.open).toHaveBeenCalledTimes(1);
    press('4');
    expect(cb.manageQuickCards).toHaveBeenCalledTimes(1);
  });

  it('Compress gated ON does not change the home shortcut map', () => {
    const bulkCompress = vi.fn();
    const cb = mountWith({ bulkCompress });
    press('4');
    expect(bulkCompress).not.toHaveBeenCalled();
    expect(cb.manageQuickCards).toHaveBeenCalledTimes(1);
  });

  it('key 5 runs Convert', () => {
    const bulkConvert = vi.fn();
    const cb = mountWith({ bulkConvert });
    press('5');
    expect(bulkConvert).toHaveBeenCalledTimes(1);
    expect(cb.manageQuickCards).not.toHaveBeenCalled();
  });
});

describe('Settings in the side list', () => {
  it('sits at the foot of the side list and runs on key 6', () => {
    document.body.innerHTML = '';
    const openSettings = vi.fn();
    const cb: HomeScreenCallbacks = { newDoc: vi.fn(), newSpeechDoc: vi.fn(), newFlow: vi.fn(), open: vi.fn(), openRecent: vi.fn(), manageQuickCards: vi.fn(), clean: vi.fn(), bulkConvert: vi.fn(), openSettings };
    homeScreen.mount(document.body, cb);
    homeScreen.show();
    try {
      const settings = document.querySelector<HTMLButtonElement>('.pmd-home-side-foot .pmd-home-side-item')!;
      expect(settings.querySelector('.pmd-home-side-label')!.textContent).toBe('Settings');
      expect(settings.getAttribute('aria-keyshortcuts')).toBe('6');
      settings.click();
      expect(openSettings).toHaveBeenCalledTimes(1);
      press('6');
      expect(openSettings).toHaveBeenCalledTimes(2);
      // Clean stays off the home screen even when the host supports it.
      expect(document.body.textContent).not.toContain('Clean styles');
    } finally {
      homeScreen.hide();
    }
  });

  it('is absent, and 6 does nothing, when no callback is supplied', () => {
    document.body.innerHTML = '';
    const cb: HomeScreenCallbacks = { newDoc: vi.fn(), newSpeechDoc: vi.fn(), newFlow: vi.fn(), open: vi.fn(), openRecent: vi.fn(), manageQuickCards: vi.fn() };
    homeScreen.mount(document.body, cb);
    homeScreen.show();
    try {
      const labels = Array.from(document.querySelectorAll('.pmd-home-side-label')).map((el) => el.textContent);
      expect(labels).not.toContain('Settings');
      press('6');
    } finally {
      homeScreen.hide();
    }
  });
});


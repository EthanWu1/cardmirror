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
    press('1');
    expect(cb.open).toHaveBeenCalledTimes(1);
  });

  it('does not render the startup title/header block', () => {
    expect(document.querySelector('.pmd-home-header')).toBeNull();
    expect(document.querySelector('.pmd-home-title')).toBeNull();
    expect(document.querySelector('.pmd-home-tagline')).toBeNull();
    expect(document.querySelector('.pmd-home-mark')).toBeNull();
    expect(document.body.textContent).not.toContain('CardMirror');
  });

  it('is one simple column: a box, three actions, quiet corner icons; no speech, clean, or learn tiles', () => {
    expect(document.querySelector('.pmd-home-sidebar')).toBeNull();
    expect(document.querySelector('.pmd-home-main .pmd-home-column')).not.toBeNull();
    expect(document.querySelector('.pmd-home-file-search-input')).not.toBeNull();
    // No folder search here (makeCallbacks has no searchFiles): the box filters recents.
    expect(document.querySelector<HTMLInputElement>('.pmd-home-file-search-input')?.placeholder).toBe('Search recent files…');
    expect(document.querySelector('.pmd-home-file-search-icon')).not.toBeNull();
    expect(document.querySelector('.pmd-home-search-status')?.textContent).toBe('');
    // Three readable sentence-case actions, each with the number key that runs it.
    expect(Array.from(document.querySelectorAll('.pmd-home-action-title')).map((el) => el.textContent)).toEqual([
      'New document',
      'New flow',
      'Open…',
    ]);
    expect(Array.from(document.querySelectorAll('.pmd-home-action-key')).map((el) => el.textContent)).toEqual([
      '2',
      '4',
      '1',
    ]);
    expect(document.querySelectorAll('.pmd-home-action .pmd-icon').length).toBe(3);
    // Quick cards is a corner icon on key 3. No bulkConvert here (the web
    // edition), so no dead Convert icon.
    expect(
      Array.from(document.querySelectorAll('.pmd-home-tool')).map((el) => [
        el.getAttribute('aria-label'),
        el.getAttribute('aria-keyshortcuts'),
      ]),
    ).toEqual([['Quick cards', '3']]);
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

  it('uses a gray surface with one centered column that the box and lists share', () => {
    expect(ruleBody('.pmd-home-screen')).toContain('background: var(--pmd-c-surface);');
    expect(ruleBody('.pmd-home-main')).toContain('background: var(--pmd-c-surface);');
    expect(ruleBody('.pmd-home-column')).toContain('width: min(var(--pmd-home-col), 100%);');
    expect(ruleBody('.pmd-home-search-section')).toContain('width: 100%;');
    expect(ruleBody('.pmd-home-file-search-label')).toContain('width: 100%;');
    // The box is the one element on the page color.
    expect(ruleBody('.pmd-home-file-search-input')).toContain('background: var(--pmd-c-bg);');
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
      press('1');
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
    press('1', input);
    expect(cb.open).not.toHaveBeenCalled();
  });

  it('resumes firing once the overlay closes', () => {
    const token = pushOverlay();
    press('1');
    popOverlay(token);
    press('1');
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

  it('key 3 runs Manage quick cards after removing the extra home tiles', () => {
    // Runners: 1 Open, 2 New, 3 Quick Cards.
    const cb = mountWith({}); // no bulkCompress supplied
    press('3');
    expect(cb.manageQuickCards).toHaveBeenCalledTimes(1);
  });

  it('Compress gated ON no longer changes the home shortcut map', () => {
    const bulkCompress = vi.fn();
    const cb = mountWith({ bulkCompress });
    press('3');
    expect(bulkCompress).not.toHaveBeenCalled();
    expect(cb.manageQuickCards).toHaveBeenCalledTimes(1);
  });

  it('key 2 runs New after removing New Speech from home', () => {
    const cb = mountWith({});
    press('2');
    expect(cb.newDoc).toHaveBeenCalledTimes(1);
    expect(cb.manageQuickCards).not.toHaveBeenCalled();
  });

  it('key 4 runs New flow', () => {
    const newFlow = vi.fn();
    const cb = mountWith({ newFlow });
    press('4');
    expect(newFlow).toHaveBeenCalledTimes(1);
    expect(cb.manageQuickCards).not.toHaveBeenCalled();
  });

  it('key 5 runs Convert', () => {
    const bulkConvert = vi.fn();
    const cb = mountWith({ bulkConvert });
    press('5');
    expect(bulkConvert).toHaveBeenCalledTimes(1);
    expect(cb.manageQuickCards).not.toHaveBeenCalled();
  });
});

describe('Settings corner icon', () => {
  it('appears after Quick cards and Convert in the corner and runs on key 6', () => {
    document.body.innerHTML = '';
    const openSettings = vi.fn();
    const cb: HomeScreenCallbacks = { newDoc: vi.fn(), newSpeechDoc: vi.fn(), newFlow: vi.fn(), open: vi.fn(), openRecent: vi.fn(), manageQuickCards: vi.fn(), clean: vi.fn(), bulkConvert: vi.fn(), openSettings };
    homeScreen.mount(document.body, cb);
    homeScreen.show();
    try {
      const tools = Array.from(document.querySelectorAll<HTMLButtonElement>('button.pmd-home-tool'));
      expect(tools.map((el) => `${el.getAttribute('aria-label')} ${el.getAttribute('aria-keyshortcuts')}`)).toEqual([
        'Quick cards 3',
        'Convert files 5',
        'Settings 6',
      ]);
      const tile = tools.at(-1)!;
      tile.click();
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
      const labels = Array.from(document.querySelectorAll('.pmd-home-tool')).map((el) => el.getAttribute('aria-label'));
      expect(labels).not.toContain('Settings');
      press('6');
    } finally {
      homeScreen.hide();
    }
  });
});

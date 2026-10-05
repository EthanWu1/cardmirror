// @vitest-environment jsdom
/**
 * Search Evidence palette behaviour (2026-10 search audit):
 *
 *   - Closing the palette mid-index (Esc, a click outside, or picking an
 *     early hit) used to leave a half-built row set behind; every later
 *     Search Evidence searched it forever under a frozen "Still indexing
 *     evidence... 120/1700 files". Each open now starts a fresh run.
 *   - Every index-progress tick (every 8 files) re-ran a synchronous scan,
 *     so a warm library froze the window for seconds. Ticks are throttled.
 *   - Evidence mode is its own bar: labelled, no quick-card tag filter on
 *     Tab, and the other search's hotkey switches instead of closing.
 *   - Opened from Home (editor hidden), the palette centers instead of
 *     snapping to the hidden caret's all-zero rect in the top-left corner.
 *
 * Drives the real singleton with a mocked host, a fake file-index client,
 * and a hand-driven indexer.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { EditorView } from 'prosemirror-view';
import type {
  EvidenceIndexOptions,
  EvidenceIndexResult,
} from '../../src/editor/evidence-index.js';
import type { EvidenceSearchRow } from '../../src/editor/file-search.js';

const hostState = vi.hoisted(() => ({
  files: [] as Array<{ path: string; relPath: string; mtimeMs: number; size: number }>,
}));

const indexer = vi.hoisted(() => ({
  runs: [] as Array<{
    opts: EvidenceIndexOptions;
    resolve: (r: EvidenceIndexResult) => void;
  }>,
}));

const scans = vi.hoisted(() => ({ count: 0 }));

vi.mock('../../src/editor/host/index.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../src/editor/host/index.js')>();
  return {
    ...mod,
    getElectronHost: () => ({
      readFileAtPath: async () => null,
      listFilesRecursive: async () => [],
    }),
  };
});

vi.mock('../../src/editor/file-search-client.js', async () => {
  const { makeFakeFileIndexClient } = await import('./_fake-file-index.js');
  return {
    getFileIndexClient: async () => makeFakeFileIndexClient(hostState),
    setFileIndexClientForTests: () => {},
  };
});

vi.mock('../../src/editor/evidence-index.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../src/editor/evidence-index.js')>();
  return {
    ...mod,
    indexEvidenceFiles: (opts: EvidenceIndexOptions) =>
      new Promise<EvidenceIndexResult>((resolve) => {
        indexer.runs.push({ opts, resolve });
      }),
  };
});

vi.mock('../../src/editor/file-search.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../src/editor/file-search.js')>();
  return {
    ...mod,
    searchEvidenceRowsAsync: (...args: Parameters<typeof mod.searchEvidenceRowsAsync>) => {
      scans.count++;
      return mod.searchEvidenceRowsAsync(...args);
    },
  };
});

import { quickCardSearchUI } from '../../src/editor/quick-card-search-ui.js';
import { settings } from '../../src/editor/settings.js';

function row(text: string, path = '/root/Aff.cmir'): EvidenceSearchRow {
  return {
    kind: 'tag',
    filePath: path,
    fileName: 'Aff',
    relPath: 'Aff.cmir',
    mtimeMs: 3,
    label: text,
    text,
    snippet: '',
    anchor: { quote: text, prefix: '', suffix: '', approxPos: 1 },
    from: 1,
    to: 1 + text.length,
  };
}

function open(mode: 'everything' | 'evidence', view: EditorView | null = null): void {
  quickCardSearchUI.open({
    view,
    paneEl: null,
    runCommand: () => {},
    openFilePath: () => {},
    mode,
  });
}

function type(q: string): void {
  const input = document.querySelector<HTMLInputElement>('.pmd-qcs-input')!;
  input.value = q;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

const settle = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms));
const emptyText = (): string => document.querySelector('.pmd-qcs-empty')?.textContent ?? '';
const rowNames = (): string[] =>
  [...document.querySelectorAll('.pmd-qcs-row-name')].map((el) => el.textContent ?? '');

beforeEach(() => {
  hostState.files = [
    { path: '/root/Aff.cmir', relPath: 'Aff.cmir', mtimeMs: 3, size: 1 },
    { path: '/root/Neg.cmir', relPath: 'Neg.cmir', mtimeMs: 2, size: 1 },
    { path: '/root/Old.docx', relPath: 'Old.docx', mtimeMs: 1, size: 1 },
  ];
  indexer.runs = [];
  scans.count = 0;
  settings.set('fileSearchRoots', ['/root']);
  settings.set('fileSearchExclusions', []);
});

afterEach(() => {
  if (quickCardSearchUI.isOpen()) quickCardSearchUI.close();
  document.documentElement.classList.remove('pmd-home-active');
  document.body.innerHTML = '';
});

describe('Search Evidence palette', () => {
  it('closing mid-index never leaves a stuck partial index behind', async () => {
    open('evidence');
    type('warming');
    await settle();
    expect(indexer.runs).toHaveLength(1);
    const first = indexer.runs[0]!;
    first.opts.onProgress?.([row('Warming causes extinction')], 1, 3);

    quickCardSearchUI.close(); // Esc / click-outside / picking an early hit
    expect(first.opts.isAborted?.()).toBe(true);
    // The aborted run winds down with whatever it had.
    first.resolve({ rows: [row('Warming causes extinction')], truncated: false });
    await settle();

    open('evidence');
    type('warming');
    await settle();
    // A FRESH run, not the old partial rows under a frozen progress line.
    expect(indexer.runs).toHaveLength(2);
    expect(indexer.runs[1]!.opts.isAborted?.()).toBe(false);
    expect(emptyText()).not.toContain('1/3');

    indexer.runs[1]!.resolve({
      rows: [row('Warming causes extinction'), row('Warming is slow', '/root/Neg.cmir')],
      truncated: false,
    });
    // The scan yields between chunks; on Windows each timer hop can take
    // ~15 ms, so wait for the result rather than a fixed delay.
    await vi.waitFor(() => expect(rowNames()).toHaveLength(2), { timeout: 3000 });
  });

  it('throttles re-searching while index progress streams in', async () => {
    open('evidence');
    type('warming');
    await settle();
    const run = indexer.runs[0]!;
    const before = scans.count;
    const rows = [row('Warming causes extinction')];
    for (let done = 1; done <= 60; done++) run.opts.onProgress?.(rows, done, 3);
    expect(scans.count).toBe(before); // nothing ran inside the progress callbacks
    await settle(450);
    expect(scans.count).toBe(before + 1); // one throttled search for 60 ticks

    run.resolve({ rows, truncated: false });
    await settle();
    expect(scans.count).toBe(before + 2); // and one final search
    await vi.waitFor(() => expect(rowNames()).toEqual(['Warming causes extinction']), { timeout: 3000 });
  });

  it('is its own bar: labelled, and Tab never opens the quick-card tag filter', async () => {
    open('evidence');
    const root = document.querySelector('.pmd-qcs')!;
    const input = document.querySelector<HTMLInputElement>('.pmd-qcs-input')!;
    expect(root.classList.contains('pmd-qcs-evidence')).toBe(true);
    expect(input.placeholder).toBe('Search evidence…');
    expect(input.getAttribute('aria-label')).toBe('Search evidence');
    expect(document.querySelector('.pmd-qcs-hints')?.textContent).not.toContain('tags');

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    expect(document.querySelector<HTMLElement>('.pmd-qcs-tagfilter')!.hidden).toBe(true);
  });

  it("the other search's hotkey switches to it; the same hotkey closes", () => {
    open('everything');
    expect(document.querySelector('.pmd-qcs-evidence')).toBeNull();
    open('evidence');
    expect(quickCardSearchUI.isOpen()).toBe(true);
    expect(document.querySelector('.pmd-qcs-evidence')).not.toBeNull();
    open('evidence');
    expect(quickCardSearchUI.isOpen()).toBe(false);
  });

  it('centers when opened from Home instead of pinning to the hidden caret', () => {
    document.documentElement.classList.add('pmd-home-active');
    // The editor is display:none under Home: coordsAtPos reports all zeros.
    const view = {
      dom: document.createElement('div'),
      state: { selection: { head: 0 } },
      coordsAtPos: () => ({ left: 0, right: 0, top: 0, bottom: 0 }),
      focus: () => {},
    } as unknown as EditorView;
    open('everything', view);
    const root = document.querySelector<HTMLElement>('.pmd-qcs')!;
    const width = parseInt(root.style.width, 10);
    expect(root.style.left).toBe(`${Math.round((window.innerWidth - width) / 2)}px`);
    expect(root.style.top).toBe(`${Math.round(window.innerHeight * 0.42)}px`);
  });
});

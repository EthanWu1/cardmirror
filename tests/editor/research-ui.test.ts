// @vitest-environment jsdom
/**
 * Research panel in a live editor: opens from the ribbon command, searches
 * through a mocked fetcher (no network), renders ranked results with their
 * reasons, free-copy and library links, follows references, and hands a
 * paper to Card from URL. All data is invented (research-fixtures.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../src/editor/toast.js', () => ({ showToast: vi.fn() }));

import { EditorState } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { schema } from '../../src/schema/index.js';
import { settings } from '../../src/editor/settings.js';
import { openResearch, __resetResearchForTests } from '../../src/editor/research/research-ui.js';
import { RateLimiter } from '../../src/editor/research/research-api.js';
import { DEFAULT_RIBBON_KEYS, RIBBON_COMMAND_IDS, RIBBON_COMMAND_LABELS } from '../../src/editor/ribbon-commands.js';
import type { FetchResult } from '../../src/editor/card-resolve.js';
import { ARXIV_SEARCH, CROSSREF_SEARCH, OPENALEX_AUTHORS, OPENALEX_REFERENCES, OPENALEX_SEARCH } from './research-fixtures.js';

/** A limiter whose waits pass at once (time jumps forward instead of passing). */
const noWait = (): RateLimiter => {
  let t = 0;
  return new RateLimiter({
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
  });
};

function makeView(): EditorView {
  const doc = schema.nodes['doc']!.createChecked(null, [schema.nodes['paragraph']!.create(null, schema.text('Notes'))]);
  const el = document.createElement('div');
  document.body.appendChild(el);
  return new EditorView(el, { state: EditorState.create({ doc }) });
}

function fakeFetch(): { fetch: (u: string) => Promise<FetchResult>; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    fetch: async (u: string) => {
      calls.push(u);
      if (/openalex\.org\/authors/.test(u)) return { ok: true, kind: 'json', text: OPENALEX_AUTHORS };
      if (/referenced_works/.test(u)) return { ok: true, kind: 'json', text: OPENALEX_REFERENCES };
      if (/api\.openalex\.org\/works/.test(u)) return { ok: true, kind: 'json', text: OPENALEX_SEARCH };
      if (/semanticscholar/.test(u)) return { ok: false, status: 429, error: 'The site answered 429' };
      if (/crossref/.test(u)) return { ok: true, kind: 'json', text: CROSSREF_SEARCH };
      if (/arxiv/.test(u)) return { ok: true, kind: 'xml', text: ARXIV_SEARCH };
      return { ok: false, error: 'no route' };
    },
  };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};

const dialog = (): HTMLElement => document.querySelector('.pmd-research-dialog') as HTMLElement;
const buttonsNamed = (root: ParentNode, text: string): HTMLButtonElement[] =>
  Array.from(root.querySelectorAll('button')).filter((b) => b.textContent === text) as HTMLButtonElement[];

let view: EditorView;
beforeEach(() => {
  __resetResearchForTests();
  settings.set('researchLibraryPrefix', '');
  view = makeView();
});
afterEach(() => {
  document.querySelectorAll('.pmd-route-overlay').forEach((o) => o.remove());
  view.destroy();
  __resetResearchForTests();
});

describe('Research command', () => {
  it('is registered with a label and a free default key', () => {
    expect(RIBBON_COMMAND_IDS).toContain('research');
    expect(RIBBON_COMMAND_LABELS.research).toBe('Research');
    expect(DEFAULT_RIBBON_KEYS.research).toBe('Mod-Alt-j');
  });
});

describe('Research panel', () => {
  it('searches and renders ranked results with reasons and access links', async () => {
    const f = fakeFetch();
    const opened: string[] = [];
    openResearch(view, { fetch: f.fetch, limiter: noWait(), openExternal: (u) => opened.push(u) });
    expect(dialog()).toBeTruthy();
    expect(dialog().getAttribute('aria-label')).toBe('Research');
    const input = dialog().querySelector('.pmd-research-input') as HTMLInputElement;
    input.value = 'imaginary levies';
    (dialog().querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    await flush();

    const items = dialog().querySelectorAll('.pmd-research-result');
    expect(items.length).toBe(5);
    const first = items[0]!;
    expect(first.querySelector('.pmd-research-title')!.textContent).toBe('Imaginary Levies and the Invented Economy');
    expect(first.querySelector('.pmd-research-why')!.textContent).toContain('41 citations · free PDF · author at University of Nowhere');
    expect(first.querySelector('.pmd-research-why')!.textContent).toContain('lead author h-index 21');
    expect(first.querySelector('.pmd-research-badge-free')).toBeTruthy();
    expect(dialog().querySelector('.pmd-research-notes')!.textContent).toBe('Semantic Scholar is busy, showing other sources.');
    expect(dialog().querySelector('.pmd-research-status')!.textContent).toBe('5 results');

    buttonsNamed(first, 'Open PDF (Nowhere Repository)')[0]!.click();
    expect(opened).toEqual(['https://repo.example.edu/bitstream/77/paper.pdf']);

    // Paywalled: no library link until one is set; Ask the author drafts a mailto.
    const paywalled = Array.from(items).find((li) => li.querySelector('.pmd-research-badge-paywalled'))!;
    expect(buttonsNamed(paywalled, 'Open through library')).toHaveLength(0);
    expect(dialog().querySelector('.pmd-research-foot')!.textContent).toContain('Settings');
    buttonsNamed(paywalled, 'Ask the author')[0]!.click();
    expect(opened[1]!.startsWith('mailto:?subject=')).toBe(true);
    expect(f.calls.some((u) => /mailto/i.test(u))).toBe(false);
  });

  it('offers Open through library when a sign-in link is set', async () => {
    settings.set('researchLibraryPrefix', 'https://login.proxy.example.edu/login?url=');
    const opened: string[] = [];
    openResearch(view, { fetch: fakeFetch().fetch, limiter: noWait(), openExternal: (u) => opened.push(u) });
    (dialog().querySelector('.pmd-research-input') as HTMLInputElement).value = 'make-believe markets';
    (dialog().querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    await flush();
    const lib = buttonsNamed(dialog(), 'Open through library')[0]!;
    lib.click();
    expect(opened[0]).toMatch(/^https:\/\/login\.proxy\.example\.edu\/login\?url=https%3A%2F%2Fdoi\.org%2F/);
  });

  it('lists references in the same panel and goes back', async () => {
    openResearch(view, { fetch: fakeFetch().fetch, limiter: noWait(), openExternal: () => {} });
    (dialog().querySelector('.pmd-research-input') as HTMLInputElement).value = 'imaginary levies';
    (dialog().querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    await flush();
    const first = dialog().querySelector('.pmd-research-result')!;
    buttonsNamed(first, 'References')[0]!.click();
    await flush();
    expect(dialog().querySelector('.pmd-research-crumb-text')!.textContent).toContain('References of “Imaginary Levies');
    expect(dialog().querySelectorAll('.pmd-research-result').length).toBe(2);
    buttonsNamed(dialog(), '← Back to results')[0]!.click();
    expect(dialog().querySelectorAll('.pmd-research-result').length).toBe(5);
  });

  it('Back returns to the newer search, even when it was still loading', async () => {
    const base = fakeFetch();
    let second = false;
    const fetch = (u: string): Promise<FetchResult> => {
      // The second search: OpenAlex answers, Crossref never does.
      if (second && /crossref/.test(u)) return new Promise<FetchResult>(() => {});
      if (second && /arxiv|semanticscholar/.test(u)) return Promise.resolve({ ok: false, error: 'offline' });
      return base.fetch(u);
    };
    openResearch(view, { fetch, limiter: noWait(), openExternal: () => {} });
    const input = dialog().querySelector('.pmd-research-input') as HTMLInputElement;
    const submit = (): void => void (dialog().querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    input.value = 'first query';
    submit();
    await flush();
    expect(dialog().querySelectorAll('.pmd-research-result').length).toBe(5);
    second = true;
    input.value = 'second query';
    submit();
    await flush();
    // Partial: OpenAlex's two papers are on screen; Crossref is still pending.
    expect(dialog().querySelectorAll('.pmd-research-result').length).toBe(2);
    buttonsNamed(dialog().querySelector('.pmd-research-result')!, 'Cited by')[0]!.click();
    await flush();
    buttonsNamed(dialog(), '← Back to results')[0]!.click();
    expect(dialog().querySelectorAll('.pmd-research-result').length).toBe(2);
  });

  it('hands a paper to Card from URL', async () => {
    openResearch(view, { fetch: fakeFetch().fetch, limiter: noWait(), openExternal: () => {} });
    (dialog().querySelector('.pmd-research-input') as HTMLInputElement).value = 'imaginary levies';
    (dialog().querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    await flush();
    buttonsNamed(dialog().querySelector('.pmd-research-result')!, 'Cut a card')[0]!.click();
    const cfu = document.querySelector('.pmd-cfu-dialog') as HTMLElement;
    expect(cfu).toBeTruthy();
    expect((cfu.querySelector('.pmd-cfu-source') as HTMLTextAreaElement).value).toBe('https://doi.org/10.5555/zz.2025.001');
    (Array.from(cfu.querySelectorAll('button')).find((b) => b.textContent === 'Cancel') as HTMLButtonElement).click();
  });

  it('says it needs the desktop app when there is no fetch path', () => {
    openResearch(view, { fetch: null });
    expect(dialog().querySelector('.pmd-research-status')!.textContent).toContain('available in the desktop app');
    expect((dialog().querySelector('.pmd-research-input') as HTMLInputElement).disabled).toBe(true);
  });

  it('closes on Escape', () => {
    openResearch(view, { fetch: null });
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(dialog()).toBeNull();
  });
});

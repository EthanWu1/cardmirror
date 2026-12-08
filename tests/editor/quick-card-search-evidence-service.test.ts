// @vitest-environment jsdom
/**
 * Search Evidence with the desktop evidence index service (B1): the
 * palette queries the service on every keystroke, coalesced per frame,
 * drops stale replies, pages "show more" from the service, never indexes
 * in the window (no rows held), and falls back to the in-window indexer
 * when the service fails.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { EvidenceIndexOptions, EvidenceIndexResult } from '../../src/editor/evidence-index.js';
import type { EvidenceIndexClient } from '../../src/editor/evidence-search-client.js';
import type {
  EvidenceHit,
  EvidenceIndexStatus,
  EvidencePageParams,
  EvidenceQueryParams,
  EvidenceQueryResult,
} from '../../src/editor/evidence-index-protocol.js';

const hostState = vi.hoisted(() => ({
  files: [] as Array<{ path: string; relPath: string; mtimeMs: number; size: number }>,
}));
const indexer = vi.hoisted(() => ({
  runs: [] as Array<{ opts: EvidenceIndexOptions; resolve: (r: EvidenceIndexResult) => void }>,
}));
const svc = vi.hoisted(() => ({
  client: null as EvidenceIndexClient | null,
}));

vi.mock('../../src/editor/host/index.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../src/editor/host/index.js')>();
  return {
    ...mod,
    getElectronHost: () => ({ readFileAtPath: async () => null, listFilesRecursive: async () => [] }),
  };
});
vi.mock('../../src/editor/file-search-client.js', async () => {
  const { makeFakeFileIndexClient } = await import('./_fake-file-index.js');
  return {
    getFileIndexClient: async () => makeFakeFileIndexClient(hostState),
    setFileIndexClientForTests: () => {},
  };
});
vi.mock('../../src/editor/evidence-search-client.js', () => ({
  getEvidenceIndexClient: async () => svc.client,
  noteEvidenceFileSaved: () => {},
}));
vi.mock('../../src/editor/evidence-index.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../src/editor/evidence-index.js')>();
  return {
    ...mod,
    indexEvidenceFiles: (opts: EvidenceIndexOptions) =>
      new Promise<EvidenceIndexResult>((resolve) => indexer.runs.push({ opts, resolve })),
  };
});

import { quickCardSearchUI } from '../../src/editor/quick-card-search-ui.js';
import { settings } from '../../src/editor/settings.js';

const STATUS: EvidenceIndexStatus = {
  files: 3,
  rows: 500,
  pending: 0,
  corpusFiles: 3,
  synced: true,
  importedIdb: true,
  segments: 1,
};

function hit(text: string, i = 0): EvidenceHit {
  return {
    kind: 'tag',
    filePath: '/root/Aff.cmir',
    fileName: 'Aff',
    relPath: 'Aff.cmir',
    mtimeMs: 3,
    label: text,
    text,
    snippet: text,
    anchor: { quote: text, prefix: '', suffix: '', approxPos: i + 1 },
    from: i + 1,
    to: i + 1 + text.length,
    tier: 1,
  };
}

interface Deferred<T> {
  resolve: (v: T) => void;
  reject: (e: Error) => void;
}

function makeClient() {
  const queries: Array<{ params: EvidenceQueryParams } & Deferred<EvidenceQueryResult>> = [];
  const pages: Array<{ params: EvidencePageParams } & Deferred<EvidenceQueryResult>> = [];
  const changed = new Set<() => void>();
  const cancelled: number[] = [];
  const synced: number[] = [];
  const client: EvidenceIndexClient = {
    sync: async (files) => {
      synced.push(files.length);
      return { queued: 0, removed: 0 };
    },
    saved: async () => {},
    semantic: async () => null,
    query: (params) => new Promise((resolve, reject) => queries.push({ params, resolve, reject })),
    page: (params) => new Promise((resolve, reject) => pages.push({ params, resolve, reject })),
    cancel: (qid) => void cancelled.push(qid),
    status: async () => STATUS,
    importBatch: async () => ({ accepted: 0 }),
    importDone: async () => {},
    onChanged: (h) => {
      changed.add(h);
      return () => changed.delete(h);
    },
    onStatus: () => () => {},
  };
  const reply = (q: { params: EvidenceQueryParams } & Deferred<EvidenceQueryResult>, hits: EvidenceHit[], total = hits.length): void =>
    q.resolve({ qid: q.params.qid, cancelled: false, total, offset: 0, hits, status: STATUS, tookMs: 1 });
  return { client, queries, pages, changed, cancelled, synced, reply };
}

function open(): void {
  quickCardSearchUI.open({ view: null, paneEl: null, runCommand: () => {}, openFilePath: () => {}, mode: 'evidence' });
}
function type(q: string): void {
  const input = document.querySelector<HTMLInputElement>('.pmd-qcs-input')!;
  input.value = q;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}
const settle = (ms = 40): Promise<void> => new Promise((r) => setTimeout(r, ms));
const rowNames = (): string[] =>
  [...document.querySelectorAll('.pmd-qcs-row-name')].map((el) => el.textContent ?? '');

let fake: ReturnType<typeof makeClient>;

beforeEach(() => {
  hostState.files = [{ path: '/root/Aff.cmir', relPath: 'Aff.cmir', mtimeMs: 3, size: 1 }];
  indexer.runs = [];
  fake = makeClient();
  svc.client = fake.client;
  settings.set('fileSearchRoots', ['/root']);
  settings.set('fileSearchExclusions', []);
});

afterEach(() => {
  if (quickCardSearchUI.isOpen()) quickCardSearchUI.close();
  document.body.innerHTML = '';
});

describe('Search Evidence through the index service', () => {
  it('sends one query per frame with the latest text, and never indexes in the window', async () => {
    open();
    await settle();
    type('wa');
    type('war');
    type('warm');
    await settle();
    expect(fake.queries.map((q) => q.params.query)).toEqual(['warm']);
    fake.reply(fake.queries[0]!, [hit('Warming causes extinction')]);
    await settle(0);
    expect(rowNames()).toEqual(['Warming causes extinction']);
    expect(indexer.runs).toHaveLength(0);
    expect(fake.synced).toEqual([1]); // the open synced the corpus listing
  });

  it('keeps one query in flight: typing meanwhile collapses into the next, and the in-flight reply still shows', async () => {
    open();
    await settle();
    type('cl');
    await settle();
    type('cli');
    type('clim');
    type('climate');
    await settle();
    // Nothing new goes out while 'cl' runs: no per-keystroke pile-up.
    expect(fake.queries.map((q) => q.params.query)).toEqual(['cl']);
    fake.reply(fake.queries[0]!, [hit('Clouds'), hit('Clocks', 1)]);
    await settle(0);
    // Shown at once (interim), so the list keeps up with typing...
    expect(rowNames()).toEqual(['Clouds', 'Clocks']);
    // ...and only the LATEST text is sent next.
    expect(fake.queries.map((q) => q.params.query)).toEqual(['cl', 'climate']);
    expect(fake.queries[1]!.params.qid).toBeGreaterThan(fake.queries[0]!.params.qid);
    fake.reply(fake.queries[1]!, [hit('Climate change is real')]);
    await settle(0);
    expect(rowNames()).toEqual(['Climate change is real']);
  });

  it('drops the in-flight reply when the box drops under 2 letters', async () => {
    open();
    await settle();
    type('war');
    await settle();
    const qid = fake.queries[0]!.params.qid;
    type('w');
    expect(fake.cancelled).toContain(qid);
    fake.reply(fake.queries[0]!, [hit('Warming')]);
    await settle(0);
    expect(rowNames()).toEqual([]);
    expect(document.querySelector('.pmd-qcs-empty')!.textContent).toContain('at least 2 letters');
    // Typing again sends a fresh query (the slot was freed).
    type('wa');
    await settle();
    expect(fake.queries.map((q) => q.params.query)).toEqual(['war', 'wa']);
  });

  it('shows keyword hits first, then merges the Meaning-search refinement without moving the selection', async () => {
    const fuses: Array<{ qid: number; resolve: (r: EvidenceQueryResult) => void }> = [];
    fake.client.fuse = (params) => new Promise((resolve) => fuses.push({ qid: params.qid, resolve }));
    open();
    await settle();
    type('warming kills');
    await settle();
    const q0 = fake.queries[0]!;
    q0.resolve({
      qid: q0.params.qid, cancelled: false, total: 2, offset: 0,
      hits: [hit('Warming kills everyone'), hit('Warming kills slowly', 1)],
      status: STATUS, tookMs: 1, semanticPending: true,
    });
    await settle(0);
    // Keyword rows are on screen before any meaning result exists.
    expect(rowNames()).toEqual(['Warming kills everyone', 'Warming kills slowly']);
    expect(fuses.map((f) => f.qid)).toEqual([q0.params.qid]);
    // The person moves to the second row; the refinement lands.
    document.querySelector<HTMLInputElement>('.pmd-qcs-input')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    const meaning: EvidenceHit = { ...hit('Climate change causes extinction', 5), tier: 7, semantic: 'only' };
    fuses[0]!.resolve({
      qid: q0.params.qid, cancelled: false, fused: true, total: 3, offset: 0,
      hits: [hit('Warming kills everyone'), meaning, hit('Warming kills slowly', 1)],
      status: STATUS, tookMs: 1,
    });
    await settle(0);
    expect(rowNames()).toEqual(['Warming kills everyone', 'Climate change causes extinction', 'Warming kills slowly']);
    // Selection followed the row, not the index.
    expect(document.querySelector('.pmd-qcs-row-active .pmd-qcs-row-name')!.textContent).toBe('Warming kills slowly');
  });

  it('an index-change re-run shows only the fused order (no keyword -> fused flip)', async () => {
    const fuses: Array<{ qid: number; resolve: (r: EvidenceQueryResult) => void }> = [];
    fake.client.fuse = (params) => new Promise((resolve) => fuses.push({ qid: params.qid, resolve }));
    open();
    await settle();
    type('warming kills');
    await settle();
    fake.queries[0]!.resolve({ qid: fake.queries[0]!.params.qid, cancelled: false, total: 1, offset: 0, hits: [hit('Shown row')], status: STATUS, tookMs: 1 });
    await settle(0);
    for (const h of fake.changed) h();
    await settle(450);
    const q1 = fake.queries[1]!;
    q1.resolve({ qid: q1.params.qid, cancelled: false, total: 1, offset: 0, hits: [hit('Keyword order row')], status: STATUS, tookMs: 1, semanticPending: true });
    await settle(0);
    // Held back until the fusion answers.
    expect(rowNames()).toEqual(['Shown row']);
    fuses[0]!.resolve({ qid: q1.params.qid, cancelled: false, fused: true, total: 2, offset: 0, hits: [hit('Fused row'), hit('Keyword order row', 1)], status: STATUS, tookMs: 1 });
    await settle(0);
    expect(rowNames()).toEqual(['Fused row', 'Keyword order row']);
    // Nothing to fuse on the next re-run: the keyword page shows after all.
    for (const h of fake.changed) h();
    await settle(450);
    const q2 = fake.queries[2]!;
    q2.resolve({ qid: q2.params.qid, cancelled: false, total: 1, offset: 0, hits: [hit('Plain row')], status: STATUS, tookMs: 1, semanticPending: true });
    await settle(0);
    fuses[1]!.resolve({ qid: q2.params.qid, cancelled: false, fused: false, total: 1, offset: 0, hits: [], status: STATUS, tookMs: 1 });
    await settle(0);
    expect(rowNames()).toEqual(['Plain row']);
  });

  it('skips a Meaning-search refinement once the text moved on', async () => {
    const fuses: Array<{ qid: number; resolve: (r: EvidenceQueryResult) => void }> = [];
    fake.client.fuse = (params) => new Promise((resolve) => fuses.push({ qid: params.qid, resolve }));
    open();
    await settle();
    type('warming kills');
    await settle();
    const q0 = fake.queries[0]!;
    q0.resolve({ qid: q0.params.qid, cancelled: false, total: 1, offset: 0, hits: [hit('Warming kills everyone')], status: STATUS, tookMs: 1, semanticPending: true });
    await settle(0);
    type('warming kills people');
    await settle();
    fuses[0]!.resolve({
      qid: q0.params.qid, cancelled: false, fused: true, total: 1, offset: 0,
      hits: [{ ...hit('Stale meaning row', 9), tier: 7, semantic: 'only' }], status: STATUS, tookMs: 1,
    });
    await settle(0);
    expect(rowNames()).toEqual(['Warming kills everyone']);
    expect(fake.queries.map((q) => q.params.query)).toEqual(['warming kills', 'warming kills people']);
  });

  it('pages "show more" from the service and holds only fetched rows', async () => {
    open();
    await settle();
    type('the');
    await settle();
    const first = Array.from({ length: 50 }, (_x, i) => hit(`Row ${i}`, i));
    fake.reply(fake.queries[0]!, first, 120);
    await settle(0);
    const more = document.querySelector<HTMLElement>('.pmd-qcs-more')!;
    expect(more.textContent).toContain('Showing 50 of 120');
    more.click();
    await settle(0);
    expect(fake.pages).toHaveLength(1);
    expect(fake.pages[0]!.params).toMatchObject({ qid: fake.queries[0]!.params.qid, offset: 50 });
    fake.pages[0]!.resolve({
      qid: fake.pages[0]!.params.qid,
      cancelled: false,
      total: 120,
      offset: 50,
      hits: Array.from({ length: 50 }, (_x, i) => hit(`Row ${50 + i}`, 50 + i)),
      status: STATUS,
      tookMs: 1,
    });
    await settle(0);
    expect(rowNames()).toHaveLength(100);
    expect(rowNames()[99]).toBe('Row 99');
    expect(document.querySelector('.pmd-qcs-more')!.textContent).toContain('Showing 100 of 120');
  });

  it('re-runs the shown query when the index changes', async () => {
    open();
    await settle();
    type('warming');
    await settle();
    fake.reply(fake.queries[0]!, [hit('Old warming row')]);
    await settle(0);
    for (const h of fake.changed) h();
    await settle(450);
    expect(fake.queries).toHaveLength(2);
    expect(fake.queries[1]!.params.query).toBe('warming');
    // The old row stays until the reply lands.
    expect(rowNames()).toEqual(['Old warming row']);
    fake.reply(fake.queries[1]!, [hit('New warming row')]);
    await settle(0);
    expect(rowNames()).toEqual(['New warming row']);
  });

  it('cancels the service query when the palette closes', async () => {
    open();
    await settle();
    type('warming');
    await settle();
    const qid = fake.queries[0]!.params.qid;
    quickCardSearchUI.close();
    expect(fake.cancelled).toContain(qid);
    fake.reply(fake.queries[0]!, [hit('Late')]);
    await settle(0);
    expect(document.querySelector('.pmd-qcs')).toBeNull();
  });

  it('reconnects to the service when it fails, and falls back to the in-window indexer only on a second failure', async () => {
    open();
    await settle();
    type('warming');
    await settle();
    fake.queries[0]!.reject(new Error('evidence-index request timeout'));
    await settle();
    // Reconnected and asked again: no in-window indexing.
    expect(indexer.runs).toHaveLength(0);
    expect(fake.queries.map((q) => q.params.query)).toEqual(['warming', 'warming']);
    fake.reply(fake.queries[1]!, [hit('Warming row')]);
    await settle(0);
    expect(rowNames()).toEqual(['Warming row']);
    type('warmin');
    await settle();
    fake.queries[2]!.reject(new Error('evidence-index port closed'));
    await settle();
    expect(indexer.runs).toHaveLength(1);
  });

  it('falls back when the host has no service', async () => {
    svc.client = null;
    open();
    await settle();
    type('warming');
    await settle();
    expect(fake.queries).toHaveLength(0);
    expect(indexer.runs).toHaveLength(1);
  });

  it('badges meaning-only rows and shows the meaning index progress', async () => {
    open();
    await settle();
    type('warming kills');
    await settle();
    const meaning: EvidenceHit = { ...hit('Climate change causes extinction', 1), tier: 7, semantic: 'only' };
    const fused: EvidenceHit = { ...hit('Warming kills slowly', 2), tier: 4, semantic: 'both' };
    const status: EvidenceIndexStatus = {
      ...STATUS,
      semantic: { state: 'indexing', enabled: true, downloadPct: 100, embedded: 42, cards: 100, indexPct: 42, modelMB: 23 },
    };
    fake.queries[0]!.resolve({
      qid: fake.queries[0]!.params.qid,
      cancelled: false,
      total: 3,
      offset: 0,
      hits: [hit('Warming kills everyone'), fused, meaning],
      status,
      tookMs: 1,
    });
    await settle(0);
    const rows = [...document.querySelectorAll('.pmd-qcs-row')];
    expect(rows).toHaveLength(3);
    const badged = rows.map((r) => !!r.querySelector('.pmd-qcs-meaning-badge'));
    expect(badged).toEqual([false, false, true]);
    expect(rows[2]!.querySelector('.pmd-qcs-meaning-badge')!.textContent).toBe('meaning match');
    expect(document.querySelector('.pmd-qcs-hints')!.textContent).toContain('Meaning index 42%');
  });
});

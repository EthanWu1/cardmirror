/**
 * B2: the window that owns the boot warmup keeps the evidence index
 * service synced instead of indexing itself — one-time import of the old
 * IndexedDB cache (before the first sync, in bounded batches), the corpus
 * listing, and a re-sync when the file index or the folder settings change.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { EvidenceIndexClient } from '../../src/editor/evidence-search-client.js';
import type { EvidenceSearchRow } from '../../src/editor/file-search.js';

const state = vi.hoisted(() => ({
  files: [] as Array<{ path: string; relPath: string; mtimeMs: number; size: number }>,
  cache: new Map<string, { path: string; mtimeMs: number; rows: unknown[] }>(),
  fileIndexChanged: [] as Array<() => void>,
  client: null as unknown,
}));

vi.mock('../../src/editor/evidence-search-client.js', () => ({
  // The resync re-acquires the client (a restarted service has a new port).
  getEvidenceIndexClient: async () => state.client,
}));

vi.mock('../../src/editor/file-search-client.js', async () => {
  const { makeFakeFileIndexClient } = await import('./_fake-file-index.js');
  return {
    getFileIndexClient: async () => {
      const c = makeFakeFileIndexClient(state);
      return {
        ...c,
        onChanged: (h: () => void) => {
          state.fileIndexChanged.push(h);
          return () => {};
        },
      };
    },
  };
});
vi.mock('../../src/editor/evidence-cache.js', () => ({
  loadEvidenceCacheVersions: async () => new Map([...state.cache].map(([p, e]) => [p, e.mtimeMs])),
  loadEvidenceCacheEntry: async (p: string) => state.cache.get(p) ?? null,
}));

import { runEvidenceServiceSync, stopKeepingSynced } from '../../src/editor/evidence-service-sync.js';
import { settings } from '../../src/editor/settings.js';

const electron = { listFilesRecursive: async () => [], readFileAtPath: async () => null } as never;

function row(path: string): EvidenceSearchRow {
  return {
    kind: 'tag',
    filePath: path,
    fileName: 'x',
    relPath: 'x.cmir',
    mtimeMs: 1,
    label: 'l',
    text: 't',
    snippet: '',
    anchor: { quote: 't', prefix: '', suffix: '', approxPos: 1 },
    from: 1,
    to: 2,
  };
}

function fakeClient(importedIdb: boolean) {
  const calls: string[] = [];
  const batches: number[] = [];
  const syncs: number[] = [];
  const client: EvidenceIndexClient = {
    sync: async (files) => {
      calls.push('sync');
      syncs.push(files.length);
      return { queued: files.length, removed: 0 };
    },
    saved: async () => {},
    semantic: async () => null,
    query: async () => {
      throw new Error('unused');
    },
    page: async () => {
      throw new Error('unused');
    },
    cancel: () => {},
    status: async () => ({ files: 0, rows: 0, pending: 0, corpusFiles: 0, synced: false, importedIdb, segments: 0 }),
    importBatch: async (entries) => {
      calls.push('importBatch');
      batches.push(entries.length);
      return { accepted: entries.length };
    },
    importDone: async () => void calls.push('importDone'),
    onChanged: () => () => {},
    onStatus: () => () => {},
  };
  state.client = client;
  return { client, calls, batches, syncs };
}

beforeEach(() => {
  stopKeepingSynced();
  state.files = Array.from({ length: 3 }, (_x, i) => ({ path: `/root/f${i}.cmir`, relPath: `f${i}.cmir`, mtimeMs: 10 + i, size: 5 }));
  state.cache = new Map(
    Array.from({ length: 60 }, (_x, i) => [`/root/c${i}.cmir`, { path: `/root/c${i}.cmir`, mtimeMs: 5, rows: [row(`/root/c${i}.cmir`)] }]),
  );
  state.fileIndexChanged = [];
  settings.set('fileSearchRoots', ['/root']);
  settings.set('fileSearchExclusions', []);
});

describe('evidence service sync (B2)', () => {
  it('imports the old cache once, in batches, before the first sync', async () => {
    const fake = fakeClient(false);
    expect(await runEvidenceServiceSync(electron, fake.client)).toBe(true);
    expect(fake.calls).toEqual(['importBatch', 'importBatch', 'importBatch', 'importDone', 'sync']);
    expect(fake.batches).toEqual([25, 25, 10]);
    expect(fake.syncs).toEqual([3]);
  });

  it('skips the import once the service has it', async () => {
    const fake = fakeClient(true);
    await runEvidenceServiceSync(electron, fake.client);
    expect(fake.calls).toEqual(['sync']);
  });

  it('re-syncs when the file index changes or the folders change', async () => {
    vi.useFakeTimers();
    try {
      const fake = fakeClient(true);
      await runEvidenceServiceSync(electron, fake.client);
      state.files.push({ path: '/root/new.cmir', relPath: 'new.cmir', mtimeMs: 99, size: 5 });
      for (const h of state.fileIndexChanged) h();
      for (const h of state.fileIndexChanged) h(); // a burst coalesces
      await vi.advanceTimersByTimeAsync(2000);
      expect(fake.syncs).toEqual([3, 4]);
      settings.set('fileSearchExclusions', ['/root/new.cmir']);
      await vi.advanceTimersByTimeAsync(2000);
      expect(fake.syncs).toEqual([3, 4, 3]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does nothing without search folders', async () => {
    settings.set('fileSearchRoots', []);
    const fake = fakeClient(false);
    expect(await runEvidenceServiceSync(electron, fake.client)).toBe(false);
    expect(fake.calls).toEqual([]);
  });
});

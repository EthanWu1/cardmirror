/**
 * The shared evidence indexer's cache rules (2026-10 search audit):
 *
 *   - mtime 0 means the listing had no version for a file. Rows parsed
 *     under it used to be cached AND served as a hit for the next mtime-0
 *     lookup, so an edited file stayed stale for as long as the index
 *     service was unavailable.
 *   - The boot warmup (cacheOnly) only exists to fill the persistent
 *     cache; it used to also fill every window's in-memory cache, up to
 *     ~0.5 GB per window, even if Search Evidence was never opened.
 *   - Two runs (the warmup and the palette) parsing the same uncached file
 *     at once now share one parse.
 *
 * Runs on the main-thread fallback (no Worker in this environment) with no
 * IndexedDB, so only the in-memory cache is in play.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import {
  __resetEvidenceIndexForTests,
  cachedEvidenceRows,
  indexEvidenceFiles,
  type EvidenceIndexHost,
} from '../../src/editor/evidence-index.js';
import { makeFileEntry, type EvidenceSearchRow, type FileEntry } from '../../src/editor/file-search.js';

function rowFor(entry: FileEntry): EvidenceSearchRow {
  return {
    kind: 'tag',
    filePath: entry.path,
    fileName: entry.name,
    relPath: entry.relPath,
    mtimeMs: entry.mtimeMs,
    label: 'Warming causes extinction',
    text: 'Warming causes extinction',
    snippet: '',
    anchor: { quote: 'Warming', prefix: '', suffix: '', approxPos: 0 },
    from: 1,
    to: 26,
  };
}

const host: EvidenceIndexHost = {
  readFileAtPath: async () => ({ bytes: new Uint8Array([1]), format: 'cmir' }),
};

function counter() {
  const parsed: string[] = [];
  return {
    parsed,
    indexFileOnMain: async (entry: FileEntry) => {
      parsed.push(entry.path);
      return [rowFor(entry)];
    },
  };
}

beforeEach(() => {
  __resetEvidenceIndexForTests();
});

describe('evidence indexer cache rules', () => {
  it('caches a versioned file once and serves it as a hit', async () => {
    const file = makeFileEntry('/lib/a.cmir', 'a.cmir', 5);
    const c = counter();
    const first = await indexEvidenceFiles({ files: [file], host, indexFileOnMain: c.indexFileOnMain });
    const second = await indexEvidenceFiles({ files: [file], host, indexFileOnMain: c.indexFileOnMain });
    expect(c.parsed).toEqual(['/lib/a.cmir']);
    expect(first.rows).toHaveLength(1);
    expect(second.rows).toHaveLength(1);
  });

  it('never caches or serves an unversioned (mtime 0) file', async () => {
    const file = makeFileEntry('/lib/a.cmir', 'a.cmir', 0);
    const c = counter();
    await indexEvidenceFiles({ files: [file], host, indexFileOnMain: c.indexFileOnMain });
    expect(cachedEvidenceRows(file.path, 0)).toBeNull();
    const again = await indexEvidenceFiles({ files: [file], host, indexFileOnMain: c.indexFileOnMain });
    // Re-parsed (fresh content), and still shown.
    expect(c.parsed).toEqual(['/lib/a.cmir', '/lib/a.cmir']);
    expect(again.rows).toHaveLength(1);
  });

  it('a cacheOnly (warmup) run holds nothing in memory and skips unversioned files', async () => {
    const versioned = makeFileEntry('/lib/a.cmir', 'a.cmir', 5);
    const unversioned = makeFileEntry('/lib/b.cmir', 'b.cmir', 0);
    const c = counter();
    const res = await indexEvidenceFiles({
      files: [versioned, unversioned],
      host,
      cacheOnly: true,
      indexFileOnMain: c.indexFileOnMain,
    });
    expect(res.rows).toEqual([]);
    expect(c.parsed).toEqual(['/lib/a.cmir']);
    expect(cachedEvidenceRows(versioned.path, 5)).toBeNull();
  });

  it('skips a file past the byte cap without reading it', async () => {
    const big = { ...makeFileEntry('/lib/big.docx', 'big.docx', 5), size: 200 * 1024 * 1024 };
    let reads = 0;
    const c = counter();
    await indexEvidenceFiles({
      files: [big],
      host: {
        readFileAtPath: async () => {
          reads++;
          return { bytes: new Uint8Array([1]), format: 'docx' };
        },
      },
      indexFileOnMain: c.indexFileOnMain,
    });
    expect(reads).toBe(0);
    expect(c.parsed).toEqual([]);
  });

  it('two concurrent runs parse each uncached file once', async () => {
    const files = [makeFileEntry('/lib/a.cmir', 'a.cmir', 5), makeFileEntry('/lib/b.cmir', 'b.cmir', 7)];
    const c = counter();
    const slowHost: EvidenceIndexHost = {
      readFileAtPath: () =>
        new Promise((resolve) => setTimeout(() => resolve({ bytes: new Uint8Array([1]), format: 'cmir' }), 5)),
    };
    const [warm, palette] = await Promise.all([
      indexEvidenceFiles({ files, host: slowHost, cacheOnly: true, concurrency: 1, indexFileOnMain: c.indexFileOnMain }),
      indexEvidenceFiles({ files, host: slowHost, concurrency: 1, indexFileOnMain: c.indexFileOnMain }),
    ]);
    expect(c.parsed.sort()).toEqual(['/lib/a.cmir', '/lib/b.cmir']);
    expect(warm.rows).toEqual([]);
    expect(palette.rows.map((r) => r.filePath).sort()).toEqual(['/lib/a.cmir', '/lib/b.cmir']);
  });

  it('a warm walk yields instead of running the whole corpus in one task', async () => {
    const files = Array.from({ length: 4000 }, (_u, i) => makeFileEntry(`/lib/${i}.cmir`, `${i}.cmir`, 5));
    const c = counter();
    await indexEvidenceFiles({ files, host, concurrency: 1, indexFileOnMain: c.indexFileOnMain });
    // Everything is cached now. Count how many macrotasks the cache-hit
    // walk spans by ticking a timer alongside it.
    let ticks = 0;
    let running = true;
    const tick = (): void => {
      if (!running) return;
      ticks++;
      setTimeout(tick, 0);
    };
    setTimeout(tick, 0);
    let progressCalls = 0;
    await indexEvidenceFiles({
      files,
      host,
      concurrency: 1,
      indexFileOnMain: c.indexFileOnMain,
      // A deliberately slow progress consumer (like a re-search per tick).
      onProgress: () => {
        progressCalls++;
        const until = Date.now() + 1;
        while (Date.now() < until) {
          /* burn ~1 ms */
        }
      },
    });
    running = false;
    expect(c.parsed).toHaveLength(4000); // first run only
    expect(progressCalls).toBeGreaterThan(100);
    expect(ticks).toBeGreaterThan(1);
  });
});

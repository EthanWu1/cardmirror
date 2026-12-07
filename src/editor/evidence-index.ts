/**
 * Parallel evidence indexer — shared by the search palette and the
 * background boot warmup.
 *
 * Why this exists: the palette used to index the corpus SERIALLY — read
 * one file, hand it to a single worker, await it, sleep 40 ms, repeat.
 * On a real library that is minutes ("Search Evidence never finishes",
 * field 2026-07-19). This module instead:
 *   - runs a POOL of workers (one per core, capped) so N files parse at
 *     once, off the main thread;
 *   - reads file bytes concurrently (the read, not the parse, is the
 *     cost on cloud-placeholder files);
 *   - hits the in-memory + persistent caches first, so a warm library is
 *     effectively free;
 *   - streams rows back as they arrive for progressive display.
 *
 * The persistent cache (evidence-cache.ts) plus the boot warmup mean the
 * palette usually opens with everything already indexed.
 */

import type {
  EvidenceSearchRow,
  FileEntry,
  OpenableFileFormat,
  EvidenceExtractLimits,
} from './file-search.js';
import { createEvidenceIndexWorker } from './evidence-index-worker-loader.js';
import {
  loadAllEvidenceCache,
  loadEvidenceCacheEntry,
  loadEvidenceCacheVersions,
  pruneEvidenceCache,
  saveEvidenceCacheEntry,
} from './evidence-cache.js';

interface EvidenceIndexRequest {
  type: 'index-evidence-file';
  jobId: number;
  entry: FileEntry;
  bytes: Uint8Array;
  format: OpenableFileFormat;
  /** Per-file row allowance; must mirror evidence-index-worker.ts. */
  limits?: EvidenceExtractLimits;
}

interface EvidenceIndexSuccess {
  type: 'evidence-file-indexed';
  jobId: number;
  rows: EvidenceSearchRow[];
}

interface EvidenceIndexFailure {
  type: 'evidence-file-error';
  jobId: number;
  message: string;
}

type EvidenceIndexResponse = EvidenceIndexSuccess | EvidenceIndexFailure;

/** In-memory rows keyed by path, version-stamped by mtime. Shared across
 *  the palette and the warmup so neither re-parses the other's work. */
interface WarmEntry {
  mtimeMs: number;
  rows: EvidenceSearchRow[];
}
const memCache = new Map<string, WarmEntry>();
/** Running count of rows held in `memCache`. The cache is the SECOND place
 *  rows accumulate (the per-run array is the first), and it persists for the
 *  life of the window — leaving it unbounded meant a big library filled the
 *  renderer's heap and crashed it seconds after opening Search Evidence
 *  (field bug 2026-07-19). Raised 50,000 -> 200,000 alongside the slimmer-rows
 *  change (2026-07-20): that cut roughly 4x off the average row's retained
 *  bytes (dropped eager textLower/searchText/snippet duplicates, capped
 *  anchor.quote), so the SAME ~500-600 MB ceiling now holds ~4x more rows —
 *  this raises the cap to actually spend that headroom on corpus coverage
 *  instead of leaving it unused ("doesn't go through everything", field
 *  2026-07-20). Row size shrank; row COUNT cap hadn't moved until now. */
let memCacheRows = 0;
const MEM_CACHE_MAX_ROWS = 200_000;

function rememberRows(path: string, mtimeMs: number, rows: EvidenceSearchRow[]): void {
  const existing = memCache.get(path);
  if (existing) memCacheRows -= existing.rows.length;
  // Past the budget, keep serving what we have rather than growing: the
  // uncached files still index on demand, just without a warm hit.
  if (memCacheRows + rows.length > MEM_CACHE_MAX_ROWS) {
    if (existing) memCache.delete(path);
    return;
  }
  memCache.set(path, { mtimeMs, rows });
  memCacheRows += rows.length;
}

let cacheHydrated: Promise<void> | null = null;
/** Load the persistent index into the in-memory cache once. Bounded both to
 *  `livePaths` and to a row budget, so a huge stale store can never balloon
 *  renderer memory. */
export function hydrateEvidenceCache(livePaths: ReadonlySet<string>): Promise<void> {
  return (cacheHydrated ??= loadAllEvidenceCache(livePaths, MEM_CACHE_MAX_ROWS)
    .then((persisted) => {
      for (const entry of persisted.values()) {
        if (memCacheRows >= MEM_CACHE_MAX_ROWS) break;
        // Unversioned (mtime 0) entries from older builds can never hit.
        if (!(entry.mtimeMs > 0)) continue;
        if (!memCache.has(entry.path)) rememberRows(entry.path, entry.mtimeMs, entry.rows);
      }
    })
    .catch(() => {}));
}

export function cachedEvidenceRows(path: string, mtimeMs: number): EvidenceSearchRow[] | null {
  // mtime 0 means the listing had no version for the file (index service
  // unavailable or not scanned yet): never a hit, so nothing unversioned
  // is ever served as fresh. `searchText` is NOT filled here — this runs
  // for every cached file in one pass, and the search scan memoizes it
  // lazily, chunk by chunk.
  if (!(mtimeMs > 0)) return null;
  const hit = memCache.get(path);
  if (!hit || hit.mtimeMs !== mtimeMs) return null;
  return hit.rows;
}

/** Parses in flight across ALL runs, so the palette and the boot warmup
 *  (or two palette runs) never read + parse the same file twice at once:
 *  the later run awaits the earlier one's result. Keyed by path, version
 *  and per-file allowance (rows parsed under a different allowance are a
 *  different result). */
const inflightParses = new Map<string, Promise<EvidenceSearchRow[] | null>>();

/** Test-only: drop the in-memory cache and the hydration memo so each test
 *  starts from a clean slate (the memo is process-global by design). */
export function __resetEvidenceIndexForTests(): void {
  memCache.clear();
  memCacheRows = 0;
  cacheHydrated = null;
  inflightParses.clear();
}

// ── Timeouts / caps (mirrored from the palette's earlier constants) ──
export const EVIDENCE_FILE_READ_TIMEOUT_MS = 20_000;
export const EVIDENCE_INDEX_TIMEOUT_MS = 30_000;
/** Per-file byte cap. A docx expands to many times its on-disk size once
 *  parsed into a ProseMirror doc, so this bounds the PEAK of a single parse,
 *  not just the read. Real debate files sit well under this. */
export const EVIDENCE_MAX_FILE_BYTES = 24 * 1024 * 1024;
/** Hard default row bound. EVERY textblock becomes a row — including full
 *  card bodies, which carry `text` + a bounded anchor, so a row averages
 *  roughly 2-3 KB post-slimming (was ~11 KB before dropping the eager
 *  textLower/searchText/snippet duplicates and capping anchor.quote,
 *  2026-07-20). An unbounded run therefore still grows into gigabytes and
 *  takes the renderer down: omitting `maxTotalRows` used to mean Infinity,
 *  which is exactly how the boot warmup crashed the app (field bug
 *  2026-07-19). Raised 50,000 -> 200,000 to match the slimmer rows — same
 *  memory ceiling, ~4x more of the corpus actually indexed. Callers may
 *  lower this, never raise it past this ceiling. */
export const EVIDENCE_DEFAULT_MAX_ROWS = 200_000;

/** The per-file allowance, sized so the WHOLE corpus fits the global budget.
 *
 *  This is the fix for "it only searches ~600 of my 1700 files". The budget is
 *  a hard bound on rows held in memory (a row costs roughly 0.7-2 KB), and the
 *  indexer stops walking once it is spent — so if files are allowed to consume
 *  it unevenly, the corpus is truncated partway and every later file is
 *  silently unsearchable. Dividing it up front means every file gets indexed;
 *  a small library of big files still gets a deep allowance each, and a large
 *  library trades depth for covering all of it.
 *
 *  `maxRows` counts EVERY kind. Capping only body rows left tags and cites
 *  unbounded, which is how one 400-card file could emit 800 rows regardless. */
export function perFileBudget(
  fileCount: number,
  maxRows: number,
): { maxRows: number; maxBodyRows: number } {
  const share = Math.floor(maxRows / Math.max(1, fileCount));
  const rows = Math.max(PER_FILE_ROWS_FLOOR, Math.min(PER_FILE_ROWS_CEILING, share));
  // Bodies may take most of a generous allowance but never all of it, so a
  // file's tags and cites always survive.
  return { maxRows: rows, maxBodyRows: Math.max(1, Math.floor(rows * 0.6)) };
}
/** Never index fewer rows than this from a file — below it a file is present
 *  in name only. A corpus large enough to hit this floor will exceed the
 *  global budget, and the indexer's own cap remains the backstop. */
const PER_FILE_ROWS_FLOOR = 60;
/** Never index more than this from one file, so a single pathological
 *  document still cannot dominate the run. */
const PER_FILE_ROWS_CEILING = 20_000;
const TIMEOUT_ERROR = 'evidence-index-timeout';
/** Longest synchronous stretch of cache hits before the walk yields a
 *  turn, so input and paint keep flowing while a warm corpus loads. */
const SYNC_SLICE_MS = 12;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(TIMEOUT_ERROR)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

/** How many workers to run: one per core, minus one for the main thread,
 *  capped low. Each in-flight worker holds a fully parsed document, so the
 *  cap bounds PEAK memory as much as it bounds CPU. */
function poolSize(): number {
  const cores = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4;
  return Math.max(1, Math.min(cores - 1, 3));
}

function cloneTransferableBytes(bytes: Uint8Array): Uint8Array {
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  return new Uint8Array(buffer);
}

/** One RPC round-trip to a worker. A worker handles one job at a time; the
 *  pool loop below never dispatches two jobs to the same worker at once. */
let jobCounter = 0;
function indexInWorker(
  worker: Worker,
  entry: FileEntry,
  bytes: Uint8Array,
  format: OpenableFileFormat,
  limits: EvidenceExtractLimits,
): Promise<EvidenceSearchRow[]> {
  const jobId = ++jobCounter;
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      worker.removeEventListener('message', onMessage);
      worker.removeEventListener('error', onError);
      worker.removeEventListener('messageerror', onMessageError);
    };
    const onMessage = (event: MessageEvent<EvidenceIndexResponse>): void => {
      const response = event.data;
      if (!response || response.jobId !== jobId) return;
      cleanup();
      if (response.type === 'evidence-file-indexed') resolve(response.rows);
      else reject(new Error(response.message || 'Could not index evidence file.'));
    };
    const onError = (event: ErrorEvent): void => {
      cleanup();
      reject(event.error instanceof Error ? event.error : new Error(event.message));
    };
    const onMessageError = (): void => {
      cleanup();
      reject(new Error('Could not transfer evidence file to the index worker.'));
    };
    worker.addEventListener('message', onMessage);
    worker.addEventListener('error', onError);
    worker.addEventListener('messageerror', onMessageError);
    const transfer = cloneTransferableBytes(bytes);
    const request: EvidenceIndexRequest = {
      type: 'index-evidence-file',
      jobId,
      entry,
      bytes: transfer,
      format,
      limits,
    };
    worker.postMessage(request, [transfer.buffer]);
  });
}

export interface EvidenceIndexHost {
  readFileAtPath(path: string): Promise<{ bytes: Uint8Array; format: OpenableFileFormat } | null>;
}

export interface EvidenceIndexOptions {
  files: readonly FileEntry[];
  host: EvidenceIndexHost;
  /** Aborts the run when it flips true (palette closed / re-scan). */
  isAborted?: () => boolean;
  /** Called as batches of rows arrive, with running progress. */
  onProgress?: (rows: EvidenceSearchRow[], done: number, total: number) => void;
  /** Stop indexing past this many rows (memory bound). */
  maxTotalRows?: number;
  /** Cache-population run (the boot warmup): parse + persist every file
   *  the on-disk cache lacks, and nothing more. It never hydrates or fills
   *  the in-memory cache (a window that never opens Search Evidence must
   *  not hold the corpus — that was up to ~0.5 GB per window), decides
   *  "already cached" from the persisted versions' keys alone, skips files
   *  with no version (mtime 0 can't be cached), and doesn't stop at the
   *  row cap. The returned `rows` is left empty; callers that need rows
   *  must omit this. */
  cacheOnly?: boolean;
  /** Cap the pool (tests pass 1 for determinism). */
  concurrency?: number;
  /** Main-thread indexer used when Web Workers are unavailable (jsdom /
   *  tests, and as a defensive fallback). In production Electron the worker
   *  pool is used and this is never called. Returning null skips the file. */
  indexFileOnMain?: (
    entry: FileEntry,
    bytes: Uint8Array,
    format: OpenableFileFormat,
    limits: EvidenceExtractLimits,
  ) => Promise<EvidenceSearchRow[] | null>;
}

export interface EvidenceIndexResult {
  rows: EvidenceSearchRow[];
  truncated: boolean;
}

/** Index `files` into evidence rows using a worker pool, honoring the
 *  caches. Resolves with the full row set (also delivered incrementally
 *  via onProgress). Safe to run from the palette or the boot warmup. */
export async function indexEvidenceFiles(opts: EvidenceIndexOptions): Promise<EvidenceIndexResult> {
  const { files, host } = opts;
  const isAborted = opts.isAborted ?? (() => false);
  const cacheOnly = opts.cacheOnly ?? false;
  // Never unbounded — see EVIDENCE_DEFAULT_MAX_ROWS. In cacheOnly mode the
  // returned array stays empty and nothing is held in memory, so the row
  // cap doesn't gate the walk.
  const maxRows = Math.min(opts.maxTotalRows ?? EVIDENCE_DEFAULT_MAX_ROWS, EVIDENCE_DEFAULT_MAX_ROWS);
  const total = files.length;
  // Sized once per run: every file in this run gets the same fair share.
  const fileBudget = perFileBudget(files.length, maxRows);

  // A palette run serves rows, so it hydrates the in-memory cache (once per
  // window). A cacheOnly run never does — see the option's note. Both read
  // the persisted versions' keys: the warmup to skip what is cached, the
  // palette to load a persisted-but-not-hydrated file by key (hydration ran
  // before the warmup wrote it, or the row budget stopped it) instead of
  // re-parsing it.
  if (!cacheOnly) await hydrateEvidenceCache(new Set(files.map((f) => f.path)));
  if (isAborted()) return { rows: [], truncated: false };
  const versions = await loadEvidenceCacheVersions();
  if (isAborted()) return { rows: [], truncated: false };

  const rows: EvidenceSearchRow[] = [];
  let done = 0;
  let truncated = false;
  let sinceProgress = 0;
  /** Append up to the remaining row budget. Checking the cap only BETWEEN
   *  files would let one pathological file blow past it by its own row count,
   *  so the clip happens here — the cap is a hard bound, not a checkpoint. */
  const pushBounded = (source: readonly EvidenceSearchRow[]): void => {
    const room = maxRows - rows.length;
    if (room <= 0) {
      truncated = true;
      return;
    }
    if (source.length > room) {
      for (let i = 0; i < room; i++) rows.push(source[i]!);
      truncated = true;
      return;
    }
    for (const row of source) rows.push(row);
  };
  const reportMaybe = (force = false): void => {
    if (!opts.onProgress) return;
    sinceProgress++;
    if (force || sinceProgress >= 8) {
      sinceProgress = 0;
      opts.onProgress(rows, done, total);
    }
  };

  // Workers are created lazily and reused across the whole run; a wedged
  // worker (timeout) is replaced so the next file doesn't inherit the jam.
  // Where Workers are unavailable (jsdom/tests), fall back to the injected
  // main-thread indexer.
  const workersAvailable = typeof Worker !== 'undefined';
  const workerCount = Math.max(1, opts.concurrency ?? poolSize());
  const workers: (Worker | null)[] = new Array(workerCount).fill(null);
  const workerFor = (slot: number): Worker | null => {
    if (!workersAvailable) return null;
    if (workers[slot]) return workers[slot];
    try {
      workers[slot] = createEvidenceIndexWorker();
    } catch {
      workers[slot] = null;
    }
    return workers[slot];
  };

  /** A file's persisted rows when the store holds this exact version but
   *  the in-memory cache doesn't (one keyed read, no parse). */
  const persistedRows = async (entry: FileEntry): Promise<EvidenceSearchRow[] | null> => {
    if (!(entry.mtimeMs > 0) || versions.get(entry.path) !== entry.mtimeMs) return null;
    const hit = await loadEvidenceCacheEntry(entry.path);
    if (!hit || hit.mtimeMs !== entry.mtimeMs) return null;
    rememberRows(entry.path, entry.mtimeMs, hit.rows);
    return hit.rows;
  };

  /** Read + parse one file (bytes off disk, rows out of a worker). Once
   *  the read lands the parse always finishes, so a run that joined this
   *  job through `inflightParses` never sees it cut short by the owning
   *  run's abort. Null when the file vanished. */
  const readAndParse = async (
    entry: FileEntry,
    worker: Worker | null,
  ): Promise<EvidenceSearchRow[] | null> => {
    const file = await withTimeout(host.readFileAtPath(entry.path), EVIDENCE_FILE_READ_TIMEOUT_MS);
    if (!file) return null;
    return worker
      ? await withTimeout(
          indexInWorker(worker, entry, file.bytes, file.format, fileBudget),
          EVIDENCE_INDEX_TIMEOUT_MS,
        )
      : ((await opts.indexFileOnMain!(entry, file.bytes, file.format, fileBudget)) ?? []);
  };

  // Cache hits and skips never await, so on a warm library one slot would
  // otherwise walk the whole corpus (and every progress callback) in ONE
  // task — a multi-second freeze. Slice the walk instead.
  const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  let sliceStart = now();
  const yieldIfLong = async (): Promise<void> => {
    if (now() - sliceStart < SYNC_SLICE_MS) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    sliceStart = now();
  };

  let cursor = 0;
  const runSlot = async (slot: number): Promise<void> => {
    for (;;) {
      // The row cap stops a normal run once the searchable set is full; a
      // cacheOnly warmup keeps going (it accumulates nothing) so the whole
      // corpus reaches the persistent cache.
      if (isAborted() || (!cacheOnly && rows.length >= maxRows)) {
        if (!cacheOnly && rows.length >= maxRows) truncated = true;
        return;
      }
      const index = cursor++;
      if (index >= files.length) return;
      const entry = files[index]!;
      done++;
      // mtime 0 = unversioned (see cachedEvidenceRows): parsed for display,
      // never cached, and not worth a cache-population run's time at all.
      const cacheable = entry.mtimeMs > 0;

      if (cacheOnly) {
        if (
          !cacheable ||
          versions.get(entry.path) === entry.mtimeMs ||
          memCache.get(entry.path)?.mtimeMs === entry.mtimeMs
        ) {
          reportMaybe();
          await yieldIfLong();
          continue;
        }
      } else {
        const cached = cachedEvidenceRows(entry.path, entry.mtimeMs) ?? (await persistedRows(entry));
        if (cached) {
          pushBounded(cached);
          reportMaybe();
          await yieldIfLong();
          continue;
        }
      }
      if (typeof entry.size === 'number' && entry.size > EVIDENCE_MAX_FILE_BYTES) {
        reportMaybe();
        await yieldIfLong();
        continue;
      }
      const key = cacheable ? `${entry.path}\u0000${entry.mtimeMs}\u0000${fileBudget.maxRows}` : null;
      const shared = key ? inflightParses.get(key) : undefined;
      const worker = shared ? null : workerFor(slot);
      if (!shared && !worker && !opts.indexFileOnMain) {
        reportMaybe();
        continue; // no worker and no fallback — nothing can parse this file
      }
      try {
        let extracted: EvidenceSearchRow[] | null;
        if (shared) {
          extracted = await shared;
        } else {
          const job = readAndParse(entry, worker);
          if (key) {
            inflightParses.set(key, job);
            const settle = (): void => {
              if (inflightParses.get(key) === job) inflightParses.delete(key);
            };
            job.then(settle, settle);
          }
          extracted = await job;
          // The run that parsed it persists it, exactly once.
          if (extracted && cacheable) saveEvidenceCacheEntry(entry.path, entry.mtimeMs, extracted);
        }
        sliceStart = now();
        if (!extracted) {
          reportMaybe();
          continue;
        }
        if (!cacheOnly) {
          if (cacheable) rememberRows(entry.path, entry.mtimeMs, extracted);
          pushBounded(extracted);
        }
        reportMaybe();
      } catch (err) {
        // Only the run that owns the job owns its (wedged) worker.
        if (!shared && err instanceof Error && err.message === TIMEOUT_ERROR) {
          workers[slot]?.terminate();
          workers[slot] = null; // replaced on next workerFor()
        }
        reportMaybe();
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, (_unused, slot) => runSlot(slot)));

  for (const w of workers) w?.terminate();
  if (opts.onProgress) opts.onProgress(rows, done, total);
  if (!isAborted() && files.length > 0) pruneEvidenceCache(new Set(files.map((f) => f.path)));
  return { rows, truncated };
}

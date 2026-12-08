/**
 * Evidence index service CORE — pure Node, no Electron.
 *
 * Owns the persistent, segmented inverted index of every evidence row in
 * the user's search folders (userData/evidence-index/v1) and answers Search
 * Evidence queries against it, so the renderer never holds the corpus: it
 * sends a query and gets back one page of ranked rows.
 *
 *   - Store: immutable segments (segment.ts) named by an atomically
 *     replaced manifest.json (temp + fsync + rename). Superseded or deleted
 *     files are TOMBSTONED (recorded per segment in the manifest) rather
 *     than rewritten; compaction merges small segments and rewrites mostly
 *     dead ones in the background.
 *   - Ingestion: `sync` diffs the corpus listing against the index and
 *     queues new/changed files (deleted ones are tombstoned at once);
 *     `notifySaved` puts files the app just wrote at the front. Files are
 *     parsed by the injected `parse` (a worker_threads pool in the
 *     service), batched, and flushed as new segments.
 *   - Import: rows from the renderer's old IndexedDB cache are accepted as
 *     PARTIAL files (searchable at once, re-parsed later at low priority
 *     for full coverage).
 *   - Queries: query.ts, per client session; a newer qid cancels an older
 *     query mid-flight, and each session keeps its last result for paging.
 *
 * The utilityProcess entry (service.ts) is a thin port shim over this.
 */

import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import {
  evidenceSnippet,
} from '../../../../src/editor/evidence-tier.js';
import {
  fileFormat,
  makeFileEntry,
  type EvidenceExtractLimits,
  type EvidenceSearchRow,
  type FileEntry,
  type OpenableFileFormat,
} from '../../../../src/editor/file-search.js';
import type {
  EvidenceCorpusFile,
  EvidenceFuseParams,
  EvidenceHit,
  EvidenceImportEntry,
  EvidenceIndexStatus,
  EvidencePageParams,
  EvidenceQueryParams,
  EvidenceQueryResult,
  EvidenceSyncResult,
} from '../../../../src/editor/evidence-index-protocol.js';
import {
  EVIDENCE_KINDS,
  SegmentBuilder,
  closeSegment,
  fileMeta,
  liveRowCount,
  loadSegment,
  readAllRecords,
  readRecord,
  rowKindName,
  segIdxPath,
  segRecPath,
  tombstoneFile,
  writeAtomic,
  type IndexRowInput,
  type SegFileMeta,
  type Segment,
} from './segment.js';
import { pageRefs, preparePage, runQuery, topRefsByKind, type QueryResult } from './query.js';
import {
  HEADINGS_MAX_PER_QUERY,
  HEADINGS_MAX_QUERIES,
  type EvidenceHeadingHit,
  type EvidenceHeadingsParams,
  type EvidenceHeadingsResult,
} from '../../../../src/editor/evidence-headings-protocol.js';
import { tokenizeQuery } from '../../../../src/editor/evidence-tier.js';
import { buildHybrid, pageHybrid, type HybridRef, type HybridResult, type SemHit } from './semantic/hybrid.js';
import type { SemanticHook } from './semantic/engine.js';
import type {
  EvidenceEmbedParams,
  EvidenceEmbedResult,
  SemanticConfig,
  SemanticStatus,
} from '../../../../src/editor/evidence-index-protocol.js';

/** Context the core hands its Meaning-search engine. */
export interface SemanticContext {
  getSegments(): readonly Segment[];
  onStatus(): void;
  onChanged(): void;
}

/** A query answers with keywords at once; its Meaning-search half starts
 *  only once the text has been still this long (a newer keystroke cancels
 *  it before anything is embedded), so typing never queues stale query
 *  embeddings on the one embed worker. */
export const SEMANTIC_DEBOUNCE_MS = 150;
/** How long `fuse` waits for the semantic half before giving up (the
 *  keyword page is already on screen). */
export const SEMANTIC_QUERY_TIMEOUT_MS = 2500;
/** Records kept decoded for re-materializing (typing a phrase shows the
 *  same top rows keystroke after keystroke). */
const RECORD_CACHE_MAX = 4000;

/** Per-file extraction allowance for the service. The renderer index had
 *  to split a 200k-row budget across the whole corpus; the service keeps
 *  rows out of the renderer, so each file gets a fixed, deeper allowance. */
export const SERVICE_EXTRACT_LIMITS: EvidenceExtractLimits = { maxRows: 1500, maxBodyRows: 150 };
/** Files past this are not parsed (same cap as the renderer indexer). */
export const SERVICE_MAX_FILE_BYTES = 24 * 1024 * 1024;
/** Text / label trimmed to this many chars in a hit (display only). */
const HIT_TEXT_MAX = 400;

export interface ParseJob {
  entry: FileEntry;
  bytes: Uint8Array;
  format: OpenableFileFormat;
  limits: EvidenceExtractLimits;
}

export interface EvidenceIndexCoreOptions {
  /** userData; the index lives in <dataDir>/evidence-index/v1. */
  dataDir: string;
  /** Parse one file's bytes into rows. Throwing marks this version as
   *  unparseable (indexed with no rows until it changes). */
  parse(job: ParseJob): Promise<EvidenceSearchRow[]>;
  /** Parallel parses (the pool size). Default 2. */
  concurrency?: number;
  onChanged?(): void;
  onStatus?(status: EvidenceIndexStatus): void;
  /** Flush a batch once it holds this many rows. Default 20000. */
  flushRows?: number;
  /** ...or this long after its first file arrived. Default 1500 ms. */
  flushDelayMs?: number;
  /** Grace before a replaced segment's files are deleted (a cached query
   *  result may still page through it). Default 30 s. */
  retireDelayMs?: number;
  /** Compaction thresholds (tests lower them). */
  compaction?: { smallRows?: number; maxSmall?: number; maxMergedRows?: number; deadRatio?: number };
  /** Meaning search (absent: keyword search only). */
  semantic?(ctx: SemanticContext): SemanticHook;
  /** Default SEMANTIC_QUERY_TIMEOUT_MS. */
  semanticTimeoutMs?: number;
  /** Default SEMANTIC_DEBOUNCE_MS. */
  semanticDebounceMs?: number;
}

interface Manifest {
  v: 1;
  nextId: number;
  segments: Array<{ id: number; dead: number[] }>;
  importedIdb: boolean;
}

interface LiveRef {
  seg: Segment;
  fileIdx: number;
}

interface BatchEntry {
  meta: SegFileMeta;
  rows: IndexRowInput[];
}

interface SessionResult {
  kw: QueryResult;
  /** Keyword + meaning fusion; null = the keyword order as is. */
  hybrid: HybridResult | null;
}

interface Session {
  latest: number;
  cancelledUpTo: number;
  result: SessionResult | null;
  resultQid: number;
  /** The Meaning-search half of query `qid`, running after its keyword
   *  reply went out (collected by `fuse`). */
  sem: { qid: number; hits: Promise<SemHit[] | null> } | null;
}

const PRIO_LOW = 0; // partial (imported) files: re-parse for full coverage
const PRIO_NORMAL = 1; // new / changed files
const PRIO_SAVED = 2; // files the app just wrote

export interface EvidenceIndexCore {
  readonly ready: Promise<void>;
  sync(files: EvidenceCorpusFile[]): Promise<EvidenceSyncResult>;
  notifySaved(paths: string[]): Promise<void>;
  query(session: string, params: EvidenceQueryParams): Promise<EvidenceQueryResult>;
  /** The Meaning-search refinement of the session's latest query. */
  fuse(session: string, params: EvidenceFuseParams): Promise<EvidenceQueryResult>;
  page(session: string, params: EvidencePageParams): Promise<EvidenceQueryResult>;
  cancel(session: string, qid: number): void;
  /** Heading / tag / analytic rows only (Flow's "From your files"); a
   *  separate qid line per session, so it never cancels `query`. */
  headings(session: string, params: EvidenceHeadingsParams): Promise<EvidenceHeadingsResult>;
  closeSession(session: string): void;
  status(): EvidenceIndexStatus;
  importEntries(entries: EvidenceImportEntry[]): Promise<{ accepted: number }>;
  importDone(): Promise<void>;
  /** Turn Meaning search on or off (no-op status when there is none). */
  configureSemantic(cfg: SemanticConfig): Promise<SemanticStatus | null>;
  /** Vectors of short texts with the Meaning model; null when it is off,
   *  not ready, or absent. */
  embed(params: EvidenceEmbedParams): Promise<EvidenceEmbedResult | null>;
  /** Resolves when nothing is queued, parsing, flushing or compacting. */
  idle(): Promise<void>;
  close(): Promise<void>;
}

function toInputRows(rows: readonly EvidenceSearchRow[]): IndexRowInput[] {
  return rows.map((r) => ({
    kind: r.kind,
    label: r.label ?? '',
    text: r.text ?? '',
    anchor: r.anchor,
    from: r.from,
    to: r.to,
  }));
}

function trimText(s: string): string {
  return s.length > HIT_TEXT_MAX ? `${s.slice(0, HIT_TEXT_MAX - 1)}…` : s;
}

const setImmediateP = (): Promise<void> => new Promise((r) => setImmediate(r));

export function createEvidenceIndexCore(opts: EvidenceIndexCoreOptions): EvidenceIndexCore {
  const dir = path.join(opts.dataDir, 'evidence-index', 'v1');
  const manifestPath = path.join(dir, 'manifest.json');
  const concurrency = Math.max(1, opts.concurrency ?? 2);
  const flushRows = opts.flushRows ?? 20_000;
  const flushDelayMs = opts.flushDelayMs ?? 1500;
  const retireDelayMs = opts.retireDelayMs ?? 30_000;
  const smallRows = opts.compaction?.smallRows ?? 20_000;
  const maxSmall = opts.compaction?.maxSmall ?? 6;
  const maxMergedRows = opts.compaction?.maxMergedRows ?? 100_000;
  const deadRatio = opts.compaction?.deadRatio ?? 0.4;

  let manifest: Manifest = { v: 1, nextId: 1, segments: [], importedIdb: false };
  let segments: Segment[] = [];
  const live = new Map<string, LiveRef>();
  let corpus: Map<string, EvidenceCorpusFile> | null = null;
  const queuePrio = new Map<string, number>();
  const queues: string[][] = [[], [], []];
  const inFlight = new Map<string, number>(); // path -> mtime being parsed
  let batch: BatchEntry[] = [];
  let batchRows = 0;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let work: Promise<void> = Promise.resolve(); // serialized flush / compaction
  let workPending = 0;
  let closed = false;
  const sessions = new Map<string, Session>();
  const idleWaiters: Array<() => void> = [];
  const retireTimers = new Set<ReturnType<typeof setTimeout>>();
  let statusTimer: ReturnType<typeof setTimeout> | null = null;
  const semanticTimeoutMs = opts.semanticTimeoutMs ?? SEMANTIC_QUERY_TIMEOUT_MS;
  const semanticDebounceMs = opts.semanticDebounceMs ?? SEMANTIC_DEBOUNCE_MS;
  /** Decoded records by segment id + row (an LRU; a retired segment's
   *  entries just age out — ids are never reused). */
  const recordCache = new Map<string, ReturnType<typeof readRecord>>();
  /** One mutator at a time per keyword result: a page's sliced phrase
   *  classification (preparePage) and fuse's buildHybrid both classify
   *  the same pending rows, and must not interleave across a yield. */
  const kwLocks = new WeakMap<QueryResult, Promise<unknown>>();
  function exclusive<T>(kw: QueryResult, fn: () => Promise<T>): Promise<T> {
    const prev = kwLocks.get(kw) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    kwLocks.set(kw, run.catch(() => {}));
    return run;
  }
  function cachedRecord(seg: Segment, row: number): ReturnType<typeof readRecord> {
    const key = `${seg.id}:${row}`;
    let rec = recordCache.get(key);
    if (rec) {
      recordCache.delete(key);
    } else {
      rec = readRecord(seg, row);
      if (recordCache.size >= RECORD_CACHE_MAX) recordCache.delete(recordCache.keys().next().value!);
    }
    recordCache.set(key, rec);
    return rec;
  }
  const semantic: SemanticHook | null =
    opts.semantic?.({
      getSegments: () => segments,
      onStatus: () => emitStatusSoon(),
      onChanged: () => emitChanged(),
    }) ?? null;

  // ── persistence ──────────────────────────────────────────────────────

  async function writeManifest(): Promise<void> {
    manifest.segments = segments.map((s) => {
      const dead: number[] = [];
      for (let i = 0; i < s.dead.length; i++) if (s.dead[i]) dead.push(i);
      return { id: s.id, dead };
    });
    await writeAtomic(manifestPath, JSON.stringify(manifest));
  }

  async function load(): Promise<void> {
    await fsp.mkdir(dir, { recursive: true });
    let raw: Manifest | null = null;
    try {
      const parsed = JSON.parse(await fsp.readFile(manifestPath, 'utf8')) as Manifest;
      if (parsed && parsed.v === 1 && Array.isArray(parsed.segments)) raw = parsed;
    } catch {
      raw = null; // missing or unreadable: start empty (files re-parse)
    }
    let dirty = false;
    if (raw) {
      manifest = { v: 1, nextId: Math.max(1, raw.nextId | 0), segments: [], importedIdb: !!raw.importedIdb };
      for (const entry of raw.segments) {
        try {
          const seg = loadSegment(dir, entry.id);
          for (const i of entry.dead ?? []) if (i >= 0 && i < seg.files.length) tombstoneFile(seg, i);
          segments.push(seg);
          manifest.nextId = Math.max(manifest.nextId, entry.id + 1);
        } catch {
          dirty = true; // unreadable segment: dropped; its files re-parse on sync
        }
      }
    }
    // Live map: newest segment wins; older copies of a path are tombstoned.
    for (const seg of segments) {
      seg.files.forEach((f, i) => {
        if (seg.dead[i]) return;
        const prev = live.get(f.path);
        if (prev) {
          tombstoneFile(prev.seg, prev.fileIdx);
          dirty = true;
        }
        live.set(f.path, { seg, fileIdx: i });
      });
    }
    // Garbage: segment files the manifest does not name, and stale temps.
    const keep = new Set<string>(['manifest.json']);
    for (const s of segments) {
      keep.add(path.basename(segIdxPath(dir, s.id)));
      keep.add(path.basename(segRecPath(dir, s.id)));
    }
    for (const name of await fsp.readdir(dir).catch(() => [] as string[])) {
      if (!keep.has(name)) await fsp.rm(path.join(dir, name), { force: true }).catch(() => {});
    }
    if (dirty || !raw) await writeManifest();
  }

  const ready = load().catch(() => {
    /* an unusable directory leaves an empty in-memory index */
  });

  // ── status / notifications ───────────────────────────────────────────

  function pendingCount(): number {
    return queuePrio.size + inFlight.size + deferred.size;
  }

  function status(): EvidenceIndexStatus {
    let rows = 0;
    for (const s of segments) rows += liveRowCount(s);
    return {
      files: live.size,
      rows,
      pending: pendingCount(),
      corpusFiles: corpus?.size ?? 0,
      synced: corpus !== null,
      importedIdb: manifest.importedIdb,
      segments: segments.length,
      ...(semantic ? { semantic: semantic.status() } : {}),
    };
  }

  function emitStatusSoon(): void {
    if (!opts.onStatus || statusTimer) return;
    statusTimer = setTimeout(() => {
      statusTimer = null;
      if (!closed) opts.onStatus?.(status());
    }, 250);
  }

  function emitChanged(): void {
    if (closed) return;
    opts.onChanged?.();
    emitStatusSoon();
  }

  /** The segments or tombstones changed (Meaning search re-maps cards). */
  function indexChanged(): void {
    semantic?.invalidate();
    emitChanged();
  }

  function checkIdle(): void {
    if (pendingCount() > 0 || batch.length > 0 || workPending > 0) return;
    while (idleWaiters.length) idleWaiters.shift()!();
  }

  // ── queue ────────────────────────────────────────────────────────────

  function enqueue(p: string, prio: number): void {
    const cur = queuePrio.get(p);
    if (cur !== undefined && cur >= prio) return;
    queuePrio.set(p, prio);
    queues[prio]!.push(p);
  }

  /** Paths queued while a job for them was already running: re-queued
   *  (at their priority) when that job finishes, never run concurrently. */
  const deferred = new Map<string, number>();

  function takeNext(): string | null {
    for (let prio = PRIO_SAVED; prio >= PRIO_LOW; prio--) {
      const q = queues[prio]!;
      while (q.length) {
        const p = q.shift()!;
        if (queuePrio.get(p) !== prio) continue;
        queuePrio.delete(p);
        if (inFlight.has(p)) {
          deferred.set(p, Math.max(prio, deferred.get(p) ?? prio));
          continue;
        }
        return p;
      }
    }
    return null;
  }

  /** A FULL parse of this version waits in the batch (or is flushing). */
  function batchHas(p: string, mtimeMs: number): boolean {
    const hit = (b: BatchEntry): boolean => b.meta.path === p && b.meta.mtimeMs === mtimeMs && !b.meta.partial;
    return batch.some(hit) || flushing.some(hit);
  }
  /** Entries taken out of `batch` by the flush in progress. */
  let flushing: BatchEntry[] = [];

  /** Is this exact version already indexed (fully) or on its way? */
  function upToDate(f: EvidenceCorpusFile): boolean {
    if (inFlight.get(f.path) === f.mtimeMs || batchHas(f.path, f.mtimeMs)) return true;
    const ref = live.get(f.path);
    if (!ref) return false;
    const meta = ref.seg.files[ref.fileIdx]!;
    return meta.mtimeMs === f.mtimeMs && !meta.partial;
  }

  function pump(): void {
    if (closed) return;
    while (inFlight.size < concurrency) {
      const p = takeNext();
      if (p === null) break;
      void runJob(p);
    }
    checkIdle();
  }

  async function statFile(p: string): Promise<{ mtimeMs: number; size: number } | null> {
    try {
      const st = await fsp.stat(p);
      return st.isFile() ? { mtimeMs: st.mtimeMs, size: st.size } : null;
    } catch {
      return null;
    }
  }

  async function runJob(p: string): Promise<void> {
    // Claim the slot before the first await, or pump() would start every
    // queued job at once. -1 = version not known yet.
    inFlight.set(p, -1);
    const listed = corpus?.get(p);
    const st = await statFile(p);
    if (!st) {
      inFlight.delete(p);
      // Gone (or unreadable right now): drop it from the index.
      if (live.has(p) && (!corpus || !corpus.has(p) || !fs.existsSync(p))) removePaths([p]);
      return void finishJob(p);
    }
    const ref = live.get(p);
    const relPath = listed?.relPath ?? (ref ? ref.seg.files[ref.fileIdx]!.relPath : path.basename(p));
    if (ref) {
      const meta = ref.seg.files[ref.fileIdx]!;
      if (meta.mtimeMs === st.mtimeMs && !meta.partial) {
        inFlight.delete(p);
        return void finishJob(p);
      }
    }
    inFlight.set(p, st.mtimeMs);
    const entry = { path: p, relPath, mtimeMs: st.mtimeMs, size: st.size };
    const meta = fileMeta(entry);
    let rows: IndexRowInput[] = [];
    const kind = fileFormat(p);
    if (kind === 'cmflow' || st.size > SERVICE_MAX_FILE_BYTES) {
      rows = []; // indexed with no rows: nothing searchable / too big
    } else {
      let bytes: Uint8Array;
      try {
        bytes = await fsp.readFile(p);
      } catch {
        // Locked / mid-sync: not indexed; the next sync retries it.
        inFlight.delete(p);
        return void finishJob(p);
      }
      try {
        const parsed = await opts.parse({
          entry: makeFileEntry(p, relPath, st.mtimeMs),
          bytes,
          format: kind,
          limits: SERVICE_EXTRACT_LIMITS,
        });
        rows = toInputRows(parsed);
        if (parsed[0]?.fileName) meta.fileName = parsed[0].fileName;
      } catch {
        rows = []; // unparseable at this version
      }
    }
    inFlight.delete(p);
    if (!closed) addToBatch({ meta, rows });
    finishJob(p);
  }

  function finishJob(p: string): void {
    const again = deferred.get(p);
    if (again !== undefined) {
      deferred.delete(p);
      enqueue(p, again);
    }
    emitStatusSoon();
    pump();
  }

  // ── batching / flushing ──────────────────────────────────────────────

  function addToBatch(entry: BatchEntry): void {
    const listed = corpus?.get(entry.meta.path)?.mtimeMs;
    const prev = batch.find((b) => b.meta.path === entry.meta.path);
    if (prev && listed !== entry.meta.mtimeMs && (prev.meta.mtimeMs === listed || prev.meta.mtimeMs > entry.meta.mtimeMs)) {
      return; // a newer (or the current) version is already waiting
    }
    batch = batch.filter((b) => b.meta.path !== entry.meta.path);
    batch.push(entry);
    batchRows += entry.rows.length;
    if (batchRows >= flushRows || pendingCount() === 0) scheduleFlush(0);
    else scheduleFlush(flushDelayMs);
  }

  function scheduleFlush(delay: number): void {
    if (flushTimer) {
      if (delay > 0) return;
      clearTimeout(flushTimer);
    }
    flushTimer = setTimeout(() => {
      flushTimer = null;
      enqueueWork(flush);
    }, delay);
  }

  function enqueueWork(fn: () => Promise<void>): void {
    workPending++;
    work = work
      .then(fn)
      .catch(() => {})
      .finally(() => {
        workPending--;
        checkIdle();
      });
  }

  async function flush(): Promise<void> {
    if (batch.length === 0 || closed) return;
    const entries = batch;
    batch = [];
    batchRows = 0;
    flushing = entries;
    try {
      await flushEntries(entries);
    } catch {
      // Not installed (e.g. a transient rename failure): put the entries
      // back, unless a newer copy arrived meanwhile, and retry later.
      for (const e of entries) {
        if (!batch.some((b) => b.meta.path === e.meta.path)) {
          batch.push(e);
          batchRows += e.rows.length;
        }
      }
      if (!closed) scheduleFlush(5000);
    } finally {
      flushing = [];
    }
  }

  async function flushEntries(entries: BatchEntry[]): Promise<void> {
    const builder = new SegmentBuilder();
    let slice = performance.now();
    for (const e of entries) {
      builder.addFile(e.meta, e.rows);
      if (performance.now() - slice > 8) {
        await setImmediateP();
        slice = performance.now();
      }
    }
    const id = manifest.nextId++;
    const seg = await builder.write(dir, id);
    if (closed) return;
    // Install (synchronous): supersede older copies; a file deleted from
    // the corpus while it was being parsed is dead on arrival.
    seg.files.forEach((f, i) => {
      if (corpus && !corpus.has(f.path)) {
        tombstoneFile(seg, i);
        return;
      }
      const prev = live.get(f.path);
      if (prev) {
        const pm = prev.seg.files[prev.fileIdx]!;
        // The copy matching the listing's CURRENT version wins (an mtime
        // can go backwards: an older file copied over a newer one). With
        // no listing yet, the newer mtime wins. A partial (imported) copy
        // never displaces a full one of the same version.
        const want = corpus?.get(f.path)?.mtimeMs;
        const loses =
          (f.partial && !pm.partial && pm.mtimeMs === f.mtimeMs) ||
          (want !== undefined
            ? f.mtimeMs !== want && pm.mtimeMs === want
            : pm.mtimeMs > f.mtimeMs && !pm.partial);
        if (loses) {
          tombstoneFile(seg, i);
          return;
        }
        tombstoneFile(prev.seg, prev.fileIdx);
      }
      live.set(f.path, { seg, fileIdx: i });
    });
    segments = [...segments, seg];
    await writeManifest();
    indexChanged();
    planCompaction();
  }

  // ── compaction ───────────────────────────────────────────────────────

  function planCompaction(): void {
    if (closed) return;
    const empty = segments.filter((s) => liveRowCount(s) === 0 && s.files.every((_f, i) => s.dead[i]));
    const small = segments
      .filter((s) => !empty.includes(s) && liveRowCount(s) < smallRows)
      .sort((a, b) => liveRowCount(a) - liveRowCount(b));
    const groups: Segment[][] = [];
    if (small.length >= maxSmall) {
      const group: Segment[] = [];
      let rows = 0;
      for (const s of small) {
        if (group.length >= 2 && rows + liveRowCount(s) > maxMergedRows) break;
        group.push(s);
        rows += liveRowCount(s);
      }
      if (group.length >= 2) groups.push(group);
    }
    for (const s of segments) {
      if (empty.includes(s) || groups.some((g) => g.includes(s))) continue;
      if (s.rowCount > 0 && s.deadRows / s.rowCount > deadRatio) groups.push([s]);
    }
    if (empty.length === 0 && groups.length === 0) return;
    enqueueWork(async () => {
      if (empty.length) await replaceSegments(empty, null);
      for (const g of groups) {
        if (g.every((s) => segments.includes(s))) await mergeSegments(g);
      }
    });
  }

  async function mergeSegments(group: Segment[]): Promise<void> {
    const builder = new SegmentBuilder();
    const origin: Array<{ seg: Segment; fileIdx: number }> = [];
    let slice = performance.now();
    for (const seg of group) {
      const rec = readAllRecords(seg);
      for (let fi = 0; fi < seg.files.length; fi++) {
        if (seg.dead[fi]) continue;
        const f = seg.files[fi]!;
        const rows: IndexRowInput[] = [];
        for (let r = f.rowStart; r < f.rowEnd; r++) {
          const rr = rec(r);
          rows.push({
            kind: rowKindName(seg, r),
            label: rr.label,
            text: rr.text,
            anchor: rr.anchor,
            from: seg.rowFrom[r]!,
            to: seg.rowTo[r]!,
          });
        }
        builder.addFile(
          {
            path: f.path,
            relPath: f.relPath,
            fileName: f.fileName,
            dir: f.dir,
            mtimeMs: f.mtimeMs,
            size: f.size,
            partial: f.partial,
          },
          rows,
        );
        origin.push({ seg, fileIdx: fi });
        if (performance.now() - slice > 8) {
          await setImmediateP();
          slice = performance.now();
        }
      }
    }
    if (closed) return;
    const id = manifest.nextId++;
    const merged = await builder.write(dir, id);
    if (closed) return;
    await replaceSegments(group, merged, origin);
  }

  /** Swap `old` segments for `merged` (or just drop them), remapping live
   *  refs that still point into them; anything that changed meanwhile is
   *  dead on arrival in the merged copy. */
  async function replaceSegments(
    old: Segment[],
    merged: Segment | null,
    origin: Array<{ seg: Segment; fileIdx: number }> = [],
  ): Promise<void> {
    if (merged) {
      merged.files.forEach((f, i) => {
        const from = origin[i]!;
        const cur = live.get(f.path);
        if (cur && cur.seg === from.seg && cur.fileIdx === from.fileIdx) {
          live.set(f.path, { seg: merged, fileIdx: i });
        } else {
          tombstoneFile(merged, i);
        }
      });
    }
    const oldSet = new Set(old);
    segments = [...segments.filter((s) => !oldSet.has(s)), ...(merged ? [merged] : [])].sort(
      (a, b) => a.id - b.id,
    );
    await writeManifest();
    for (const sess of sessions.values()) {
      const r = sess.result;
      if (r && (r.kw.segments.some((x) => oldSet.has(x)) || r.hybrid?.segments.some((x) => oldSet.has(x)))) {
        sess.result = null;
        sess.resultQid = 0;
      }
    }
    for (const s of old) await retire(s);
    indexChanged();
  }

  async function retire(seg: Segment): Promise<void> {
    const drop = async (): Promise<void> => {
      closeSegment(seg);
      await fsp.rm(segIdxPath(dir, seg.id), { force: true }).catch(() => {});
      await fsp.rm(segRecPath(dir, seg.id), { force: true }).catch(() => {});
    };
    if (retireDelayMs <= 0) return drop();
    const t = setTimeout(() => {
      retireTimers.delete(t);
      void drop();
    }, retireDelayMs);
    retireTimers.add(t);
  }

  // ── corpus changes ───────────────────────────────────────────────────

  function removePaths(paths: readonly string[]): number {
    let removed = 0;
    for (const p of paths) {
      const ref = live.get(p);
      if (!ref) continue;
      tombstoneFile(ref.seg, ref.fileIdx);
      live.delete(p);
      removed++;
    }
    if (removed) {
      enqueueWork(async () => {
        await writeManifest();
        indexChanged();
        planCompaction();
      });
    }
    return removed;
  }

  async function sync(files: EvidenceCorpusFile[]): Promise<EvidenceSyncResult> {
    await ready;
    const next = new Map<string, EvidenceCorpusFile>();
    for (const f of files) {
      const kind = fileFormat(f.path);
      if (kind !== 'cmir' && kind !== 'docx') continue;
      next.set(f.path, { ...f });
    }
    // Unversioned entries (the renderer walked a root the file index has
    // not listed yet): stat them here.
    const unknown = [...next.values()].filter((f) => !(f.mtimeMs > 0));
    for (let i = 0; i < unknown.length; i += 64) {
      await Promise.all(
        unknown.slice(i, i + 64).map(async (f) => {
          const st = await statFile(f.path);
          if (st) {
            f.mtimeMs = st.mtimeMs;
            f.size = st.size;
          } else {
            next.delete(f.path);
          }
        }),
      );
    }
    // A path missing from the listing is dropped only when the disk confirms
    // it: the file still exists (excluded or out of the roots now), or it is
    // gone from a folder that is still there. A folder that cannot be read at
    // all (an unplugged drive, an offline cloud folder) keeps its rows until
    // it comes back, so a flaky mount never empties the index.
    const missing = [...live.keys()].filter((p) => !next.has(p));
    const gone: string[] = [];
    for (let i = 0; i < missing.length; i += 64) {
      const checked = await Promise.all(
        missing.slice(i, i + 64).map(async (p) => {
          if (await statFile(p)) return p;
          try {
            await fsp.stat(path.dirname(p));
            return p;
          } catch {
            return null;
          }
        }),
      );
      for (const p of checked) if (p) gone.push(p);
    }
    const goneSet = new Set(gone);
    const unreachable = new Set<string>();
    for (const p of missing) {
      if (goneSet.has(p)) continue;
      const ref = live.get(p)!;
      const meta = ref.seg.files[ref.fileIdx]!;
      next.set(p, { path: p, relPath: meta.relPath, mtimeMs: meta.mtimeMs, size: meta.size });
      unreachable.add(p);
    }
    corpus = next;
    for (const p of gone) queuePrio.delete(p);
    batch = batch.filter((b) => next.has(b.meta.path));
    const removed = removePaths(gone);
    let queued = 0;
    for (const f of next.values()) {
      // Can't be read right now: keep its rows, don't try to re-parse it.
      if (unreachable.has(f.path) || upToDate(f)) continue;
      const ref = live.get(f.path);
      const partialSame = ref && ref.seg.files[ref.fileIdx]!.partial && ref.seg.files[ref.fileIdx]!.mtimeMs === f.mtimeMs;
      enqueue(f.path, partialSame ? PRIO_LOW : PRIO_NORMAL);
      queued++;
    }
    emitStatusSoon();
    pump();
    return { queued, removed };
  }

  async function notifySaved(paths: string[]): Promise<void> {
    await ready;
    for (const p of paths) {
      const kind = fileFormat(p);
      if (kind !== 'cmir' && kind !== 'docx') continue;
      const listed = corpus?.get(p);
      if (!listed && !live.has(p)) continue; // outside the search folders
      const st = await statFile(p);
      if (!st) continue;
      if (listed) {
        listed.mtimeMs = st.mtimeMs;
        listed.size = st.size;
        if (upToDate(listed)) continue;
      }
      enqueue(p, PRIO_SAVED);
    }
    pump();
  }

  // ── import of the old renderer cache ─────────────────────────────────

  async function importEntries(entries: EvidenceImportEntry[]): Promise<{ accepted: number }> {
    await ready;
    let accepted = 0;
    for (const e of entries) {
      if (!e || typeof e.path !== 'string' || !Array.isArray(e.rows) || !(e.mtimeMs > 0)) continue;
      const listed = corpus?.get(e.path);
      if (corpus && (!listed || listed.mtimeMs !== e.mtimeMs)) continue; // stale or gone
      if (
        live.has(e.path) ||
        inFlight.has(e.path) ||
        batch.some((b) => b.meta.path === e.path) ||
        flushing.some((b) => b.meta.path === e.path)
      ) {
        continue;
      }
      const first = e.rows[0];
      const relPath = listed?.relPath ?? first?.relPath ?? path.basename(e.path);
      const meta = fileMeta({ path: e.path, relPath, mtimeMs: e.mtimeMs, size: listed?.size ?? 0 }, true, first?.fileName);
      batch.push({ meta, rows: toInputRows(e.rows) });
      batchRows += e.rows.length;
      accepted++;
      if (listed) enqueue(e.path, PRIO_LOW);
    }
    if (accepted) scheduleFlush(batchRows >= flushRows ? 0 : 200);
    pump();
    return { accepted };
  }

  async function importDone(): Promise<void> {
    await ready;
    manifest.importedIdb = true;
    // Install the imported rows now (so the sync that follows sees them as
    // partial live files), then persist the flag. Not awaited: the work
    // chain may be busy compacting.
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    enqueueWork(flush);
    enqueueWork(writeManifest);
  }

  // ── queries ──────────────────────────────────────────────────────────

  function sessionOf(id: string): Session {
    let s = sessions.get(id);
    if (!s) {
      s = { latest: 0, cancelledUpTo: 0, result: null, resultQid: 0, sem: null };
      sessions.set(id, s);
    }
    return s;
  }

  function materialize(res: SessionResult, offset: number, limit: number): EvidenceHit[] {
    const hits: EvidenceHit[] = [];
    const refs: HybridRef[] = res.hybrid ? pageHybrid(res.hybrid, offset, limit) : pageRefs(res.kw, offset, limit);
    for (const ref of refs) {
      const { seg, row } = ref;
      const rec = cachedRecord(seg, row);
      const f = seg.files[seg.rowFile[row]!]!;
      hits.push({
        kind: rowKindName(seg, row),
        filePath: f.path,
        fileName: f.fileName,
        relPath: f.relPath,
        mtimeMs: f.mtimeMs,
        label: trimText(rec.label),
        text: trimText(rec.text),
        snippet: evidenceSnippet(rec.text, res.kw.query),
        anchor: rec.anchor,
        from: seg.rowFrom[row]!,
        to: seg.rowTo[row]!,
        tier: ref.tier,
        ...(ref.semantic ? { semantic: ref.semantic } : {}),
      });
    }
    return hits;
  }

  const totalOf = (r: SessionResult): number => (r.hybrid ? r.hybrid.total : r.kw.total);

  function cancelledResult(qid: number, t0: number): EvidenceQueryResult {
    return { qid, cancelled: true, total: 0, offset: 0, hits: [], status: status(), tookMs: performance.now() - t0 };
  }

  /** The semantic half of a query: started once the text has been still
   *  for `semanticDebounceMs` (null if a newer query came first), and null
   *  after `semanticTimeoutMs`. Never awaited by the keyword reply. */
  function semanticHits(query: string, aborted: () => boolean): Promise<SemHit[] | null> {
    if (!semantic) return Promise.resolve(null);
    let timer: ReturnType<typeof setTimeout> | null = null;
    const run = new Promise<void>((r) => setTimeout(r, semanticDebounceMs)).then(() =>
      aborted() ? null : semantic.search(query, aborted),
    );
    return Promise.race([
      run.catch(() => null),
      new Promise<null>((r) => {
        timer = setTimeout(() => r(null), semanticDebounceMs + semanticTimeoutMs);
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  async function query(session: string, params: EvidenceQueryParams): Promise<EvidenceQueryResult> {
    const t0 = performance.now();
    const s = sessionOf(session);
    const qid = params.qid;
    if (qid <= s.cancelledUpTo || qid < s.latest) return cancelledResult(qid, t0);
    s.latest = qid;
    s.sem = null;
    await ready;
    const aborted = (): boolean => closed || s.latest !== qid || qid <= s.cancelledUpTo;
    if (aborted()) return cancelledResult(qid, t0);
    // Keywords answer now; Meaning search (if it has anything to say about
    // this text) runs behind, debounced, and is collected by `fuse`.
    const wantsSem = !!semantic && (semantic.wants?.(params.query) ?? true);
    if (wantsSem) {
      const hits = semanticHits(params.query, aborted);
      hits.catch(() => {}); // collected (or not) by fuse
      s.sem = { qid, hits };
    }
    const ctl = { aborted, yieldNow: setImmediateP };
    const kw = await runQuery(segments, params.query, ctl);
    if (!kw || aborted()) return cancelledResult(qid, t0);
    const limit = Math.max(0, params.limit | 0);
    if (!(await preparePage(kw, 0, limit, ctl))) return cancelledResult(qid, t0);
    const res: SessionResult = { kw, hybrid: null };
    let hits: EvidenceHit[];
    try {
      hits = materialize(res, 0, limit);
    } catch {
      return cancelledResult(qid, t0); // a segment was retired under us
    }
    s.result = res;
    s.resultQid = qid;
    return {
      qid,
      cancelled: false,
      total: totalOf(res),
      offset: 0,
      hits,
      status: status(),
      tookMs: performance.now() - t0,
      ...(wantsSem ? { semanticPending: true } : {}),
    };
  }

  async function fuse(session: string, params: EvidenceFuseParams): Promise<EvidenceQueryResult> {
    const t0 = performance.now();
    const s = sessionOf(session);
    const qid = params.qid;
    const pending = s.sem;
    if (!pending || pending.qid !== qid) return cancelledResult(qid, t0);
    const sem = await pending.hits.catch(() => null);
    const res = s.result;
    if (closed || s.latest !== qid || s.resultQid !== qid || !res) return cancelledResult(qid, t0);
    if (s.sem === pending) s.sem = null;
    const unchanged = (): EvidenceQueryResult => ({
      qid,
      cancelled: false,
      fused: false,
      total: totalOf(res),
      offset: 0,
      hits: [],
      status: status(),
      tookMs: performance.now() - t0,
    });
    if (!sem?.length || res.hybrid) return unchanged();
    // buildHybrid classifies pending phrase rows: never in the middle of a
    // page's sliced classification of the same result.
    let hybrid: HybridResult | null = null;
    let failed = false;
    await exclusive(res.kw, async () => {
      if (closed || s.result !== res) return;
      try {
        hybrid = buildHybrid(res.kw, sem);
      } catch {
        failed = true; // a segment went away under the fusion: keywords only
      }
    });
    if (closed || s.latest !== qid || s.result !== res) return cancelledResult(qid, t0);
    if (failed) return unchanged();
    if (!hybrid) return unchanged(); // nothing to fuse (e.g. too many strong rows)
    const fused: SessionResult = { kw: res.kw, hybrid };
    let hits: EvidenceHit[];
    try {
      hits = materialize(fused, 0, Math.max(0, params.limit | 0));
    } catch {
      return unchanged();
    }
    s.result = fused;
    return { qid, cancelled: false, fused: true, total: totalOf(fused), offset: 0, hits, status: status(), tookMs: performance.now() - t0 };
  }

  async function page(session: string, params: EvidencePageParams): Promise<EvidenceQueryResult> {
    const t0 = performance.now();
    const s = sessionOf(session);
    const result = s.result;
    if (!result || s.resultQid !== params.qid) return cancelledResult(params.qid, t0);
    const limit = Math.max(0, params.limit | 0);
    if (!result.hybrid) {
      const ctl = { aborted: () => closed || s.resultQid !== params.qid, yieldNow: setImmediateP };
      const ok = await exclusive(result.kw, () => preparePage(result.kw, params.offset, limit, ctl));
      // Fused meanwhile: these would be keyword-order rows under a fused list.
      if (!ok || s.result !== result) return cancelledResult(params.qid, t0);
    }
    let hits: EvidenceHit[];
    try {
      hits = materialize(result, params.offset, limit);
    } catch {
      return cancelledResult(params.qid, t0);
    }
    return {
      qid: params.qid,
      cancelled: false,
      total: totalOf(result),
      offset: params.offset,
      hits,
      status: status(),
      tookMs: performance.now() - t0,
    };
  }

  function cancel(session: string, qid: number): void {
    const s = sessionOf(session);
    s.cancelledUpTo = Math.max(s.cancelledUpTo, qid);
    if (s.sem && s.sem.qid <= qid) s.sem = null;
    if (s.resultQid <= qid) {
      s.result = null;
      s.resultQid = 0;
    }
  }

  // ── headings (Flow's "From your files") ──────────────────────────────

  /** Latest headings qid per session: its own line, so a Flow lookup never
   *  cancels the Search Evidence query of the same window. */
  const headingLatest = new Map<string, number>();
  const HEADING_KINDS = new Set(['pocket', 'hat', 'block', 'tag', 'analytic']);
  const BLOCK_KINDS = new Set(['pocket', 'hat', 'block']);
  /** How far back to look for a tag's block heading. */
  const PARENT_LOOKBACK = 3000;

  function headingParent(seg: Segment, row: number): string | undefined {
    const file = seg.rowFile[row]!;
    for (let r = row - 1, n = 0; r >= 0 && n < PARENT_LOOKBACK; r--, n++) {
      if (seg.rowFile[r] !== file) return undefined;
      if (BLOCK_KINDS.has(rowKindName(seg, r))) return trimText(cachedRecord(seg, r).text);
    }
    return undefined;
  }

  async function headings(session: string, params: EvidenceHeadingsParams): Promise<EvidenceHeadingsResult> {
    const t0 = performance.now();
    const qid = params.qid;
    const latest = headingLatest.get(session) ?? 0;
    const cancelled = (): EvidenceHeadingsResult => ({
      qid,
      cancelled: true,
      hits: [],
      rows: 0,
      tookMs: performance.now() - t0,
    });
    if (qid <= latest) return cancelled();
    headingLatest.set(session, qid);
    await ready;
    const aborted = (): boolean => closed || headingLatest.get(session) !== qid;
    if (aborted()) return cancelled();
    let rows = 0;
    for (const s of segments) rows += liveRowCount(s);
    const queries = (Array.isArray(params.queries) ? params.queries : [])
      .filter((q): q is string => typeof q === 'string' && q.trim() !== '')
      .slice(0, HEADINGS_MAX_QUERIES);
    const limit = Math.max(0, Math.min(HEADINGS_MAX_PER_QUERY, params.limit | 0));
    const hits: EvidenceHeadingHit[] = [];
    if (rows === 0 || limit === 0) return { qid, cancelled: false, hits, rows, tookMs: performance.now() - t0 };
    const kindOk = (code: number): boolean => HEADING_KINDS.has(EVIDENCE_KINDS[code] ?? '');
    const seen = new Set<string>();
    const ctl = { aborted, yieldNow: setImmediateP };
    for (let qi = 0; qi < queries.length; qi++) {
      const kw = await runQuery(segments, queries[qi]!, ctl);
      if (!kw || aborted()) return cancelled();
      const tokens = tokenizeQuery(queries[qi]!);
      // Over-fetch: rows that matched only through the file name or folder
      // are dropped below.
      const refs = topRefsByKind(kw, kindOk, limit * 3);
      let kept = 0;
      try {
        for (const ref of refs) {
          if (kept >= limit) break;
          const { seg, row } = ref;
          const key = `${seg.id}:${row}`;
          if (seen.has(key)) continue;
          const rec = cachedRecord(seg, row);
          const own = `${rec.text}\n${rec.label}`.toLowerCase();
          if (!tokens.every((t) => own.includes(t))) continue;
          seen.add(key);
          kept++;
          const kind = rowKindName(seg, row);
          const f = seg.files[seg.rowFile[row]!]!;
          const parent = BLOCK_KINDS.has(kind) ? undefined : headingParent(seg, row);
          hits.push({
            kind,
            filePath: f.path,
            fileName: f.fileName,
            relPath: f.relPath,
            label: trimText(rec.label),
            text: trimText(rec.text),
            anchor: rec.anchor,
            from: seg.rowFrom[row]!,
            to: seg.rowTo[row]!,
            query: qi,
            ...(parent ? { parent } : {}),
          });
        }
      } catch {
        return cancelled(); // a segment was retired under us
      }
      await setImmediateP();
      if (aborted()) return cancelled();
    }
    return { qid, cancelled: false, hits, rows, tookMs: performance.now() - t0 };
  }

  return {
    ready,
    sync,
    notifySaved,
    query,
    fuse,
    page,
    cancel,
    headings,
    closeSession: (id) => {
      sessions.delete(id);
      headingLatest.delete(id);
    },
    status,
    importEntries,
    importDone,
    configureSemantic: async (cfg) => {
      if (!semantic) return null;
      await ready;
      const st = await semantic.configure(cfg);
      emitStatusSoon();
      return st;
    },
    embed: async (params) => (semantic?.embed ? semantic.embed(params) : null),
    idle: () =>
      new Promise<void>((resolve) => {
        idleWaiters.push(resolve);
        checkIdle();
      }),
    close: async () => {
      closed = true;
      if (flushTimer) clearTimeout(flushTimer);
      if (statusTimer) clearTimeout(statusTimer);
      await semantic?.close().catch(() => {});
      await work.catch(() => {});
      for (const t of retireTimers) clearTimeout(t);
      retireTimers.clear();
      for (const s of segments) closeSegment(s);
      while (idleWaiters.length) idleWaiters.shift()!();
    },
  };
}

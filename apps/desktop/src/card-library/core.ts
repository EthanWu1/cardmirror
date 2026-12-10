/**
 * Card library CORE — pure Node, no Electron.
 *
 * Builds and searches the card library under <userData>/card-library:
 *
 *   sources/<id>/source.zip   CardMirror's own copy of each source zip (an
 *                             openCaselist bulk download, or a zip the user
 *                             added); folders are read in place
 *   cards.bin                 one 32-byte record per card read (card-table.ts)
 *   index/                    the evidence index ENGINE's segments
 *                             (segment.ts) and its query code (query.ts):
 *                             one row per distinct card — text = tag,
 *                             label = cite — so a tag match always ranks
 *                             above a cite-only match
 *   state.json                sources, progress, segment list (atomic)
 *
 * Indexing reads one source at a time, its Word files in order, parsed by a
 * worker pool (the app's own .docx importer), and checkpoints every few
 * thousand cards: segment written, new card records appended and fsynced,
 * then state.json replaced. A crash or quit loses at most the work since
 * the last checkpoint, which is simply read again on the next start.
 *
 * Dedupe: cards with the same normalized body share a slot; only the best
 * variant (full cite with a year, then any cite, then most underline or
 * highlight, then newest season) is indexed. A better variant found later
 * is indexed too and the old row is hidden at query time. "Cut by N teams"
 * is the slot's team count.
 */

import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import {
  SegmentBuilder,
  closeSegment,
  liveRowCount,
  loadSegment,
  readAllRecords,
  readRecord,
  segIdxPath,
  segRecPath,
  tombstoneFile,
  writeAtomic,
  type IndexRowInput,
  type SegFileMeta,
  type Segment,
} from '../evidence-index/segment.js';
import { pageRefs, preparePage, runQuery, type QueryRef, type QueryResult } from '../evidence-index/query.js';
import type { AnchorDescriptor } from '../../../../src/editor/learn-anchor.js';
import {
  CARD_LIBRARY_MAX_BODY_WORDS,
  CARD_LIBRARY_MAX_TAG_WORDS,
  type CardLibraryCardResult,
  type CardLibraryDownloadRequest,
  type CardLibraryHit,
  type CardLibraryPageParams,
  type CardLibraryQueryParams,
  type CardLibraryQueryResult,
  type CardLibrarySourceInfo,
  type CardLibrarySourceKind,
  type CardLibrarySourceStatus,
  type CardLibraryStatus,
} from '../../../../src/editor/card-library-protocol.js';
import {
  CardTable,
  FILTERED_FLAGS,
  FLAG_FULL_CITE,
  FLAG_HAS_CITE,
  FLAG_LONG_BODY,
  FLAG_LONG_TAG,
  RECORD_BYTES,
  strHash,
} from './card-table.js';
import type { ExtractedCard } from './extract.js';
import {
  CARD_LIBRARY_MIN_QUALITY,
  type CardLibraryCiteFields,
  type CardLibraryStanceParams,
  type CardLibraryStanceResult,
  type CardLibraryStanceStatus,
} from '../../../../src/editor/card-library-protocol.js';
import { cleanTag } from './tag-clean.js';
import { normalizeLibraryCite, parseLibraryCite } from './cite-normalize.js';
import { fallbackQuality } from './quality.js';
import { rankByBandAndQuality, relaxedQueries } from './rank.js';
import { orderByStance, type StanceScorer } from './stance/stance.js';
import { FLAG_HIGHLIGHT } from './card-table.js';
import { SIG_BYTES } from './near-dup.js';
import { DEFAULT_ZIP_LIMITS, ZipFile, readZipDirectory, type ZipLimits } from './zip-reader.js';
import { DownloadError, checkBulkUrl, downloadResumable, isCaselistDownloadUrl, type FetchLike } from './download.js';

export interface CardLibraryCoreOptions {
  /** userData; the library lives in <dataDir>/card-library. */
  dataDir: string;
  /** Word bytes -> cards (a worker pool in the service). */
  extract(bytes: Uint8Array): Promise<ExtractedCard[]>;
  /** Word bytes -> the card at `idx` as ProseMirror JSON. */
  cardJson(bytes: Uint8Array, idx: number, tag: string): Promise<unknown>;
  /** Files parsed at once. Default 2. */
  concurrency?: number;
  /** Checkpoint after this many new index rows. Default 20000. */
  flushRows?: number;
  /** ...or this long since the last checkpoint. Default 20 s. */
  flushDelayMs?: number;
  /** Grace before a merged-away segment's files are deleted. Default 30 s. */
  retireDelayMs?: number;
  /** Merge once this many small segments exist. Default 8. */
  mergeSmall?: number;
  fetch?: FetchLike;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  zipLimits?: ZipLimits;
  /** Folder sources: Word files at most. */
  maxFolderFiles?: number;
  onStatus?(status: CardLibraryStatus): void;
  onChanged?(): void;
  /** The "for my argument" NLI model (absent: the filter reports
   *  'missing' and results stay keyword-and-quality only). */
  stance?: StanceScorer;
  /** Cards the stance filter scores at a time. Default 60. */
  stanceTop?: number;
}

export interface CardLibraryCore {
  readonly ready: Promise<void>;
  status(): CardLibraryStatus;
  /** Add zip files and folders (paths picked by the user in main). */
  addPaths(paths: string[]): Promise<{ added: number; errors: string[] }>;
  /** Fetch a caselist's bulk zip (resolved by the renderer). */
  download(req: CardLibraryDownloadRequest): Promise<{ started: boolean; note?: string }>;
  cancelDownload(id: number): Promise<void>;
  remove(id: number): Promise<void>;
  rebuild(): Promise<void>;
  setPaused(paused: boolean): Promise<void>;
  query(session: string, params: CardLibraryQueryParams): Promise<CardLibraryQueryResult>;
  page(session: string, params: CardLibraryPageParams): Promise<CardLibraryQueryResult>;
  cancel(session: string, qid: number): void;
  closeSession(session: string): void;
  card(id: number, tag: string): Promise<CardLibraryCardResult>;
  /** Re-order the session's latest result by the "for my argument" filter. */
  stance(session: string, params: CardLibraryStanceParams): Promise<CardLibraryStanceResult>;
  stanceStatus(): Promise<CardLibraryStanceStatus>;
  /** Start the filter's one-time model download. */
  stanceDownload(): Promise<{ started: boolean }>;
  /** Resolves when nothing is downloading, copying or waiting to index. */
  idle(): Promise<void>;
  close(): Promise<void>;
}

interface SourceState {
  id: number;
  kind: CardLibrarySourceKind;
  label: string;
  caselist?: string;
  season: number;
  status: CardLibrarySourceStatus;
  error?: string;
  /** The path the user picked, or the caselist slug. */
  origin: string;
  fileName?: string;
  url?: string;
  etag?: string;
  files: number;
  next: number;
  failed: number;
  cards: number;
  addedAt: number;
  /** An older copy of the same caselist, removed once this one is indexed. */
  replaces?: number;
}

interface StateFile {
  v: 1;
  nextSrc: number;
  nextSeg: number;
  cardCount: number;
  paused: boolean;
  segments: Array<{ id: number; dead: number[] }>;
  sources: SourceState[];
  removed: number[];
}

interface SourceReader {
  count: number;
  name(i: number): string;
  read(i: number): Promise<Uint8Array>;
  close(): Promise<void>;
}

interface RowMeta {
  /** Full cite. */
  c: string;
  s: string;
  p: string;
  /** Entry name inside the source. */
  n: string;
  /** The cite read into fields (absent in rows indexed before fields
   *  existed: read from `c` when shown). */
  f?: CardLibraryCiteFields | null;
}

interface PendingFile {
  meta: SegFileMeta;
  rows: IndexRowInput[];
}

interface SessionResult {
  kw: QueryResult;
  all: boolean;
  accepted: QueryRef[];
  raw: number;
  total: number;
  query: string;
  /** Card ids in `accepted` (relaxed queries add only new ones). */
  seen: Set<number>;
  /** Stance labels of scored cards, by id. */
  stance: Map<number, 'for' | 'neutral' | 'against'>;
}

interface Session {
  latest: number;
  cancelledUpTo: number;
  result: SessionResult | null;
  resultQid: number;
}

const HIT_TEXT_MAX = 600;
const CITE_INDEX_MAX = 220;
const setImmediateP = (): Promise<void> => new Promise((r) => setImmediate(r));

const trim = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** The cite as indexed (in memory): no links, at most CITE_INDEX_MAX chars.
 *  The full cite stays in the on-disk record. */
export function citeForIndex(cite: string): string {
  return trim(cite.replace(/\bhttps?:\/\/\S+/gi, ' ').replace(/\s+/g, ' ').trim(), CITE_INDEX_MAX);
}

/** Season start year from a caselist slug ("hspolicy25" -> 2025) or a
 *  file name ("openev-2024.zip" -> 2024); 0 when there is none. */
export function seasonOf(name: string): number {
  const four = /(?:^|[^\d])((?:19|20)\d{2})(?:[^\d]|$)/.exec(name);
  if (four) return Number(four[1]);
  const two = /[a-z](\d{2})$/i.exec(name.replace(/\.zip$/i, ''));
  return two ? 2000 + Number(two[1]) : 0;
}

/** "openev-2025.zip" -> "OpenEv 2025"; other names lose ".zip". */
export function labelForZip(file: string): string {
  const base = path.basename(file).replace(/\.zip$/i, '');
  const ev = /^open[-_ ]?ev[-_ ]?(\d{4})$/i.exec(base);
  return ev ? `OpenEv ${ev[1]}` : base;
}

/** Parts of a bulk-zip entry path: "./hspolicy25/Harvard/BeSm/x.docx". */
function entryParts(name: string): string[] {
  return name.replace(/\\/g, '/').replace(/^\.\//, '').split('/').filter(Boolean);
}

/** The team a source file belongs to (for "cut by N teams"). */
export function teamKeyOf(src: { id: number; kind: CardLibrarySourceKind; caselist?: string }, entryName: string): string {
  const parts = entryParts(entryName);
  if (src.kind === 'caselist' && src.caselist) {
    const i = parts[0]?.toLowerCase() === src.caselist ? 1 : 0;
    return `${src.caselist}/${parts[i] ?? ''}/${parts[i + 1] ?? ''}`;
  }
  return `${src.id}/${parts.slice(0, -1).join('/') || parts[0] || ''}`;
}

/** Where a card came from, for display. */
export function sourceText(src: SourceState | undefined, entryName: string): string {
  if (!src) return '';
  const parts = entryParts(entryName);
  const file = (parts[parts.length - 1] ?? '').replace(/\.docx$/i, '');
  if (src.kind === 'caselist' && src.caselist) {
    const i = parts[0]?.toLowerCase() === src.caselist ? 1 : 0;
    const bits = [src.caselist, parts[i], parts.length - i > 2 ? parts[i + 1] : undefined].filter(Boolean);
    return bits.join(' · ');
  }
  return `${src.label} · ${file}`;
}

export function createCardLibraryCore(opts: CardLibraryCoreOptions): CardLibraryCore {
  const root = path.join(opts.dataDir, 'card-library');
  const indexDir = path.join(root, 'index');
  const sourcesDir = path.join(root, 'sources');
  const statePath = path.join(root, 'state.json');
  const cardsPath = path.join(root, 'cards.bin');
  /** Per card: author-year key and body signature (near-dup.ts). */
  const sigsPath = path.join(root, 'sigs.bin');
  const concurrency = Math.max(1, opts.concurrency ?? 2);
  const flushRows = opts.flushRows ?? 20_000;
  const flushDelayMs = opts.flushDelayMs ?? 20_000;
  const retireDelayMs = opts.retireDelayMs ?? 30_000;
  const mergeSmall = Math.max(2, opts.mergeSmall ?? 8);
  const zipLimits = opts.zipLimits ?? DEFAULT_ZIP_LIMITS;
  const maxFolderFiles = opts.maxFolderFiles ?? 200_000;

  const table = new CardTable();
  let segments: Segment[] = [];
  let sources: SourceState[] = [];
  let nextSrc = 1;
  let nextSeg = 1;
  let paused = false;
  let closed = false;
  const sessions = new Map<string, Session>();
  const readers = new Map<number, Promise<SourceReader>>();
  const retireTimers = new Set<ReturnType<typeof setTimeout>>();
  const repair = new Set<number>();

  // ── persistence ──────────────────────────────────────────────────────

  /** Each source's progress as of the last checkpoint: state.json never
   *  claims files whose cards are not on disk yet. */
  const checkpoint = new Map<number, { next: number; cards: number; failed: number }>();

  /** state.json writes run one at a time, each with the state as it is
   *  when its turn comes, so an older snapshot never lands last. */
  let stateChain: Promise<void> = Promise.resolve();

  function writeState(): Promise<void> {
    const run = stateChain.then(writeStateNow, writeStateNow);
    stateChain = run.catch(() => {});
    return run;
  }

  async function writeStateNow(): Promise<void> {
    const st: StateFile = {
      v: 1,
      nextSrc,
      nextSeg,
      cardCount: table.persisted,
      paused,
      segments: segments.map((s) => {
        const dead: number[] = [];
        for (let i = 0; i < s.dead.length; i++) if (s.dead[i]) dead.push(i);
        return { id: s.id, dead };
      }),
      sources: sources.map((s) => ({ ...s, ...(checkpoint.get(s.id) ?? { next: 0, cards: 0, failed: 0 }) })),
      removed: [...table.removed],
    };
    await writeAtomic(statePath, JSON.stringify(st));
  }

  /** Append the new card records and fsync them (before state.json names
   *  the larger count). `onCommit` runs in the same step as the new count
   *  and progress are adopted, so no state.json write sees one without the
   *  other. */
  async function persistCards(onCommit?: () => void): Promise<void> {
    // Progress as of now: files read so far match the cards written below.
    const progress = sources.map((s) => [s.id, { next: s.next, cards: s.cards, failed: s.failed }] as const);
    let count = table.persisted;
    if (table.count !== table.persisted) {
      count = table.count;
      // Signatures first: cards.bin's length is what counts as written.
      await appendAt(sigsPath, table.unpersistedSigs(), table.persisted * SIG_BYTES);
      await appendAt(cardsPath, table.unpersisted(), table.persisted * RECORD_BYTES);
    }
    // One synchronous step: count, progress and the new segment together.
    table.persisted = count;
    for (const [id, p] of progress) checkpoint.set(id, p);
    onCommit?.();
  }

  /** Write `bytes` at `at` (cutting any tail a crash left past it first;
   *  a shorter file, from before signatures existed, is padded with
   *  "no signature" records) and fsync. */
  async function appendAt(file: string, bytes: Uint8Array, at: number): Promise<void> {
    const fh = await fsp.open(file, 'r+').catch(() => fsp.open(file, 'w+'));
    try {
      const size = (await fh.stat()).size;
      if (size > at) await fh.truncate(at);
      else if (size < at && file === sigsPath) {
        // Pad with the table's own (empty) records for the missing cards.
        const all = table.allSigs();
        await fh.write(all, size, at - size, size);
      }
      await fh.write(bytes, 0, bytes.length, at);
      await fh.sync();
    } finally {
      await fh.close();
    }
  }

  /** Rewrite cards.bin and sigs.bin whole (after the upgrade pass scored
   *  old cards in place). */
  async function rewriteCards(): Promise<void> {
    const sigs = table.allSigs();
    const recs = table.allRecords();
    await writeAtomic(sigsPath, Buffer.from(sigs.buffer, sigs.byteOffset, sigs.byteLength));
    await writeAtomic(cardsPath, Buffer.from(recs.buffer, recs.byteOffset, recs.byteLength));
  }

  async function load(): Promise<void> {
    await fsp.mkdir(indexDir, { recursive: true });
    await fsp.mkdir(sourcesDir, { recursive: true });
    let st: StateFile | null = null;
    try {
      const parsed = JSON.parse(await fsp.readFile(statePath, 'utf8')) as StateFile;
      if (parsed && parsed.v === 1 && Array.isArray(parsed.sources)) st = parsed;
    } catch {
      st = null;
    }
    if (st) {
      nextSrc = Math.max(1, st.nextSrc | 0);
      nextSeg = Math.max(1, st.nextSeg | 0);
      paused = !!st.paused;
      sources = st.sources.filter((s) => s && typeof s.id === 'number');
      for (const id of st.removed ?? []) table.removed.add(id);
      try {
        const buf = await fsp.readFile(cardsPath);
        const want = Math.max(0, st.cardCount | 0) * RECORD_BYTES;
        // sigs.bin is absent in a library from before signatures: its
        // cards load unscored and the upgrade pass fills them in.
        const sigs = await fsp.readFile(sigsPath).catch(() => new Uint8Array(0));
        table.load(buf.subarray(0, Math.min(want, buf.length)), sigs);
      } catch {
        table.load(new Uint8Array(0));
      }
      for (const entry of st.segments ?? []) {
        try {
          const seg = loadSegment(indexDir, entry.id);
          for (const i of entry.dead ?? []) if (i >= 0 && i < seg.files.length) tombstoneFile(seg, i);
          segments.push(seg);
          nextSeg = Math.max(nextSeg, entry.id + 1);
        } catch {
          /* unreadable: its cards are re-read below (best but not indexed) */
        }
      }
    }
    // A crash between a checkpoint's steps can leave files ahead of it.
    const keep = new Set<string>();
    for (const s of segments) {
      keep.add(path.basename(segIdxPath(indexDir, s.id)));
      keep.add(path.basename(segRecPath(indexDir, s.id)));
    }
    for (const name of await fsp.readdir(indexDir).catch(() => [] as string[])) {
      if (!keep.has(name)) await fsp.rm(path.join(indexDir, name), { force: true }).catch(() => {});
    }
    for (const s of sources) {
      if (s.status === 'indexing') s.status = 'queued';
      // 'done' written by a status save that ran ahead of the checkpoint.
      if (s.status === 'done' && s.next < s.files) s.status = 'queued';
      if (s.status === 'copying' && fs.existsSync(zipPathOf(s))) s.status = 'queued';
      checkpoint.set(s.id, { next: s.next, cards: s.cards, failed: s.failed });
    }
    rebuildDerived();
    // Removed sources' directories that a crash left behind.
    const live = new Set(sources.map((s) => String(s.id)));
    for (const name of await fsp.readdir(sourcesDir).catch(() => [] as string[])) {
      if (!live.has(name) && /^\d+$/.test(name)) await fsp.rm(path.join(sourcesDir, name), { recursive: true, force: true }).catch(() => {});
    }
    await writeState();
    // An update that finished just before a crash: drop the copy it replaces.
    for (const s of [...sources]) {
      if (s.status !== 'done' || s.replaces === undefined) continue;
      const old = s.replaces;
      delete s.replaces;
      if (srcById(old)) await removeNow(old);
      else await writeState();
    }
  }

  /** Slots, indexed bits and the repair list from the records + segments. */
  function rebuildDerived(): void {
    table.indexed.ensure(table.count + 1);
    table.indexed.a.fill(0);
    for (const seg of segments) {
      seg.files.forEach((f, fi) => {
        if (seg.dead[fi]) return;
        for (let r = f.rowStart; r < f.rowEnd; r++) {
          const id = seg.rowFrom[r]!;
          if (id < table.count) table.indexed.a[id] = 1;
        }
      });
    }
    // Rows waiting for the next checkpoint are indexed too.
    for (const pf of batch.values()) for (const row of pf.rows) if (row.from < table.count) table.indexed.a[row.from] = 1;
    table.rebuildSlots();
    repair.clear();
    for (const id of table.unindexedBest()) repair.add(id);
  }

  // ── status ───────────────────────────────────────────────────────────

  let diskBytes = 0;
  let diskAt = 0;
  let diskRunning = false;
  const sourceBytes = new Map<number, number>();

  async function dirSize(dir: string): Promise<number> {
    let total = 0;
    const stack = [dir];
    while (stack.length) {
      const d = stack.pop()!;
      let names: fs.Dirent[];
      try {
        names = await fsp.readdir(d, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const n of names) {
        const p = path.join(d, n.name);
        if (n.isDirectory()) stack.push(p);
        else if (n.isFile()) total += (await fsp.stat(p).catch(() => ({ size: 0 }))).size;
      }
    }
    return total;
  }

  function refreshDisk(): void {
    if (diskRunning || Date.now() - diskAt < 10_000 || closed) return;
    diskRunning = true;
    void (async () => {
      try {
        diskBytes = await dirSize(root);
        for (const s of sources) sourceBytes.set(s.id, await dirSize(path.join(sourcesDir, String(s.id))));
        diskAt = Date.now();
        emitStatusSoon();
      } finally {
        diskRunning = false;
      }
    })();
  }

  let loading = true;
  const downloads = new Map<number, { got: number; total: number; waitingMs: number }>();
  let loopBusy = false;
  let copying = 0;

  function info(s: SourceState): CardLibrarySourceInfo {
    const d = downloads.get(s.id);
    return {
      id: s.id,
      kind: s.kind,
      label: s.label,
      ...(s.caselist ? { caselist: s.caselist } : {}),
      season: s.season,
      status: s.status,
      ...(s.error ? { error: s.error } : {}),
      files: s.files,
      filesDone: s.next,
      filesFailed: s.failed,
      cards: s.cards,
      bytes: sourceBytes.get(s.id) ?? 0,
      ...(s.status === 'downloading' ? { download: { name: s.fileName ?? '', got: d?.got ?? 0, total: d?.total ?? 0, ...(d?.waitingMs ? { waitingMs: d.waitingMs } : {}) } } : {}),
      ...(s.fileName ? { fileName: s.fileName } : {}),
      addedAt: s.addedAt,
    };
  }

  function status(): CardLibraryStatus {
    refreshDisk();
    let cards = 0;
    for (const s of sources) cards += s.cards;
    return {
      ready: !loading,
      paused,
      busy: loopBusy || downloads.size > 0 || copying > 0,
      sources: sources.map(info),
      cards,
      unique: table.uniqueCount(),
      diskBytes,
    };
  }

  let statusTimer: ReturnType<typeof setTimeout> | null = null;
  function emitStatusSoon(): void {
    if (!opts.onStatus || statusTimer || closed) return;
    statusTimer = setTimeout(() => {
      statusTimer = null;
      if (!closed) opts.onStatus?.(status());
    }, 300);
  }
  function emitChanged(): void {
    if (closed) return;
    opts.onChanged?.();
    emitStatusSoon();
  }

  // ── sources ──────────────────────────────────────────────────────────

  const srcById = (id: number): SourceState | undefined => sources.find((s) => s.id === id);
  const zipPathOf = (s: SourceState): string => path.join(sourcesDir, String(s.id), 'source.zip');
  const partPathOf = (s: SourceState): string => path.join(sourcesDir, String(s.id), 'download.part');
  const filesListOf = (s: SourceState): string => path.join(sourcesDir, String(s.id), 'files.json');

  async function openReader(s: SourceState): Promise<SourceReader> {
    if (s.kind === 'folder') {
      const list = JSON.parse(await fsp.readFile(filesListOf(s), 'utf8')) as string[];
      return {
        count: list.length,
        name: (i) => list[i] ?? '',
        read: async (i) => {
          const rel = list[i];
          if (!rel) throw new Error('no such file');
          const p = path.join(s.origin, ...rel.split('/'));
          const st = await fsp.stat(p);
          if (st.size > zipLimits.maxEntryBytes) throw new Error('file too large');
          return fsp.readFile(p);
        },
        close: async () => {},
      };
    }
    const zip = await ZipFile.open(zipPathOf(s), zipLimits);
    return {
      count: zip.entries.length,
      name: (i) => zip.entries[i]?.name ?? '',
      read: (i) => {
        const e = zip.entries[i];
        if (!e) return Promise.reject(new Error('no such entry'));
        return zip.read(e);
      },
      close: () => zip.close(),
    };
  }

  function readerOf(s: SourceState): Promise<SourceReader> {
    let r = readers.get(s.id);
    if (!r) {
      r = openReader(s);
      r.catch(() => readers.delete(s.id));
      readers.set(s.id, r);
    }
    return r;
  }

  async function dropReader(id: number): Promise<void> {
    const r = readers.get(id);
    readers.delete(id);
    if (r) await r.then((x) => x.close()).catch(() => {});
  }

  async function listFolder(dir: string): Promise<string[]> {
    const out: string[] = [];
    const stack: string[] = [''];
    while (stack.length) {
      const rel = stack.pop()!;
      let names: fs.Dirent[];
      try {
        names = await fsp.readdir(path.join(dir, ...rel.split('/').filter(Boolean)), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const n of names) {
        if (n.name.startsWith('.') || n.name.startsWith('~$')) continue;
        const r = rel ? `${rel}/${n.name}` : n.name;
        if (n.isDirectory()) stack.push(r);
        else if (n.isFile() && /\.docx$/i.test(n.name)) {
          out.push(r);
          if (out.length > maxFolderFiles) throw new Error('That folder has too many Word files.');
        }
      }
    }
    return out.sort();
  }

  function newSource(fields: Omit<SourceState, 'id' | 'files' | 'next' | 'failed' | 'cards' | 'addedAt'>): SourceState {
    const s: SourceState = { id: nextSrc++, files: 0, next: 0, failed: 0, cards: 0, addedAt: Date.now(), ...fields };
    sources.push(s);
    return s;
  }

  async function addPaths(paths: string[]): Promise<{ added: number; errors: string[] }> {
    await ready;
    const errors: string[] = [];
    let added = 0;
    for (const p of paths) {
      if (typeof p !== 'string' || !path.isAbsolute(p)) continue;
      // Never index the library's own files.
      if (path.resolve(p).toLowerCase().startsWith(path.resolve(root).toLowerCase())) continue;
      let st: fs.Stats;
      try {
        st = await fsp.stat(p);
      } catch {
        errors.push(`${path.basename(p)}: not found`);
        continue;
      }
      const dup = sources.find((s) => s.origin === p && s.kind !== 'caselist');
      if (dup) {
        errors.push(`${path.basename(p)}: already in the library`);
        continue;
      }
      if (st.isDirectory()) {
        let files: string[];
        try {
          files = await listFolder(p);
        } catch (err) {
          errors.push(`${path.basename(p)}: ${err instanceof Error ? err.message : String(err)}`);
          continue;
        }
        if (files.length === 0) {
          errors.push(`${path.basename(p)}: no Word files`);
          continue;
        }
        const s = newSource({ kind: 'folder', label: path.basename(p), season: seasonOf(path.basename(p)), status: 'queued', origin: p });
        await fsp.mkdir(path.join(sourcesDir, String(s.id)), { recursive: true });
        await writeAtomic(filesListOf(s), JSON.stringify(files));
        s.files = files.length;
        added++;
      } else if (st.isFile() && /\.zip$/i.test(p)) {
        try {
          const dir = await readZipDirectory(p, zipLimits);
          if (dir.entries.length === 0) {
            errors.push(`${path.basename(p)}: no Word files in the zip`);
            continue;
          }
        } catch (err) {
          errors.push(`${path.basename(p)}: ${err instanceof Error ? err.message : String(err)}`);
          continue;
        }
        const s = newSource({
          kind: 'zip',
          label: labelForZip(p),
          season: seasonOf(path.basename(p)),
          status: 'copying',
          origin: p,
          fileName: path.basename(p),
        });
        added++;
        void copyIn(s);
      } else {
        errors.push(`${path.basename(p)}: not a zip file or folder`);
      }
    }
    await writeState();
    wake();
    emitChanged();
    return { added, errors };
  }

  /** Copy a picked zip into the library (read only from the original). */
  async function copyIn(s: SourceState): Promise<void> {
    copying++;
    emitStatusSoon();
    try {
      const dir = path.join(sourcesDir, String(s.id));
      await fsp.mkdir(dir, { recursive: true });
      const tmp = path.join(dir, 'copy.part');
      await fsp.copyFile(s.origin, tmp);
      await fsp.rename(tmp, zipPathOf(s));
      if (!srcById(s.id)) return;
      s.status = 'queued';
      diskAt = 0;
    } catch (err) {
      if (srcById(s.id)) {
        s.status = 'error';
        s.error = `Could not copy the zip: ${err instanceof Error ? err.message : String(err)}`;
      }
    } finally {
      copying--;
      await writeState().catch(() => {});
      wake();
      emitChanged();
    }
  }

  // ── downloads (openCaselist bulk zips, one at a time) ────────────────

  const downloadQueue: number[] = [];
  const downloadAbort = new Map<number, AbortController>();
  let downloadRunning = false;
  /** The user's openCaselist token per download, in memory only (never in
   *  state.json): sent only to openCaselist's own download route. */
  const tokens = new Map<number, string>();

  async function download(req: CardLibraryDownloadRequest): Promise<{ started: boolean; note?: string }> {
    await ready;
    const checked = checkBulkUrl(req.url, req.caselist, req.name);
    const token = isCaselistDownloadUrl(checked) && typeof req.token === 'string' && req.token ? req.token : undefined;
    const mine = sources.filter((s) => s.kind === 'caselist' && s.caselist === req.caselist);
    const same = mine.find((s) => s.fileName === req.name && s.status !== 'error' && s.status !== 'needs-update');
    if (same) return { started: false, note: same.status === 'downloading' ? 'Already downloading.' : 'Already the newest bulk file.' };
    // An unfinished earlier attempt for this caselist: reuse it (and its
    // partial file when it is the same zip).
    if (mine.some((x) => downloadAbort.has(x.id) || downloadQueue.includes(x.id))) return { started: false, note: 'Already downloading.' };
    let s = mine.find((x) => (x.status === 'downloading' || x.status === 'error' || x.status === 'needs-update') && x.cards === 0);
    if (s) {
      if (s.fileName !== req.name) {
        // Another week's file: start over (the partial file and its ETag
        // belong to the old one). The same file continues where it stopped.
        await fsp.rm(partPathOf(s), { force: true }).catch(() => {});
        delete s.etag;
      }
      s.fileName = req.name;
      s.url = req.url;
      s.status = 'downloading';
      delete s.error;
    } else {
      const old = mine.find((x) => x.status === 'done' || x.status === 'indexing' || x.status === 'queued');
      s = newSource({
        kind: 'caselist',
        label: req.caselist,
        caselist: req.caselist,
        season: seasonOf(req.caselist),
        status: 'downloading',
        origin: req.caselist,
        fileName: req.name,
        url: req.url,
        ...(old ? { replaces: old.id } : {}),
      });
    }
    await fsp.mkdir(path.join(sourcesDir, String(s.id)), { recursive: true });
    await writeState();
    if (token) tokens.set(s.id, token);
    else tokens.delete(s.id);
    if (!downloadQueue.includes(s.id)) downloadQueue.push(s.id);
    void runDownloads();
    emitChanged();
    return { started: true };
  }

  async function runDownloads(): Promise<void> {
    if (downloadRunning) return;
    downloadRunning = true;
    try {
      while (!closed && downloadQueue.length) {
        const s = srcById(downloadQueue.shift()!);
        if (!s || s.status !== 'downloading' || !s.url) continue;
        await downloadOne(s);
      }
    } finally {
      downloadRunning = false;
    }
  }

  async function downloadOne(s: SourceState): Promise<void> {
    const ctl = new AbortController();
    downloadAbort.set(s.id, ctl);
    downloads.set(s.id, { got: 0, total: 0, waitingMs: 0 });
    emitStatusSoon();
    try {
      const checked = checkBulkUrl(s.url!, s.caselist!, s.fileName!);
      const bearer = tokens.get(s.id);
      if (isCaselistDownloadUrl(checked) && !bearer) {
        // After a restart the token is gone (it is never saved).
        throw new DownloadError('gone', 'Sign in to openCaselist, then press Update to continue this download.');
      }
      await downloadResumable({
        url: s.url!,
        ...(bearer ? { bearer } : {}),
        partPath: partPathOf(s),
        ...(opts.fetch ? { fetch: opts.fetch } : {}),
        ...(opts.sleep ? { sleep: opts.sleep } : {}),
        signal: ctl.signal,
        ...(s.etag ? { etag: s.etag } : {}),
        onEtag: (e) => {
          s.etag = e;
        },
        onProgress: (p) => {
          downloads.set(s.id, p);
          emitStatusSoon();
        },
      });
      if (!srcById(s.id)) return;
      // A bulk zip that is not a readable zip is not kept.
      try {
        const dir = await readZipDirectory(partPathOf(s), zipLimits);
        if (dir.entries.length === 0) throw new Error('no Word files');
      } catch {
        await fsp.rm(partPathOf(s), { force: true }).catch(() => {});
        s.status = 'error';
        s.error = 'The downloaded file was damaged (not a readable zip). Press Update to download it again.';
        return;
      }
      await fsp.rename(partPathOf(s), zipPathOf(s));
      s.status = 'queued';
      delete s.error;
      diskAt = 0;
    } catch (err) {
      if (!srcById(s.id)) return;
      if (err instanceof DownloadError && err.kind === 'cancelled') return;
      s.status = err instanceof DownloadError && (err.kind === 'gone' || err.kind === 'auth') ? 'needs-update' : 'error';
      s.error = err instanceof Error ? err.message : String(err);
    } finally {
      downloadAbort.delete(s.id);
      downloads.delete(s.id);
      tokens.delete(s.id);
      await writeState().catch(() => {});
      wake();
      emitChanged();
    }
  }

  async function cancelDownload(id: number): Promise<void> {
    await ready;
    const s = srcById(id);
    if (!s) return;
    downloadAbort.get(id)?.abort();
    const qi = downloadQueue.indexOf(id);
    if (qi >= 0) downloadQueue.splice(qi, 1);
    if (s.cards === 0 && s.status !== 'done') await remove(id);
  }

  // ── indexing loop ────────────────────────────────────────────────────

  let wakeResolve: (() => void) | null = null;
  let hold = 0;
  let parked = true;
  const parkWaiters: Array<() => void> = [];

  function wake(): void {
    const r = wakeResolve;
    wakeResolve = null;
    r?.();
  }

  async function park(): Promise<void> {
    parked = true;
    loopBusy = false;
    while (parkWaiters.length) parkWaiters.shift()!();
    emitStatusSoon();
    await new Promise<void>((r) => {
      wakeResolve = r;
    });
    parked = false;
  }

  /** Run `fn` with the indexing loop stopped at a checkpoint. */
  async function withLoopHeld<T>(fn: () => Promise<T>): Promise<T> {
    hold++;
    wake();
    try {
      while (!parked) await new Promise<void>((r) => parkWaiters.push(r));
      return await fn();
    } finally {
      hold--;
      wake();
    }
  }

  const stopNow = (): boolean => closed || hold > 0 || paused;

  function nextSource(): SourceState | null {
    return sources.find((s) => (s.status === 'queued' || s.status === 'indexing') && !table.removed.has(s.id)) ?? null;
  }

  async function loop(): Promise<void> {
    await ready;
    while (!closed) {
      if (stopNow()) {
        await park();
        continue;
      }
      let s: SourceState | null = null;
      try {
        if (repair.size > 0) {
          loopBusy = true;
          await runRepair();
          continue;
        }
        s = nextSource();
        if (!s) {
          await park();
          continue;
        }
        loopBusy = true;
        await indexSource(s);
      } catch (err) {
        // A disk error (full disk, a file held by another program): stop
        // this source with a message instead of stopping the loop for good.
        // Rebuild reads it again; nothing past the last checkpoint is lost
        // from disk.
        const msg = err instanceof Error ? err.message : String(err);
        const target = s ?? nextSource();
        if (target && srcById(target.id)) {
          target.status = 'error';
          target.error = `Indexing stopped: ${msg}. Free some disk space or close programs using the library, then press Rebuild.`;
        }
        repair.clear();
        await writeState().catch(() => {});
        emitChanged();
      }
    }
  }

  // The rows waiting for the next checkpoint.
  let batch = new Map<string, PendingFile>();
  let batchRows = 0;
  let lastFlush = Date.now();

  function fileKey(srcId: number, entry: number): string {
    return `${srcId}/${entry}`;
  }

  function addRow(s: SourceState, entry: number, entryName: string, id: number, c: ExtractedCard): void {
    const key = fileKey(s.id, entry);
    let pf = batch.get(key);
    if (!pf) {
      pf = {
        meta: {
          path: key,
          relPath: entryName,
          fileName: '',
          dir: '',
          mtimeMs: Date.UTC(s.season || 2000, 6, 1),
          size: 0,
          partial: false,
        },
        rows: [],
      };
      batch.set(key, pf);
    }
    const meta: RowMeta = { c: c.cite, s: c.shortCite, p: c.preview, n: entryName };
    pf.rows.push({
      kind: 'tag',
      text: c.tag || c.shortCite || '(no tag)',
      label: citeForIndex(c.cite),
      anchor: meta as unknown as AnchorDescriptor,
      from: id,
      to: 0,
    });
    batchRows++;
    table.indexed.ensure(id + 1);
    table.indexed.a[id] = 1;
  }

  function flagsOf(c: ExtractedCard): number {
    let f = 0;
    if (c.cite) f |= FLAG_HAS_CITE;
    if (c.fullCite) f |= FLAG_FULL_CITE;
    if (c.words > CARD_LIBRARY_MAX_BODY_WORDS) f |= FLAG_LONG_BODY;
    if (c.tagWords > CARD_LIBRARY_MAX_TAG_WORDS) f |= FLAG_LONG_TAG;
    return f;
  }

  function applyFile(s: SourceState, entry: number, entryName: string, cards: ExtractedCard[] | null): void {
    if (!cards) {
      s.failed++;
      return;
    }
    const team = strHash(teamKeyOf(s, entryName));
    for (const c of cards) {
      const id = table.append({
        hashHi: c.hashHi,
        hashLo: c.hashLo,
        entry,
        team,
        marked: c.marked,
        src: s.id,
        idx: c.idx,
        season: s.season,
        flags: flagsOf(c),
        words: c.words,
      });
      if (table.place(id)) addRow(s, entry, entryName, id, c);
    }
    s.cards += cards.length;
  }

  /** Checkpoint: segment, card records, then state.json. */
  async function flush(): Promise<void> {
    lastFlush = Date.now();
    const files = [...batch.values()];
    batch = new Map();
    batchRows = 0;
    let seg: Segment | null = null;
    if (files.length > 0) {
      const builder = new SegmentBuilder();
      for (const f of files) builder.addFile(f.meta, f.rows);
      seg = await builder.write(indexDir, nextSeg++);
    }
    // The segment joins the list only once its cards are on disk.
    await persistCards(() => {
      if (seg) segments = [...segments, seg];
    });
    await writeState();
    if (files.length > 0) {
      // Open results keep paging their own segments; the next query sees
      // the new one.
      emitChanged();
      await maybeMerge();
    } else {
      emitStatusSoon();
    }
  }

  async function indexSource(s: SourceState): Promise<void> {
    let reader: SourceReader;
    try {
      reader = await readerOf(s);
    } catch (err) {
      s.status = 'error';
      s.error = `Could not open the source: ${err instanceof Error ? err.message : String(err)}`;
      await writeState().catch(() => {});
      emitChanged();
      return;
    }
    s.files = reader.count;
    s.status = 'indexing';
    emitStatusSoon();
    const inFlight: Array<{ entry: number; job: Promise<ExtractedCard[] | null> }> = [];
    let launch = s.next;
    const start = (entry: number): Promise<ExtractedCard[] | null> =>
      reader
        .read(entry)
        .then((bytes) => opts.extract(bytes))
        .catch(() => null);
    try {
      while (!stopNow() && srcById(s.id) && !table.removed.has(s.id)) {
        while (inFlight.length < concurrency && launch < reader.count) {
          inFlight.push({ entry: launch, job: start(launch) });
          launch++;
        }
        const head = inFlight.shift();
        if (!head) break;
        const cards = await head.job;
        if (stopNow() || !srcById(s.id)) break;
        applyFile(s, head.entry, reader.name(head.entry), cards);
        s.next = head.entry + 1;
        if (batchRows >= flushRows || Date.now() - lastFlush > flushDelayMs) await flush();
        emitStatusSoon();
      }
    } finally {
      // Parses started past the stop point are dropped (read again later).
      await Promise.allSettled(inFlight.map((x) => x.job));
    }
    if (!srcById(s.id)) return;
    if (s.next >= reader.count) {
      s.status = 'done';
      await flush();
      if (s.replaces !== undefined) {
        const old = s.replaces;
        delete s.replaces;
        if (srcById(old)) await removeNow(old);
      }
    } else {
      await flush();
    }
    emitChanged();
  }

  /** Index best variants that were never indexed (after a source was
   *  removed, or a crash): read their files again. */
  async function runRepair(): Promise<void> {
    const ids = [...repair];
    repair.clear();
    const byFile = new Map<string, number[]>();
    for (const id of ids) {
      if (!table.isBest(id) || table.indexed.a[id]) continue;
      const key = fileKey(table.src(id), table.entry(id));
      const list = byFile.get(key) ?? [];
      list.push(id);
      byFile.set(key, list);
    }
    for (const [, list] of byFile) {
      if (stopNow()) {
        for (const id of list) repair.add(id);
        continue;
      }
      const first = list[0]!;
      const s = srcById(table.src(first));
      if (!s) continue;
      const entry = table.entry(first);
      let cards: ExtractedCard[] | null = null;
      let name = '';
      try {
        const reader = await readerOf(s);
        name = reader.name(entry);
        cards = await opts.extract(await reader.read(entry));
      } catch {
        cards = null;
      }
      if (!cards) continue;
      for (const id of list) {
        const c = cards.find((x) => x.idx === table.idx(id));
        if (c && table.isBest(id) && !table.indexed.a[id]) addRow(s, entry, name, id, c);
      }
      if (batchRows >= flushRows) await flush();
    }
    await flush();
  }

  // ── merging small segments ───────────────────────────────────────────

  async function maybeMerge(): Promise<void> {
    const empty = segments.filter((s) => liveRowCount(s) === 0);
    const small = segments
      .filter((s) => !empty.includes(s) && liveRowCount(s) < flushRows * 2)
      .sort((a, b) => liveRowCount(a) - liveRowCount(b));
    if (empty.length === 0 && small.length < mergeSmall) return;
    let merged: Segment | null = null;
    const group = small.length >= mergeSmall ? small.slice(0, mergeSmall) : [];
    if (group.length >= 2) {
      const builder = new SegmentBuilder();
      for (const seg of group) {
        const rec = readAllRecords(seg);
        seg.files.forEach((f, fi) => {
          if (seg.dead[fi]) return;
          const rows: IndexRowInput[] = [];
          for (let r = f.rowStart; r < f.rowEnd; r++) {
            const rr = rec(r);
            rows.push({ kind: 'tag', label: rr.label, text: rr.text, anchor: rr.anchor, from: seg.rowFrom[r]!, to: seg.rowTo[r]! });
          }
          builder.addFile(
            { path: f.path, relPath: f.relPath, fileName: f.fileName, dir: f.dir, mtimeMs: f.mtimeMs, size: f.size, partial: false },
            rows,
          );
        });
        await setImmediateP();
      }
      merged = await builder.write(indexDir, nextSeg++);
    }
    const old = new Set([...empty, ...(merged ? group : [])]);
    if (old.size === 0) return;
    segments = [...segments.filter((s) => !old.has(s)), ...(merged ? [merged] : [])].sort((a, b) => a.id - b.id);
    await writeState();
    for (const sess of sessions.values()) {
      sess.result = null;
      sess.resultQid = 0;
    }
    for (const s of old) retire(s);
  }

  function retire(seg: Segment): void {
    const drop = (): void => {
      closeSegment(seg);
      void fsp.rm(segIdxPath(indexDir, seg.id), { force: true }).catch(() => {});
      void fsp.rm(segRecPath(indexDir, seg.id), { force: true }).catch(() => {});
    };
    if (retireDelayMs <= 0) return drop();
    const t = setTimeout(() => {
      retireTimers.delete(t);
      drop();
    }, retireDelayMs);
    retireTimers.add(t);
  }

  // ── remove / rebuild / pause ─────────────────────────────────────────

  /** Drop a source: its rows are tombstoned, its copy deleted, and the
   *  cards it was the best variant of fall back to the next best. */
  async function removeNow(id: number): Promise<void> {
    const s = srcById(id);
    downloadAbort.get(id)?.abort();
    sources = sources.filter((x) => x.id !== id);
    table.removed.add(id);
    // Rows still in the batch belong to this checkpoint: drop them.
    for (const [k, pf] of batch) {
      if (k.startsWith(`${id}/`)) {
        batch.delete(k);
        batchRows -= pf.rows.length;
      }
    }
    const prefix = `${id}/`;
    for (const seg of segments) seg.files.forEach((f, i) => f.path.startsWith(prefix) && tombstoneFile(seg, i));
    await dropReader(id);
    rebuildDerived();
    for (const sess of sessions.values()) {
      sess.result = null;
      sess.resultQid = 0;
    }
    // A card file that cannot be written (the error the source stopped on)
    // must not block the remove: state.json then keeps the last good count.
    await persistCards().catch(() => {});
    await writeState();
    if (s) await fsp.rm(path.join(sourcesDir, String(id)), { recursive: true, force: true }).catch(() => {});
    sourceBytes.delete(id);
    diskAt = 0;
    await maybeMerge();
    emitChanged();
  }

  async function remove(id: number): Promise<void> {
    await ready;
    if (!srcById(id)) return;
    downloadAbort.get(id)?.abort();
    await withLoopHeld(() => removeNow(id));
  }

  /** Read every source again from scratch (their copies are kept). */
  async function rebuild(): Promise<void> {
    await ready;
    await withLoopHeld(async () => {
      const oldSegments = segments;
      segments = [];
      batch = new Map();
      batchRows = 0;
      for (const sess of sessions.values()) {
        sess.result = null;
        sess.resultQid = 0;
      }
      table.reset();
      repair.clear();
      for (const s of sources) {
        s.next = 0;
        s.cards = 0;
        s.failed = 0;
        if (s.status === 'done' || s.status === 'indexing') s.status = 'queued';
        if (s.status === 'error' && (s.kind === 'folder' || fs.existsSync(zipPathOf(s)))) {
          s.status = 'queued';
          delete s.error;
        }
        await dropReader(s.id);
        checkpoint.set(s.id, { next: 0, cards: 0, failed: 0 });
      }
      // The emptied state goes to disk first: a crash after this re-reads
      // everything; a crash before it keeps the old library whole.
      await writeState();
      await fsp.rm(cardsPath, { force: true }).catch(() => {});
      for (const s of oldSegments) retire(s);
    });
    emitChanged();
  }

  async function setPaused(p: boolean): Promise<void> {
    await ready;
    if (paused === p) return;
    paused = p;
    if (p) await withLoopHeld(async () => {});
    await writeState();
    wake();
    emitChanged();
  }

  // ── queries ──────────────────────────────────────────────────────────

  function sessionOf(id: string): Session {
    let s = sessions.get(id);
    if (!s) {
      s = { latest: 0, cancelledUpTo: 0, result: null, resultQid: 0 };
      sessions.set(id, s);
    }
    return s;
  }

  function visible(all: boolean): (seg: Segment, row: number) => boolean {
    return (seg, row) => {
      const id = seg.rowFrom[row]!;
      if (!table.isBest(id)) return false;
      if (all) return true;
      const f = table.flags(id);
      return (f & FLAG_HAS_CITE) !== 0 && (f & FILTERED_FLAGS) === 0;
    };
  }

  /** Visible rows of a fresh result (every bucket, pending included). */
  function countVisible(kw: QueryResult, ok: (seg: Segment, row: number) => boolean): number {
    let n = 0;
    const buckets = [...kw.tiers];
    if (kw.pending && !kw.pending.done) buckets.push(kw.pending.bucket);
    for (const b of buckets) {
      for (let i = 0; i < b.size; i++) if (ok(kw.segments[b.segIdx[i]!]!, b.row[i]!)) n++;
    }
    return n;
  }

  async function extend(r: SessionResult, need: number, aborted: () => boolean): Promise<boolean> {
    const ok = visible(r.all);
    const ctl = { aborted, yieldNow: setImmediateP };
    while (r.accepted.length < need && r.raw < r.kw.total) {
      const chunk = Math.max(64, (need - r.accepted.length) * 2);
      if (!(await preparePage(r.kw, r.raw, chunk, ctl))) return false;
      const refs = pageRefs(r.kw, r.raw, chunk);
      if (refs.length === 0) break;
      r.raw += refs.length;
      for (const ref of refs) if (ok(ref.seg, ref.row)) r.accepted.push(ref);
    }
    return true;
  }

  function materialize(refs: QueryRef[]): CardLibraryHit[] {
    const hits: CardLibraryHit[] = [];
    for (const ref of refs) {
      const rec = readRecord(ref.seg, ref.row);
      const meta = rec.anchor as unknown as RowMeta;
      const id = ref.seg.rowFrom[ref.row]!;
      const src = srcById(table.src(id));
      hits.push({
        id,
        tag: trim(rec.text, HIT_TEXT_MAX),
        cite: trim(meta.c ?? '', HIT_TEXT_MAX),
        shortCite: meta.s ?? '',
        preview: meta.p ?? '',
        source: sourceText(src, meta.n ?? ''),
        season: table.season(id),
        teams: table.teamsOf(id),
        words: table.words(id),
        tier: ref.tier,
      });
    }
    return hits;
  }

  const cancelled = (qid: number, t0: number): CardLibraryQueryResult => ({
    qid,
    cancelled: true,
    total: 0,
    offset: 0,
    hits: [],
    tookMs: performance.now() - t0,
  });

  async function query(session: string, params: CardLibraryQueryParams): Promise<CardLibraryQueryResult> {
    const t0 = performance.now();
    const s = sessionOf(session);
    const qid = params.qid;
    if (qid <= s.cancelledUpTo || qid < s.latest) return cancelled(qid, t0);
    s.latest = qid;
    await ready;
    const aborted = (): boolean => closed || s.latest !== qid || qid <= s.cancelledUpTo;
    const kw = await runQuery(segments, String(params.query ?? ''), { aborted, yieldNow: setImmediateP });
    if (!kw || aborted()) return cancelled(qid, t0);
    const all = params.all === true;
    const r: SessionResult = { kw, all, accepted: [], raw: 0, total: countVisible(kw, visible(all)) };
    const limit = Math.max(0, Math.min(200, params.limit | 0));
    if (!(await extend(r, limit, aborted)) || aborted()) return cancelled(qid, t0);
    let hits: CardLibraryHit[];
    try {
      hits = materialize(r.accepted.slice(0, limit));
    } catch {
      return cancelled(qid, t0);
    }
    s.result = r;
    s.resultQid = qid;
    return { qid, cancelled: false, total: r.total, offset: 0, hits, tookMs: performance.now() - t0 };
  }

  async function page(session: string, params: CardLibraryPageParams): Promise<CardLibraryQueryResult> {
    const t0 = performance.now();
    const s = sessionOf(session);
    const r = s.result;
    if (!r || s.resultQid !== params.qid) return cancelled(params.qid, t0);
    const offset = Math.max(0, params.offset | 0);
    const limit = Math.max(0, Math.min(200, params.limit | 0));
    const aborted = (): boolean => closed || s.result !== r;
    if (!(await extend(r, offset + limit, aborted))) return cancelled(params.qid, t0);
    let hits: CardLibraryHit[];
    try {
      hits = materialize(r.accepted.slice(offset, offset + limit));
    } catch {
      return cancelled(params.qid, t0);
    }
    return { qid: params.qid, cancelled: false, total: r.total, offset, hits, tookMs: performance.now() - t0 };
  }

  function cancel(session: string, qid: number): void {
    const s = sessionOf(session);
    s.cancelledUpTo = Math.max(s.cancelledUpTo, qid);
    if (s.resultQid <= qid) {
      s.result = null;
      s.resultQid = 0;
    }
  }

  async function card(id: number, tag: string): Promise<CardLibraryCardResult> {
    await ready;
    if (!Number.isInteger(id) || id < 0 || id >= table.count || table.dead(id)) {
      return { json: null, error: 'That card is no longer in the library.' };
    }
    const s = srcById(table.src(id));
    if (!s) return { json: null, error: 'That card’s source was removed.' };
    try {
      const reader = await readerOf(s);
      const bytes = await reader.read(table.entry(id));
      const json = await opts.cardJson(bytes, table.idx(id), typeof tag === 'string' ? tag : '');
      return json ? { json } : { json: null, error: 'The card could not be found in its file.' };
    } catch (err) {
      return { json: null, error: `The card’s file could not be read (${err instanceof Error ? err.message : String(err)}).` };
    }
  }

  // ── start ────────────────────────────────────────────────────────────

  const ready = load()
    .catch(() => {
      /* an unusable directory leaves an empty library */
    })
    .finally(() => {
      loading = false;
      for (const s of sources) {
        if (s.status === 'downloading' && s.url) downloadQueue.push(s.id);
        if (s.status === 'copying') void copyIn(s);
      }
      void runDownloads();
      emitStatusSoon();
    });
  const loopDone = loop();

  return {
    ready,
    status,
    addPaths,
    download,
    cancelDownload,
    remove,
    rebuild,
    setPaused,
    query,
    page,
    cancel,
    closeSession: (id) => {
      sessions.delete(id);
    },
    card,
    idle: async () => {
      await ready;
      for (;;) {
        const work = !paused && (repair.size > 0 || nextSource() !== null);
        if (!work && parked && downloads.size === 0 && downloadQueue.length === 0 && copying === 0 && !downloadRunning) return;
        await new Promise((r) => setTimeout(r, 15));
      }
    },
    close: async () => {
      closed = true;
      for (const c of downloadAbort.values()) c.abort();
      wake();
      while (parkWaiters.length) parkWaiters.shift()!();
      await loopDone.catch(() => {});
      if (statusTimer) clearTimeout(statusTimer);
      for (const t of retireTimers) clearTimeout(t);
      retireTimers.clear();
      for (const id of [...readers.keys()]) await dropReader(id);
      for (const s of segments) closeSegment(s);
    },
  };
}

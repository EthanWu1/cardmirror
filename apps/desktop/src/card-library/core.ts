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

import * as crypto from 'node:crypto';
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
  CARD_LIBRARY_PACK_LABEL,
  type CardLibraryExportStatus,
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
import type { ExportWant, ExportedCard, ExtractedCard } from './extract.js';
import {
  CARD_LIBRARY_MIN_QUALITY,
  CARD_LIBRARY_SOURCES_SCAN,
  type CardLibrarySourceCardsParams,
  type CardLibrarySourcesParams,
  type CardLibrarySourcesResult,
  type CardLibraryCiteFields,
  type CardLibraryStanceParams,
  type CardLibraryStanceResult,
  type CardLibraryStanceStatus,
} from '../../../../src/editor/card-library-protocol.js';
import { cleanTag } from './tag-clean.js';
import { groupSources, sourceRow, type SourceCard } from './source-group.js';
import { normalizeLibraryCite, parseLibraryCite, pickCiteFields } from './cite-normalize.js';
import { stripPreviewCite } from '../../../../src/editor/card-library-body.js';
import { fallbackQuality } from './quality.js';
import { rankByBandAndQuality, relaxedQueries } from './rank.js';
import { orderByStance, tagOnClaim, type StanceScorer } from './stance/stance.js';
import type { NliScore } from './stance/nli.js';
import { FLAG_HIGHLIGHT } from './card-table.js';
import { SIG_BYTES } from './near-dup.js';
import { extrasFromJson } from './enrich.js';
import { DEFAULT_ZIP_LIMITS, ZipFile, readZipDirectory, type ZipLimits } from './zip-reader.js';
import { DownloadError, bulkHostAllowed, checkBulkUrl, downloadResumable, isCaselistDownloadUrl, type FetchLike } from './download.js';
import {
  PACK_EXT,
  PackError,
  PackFile,
  PackWriter,
  cardAt,
  extractedOf,
  fileSha256,
  metaName,
  metaOf,
  extrasMeta,
  parseMetaChunk,
  reId,
  type PackCardMeta,
} from './pack.js';
import { DRIVE_FAILED, driveConfirmUrl, driveDownloadUrl, driveFileId, driveHostAllowed } from './drive.js';

export interface CardLibraryCoreOptions {
  /** userData; the library lives in <dataDir>/card-library. */
  dataDir: string;
  /** Word bytes -> cards (a worker pool in the service). */
  extract(bytes: Uint8Array): Promise<ExtractedCard[]>;
  /** Word bytes -> the card at `idx` as ProseMirror JSON. */
  cardJson(bytes: Uint8Array, idx: number, tag: string): Promise<unknown>;
  /** Word bytes -> the asked-for cards with their JSON (library pack
   *  export). Without it, export is not offered. */
  exportCards?(bytes: Uint8Array, want: ExportWant[]): Promise<Array<ExportedCard | null>>;
  /** The shared library pack link built into this copy (card-pack.json
   *  at build time), if any. */
  builtInPack?: BuiltInPack | null;
  /** Free bytes on a disk (default: fs.statfs). */
  freeBytes?: (dir: string) => Promise<number>;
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
  /** The session's latest result grouped by the source its cards were cut from. */
  sources(session: string, params: CardLibrarySourcesParams): Promise<CardLibrarySourcesResult>;
  /** The cards of one source of the latest sources answer. */
  sourceCards(session: string, params: CardLibrarySourceCardsParams): Promise<CardLibraryQueryResult>;
  stanceStatus(): Promise<CardLibraryStanceStatus>;
  /** Start the filter's one-time model download. */
  stanceDownload(): Promise<{ started: boolean }>;
  /** Write every distinct card to a library pack at `file` (a path main
   *  got from the save dialog), in the background. With `skipHidden`,
   *  only the cards strict mode shows (a cite, sane sizes, quality at or
   *  above CARD_LIBRARY_MIN_QUALITY). */
  exportPack(file: string, opts?: { skipHidden?: boolean }): Promise<{ started: boolean; note?: string }>;
  cancelExport(): void;
  /** Fetch the built-in shared library pack. */
  downloadPack(): Promise<{ started: boolean; note?: string }>;
  /** Resolves when nothing is downloading, copying or waiting to index. */
  idle(): Promise<void>;
  /** Resolves when no export is running. */
  exportIdle(): Promise<void>;
  close(): Promise<void>;
}

export interface BuiltInPack {
  url: string;
  sizeBytes: number;
  cards: number;
  sha256: string;
}

/** The built-in pack from build-time JSON, or null when there is none, its
 *  link is not a Google Drive file link, or it has no sha256 (without one a
 *  swapped Drive file would be accepted, so no pack is offered). */
export function parseBuiltInPack(x: unknown): BuiltInPack | null {
  const o = x as Partial<BuiltInPack> | null;
  if (!o || typeof o !== 'object' || typeof o.url !== 'string' || !o.url.trim()) return null;
  if (!driveFileId(o.url)) return null;
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
  const sha = typeof o.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(o.sha256.trim()) ? o.sha256.trim().toLowerCase() : '';
  if (!sha) return null;
  return { url: o.url.trim(), sizeBytes: num(o.sizeBytes), cards: num(o.cards), sha256: sha };
}

/** A pack download with no size given is capped here. */
export const PACK_DEFAULT_MAX_BYTES = 10 * 1024 ** 3;

/** A pack card's JSON larger than this is refused (a real card is KBs). */
export const MAX_CARD_JSON_CHARS = 2 * 1024 * 1024;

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
  /** Library packs: the size and whole-file sha256 the link promised. */
  expectBytes?: number;
  expectSha?: string;
  /** Library packs: from the manifest. */
  created?: string;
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
  /** Library packs: the open pack. */
  pack?: PackFile;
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
  // A pack card keeps the label of where it was first cut.
  if (src.kind === 'pack') return entryName || src.label;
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
  const builtInPack = opts.builtInPack ?? null;

  /** Library packs' "cut by N teams" per card (from teams.bin), by source. */
  const packTeams = new Map<number, { teams: Uint16Array; chunkCards: number }>();
  table.teamWeight = (id) => {
    const p = packTeams.get(table.src(id));
    if (!p) return 1;
    return p.teams[table.entry(id) * p.chunkCards + table.idx(id)] ?? 1;
  };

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
      // A pack is checked before it is read, also after a crash mid-copy.
      if (s.status === 'copying' && fs.existsSync(zipPathOf(s))) s.status = s.kind === 'pack' ? 'checking' : 'queued';
      checkpoint.set(s.id, { next: s.next, cards: s.cards, failed: s.failed });
    }
    // Packs' team counts first: dedupe slots below need them.
    for (const s of sources) {
      if (s.kind !== 'pack' || s.status === 'downloading' || s.status === 'copying' || s.status === 'checking') continue;
      // A failed check or download kept no file: its own message stays.
      if (s.status === 'error' && !fs.existsSync(zipPathOf(s))) continue;
      try {
        await loadPackTeams(s);
      } catch (err) {
        s.status = 'error';
        s.error = `The library pack could not be read (${err instanceof Error ? err.message : String(err)}).`;
      }
    }
    rebuildDerived();
    // Cards from before quality scores: scored in the background.
    toUpgrade = table.unscored();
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
    for (const s of [...sources]) if (s.kind === 'pack' && s.status === 'done') await dropOlderPacks(s);
  }

  async function loadPackTeams(s: SourceState): Promise<void> {
    const pack = await PackFile.open(zipPathOf(s));
    try {
      packTeams.set(s.id, { teams: await pack.teams(), chunkCards: pack.manifest.chunkCards });
    } finally {
      await pack.close();
    }
  }

  /** A newer pack is in: older packs FROM THE SAME PLACE leave the library.
   *  The built-in (downloaded) pack only replaces the built-in pack, and a
   *  pack file the user imported only replaces earlier imported ones, so a
   *  small pack from a friend never deletes the big shared download. */
  async function dropOlderPacks(s: SourceState): Promise<void> {
    const builtIn = (x: SourceState): boolean => x.origin === 'built-in';
    for (const old of sources.filter((x) => x.kind === 'pack' && x.id < s.id && builtIn(x) === builtIn(s))) await removeNow(old.id);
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
  let checking = 0;
  let exportStatus: CardLibraryExportStatus | null = null;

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
      ...(s.created ? { created: s.created } : {}),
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
      busy: loopBusy || downloads.size > 0 || copying > 0 || checking > 0,
      sources: sources.map(info),
      cards,
      unique: table.uniqueCount(),
      groups: table.groupTotal(),
      upgrading: toUpgrade.length,
      diskBytes,
      ...(builtInPack ? { builtInPack: { sizeBytes: builtInPack.sizeBytes, cards: builtInPack.cards } } : {}),
      ...(exportStatus ? { export: { ...exportStatus } } : {}),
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
  const zipPathOf = (s: SourceState): string => path.join(sourcesDir, String(s.id), s.kind === 'pack' ? `source${PACK_EXT}` : 'source.zip');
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
    if (s.kind === 'pack') {
      // Checked whole (manifest and checksum) when it came in; opening
      // again re-checks its layout.
      const pack = await PackFile.open(zipPathOf(s));
      return {
        count: pack.chunks,
        name: (i) => metaName(i),
        read: (i) => pack.metaBytes(i),
        close: () => pack.close(),
        pack,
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
      const dup = sources.find((s) => s.origin === p && s.kind !== 'caselist' && s.kind !== 'pack');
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
      } else if (st.isFile() && p.toLowerCase().endsWith(PACK_EXT)) {
        // A library pack: copied in, then checked whole before reading.
        const s = newSource({
          kind: 'pack',
          label: CARD_LIBRARY_PACK_LABEL,
          season: 0,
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
      diskAt = 0;
      if (s.kind === 'pack') {
        await checkPack(s);
        return;
      }
      s.status = 'queued';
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

  /** A library pack now in the library's own folder: check its manifest
   *  and checksum (and every zip guard), then queue it. A bad pack is
   *  deleted and the source shows why. Never throws. */
  async function checkPack(s: SourceState): Promise<void> {
    checking++;
    s.status = 'checking';
    delete s.error;
    emitChanged();
    try {
      const pack = await PackFile.open(zipPathOf(s), { verify: true });
      try {
        const teams = await pack.teams();
        if (!srcById(s.id)) return;
        packTeams.set(s.id, { teams, chunkCards: pack.manifest.chunkCards });
        s.files = pack.chunks;
        s.created = pack.manifest.created;
      } finally {
        await pack.close();
      }
      s.status = 'queued';
    } catch (err) {
      packTeams.delete(s.id);
      await fsp.rm(zipPathOf(s), { force: true }).catch(() => {});
      if (srcById(s.id)) {
        s.status = 'error';
        s.error = err instanceof Error ? err.message : String(err);
      }
    } finally {
      checking--;
      diskAt = 0;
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

  /** Fetch the shared library pack whose link is built into this copy. */
  async function downloadPack(): Promise<{ started: boolean; note?: string }> {
    await ready;
    if (!builtInPack) return { started: false, note: 'This copy of CardMirror has no shared card library link.' };
    const id = driveFileId(builtInPack.url);
    if (!id) return { started: false, note: 'The built-in card library link is not a Google Drive file link.' };
    const mine = sources.filter((s) => s.kind === 'pack');
    if (mine.some((s) => s.status === 'downloading' || s.status === 'checking' || s.status === 'copying')) return { started: false, note: 'Already downloading.' };
    // A failed attempt continues (its partial file is kept).
    let s = mine.find((x) => x.status === 'error' && x.cards === 0 && x.origin === 'built-in');
    const url = driveDownloadUrl(id);
    if (s) {
      if (s.url !== url) await fsp.rm(partPathOf(s), { force: true }).catch(() => {});
      s.status = 'downloading';
      s.url = url;
      delete s.error;
    } else {
      s = newSource({ kind: 'pack', label: CARD_LIBRARY_PACK_LABEL, season: 0, status: 'downloading', origin: 'built-in', fileName: `library${PACK_EXT}`, url });
    }
    s.expectBytes = builtInPack.sizeBytes;
    if (builtInPack.sha256) s.expectSha = builtInPack.sha256;
    else delete s.expectSha;
    await fsp.mkdir(path.join(sourcesDir, String(s.id)), { recursive: true });
    await writeState();
    if (!downloadQueue.includes(s.id)) downloadQueue.push(s.id);
    void runDownloads();
    emitChanged();
    return { started: true };
  }

  /** The pack download itself: Drive only, size-capped, checksum-checked. */
  async function fetchPack(s: SourceState, signal: AbortSignal): Promise<void> {
    const url = s.url ?? '';
    const id = driveFileId(url);
    if (!id || !driveHostAllowed(url)) throw new DownloadError('bad-url', 'The card library link is not a Google Drive file link.');
    const expect = s.expectBytes ?? 0;
    const maxBytes = expect > 0 ? Math.ceil(expect * 1.1) : PACK_DEFAULT_MAX_BYTES;
    if (expect > 0) {
      let got = 0;
      try {
        got = (await fsp.stat(partPathOf(s))).size;
      } catch {
        got = 0;
      }
      let free = Infinity;
      try {
        free = await (opts.freeBytes ?? (async (dir: string) => {
          const st = await fsp.statfs(dir);
          return Number(st.bavail) * Number(st.bsize);
        }))(path.dirname(partPathOf(s)));
      } catch {
        /* unknown: the download's own check still runs */
      }
      // The pack, then its index (about a tenth more), and room to spare.
      const need = expect - got + Math.ceil(expect * 0.1) + 1024 ** 3;
      if (free < need) {
        const gb = (n: number): string => (n / 1024 ** 3).toFixed(1);
        throw new DownloadError('disk', `Not enough disk space: the card library needs about ${gb(need)} GB and ${gb(Math.max(0, free))} GB is free.`);
      }
    }
    let confirmTried = false;
    await downloadResumable({
      url,
      partPath: partPathOf(s),
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
      ...(opts.sleep ? { sleep: opts.sleep } : {}),
      ...(opts.freeBytes ? { freeBytes: opts.freeBytes } : {}),
      signal,
      ...(s.etag ? { etag: s.etag } : {}),
      onEtag: (e) => {
        s.etag = e;
      },
      onProgress: (p) => {
        downloads.set(s.id, p);
        emitStatusSoon();
      },
      maxBytes,
      accept: 'application/octet-stream, */*',
      allowRedirect: (u) => driveHostAllowed(u),
      onHtml: (html) => {
        if (confirmTried) return null;
        confirmTried = true;
        return driveConfirmUrl(html, id);
      },
      htmlMessage: DRIVE_FAILED,
      goneMessage: DRIVE_FAILED,
    });
    if (s.expectSha) {
      const sha = await fileSha256(partPathOf(s), signal);
      if (sha !== s.expectSha) {
        await fsp.rm(partPathOf(s), { force: true }).catch(() => {});
        delete s.etag;
        throw new DownloadError('refused', 'The downloaded card library did not match its checksum, so it was deleted. Try again later.');
      }
    }
  }

  async function downloadOne(s: SourceState): Promise<void> {
    const ctl = new AbortController();
    downloadAbort.set(s.id, ctl);
    downloads.set(s.id, { got: 0, total: 0, waitingMs: 0 });
    emitStatusSoon();
    if (s.kind === 'pack') {
      let fetched = false;
      try {
        await fetchPack(s, ctl.signal);
        fetched = true;
      } catch (err) {
        if (srcById(s.id) && !(err instanceof DownloadError && err.kind === 'cancelled')) {
          s.status = 'error';
          s.error = err instanceof Error ? err.message : String(err);
        }
      } finally {
        downloadAbort.delete(s.id);
      }
      if (fetched && srcById(s.id)) {
        try {
          await fsp.rename(partPathOf(s), zipPathOf(s));
          // No await between these two, so the library never looks idle.
          downloads.delete(s.id);
          await checkPack(s);
          return;
        } catch (err) {
          s.status = 'error';
          s.error = `Could not keep the download (${err instanceof Error ? err.message : String(err)}).`;
        }
      }
      downloads.delete(s.id);
      await writeState().catch(() => {});
      wake();
      emitChanged();
      return;
    }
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
        // A redirect may only go to openCaselist's own hosts or its bucket.
        allowRedirect: (u) => bulkHostAllowed(u.hostname),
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
    // Running from here until the first park (idle() and withLoopHeld wait
    // for a real park, not the initial state).
    parked = false;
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
        if (!s && upgradeQueue().length > 0) {
          loopBusy = true;
          await runUpgrade();
          continue;
        }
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
    const meta: RowMeta = { c: c.cite, s: c.shortCite, p: c.preview, n: entryName, ...(c.extras ? { f: c.extras.f } : {}) };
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

  // ── upgrade: score cards read before scores existed ──────────────────
  //
  // A library from an older CardMirror has cards with no quality score and
  // no near-copy signature. Nothing is downloaded again: each such card's
  // file is read again from the copy already on disk (a source zip, a
  // folder, or a library pack's stored bodies), its score and signature
  // written into its record in place, and every few hundred files the
  // card files are rewritten and slots and groups recomputed. Until a card
  // is scored it shows as it did before (strict mode lets it through).

  let toUpgrade: number[] = [];
  const upgradeQueue = (): number[] => (paused ? [] : toUpgrade);
  const UPGRADE_FILES_PER_CHECKPOINT = 300;

  async function runUpgrade(): Promise<void> {
    const byFile = new Map<string, number[]>();
    for (const id of toUpgrade) {
      if (table.dead(id) || table.quality(id) >= 0) continue;
      const key = fileKey(table.src(id), table.entry(id));
      const list = byFile.get(key);
      if (list) list.push(id);
      else byFile.set(key, [id]);
    }
    toUpgrade = [];
    let files = 0;
    let changed = false;
    const checkpointUpgrade = async (): Promise<void> => {
      if (!changed) return;
      changed = false;
      await rewriteCards();
      rebuildDerived();
      for (const sess of sessions.values()) {
        sess.result = null;
        sess.resultQid = 0;
      }
      emitChanged();
    };
    for (const [, list] of byFile) {
      if (stopNow()) {
        // Picked up again on the next turn of the loop.
        toUpgrade.push(...list);
        continue;
      }
      const first = list[0]!;
      const s = srcById(table.src(first));
      if (!s) continue;
      let cards: ExtractedCard[] | null = null;
      try {
        cards = await cardsOf(s, await readerOf(s), table.entry(first));
      } catch {
        cards = null;
      }
      for (const id of list) {
        const c = cards?.find((x) => x.idx === table.idx(id) && x.hashHi === table.hashHi(id) && x.hashLo === table.hashLo(id));
        if (c?.extras && c.extras.sig.length > 0) {
          table.setQuality(id, c.extras.q, c.extras.hl > 0);
          table.setSig(id, c.extras.ay, c.extras.sig);
        } else {
          // The card can no longer be read: score it from its record.
          const f = table.flags(id);
          table.setQuality(id, fallbackQuality({ hasCite: (f & FLAG_HAS_CITE) !== 0, fullCite: (f & FLAG_FULL_CITE) !== 0, marked: table.marked(id), words: table.words(id) }), false);
        }
        changed = true;
      }
      if (++files % UPGRADE_FILES_PER_CHECKPOINT === 0) await checkpointUpgrade();
      emitStatusSoon();
    }
    await checkpointUpgrade();
  }

  /** A card's score and signature as record fields (none: unscored, the
   *  upgrade pass scores it later). */
  function extrasRecord(c: ExtractedCard): { quality?: number; ayKey?: number; sig?: ArrayLike<number> } {
    const x = c.extras;
    return x && x.sig.length > 0 ? { quality: x.q, ayKey: x.ay, sig: x.sig } : {};
  }

  function flagsOf(c: ExtractedCard): number {
    let f = 0;
    if (c.extras && c.extras.hl > 0) f |= FLAG_HIGHLIGHT;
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
    const fileTeam = strHash(teamKeyOf(s, entryName));
    const pack = s.kind === 'pack';
    for (const c of cards) {
      const id = table.append({
        hashHi: c.hashHi,
        hashLo: c.hashLo,
        entry,
        // A pack card stands for its own teams (teamWeight), never for
        // its neighbours'.
        team: pack ? strHash(`${s.id}/${entry}/${c.idx}`) : fileTeam,
        marked: c.marked,
        src: s.id,
        idx: c.idx,
        season: c.season ?? s.season,
        flags: flagsOf(c),
        words: c.words,
        ...extrasRecord(c),
      });
      if (table.place(id)) addRow(s, entry, pack ? (c.source ?? '') : entryName, id, c);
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

  /** One file's cards: a Word file parsed (worker pool), or a pack's
   *  meta chunk read and schema-checked. */
  async function cardsOf(s: SourceState, reader: SourceReader, entry: number): Promise<ExtractedCard[]> {
    const bytes = await reader.read(entry);
    if (s.kind === 'pack') {
      if (!reader.pack) throw new Error('not a pack');
      const cards = parseMetaChunk(bytes, reader.pack.chunkSize(entry)).map(extractedOf);
      // Scores and near-copy signatures are taken as written only from the
      // built-in pack (its sha256 is pinned in this build). Anyone else's
      // pack could claim a top score or another card's signature to push
      // real cards out of their group, so its cards are scored here from
      // their bodies, as a version 1 pack's are.
      if (s.origin !== 'built-in') for (const c of cards) delete c.extras;
      if (cards.some((c) => !c.extras)) {
        const bodies = await reader.pack.bodyChunk(entry);
        for (const c of cards) {
          if (c.extras) continue;
          const x = extrasFromJson(bodies[c.idx], c.tag, c.cite, c.shortCite);
          if (x) c.extras = x;
        }
      }
      return cards;
    }
    return opts.extract(bytes);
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
    const start = (entry: number): Promise<ExtractedCard[] | null> => cardsOf(s, reader, entry).catch(() => null);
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
      if (s.kind === 'pack') await dropOlderPacks(s);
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
        cards = await cardsOf(s, reader, entry);
      } catch {
        cards = null;
      }
      if (!cards) continue;
      for (const id of list) {
        const c = cards.find((x) => x.idx === table.idx(id));
        if (c && table.isBest(id) && !table.indexed.a[id]) addRow(s, entry, c.source ?? name, id, c);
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
    // An export reading this source would silently miss its cards.
    stopExport(`${s?.label ?? 'A source'} left the library during the export. Export again.`);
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
    packTeams.delete(id);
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
    // An export reads card records that a rebuild throws away.
    rebuilding = true;
    try {
      stopExport('The library was rebuilt during the export. Export again once it is done.');
      await exportRun?.catch(() => {});
      await rebuildNow();
    } finally {
      rebuilding = false;
    }
    emitChanged();
  }

  async function rebuildNow(): Promise<void> {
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
      toUpgrade = [];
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

  /** Shown: the one card of its group of near copies; in strict mode (not
   *  "Show all") also a cite, sane sizes and a quality score at or above
   *  CARD_LIBRARY_MIN_QUALITY (a card not scored yet passes). */
  function visible(all: boolean): (seg: Segment, row: number) => boolean {
    return (seg, row) => {
      const id = seg.rowFrom[row]!;
      if (!table.isShown(id)) return false;
      return all || strictShown(id);
    };
  }

  /** Strict mode's own checks (a cite, sane sizes, a high enough score;
   *  a card not scored yet passes). */
  function strictShown(id: number): boolean {
    const f = table.flags(id);
    if ((f & FLAG_HAS_CITE) === 0 || (f & FILTERED_FLAGS) !== 0) return false;
    const q = table.quality(id);
    return q < 0 || q >= CARD_LIBRARY_MIN_QUALITY;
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

  /** One extend at a time per keyword result: preparePage walks and pops
   *  the result's shared pending heap across yields (page and sources can
   *  both be asked for the same result). */
  const extendTail = new WeakMap<QueryResult, Promise<unknown>>();

  function extend(r: SessionResult, need: number, aborted: () => boolean): Promise<boolean> {
    const prev = extendTail.get(r.kw) ?? Promise.resolve();
    const run = prev.then(
      () => extendNow(r, need, aborted),
      () => extendNow(r, need, aborted),
    );
    extendTail.set(
      r.kw,
      run.catch(() => {}),
    );
    return run;
  }

  async function extendNow(r: SessionResult, need: number, aborted: () => boolean): Promise<boolean> {
    const ok = visible(r.all);
    const ctl = { aborted, yieldNow: setImmediateP };
    while (r.accepted.length < need && r.raw < r.kw.total) {
      const chunk = Math.max(64, (need - r.accepted.length) * 2);
      if (!(await preparePage(r.kw, r.raw, chunk, ctl))) return false;
      const refs = pageRefs(r.kw, r.raw, chunk);
      if (refs.length === 0) break;
      r.raw += refs.length;
      for (const ref of refs) {
        if (!ok(ref.seg, ref.row)) continue;
        const id = ref.seg.rowFrom[ref.row]!;
        if (r.seen.has(id)) continue;
        r.seen.add(id);
        r.accepted.push(ref);
      }
    }
    return true;
  }

  function materialize(refs: QueryRef[], stance?: Map<number, 'for' | 'neutral' | 'against'>): CardLibraryHit[] {
    const hits: CardLibraryHit[] = [];
    for (const ref of refs) {
      const rec = readRecord(ref.seg, ref.row);
      const meta = rec.anchor as unknown as RowMeta;
      const id = ref.seg.rowFrom[ref.row]!;
      const src = srcById(table.src(id));
      const citeRaw = meta.c ?? '';
      let fields: CardLibraryCiteFields | null = null;
      // Read again from the original cite each time, so a library (or a
      // pack) indexed by an older CardMirror gets today's cleanup; the
      // stored fields (tidied) when the cite cannot be read now or the new
      // reading has less in it (fewer authors, no year).
      fields = pickCiteFields(citeRaw, meta.f);
      const cite = normalizeLibraryCite(citeRaw, fields, meta.s ?? '');
      const storedPreview = meta.p ?? '';
      // Cite text pasted into the body, left out here too for previews
      // stored by an older CardMirror (new ones are made without it).
      const preview = stripPreviewCite(storedPreview, citeRaw, table.marked(id) > 0);
      const label = stance?.get(id);
      hits.push({
        id,
        tag: trim(rec.text === '(no tag)' ? rec.text : cleanTag(rec.text) || rec.text, HIT_TEXT_MAX),
        tagRaw: trim(rec.text, HIT_TEXT_MAX),
        cite: trim(cite.text, HIT_TEXT_MAX),
        citeMark: cite.markTo <= HIT_TEXT_MAX ? [cite.markFrom, cite.markTo] : [0, 0],
        citeFields: fields,
        citeRaw: trim(citeRaw, HIT_TEXT_MAX),
        shortCite: meta.s ?? '',
        preview,
        source: sourceText(src, meta.n ?? ''),
        season: table.season(id),
        teams: table.teamsOf(id),
        words: table.words(id),
        tier: ref.tier,
        quality: table.quality(id),
        highlighted: (table.flags(id) & FLAG_HIGHLIGHT) !== 0 || storedPreview.includes('=='),
        ...(label ? { stance: label } : {}),
      });
    }
    return hits;
  }

  /** Visible cards ranked before the first page is cut (more are paged in
   *  match order after these). */
  const RANK_POOL = 400;
  /** Below this many matches, relaxed queries add more (rank.ts). */
  const RELAX_BELOW = 60;
  const RELAX_EACH = 150;

  /** Cards the relaxed queries find beyond the typed one, at their band. */
  async function addRelaxed(r: SessionResult, aborted: () => boolean): Promise<boolean> {
    for (const v of relaxedQueries(r.query)) {
      if (aborted()) return false;
      const kw = await runQuery(segments, v.query, { aborted, yieldNow: setImmediateP });
      if (!kw) return false;
      const sub: SessionResult = { kw, all: r.all, accepted: [], raw: 0, total: 0, query: v.query, seen: r.seen, stance: r.stance };
      if (!(await extend(sub, RELAX_EACH, aborted))) return false;
      for (const ref of sub.accepted) r.accepted.push({ ...ref, tier: Math.max(ref.tier, v.minTier) });
      r.total += sub.accepted.length;
    }
    return true;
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
    const query = String(params.query ?? '');
    const r: SessionResult = { kw, all, accepted: [], raw: 0, total: countVisible(kw, visible(all)), query, seen: new Set(), stance: new Map() };
    const limit = Math.max(0, Math.min(200, params.limit | 0));
    if (!(await extend(r, Math.max(limit, RANK_POOL), aborted)) || aborted()) return cancelled(qid, t0);
    if (r.total < RELAX_BELOW && !(await addRelaxed(r, aborted))) return cancelled(qid, t0);
    if (aborted()) return cancelled(qid, t0);
    // Tag match first, then highlighted cards, then quality (rank.ts).
    const ranked = rankByBandAndQuality(
      r.accepted.map((ref) => {
        const id = ref.seg.rowFrom[ref.row]!;
        const quality = table.quality(id);
        // The highlight flag is set with the score: unknown until scored.
        const highlighted = quality < 0 ? undefined : (table.flags(id) & FLAG_HIGHLIGHT) !== 0;
        return { ref, tier: ref.tier, quality, highlighted };
      }),
    );
    r.accepted = ranked.map((x) => x.ref);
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
      hits = materialize(r.accepted.slice(offset, offset + limit), r.stance);
    } catch {
      return cancelled(params.qid, t0);
    }
    return { qid: params.qid, cancelled: false, total: r.total, offset, hits, tookMs: performance.now() - t0 };
  }

  /** The cards the stance filter scored for a result (by session result),
   *  in their keyword-and-quality order, with their scores. */
  const stanceHeads = new WeakMap<SessionResult, { head: QueryRef[]; scores: NliScore[]; hidden: number; onClaim: boolean[] }>();

  async function stance(session: string, params: CardLibraryStanceParams): Promise<CardLibraryStanceResult> {
    const t0 = performance.now();
    const s = sessionOf(session);
    const r = s.result;
    const limit = Math.max(0, Math.min(200, params.limit | 0));
    const out = (state: CardLibraryStanceResult['state'], extra: Partial<CardLibraryStanceResult> = {}): CardLibraryStanceResult => ({
      qid: params.qid,
      cancelled: false,
      state,
      hits: [],
      total: r?.total ?? 0,
      scored: 0,
      hidden: 0,
      tookMs: performance.now() - t0,
      ...extra,
    });
    if (!r || s.resultQid !== params.qid) return { ...out('ok'), cancelled: true };
    if (!opts.stance) return out('missing');
    let done = stanceHeads.get(r);
    if (!done) {
      const head = r.accepted.slice(0, Math.max(1, opts.stanceTop ?? 60));
      if (head.length === 0) return out('ok');
      let pairs: Array<{ premise: string; hypothesis: string }>;
      try {
        pairs = head.map((ref) => {
          const text = readRecord(ref.seg, ref.row).text;
          return { premise: cleanTag(text) || text, hypothesis: r.query };
        });
      } catch {
        return { ...out('ok'), cancelled: true };
      }
      let scores: NliScore[] | null;
      try {
        scores = await opts.stance.score(pairs);
      } catch (err) {
        return out('error', { error: err instanceof Error ? err.message : String(err) });
      }
      if (!scores) return out('missing');
      if (s.result !== r) return { ...out('ok'), cancelled: true };
      // Another call for this result may have finished while this one
      // waited for the model: keep its bookkeeping (its hidden count).
      done = stanceHeads.get(r);
      if (!done) {
        done = { head, scores, hidden: 0, onClaim: pairs.map((p) => tagOnClaim(p.premise, r.query)) };
        stanceHeads.set(r, done);
      }
    }
    const against = params.against === true;
    const ordered = orderByStance(done.head, done.scores, against, done.onClaim);
    const inHead = new Set(done.head);
    const rest = r.accepted.filter((ref) => !inHead.has(ref));
    r.accepted = [...ordered.map((x) => x.item), ...rest];
    for (const x of ordered) r.stance.set(x.item.seg.rowFrom[x.item.row]!, x.stance);
    // The total counts the hidden cards once, whichever way the toggle is.
    const hiddenNow = against ? 0 : done.head.length - ordered.length;
    r.total += done.hidden - hiddenNow;
    done.hidden = hiddenNow;
    let hits: CardLibraryHit[];
    try {
      hits = materialize(r.accepted.slice(0, limit), r.stance);
    } catch {
      return { ...out('ok'), cancelled: true };
    }
    return out('ok', { hits, total: r.total, scored: done.head.length, hidden: hiddenNow });
  }

  /** Each result's last sources answer: source key -> its cards in result order. */
  const sourceRefs = new WeakMap<SessionResult, Map<string, QueryRef[]>>();

  async function resultSources(session: string, params: CardLibrarySourcesParams): Promise<CardLibrarySourcesResult> {
    const t0 = performance.now();
    const s = sessionOf(session);
    const r = s.result;
    const off = (): CardLibrarySourcesResult => ({ qid: params.qid, cancelled: true, sources: [], total: 0, scanned: 0, capped: false, tookMs: performance.now() - t0 });
    if (!r || s.resultQid !== params.qid) return off();
    const aborted = (): boolean => closed || s.result !== r;
    const cap = CARD_LIBRARY_SOURCES_SCAN;
    if (!(await extend(r, cap, aborted)) || aborted()) return off();
    const refs = r.accepted.slice(0, cap);
    const cards: SourceCard[] = [];
    const refOf = new Map<number, QueryRef>();
    try {
      for (let i = 0; i < refs.length; i++) {
        if (i % 250 === 249) {
          await setImmediateP();
          if (aborted()) return off();
        }
        const ref = refs[i]!;
        const id = ref.seg.rowFrom[ref.row]!;
        const meta = readRecord(ref.seg, ref.row).anchor as unknown as RowMeta;
        // The stored reading when it has a title or URL (cheap); else read
        // the cite again, as a hit would.
        let fields: CardLibraryCiteFields | null = meta.f && (meta.f.t || meta.f.u) ? meta.f : null;
        if (!fields) {
          try {
            fields = pickCiteFields(meta.c ?? '', meta.f);
          } catch {
            fields = null;
          }
        }
        refOf.set(id, ref);
        cards.push({ id, fields, team: table.team(id), teams: table.teamsOf(id), season: table.season(id), quality: table.quality(id) });
      }
    } catch {
      return off();
    }
    const groups = groupSources(cards);
    const byKey = new Map<string, QueryRef[]>();
    for (const g of groups) byKey.set(g.key, g.ids.map((id) => refOf.get(id)!));
    sourceRefs.set(r, byKey);
    const limit = Math.max(0, Math.min(200, params.limit | 0));
    return {
      qid: params.qid,
      cancelled: false,
      sources: groups.slice(0, limit).map(sourceRow),
      total: groups.length,
      scanned: refs.length,
      capped: r.accepted.length > cap || r.raw < r.kw.total,
      tookMs: performance.now() - t0,
    };
  }

  async function sourceCards(session: string, params: CardLibrarySourceCardsParams): Promise<CardLibraryQueryResult> {
    const t0 = performance.now();
    const s = sessionOf(session);
    const r = s.result;
    const refs = r && s.resultQid === params.qid ? sourceRefs.get(r)?.get(String(params.key ?? '')) : undefined;
    if (!r || !refs) return cancelled(params.qid, t0);
    const limit = Math.max(0, Math.min(200, params.limit | 0));
    let hits: CardLibraryHit[];
    try {
      hits = materialize(refs.slice(0, limit), r.stance);
    } catch {
      return cancelled(params.qid, t0);
    }
    return { qid: params.qid, cancelled: false, total: refs.length, offset: 0, hits, tookMs: performance.now() - t0 };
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
      if (s.kind === 'pack') {
        // Straight from the pack; fresh heading ids every time.
        const stored = reader.pack ? await reader.pack.cardJson(table.entry(id), table.idx(id)) : null;
        if (!stored) return { json: null, error: 'The card could not be found in the library pack.' };
        // A card is a few KB; one this big would freeze the editor.
        if (JSON.stringify(stored).length > MAX_CARD_JSON_CHARS) return { json: null, error: 'That card is too large to insert.' };
        return { json: reId(stored, () => crypto.randomUUID()) };
      }
      const bytes = await reader.read(table.entry(id));
      const json = await opts.cardJson(bytes, table.idx(id), typeof tag === 'string' ? tag : '');
      return json ? { json } : { json: null, error: 'The card could not be found in its file.' };
    } catch (err) {
      return { json: null, error: `The card’s file could not be read (${err instanceof Error ? err.message : String(err)}).` };
    }
  }

  // ── library pack export ──────────────────────────────────────────────

  let exportCtl: AbortController | null = null;
  let exportRun: Promise<void> | null = null;
  /** Why a running export was stopped by the library itself (a source
   *  removed under it), or '' (cancelled by the user). */
  let exportStopReason = '';
  /** A rebuild is under way: card ids are about to be reused. */
  let rebuilding = false;

  function stopExport(reason: string): void {
    if (!exportCtl) return;
    exportStopReason = reason;
    exportCtl.abort();
  }

  interface ExportGroup {
    src: number;
    entry: number;
    ids: number[];
    /** "Cut by N teams" per id, as it was when the export started. */
    teams: number[];
  }
  type ExportItem = { meta: PackCardMeta; json: unknown; teams: number } | null;

  async function exportPack(file: string, how: { skipHidden?: boolean } = {}): Promise<{ started: boolean; note?: string }> {
    await ready;
    if (exportCtl) return { started: false, note: 'An export is already running.' };
    if (rebuilding) return { started: false, note: 'The library is being rebuilt. Export once it is done.' };
    if (!opts.exportCards) return { started: false, note: 'Export is not available in this window.' };
    if (typeof file !== 'string' || !path.isAbsolute(file) || !file.toLowerCase().endsWith(PACK_EXT)) {
      return { started: false, note: `Choose a ${PACK_EXT} file to save to.` };
    }
    const rel = path.relative(path.resolve(root), path.resolve(file));
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
      return { started: false, note: 'Save the pack outside CardMirror’s own library folder.' };
    }
    if (table.uniqueCount() === 0) return { started: false, note: 'The library has no cards to export yet.' };
    const ctl = new AbortController();
    exportCtl = ctl;
    exportStopReason = '';
    exportStatus = { state: 'running', files: 0, filesDone: 0, cards: 0, skipped: 0, bytes: 0, fileName: path.basename(file), tookMs: 0 };
    exportRun = runExport(file, ctl, exportStatus, how.skipHidden === true).finally(() => {
      exportCtl = null;
      exportRun = null;
      emitStatusSoon();
    });
    emitStatusSoon();
    return { started: true };
  }

  /** A pack card re-exported: the score and signature it has in this
   *  library (a version 1 pack's cards were scored on import). */
  function withScore(m: PackCardMeta, id: number): PackCardMeta {
    if (m.q !== undefined && m.sg) return m;
    const q = table.quality(id);
    if (q < 0) return m;
    const c = extractedOf(m, table.idx(id));
    let f: CardLibraryCiteFields | null = null;
    try {
      f = parseLibraryCite(m.c);
    } catch {
      f = null;
    }
    c.extras = { q, f, ay: table.ayKey(id), sig: table.sigOf(id), hl: (table.flags(id) & FLAG_HIGHLIGHT) !== 0 ? Math.max(1, m.m) : 0 };
    return { ...m, ...extrasMeta(c) };
  }

  /** One file's (or pack chunk's) cards for the pack, in `g.ids` order. */
  async function exportGroup(g: ExportGroup): Promise<ExportItem[]> {
    const s = srcById(g.src);
    if (!s) return g.ids.map(() => null);
    const reader = await readerOf(s);
    if (s.kind === 'pack') {
      if (!reader.pack) return g.ids.map(() => null);
      const metas = await reader.pack.meta(g.entry);
      const bodies = await reader.pack.bodyChunk(g.entry);
      return g.ids.map((id, k) => {
        const m = metas[table.idx(id)];
        const json = cardAt(bodies, table.idx(id));
        return m && json ? { meta: withScore(m, id), json, teams: g.teams[k]! } : null;
      });
    }
    const bytes = await reader.read(g.entry);
    const want: ExportWant[] = g.ids.map((id) => ({ idx: table.idx(id), hashHi: table.hashHi(id), hashLo: table.hashLo(id) }));
    const got = await opts.exportCards!(bytes, want);
    const label = sourceText(s, reader.name(g.entry));
    return g.ids.map((id, k) => {
      const r = got[k];
      return r ? { meta: metaOf(r.card, table.season(id), label), json: r.json, teams: g.teams[k]! } : null;
    });
  }

  async function runExport(file: string, ctl: AbortController, st: CardLibraryExportStatus, skipHidden: boolean): Promise<void> {
    const t0 = performance.now();
    const part = `${file}.part`;
    let writer: PackWriter | null = null;
    const inFlight: Array<Promise<ExportItem[] | null>> = [];
    try {
      // Every distinct card's best variant now, grouped by the file it is
      // in. Card records never change (a rebuild cancels the export), so
      // only the team counts are copied.
      const groups = new Map<string, ExportGroup>();
      for (let slot = 0; slot < table.slotCount; slot++) {
        const id = table.slotBest.a[slot]!;
        if (id >= table.count || table.dead(id)) continue;
        // One card per group of near copies, carrying the group's teams.
        if (!table.isShown(id)) continue;
        if (skipHidden && !strictShown(id)) continue;
        const key = `${table.src(id)}/${table.entry(id)}`;
        let g = groups.get(key);
        if (!g) {
          g = { src: table.src(id), entry: table.entry(id), ids: [], teams: [] };
          groups.set(key, g);
        }
        g.ids.push(id);
        g.teams.push(table.teamsOf(id));
      }
      const order = [...groups.values()].sort((a, b) => a.src - b.src || a.entry - b.entry);
      groups.clear();
      st.files = order.length;
      emitStatusSoon();
      writer = await PackWriter.create(part);
      let launch = 0;
      for (;;) {
        if (ctl.signal.aborted || closed) throw new Error('cancelled');
        while (inFlight.length < concurrency && launch < order.length) inFlight.push(exportGroup(order[launch++]!).catch(() => null));
        const head = inFlight.shift();
        if (!head) break;
        const g = order[st.filesDone]!;
        const items = await head;
        if (ctl.signal.aborted || closed) throw new Error('cancelled');
        for (let k = 0; k < g.ids.length; k++) {
          const it = items?.[k] ?? null;
          if (!it) {
            st.skipped++;
            continue;
          }
          try {
            await writer.add(it.meta, it.json, it.teams);
          } catch (err) {
            // One damaged card (from an imported pack) is skipped; a write
            // error stops the export.
            if (!(err instanceof PackError) || /Too many/.test(err.message)) throw err;
            st.skipped++;
          }
        }
        st.filesDone++;
        st.cards = writer.cardCount;
        st.bytes = writer.bytesWritten;
        st.tookMs = performance.now() - t0;
        emitStatusSoon();
      }
      if (writer.cardCount === 0) throw new Error('No card could be read again from its source.');
      const res = await writer.finish();
      writer = null;
      await fsp.rename(part, file);
      // What the build needs (apps/desktop/card-pack.json): fill in the
      // Google Drive link after uploading.
      const sidecar = path.join(path.dirname(file), `${path.basename(file, path.extname(file))}.card-pack.json`);
      await fsp
        .writeFile(sidecar, `${JSON.stringify({ url: '', sizeBytes: res.bytes, cards: res.manifest.cards, sha256: res.sha256 }, null, 2)}\n`)
        .catch(() => {});
      st.state = 'done';
      st.sha256 = res.sha256;
      st.bytes = res.bytes;
      st.cards = res.manifest.cards;
    } catch (err) {
      if (writer) await writer.abort();
      await fsp.rm(part, { force: true }).catch(() => {});
      if (exportStopReason) {
        st.state = 'error';
        st.error = exportStopReason;
      } else if (ctl.signal.aborted || closed) {
        st.state = 'cancelled';
      } else {
        st.state = 'error';
        st.error = `The export stopped: ${err instanceof Error ? err.message : String(err)}`;
      }
    } finally {
      await Promise.allSettled(inFlight);
      st.tookMs = performance.now() - t0;
    }
  }

  function cancelExport(): void {
    exportCtl?.abort();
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
        if (s.status === 'checking') void checkPack(s);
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
    stance,
    sources: resultSources,
    sourceCards,
    stanceStatus: async () =>
      opts.stance
        ? opts.stance.status()
        : { installed: false, downloading: false, got: 0, total: 0, bytes: 0, error: 'The “for my argument” filter is not available here.' },
    stanceDownload: async () => {
      if (!opts.stance) return { started: false };
      void opts.stance.download().then(() => emitStatusSoon());
      return { started: true };
    },
    exportPack,
    cancelExport,
    downloadPack,
    idle: async () => {
      await ready;
      for (;;) {
        const work = !paused && (repair.size > 0 || nextSource() !== null || toUpgrade.length > 0);
        if (!work && parked && downloads.size === 0 && downloadQueue.length === 0 && copying === 0 && checking === 0 && !downloadRunning) return;
        await new Promise((r) => setTimeout(r, 15));
      }
    },
    exportIdle: async () => {
      await exportRun?.catch(() => {});
    },
    close: async () => {
      closed = true;
      exportCtl?.abort();
      await exportRun?.catch(() => {});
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

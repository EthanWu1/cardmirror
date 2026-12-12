/**
 * Card library CORE: pure Node, no Electron.
 *
 * Builds and searches the card library under <dataDir>/card-library:
 *
 *   state.json               sources, progress, paused (written atomically)
 *   sources/<id>/files.json  the Word files of a folder or a pick of files
 *   sources/<id>/source.zip  the library's own copy of an added zip, or a
 *                            downloaded caselist bulk zip
 *   sources/<id>/download.part  a bulk zip still downloading
 *   sources/<id>/cards.json  the cards read from the source so far
 *
 * The library starts empty. A user adds Word files, a folder (read in
 * place) or a zip of Word files (copied in, so it can be moved or deleted
 * afterwards), or downloads an openCaselist caselist's bulk zip. The only
 * network use is that download (download.ts), one at a time, to a link the
 * renderer resolved with the user's own openCaselist sign-in; its token is
 * kept in memory for that download only, never written down.
 *
 * Reading goes one source at a time, one file at a time, with the app's
 * own Word importer, and checkpoints every few files: cards.json first,
 * then state.json. A crash or quit loses at most the files since the last
 * checkpoint, which are read again on the next start.
 *
 * Search runs in memory over tag and cite. Cards with the same normalized
 * body are one card: the best copy is shown (a full cite, then any cite,
 * then the most underlining and highlighting, then the newest source), and
 * the number of files holding it ranks it. Insert reads the card again
 * from its file (`card`), so no card bodies are stored.
 */

import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import {
  CARD_LIBRARY_PACK_LABEL,
  CARD_LIBRARY_SHARED_PACK_LABEL,
  type CardLibraryAddResult,
  type CardLibraryBuiltInPack,
  type CardLibraryCardResult,
  type CardLibraryDownloadRequest,
  type CardLibraryDownloadResult,
  type CardLibraryExportStatus,
  type CardLibraryHit,
  type CardLibraryPageParams,
  type CardLibraryPreview,
  type CardLibraryQueryParams,
  type CardLibraryQueryResult,
  type CardLibrarySourceInfo,
  type CardLibrarySourceKind,
  type CardLibrarySourceStatus,
  type CardLibraryStatus,
} from '../../../../src/editor/card-library-protocol.js';
import { cardJsonAt, cardsJsonAt, extractLibraryCards, type ExtractedCard } from './extract.js';
import { DEFAULT_ZIP_LIMITS, ZipFile, readZipDirectory, type ZipLimits } from './zip-reader.js';
import { DownloadError, checkBulkUrl, downloadResumable, isCaselistDownloadUrl, type DownloadProgress, type FetchLike } from './download.js';
import { PACK_EXT, PackError, PackFile, PackWriter, extractedOf, fileSha256, metaOf, reId } from './pack.js';
import { DRIVE_FAILED, driveConfirmUrl, driveDownloadUrl, driveFileId, driveHostAllowed } from './drive.js';

/** The shared pack this build links to (card-pack-build.ts). */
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

export interface CardLibraryCoreOptions {
  /** userData; the library lives in <dataDir>/card-library. */
  dataDir: string;
  /** Word bytes -> cards. Default: the app's importer, on this thread. */
  extract?(bytes: Uint8Array): Promise<ExtractedCard[]>;
  /** Word bytes -> the card at `idx` as ProseMirror JSON. */
  cardJson?(bytes: Uint8Array, idx: number, tag: string): Promise<unknown>;
  onChanged?(): void;
  onStatus?(status: CardLibraryStatus): void;
  /** Checkpoint after this many files... Default 25. */
  checkpointFiles?: number;
  /** ...or this long since the last checkpoint. Default 3 s. */
  checkpointMs?: number;
  /** Word files in one folder, at most. Default 50,000. */
  maxFolderFiles?: number;
  zipLimits?: ZipLimits;
  /** Transport and pause for bulk downloads (tests). */
  fetch?: FetchLike;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Free disk bytes (tests). */
  freeBytes?: (dir: string) => Promise<number>;
  /** Word bytes -> several cards as ProseMirror JSON (export). */
  cardsJson?(bytes: Uint8Array, want: ReadonlyArray<{ idx: number; tag: string }>): Promise<unknown[]>;
  /** The shared pack this build links to (parseBuiltInPack), if any. */
  builtInPack?: BuiltInPack | null;
}

export interface CardLibraryCore {
  /** Resolves once state.json and every cards.json are loaded. */
  ready: Promise<void>;
  status(): CardLibraryStatus;
  /** Add what the user picked (paths come from main's file dialog only). */
  addPaths(paths: string[]): Promise<CardLibraryAddResult>;
  /** Download a caselist's bulk zip (resolved by the renderer) and read it. */
  download(req: CardLibraryDownloadRequest): Promise<CardLibraryDownloadResult>;
  /** Stop a download; a source with no cards yet is removed. */
  cancelDownload(sourceId: number): Promise<void>;
  /** Write every distinct card to one pack file (path from main's save
   *  dialog only), in the background; progress in status().export. */
  exportPack(file: string): Promise<{ started: boolean; note?: string }>;
  cancelExport(): void;
  /** Fetch the shared pack this build links to. */
  downloadPack(): Promise<{ started: boolean; note?: string }>;
  query(session: string, params: CardLibraryQueryParams): Promise<CardLibraryQueryResult>;
  page(session: string, params: CardLibraryPageParams): Promise<CardLibraryQueryResult>;
  /** The card as ProseMirror JSON, read again from its file. */
  card(id: number): Promise<CardLibraryCardResult>;
  remove(sourceId: number): Promise<void>;
  /** Forget every card and read every source again (folders re-listed). */
  rebuild(): Promise<void>;
  setPaused(paused: boolean): Promise<void>;
  closeSession(session: string): void;
  /** Resolves when nothing is being copied or read (tests). */
  idle(): Promise<void>;
  close(): Promise<void>;
}

/** Largest card JSON handed back for Insert. */
export const MAX_CARD_JSON_CHARS = 2 * 1024 * 1024;
/** Word files in one pick of files, at most. */
export const MAX_PICKED_FILES = 5000;
/** Rows checked between yields while a query runs. */
const QUERY_SLICE = 20_000;

interface SourceState {
  id: number;
  kind: CardLibrarySourceKind;
  label: string;
  /** The folder or the original zip ('' for picked files). */
  origin: string;
  status: CardLibrarySourceStatus;
  error?: string;
  files: number;
  /** Files read so far (as of the last checkpoint once loaded). */
  next: number;
  failed: number;
  cards: number;
  bytes: number;
  addedAt: number;
  /** Caselist sources: the slug, the bulk file, its link and ETag. */
  caselist?: string;
  fileName?: string;
  url?: string;
  etag?: string;
  /** An older copy of the same caselist, removed once this one is read. */
  replaces?: number;
  /** Library packs: when the pack was made; the size and whole-file
   *  sha256 the built-in link promised. */
  created?: string;
  expectBytes?: number;
  expectSha?: string;
}

/** The shared pack's origin (a pack the user imported has its path). */
const BUILT_IN = 'built-in';

interface StateFile {
  version: 1;
  nextId: number;
  paused: boolean;
  sources: SourceState[];
}

/** A card as stored in cards.json (short keys: the file can be large). */
interface StoredCard {
  /** File number in the source. */
  f: number;
  /** Place among the file's cards. */
  i: number;
  t: string;
  c: string;
  s: string;
  p: CardLibraryPreview;
  h: string;
  w: number;
  m: number;
  hl: 0 | 1;
  fc: 0 | 1;
  /** Pack cards: where the card was cut, as the pack says. */
  o?: string;
}

interface Row {
  src: number;
  card: StoredCard;
  tagL: string;
  citeL: string;
}

interface Group {
  best: number;
  files: Set<string>;
}

interface SourceReader {
  count: number;
  name(i: number): string;
  read(i: number): Promise<Uint8Array>;
  /** Packs: the cards of chunk `i`, and one card's stored JSON. */
  cards?(i: number): Promise<Array<ExtractedCard & { source: string }>>;
  json?(i: number, idx: number): Promise<unknown>;
  close(): Promise<void>;
}

interface Session {
  latest: number;
  result: { qid: number; gen: number; ids: Int32Array; tiers: Uint8Array } | null;
}

const setImmediateP = (): Promise<void> => new Promise((r) => setImmediate(r));

/** Write a file by temp name, fsync and rename: never half-written. */
export async function writeAtomic(file: string, data: string): Promise<void> {
  const tmp = `${file}.${process.pid}.tmp`;
  const fh = await fsp.open(tmp, 'w');
  try {
    await fh.writeFile(data, 'utf8');
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fsp.rename(tmp, file);
}

/** Lowercased whitespace-split query words. */
export function tokenize(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

/** Does `tok` begin at a word boundary anywhere in `text`? */
export function startsAtWord(text: string, tok: string): boolean {
  for (let i = text.indexOf(tok); i >= 0; i = text.indexOf(tok, i + 1)) {
    if (i === 0 || !/[\p{L}\p{N}]/u.test(text[i - 1]!)) return true;
  }
  return false;
}

/**
 * Match tier of a tag that holds every query word (0 best):
 *   0 the whole tag · 1 the tag starts with the query · 2 the query as a
 *   phrase at a word start · 3 the phrase inside a word · 4 every word,
 *   apart, the first at a word start · 5 every word, apart.
 */
export function tagTier(tagL: string, tokens: readonly string[], q: string): number {
  if (tagL === q) return 0;
  if (tagL.startsWith(q)) return 1;
  if (tagL.includes(q)) return startsAtWord(tagL, q) ? 2 : 3;
  return startsAtWord(tagL, tokens[0]!) ? 4 : 5;
}

/** Tier for a card found through its cite (some word only there). */
export const CITE_TIER = 6;

/** Rank band of a tier: the phrase in the tag, every word in the tag, cite. */
export function bandOf(tier: number): number {
  return tier <= 3 ? 0 : tier <= 5 ? 1 : 2;
}

/** "Camp files.zip" -> "Camp files". */
export function labelFor(file: string): string {
  return path.basename(file).replace(/\.(zip|docx)$/i, '');
}

const fileBase = (name: string): string => (name.replace(/\\/g, '/').split('/').pop() ?? '').replace(/\.docx$/i, '');

export function createCardLibraryCore(opts: CardLibraryCoreOptions): CardLibraryCore {
  const root = path.join(opts.dataDir, 'card-library');
  const sourcesDir = path.join(root, 'sources');
  const statePath = path.join(root, 'state.json');
  const extract = opts.extract ?? extractLibraryCards;
  const cardJson = opts.cardJson ?? cardJsonAt;
  const checkpointFiles = opts.checkpointFiles ?? 25;
  const checkpointMs = opts.checkpointMs ?? 3000;
  const maxFolderFiles = opts.maxFolderFiles ?? 50_000;
  const zipLimits = opts.zipLimits ?? DEFAULT_ZIP_LIMITS;

  let sources: SourceState[] = [];
  let nextId = 1;
  let paused = false;
  let loaded = false;
  let closed = false;
  /** Cards per source, the source of truth for the rows below. */
  const srcCards = new Map<number, StoredCard[]>();
  /** File names per source (folder and files: from files.json; zip: entries). */
  const srcNames = new Map<number, string[]>();
  let rows: Row[] = [];
  let groups = new Map<string, Group>();
  let bestIds: Int32Array | null = null;
  /** Bumped when row ids change (remove, rebuild): old results are stale. */
  let gen = 0;
  let copying = 0;
  let running = false;
  let diskBytes = 0;
  let diskAt = 0;
  const sessions = new Map<string, Session>();
  const readers = new Map<number, Promise<SourceReader>>();
  const idleWaiters: Array<() => void> = [];

  /** One mutation at a time (add, remove, rebuild, apply a file, checkpoint). */
  let lock: Promise<unknown> = Promise.resolve();
  function exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = lock.then(fn, fn);
    lock = run.catch(() => {});
    return run;
  }

  const srcById = (id: number): SourceState | undefined => sources.find((s) => s.id === id);
  const srcDir = (s: SourceState): string => path.join(sourcesDir, String(s.id));
  const cardsPath = (s: SourceState): string => path.join(srcDir(s), 'cards.json');
  const filesPath = (s: SourceState): string => path.join(srcDir(s), 'files.json');
  /** The library's own copy: a zip, a bulk zip, or a pack. */
  const zipPath = (s: SourceState): string => path.join(srcDir(s), s.kind === 'pack' ? `source${PACK_EXT}` : 'source.zip');
  const cardsJson = opts.cardsJson ?? cardsJsonAt;
  const builtInPack = opts.builtInPack ?? null;
  let checking = 0;
  const partPath = (s: SourceState): string => path.join(srcDir(s), 'download.part');
  /** Sources read from the library's own zip copy. */
  const zipBacked = (s: SourceState): boolean => s.kind === 'zip' || s.kind === 'caselist';
  /** Sources read from a file the library keeps (no files.json). */
  const ownCopy = (s: SourceState): boolean => zipBacked(s) || s.kind === 'pack';

  // Bulk downloads, one at a time.
  const downloadQueue: number[] = [];
  const downloadAbort = new Map<number, AbortController>();
  const downloadRuns = new Map<number, Promise<void>>();
  const downloads = new Map<number, DownloadProgress>();
  let downloadRunning = false;
  /** The user's openCaselist token per download, in memory only (never in
   *  state.json): sent only to openCaselist's own download route. */
  const tokens = new Map<number, string>();

  // ── persistence ─────────────────────────────────────────────────────

  async function writeState(): Promise<void> {
    if (closed) return;
    await fsp.mkdir(root, { recursive: true });
    const file: StateFile = { version: 1, nextId, paused, sources };
    await writeAtomic(statePath, JSON.stringify(file));
  }

  async function checkpoint(s: SourceState): Promise<void> {
    if (closed || !srcById(s.id)) return;
    await fsp.mkdir(srcDir(s), { recursive: true });
    await writeAtomic(cardsPath(s), JSON.stringify(srcCards.get(s.id) ?? []));
    await writeState();
  }

  async function load(): Promise<void> {
    let st: StateFile | null = null;
    try {
      st = JSON.parse(await fsp.readFile(statePath, 'utf8')) as StateFile;
    } catch {
      st = null;
    }
    if (st && st.version === 1 && Array.isArray(st.sources)) {
      nextId = Math.max(1, Number(st.nextId) || 1);
      paused = st.paused === true;
      sources = st.sources.filter((s) => s && typeof s.id === 'number');
    }
    for (const s of sources) {
      nextId = Math.max(nextId, s.id + 1);
      if (s.status === 'copying') {
        // The copy did not finish: the zip may be partial. (A pack whose
        // copy landed is checked again on start.)
        if (s.kind === 'pack' && fs.existsSync(zipPath(s))) s.status = 'checking';
        else {
          s.status = 'error';
          s.error = `The ${s.kind === 'pack' ? 'pack' : 'zip'} was not copied completely. Remove it and add it again.`;
        }
      }
      let cards: StoredCard[] = [];
      try {
        const raw = JSON.parse(await fsp.readFile(cardsPath(s), 'utf8')) as unknown;
        if (Array.isArray(raw)) cards = raw as StoredCard[];
      } catch {
        cards = [];
      }
      // Cards past the last state checkpoint are read again.
      cards = cards.filter((c) => c && typeof c.f === 'number' && c.f < s.next);
      if (cards.length === 0 && s.next > 0 && s.status !== 'error') {
        s.next = 0;
        s.failed = 0;
      }
      s.cards = cards.length;
      srcCards.set(s.id, cards);
      if (!ownCopy(s)) {
        try {
          const names = JSON.parse(await fsp.readFile(filesPath(s), 'utf8')) as unknown;
          if (Array.isArray(names)) srcNames.set(s.id, names.filter((n): n is string => typeof n === 'string'));
        } catch {
          /* missing: the source shows an error when read */
        }
      }
      if (s.status === 'indexing' || (s.status === 'done' && s.next < s.files)) s.status = 'queued';
    }
    rebuildRows();
    loaded = true;
  }

  // ── in-memory index ─────────────────────────────────────────────────

  function better(a: Row, b: Row): boolean {
    const ca = a.card;
    const cb = b.card;
    if (ca.fc !== cb.fc) return ca.fc > cb.fc;
    if (!!ca.c !== !!cb.c) return !!ca.c;
    if (ca.m !== cb.m) return ca.m > cb.m;
    return (srcById(a.src)?.addedAt ?? 0) > (srcById(b.src)?.addedAt ?? 0);
  }

  function addRow(src: number, card: StoredCard): void {
    const id = rows.length;
    const row: Row = { src, card, tagL: card.t.toLowerCase().replace(/\s+/g, ' '), citeL: card.c.toLowerCase().replace(/\s+/g, ' ') };
    rows.push(row);
    const g = groups.get(card.h);
    const fileKey = `${src}:${card.f}`;
    if (!g) groups.set(card.h, { best: id, files: new Set([fileKey]) });
    else {
      g.files.add(fileKey);
      if (better(row, rows[g.best]!)) g.best = id;
    }
    bestIds = null;
  }

  function rebuildRows(): void {
    rows = [];
    groups = new Map();
    bestIds = null;
    gen++;
    for (const s of sources) for (const c of srcCards.get(s.id) ?? []) addRow(s.id, c);
  }

  function visibleIds(): Int32Array {
    if (!bestIds) {
      const ids = new Int32Array(groups.size);
      let n = 0;
      for (const g of groups.values()) ids[n++] = g.best;
      ids.sort();
      bestIds = ids;
    }
    return bestIds;
  }

  // ── status ──────────────────────────────────────────────────────────

  async function dirSize(dir: string): Promise<number> {
    let total = 0;
    let names: fs.Dirent[];
    try {
      names = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return 0;
    }
    for (const n of names) {
      const p = path.join(dir, n.name);
      if (n.isDirectory()) total += await dirSize(p);
      else total += await fsp.stat(p).then((x) => x.size).catch(() => 0);
    }
    return total;
  }

  function refreshDisk(): void {
    if (Date.now() - diskAt < 5000) return;
    diskAt = Date.now();
    void dirSize(root).then((n) => {
      diskBytes = n;
    });
  }

  function info(s: SourceState): CardLibrarySourceInfo {
    return {
      id: s.id,
      kind: s.kind,
      label: s.label,
      ...(s.caselist ? { caselist: s.caselist } : {}),
      ...(s.fileName ? { fileName: s.fileName } : {}),
      ...(s.status === 'downloading'
        ? (() => {
            const d = downloads.get(s.id);
            return { download: { got: d?.got ?? 0, total: d?.total ?? 0, ...(d?.waitingMs ? { waitingMs: d.waitingMs } : {}) } };
          })()
        : {}),
      status: s.status,
      ...(s.error ? { error: s.error } : {}),
      files: s.files,
      filesDone: s.next,
      filesFailed: s.failed,
      cards: s.cards,
      bytes: s.bytes,
      ...(s.created ? { created: s.created } : {}),
      ...(s.kind === 'pack' && s.origin === BUILT_IN ? { builtIn: true } : {}),
      addedAt: s.addedAt,
    };
  }

  function status(): CardLibraryStatus {
    refreshDisk();
    const bp: CardLibraryBuiltInPack | null = builtInPack ? { sizeBytes: builtInPack.sizeBytes, cards: builtInPack.cards } : null;
    return {
      ready: loaded,
      paused,
      busy: copying > 0 || checking > 0 || running || downloadRunning || downloadQueue.length > 0,
      sources: sources.map(info),
      cards: rows.length,
      unique: groups.size,
      diskBytes,
      ...(bp ? { builtInPack: bp } : {}),
      ...(exportStatus ? { export: { ...exportStatus } } : {}),
    };
  }

  let statusTimer: ReturnType<typeof setTimeout> | null = null;
  function emitStatusSoon(): void {
    if (statusTimer || !opts.onStatus) return;
    statusTimer = setTimeout(() => {
      statusTimer = null;
      opts.onStatus?.(status());
    }, 250);
  }

  function emitChanged(): void {
    opts.onChanged?.();
    opts.onStatus?.(status());
  }

  function settleIdle(): void {
    if (copying > 0 || checking > 0 || exportRun || running || downloadRunning || downloadQueue.length > 0 || (!paused && !closed && nextQueued())) return;
    for (const w of idleWaiters.splice(0)) w();
  }

  // ── reading sources ─────────────────────────────────────────────────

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

  async function readPlainFile(p: string): Promise<Uint8Array> {
    const st = await fsp.stat(p);
    if (!st.isFile()) throw new Error('not a file');
    if (st.size > zipLimits.maxEntryBytes) throw new Error('file too large');
    return fsp.readFile(p);
  }

  async function openReader(s: SourceState): Promise<SourceReader> {
    if (s.kind === 'pack') {
      // Checked whole (checksum) when it came in; each chunk's cards are
      // schema-checked again as they are read.
      const pack = await PackFile.open(zipPath(s));
      return {
        count: pack.chunks,
        name: () => '',
        read: () => Promise.reject(new Error('a pack has no Word files')),
        cards: async (i) => (await pack.meta(i)).map((m, idx) => extractedOf(m, idx)),
        json: (i, idx) => pack.cardJson(i, idx),
        close: () => pack.close(),
      };
    }
    if (zipBacked(s)) {
      const zip = await ZipFile.open(zipPath(s), zipLimits);
      srcNames.set(
        s.id,
        zip.entries.map((e) => e.name),
      );
      return {
        count: zip.entries.length,
        name: (i) => zip.entries[i]?.name ?? '',
        read: (i) => {
          const e = zip.entries[i];
          return e ? zip.read(e) : Promise.reject(new Error('no such entry'));
        },
        close: () => zip.close(),
      };
    }
    const names = srcNames.get(s.id);
    if (!names) throw new Error('The list of files is missing. Remove this source and add it again.');
    const full = (i: number): string => {
      const n = names[i];
      if (!n) throw new Error('no such file');
      return s.kind === 'folder' ? path.join(s.origin, ...n.split('/')) : n;
    };
    return {
      count: names.length,
      name: (i) => names[i] ?? '',
      read: async (i) => readPlainFile(full(i)),
      close: async () => {},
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

  const nextQueued = (): SourceState | undefined => sources.find((s) => s.status === 'queued' || s.status === 'indexing');

  function wake(): void {
    if (running || paused || closed || !loaded) {
      settleIdle();
      return;
    }
    void loop();
  }

  async function loop(): Promise<void> {
    running = true;
    emitStatusSoon();
    try {
      for (let s = nextQueued(); s && !paused && !closed; s = nextQueued()) {
        await indexSource(s);
      }
    } finally {
      running = false;
      emitChanged();
      settleIdle();
    }
  }

  async function indexSource(s: SourceState): Promise<void> {
    const myGen = gen;
    let reader: SourceReader;
    try {
      reader = await readerOf(s);
    } catch (err) {
      await exclusive(async () => {
        if (!srcById(s.id)) return;
        s.status = 'error';
        s.error = err instanceof Error ? err.message : String(err);
        await writeState();
      });
      return;
    }
    s.files = reader.count;
    s.status = 'indexing';
    emitStatusSoon();
    let sinceFiles = 0;
    let sinceAt = Date.now();
    while (s.next < s.files) {
      if (paused || closed || !srcById(s.id) || gen !== myGen) break;
      const f = s.next;
      let got: Array<ExtractedCard & { source?: string }> = [];
      let failed = false;
      try {
        got = reader.cards ? await reader.cards(f) : await extract(await reader.read(f));
      } catch {
        failed = true;
      }
      const stop = await exclusive(async () => {
        // Removed, rebuilt or paused while the file was read: drop it.
        if (!srcById(s.id) || gen !== myGen || closed) return true;
        const list = srcCards.get(s.id) ?? [];
        srcCards.set(s.id, list);
        for (const c of got) {
          const card: StoredCard = {
            f,
            i: c.idx,
            t: c.tag,
            c: c.cite,
            s: c.shortCite,
            p: c.preview,
            h: c.hash,
            w: c.words,
            m: c.marked,
            hl: c.highlighted ? 1 : 0,
            fc: c.fullCite ? 1 : 0,
            ...(c.source ? { o: c.source } : {}),
          };
          list.push(card);
          addRow(s.id, card);
        }
        s.cards += got.length;
        if (failed) s.failed++;
        s.next = f + 1;
        sinceFiles++;
        if (sinceFiles >= checkpointFiles || Date.now() - sinceAt >= checkpointMs) {
          sinceFiles = 0;
          sinceAt = Date.now();
          await checkpoint(s);
          opts.onChanged?.();
        }
        return false;
      });
      emitStatusSoon();
      if (stop) return;
    }
    const replaced = await exclusive(async () => {
      const old: number[] = [];
      if (!srcById(s.id) || gen !== myGen) return old;
      if (s.next >= s.files) {
        s.status = 'done';
        await dropReader(s.id);
        if (s.replaces !== undefined) old.push(s.replaces);
        delete s.replaces;
        // Only a pack read in full, with cards, replaces an older one.
        if (s.kind === 'pack' && s.cards > 0 && s.failed === 0) old.push(...olderPacks(s));
      }
      await checkpoint(s);
      return old;
    });
    // An updated caselist (or a newer pack) is read in full: the older
    // copy goes.
    for (const id of replaced) await removeNow(id);
  }

  /** A newer pack is in: older packs FROM THE SAME PLACE leave the library.
   *  The shared (downloaded) pack only replaces the shared pack, and a pack
   *  file the user imported only replaces earlier imported ones, so a small
   *  pack from a friend never deletes the big shared download. */
  function olderPacks(s: SourceState): number[] {
    const builtIn = (x: SourceState): boolean => x.origin === BUILT_IN;
    return sources.filter((x) => x.kind === 'pack' && x.id !== s.id && x.addedAt <= s.addedAt && x.id < s.id && builtIn(x) === builtIn(s)).map((x) => x.id);
  }

  // ── adding ──────────────────────────────────────────────────────────

  function newSource(fields: Pick<SourceState, 'kind' | 'label' | 'origin' | 'status'> & Partial<SourceState>): SourceState {
    const s: SourceState = { id: nextId++, files: 0, next: 0, failed: 0, cards: 0, bytes: 0, addedAt: Date.now(), ...fields };
    sources.push(s);
    srcCards.set(s.id, []);
    return s;
  }

  const insideLibrary = (p: string): boolean => {
    const rel = path.relative(path.resolve(root), path.resolve(p));
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  };

  async function addPathsNow(paths: string[]): Promise<CardLibraryAddResult & { zips: SourceState[] }> {
    const errors: string[] = [];
    const zips: SourceState[] = [];
    const docs: string[] = [];
    let added = 0;
    for (const p of paths) {
      if (typeof p !== 'string' || !path.isAbsolute(p) || insideLibrary(p)) continue;
      const name = path.basename(p);
      let st: fs.Stats;
      try {
        st = await fsp.stat(p);
      } catch {
        errors.push(`${name}: not found`);
        continue;
      }
      const isPack = st.isFile() && p.toLowerCase().endsWith(PACK_EXT);
      // A pack at the same path may be a newer one: it replaces the old.
      if (!isPack && sources.some((s) => s.origin && path.resolve(s.origin) === path.resolve(p))) {
        errors.push(`${name}: already in the library`);
        continue;
      }
      if (st.isDirectory()) {
        let files: string[];
        try {
          files = await listFolder(p);
        } catch (err) {
          errors.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
          continue;
        }
        if (files.length === 0) {
          errors.push(`${name}: no Word files`);
          continue;
        }
        const s = newSource({ kind: 'folder', label: name, origin: p, status: 'queued' });
        await fsp.mkdir(srcDir(s), { recursive: true });
        await writeAtomic(filesPath(s), JSON.stringify(files));
        srcNames.set(s.id, files);
        s.files = files.length;
        added++;
      } else if (st.isFile() && /\.zip$/i.test(p)) {
        try {
          const dir = await readZipDirectory(p, zipLimits);
          if (dir.entries.length === 0) {
            errors.push(`${name}: no Word files in the zip`);
            continue;
          }
        } catch (err) {
          errors.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
          continue;
        }
        const s = newSource({ kind: 'zip', label: labelFor(p), origin: p, status: 'copying' });
        zips.push(s);
        added++;
      } else if (isPack) {
        // A library pack: copied in, then checked whole before reading.
        const s = newSource({ kind: 'pack', label: CARD_LIBRARY_PACK_LABEL, origin: p, status: 'copying', fileName: name });
        zips.push(s);
        added++;
      } else if (st.isFile() && /\.docx$/i.test(p) && !name.startsWith('~$')) {
        if (!docs.includes(p)) docs.push(p);
      } else {
        errors.push(`${name}: not a Word file, folder, zip or library pack`);
      }
    }
    if (docs.length > MAX_PICKED_FILES) {
      errors.push(`Only the first ${MAX_PICKED_FILES} Word files were added.`);
      docs.length = MAX_PICKED_FILES;
    }
    if (docs.length > 0) {
      const label = docs.length === 1 ? labelFor(docs[0]!) : `${labelFor(docs[0]!)} and ${docs.length - 1} more`;
      const s = newSource({ kind: 'files', label, origin: '', status: 'queued' });
      await fsp.mkdir(srcDir(s), { recursive: true });
      await writeAtomic(filesPath(s), JSON.stringify(docs));
      srcNames.set(s.id, docs);
      s.files = docs.length;
      added++;
    }
    await writeState();
    return { added, errors, zips };
  }

  /** Copy an added zip into the library (it is only ever read from there). */
  async function copyIn(s: SourceState): Promise<void> {
    copying++;
    emitStatusSoon();
    try {
      await fsp.mkdir(srcDir(s), { recursive: true });
      const tmp = path.join(srcDir(s), 'copy.part');
      await fsp.copyFile(s.origin, tmp);
      await fsp.rename(tmp, zipPath(s));
      const size = (await fsp.stat(zipPath(s))).size;
      await exclusive(async () => {
        if (!srcById(s.id)) return;
        s.bytes = size;
        s.status = s.kind === 'pack' ? 'checking' : 'queued';
        diskAt = 0;
        await writeState();
      });
    } catch (err) {
      await exclusive(async () => {
        if (!srcById(s.id)) return;
        s.status = 'error';
        s.error = `Could not copy the ${s.kind === 'pack' ? 'pack' : 'zip'}: ${err instanceof Error ? err.message : String(err)}`;
        await writeState();
      }).catch(() => {});
    } finally {
      copying--;
      if (s.status === 'checking' && srcById(s.id)) await checkPack(s);
      emitChanged();
      wake();
    }
  }

  /** A library pack now in the library's own folder: check its manifest,
   *  layout and checksum (and every zip guard), then queue it. A bad pack
   *  is deleted and the source shows why. Never throws. */
  async function checkPack(s: SourceState): Promise<void> {
    checking++;
    emitStatusSoon();
    let files = 0;
    let created = '';
    let error = '';
    try {
      const pack = await PackFile.open(zipPath(s), { verify: true });
      files = pack.chunks;
      created = pack.manifest.created;
      await pack.close();
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      await fsp.rm(zipPath(s), { force: true }).catch(() => {});
    }
    try {
      await exclusive(async () => {
        if (!srcById(s.id)) return;
        if (error) {
          s.status = 'error';
          s.error = error;
          s.bytes = 0;
        } else {
          s.status = 'queued';
          delete s.error;
          s.files = files;
          s.created = created;
        }
        diskAt = 0;
        await writeState();
      });
    } finally {
      checking--;
      emitChanged();
      wake();
    }
  }

  async function addPaths(paths: string[]): Promise<CardLibraryAddResult> {
    await ready;
    const r = await exclusive(() => addPathsNow(paths));
    for (const s of r.zips) void copyIn(s);
    emitChanged();
    wake();
    return { added: r.added, errors: r.errors };
  }

  // ── downloading (openCaselist bulk zips) ────────────────────────────

  async function download(req: CardLibraryDownloadRequest): Promise<CardLibraryDownloadResult> {
    await ready;
    const caselist = String(req?.caselist ?? '');
    const name = String(req?.name ?? '');
    const url = String(req?.url ?? '');
    let checked: URL;
    try {
      checked = checkBulkUrl(url, caselist, name);
    } catch (err) {
      return { started: false, note: err instanceof Error ? err.message : String(err) };
    }
    const token = isCaselistDownloadUrl(checked) && typeof req.token === 'string' && req.token ? req.token : undefined;
    const r = await exclusive(async (): Promise<CardLibraryDownloadResult & { id?: number }> => {
      const mine = sources.filter((s) => s.kind === 'caselist' && s.caselist === caselist);
      if (mine.some((x) => downloadAbort.has(x.id) || downloadQueue.includes(x.id))) return { started: false, note: 'Already downloading.' };
      const same = mine.find((s) => s.fileName === name && s.status !== 'error' && s.status !== 'needs-update');
      if (same) return { started: false, note: 'This is already the newest bulk file.' };
      // An unfinished earlier try for this caselist: reuse it (and its
      // partial file when it is the same zip).
      let s = mine.find((x) => (x.status === 'downloading' || x.status === 'error' || x.status === 'needs-update') && x.cards === 0);
      if (s) {
        if (s.fileName !== name) {
          // Another week's file: start over (the partial file and its ETag
          // belong to the old one). The same file continues where it stopped.
          await fsp.rm(partPath(s), { force: true }).catch(() => {});
          delete s.etag;
        }
        s.fileName = name;
        s.url = url;
        s.status = 'downloading';
        delete s.error;
      } else {
        const old = mine.find((x) => x.status === 'done' || x.status === 'indexing' || x.status === 'queued');
        s = newSource({
          kind: 'caselist',
          label: caselist,
          origin: '',
          status: 'downloading',
          caselist,
          fileName: name,
          url,
          ...(old ? { replaces: old.id } : {}),
        });
      }
      await fsp.mkdir(srcDir(s), { recursive: true });
      await writeState();
      if (token) tokens.set(s.id, token);
      else tokens.delete(s.id);
      if (!downloadQueue.includes(s.id)) downloadQueue.push(s.id);
      return { started: true, id: s.id };
    });
    if (r.started) {
      void runDownloads();
      emitChanged();
    }
    return r.note ? { started: r.started, note: r.note } : { started: r.started };
  }

  async function runDownloads(): Promise<void> {
    if (downloadRunning) return;
    downloadRunning = true;
    try {
      while (!closed && downloadQueue.length) {
        const s = srcById(downloadQueue[0]!);
        if (s && s.status === 'downloading' && s.url) {
          const run = downloadOne(s);
          downloadRuns.set(s.id, run);
          // Off the queue only once it is in flight (status stays busy).
          downloadQueue.shift();
          await run.catch(() => {});
          downloadRuns.delete(s.id);
        } else downloadQueue.shift();
      }
    } finally {
      downloadRunning = false;
      emitChanged();
      settleIdle();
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
        if (srcById(s.id) && !ctl.signal.aborted) {
          await fsp.rename(partPath(s), zipPath(s));
          const size = (await fsp.stat(zipPath(s))).size;
          await exclusive(async () => {
            if (!srcById(s.id)) return;
            s.bytes = size;
            s.status = 'checking';
            await writeState();
          });
          fetched = true;
        }
      } catch (err) {
        await exclusive(async () => {
          if (!srcById(s.id)) return;
          if (err instanceof DownloadError && err.kind === 'cancelled') return;
          s.status = 'error';
          s.error = err instanceof Error ? err.message : String(err);
          await writeState();
        }).catch(() => {});
      } finally {
        downloadAbort.delete(s.id);
        downloads.delete(s.id);
      }
      if (fetched && srcById(s.id)) await checkPack(s);
      emitChanged();
      wake();
      return;
    }
    try {
      const checked = checkBulkUrl(s.url!, s.caselist!, s.fileName!);
      const bearer = tokens.get(s.id);
      if (isCaselistDownloadUrl(checked) && !bearer) {
        // After a restart the token is gone (it is never saved).
        throw new DownloadError('auth', 'Sign in to openCaselist, then press Update to continue this download.');
      }
      await downloadResumable({
        url: s.url!,
        ...(bearer ? { bearer } : {}),
        partPath: partPath(s),
        ...(opts.fetch ? { fetch: opts.fetch } : {}),
        ...(opts.sleep ? { sleep: opts.sleep } : {}),
        ...(opts.freeBytes ? { freeBytes: opts.freeBytes } : {}),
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
      if (!srcById(s.id) || ctl.signal.aborted) return;
      // A bulk zip that is not a readable zip of Word files is not kept.
      let ok = true;
      try {
        const dir = await readZipDirectory(partPath(s), zipLimits);
        if (dir.entries.length === 0) ok = false;
      } catch {
        ok = false;
      }
      if (!ok) {
        await fsp.rm(partPath(s), { force: true }).catch(() => {});
        throw new DownloadError('refused', 'The downloaded file was damaged or held no Word files. Press Update to download it again.');
      }
      await fsp.rename(partPath(s), zipPath(s));
      const size = (await fsp.stat(zipPath(s))).size;
      await exclusive(async () => {
        if (!srcById(s.id)) return;
        s.bytes = size;
        s.status = 'queued';
        delete s.error;
        diskAt = 0;
        await writeState();
      });
    } catch (err) {
      await exclusive(async () => {
        if (!srcById(s.id)) return;
        if (err instanceof DownloadError && err.kind === 'cancelled') return;
        s.status = err instanceof DownloadError && (err.kind === 'gone' || err.kind === 'auth') ? 'needs-update' : 'error';
        s.error = err instanceof Error ? err.message : String(err);
        await writeState();
      }).catch(() => {});
    } finally {
      downloadAbort.delete(s.id);
      downloads.delete(s.id);
      tokens.delete(s.id);
      emitChanged();
      wake();
    }
  }

  /** Fetch the shared pack this build links to. */
  async function downloadPack(): Promise<{ started: boolean; note?: string }> {
    await ready;
    if (!builtInPack) return { started: false, note: 'This copy of CardMirror has no shared card library link.' };
    const id = driveFileId(builtInPack.url);
    if (!id) return { started: false, note: 'The built-in card library link is not a Google Drive file link.' };
    const r = await exclusive(async (): Promise<{ started: boolean; note?: string }> => {
      const mine = sources.filter((s) => s.kind === 'pack' && s.origin === BUILT_IN);
      if (mine.some((s) => s.status === 'downloading' || s.status === 'checking' || s.status === 'copying' || s.status === 'queued' || s.status === 'indexing')) {
        return { started: false, note: 'The shared card library is already being set up.' };
      }
      // A failed attempt continues (its partial file is kept).
      let s = mine.find((x) => x.status === 'error' && x.cards === 0);
      const url = driveDownloadUrl(id);
      if (s) {
        if (s.url !== url) {
          await fsp.rm(partPath(s), { force: true }).catch(() => {});
          delete s.etag;
        }
        s.status = 'downloading';
        s.url = url;
        delete s.error;
      } else {
        s = newSource({ kind: 'pack', label: CARD_LIBRARY_SHARED_PACK_LABEL, origin: BUILT_IN, status: 'downloading', fileName: `library${PACK_EXT}`, url });
      }
      s.expectBytes = builtInPack.sizeBytes;
      s.expectSha = builtInPack.sha256;
      await fsp.mkdir(srcDir(s), { recursive: true });
      await writeState();
      if (!downloadQueue.includes(s.id)) downloadQueue.push(s.id);
      return { started: true };
    });
    if (r.started) {
      void runDownloads();
      emitChanged();
    }
    return r;
  }

  /** The pack download itself: Google Drive's own hosts only (redirects
   *  included), size-capped, and the whole file checked against the sha256
   *  built in with the link before it is kept. */
  async function fetchPack(s: SourceState, signal: AbortSignal): Promise<void> {
    const url = s.url ?? '';
    const id = driveFileId(url);
    if (!id || !driveHostAllowed(url)) throw new DownloadError('bad-url', 'The card library link is not a Google Drive file link.');
    if (!s.expectSha || !/^[0-9a-f]{64}$/.test(s.expectSha)) throw new DownloadError('bad-url', 'The card library link has no checksum, so it is not downloaded.');
    const expect = s.expectBytes ?? 0;
    const maxBytes = expect > 0 ? Math.ceil(expect * 1.1) : PACK_DEFAULT_MAX_BYTES;
    let confirmTried = false;
    await downloadResumable({
      url,
      partPath: partPath(s),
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
      allowRedirect: (from, to) => driveHostAllowed(from) && driveHostAllowed(to),
      onHtml: (html) => {
        if (confirmTried) return null;
        confirmTried = true;
        return driveConfirmUrl(html, id);
      },
      htmlMessage: DRIVE_FAILED,
      goneMessage: DRIVE_FAILED,
    });
    let sha: string;
    try {
      sha = await fileSha256(partPath(s), signal);
    } catch (err) {
      // A cancel or quit while hashing: the download resumes next time.
      if (signal.aborted) throw new DownloadError('cancelled', 'Cancelled.');
      throw err;
    }
    if (sha !== s.expectSha) {
      await fsp.rm(partPath(s), { force: true }).catch(() => {});
      delete s.etag;
      throw new DownloadError('refused', 'The downloaded card library did not match its checksum, so it was deleted. Try again later.');
    }
  }

  async function cancelDownload(id: number): Promise<void> {
    await ready;
    const s = srcById(id);
    if (!s || (s.kind !== 'caselist' && s.kind !== 'pack')) return;
    if (s.cards === 0 && s.status !== 'done') {
      await removeNow(id);
      return;
    }
    downloadAbort.get(id)?.abort();
    await downloadRuns.get(id)?.catch(() => {});
  }

  // ── remove, rebuild, pause ──────────────────────────────────────────

  async function remove(id: number): Promise<void> {
    await ready;
    await removeNow(id);
  }

  async function removeNow(id: number): Promise<void> {
    // A download in flight stops first (its file is closed before the
    // source's folder is deleted).
    downloadAbort.get(id)?.abort();
    const qi = downloadQueue.indexOf(id);
    if (qi >= 0) downloadQueue.splice(qi, 1);
    tokens.delete(id);
    await downloadRuns.get(id)?.catch(() => {});
    // An export reads card ids that this remove renumbers.
    if (srcById(id)) await stopExport(`${srcById(id)!.label} left the library during the export. Export again.`);
    await exclusive(async () => {
      const s = srcById(id);
      if (!s) return;
      sources = sources.filter((x) => x.id !== id);
      srcCards.delete(id);
      srcNames.delete(id);
      await dropReader(id);
      rebuildRows();
      await writeState();
      await fsp.rm(srcDir(s), { recursive: true, force: true }).catch(() => {});
      diskAt = 0;
    });
    emitChanged();
    wake();
  }

  async function rebuild(): Promise<void> {
    await ready;
    await stopExport('The library was rebuilt during the export. Export again once it is done.');
    await exclusive(async () => {
      for (const s of sources) {
        await dropReader(s.id);
        if (s.status === 'copying' || s.status === 'downloading' || s.status === 'checking') continue;
        if (s.kind === 'folder') {
          try {
            const files = await listFolder(s.origin);
            await writeAtomic(filesPath(s), JSON.stringify(files));
            srcNames.set(s.id, files);
            s.files = files.length;
          } catch (err) {
            s.status = 'error';
            s.error = err instanceof Error ? err.message : String(err);
            srcCards.set(s.id, []);
            continue;
          }
        }
        if (ownCopy(s) && !fs.existsSync(zipPath(s))) continue;
        s.status = 'queued';
        delete s.error;
        s.next = 0;
        s.failed = 0;
        s.cards = 0;
        srcCards.set(s.id, []);
        await fsp.rm(cardsPath(s), { force: true }).catch(() => {});
      }
      rebuildRows();
      await writeState();
    });
    emitChanged();
    wake();
  }

  async function setPaused(p: boolean): Promise<void> {
    await ready;
    await exclusive(async () => {
      paused = p;
      await writeState();
    });
    emitChanged();
    wake();
  }

  // ── search ──────────────────────────────────────────────────────────

  function sessionOf(id: string): Session {
    let s = sessions.get(id);
    if (!s) {
      s = { latest: 0, result: null };
      sessions.set(id, s);
    }
    return s;
  }

  function sourceText(src: SourceState | undefined, f: number): string {
    if (!src) return '';
    const name = fileBase(srcNames.get(src.id)?.[f] ?? '');
    if (src.kind === 'files') return name || src.label;
    return name ? `${src.label} · ${name}` : src.label;
  }

  function hitOf(id: number, tier: number): CardLibraryHit {
    const row = rows[id]!;
    const c = row.card;
    return {
      id,
      tag: c.t,
      cite: c.c,
      shortCite: c.s,
      preview: c.p,
      source: c.o ? `${srcById(row.src)?.label ?? ''} · ${c.o}` : sourceText(srcById(row.src), c.f),
      copies: groups.get(c.h)?.files.size ?? 1,
      words: c.w,
      tier,
      highlighted: c.hl === 1,
    };
  }

  const empty = (qid: number, cancelled: boolean, offset = 0, t0 = Date.now()): CardLibraryQueryResult => ({
    qid,
    cancelled,
    total: 0,
    offset,
    hits: [],
    tookMs: Date.now() - t0,
  });

  async function query(session: string, params: CardLibraryQueryParams): Promise<CardLibraryQueryResult> {
    await ready;
    const t0 = Date.now();
    const sess = sessionOf(session);
    const qid = Number(params.qid) || 0;
    if (qid < sess.latest) return empty(qid, true, 0, t0);
    sess.latest = qid;
    sess.result = null;
    const tokens = tokenize(String(params.query ?? ''));
    const limit = Math.max(0, Math.min(200, Number(params.limit) || 0));
    if (tokens.length === 0) return empty(qid, false, 0, t0);
    const q = tokens.join(' ');
    const myGen = gen;
    const ids = visibleIds();
    const found: number[] = [];
    const tiers: number[] = [];
    for (let k = 0; k < ids.length; k++) {
      if (k > 0 && k % QUERY_SLICE === 0) {
        await setImmediateP();
        if (sess.latest !== qid || gen !== myGen) return empty(qid, true, 0, t0);
      }
      const id = ids[k]!;
      const row = rows[id]!;
      let inTag = true;
      let inEither = true;
      for (const t of tokens) {
        if (row.tagL.includes(t)) continue;
        inTag = false;
        if (!row.citeL.includes(t)) {
          inEither = false;
          break;
        }
      }
      if (!inEither) continue;
      found.push(id);
      tiers.push(inTag ? tagTier(row.tagL, tokens, q) : CITE_TIER);
    }
    if (sess.latest !== qid || gen !== myGen) return empty(qid, true, 0, t0);
    const order = found.map((_id, i) => i);
    const copies = (i: number): number => groups.get(rows[found[i]!]!.card.h)?.files.size ?? 1;
    order.sort((a, b) => {
      const ra = rows[found[a]!]!.card;
      const rb = rows[found[b]!]!.card;
      return (
        bandOf(tiers[a]!) - bandOf(tiers[b]!) ||
        rb.hl - ra.hl ||
        copies(b) - copies(a) ||
        tiers[a]! - tiers[b]! ||
        rb.m - ra.m ||
        found[a]! - found[b]!
      );
    });
    const result = {
      qid,
      gen: myGen,
      ids: Int32Array.from(order.map((i) => found[i]!)),
      tiers: Uint8Array.from(order.map((i) => tiers[i]!)),
    };
    sess.result = result;
    const hits: CardLibraryHit[] = [];
    for (let i = 0; i < Math.min(limit, result.ids.length); i++) hits.push(hitOf(result.ids[i]!, result.tiers[i]!));
    return { qid, cancelled: false, total: result.ids.length, offset: 0, hits, tookMs: Date.now() - t0 };
  }

  async function page(session: string, params: CardLibraryPageParams): Promise<CardLibraryQueryResult> {
    await ready;
    const t0 = Date.now();
    const qid = Number(params.qid) || 0;
    const offset = Math.max(0, Number(params.offset) || 0);
    const limit = Math.max(0, Math.min(200, Number(params.limit) || 0));
    const r = sessionOf(session).result;
    if (!r || r.qid !== qid || r.gen !== gen) return empty(qid, true, offset, t0);
    const hits: CardLibraryHit[] = [];
    for (let i = offset; i < Math.min(offset + limit, r.ids.length); i++) hits.push(hitOf(r.ids[i]!, r.tiers[i]!));
    return { qid, cancelled: false, total: r.ids.length, offset, hits, tookMs: Date.now() - t0 };
  }

  async function card(id: number): Promise<CardLibraryCardResult> {
    await ready;
    const row = Number.isInteger(id) ? rows[id] : undefined;
    const s = row ? srcById(row.src) : undefined;
    if (!row || !s) return { json: null, error: 'That card is no longer in the library. Search again.' };
    let json: unknown;
    try {
      const reader = await readerOf(s);
      if (reader.json) {
        // Straight from the pack, with fresh heading ids every time. A card
        // is a few KB; one past the cap would freeze the editor.
        const stored = await reader.json(row.card.f, row.card.i);
        if (stored && JSON.stringify(stored).length > MAX_CARD_JSON_CHARS) return { json: null, error: 'That card is too large to insert.' };
        json = stored ? reId(stored, () => crypto.randomUUID()) : null;
      } else {
        json = await cardJson(await reader.read(row.card.f), row.card.i, row.card.t);
      }
    } catch {
      await dropReader(s.id);
      return { json: null, error: s.kind === 'pack' ? 'The card could not be read from the library pack.' : 'The card’s Word file could not be read. It may have been moved or deleted.' };
    } finally {
      // Folder and file readers hold nothing open; a zip stays open while
      // its source is being read.
      if (s.status === 'done' && s.kind !== 'pack' && !exportCtl) void dropReader(s.id);
    }
    if (json == null) return { json: null, error: 'The card is no longer in its Word file. Rebuild the library to read the file again.' };
    if (JSON.stringify(json).length > MAX_CARD_JSON_CHARS) return { json: null, error: 'That card is too large to insert.' };
    return { json };
  }

  function closeSession(session: string): void {
    sessions.delete(session);
  }

  function idle(): Promise<void> {
    return new Promise((resolve) => {
      idleWaiters.push(resolve);
      settleIdle();
    });
  }

  async function close(): Promise<void> {
    closed = true;
    // A download stops; its partial file stays for the next start.
    for (const c of downloadAbort.values()) c.abort();
    await Promise.all([...downloadRuns.values()].map((r) => r.catch(() => {})));
    exportCtl?.abort();
    await exportRun?.catch(() => {});
    await lock.catch(() => {});
    for (const id of [...readers.keys()]) await dropReader(id);
  }

  const ready = (async () => {
    await fsp.mkdir(sourcesDir, { recursive: true });
    await load();
    // Zip entry names are known once the zip is opened.
    for (const s of sources) if (zipBacked(s) && fs.existsSync(zipPath(s)) && s.status !== 'copying') void namesOfZip(s);
    // A download cut off by a quit continues (or asks for Update when it
    // needs the openCaselist sign-in, which is never saved).
    for (const s of sources) if (s.status === 'downloading' && s.url) downloadQueue.push(s.id);
    void runDownloads();
    // A pack whose check was cut off is checked again.
    for (const s of sources) if (s.status === 'checking') void checkPack(s);
    wake();
  })();

  // ── export (one .cmpack of every distinct card) ─────────────────────

  let exportStatus: CardLibraryExportStatus | null = null;
  let exportCtl: AbortController | null = null;
  let exportRun: Promise<void> | null = null;
  /** Why the library itself stopped a running export, or '' (the user
   *  cancelled). */
  let exportStopReason = '';

  async function stopExport(reason: string): Promise<void> {
    if (!exportCtl) return;
    exportStopReason = reason;
    exportCtl.abort();
    await exportRun?.catch(() => {});
  }

  async function exportPack(file: string): Promise<{ started: boolean; note?: string }> {
    await ready;
    if (exportCtl) return { started: false, note: 'An export is already running.' };
    if (typeof file !== 'string' || !path.isAbsolute(file) || !file.toLowerCase().endsWith(PACK_EXT)) {
      return { started: false, note: `Choose a ${PACK_EXT} file to save to.` };
    }
    if (insideLibrary(file)) return { started: false, note: 'Save the pack outside CardMirror’s own library folder.' };
    if (groups.size === 0) return { started: false, note: 'The library has no cards to export yet.' };
    const ctl = new AbortController();
    exportCtl = ctl;
    exportStopReason = '';
    const st: CardLibraryExportStatus = { state: 'running', files: 0, filesDone: 0, cards: 0, skipped: 0, bytes: 0, fileName: path.basename(file), tookMs: 0 };
    exportStatus = st;
    exportRun = runExport(file, ctl, st).finally(() => {
      exportCtl = null;
      exportRun = null;
      emitChanged();
      settleIdle();
    });
    emitStatusSoon();
    return { started: true };
  }

  async function runExport(file: string, ctl: AbortController, st: CardLibraryExportStatus): Promise<void> {
    const t0 = Date.now();
    const part = `${file}.part`;
    let writer: PackWriter | null = null;
    try {
      // Every distinct card's best copy now, grouped by the file it is in
      // (each Word file is read once). Ids stay valid: a remove or rebuild
      // stops the export first.
      const byFile = new Map<string, { src: number; f: number; ids: number[] }>();
      for (const id of visibleIds()) {
        const row = rows[id]!;
        const key = `${row.src}/${row.card.f}`;
        let g = byFile.get(key);
        if (!g) {
          g = { src: row.src, f: row.card.f, ids: [] };
          byFile.set(key, g);
        }
        g.ids.push(id);
      }
      const order = [...byFile.values()].sort((a, b) => a.src - b.src || a.f - b.f);
      st.files = order.length;
      emitStatusSoon();
      writer = await PackWriter.create(part);
      for (const g of order) {
        if (ctl.signal.aborted || closed) throw new Error('cancelled');
        const s = srcById(g.src);
        let jsons: unknown[] = g.ids.map(() => null);
        if (s) {
          try {
            const reader = await readerOf(s);
            if (reader.json) jsons = await Promise.all(g.ids.map((id) => reader.json!(g.f, rows[id]!.card.i)));
            else jsons = await cardsJson(await reader.read(g.f), g.ids.map((id) => ({ idx: rows[id]!.card.i, tag: rows[id]!.card.t })));
          } catch {
            /* a file that cannot be read again: its cards are skipped */
          }
        }
        if (ctl.signal.aborted || closed) throw new Error('cancelled');
        for (let k = 0; k < g.ids.length; k++) {
          const row = rows[g.ids[k]!]!;
          const json = jsons[k];
          // A card past the size cap is skipped like a damaged one.
          if (!json || JSON.stringify(json).length > MAX_CARD_JSON_CHARS) {
            st.skipped++;
            continue;
          }
          const c = row.card;
          const card: ExtractedCard = { idx: c.i, tag: c.t, cite: c.c, shortCite: c.s, preview: c.p, hash: c.h, words: c.w, marked: c.m, highlighted: c.hl === 1, fullCite: c.fc === 1 };
          const where = c.o ?? sourceText(s, c.f);
          try {
            await writer.add(metaOf(card, where), json, groups.get(c.h)?.files.size ?? 1);
          } catch (err) {
            // One damaged card is skipped; a write error stops the export.
            if (!(err instanceof PackError) || /Too many/.test(err.message)) throw err;
            st.skipped++;
          }
        }
        st.filesDone++;
        st.cards = writer.cardCount;
        st.bytes = writer.bytesWritten;
        st.tookMs = Date.now() - t0;
        emitStatusSoon();
      }
      if (writer.cardCount === 0) throw new Error('No card could be read again from its source.');
      const res = await writer.finish();
      writer = null;
      await fsp.rename(part, file);
      // What a build needs to offer this pack as the shared library
      // (apps/desktop/card-pack.json): fill in the Google Drive link.
      const sidecar = path.join(path.dirname(file), `${path.basename(file, path.extname(file))}.card-pack.json`);
      await fsp.writeFile(sidecar, `${JSON.stringify({ url: '', sizeBytes: res.bytes, cards: res.manifest.cards, sha256: res.sha256 }, null, 2)}\n`).catch(() => {});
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
      st.tookMs = Date.now() - t0;
    }
  }

  function cancelExport(): void {
    exportCtl?.abort();
  }
  // An update that finished just before a quit: drop the copy it replaces.
  void ready.then(async () => {
    for (const s of [...sources]) {
      if (s.status !== 'done' || s.replaces === undefined) continue;
      const old = s.replaces;
      delete s.replaces;
      await removeNow(old);
    }
  });

  /** A zip source's entry names (for "where it came from"), read once. */
  async function namesOfZip(s: SourceState): Promise<void> {
    try {
      const dir = await readZipDirectory(zipPath(s), zipLimits);
      srcNames.set(
        s.id,
        dir.entries.map((e) => e.name),
      );
    } catch {
      /* shown when the source is read */
    }
  }

  return {
    ready,
    status,
    addPaths,
    download,
    cancelDownload,
    exportPack,
    cancelExport,
    downloadPack,
    query,
    page,
    card,
    remove,
    rebuild,
    setPaused,
    closeSession,
    idle,
    close,
  };
}

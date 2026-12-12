/**
 * Card library CORE: pure Node, no Electron.
 *
 * Builds and searches the card library under <dataDir>/card-library:
 *
 *   state.json               sources, progress, paused (written atomically)
 *   sources/<id>/files.json  the Word files of a folder or a pick of files
 *   sources/<id>/source.zip  the library's own copy of an added zip
 *   sources/<id>/cards.json  the cards read from the source so far
 *
 * The library starts empty. A user adds Word files, a folder (read in
 * place) or a zip of Word files (copied in, so it can be moved or deleted
 * afterwards). Nothing here goes online.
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
import type {
  CardLibraryAddResult,
  CardLibraryCardResult,
  CardLibraryHit,
  CardLibraryPageParams,
  CardLibraryPreview,
  CardLibraryQueryParams,
  CardLibraryQueryResult,
  CardLibrarySourceInfo,
  CardLibrarySourceKind,
  CardLibrarySourceStatus,
  CardLibraryStatus,
} from '../../../../src/editor/card-library-protocol.js';
import { cardJsonAt, extractLibraryCards, type ExtractedCard } from './extract.js';
import { DEFAULT_ZIP_LIMITS, ZipFile, readZipDirectory, type ZipLimits } from './zip-reader.js';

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
}

export interface CardLibraryCore {
  /** Resolves once state.json and every cards.json are loaded. */
  ready: Promise<void>;
  status(): CardLibraryStatus;
  /** Add what the user picked (paths come from main's file dialog only). */
  addPaths(paths: string[]): Promise<CardLibraryAddResult>;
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
}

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
  const zipPath = (s: SourceState): string => path.join(srcDir(s), 'source.zip');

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
        // The copy did not finish: the zip may be partial.
        s.status = 'error';
        s.error = 'The zip was not copied completely. Remove it and add it again.';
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
      if (s.kind !== 'zip') {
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
      status: s.status,
      ...(s.error ? { error: s.error } : {}),
      files: s.files,
      filesDone: s.next,
      filesFailed: s.failed,
      cards: s.cards,
      bytes: s.bytes,
      addedAt: s.addedAt,
    };
  }

  function status(): CardLibraryStatus {
    refreshDisk();
    return {
      ready: loaded,
      paused,
      busy: copying > 0 || running,
      sources: sources.map(info),
      cards: rows.length,
      unique: groups.size,
      diskBytes,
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
    if (copying > 0 || running || (!paused && !closed && nextQueued())) return;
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
    if (s.kind === 'zip') {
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
      let got: ExtractedCard[] = [];
      let failed = false;
      try {
        got = await extract(await reader.read(f));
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
    await exclusive(async () => {
      if (!srcById(s.id) || gen !== myGen) return;
      if (s.next >= s.files) {
        s.status = 'done';
        await dropReader(s.id);
      }
      await checkpoint(s);
    });
  }

  // ── adding ──────────────────────────────────────────────────────────

  function newSource(fields: Pick<SourceState, 'kind' | 'label' | 'origin' | 'status'>): SourceState {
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
      if (sources.some((s) => s.origin && path.resolve(s.origin) === path.resolve(p))) {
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
      } else if (st.isFile() && /\.docx$/i.test(p) && !name.startsWith('~$')) {
        if (!docs.includes(p)) docs.push(p);
      } else {
        errors.push(`${name}: not a Word file, folder or zip`);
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
      await exclusive(async () => {
        if (!srcById(s.id)) return;
        s.bytes = (await fsp.stat(zipPath(s))).size;
        s.status = 'queued';
        diskAt = 0;
        await writeState();
      });
    } catch (err) {
      await exclusive(async () => {
        if (!srcById(s.id)) return;
        s.status = 'error';
        s.error = `Could not copy the zip: ${err instanceof Error ? err.message : String(err)}`;
        await writeState();
      }).catch(() => {});
    } finally {
      copying--;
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

  // ── remove, rebuild, pause ──────────────────────────────────────────

  async function remove(id: number): Promise<void> {
    await ready;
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
    await exclusive(async () => {
      for (const s of sources) {
        await dropReader(s.id);
        if (s.status === 'copying') continue;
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
        if (s.kind === 'zip' && !fs.existsSync(zipPath(s))) continue;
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
      source: sourceText(srcById(row.src), c.f),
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
      json = await cardJson(await reader.read(row.card.f), row.card.i, row.card.t);
    } catch {
      await dropReader(s.id);
      return { json: null, error: 'The card’s Word file could not be read. It may have been moved or deleted.' };
    } finally {
      // Folder and file readers hold nothing open; a zip stays open while
      // its source is being read.
      if (s.status === 'done') void dropReader(s.id);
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
    await lock.catch(() => {});
    for (const id of [...readers.keys()]) await dropReader(id);
  }

  const ready = (async () => {
    await fsp.mkdir(sourcesDir, { recursive: true });
    await load();
    // Zip entry names are known once the zip is opened.
    for (const s of sources) if (s.kind === 'zip' && s.status !== 'error' && s.status !== 'copying') void namesOfZip(s);
    wake();
  })();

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

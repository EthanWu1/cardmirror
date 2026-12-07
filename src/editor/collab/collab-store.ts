/**
 * Persisted collaboration-session records (M3).
 *
 * One record per room, holding everything needed to resume after an
 * app nuke: the room credentials, the delivery cursor, the CRDT
 * snapshot + increments (the load-bearing part — the file/journal
 * already preserve CONTENT, but only the CRDT's peer history makes
 * offline edits MERGEABLE on resume), and the version vector of what
 * the relay has already seen (so the first flush after resume sends
 * exactly the unsent diff).
 *
 * Backend: a dedicated IndexedDB database, used directly. IndexedDB
 * stores Uint8Array natively (no base64 inflation) and works
 * identically in the web edition and Electron renderers — one
 * implementation, no IPC, and the records are visible to every window
 * of the app (the home screen's Sessions list). Cross-window refresh
 * rides a BroadcastChannel. localStorage is disqualified by its ~5 MB
 * string-only cap; the main-process file stores would need three new
 * plumbing layers for no benefit at these sizes.
 *
 * Also holds invite seed PREFETCHES (§4.1): on invite receipt the
 * encrypted room backlog is downloaded eagerly, so an invite accepted
 * later — on a bus, offline — still opens the doc and joins locally.
 *
 * And RECENT ROOMS: the credentials of every room this user was in lately,
 * kept past a Leave (which deletes the session record) so Join session can
 * offer to rejoin a room that is still alive. No CRDT state — a rejoin is a
 * fresh join. Pruned after 7 days (the relay reaps a room idle that long)
 * and dropped as soon as the room is known to be over.
 */

const DB_NAME = 'cardmirror-collab';
const DB_VERSION = 3;
const SESSIONS = 'sessions';
const PREFETCH = 'invite-prefetch';
const SEED_CACHE = 'seed-cache';
const RECENT = 'recent-rooms';

/** Recent rooms older than this are pruned: the relay reaps a room idle for
 *  7 days, so an older one can't be rejoined anyway. */
import type { SessionRole } from './session-role.js';

export const RECENT_ROOM_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** At most this many rooms are remembered: each entry holds a room's key,
 *  so the list is kept short as well as young. Oldest go first. */
export const RECENT_ROOM_MAX = 25;
const CHANNEL = 'pmd-collab-sessions';

export interface PersistedSessionRecord {
  /** Key. */
  roomId: string;
  shareCode: string;
  role: SessionRole;
  /** Delivery cursor: catch-up resumes from here. */
  lastSeq: number;
  /** VersionVector.encode() of what the relay has seen from us. */
  sentVersion: Uint8Array;
  /** CRDT base snapshot… */
  snapshot: Uint8Array;
  /** …plus incremental exports since (compacted periodically). */
  increments: Uint8Array[];
  /** VersionVector.encode() covered by snapshot+increments — the
   *  persistence manager diffs from here on the next write. */
  persistedVersion: Uint8Array;
  /** True for persistent shared `.cmir` document rooms. Older records omit it
   *  and resume with temporary-room semantics. */
  durableRoom?: boolean;
  docTitle: string;
  /** Persistent docId of the doc holding this session in THIS window,
   *  when known (stamped once the doc is saved). Lets the open-from-disk
   *  path detect "this file has a session" and offer rejoin-or-leave
   *  instead of silently diverging. Absent on older records. */
  docId?: string | null;
  /** Room guest pass (web-collab Phase 3) — the account-less joiner's
   *  credential, persisted so resume authenticates the same way the
   *  original join did. Absent on older records and on peers that
   *  joined with their own credentials. */
  guestPass?: string | null;
  updatedAt: number;
}

export interface RecentRoomRecord {
  /** Key. */
  roomId: string;
  /** Carries the room key — what makes a rejoin possible after Leave. */
  shareCode: string;
  guestPass?: string | null;
  role: SessionRole;
  docTitle: string;
  /** Last time this window was in the room (install, and again on
   *  teardown). */
  lastActiveAt: number;
  /** Set when the user left; absent while in the room (or after a crash). */
  leftAt?: number;
}

export interface InvitePrefetchRecord {
  /** Key. */
  roomId: string;
  /** Encrypted blobs exactly as fetched (snapshot-fast-path + tail). */
  blobs: Uint8Array[];
  lastSeq: number;
  fetchedAt: number;
}

type Listener = () => void;
const listeners = new Set<Listener>();
let channel: BroadcastChannel | null = null;
try {
  channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = () => {
    for (const fn of listeners) fn();
  };
} catch {
  /* very old runtimes — cross-window refresh degrades to show()-time reads */
}

function notify(): void {
  for (const fn of listeners) fn();
  try {
    channel?.postMessage('changed');
  } catch {
    /* closed */
  }
}

/** Fires on any session-record change, local or from another window. */
/** Re-fire every subscriber without a record change — used when the
 *  collab GATE opens after boot (a guest's records become visible)
 *  so already-rendered surfaces like the home screen re-check. */
export function notifySessionRecordListeners(): void {
  for (const fn of listeners) fn();
}

export function subscribeSessionRecords(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

let dbPromise: Promise<IDBDatabase | null> | null = null;
let bootPruned = false;

function openDb(): Promise<IDBDatabase | null> {
  return (dbPromise ??= new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(SESSIONS)) {
          db.createObjectStore(SESSIONS, { keyPath: 'roomId' });
        }
        if (!db.objectStoreNames.contains(PREFETCH)) {
          db.createObjectStore(PREFETCH, { keyPath: 'roomId' });
        }
        // Each guard is independent so an existing database at ANY older
        // version gains only its missing stores and keeps its records. v2 was
        // shipped twice — the fork's (seed cache) and upstream's (recent
        // rooms) — so v3 exists to give either one the store it lacks.
        if (!db.objectStoreNames.contains(SEED_CACHE)) {
          db.createObjectStore(SEED_CACHE, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(RECENT)) {
          db.createObjectStore(RECENT, { keyPath: 'roomId' });
        }
      };
      let settled = false;
      req.onsuccess = () => {
        // Another window upgrading the schema (a newer build) must not stay
        // blocked on this connection: close it; the next open reconnects.
        req.result.onversionchange = () => {
          req.result.close();
          dbPromise = null;
        };
        // An upgrade that was blocked and then went through: the callers
        // that asked meanwhile were told "no storage"; later ones get it.
        if (settled) dbPromise = Promise.resolve(req.result);
        settled = true;
        resolve(req.result);
        // Room keys must not outlive their week because nobody opened the
        // Join list: prune whenever storage is first opened (boot).
        if (!bootPruned) {
          bootPruned = true;
          void pruneRecentRooms().catch(() => {});
        }
      };
      // An OLDER build still open in another tab holds the database at the
      // previous version and does not yield: the upgrade would wait for
      // ever, and with it every caller (Join did nothing; session
      // persistence stalled). Degrade to "no storage" for now.
      req.onblocked = () => {
        if (settled) return;
        settled = true;
        dbPromise = null;
        resolve(null);
      };
      req.onerror = () => resolve(null); // storage denied — persistence degrades to none
    } catch {
      resolve(null);
    }
  }));
}

function requestDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('idb tx failed'));
  });
}

async function put(store: string, value: unknown): Promise<void> {
  const db = await openDb();
  if (!db) return;
  const tx = db.transaction(store, 'readwrite');
  tx.objectStore(store).put(value);
  await requestDone(tx);
}

async function del(store: string, key: string): Promise<void> {
  const db = await openDb();
  if (!db) return;
  const tx = db.transaction(store, 'readwrite');
  tx.objectStore(store).delete(key);
  await requestDone(tx);
}

async function get<T>(store: string, key: string): Promise<T | null> {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    const req = db.transaction(store, 'readonly').objectStore(store).get(key);
    req.onsuccess = () => resolve((req.result as T) ?? null);
    req.onerror = () => resolve(null);
  });
}

async function all<T>(store: string): Promise<T[]> {
  const db = await openDb();
  if (!db) return [];
  return new Promise((resolve) => {
    const req = db.transaction(store, 'readonly').objectStore(store).getAll();
    req.onsuccess = () => resolve((req.result as T[]) ?? []);
    req.onerror = () => resolve([]);
  });
}

// ── Session records ──────────────────────────────────────────────────

export async function saveSessionRecord(record: PersistedSessionRecord): Promise<void> {
  await put(SESSIONS, record);
  notify();
}

export async function loadSessionRecord(roomId: string): Promise<PersistedSessionRecord | null> {
  return get<PersistedSessionRecord>(SESSIONS, roomId);
}

export async function listSessionRecords(): Promise<PersistedSessionRecord[]> {
  const rows = await all<PersistedSessionRecord>(SESSIONS);
  return rows.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function deleteSessionRecord(roomId: string): Promise<void> {
  await del(SESSIONS, roomId);
  notify();
}

// ── Invite prefetches ────────────────────────────────────────────────

export async function savePrefetch(record: InvitePrefetchRecord): Promise<void> {
  await put(PREFETCH, record);
}

export async function loadPrefetch(roomId: string): Promise<InvitePrefetchRecord | null> {
  return get<InvitePrefetchRecord>(PREFETCH, roomId);
}

export async function deletePrefetch(roomId: string): Promise<void> {
  await del(PREFETCH, roomId);
}

// ── Seed cache ───────────────────────────────────────────────────────

/** A CRDT snapshot already seeded from a specific document, so re-hosting an
 *  unchanged file skips the super-linear seeding entirely (see
 *  `collab-seed-core.ts`). Keyed by a content digest, NOT by filename: the
 *  same bytes must hit and any edit must miss. */
export interface SeedCacheRecord {
  /** Key: content digest of the document JSON, plus the room format. */
  key: string;
  snapshot: Uint8Array;
  /** Cheap secondary check against a digest collision seeding a WRONG doc. */
  nodeSize: number;
  createdAt: number;
}

/** Total cached seed bytes to keep. A huge master file's snapshot is ~6 MB, so
 *  this holds roughly a tournament's worth of distinct files before the oldest
 *  are evicted. */
const SEED_CACHE_MAX_BYTES = 64 * 1024 * 1024;

/** Sizes and ages of the cached seeds, kept as ONE row in the same store
 *  (no schema bump), so pruning reads a few hundred bytes. It used to getAll
 *  every snapshot — up to the whole 64 MB cap, into the renderer — just to
 *  add up their lengths, on every save. */
const SEED_CACHE_INDEX_KEY = 'seed-cache-index';

interface SeedCacheIndex {
  key: typeof SEED_CACHE_INDEX_KEY;
  entries: { key: string; bytes: number; createdAt: number }[];
}

export async function loadSeedCache(key: string): Promise<SeedCacheRecord | null> {
  if (key === SEED_CACHE_INDEX_KEY) return null;
  return get<SeedCacheRecord>(SEED_CACHE, key);
}

export async function saveSeedCache(record: SeedCacheRecord): Promise<void> {
  await pruneSeedCache(SEED_CACHE_MAX_BYTES, record);
}

/** Evict oldest-first until the store is under the byte cap — after adding
 *  `add`, in the same transaction, when given. */
export async function pruneSeedCache(
  maxBytes = SEED_CACHE_MAX_BYTES,
  add?: SeedCacheRecord,
): Promise<void> {
  const db = await openDb();
  if (!db) return;
  const tx = db.transaction(SEED_CACHE, 'readwrite');
  const store = tx.objectStore(SEED_CACHE);
  const req = store.get(SEED_CACHE_INDEX_KEY);
  req.onsuccess = () => {
    const index = req.result as SeedCacheIndex | undefined;
    // No index: rows written by an older build. They can't be sized without
    // loading them, and their keys predate the format suffix, so nothing
    // would ever hit them again — drop them.
    if (!index) store.clear();
    const entries = (index?.entries ?? []).filter((e) => e.key !== add?.key);
    if (add) {
      store.put(add);
      entries.push({ key: add.key, bytes: add.snapshot.length, createdAt: add.createdAt });
    }
    entries.sort((a, b) => a.createdAt - b.createdAt);
    let total = entries.reduce((n, e) => n + e.bytes, 0);
    while (total > maxBytes && entries.length > 0) {
      const oldest = entries.shift()!;
      total -= oldest.bytes;
      store.delete(oldest.key);
    }
    const next: SeedCacheIndex = { key: SEED_CACHE_INDEX_KEY, entries };
    store.put(next);
  };
  await requestDone(tx);
}

/** Test/maintenance helper: drop every cached seed. */
export async function clearSeedCache(): Promise<void> {
  const db = await openDb();
  if (!db) return;
  const tx = db.transaction(SEED_CACHE, 'readwrite');
  tx.objectStore(SEED_CACHE).clear();
  await requestDone(tx);
}

// ── Recent rooms ─────────────────────────────────────────────────────

/** Record (or refresh) a room this user is in. Keeps the first-known title
 *  when the new one is empty (a join installs before the title arrives). */
export async function saveRecentRoom(record: RecentRoomRecord): Promise<void> {
  const prev = await get<RecentRoomRecord>(RECENT, record.roomId);
  const next: RecentRoomRecord = {
    ...prev,
    ...record,
    docTitle: record.docTitle || prev?.docTitle || '',
    guestPass: record.guestPass ?? prev?.guestPass ?? null,
  };
  if (record.leftAt === undefined) delete next.leftAt;
  await put(RECENT, next);
  await pruneRecentRooms();
  notify();
}

/** Drop recent rooms past RECENT_ROOM_MAX_AGE_MS, and the oldest beyond
 *  RECENT_ROOM_MAX. Runs at boot, on every write and on every listing, so
 *  a remembered room key never sits on disk past its week just because the
 *  Join list was not opened. Returns what is left, newest first. */
export async function pruneRecentRooms(now = Date.now()): Promise<RecentRoomRecord[]> {
  const rows = (await all<RecentRoomRecord>(RECENT)).sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  const keep: RecentRoomRecord[] = [];
  const drop: RecentRoomRecord[] = [];
  for (const r of rows) {
    if (now - r.lastActiveAt > RECENT_ROOM_MAX_AGE_MS || keep.length >= RECENT_ROOM_MAX) drop.push(r);
    else keep.push(r);
  }
  await Promise.all(drop.map((r) => del(RECENT, r.roomId)));
  return keep;
}

/** Recent rooms, newest first (pruned on the way out). */
export async function listRecentRooms(now = Date.now()): Promise<RecentRoomRecord[]> {
  return pruneRecentRooms(now);
}

export async function loadRecentRoom(roomId: string): Promise<RecentRoomRecord | null> {
  return get<RecentRoomRecord>(RECENT, roomId);
}

export async function deleteRecentRoom(roomId: string): Promise<void> {
  await del(RECENT, roomId);
  notify();
}

/**
 * Session history files — the durable record behind Recover Previous
 * Version.
 *
 * Co-editing gives each participant undo over only their OWN changes,
 * so a session that gets wrecked (a bad merge, a hostile joiner) has no
 * recovery path once it ends: the session record is deleted on
 * Leave/End/tombstone by design (it exists for CRASH recovery — see
 * collab-persist), `.cmir` files carry no CRDT history, and the relay
 * compacts and tombstones its copy. This module writes a separate
 * `{roomId}.cmir-history` file into the crash-journals folder that
 * SURVIVES session end — deliberately including a remote tombstone,
 * since a deliberate attacker can end the session for everyone.
 *
 * The file is a full Loro snapshot (state + complete oplog) in a JSON
 * envelope. Because the CRDT never records wall-clock time
 * (`setRecordTimestamp` is off — turning it on would grow every change
 * and publish per-peer edit times to the room), the envelope carries
 * LOCAL observation times: each write notes how far every peer's op
 * counter had advanced by that moment. The version list derives its
 * timestamps from those observations, so nothing about the shared
 * document changes.
 *
 * Recovery never touches the live session: a chosen version is checked
 * out on a scratch LoroDoc built from the file and opened as a new
 * unsaved document. See collab-recover-ui.ts for the flow.
 *
 * Partner chat (collab-chat.ts) lives in the same Loro doc but is NOT
 * part of the document, and must never outlive the session in this
 * file. The writer therefore snapshots a chat-free copy of the doc
 * (createChatFreeSnapshotter): chat ops keep their ids and lengths —
 * so every frontier and peer counter still lines up with the live doc —
 * but their message values are replaced with nulls. Chat-only changes
 * neither trigger a write nor show up as rows in the version list.
 */

import { LoroDoc, VersionVector, type ContainerID, type JsonSchema } from 'loro-crdt';
import { createNodeFromLoroObj } from 'loro-prosemirror';
import type { Node as PMNode } from 'prosemirror-model';
import { schema } from '../../schema/index.js';
import { getElectronHost } from '../host/index.js';
import type { HistoryChangeTime, HistoryEnvelope, HistoryEnvelopeWrite } from '../host/types.js';
import { CHAT_ROOT_KEY } from './collab-chat.js';
import { base64ToBytes } from './collab-crypto.js';
import { configTextStyle, type CollabSession } from './collab-session.js';

/** The partner-chat list's container id (a root LoroList). */
export const CHAT_CONTAINER_ID = `cid:root-${CHAT_ROOT_KEY}:List`;

type PeerCounters = Map<string, number>;

/** Containers changed by `doc`'s ops in the span from → to (exclusive
 *  per-peer counters, as VersionVector.toJSON gives them). */
function containersInSpan(doc: LoroDoc, from: PeerCounters, to: PeerCounters): Set<string> {
  const out = new Set<string>();
  for (const [peer, end] of to) {
    const start = from.get(peer) ?? 0;
    if (end <= start) continue;
    for (const c of doc.getChangedContainersIn({ peer: peer as `${number}`, counter: start }, end - start)) {
      out.add(c);
    }
  }
  return out;
}

/** Blank out chat content in a JSON update batch, in place. Ops on chat
 *  containers (`isChat`) keep their counters and lengths — an insert of
 *  N values stays N nulls, a text insert keeps its length as filler — so
 *  the redacted history is causally identical to the real one.
 *
 *  The one value kept is a reference to the child container the op
 *  itself creates (a modified client can put a container in the chat
 *  list; its own ops need their target to exist). That is recognized by
 *  the id Loro derives from the creating op — `cid:{counter}@{peer}:Type`
 *  — never by the string's look alone, so a message whose text merely
 *  resembles a container reference is blanked like any other value. */
function redactChat(json: JsonSchema, isChat: (id: string) => boolean): void {
  for (const change of json.changes) {
    const peer = change.id.slice(change.id.indexOf('@') + 1);
    for (const op of change.ops) {
      if (!isChat(op.container)) continue;
      const content = op.content as unknown as Record<string, unknown>;
      const keepIfCreated = (v: unknown, counter: number): unknown =>
        typeof v === 'string' && new RegExp(`^\u{1F99C}:cid:${counter}@${peer}:[A-Za-z]+$`, 'u').test(v) ? v : null;
      if ('value' in content) {
        const v = content['value'];
        content['value'] = Array.isArray(v) ? v.map((x, i) => keepIfCreated(x, op.counter + i)) : keepIfCreated(v, op.counter);
      }
      if (typeof content['text'] === 'string') content['text'] = '_'.repeat([...content['text']].length);
    }
  }
}

/** The pieces of `doc`'s oplog in from → to, one per change (clipped to
 *  the span), in causal (lamport) order. */
function changePieces(
  doc: LoroDoc,
  from: PeerCounters,
  to: PeerCounters,
): { peer: `${number}`; start: number; end: number; lamport: number }[] {
  const out: { peer: `${number}`; start: number; end: number; lamport: number }[] = [];
  for (const [p, end] of to) {
    const peer = p as `${number}`;
    let c = from.get(p) ?? 0;
    while (c < end) {
      const ch = doc.getChangeAt({ peer, counter: c });
      const e = Math.min(ch.counter + ch.length, end);
      out.push({ peer, start: c, end: e, lamport: ch.lamport + (c - ch.counter) });
      c = e;
    }
  }
  return out.sort((a, b) => a.lamport - b.lamport);
}

export interface ChatFreeSnapshotter {
  /** A full snapshot of the doc as it stands, with chat text removed. */
  snapshot(): Uint8Array;
  /** True when every op in from → to is chat (the root list, or a
   *  container a chat entry created) — nothing for the document. */
  chatOnly(from: PeerCounters, to: PeerCounters): boolean;
}

/**
 * Snapshots of `src` without partner-chat text. While the doc has never
 * carried a chat op this is just `exportFull` (the session's memoized
 * snapshot — zero extra cost for sessions that never chat). From the
 * first chat op on, a private mirror doc is kept in step incrementally:
 * changes without chat import as ordinary binary updates, and only the
 * changes that touch chat go through JSON, blanked (redactChat). Loro
 * holds an import whose dependencies haven't arrived as pending, so the
 * two batches can land in either order. The mirror never makes ops of
 * its own, so its oplog is the live oplog with chat content blanked.
 *
 * Cost, once a session has chatted: a second materialized copy of the
 * document for the session's life (roughly doubling the CRDT's memory on
 * a big file), and history writes export the mirror's snapshot rather
 * than sharing the session's memoized one with collab-persist.
 */
export function createChatFreeSnapshotter(
  src: LoroDoc,
  exportFull: () => Uint8Array,
): ChatFreeSnapshotter {
  let mirror: LoroDoc | null = null;
  /** While mirror is null: the prefix of src already checked chat-free. */
  let checked: PeerCounters = new Map();
  /** Chat-ness per container, by ancestry: a container is chat when
   *  its parent chain ends at the chat root. A container's parent is
   *  fixed by the op that created it (deleted containers keep it), so
   *  the answer is cached for good. */
  const chatCache = new Map<string, boolean>([[CHAT_CONTAINER_ID, true]]);
  const isChat = (id: string): boolean => {
    const known = chatCache.get(id);
    if (known !== undefined) return known;
    let answer = false;
    if (!id.startsWith('cid:root-')) {
      let parentId: string | undefined;
      try {
        parentId = src.getContainerById(id as ContainerID)?.parent()?.id;
      } catch {
        parentId = undefined;
      }
      answer = parentId !== undefined && isChat(parentId);
    }
    chatCache.set(id, answer);
    return answer;
  };

  /** JSON of exactly one piece of src's oplog (every other peer's range
   *  empty). */
  const pieceJson = (piece: { peer: `${number}`; start: number; end: number }, curMap: PeerCounters): JsonSchema => {
    const lo = new Map(curMap);
    lo.set(piece.peer, piece.start);
    const hi = new Map(curMap);
    hi.set(piece.peer, piece.end);
    return src.exportJsonUpdates(
      new VersionVector(lo as Map<`${number}`, number>),
      new VersionVector(hi as Map<`${number}`, number>),
      // Real peer ids in container ids, so they match
      // getChangedContainersIn and stay stable across batches.
      false,
    );
  };

  const sync = (m: LoroDoc, cur: VersionVector, curMap: PeerCounters): void => {
    const have = m.oplogVersion().toJSON() as PeerCounters;
    const plain = new Map<string, { start: number; end: number }[]>();
    const redacted: JsonSchema[] = [];
    for (const piece of changePieces(src, have, curMap)) {
      const touched = src.getChangedContainersIn({ peer: piece.peer, counter: piece.start }, piece.end - piece.start);
      if (!touched.some(isChat)) {
        const runs = plain.get(piece.peer) ?? [];
        runs.push({ start: piece.start, end: piece.end });
        plain.set(piece.peer, runs);
        continue;
      }
      const json = pieceJson(piece, curMap);
      redactChat(json, isChat);
      redacted.push(json);
    }
    const spans: { id: { peer: `${number}`; counter: number }; len: number }[] = [];
    for (const [peer, runs] of plain) {
      runs.sort((a, b) => a.start - b.start);
      let cur0 = runs[0]!;
      for (const r of runs.slice(1)) {
        if (r.start === cur0.end) cur0 = { start: cur0.start, end: r.end };
        else {
          spans.push({ id: { peer: peer as `${number}`, counter: cur0.start }, len: cur0.end - cur0.start });
          cur0 = r;
        }
      }
      spans.push({ id: { peer: peer as `${number}`, counter: cur0.start }, len: cur0.end - cur0.start });
    }
    if (spans.length > 0) m.import(src.export({ mode: 'updates-in-range', spans }));
    for (const json of redacted) m.importJsonUpdates(json);
    // Everything must have applied (nothing left pending), or the file
    // would silently miss edits: fail this write instead.
    if (m.oplogVersion().compare(cur) !== 0) throw new Error('history mirror out of step');
  };

  return {
    snapshot() {
      src.commit();
      const cur = src.oplogVersion();
      const curMap = cur.toJSON() as PeerCounters;
      if (!mirror) {
        if (!containersInSpan(src, checked, curMap).has(CHAT_CONTAINER_ID)) {
          checked = curMap;
          return exportFull();
        }
        const m = new LoroDoc();
        configTextStyle(m);
        const spans = [...checked]
          .filter(([, n]) => n > 0)
          .map(([peer, n]) => ({ id: { peer: peer as `${number}`, counter: 0 }, len: n }));
        if (spans.length > 0) m.import(src.export({ mode: 'updates-in-range', spans }));
        mirror = m;
      }
      sync(mirror, cur, curMap);
      return mirror.export({ mode: 'snapshot' });
    },
    chatOnly(from, to) {
      let any = false;
      for (const piece of changePieces(src, from, to)) {
        const touched = src.getChangedContainersIn({ peer: piece.peer, counter: piece.start }, piece.end - piece.start);
        if (touched.length === 0) continue;
        if (!touched.every(isChat)) return false;
        any = true;
      }
      return any;
    },
  };
}

/** Write cadence. Deliberately slower than the session record's 2.5s:
 *  each write is a full snapshot (~the document's own size), and losing
 *  the last few seconds of history is acceptable for a feature whose
 *  job is recovering from vandalism, not from crashes. Huge documents
 *  slow down further — exportSnapshot is a synchronous wasm call on the
 *  renderer (measured 0.3-0.8s on a 20 MB tournament master), so the
 *  remaining per-write hitch is paid once a minute there, not thrice. */
const HISTORY_PERSIST_MS = 20_000;
const HISTORY_PERSIST_SLOW_MS = 60_000;
const BIG_SNAPSHOT_BYTES = 4 * 1024 * 1024;
/** First write waits out the session-start critical path: hosting a
 *  big document already freezes the renderer seeding the CRDT, and the
 *  attach-time snapshot+write added ~1s on top of it. Nothing is lost
 *  by waiting — crash safety is collab-persist's job, and pagehide
 *  still forces a write if the window closes sooner. */
const INITIAL_WRITE_DELAY_MS = 8_000;

/** Idle gap that starts a new group in the version list. */
export const HISTORY_GROUP_GAP_MS = 60_000;

export interface HistoryHandle {
  /** Force a write now (the recover dialog flushes before reading). */
  flush(): Promise<void>;
  /** Stop writing. NEVER deletes the file — retention is the point. */
  dispose(): void;
}

/** Live handles by roomId, so the dialog can flush the focused
 *  session's file without threading the handle through the UI. */
const liveHandles = new Map<string, HistoryHandle>();

export function historyHandleFor(roomId: string): HistoryHandle | null {
  return liveHandles.get(roomId) ?? null;
}

/** The slice of the host the writer needs — injectable for tests. */
export interface HistoryHostLike {
  writeHistory(envelope: HistoryEnvelopeWrite): Promise<void>;
  readHistory(target: { roomId?: string; path?: string }): Promise<HistoryEnvelope | null>;
}

export function attachSessionHistory(
  session: CollabSession,
  getDocTitle: () => string,
  hostForTests?: HistoryHostLike,
  opts: { onFailure?: (consecutive: number) => void } = {},
): HistoryHandle {
  const host: HistoryHostLike | null = hostForTests ?? getElectronHost();
  let disposed = false;
  // Set synchronously by dispose(): an in-flight write's finally must not
  // re-arm the schedule while the dispose-time write is still draining.
  let stopping = false;
  let tail: Promise<void> = Promise.resolve();
  let startedAt = Date.now();
  let changeTimes: HistoryChangeTime[] = [];
  /** Last VV we recorded observation times for (peer -> exclusive counter). */
  let seenVV = new Map<string, number>();
  /** Version bytes of the last write, to skip idle rewrites. */
  let writtenVersion: Uint8Array | null = null;
  let seeded = false;
  let lastSnapshotBytes = 0;
  let failures = 0;
  const snapshotter = createChatFreeSnapshotter(session.loroDoc, () => session.exportSnapshot());
  /** Oplog version at the last write — to spot chat-only spans. */
  let writtenVV: PeerCounters = new Map();

  const writeInner = async (): Promise<void> => {
    if (disposed || !host) return;
    try {
      if (!seeded) {
        seeded = true;
        // Resuming a room this machine already has history for: merge,
        // so earlier observation times (and the true start) survive.
        const prior = await host.readHistory({ roomId: session.roomId });
        if (prior) {
          startedAt = Math.min(startedAt, prior.startedAt);
          changeTimes = [...prior.changeTimes];
          for (const t of changeTimes) {
            seenVV.set(t.peer, Math.max(seenVV.get(t.peer) ?? 0, t.counter));
          }
        }
      }
      const version = session.encodedVersion();
      if (writtenVersion && bytesEqual(writtenVersion, version)) return;
      // Chat alone is not a new version of the document: nothing to write.
      const vvNow = session.loroDoc.oplogVersion().toJSON() as PeerCounters;
      if (writtenVersion && snapshotter.chatOnly(writtenVV, vvNow)) return;
      // Note how far each peer had advanced by now — the version list's
      // only clock. VV counters are exclusive uppers ("knows ops < v").
      const now = Date.now();
      const vv = session.loroDoc.version().toJSON() as Map<string, number>;
      for (const [peer, counter] of vv) {
        if ((seenVV.get(peer) ?? 0) < counter) {
          seenVV.set(peer, counter);
          changeTimes.push({ peer, counter, at: now });
        }
      }
      const snapshot = snapshotter.snapshot();
      const envelope: HistoryEnvelopeWrite = {
        v: 1,
        roomId: session.roomId,
        docTitle: getDocTitle() || 'Untitled',
        startedAt,
        updatedAt: now,
        changeTimes,
        snapshot,
      };
      await host.writeHistory(envelope);
      writtenVersion = version;
      writtenVV = vvNow;
      lastSnapshotBytes = snapshot.byteLength;
      if (failures > 0) {
        failures = 0;
        opts.onFailure?.(0);
      }
    } catch {
      /* disk full/denied — history degrades, the session still works */
      opts.onFailure?.(++failures);
    }
  };

  const write = (): Promise<void> => {
    tail = tail.then(writeInner);
    return tail;
  };

  // Self-rescheduling timer so the cadence can slow for huge docs.
  let timer: ReturnType<typeof setTimeout> | null = null;
  const schedule = (delay: number): void => {
    timer = setTimeout(() => {
      void write().finally(() => {
        if (!disposed && !stopping) {
          schedule(lastSnapshotBytes > BIG_SNAPSHOT_BYTES ? HISTORY_PERSIST_SLOW_MS : HISTORY_PERSIST_MS);
        }
      });
    }, delay);
  };
  schedule(INITIAL_WRITE_DELAY_MS);
  const onPageHide = (): void => void write();
  // Only the HIDE transition: visibilitychange also fires on tab-in, and
  // a write is a synchronous full snapshot export (0.3-0.8s on a 20 MB
  // master) — alt-tabbing BACK to a big co-edited doc froze the renderer
  // (2026-09-01 review). pagehide stays unconditional.
  const onVisibility = (): void => {
    if (document.visibilityState === 'hidden') void write();
  };
  window.addEventListener('pagehide', onPageHide);
  document.addEventListener('visibilitychange', onVisibility);

  const handle: HistoryHandle = {
    flush: () => write(),
    dispose: () => {
      // One last write so the file covers the session's final state,
      // then stop. The file itself is retained unconditionally — a
      // remote tombstone must not be able to destroy the evidence.
      stopping = true;
      void write().finally(() => {
        disposed = true;
      });
      if (timer !== null) clearTimeout(timer);
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onVisibility);
      liveHandles.delete(session.roomId);
    },
  };
  // Never clobber a live writer for the same room: with two handles the
  // first became unreachable (historyHandleFor / dispose only ever saw
  // the last) while still writing. Keep the first; stop this one.
  const existing = liveHandles.get(session.roomId);
  if (existing) {
    console.warn('[collab-history] a history writer is already live for this room — keeping it');
    if (timer !== null) clearTimeout(timer);
    disposed = true;
    window.removeEventListener('pagehide', onPageHide);
    document.removeEventListener('visibilitychange', onVisibility);
    return existing;
  }
  liveHandles.set(session.roomId, handle);
  return handle;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// ── Version-list derivation (pure; unit-tested) ─────────────────────

export interface VersionRow {
  /** Checkout target: the causal heads once this change is included. */
  frontier: { peer: `${number}`; counter: number }[];
  peer: string;
  /** Local observation time, or null for changes that predate this
   *  machine's tracking (an imported room, a pre-feature session). */
  atMs: number | null;
  /** True on the row that stands in for the session's initial seeding
   *  (see collapseSeedPrefix). */
  isSeed?: boolean;
}

export interface VersionGroup {
  rows: VersionRow[];
  /** First/last known times in the group (null for untimed groups). */
  startMs: number | null;
  endMs: number | null;
  peers: string[];
}

/** Every change in causal order, each with the frontier that checkout
 *  needs to reproduce the document as of that change. */
export function deriveVersionRows(
  ldoc: LoroDoc,
  changeTimes: readonly HistoryChangeTime[],
): VersionRow[] {
  type Ch = {
    peer: `${number}`;
    counter: number;
    length: number;
    lamport: number;
    deps: { peer: `${number}`; counter: number }[];
  };
  const all: Ch[] = [];
  for (const [peer, changes] of ldoc.getAllChanges()) {
    for (const c of changes) {
      all.push({ peer, counter: c.counter, length: c.length, lamport: c.lamport, deps: c.deps });
    }
  }
  // A linear extension of causality: a change's lamport is strictly
  // greater than each dep's (start = max over dep END lamports), so
  // sorting by lamport can never place a child before its dependency;
  // lamport ties are concurrent and safe in either order.
  all.sort((a, b) => a.lamport - b.lamport || (a.peer < b.peer ? -1 : a.peer > b.peer ? 1 : a.counter - b.counter));

  // Sort observation times once; a change's time is the FIRST tick that
  // covered its last op (counter+length <= observed exclusive counter).
  const timesByPeer = new Map<string, HistoryChangeTime[]>();
  for (const t of changeTimes) {
    const arr = timesByPeer.get(t.peer) ?? [];
    arr.push(t);
    timesByPeer.set(t.peer, arr);
  }
  for (const arr of timesByPeer.values()) arr.sort((a, b) => a.counter - b.counter);
  const timeFor = (peer: string, endExclusive: number): number | null => {
    const arr = timesByPeer.get(peer);
    if (!arr) return null;
    for (const t of arr) if (t.counter >= endExclusive) return t.at;
    return null;
  };

  const heads = new Set<string>();
  const key = (p: string, c: number): string => `${p}:${c}`;
  const rows: VersionRow[] = [];
  for (const c of all) {
    for (const d of c.deps) heads.delete(key(d.peer, d.counter));
    heads.add(key(c.peer, c.counter + c.length - 1));
    // A change that only touched partner chat is not a document version:
    // it stays in the causal heads (later frontiers need it) but gets no
    // row of its own.
    if (isChatOnlyChange(ldoc, c.peer, c.counter, c.length)) continue;
    // Collapse to one head per peer (a peer's ops are totally ordered,
    // so its max counter covers the rest) — insurance against a dep
    // list that omits a same-peer predecessor.
    const perPeer = new Map<string, number>();
    for (const h of heads) {
      const at = h.lastIndexOf(':');
      const p = h.slice(0, at);
      const n = Number(h.slice(at + 1));
      perPeer.set(p, Math.max(perPeer.get(p) ?? -1, n));
    }
    rows.push({
      frontier: [...perPeer].map(([p, n]) => ({ peer: p as `${number}`, counter: n })),
      peer: c.peer,
      atMs: timeFor(c.peer, c.counter + c.length),
    });
  }
  return rows;
}

function isChatOnlyChange(ldoc: LoroDoc, peer: `${number}`, counter: number, length: number): boolean {
  let containers: string[];
  try {
    containers = ldoc.getChangedContainersIn({ peer, counter }, length);
  } catch {
    return false;
  }
  return containers.length > 0 && containers.every((c) => c === CHAT_CONTAINER_ID);
}

/**
 * Collapse the seeding prefix to one row. Hosting a session writes the
 * ENTIRE document into the CRDT as one commit, which Loro splits into
 * several changes (~6 for a 60-card file) — so the list otherwise opens
 * with a run of "versions" that are just the document half-built,
 * top-down, reading as if the bottom cards were deleted. Those cuts are
 * noise: nobody wants a partially seeded document. The leading run of
 * same-peer rows sharing one observation tick (or untimed) collapses to
 * its LAST row, marked `isSeed` so the dialog can label it "Session
 * started". Host edits inside the first ~20s write window fold in too —
 * an acceptable loss of granularity for the opening seconds.
 */
export function collapseSeedPrefix(rows: readonly VersionRow[]): VersionRow[] {
  if (rows.length < 2) {
    return rows.map((r, i) => (i === rows.length - 1 ? { ...r, isSeed: true } : r));
  }
  const first = rows[0]!;
  let end = 0; // inclusive end of the seed run
  while (
    end + 1 < rows.length &&
    rows[end + 1]!.peer === first.peer &&
    rows[end + 1]!.atMs === first.atMs
  ) {
    end++;
  }
  return [{ ...rows[end]!, isSeed: true }, ...rows.slice(end + 1)];
}

/** Group rows by idle gap. Untimed rows extend the current group (or
 *  form a leading one), so pre-tracking history stays reachable. */
export function groupVersionRows(
  rows: readonly VersionRow[],
  gapMs: number = HISTORY_GROUP_GAP_MS,
): VersionGroup[] {
  const groups: VersionGroup[] = [];
  let cur: VersionGroup | null = null;
  let lastTimed: number | null = null;
  for (const row of rows) {
    const fresh =
      cur === null || (row.atMs !== null && lastTimed !== null && row.atMs - lastTimed > gapMs);
    if (fresh) {
      cur = { rows: [], startMs: row.atMs, endMs: row.atMs, peers: [] };
      groups.push(cur);
    }
    cur!.rows.push(row);
    if (row.atMs !== null) {
      if (cur!.startMs === null) cur!.startMs = row.atMs;
      cur!.endMs = row.atMs;
      lastTimed = row.atMs;
    }
    if (!cur!.peers.includes(row.peer)) cur!.peers.push(row.peer);
  }
  return groups;
}

// ── Reconstruction ──────────────────────────────────────────────────

/** Materialize the document as of `frontier`, from a history file's
 *  snapshot. Always a scratch doc — the live session never checks out.
 *
 *  Deliberately does NOT use `checkout()`: Loro's checkout can spin
 *  unboundedly on large concurrent movable-list histories (observed
 *  live 2026-08-13 — 100% CPU, no return, on a real session's history;
 *  the same rows rebuild in seconds this way). Instead the update log
 *  is cut at the row's version (a frontier's causal closure) and
 *  imported into a fresh doc — the identical document state, and the
 *  scratch doc stays ATTACHED, so the binding reader's
 *  getOrCreateContainer writes (a cut landing mid-node leaves a map
 *  missing its children/attributes container) are ordinary edits
 *  rather than readonly-checkout violations. */
/** A reusable materializer over ONE imported source doc: the recover
 *  dialog materializes per preview click and again on "Open copy", and
 *  each call re-imported the whole snapshot (plus, on Open copy,
 *  re-decoded its base64) (2026-09-01 review, PH-A7). The per-version
 *  checkout itself is unchanged — and still never checkout()s. */
export function createVersionMaterializer(
  snapshot: Uint8Array,
): (frontier: VersionRow['frontier']) => PMNode {
  const source = new LoroDoc();
  source.import(snapshot);
  return (frontier) => materializeFrom(source, frontier);
}

export function materializeVersion(
  snapshot: Uint8Array,
  frontier: VersionRow['frontier'],
): PMNode {
  const source = new LoroDoc();
  source.import(snapshot);
  return materializeFrom(source, frontier);
}

function materializeFrom(source: LoroDoc, frontier: VersionRow['frontier']): PMNode {
  const vv = source.frontiersToVV(frontier);
  const prefix = source.exportJsonUpdates(undefined, vv);
  const ldoc = new LoroDoc();
  configTextStyle(ldoc);
  ldoc.importJsonUpdates(prefix);
  return createNodeFromLoroObj(schema, ldoc.getMap('doc') as never, new Map()) as PMNode;
}

export function snapshotFromEnvelope(envelope: HistoryEnvelope): Uint8Array {
  return base64ToBytes(envelope.snapshotB64);
}

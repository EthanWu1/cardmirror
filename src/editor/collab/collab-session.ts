/**
 * CollabSession — one collaboration session: a LoroDoc, the encrypted
 * room transport, and the sync discipline between them.
 *
 * Data flow:
 *   outbound  editor → LoroSyncPlugin → LoroDoc → (flush timer)
 *             export update-since-lastSent → encrypt → POST /updates
 *   inbound   SSE update frame (or catch-up GET) → decrypt →
 *             importLive → Loro events → LoroSyncPlugin → editor
 *
 * Version bookkeeping invariant: everything covered by `lastSentVersion`
 * has either been queued for send or arrived from remote. `applyRemote`
 * therefore SYNCHRONOUSLY exports any un-flushed local diff before
 * importing (export is cheap and synchronous; only the POST is async) —
 * otherwise the next flush would re-export freshly imported remote ops
 * and echo them back to the room (harmless — updates are idempotent —
 * but wasteful at travel-day scale).
 *
 * Delivery discipline (mirrors card sharing): the stream is push-first;
 * every (re)connect hello triggers a catch-up fetch from our own cursor,
 * and a low-frequency catch-up timer heals stream frames the server shed
 * under backpressure. A shed frame is at worst a temporarily missing
 * causal dependency — Loro queues ops whose deps are absent and applies
 * them when the catch-up supplies the rest.
 *
 * The seed state travels as the room's FIRST regular update (a Loro
 * snapshot blob is just importable data), so joining is uniformly
 * "fetch everything after 0". The snapshot ENDPOINT is only compaction:
 * the host periodically uploads an encrypted snapshot so the server can
 * truncate the log and joins stay fast on long sessions.
 */

import type { SharedDocMetadata } from '../../native/index.js';
import { installRemoteStepBuilder } from './remote-steps.js';
import { LoroDoc, VersionVector, decodeImportBlobMeta } from 'loro-crdt';
import type { Node as PMNode } from 'prosemirror-model';
import { Plugin } from 'prosemirror-state';
import { EditorState } from 'prosemirror-state';
import { isSyncOrigin } from '../sync-origin.js';
import { roleCanEdit, type SessionRole } from './session-role.js';
import { LoroSyncPlugin, updateLoroToPmState, loroSyncPluginKey, loroUndoPluginKey } from 'loro-prosemirror';
import { appVersion } from '../install-info.js';
import { compareAppVersions, MOVABLE_ROOMS_MIN_VERSION } from '../relay-protocol.js';
import { schema } from '../../schema/index.js';

/** Browsers cap the bytes a page may have in flight on keepalive requests
 *  (Chromium: 64 KB); the unload path only sends blobs under this. */
const UNLOAD_KEEPALIVE_MAX_BYTES = 60_000;
/** The longest-lived first-opener claim a client will follow into another
 *  machine's room (the relay's own TTL is the same 2 minutes). */
export const CLAIM_JOIN_WINDOW_MS = 120_000;
import {
  bytesToBase64,
  decryptBlob,
  encryptBlob,
  encodeShareCode,
  generateRoomKeyBytes,
  importRoomKey,
  unwrapClaimedKey,
  wrapClaimedKey,
  type DocClaim,
} from './collab-crypto.js';
import {
  RoomsClient,
  RoomsError,
  RoomStream,
  type RoomUpdate,
  type StreamStats,
  type TransportStats,
} from './room-client.js';
import { seedLoroDoc } from './collab-seed.js';

type SyncDoc = Parameters<typeof LoroSyncPlugin>[0]['doc'];

declare global {
  /** loro-prosemirror patch: imports inside `fn` render as one editor transaction. */
  // eslint-disable-next-line no-var
  var __CM_HOLD_IMPORTS__: (<T>(doc: LoroDoc, fn: () => T) => T) | undefined;
}

/** Mirrors loro-prosemirror's configLoroTextStyle: PM `inclusive` is the
 *  local statement of Peritext expand behavior; the CRDT-level config
 *  makes CONCURRENT boundary insertions honor the same intent. Must be
 *  set before any ops are created on the doc. Exported so the history
 *  recovery path configures its scratch docs identically — a mismatch
 *  would change mark-expansion behavior on the recovered copy. */
/**
 * Seed format for NEW rooms: builds at/after MOVABLE_ROOMS_MIN_VERSION
 * seed movable-list children (the binding's per-room inheritance then
 * keeps every container in the room matching the root, whatever build
 * touches it later). Betas seed plain lists, so this line is dormant
 * until the version crosses the floor — ship-and-forget for v1.0.
 * Module-scope on purpose: the flag only matters at ROOT creation, and
 * a per-build constant can't race anything.
 */
globalThis.__CM_MOVABLE_LIST__ = compareAppVersions(appVersion, MOVABLE_ROOMS_MIN_VERSION) >= 0;

/** Outbound debounce: keystrokes inside this window coalesce into one wire
 *  update. Low enough that a partner sees typing as typing rather than as
 *  paragraphs landing at once; the coalescing still keeps a fast typist to a
 *  handful of posts a second. */
export const DEFAULT_COLLAB_FLUSH_MS = 120;

/** How often to poll for remote updates while the push stream is DOWN. The
 *  relay still serves REST in that state, so polling keeps the document
 *  syncing (a few seconds behind) instead of waiting for the slow
 *  belt-and-suspenders catch-up. */
export const DEGRADED_POLL_MS = 4_000;

/** How often to catch up while the push stream reports CONNECTED.
 *
 *  A stream can be "connected" and yet silently deliver nothing — a half-open
 *  socket (sleep, Wi-Fi handoff, NAT rebind, a proxy that dropped the
 *  upstream) looks alive to the client indefinitely. Catch-up used to run on
 *  `catchUpMs` (5 MINUTES) in that state, so a silently-dead stream meant the
 *  doc simply stopped receiving for minutes mid-round. A catch-up with
 *  nothing new is one cheap GET returning an empty page, so polling this
 *  often is affordable insurance. */
export const HEALTHY_POLL_MS = 5_000;

/** Granularity of the catch-up scheduler. Must DIVIDE both poll intervals
 *  above, not equal them: the scheduler fires on this period and each branch
 *  decides whether its own interval has elapsed. A tick equal to one interval
 *  beats against the other and silently stretches it — a 4s tick gating on a
 *  5s threshold could only pass every OTHER tick, measured at 8.06s to
 *  reconverge against a zombie relay. A bare timer callback that decides to
 *  do nothing costs nothing measurable; the flush timer already runs an order
 *  of magnitude more often. */
export const POLL_TICK_MS = 1_000;

export function configTextStyle(doc: LoroDoc): void {
  doc.configTextStyle(
    Object.fromEntries(
      Object.entries(schema.marks).map(([name, type]) => [
        name,
        { expand: type.spec.inclusive !== false ? ('after' as const) : ('none' as const) },
      ]),
    ),
  );
}

/** A room's top-level children container shape (see childrenFormat). */
function childrenFormatOf(loroDoc: LoroDoc): 'movable' | 'list' {
  try {
    const kids = loroDoc.getMap('doc').get('children');
    if (kids != null && (kids as { kind?: () => string }).kind?.() === 'MovableList') {
      return 'movable';
    }
  } catch {
    /* unseeded/odd shape → treat as the legacy format */
  }
  return 'list';
}

export interface CollabSessionCallbacks {
  /** Connection or queue state changed (drives the sync-status UI).
   *  `relayReachable`: the live stream is down but REST calls to the relay
   *  are succeeding, so edits still sync by polling — not offline. */
  onStatus?: (status: { connected: boolean; queuedUpdates: number; relayReachable: boolean }) => void;
  /** The relay rejected our credentials (401/403) MID-SESSION and kept
   *  rejecting them for `authGraceMs` — fired once per run of refusals so
   *  the UI can say so (otherwise the retry loop is indistinguishable from
   *  being offline). A refusal that heals inside the grace window (a token
   *  being renewed, a relay restarting) never fires it. Retrying continues
   *  at the backoff ceiling in case the entitlement returns. */
  onAuthRejected?: () => void;
  /** A relay request succeeded after onAuthRejected fired: the credential
   *  works again, so the UI can withdraw what it said. */
  onAuthRecovered?: () => void;
  /** A GUEST-PASS session's pass was refused by the relay (twice,
   *  portal-checked — see RoomStream.onAuthDead). Terminal cause
   *  notice: the pass is immutable and guests cannot re-mint, so the
   *  session is about to end (onEnded follows immediately). Lets the
   *  UI say WHY — "invite expired" — where onEnded's toast only says
   *  what. */
  onGuestAuthExpired?: () => void;
  /** The session ended (host ended it, or the room was GC'd). Terminal. */
  onEnded?: () => void;
  /** The room is at participant capacity. Terminal for this attempt.
   *  `viewPass` (2026-10-24+ relays) lets the UI offer "watch instead". */
  onFull?: (viewPass: string | null) => void;
  /** Spectator count in the room (hello + every change). */
  onWatchers?: (count: number) => void;
  /** An established session's reconnects keep 409ing (seat taken past
   *  the relay's reap window). Retrying continues; the UI should explain. */
  onCrowdedOut?: () => void;
  /** The relay has REFUSED the queue head `sendStuckAfter` times in a row
   *  over at least `sendStuckMinMs` (a poison entry, or a relay that keeps
   *  refusing while it answers everything else): fired once with the count
   *  when the threshold is crossed, and with 0 when a later send succeeds.
   *  Being offline is not "stuck" — network errors and timeouts never count,
   *  and neither does a short burst of 5xx from a relay restart. Retrying
   *  continues either way. */
  onSendStuck?: (consecutive: number) => void;
  /** Encrypted presence blob from a peer (cursor layer decodes). */
  onPresence?: (blob: Uint8Array) => void;
  /** A catch-up just imported a LARGE offline backlog (`count` update
   *  blobs) — the merge-visibility hook for "you were gone a while". */
  onBacklogMerged?: (count: number) => void;
}

export interface CollabSessionOptions {
  client: RoomsClient;
  roomId: string;
  key: CryptoKey;
  role: SessionRole;
  callbacks?: CollabSessionCallbacks;
  /** Outbound debounce; keystrokes within a window coalesce into one
   *  wire update. */
  flushMs?: number;
  /** Belt-and-suspenders catch-up cadence while streaming (heals shed
   *  push frames). */
  catchUpMs?: number;
  /** Minimum stream-blind duration before a merged catch-up backlog is
   *  worth announcing (onBacklogMerged). Injectable for tests. */
  backlogNoticeMinBlindMs?: number;
  /** Inbound micro-batch window: stream frames arriving within this
   *  window import as ONE batch → one ProseMirror transaction → one
   *  plugin-pipeline pass, instead of a full cycle per frame (perf
   *  study 2026-08-06: ~10 cycles/sec with five typists). Remote-edit
   *  display latency grows by at most this much. Injectable for tests. */
  receiveBatchMs?: number;
  inboundBatchBytes?: number;
  resyncSliceBytes?: number;
  sendStuckAfter?: number;
  /** Minimum duration of a run of refusals before onSendStuck (default 60s). */
  sendStuckMinMs?: number;
  /** How long credential refusals must persist before onAuthRejected
   *  (default 60s — longer than a token renewal or a relay restart). */
  authGraceMs?: number;
  /** See RoomStreamOptions.crowdedAfterMs. */
  crowdedAfterMs?: number;
  tailBucketRows?: number;
  tailMetasCap?: number;
  /** Stream backoff bounds, injectable for tests. */
  minBackoffMs?: number;
  resetAfterMs?: number;
  stallMs?: number;
  maxBackoffMs?: number;
  /** Host compaction cadence: upload an encrypted snapshot every N
   *  posted updates. */
  snapshotEvery?: number;
  /** ...but at most once per this many ms (default 2 min; tests pass 0).
   *  With the 120ms flush a POST is about one keystroke, so 50 posts were
   *  ~10s of typing — a full main-thread export + upload on the host, and
   *  a snapshot re-download on every participant, several times a minute. */
  snapshotMinIntervalMs?: number;
  /** Persistent `.cmir` document rooms are DURABLE: they outlive their
   *  participants, so missing-room responses during reconnect keep retrying
   *  instead of tearing the editor down. */
  durableRoom?: boolean;
  /** Self-echo watchdog deadline (see field docs); injectable for tests. */
  echoTimeoutMs?: number;
  /** Delay before the first room-history audit; injectable for tests. */
  auditDelayMs?: number;
  /** Blobs above this many bytes ship via the snapshot endpoint (8x the
   *  relay's per-update cap) instead of as updates; injectable for
   *  tests. Default sits under the relay's 5MB update cap. */
  updateByteLimit?: number;
}

/** Plugin state key so the lock can be found (tests, the shell's
 *  "is this doc view-only?" check). */
export const SPECTATOR_LOCK_META = 'collabSpectatorLock';

/** Reject every document-changing transaction except the binding's own
 *  (sync-origin). See CollabSession.plugins(). */
export function spectatorLockPlugin(): Plugin {
  return new Plugin({
    filterTransaction(tr) {
      if (!tr.docChanged) return true;
      // The shell's tagger stamps binding transactions sync-origin; the
      // binding's own metas are checked too so the lock holds in any view
      // (a pane without the tagger, a test harness) without blocking the
      // remote updates the spectator is there to see.
      return (
        isSyncOrigin(tr) ||
        tr.getMeta(loroSyncPluginKey) !== undefined ||
        tr.getMeta(loroUndoPluginKey) !== undefined
      );
    },
  });
}

function bytesEq(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export class CollabSession {
  readonly loroDoc: LoroDoc;
  readonly roomId: string;
  readonly role: SessionRole;
  readonly durableRoom: boolean;
  /** The room's SPECTATOR credential, when this peer holds one: hosts get
   *  it at create, joiners fetch it lazily (any room credential may), a
   *  spectator's own bearer IS one. Null until known / on old relays. */
  viewPass: string | null = null;

  private readonly client: RoomsClient;
  private readonly key: CryptoKey;
  private readonly callbacks: CollabSessionCallbacks;
  private readonly flushMs: number;
  private readonly catchUpMs: number;
  private readonly backlogNoticeMinBlindMs: number;
  private readonly receiveBatchMs: number;
  /** Decrypted stream frames awaiting the micro-batch drain. Safe to
   *  DROP at teardown: the fetch cursor never advanced past them (it
   *  advances only in catch-up), so the next catch-up re-fetches
   *  anything a dropped buffer held. */
  private inboundBuf: Uint8Array[] = [];
  private inboundTimer: ReturnType<typeof setTimeout> | null = null;
  /** When the live stream went down (null while it's up) and the
   *  duration of the last COMPLETED blind window — consumed by the
   *  next catch-up's backlog-notice decision, so one blind window can
   *  announce at most once. */
  private blindSince: number | null = null;
  private lastBlindMs = 0;
  private readonly snapshotEvery: number;
  private readonly snapshotMinIntervalMs: number;
  private readonly echoTimeoutMs: number;
  private readonly auditDelayMs: number;
  private readonly updateByteLimitBase: number;
  private updateByteLimitOverride: number | null = null;
  private get updateByteLimit(): number {
    return this.updateByteLimitOverride ?? this.updateByteLimitBase;
  }

  private stream: RoomStream | null = null;
  /** Room guest pass (web-collab Phase 3): minted at host-create when
   *  the relay's flip is on, carried in invite links, persisted with
   *  the session record so resume keeps the credential. Null when the
   *  feature is dormant or this peer joined with its own credentials. */
  guestPass: string | null = null;
  private lastSeq = 0;
  private lastSentVersion: ReturnType<LoroDoc['version']>;
  /** What the relay has CONFIRMED receiving (post succeeded), unlike
   *  lastSentVersion which advances at export-into-queue time. The
   *  persisted record stores THIS — a crash loses the in-memory queue,
   *  and resuming from export-time state would silently drop every
   *  queued-but-unposted update. */
  private ackedVersion: ReturnType<LoroDoc['version']>;
  private outQueue: {
    blob: Uint8Array;
    /** Doc version when this diff was exported (acked on post). */
    version: ReturnType<LoroDoc['version']>;
    /** Version the diff starts FROM — chunked re-exports need it, and
     *  intermediate chunks ack to it so a crash mid-sequence re-sends
     *  the whole span instead of losing the tail. */
    from: ReturnType<LoroDoc['version']>;
    /** The drain's encryption of `blob`, kept so a retry and — the point
     *  — the unload path can post it without waiting on WebCrypto. */
    encrypted?: Uint8Array;
    /** Produced by chunkQueueHead. A chunk is never re-split: a single
     *  op cannot be halved, and re-chunking one into itself spun the
     *  drain forever (synchronously — a 100% CPU wedge, 2026-11-01). */
    chunked?: boolean;
  }[] = [];
  private sending = false;
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private catchUpTimer: ReturnType<typeof setInterval> | null = null;
  /** When a catch-up last SUCCEEDED. */
  private lastCatchUpAt = 0;
  /** When the scheduler last STARTED a catch-up, success or not. Scheduling
   *  gates on the ATTEMPT: gating on success would retry at tick rate for as
   *  long as the relay keeps erroring. */
  private lastCatchUpTickAt = 0;
  /** Consecutive failed catch-ups. Backs off the degraded REST poll (and
   *  its presence poll) while REST fails too, and thins the failure log;
   *  reset by any success, a stream hello and a stream drop (a fresh
   *  outage starts at the fast cadence, not where an old streak left it). */
  private catchUpFailures = 0;
  private auditTimer: ReturnType<typeof setInterval> | null = null;
  private auditKickoff: ReturnType<typeof setTimeout> | null = null;
  private sendRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private connected = false;
  /** The relay answered our last REST call (post / catch-up) or stream
   *  hello — with the stream down, edits still flow by polling. */
  private relayReachable = false;
  private ended = false;
  private postedCount = 0;
  private catchUpRunning = false;
  /** Self-echo watchdog: the server pushes our own posted update back
   *  to our stream, so "posted seq N, stream never showed ≥ N" proves
   *  the stream is attached to a stale relay instance (a deploy's old
   *  process lingers unbound but keeps serving heartbeats to streams it
   *  still holds — posts go to the new instance, pushes fan out where
   *  nobody listens). Hard-restart reconnects to the live instance. */
  private awaitingEcho: { seq: number; at: number } | null = null;
  private maxStreamSeq = 0;
  /** Opaque per-session stream nonce: sent as ?sid= on the stream and
   *  ?from= on presence posts so the server skips echoing our own
   *  cursor frames back (pure egress savings — the cursor layer drops
   *  own-peer frames anyway). */
  /** Presence self-echo nonce, per SESSION and deliberately random. It is NOT
   *  a client identity: the relay uses it to skip echoing a presence frame
   *  back to its sender and to let this session's reconnects reclaim its own
   *  stream slot, so two sessions on one machine must not share it or each
   *  would suppress the other's presence and evict the other's stream. */
  private readonly streamSid: string = Math.random().toString(36).slice(2, 14);
  /** ROOM-HOLDINGS bookkeeping for the incremental history audit.
   *  The room's content is (verified snapshot) + (update rows above its
   *  coversThroughSeq). We fold version-vector maxima from every blob
   *  that passes through this client anyway — imports, our own posts,
   *  snapshots we download or upload — so the periodic audit compares
   *  locally instead of re-downloading the entire room every cycle
   *  (which was ~65% of all relay egress, 2026-07-24 audit).
   *  `tailMetas` holds per-row maxima ABOVE the verified snapshot; a
   *  compaction (covers advance) invalidates rows at-or-below the new
   *  covers, so they are pruned once the NEW snapshot's own meta is
   *  verified — never trusted transitively. */
  private roomSnapVv = new Map<string, number>();
  private verifiedSnapCovers = 0;
  private knownSnapCovers = 0;
  private tailMetas: Array<{ seq: number; vv: Array<[string, number]> }> = [];
  /** Bookkeeping overflow (huge unpruned tail) → the next audit falls
   *  back to the ground-truth full scan instead of trusting a capped
   *  accumulator. */
  private tailOverflow = false;
  /** True while imported ops sit in Loro's causal-dependency queue.
   *  COMPACTION MUST NOT RUN in this state: the snapshot would omit the
   *  pending ops while its coversThroughSeq truncates their stored
   *  blobs — destroying them from the room permanently (field bug: the
   *  joiner's edits stopped reaching the host FOREVER, surviving
   *  restarts, because a host compaction ate their causal ancestors).
   *  Cleared only when a full-resync import integrates cleanly. */
  private pendingImports = false;
  /** Ops parked for missing causal deps, per peer (counter spans). The
   *  boolean above is DERIVED from this map after every import: a span
   *  is dropped once the doc's version vector covers its end. The old
   *  bare boolean was only ever cleared inside the full-resync block,
   *  so the common heal (an ordinary catch-up fetching the deps) left
   *  it latched and the host never compacted again (2026-09-01
   *  review, SC1). */
  private pendingSpans = new Map<string, { start: number; end: number }>();

  /** Import relay frames into the LIVE doc one at a time, never via
   *  `importBatch`: Loro reattaches a batch with a checkout, and the checkout
   *  clears the session UndoManager (the next local edit misses the stack too).
   *  A burst of partner frames used to wipe Ctrl+Z (field report 2026-10-24).
   *  A multi-frame burst still renders as ONE editor transaction under the
   *  binding's hold (`__CM_HOLD_IMPORTS__`, loro-prosemirror patch). Returns
   *  whether these frames left ops waiting on missing deps. */
  private importLive(blobs: Uint8Array[]): boolean {
    const parkedPeers = new Set<string>();
    const importEach = (): void => {
      for (const blob of blobs) {
        const status = this.loroDoc.import(blob);
        this.notePending(status);
        for (const peer of status.pending?.keys() ?? []) parkedPeers.add(peer);
      }
    };
    const hold = globalThis.__CM_HOLD_IMPORTS__;
    if (blobs.length > 1 && hold) hold(this.loroDoc, importEach);
    else importEach();
    // notePending already dropped the spans a later frame resolved.
    return [...parkedPeers].some((peer) => this.pendingSpans.has(peer));
  }

  /** Fold one import's status into the parked-span ledger and re-derive
   *  pendingImports. Call after EVERY live import. */
  private notePending(status: { pending: Map<string, { start: number; end: number }> | null }): void {
    if (status.pending) {
      for (const [peer, span] of status.pending) {
        const cur = this.pendingSpans.get(peer);
        this.pendingSpans.set(
          peer,
          cur ? { start: Math.min(cur.start, span.start), end: Math.max(cur.end, span.end) } : { ...span },
        );
      }
    }
    if (this.pendingSpans.size > 0) {
      const vv = this.loroDoc.version();
      for (const [peer, span] of this.pendingSpans) {
        const have = vv.get(peer as `${number}`) ?? 0;
        if (have >= span.end) this.pendingSpans.delete(peer);
      }
    }
    this.pendingImports = this.pendingSpans.size > 0;
  }

  private constructor(opts: CollabSessionOptions & { loroDoc: LoroDoc }) {
    this.loroDoc = opts.loroDoc;
    this.roomId = opts.roomId;
    this.role = opts.role;
    this.durableRoom = opts.durableRoom === true;
    this.client = opts.client;
    this.key = opts.key;
    this.callbacks = opts.callbacks ?? {};
    this.flushMs = opts.flushMs ?? DEFAULT_COLLAB_FLUSH_MS;
    this.catchUpMs = opts.catchUpMs ?? 300_000;
    this.backlogNoticeMinBlindMs = opts.backlogNoticeMinBlindMs ?? 60_000;
    this.receiveBatchMs = opts.receiveBatchMs ?? 120;
    this.snapshotEvery = opts.snapshotEvery ?? 50;
    this.snapshotMinIntervalMs = opts.snapshotMinIntervalMs ?? 120_000;
    this.echoTimeoutMs = opts.echoTimeoutMs ?? 8000;
    this.auditDelayMs = opts.auditDelayMs ?? 15_000;
    this.inboundBatchBytes = opts.inboundBatchBytes ?? 8 * 1024 * 1024;
    this.resyncSliceBytes = opts.resyncSliceBytes ?? 8 * 1024 * 1024;
    this.sendStuckAfter = opts.sendStuckAfter ?? 6;
    this.sendStuckMinMs = opts.sendStuckMinMs ?? 60_000;
    this.authGraceMs = opts.authGraceMs ?? 60_000;
    this.tailBucketRows = opts.tailBucketRows ?? 64;
    this.tailMetasCap = opts.tailMetasCap ?? CollabSession.TAIL_METAS_CAP;
    this.updateByteLimitBase = opts.updateByteLimit ?? 4_500_000;
    this.lastSentVersion = this.loroDoc.version();
    this.ackedVersion = this.lastSentVersion;
    this.streamOpts = {
      minBackoffMs: opts.minBackoffMs,
      maxBackoffMs: opts.maxBackoffMs,
      resetAfterMs: opts.resetAfterMs,
      stallMs: opts.stallMs,
      crowdedAfterMs: opts.crowdedAfterMs,
    };
  }

  private streamOpts: {
    minBackoffMs?: number;
    maxBackoffMs?: number;
    resetAfterMs?: number;
    stallMs?: number;
    crowdedAfterMs?: number;
  };

  /** Start a session on the current document. Uploads the seed state as
   *  update #1 and returns the share code alongside the session. */
  /** Host a PERSISTENT shared document: a durable room plus the pointer that
   *  gets written into the `.cmir`, so the file can rejoin the room later from
   *  any machine that can read it. */
  static async hostPersistent(opts: Parameters<typeof CollabSession.host>[0]): Promise<{
    session: CollabSession;
    shareCode: string;
    guestPass: string | null;
    sharedDoc: SharedDocMetadata;
  }> {
    const r = await this.claimOrHostPersistent(opts);
    if ('claimedElsewhere' in r) {
      // Unreachable without a claim (only a claimed create answers this way).
      throw new RoomsError(0, 'unexpected claimed document');
    }
    return r;
  }

  /** hostPersistent with a first-opener claim (see deriveDocClaim): when
   *  another machine already claimed this same file, nothing is hosted and
   *  the answer is that room's pointer, to JOIN instead. Without `claim`,
   *  or against a relay that predates claims, this is hostPersistent. */
  static async claimOrHostPersistent(
    opts: Parameters<typeof CollabSession.host>[0] & { claim?: DocClaim },
  ): Promise<
    | { session: CollabSession; shareCode: string; guestPass: string | null; sharedDoc: SharedDocMetadata }
    | { claimedElsewhere: SharedDocMetadata }
  > {
    let docId = '';
    let claimed: SharedDocMetadata | null = null;
    const hosted = await this.hostWithRoom({ ...opts, durableRoom: true }, async (keyBytes, floor) => {
      const claim = opts.claim
        ? { claim: opts.claim.claimId, wrappedKey: await wrapClaimedKey(opts.claim, keyBytes, floor) }
        : undefined;
      let doc: Awaited<ReturnType<RoomsClient['createPersistentDoc']>>;
      try {
        doc = await opts.client.createPersistentDoc(claim);
      } catch (err) {
        // The claim is an optimization, never a gate: a relay refusing it
        // (rate limit, a body it can't read) must not fail the open.
        if (!claim || !(err instanceof RoomsError) || (err.status !== 429 && err.status !== 400)) throw err;
        doc = await opts.client.createPersistentDoc();
      }
      if (
        doc.claimedWrappedKey !== undefined &&
        (doc.claimAgeMs === undefined || doc.claimAgeMs < 0 || doc.claimAgeMs > CLAIM_JOIN_WINDOW_MS)
      ) {
        // A claim only bridges two opens of the same file at the same
        // moment; an old one is never followed (whoever holds it may simply
        // hold a copy of the file). Host normally instead.
        doc = await opts.client.createPersistentDoc();
      }
      docId = doc.docId;
      if (doc.claimedWrappedKey !== undefined && opts.claim) {
        const theirs = await unwrapClaimedKey(opts.claim, doc.claimedWrappedKey);
        claimed = {
          docId: doc.docId,
          roomId: doc.roomId,
          shareCode: encodeShareCode(doc.roomId, theirs.keyBytes, theirs.floor),
          createdAt: new Date().toISOString(),
        };
        return null;
      }
      return { roomId: doc.roomId, guestPass: null, viewPass: null };
    });
    if (!hosted) {
      if (!claimed) throw new RoomsError(0, 'claimed document without a pointer');
      return { claimedElsewhere: claimed };
    }
    return {
      ...hosted,
      sharedDoc: {
        docId,
        roomId: hosted.session.roomId,
        shareCode: hosted.shareCode,
        createdAt: new Date().toISOString(),
      },
    };
  }

  static async host(opts: {
    pmDoc: PMNode;
    client: RoomsClient;
    callbacks?: CollabSessionCallbacks;
    flushMs?: number;
    catchUpMs?: number;
    auditDelayMs?: number;
    backlogNoticeMinBlindMs?: number;
    receiveBatchMs?: number;
    inboundBatchBytes?: number;
    resyncSliceBytes?: number;
    sendStuckAfter?: number;
    sendStuckMinMs?: number;
    authGraceMs?: number;
    crowdedAfterMs?: number;
    tailBucketRows?: number;
    tailMetasCap?: number;
    minBackoffMs?: number;
    resetAfterMs?: number;
    stallMs?: number;
    maxBackoffMs?: number;
    snapshotEvery?: number;
    snapshotMinIntervalMs?: number;
    updateByteLimit?: number;
  }): Promise<{ session: CollabSession; shareCode: string; guestPass: string | null }> {
    const hosted = await CollabSession.hostWithRoom(opts, () => opts.client.createRoom());
    if (!hosted) throw new RoomsError(0, 'room creation returned nothing');
    return hosted;
  }

  /** Shared body of `host` and `hostPersistent`: everything except HOW the
   *  room is created (a temporary session room vs a durable document room).
   *  `createRoom` gets the new room key and share-code floor (a first-opener
   *  claim seals them for the relay to hand to a later opener) and may answer
   *  null — the room exists elsewhere already; nothing is hosted. */
  private static async hostWithRoom(
    opts: Parameters<typeof CollabSession.host>[0] & { durableRoom?: boolean },
    createRoom: (
      keyBytes: Uint8Array,
      floor: string | undefined,
    ) => Promise<{ roomId: string; guestPass: string | null; viewPass?: string | null } | null>,
  ): Promise<{ session: CollabSession; shareCode: string; guestPass: string | null } | null> {
    const keyBytes = generateRoomKeyBytes();
    const key = await importRoomKey(keyBytes);

    const loroDoc = new LoroDoc();
    configTextStyle(loroDoc);
    // Seeding is the expensive half of starting a session on an already-open
    // document and its cost is super-linear: measured on a synthetic debate
    // file, 2000 cards 0.5s / 4000 1.6s / 8000 5.7s, while parsing the same
    // .cmir stays linear (99ms at 8000) and importing the resulting snapshot
    // costs ~49ms. Run inline it froze the editor for seconds on a big master
    // file — indistinguishable from a crash. `seedLoroDoc` moves it to a
    // worker for documents big enough to be worth the hop, caches the result
    // by content digest, and imports the snapshot here. Small docs and
    // worker-less runtimes seed inline, identically.
    // Seeded BEFORE the room exists: the share-code floor depends on the
    // seed's format, and a claimed create must carry it.
    await seedLoroDoc(loroDoc, opts.pmDoc);
    // Movable rooms mint a v2 share code carrying the compatibility
    // floor — its FORMAT is what fences pre-1.0 builds out of the
    // join-by-code path (see encodeShareCode). List rooms stay v1 so
    // old builds can keep joining them.
    const floor = childrenFormatOf(loroDoc) === 'movable' ? MOVABLE_ROOMS_MIN_VERSION : undefined;
    const created = await createRoom(keyBytes, floor);
    if (!created) return null;
    const { roomId, guestPass, viewPass } = created;

    const session = new CollabSession({ ...opts, roomId, key, role: 'host', loroDoc });
    const seed = loroDoc.export({ mode: 'snapshot' });
    let seq: number;
    if (seed.length > session.updateByteLimit) {
      // Large document: the seed exceeds the relay's per-update cap
      // (413 in the field on big master files). Ship it as cap-sized
      // update chunks — ordinary log entries that joins and live peers
      // consume through the normal paths.
      const emptyVersion = new LoroDoc().version();
      const chunks = session.exportChunks(emptyVersion);
      seq = 0;
      for (const chunk of chunks) {
        seq = await opts.client.postUpdate(roomId, await encryptBlob(key, chunk));
      }
    } else {
      seq = await opts.client.postUpdate(roomId, await encryptBlob(key, seed));
    }
    session.lastSeq = seq;
    session.lastSentVersion = loroDoc.version();
    session.ackedVersion = session.lastSentVersion; // seed delivery succeeded
    session.guestPass = guestPass;
    session.viewPass = viewPass ?? null;
    return { session, shareCode: encodeShareCode(roomId, keyBytes, floor), guestPass };
  }

  /** Join an existing session; resolves once the backlog (seed + tail)
   *  is imported, so the caller mounts views against a populated doc. */
  static async join(opts: {
    roomId: string;
    keyBytes: Uint8Array;
    /** 'spectator' joins view-only (the client MUST authenticate with a
     *  view pass for the relay side to hold). Default 'participant'. */
    role?: 'participant' | 'spectator';
    client: RoomsClient;
    callbacks?: CollabSessionCallbacks;
    flushMs?: number;
    catchUpMs?: number;
    auditDelayMs?: number;
    backlogNoticeMinBlindMs?: number;
    receiveBatchMs?: number;
    inboundBatchBytes?: number;
    resyncSliceBytes?: number;
    sendStuckAfter?: number;
    sendStuckMinMs?: number;
    authGraceMs?: number;
    crowdedAfterMs?: number;
    tailBucketRows?: number;
    tailMetasCap?: number;
    minBackoffMs?: number;
    resetAfterMs?: number;
    stallMs?: number;
    maxBackoffMs?: number;
    updateByteLimit?: number;
    /** Persistent document rooms are durable; see the constructor option. */
    durableRoom?: boolean;
  }): Promise<CollabSession> {
    const key = await importRoomKey(opts.keyBytes);
    const loroDoc = new LoroDoc();
    configTextStyle(loroDoc);
    const session = new CollabSession({
      ...opts,
      key,
      role: opts.role ?? 'participant',
      loroDoc,
    });
    // Strict initial sync: steady-state catchUp() swallows network
    // errors by design (resilience), but a join that can't reach the
    // relay must FAIL — otherwise the caller mounts an empty doc and
    // the invite-prefetch offline fallback never gets a chance.
    //
    // ...after a few jittered retries for the TRANSIENT shapes (a relay
    // deploy's 502/503, one refused connection): the steady-state stream
    // backs off and retries, but the join had no equivalent, so a
    // short blip either failed the join outright or silently chose a
    // stale prefetched seed (2026-09-01 review). Three retries at
    // base×(1,2,4) — ~7s at the production base, long enough to ride
    // out a deploy switchover. 4xx stays terminal.
    const base = opts.minBackoffMs ?? 1000;
    for (let attempt = 0; ; attempt++) {
      try {
        await session.catchUp(false, true);
        break;
      } catch (err) {
        const transient = err instanceof RoomsError && (err.status === 0 || err.status >= 500);
        if (!transient || attempt >= 3) throw err;
        const delay = base * 2 ** attempt * (0.7 + Math.random() * 0.6);
        await new Promise((r) => setTimeout(r, delay));
      }
    }
    return session;
  }

  /** Rebuild a session from persisted state (M3): the CRDT snapshot +
   *  increments carry this peer's full history — including edits that
   *  never reached the relay before the app died — so the first flush
   *  after start() sends exactly the unsent diff (sentVersion marks
   *  what the room already has), and catch-up resumes from lastSeq.
   *  No network happens here; start() drives reconnection. */
  static async resume(opts: {
    roomId: string;
    keyBytes: Uint8Array;
    role: SessionRole;
    snapshot: Uint8Array;
    increments: Uint8Array[];
    lastSeq: number;
    /** What the relay has seen from this peer. Omit when EVERYTHING
     *  imported came from the room (invite-prefetch offline join) —
     *  the post-import version is then exactly the room's view. */
    sentVersion?: Uint8Array;
    client: RoomsClient;
    callbacks?: CollabSessionCallbacks;
    flushMs?: number;
    catchUpMs?: number;
    auditDelayMs?: number;
    backlogNoticeMinBlindMs?: number;
    receiveBatchMs?: number;
    inboundBatchBytes?: number;
    resyncSliceBytes?: number;
    sendStuckAfter?: number;
    sendStuckMinMs?: number;
    authGraceMs?: number;
    crowdedAfterMs?: number;
    tailBucketRows?: number;
    tailMetasCap?: number;
    minBackoffMs?: number;
    resetAfterMs?: number;
    stallMs?: number;
    maxBackoffMs?: number;
    snapshotEvery?: number;
    snapshotMinIntervalMs?: number;
    /** Persistent document rooms are durable; see the constructor option. */
    durableRoom?: boolean;
  }): Promise<CollabSession> {
    const key = await importRoomKey(opts.keyBytes);
    const loroDoc = new LoroDoc();
    configTextStyle(loroDoc);
    loroDoc.importBatch([opts.snapshot, ...opts.increments]);
    const session = new CollabSession({ ...opts, key, loroDoc });
    session.lastSeq = opts.lastSeq;
    session.lastSentVersion = opts.sentVersion
      ? VersionVector.decode(opts.sentVersion)
      : loroDoc.version();
    session.ackedVersion = session.lastSentVersion;
    return session;
  }

  /** Cursor + sent-version metadata for the persistence layer — cheap,
   *  called every persist tick. The snapshot export is separate
   *  (exportSnapshot) so steady-state ticks never pay for it. */
  persistMeta(): { lastSeq: number; sentVersion: Uint8Array } {
    return { lastSeq: this.lastSeq, sentVersion: this.ackedVersion.encode() };
  }

  /** Full CRDT export — the persistence layer's compaction base. */
  /** The room's children-container format — decides the invite floor
   *  (movable rooms exclude builds that cannot read them). */
  childrenFormat(): 'movable' | 'list' {
    return childrenFormatOf(this.loroDoc);
  }

  /** Full snapshot export, memoized on the doc version for a few
   *  seconds: collab-persist (every 40th increment) and collab-history
   *  (every 20-60s) each exported their own byte-identical snapshot —
   *  a synchronous wasm call measured at 0.3-0.8s on a 20 MB master —
   *  and paid it twice whenever their ticks coincided (2026-09-01
   *  review, SC7/A14). The TTL bounds the extra doc-sized buffer. */
  exportSnapshot(): Uint8Array {
    this.loroDoc.commit();
    const version = this.loroDoc.version().encode();
    const memo = this.snapshotMemo;
    if (memo && Date.now() - memo.at < 10_000 && bytesEq(memo.version, version)) return memo.bytes;
    const bytes = this.loroDoc.export({ mode: 'snapshot' });
    this.snapshotMemo = { version, bytes, at: Date.now() };
    return bytes;
  }

  private snapshotMemo: { version: Uint8Array; bytes: Uint8Array; at: number } | null = null;

  /** Incremental export since `from` (VersionVector.encode() bytes) —
   *  the persistence layer's cheap steady-state write. */
  exportSince(from: Uint8Array): { bytes: Uint8Array; version: Uint8Array } {
    this.loroDoc.commit();
    return {
      bytes: this.loroDoc.export({ mode: 'update', from: VersionVector.decode(from) }),
      version: this.loroDoc.version().encode(),
    };
  }

  /** Current doc version, encoded — persistence uses it to detect
   *  "anything new since the last write?" cheaply. */
  encodedVersion(): Uint8Array {
    this.loroDoc.commit();
    return this.loroDoc.version().encode();
  }

  /** The ProseMirror plugins that bind an EditorView to this session.
   *  Fresh instances per view; the LoroDoc is the shared state. */
  plugins(): Plugin[] {
    // Partner edits render as exact steps (see remote-steps.ts).
    installRemoteStepBuilder();
    const sync = LoroSyncPlugin({ doc: this.loroDoc as SyncDoc });
    // A spectator's editor admits ONLY the binding's own transactions
    // (tagged sync-origin by the shell's tagger): typing, paste, drag,
    // comments, markers, undo — every local document change is refused
    // here, before the CRDT ever sees it, so nothing is queued and the
    // relay's write refusal is a backstop rather than the gate. Selection
    // and meta-only transactions pass (caret, read mode, decorations).
    if (this.readOnly) return [sync, spectatorLockPlugin()];
    return [sync];
  }

  /** True for a spectator: no local edits, no outbound writes. */
  get readOnly(): boolean {
    return !roleCanEdit(this.role);
  }

  /** The room's view pass, fetching it once from the relay when this
   *  peer doesn't hold one yet (any room credential may mint it). Null
   *  on relays without spectators or when the guest-pass feature is off. */
  async ensureViewPass(): Promise<string | null> {
    if (this.viewPass || this.ended) return this.viewPass;
    const p = await this.client.fetchViewPass(this.roomId);
    if (p && !this.viewPass) this.viewPass = p;
    return this.viewPass;
  }

  start(): void {
    this.stopping = false;
    // Flush on tab-hide: persist and history both hook it, the outbound
    // path did not — the unsent window on a lid-close was the whole
    // flush tick (2026-09-01 review, SC15).
    if (this.offVisibility === null && typeof document !== 'undefined') {
      const onVis = (): void => {
        if (document.visibilityState === 'hidden') this.flush();
      };
      document.addEventListener('visibilitychange', onVis);
      this.offVisibility = () => document.removeEventListener('visibilitychange', onVis);
    }
    if (this.ended || this.stream) return;
    this.stream = new RoomStream({
      baseUrl: this.client.opts.baseUrl,
      token: this.client.opts.token,
      routingCode: this.client.opts.routingCode,
      credentials: this.client.opts.credentials,
      fetchImpl: this.client.opts.fetchImpl,
      roomId: this.roomId,
      sid: this.streamSid,
      retryMissingRoom: this.durableRoom,
      retryFullRoom: this.durableRoom,
      minBackoffMs: this.streamOpts.minBackoffMs,
      maxBackoffMs: this.streamOpts.maxBackoffMs,
      resetAfterMs: this.streamOpts.resetAfterMs,
      stallMs: this.streamOpts.stallMs,
      crowdedAfterMs: this.streamOpts.crowdedAfterMs,
      callbacks: {
        onHello: () => {
          this.connected = true;
          this.authDead = false;
          this.noteAuthOk();
          this.catchUpFailures = 0;
          this.relayReachable = true;
          // Close the blind window; the hello catch-up (below) consumes
          // its duration for the backlog-notice decision.
          if (this.blindSince !== null) {
            this.lastBlindMs = Date.now() - this.blindSince;
            this.blindSince = null;
          }
          this.emitStatus();
          void this.catchUp();
          void this.drainQueue();
          // Partners who expired from the presence store while the stream
          // was dead would otherwise reappear only on their next 15s
          // keepalive; the relay's recent-presence tail has them now.
          void this.pollPresence();
        },
        onUpdate: (u) => {
          if (u.seq > this.maxStreamSeq) this.maxStreamSeq = u.seq;
          if (this.awaitingEcho && u.seq >= this.awaitingEcho.seq) this.awaitingEcho = null;
          void this.applyRemote(u);
        },
        onPresence: (blob) => {
          void (async () => {
            try {
              this.callbacks.onPresence?.(await decryptBlob(this.key, blob));
            } catch {
              /* wrong-key or corrupt presence frame — drop */
            }
          })();
        },
        onEnded: () => this.handleEnded(),
        onAuthDead: () => this.handleAuthDead(),
        onFull: (viewPass) => {
          this.callbacks.onFull?.(viewPass);
        },
        onWatchers: (n) => {
          this.callbacks.onWatchers?.(n);
        },
        onCrowdedOut: () => {
          this.callbacks.onCrowdedOut?.();
        },
        onDown: () => {
          this.connected = false;
          this.catchUpFailures = 0;
          // Unknown until the next REST call answers (degraded polling
          // runs within seconds) — never claim "syncing" on a dead network.
          this.relayReachable = false;
          if (this.blindSince === null) this.blindSince = Date.now();
          this.awaitingEcho = null;
          this.emitStatus();
        },
      },
    });
    this.stream.start();
    this.flushTimer = setInterval(() => {
      this.flush();
      this.checkEcho();
    }, this.flushMs);
    // Adaptive catch-up. With live push working this is only a
    // belt-and-suspenders heal; with the stream DOWN — most importantly when
    // the room's stream slots are exhausted and it answers 409 forever — REST
    // still works, so poll fast and keep the document syncing both ways.
    this.lastCatchUpTickAt = Date.now();
    const tick = Math.max(250, Math.min(this.catchUpMs, POLL_TICK_MS));
    this.catchUpTimer = setInterval(() => {
      const since = Date.now() - this.lastCatchUpTickAt;
      if (this.stream?.connected) {
        // Connected is NOT proof of delivery (see HEALTHY_POLL_MS).
        if (since >= Math.min(this.catchUpMs, HEALTHY_POLL_MS)) {
          this.lastCatchUpTickAt = Date.now();
          void this.catchUp();
        }
        return;
      }
      // REST failing as well (offline, relay down or shedding 503s, a dead
      // credential): back off 8s, 16s, 32s, 60s instead of three requests
      // every 4s all night. While REST works — the stream-slots-exhausted
      // case this poll exists for — failures stay 0 and the cadence is 4s.
      const degradedBase = Math.min(this.catchUpMs, DEGRADED_POLL_MS);
      const degradedMs = Math.min(60_000, degradedBase * 2 ** Math.min(this.catchUpFailures, 4));
      if (since < degradedMs) return;
      this.lastCatchUpTickAt = Date.now();
      void this.catchUp();
      // A pending send retry drains the queue itself, on the send path's
      // own backoff (including the 30s cooldown after a 401/403).
      if (this.sendRetryTimer === null) void this.drainQueue();
      // Presence is push-only over the stream, so without this a stream-less
      // peer syncs edits but never sees anyone's avatar.
      if (this.catchUpFailures === 0) void this.pollPresence();
    }, tick);
    // Every audit runs BEHIND a catch-up so its probe starts from a
    // current cursor: with its own unaligned timer the "~100B probe"
    // fetched and decrypted every row since a cursor that was ~2.5
    // minutes stale on average (2026-09-01 review, T7). The extra tail
    // fetch is the cheap half; the decrypts it avoids are the expensive
    // half.
    const audit = (): void => void this.catchUp().then(() => this.auditRoomHistory());
    this.auditKickoff = setTimeout(audit, this.auditDelayMs);
    this.auditTimer = setInterval(audit, 30 * 60_000);
  }

  /** Leave the session (participant) or just stop syncing: final flush
   *  attempt, then tear down timers and the stream. */
  async stop(): Promise<void> {
    // Land anything the micro-batch window still holds before the
    // final flush/drain, so stop() is as current as per-frame import
    // was. (Dropping would also be safe — the cursor never advanced
    // past buffered frames — but landing them is free here.)
    if (this.inboundTimer) {
      clearTimeout(this.inboundTimer);
      this.inboundTimer = null;
    }
    this.drainInbound();
    // A REAL final drain: await the send already in flight (bounded by
    // its request deadline) rather than returning past it, and stop the
    // failure path from re-arming a retry timer after we clear it
    // (2026-09-01 review, SC10). What can't be sent stays in the queue
    // — the persisted record captures it for resume.
    this.stopping = true;
    this.flush();
    await this.drainQueue().catch(() => {});
    if (this.flushTimer) clearInterval(this.flushTimer);
    if (this.catchUpTimer) clearInterval(this.catchUpTimer);
    if (this.auditTimer) clearInterval(this.auditTimer);
    if (this.auditKickoff) clearTimeout(this.auditKickoff);
    if (this.sendRetryTimer) clearTimeout(this.sendRetryTimer);
    this.flushTimer = this.catchUpTimer = this.auditTimer = null;
    this.auditKickoff = null;
    this.sendRetryTimer = null;
    this.stream?.stop();
    this.stream = null;
    this.connected = false;
    this.offVisibility?.();
    this.offVisibility = null;
  }

  /** End the session for everyone (host action): tombstones the room. */
  async end(): Promise<void> {
    await this.stop();
    try {
      await this.client.deleteRoom(this.roomId);
    } catch {
      /* already gone */
    }
    this.handleEnded();
  }

  /** Synchronously drop the relay stream and timers for window teardown.
   *
   *  `stop()` awaits a flush/drain first, and an unload handler never gets to
   *  run its continuation — so the SSE connection was left for the OS to reap
   *  and the relay kept counting it against the room's participant cap. After
   *  enough quits (or crashes) a room answers 409 "full" to its own owner
   *  forever, which is what leaves shared files stuck on "reconnecting".
   *  Persistence has its own pagehide flush, so this only has to free the
   *  socket. */
  releaseForUnload(): void {
    if (this.inboundTimer) {
      clearTimeout(this.inboundTimer);
      this.inboundTimer = null;
    }
    if (this.flushTimer) clearInterval(this.flushTimer);
    if (this.catchUpTimer) clearInterval(this.catchUpTimer);
    if (this.auditTimer) clearInterval(this.auditTimer);
    if (this.auditKickoff) clearTimeout(this.auditKickoff);
    if (this.sendRetryTimer) clearTimeout(this.sendRetryTimer);
    this.flushTimer = this.catchUpTimer = this.auditTimer = null;
    this.auditKickoff = null;
    this.sendRetryTimer = null;
    this.stream?.stop();
    this.stream = null;
    this.connected = false;
  }

  /** Cheap liveness check for focus/visibility events. Unlike restart(), a
   *  healthy stream and an in-flight handshake are left alone (see
   *  RoomStream.restartIfStale); a stale or backed-off stream reconnects. While
   *  the stream is down, a catch-up and queue drain run right away so edits
   *  made while backgrounded flow immediately rather than on the next tick. */
  ensureLive(): void {
    if (!this.stream) return;
    this.stream.restartIfStale();
    if (this.stream.connected) return;
    void this.catchUp();
    void this.drainQueue();
  }

  /** Wake-from-sleep hook. */
  restart(): void {
    this.stream?.restart();
  }

  /** How long the "connected" stream has been byte-silent (0 when it is not
   *  connected) — see RoomStream.silentMs. */
  streamSilentMs(): number {
    return this.stream?.silentMs ?? 0;
  }

  /** Tab-return hook: a reconnect only if the stream is actually stale
   *  (see RoomStream.restartIfStale). */
  restartIfStale(): void {
    this.stream?.restartIfStale();
  }

  /** The page is going away (web tab close or reload; a desktop reload).
   *  The handler cannot wait — WebCrypto is asynchronous — so only a blob
   *  the drain has ALREADY encrypted can go out, as a keepalive request the
   *  browser finishes after the page is gone. The newest edits are queued
   *  so the drain encrypts them if it gets a turn (with keepalive, since
   *  the document is hidden by now); whatever stays unsent rides the
   *  persist record to the next resume. Re-posting is idempotent for the
   *  CRDT, so a duplicate row costs nothing. */
  flushForUnload(): void {
    if (this.ended || this.readOnly) return;
    this.flush();
    const head = this.outQueue[0];
    if (head?.encrypted && head.encrypted.length <= UNLOAD_KEEPALIVE_MAX_BYTES) {
      void this.client.postUpdate(this.roomId, head.encrypted, { keepalive: true }).catch(() => {});
    }
  }

  get queuedUpdates(): number {
    return this.outQueue.length;
  }

  /** Introspection for diagnostics and the sync-status UI. The
   *  transport/stream counters and failure tallies exist so a field
   *  report of "it says synced but nothing moves" leaves evidence —
   *  every failure path here used to be a silent catch (2026-09-01
   *  review). */
  debugState(): {
    connected: boolean;
    streamRunning: boolean;
    streamConnected: boolean;
    queued: number;
    sending: boolean;
    lastSeq: number;
    awaitingEchoSeq: number | null;
    pendingImports: boolean;
    tailOverflow: boolean;
    ended: boolean;
    consecutiveSendFailures: number;
    consecutiveSnapshotFailures: number;
    lastCatchUpError: string | null;
    catchUpRowsSkipped: number;
    inboundDrains: number;
    resyncSlices: number;
    tailBuckets: number;
    transport: TransportStats;
    stream: StreamStats | null;
  } {
    return {
      connected: this.connected,
      streamRunning: this.stream?.running ?? false,
      streamConnected: this.stream?.connected ?? false,
      queued: this.outQueue.length,
      sending: this.sending,
      lastSeq: this.lastSeq,
      awaitingEchoSeq: this.awaitingEcho?.seq ?? null,
      pendingImports: this.pendingImports,
      tailOverflow: this.tailOverflow,
      ended: this.ended,
      consecutiveSendFailures: this.consecutiveSendFailures,
      consecutiveSnapshotFailures: this.consecutiveSnapshotFailures,
      lastCatchUpError: this.lastCatchUpError,
      catchUpRowsSkipped: this.catchUpRowsSkipped,
      inboundDrains: this.inboundDrains,
      resyncSlices: this.resyncSlices,
      tailBuckets: this.tailMetas.length,
      transport: this.client.stats,
      stream: this.stream?.stats ?? null,
    };
  }

  /** A catch-up requested while one was running (see catchUp). */
  private catchUpRerun: { expectMissingDeps: boolean } | null = null;
  /** Relay seqs above the cursor whose frames the STREAM already
   *  delivered (decrypted + buffered for import). Catch-up still
   *  fetches those rows — the cursor advances only from pages, never
   *  from frames — but skips decrypting and re-importing them. Pruned
   *  as the cursor passes them; cleared outright past the cap (a
   *  re-import is merely redundant, never wrong). */
  private importedSeqs = new Set<number>();
  /** Relay seqs of the frames in inboundBuf, index-aligned. */
  private inboundSeqs: number[] = [];
  private static readonly IMPORTED_SEQS_CAP = 5000;
  private catchUpRowsSkipped = 0;
  /** Byte bound on one inbound drain: a push burst (a reconnect
   *  repost, the audit's full-history chunks) used to land as ONE
   *  synchronous import of everything the 120ms window collected
   *  (2026-09-01 review, SC13). The buffer is drop-safe by design
   *  (the cursor never advanced past it), so slicing it is too. */
  private readonly inboundBatchBytes: number;
  private inboundDrains = 0;
  /** Byte bound on one full-resync import slice: the escalation path
   *  buffered every decrypted blob of the whole room, then blocked the
   *  main thread on one giant import (SC12). pendingLeft semantics are
   *  preserved by folding every slice's status into the span ledger. */
  private readonly resyncSliceBytes: number;
  private resyncSlices = 0;
  /** Consecutive send failures that count as "stuck" (default 6 ≈ one
   *  minute at the escalating retry cadence). */
  private readonly sendStuckAfter: number;
  private readonly sendStuckMinMs: number;
  private readonly authGraceMs: number;
  private sendStuckSignaled = false;
  /** Consecutive relay REFUSALS of the queue head (see onSendStuck), and
   *  when the run began. Network failures leave both alone. */
  private sendRefusals = 0;
  private sendRefusedSince: number | null = null;
  /** When the current run of send failures (of any kind) began. */
  private sendFailRunStart: number | null = null;
  private offVisibility: (() => void) | null = null;
  private consecutiveSendFailures = 0;
  private consecutiveSnapshotFailures = 0;
  /** Compaction bookkeeping: one upload at a time (a big doc's upload can
   *  outlast the next 50 posts, and overlapping full uploads competed with
   *  the real update POSTs), spaced by snapshotEvery posts AND
   *  snapshotMinIntervalMs. */
  private snapshotInFlight = false;
  private lastSnapshotAt = 0;
  private postsAtLastSnapshot = 0;
  private lastCatchUpError: string | null = null;

  /** Self-echo watchdog (see field docs on `awaitingEcho`). */
  private checkEcho(): void {
    if (!this.awaitingEcho || !this.stream?.connected) return;
    if (Date.now() - this.awaitingEcho.at > this.echoTimeoutMs) {
      console.warn('[collab] posted update never echoed on the stream — reconnecting (stale relay instance?)');
      this.awaitingEcho = null;
      this.stream.restart();
    }
  }

  // --- outbound ---

  /** Advance the sent frontier over ops IMPORTED from the relay (so we
   *  never echo them back) WITHOUT absorbing our own un-flushed local
   *  ops. Our own peer's sent counter advances ONLY through flush().
   *
   *  ROOT CAUSE of the field one-way desync: the import paths used to
   *  set `lastSentVersion = loroDoc.version()`, which silently marked
   *  our own un-posted ops as "sent" — including plugin-generated
   *  repair/heal ops that land on a microtask AFTER the import, so a
   *  later import absorbed them. flush() then saw "nothing new" and
   *  early-returned; those ops never reached the relay, the queue
   *  emptied, `ackedVersion` claimed them sent, and the chip read
   *  "synced" while other peers could never catch up. Preserving our
   *  own counter here keeps the invariant "our own ops are sent only
   *  once flush() exports them." */
  private markImportedSent(): void {
    const full = this.loroDoc.version().toJSON();
    const own = this.loroDoc.peerIdStr as `${number}`;
    const sentOwn = this.lastSentVersion.toJSON().get(own) ?? 0;
    full.set(own, sentOwn);
    this.lastSentVersion = new VersionVector(full);
  }

  /** Export any local ops since the last flush into the send queue.
   *  Synchronous by design so `applyRemote` can call it pre-import. */
  flush(): void {
    if (this.ended || this.readOnly) return;
    this.loroDoc.commit();
    const version = this.loroDoc.version();
    // An empty diff still exports a ~22-byte header blob, so gate on the
    // version vector actually advancing (compare() === 0 means equal).
    if (version.compare(this.lastSentVersion) === 0) return;
    const diff = this.loroDoc.export({ mode: 'update', from: this.lastSentVersion });
    const from = this.lastSentVersion;
    this.lastSentVersion = version;
    this.outQueue.push({ blob: diff, version, from });
    this.emitStatus();
    void this.drainQueue();
  }

  /** The in-flight drain, so stop() can await it instead of no-oping
   *  past it (drainQueue returns at once while `sending` is set). */
  private drainPromise: Promise<void> | null = null;
  /** Set by stop(): suppresses retry timers that would outlive the
   *  session; cleared by start(). */
  private stopping = false;

  private drainQueue(): Promise<void> {
    if (this.sending || this.ended) return this.drainPromise ?? Promise.resolve();
    const p = this.drainQueueInner().finally(() => {
      if (this.drainPromise === p) this.drainPromise = null;
    });
    this.drainPromise = p;
    return p;
  }

  /** Collapse a queued run into one entry: every entry carries `from`,
   *  so one export from the head's `from` covers the whole run (plus any
   *  remote ops imported since — harmless, idempotent). Ack bookkeeping
   *  keeps working because `version` stays the run's last version. Ten
   *  offline minutes used to be ~1200 sequential POSTs and 1200 relay
   *  rows for every peer to fetch (2026-09-01 review, SC2). */
  private coalesceQueue(): void {
    if (this.outQueue.length < 2) return;
    const head = this.outQueue[0]!;
    const last = this.outQueue[this.outQueue.length - 1]!;
    this.loroDoc.commit();
    const blob = this.loroDoc.export({ mode: 'update', from: head.from });
    this.outQueue = [{ blob, version: last.version, from: head.from }];
  }

  private async drainQueueInner(): Promise<void> {
    this.sending = true;
    try {
      // ONCE per drain, before the loop — never per iteration: the loop
      // may split an oversized head into chunk entries, and re-coalescing
      // those merges them back into the oversized blob (chunk → merge →
      // chunk, forever).
      this.coalesceQueue();
      // Backstop against any re-chunk loop: a drain may split heads at
      // most this many times before oversized entries just get posted.
      let chunkAttempts = 0;
      while (this.outQueue.length > 0) {
        const entry = this.outQueue[0]!;
        try {
          if (entry.blob.length > this.updateByteLimit && !entry.chunked && chunkAttempts++ < 64) {
            // Oversized diff (huge paste, or the audit's full-history
            // repost on a big doc): split it into cap-sized update
            // chunks and keep draining.
            this.chunkQueueHead();
            continue;
          }
          const encrypted = (entry.encrypted ??= await encryptBlob(this.key, entry.blob));
          // A hidden document is one the browser may be about to unload:
          // a keepalive post survives that, a plain one is cancelled.
          const keepalive =
            typeof document !== 'undefined' &&
            document.visibilityState === 'hidden' &&
            encrypted.length <= UNLOAD_KEEPALIVE_MAX_BYTES;
          const seq = await this.client.postUpdate(this.roomId, encrypted, { keepalive });
          this.foldTailMeta(seq, entry.blob);
          this.outQueue.shift();
          this.ackedVersion =
            this.outQueue.length === 0 ? this.lastSentVersion : entry.version;
          this.postedCount++;
          this.sendRetryMs = 1000;
          this.consecutiveSendFailures = 0;
          this.sendRefusals = 0;
          this.sendRefusedSince = null;
          this.sendFailRunStart = null;
          this.noteAuthOk();
          if (this.sendStuckSignaled) {
            this.sendStuckSignaled = false;
            this.callbacks.onSendStuck?.(0);
          }
          if (this.stream?.connected) this.awaitingEcho = { seq, at: Date.now() };
          // Deliberately NOT advancing lastSeq to our own posted seq:
          // the cursor means "I have imported everything ≤ this", and a
          // peer's concurrent post can hold a LOWER seq we haven't seen
          // — claiming it would skip their updates forever, and new
          // edits depending on them would park in the causal-deps
          // queue. Catch-up re-fetching our own blobs is a no-op.
          this.relayReachable = true;
          this.emitStatus();
          // A successful send proves the relay is reachable; skip any
          // pending backoff wait. (A nudge, never a restart: aborting
          // an in-flight handshake from the send loop starves the
          // stream while the user types — see RoomStream.nudge.)
          // A successful send proves the relay is reachable; skip any
          // pending backoff wait. (A nudge, never a restart: aborting
          // an in-flight handshake from the send loop starves the
          // stream while the user types — see RoomStream.nudge.)
          this.stream?.nudge();
          if (
            this.role === 'host' &&
            !this.snapshotInFlight &&
            this.postedCount - this.postsAtLastSnapshot >= this.snapshotEvery &&
            Date.now() - this.lastSnapshotAt >= this.snapshotMinIntervalMs
          ) {
            void this.uploadSnapshot();
          }
        } catch (err) {
          if (err instanceof RoomsError && (err.status === 410 || err.status === 404)) {
            if (this.durableRoom) {
              // A durable document is not over just because the relay says
              // "no such room" — reconnect and keep the queue.
              this.connected = false;
              this.relayReachable = false;
              this.awaitingEcho = null;
              this.emitStatus();
              this.stream?.restart();
              this.scheduleSendRetry();
              return;
            }
            // 410 = tombstoned (host ended); 404 = the room itself is gone
            // (relay idle-GC). Both terminal — the stream already treats
            // them identically.
            this.handleEnded();
            return;
          }
          if (err instanceof RoomsError && (err.status === 401 || err.status === 403)) {
            // Credentials/entitlement died MID-SESSION. Retrying can't fix
            // it silently and a hot retry loop looked exactly like being
            // offline (audit find, 2026-07-10): tell the user once and back
            // off to the ceiling in case the entitlement comes back.
            this.sendRetryMs = 30_000;
            this.noteAuthRefusal();
          }
          if (
            err instanceof RoomsError &&
            err.status === 413 &&
            entry.blob.length > 1024 &&
            !entry.chunked &&
            chunkAttempts++ < 64
          ) {
            // Server-side cap disagreement (backstop for the proactive
            // size check above): force a re-chunk by treating the
            // server's cap as authoritative for this entry.
            this.updateByteLimitOverride = Math.floor(entry.blob.length / 2);
            this.chunkQueueHead();
            this.updateByteLimitOverride = null;
            continue;
          }
          this.consecutiveSendFailures++;
          // Only the relay REFUSING this post counts toward "stuck": no
          // answer at all (offline, a timeout) is being offline, which the
          // status chip already shows, and credential / missing-room
          // answers have their own handling above.
          // A 5xx counts only when the relay has answered OTHER requests
          // since this run of failures began — a relay restarting or down
          // answers 502/503 to everything, which is an outage, not a
          // refusal of this entry.
          const now = Date.now();
          if (this.sendFailRunStart === null) this.sendFailRunStart = now;
          const status = err instanceof RoomsError ? err.status : 0;
          const refused =
            (status >= 400 && status < 500 && ![401, 403, 404, 408, 409, 410, 429].includes(status)) ||
            (status >= 500 && this.client.stats.lastOkAt > this.sendFailRunStart);
          if (refused) {
            if (this.sendRefusals++ === 0) this.sendRefusedSince = now;
            if (
              !this.sendStuckSignaled &&
              this.sendRefusals >= this.sendStuckAfter &&
              now - (this.sendRefusedSince ?? now) >= this.sendStuckMinMs
            ) {
              this.sendStuckSignaled = true;
              this.callbacks.onSendStuck?.(this.sendRefusals);
            }
          }
          // Log the first failure and then every 5th, so a stuck queue
          // leaves evidence without flooding the console.
          if (this.consecutiveSendFailures === 1 || this.consecutiveSendFailures % 5 === 0) {
            console.warn(
              `[collab] update post failed (${this.consecutiveSendFailures} in a row):`,
              (err as Error)?.message ?? err,
            );
          }
          this.connected = false;
          this.relayReachable = false;
          this.emitStatus();
          this.scheduleSendRetry();
          return;
        }
      }
    } finally {
      this.sending = false;
    }
  }

  private sendRetryMs = 1000;

  private scheduleSendRetry(): void {
    if (this.sendRetryTimer || this.ended || this.stopping) return;
    const jitter = 0.7 + Math.random() * 0.6;
    const delay = this.sendRetryMs * jitter;
    this.sendRetryMs = Math.min(this.sendRetryMs * 2, 30_000);
    this.sendRetryTimer = setTimeout(() => {
      this.sendRetryTimer = null;
      void this.drainQueue();
    }, delay);
  }

  // --- room-holdings bookkeeping (incremental audit) ---

  private static readonly TAIL_METAS_CAP = 4000;
  /** Ledger granularity: rows are folded into BUCKETS of this many rows
   *  ({maxSeq, merged vv}); a bucket is pruned only once the verified
   *  snapshot covers its maxSeq — the same non-transitive trust, ~64×
   *  the headroom. Per-row entries hit the cap in under ten minutes of
   *  a busy five-typist room, and an overflowed ledger made the
   *  30-minute audit re-download the whole room every cycle (a partial
   *  return of the egress problem the incremental audit killed;
   *  2026-09-01 review, SC9). */
  private readonly tailBucketRows: number;
  private readonly tailMetasCap: number;
  private tailBucketRowsInHead = 0;

  /** Fold one update row's meta into the tail ledger. `plain` is the
   *  DECRYPTED blob (imports) or the pre-encryption bytes (our posts). */
  private foldTailMeta(seq: number, plain: Uint8Array): void {
    if (seq <= this.verifiedSnapCovers) return; // already inside the verified snapshot
    let meta: ReturnType<typeof decodeImportBlobMeta>;
    try {
      meta = decodeImportBlobMeta(plain, false);
    } catch {
      return; /* undecodable — the audit's escalation full-scan remains the backstop */
    }
    const head = this.tailMetas[this.tailMetas.length - 1];
    if (head && this.tailBucketRowsInHead < this.tailBucketRows) {
      // Merge into the open bucket (vv maxima; bucket maxSeq advances).
      const merged = new Map(head.vv);
      for (const [peer, counter] of meta.partialEndVersionVector.toJSON()) {
        if ((merged.get(peer) ?? 0) < counter) merged.set(peer, counter);
      }
      head.vv = [...merged];
      if (seq > head.seq) head.seq = seq;
      this.tailBucketRowsInHead++;
      return;
    }
    if (this.tailMetas.length >= this.tailMetasCap) {
      this.tailOverflow = true;
      return;
    }
    this.tailMetas.push({ seq, vv: [...meta.partialEndVersionVector.toJSON()] });
    this.tailBucketRowsInHead = 1;
  }

  /** A snapshot whose CONTENT we have actually decoded (downloaded and
   *  decrypted, or exported by us) becomes the verified floor; tail rows
   *  it covers are pruned. Trust is never transitive — a covers advance
   *  alone (knownSnapCovers) verifies nothing. Returns the snapshot's end
   *  version (null when undecodable). */
  private foldSnapshotMeta(plain: Uint8Array, covers: number): VersionVector | null {
    try {
      const meta = decodeImportBlobMeta(plain, false);
      const vv = new Map<string, number>();
      for (const [peer, counter] of meta.partialEndVersionVector.toJSON()) vv.set(peer, counter);
      this.roomSnapVv = vv;
      this.verifiedSnapCovers = covers;
      if (covers > this.knownSnapCovers) this.knownSnapCovers = covers;
      // Buckets are keyed by their MAX seq: one survives until the
      // verified snapshot covers every row in it (conservative).
      const before = this.tailMetas.length;
      this.tailMetas = this.tailMetas.filter((t) => t.seq > covers);
      if (this.tailMetas.length !== before && this.tailMetas.length === 0) this.tailBucketRowsInHead = 0;
      this.tailOverflow = this.tailMetas.length >= this.tailMetasCap;
      return meta.partialEndVersionVector;
    } catch {
      /* undecodable snapshot — keep the previous verified state */
      return null;
    }
  }

  private noteSnapCovers(covers: number): void {
    if (covers > this.knownSnapCovers) this.knownSnapCovers = covers;
  }

  /** Everything we can prove the room currently holds: the verified
   *  snapshot's vv merged with the surviving tail rows' maxima. */
  private roomHoldings(): Map<string, number> {
    const out = new Map(this.roomSnapVv);
    for (const t of this.tailMetas) {
      for (const [peer, counter] of t.vv) {
        if ((out.get(peer) ?? 0) < counter) out.set(peer, counter);
      }
    }
    return out;
  }

  /** Does the live doc hold ops beyond `holdings`? (The audit's core
   *  question: ops WE have that the room may have lost.) */
  private versionMissingFrom(holdings: Map<string, number>): boolean {
    for (const [peer, counter] of this.loroDoc.version().toJSON()) {
      if ((holdings.get(peer) ?? 0) < counter) return true;
    }
    return false;
  }

  // --- inbound ---

  private async applyRemote(u: RoomUpdate): Promise<void> {
    if (this.ended || u.seq <= this.lastSeq) return;
    let plain: Uint8Array;
    try {
      plain = await decryptBlob(this.key, u.blob);
    } catch {
      // Wrong key or corrupt ciphertext — drop the frame. The cursor
      // is deliberately untouched (see below).
      return;
    }
    // Per-FRAME bookkeeping happens at arrival: the audit ledger is
    // per relay row (foldTailMeta), and the echo watchdog already
    // cleared in onUpdate. The IMPORT is micro-batched below — frames
    // arriving within receiveBatchMs drain together → one binding
    // transaction → one plugin-pipeline pass, instead of a full cycle per
    // frame (perf study 2026-08-06). Each frame is still its own Loro
    // import so undo history survives (see importLive).
    this.foldTailMeta(u.seq, plain);
    // NOTE: the decrypt above is awaited, so buffer order is arrival-of-
    // plaintext order, not seq order. Harmless for a CRDT import batch —
    // never assume seq ordering here.
    this.inboundBuf.push(plain);
    this.inboundSeqs.push(u.seq);
    this.inboundTimer ??= setTimeout(() => {
      this.inboundTimer = null;
      this.drainInbound();
    }, this.receiveBatchMs);
  }

  /** Import everything the micro-batch window collected, as one batch. */
  private drainInbound(): void {
    if (this.ended || this.inboundBuf.length === 0) return;
    // Take at most inboundBatchBytes (always ≥1 frame); the remainder
    // drains on the next tick.
    let bytes = 0;
    let n = 0;
    while (n < this.inboundBuf.length && (n === 0 || bytes + this.inboundBuf[n]!.length <= this.inboundBatchBytes)) {
      bytes += this.inboundBuf[n]!.length;
      n++;
    }
    const batch = this.inboundBuf.slice(0, n);
    const batchSeqs = this.inboundSeqs.slice(0, n);
    this.inboundBuf = this.inboundBuf.slice(n);
    this.inboundSeqs = this.inboundSeqs.slice(n);
    if (this.inboundBuf.length > 0 && this.inboundTimer === null) {
      this.inboundTimer = setTimeout(() => {
        this.inboundTimer = null;
        this.drainInbound();
      }, 0);
    }
    this.inboundDrains++;
    this.flush(); // capture local diff before import (see module doc)
    let parked: boolean;
    try {
      parked = this.importLive(batch);
    } catch (err) {
      // A corrupt frame fails the whole batch. NOT marking these seqs as
      // imported is what lets the next catch-up re-fetch them (knock-on
      // audit 2026-09-02: recording them before the import would have
      // skipped a failed batch's rows forever).
      console.warn('[collab] inbound import batch failed — catch-up will re-fetch:', (err as Error)?.message ?? err);
      return;
    }
    // Only now are these rows "already imported" for catch-up's skip list.
    if (this.importedSeqs.size + batchSeqs.length > CollabSession.IMPORTED_SEQS_CAP) this.importedSeqs.clear();
    for (const seq of batchSeqs) this.importedSeqs.add(seq);
    this.markImportedSent();
    // The cursor does NOT advance from stream frames — ONLY from
    // catch-up pages. A pushed frame proves nothing about the rows
    // below it: pushes are shed under backpressure and dropped by
    // dying connections (field: ERR_NETWORK_CHANGED flaps), and a
    // cursor that jumps past an unfetched row makes every later
    // catch-up ("give me rows after N") skip it FOREVER — a permanent
    // silent gap when the lost content has no later causal reference,
    // and a compaction hazard (coversThroughSeq trusts this cursor).
    // The stream is the fast path; the paginated catch-up is the
    // correctness path.
    this.sendRetryMs = 1000;
    // Ops whose causal dependencies we lack (a shed push frame, or a
    // window the cursor skipped) sit pending until the deps arrive —
    // fetch them now instead of waiting for the periodic catch-up. The
    // missing deps sit BELOW our cursor, so the catch-up must be
    // allowed to escalate to a full resync.
    if (parked) {
      void this.catchUp(true);
    }
  }

  /** Fetch and import everything after our cursor (join, reconnect,
   *  and the periodic shed-frame healer). `expectMissingDeps` marks a
   *  call made because an import parked ops on missing causal deps —
   *  those deps live BELOW the cursor, so if the tail fetch yields
   *  nothing the full resync must still run. */
  async catchUp(expectMissingDeps = false, rethrow = false): Promise<void> {
    if (this.ended) return;
    if (this.catchUpRunning) {
      // Don't DROP a concurrent request — latch it for one re-run after
      // the current pass, ORing the expectMissingDeps escalation. The
      // old early return discarded drainInbound's shed-frame healer when
      // it raced onHello's catch-up, leaving recovery to the 5-minute
      // timer (2026-09-01 review, SC8).
      this.catchUpRerun = { expectMissingDeps: (this.catchUpRerun?.expectMissingDeps ?? false) || expectMissingDeps };
      return;
    }
    this.catchUpRunning = true;
    try {
      let pendingLeft = false;
      let importedAny = false;
      let importedCount = 0;
      // For the backlog notice: frames re-fetched but ALREADY applied
      // (the cursor deliberately lags the live stream) import as no-ops
      // — only a doc-version change means the user actually missed
      // something.
      const versionBefore = this.loroDoc.version().encode();
      for (;;) {
        // Conditional snapshot: if the room's snapshot is the exact one we
        // already imported (tag match), the server ships only the tail —
        // the cursor still advances past the compacted floor, and the
        // content is already in the doc by the verified-tag invariant
        // (verifiedSnapCovers is only ever set where the snapshot bytes
        // were imported or exported by us).
        const page = await this.client.fetchUpdates(this.roomId, this.lastSeq, {
          haveSnap: this.verifiedSnapCovers,
        });
        this.noteSnapCovers(page.snapCovers);
        const blobs: Uint8Array[] = [];
        if (page.snapshot && page.snapshot.coversThroughSeq > this.lastSeq) {
          try {
            const plainSnap = await decryptBlob(this.key, page.snapshot.blob);
            const end = this.foldSnapshotMeta(plainSnap, page.snapshot.coversThroughSeq);
            // A fresh compaction usually holds nothing new: the stream
            // already delivered its ops, and only our lagging cursor makes
            // the relay ship it. Re-importing it is an O(history) main-
            // thread decode for nothing, so skip it when the doc already
            // covers its end version.
            const cmp = end ? this.loroDoc.version().compare(end) : undefined;
            if (cmp === undefined || cmp < 0) blobs.push(plainSnap);
          } catch {
            // Undecryptable server snapshot (wrong key / corrupt ciphertext):
            // skip it like a bad update frame instead of throwing — the throw
            // wedged EVERY subsequent catch-up permanently (audit find,
            // 2026-07-10). The session degrades to whatever updates decrypt.
            console.warn('[collab] undecryptable room snapshot — skipped');
          }
        }
        // Rows the stream already delivered are skipped (their metadata
        // was folded at arrival); the rest decrypt in PARALLEL — the old
        // one-await-per-row loop serialized up to 200 WebCrypto round
        // trips on the join path (2026-09-01 review, T8).
        const fresh = page.updates.filter((u) => {
          if (u.seq <= this.lastSeq) return false;
          if (this.importedSeqs.has(u.seq)) {
            this.catchUpRowsSkipped++;
            return false;
          }
          return true;
        });
        const plains = await Promise.all(
          fresh.map((u) => decryptBlob(this.key, u.blob).catch(() => null)),
        );
        for (let i = 0; i < fresh.length; i++) {
          const plain = plains[i];
          if (!plain) continue; // undecryptable frame (see applyRemote)
          this.foldTailMeta(fresh[i]!.seq, plain);
          blobs.push(plain);
        }
        if (blobs.length > 0) {
          importedAny = true;
          importedCount += blobs.length;
          this.flush();
          const parked = this.importLive(blobs);
          this.markImportedSent();
          // ACCUMULATE across pages — a clean later page must not cancel
          // the full resync a dirty earlier page requested (audit find,
          // 2026-07-10).
          pendingLeft = pendingLeft || parked;
        }
        const advanced = page.lastSeq > this.lastSeq;
        if (advanced) {
          this.lastSeq = page.lastSeq;
          for (const seq of this.importedSeqs) if (seq <= this.lastSeq) this.importedSeqs.delete(seq);
        }
        if (!page.more) break;
        // Progress guard: a `more` page whose cursor did not advance (a
        // proxy-mangled body, a half-deployed relay) would otherwise loop
        // forever with no delay, pinning the relay (2026-09-01 review).
        if (!advanced) {
          console.warn('[collab] catch-up page reported more without advancing — stopping');
          break;
        }
      }
      if (expectMissingDeps && !importedAny) pendingLeft = true;
      if (pendingLeft) {
        // Deps live below our cursor (skipped or compacted) — one full
        // resync from zero, PAGINATED: a long session holds more rows
        // than one page, and a resync that stops at page 1 never
        // reaches the deps it exists to fetch (field: the one-way
        // desync recurred because the healer read 200 rows of a bigger
        // log and parked forever).
        let after = 0;
        let blobs: Uint8Array[] = [];
        let sliceBytes = 0;
        let importedAnySlice = false;
        const importSlice = (): void => {
          if (blobs.length === 0) return;
          this.flush();
          this.importLive(blobs);
          this.markImportedSent();
          this.resyncSlices++;
          importedAnySlice = true;
          blobs = [];
          sliceBytes = 0;
        };
        for (;;) {
          const page = await this.client.fetchUpdates(this.roomId, after);
          this.noteSnapCovers(page.snapCovers);
          if (page.snapshot && after < page.snapshot.coversThroughSeq) {
            try {
              const plainSnap = await decryptBlob(this.key, page.snapshot.blob);
              this.foldSnapshotMeta(plainSnap, page.snapshot.coversThroughSeq);
              blobs.push(plainSnap);
              sliceBytes += plainSnap.length;
              if (sliceBytes >= this.resyncSliceBytes) importSlice();
            } catch {
              console.warn('[collab] undecryptable room snapshot in resync — skipped');
            }
          }
          const plains = await Promise.all(
            page.updates.map((u) => decryptBlob(this.key, u.blob).catch(() => null)),
          );
          for (let i = 0; i < page.updates.length; i++) {
            const plain = plains[i];
            if (!plain) continue; // undecryptable frame
            this.foldTailMeta(page.updates[i]!.seq, plain);
            blobs.push(plain);
            sliceBytes += plain.length;
            // Within a page too — a page can hold 200 multi-MB rows.
            if (sliceBytes >= this.resyncSliceBytes) importSlice();
          }
          const next = page.lastSeq;
          if (page.more && next <= after) {
            console.warn('[collab] resync page reported more without advancing — stopping');
            break;
          }
          after = next;
          if (!page.more) break;
        }
        // Final slice. A clean full-resync proves every known op
        // integrated; spans still parked after it are genuinely absent
        // from the room (the ledger folded every slice).
        importSlice();
        void importedAnySlice;
        if (after > this.lastSeq) this.lastSeq = after;
      }
      // Backlog notice (M3), gated three ways: enough frames to matter,
      // the doc actually changed (novelty — periodic catch-ups re-fetch
      // frames the stream already delivered), and a real blind window
      // (a healthy session's micro-reconnects stay silent). The blind
      // duration is consumed so one window announces at most once.
      const blindMs = this.blindSince !== null ? Date.now() - this.blindSince : this.lastBlindMs;
      this.lastBlindMs = 0;
      const docChanged =
        importedCount > 0 && !bytesEq(versionBefore, this.loroDoc.version().encode());
      if (importedCount >= 25 && docChanged && blindMs >= this.backlogNoticeMinBlindMs) {
        this.callbacks.onBacklogMerged?.(importedCount);
      }
      // "Connected" is the STREAM's state (live push flowing) — a
      // successful catch-up over plain HTTP must not paint the chip
      // synced while push delivery is still down.
      this.connected = this.stream ? this.stream.connected : true;
      this.relayReachable = true;
      this.lastCatchUpAt = Date.now();
      this.catchUpFailures = 0;
      this.noteAuthOk();
      this.emitStatus();
      // The relay answers again (after an outage, a relay restart, a wake):
      // a stream sitting out a long backoff wait should connect now rather
      // than leave the session polling for up to a minute. A nudge never
      // aborts an in-flight handshake.
      this.stream?.nudge();
    } catch (err) {
      if (err instanceof RoomsError && (err.status === 410 || err.status === 404)) {
        if (this.durableRoom && !rethrow) {
          // Same reasoning as the send path: a durable document survives a
          // missing room. A STRICT initial sync still fails loudly.
          this.connected = false;
          this.relayReachable = false;
          this.awaitingEcho = null;
          this.emitStatus();
          // Reconnect at once the first time only; after that the stream's
          // own retry backoff paces it (a restart per degraded tick reset
          // that backoff and reconnected every 4s while the room was missing).
          if (this.catchUpFailures === 0) this.stream?.restart();
          this.catchUpFailures++;
          return;
        }
        this.handleEnded();
        // A STRICT initial sync (join/first resume tick) must NOT silently
        // succeed on an ended/expired room — otherwise the caller mounts a
        // blank doc masquerading as a joined session, shows "Joined the
        // session", and leaves a phantom resumable record. Rethrow so join()
        // fails and the UI can say the session has ended. Steady-state
        // catch-ups (rethrow=false) keep swallowing it — handleEnded already
        // drove the onEnded teardown.
        if (rethrow) throw err;
        return;
      }
      const firstFailure = this.catchUpFailures === 0;
      if (err instanceof RoomsError && (err.status === 401 || err.status === 403)) {
        this.noteAuthRefusal();
        // Retrying a refused credential at the 4s cadence is the churn
        // upstream fixed: go straight to the slowest degraded poll.
        this.catchUpFailures = Math.max(this.catchUpFailures + 1, 4);
      } else {
        this.catchUpFailures++;
      }
      this.lastCatchUpError = (err as Error)?.message ?? String(err);
      // First failure, then every 5th: evidence without flooding.
      if (firstFailure || this.catchUpFailures % 5 === 0) {
        console.warn(`[collab] catch-up failed (${this.catchUpFailures} in a row):`, this.lastCatchUpError);
      }
      this.connected = false;
      this.relayReachable = false;
      this.emitStatus();
      if (rethrow) throw err;
    } finally {
      this.catchUpRunning = false;
      const rerun = this.catchUpRerun;
      this.catchUpRerun = null;
      if (rerun && !this.ended) void this.catchUp(rerun.expectMissingDeps);
    }
  }

  // --- history assurance ---

  /** Verify the ROOM still holds every op the relay has acknowledged
   *  from this replica; repost the full history if not. Insurance for
   *  compaction-destroyed ops (see `pendingImports`): a room that lost
   *  a peer's causal ancestors can never integrate that peer's future
   *  edits — a permanent one-way split that LOOKS synced on both ends.
   *  The audit reads only blob METADATA (no full import) and reposting
   *  is idempotent, so a false positive costs one oversized update. */
  async auditRoomHistory(): Promise<void> {
    if (this.ended || this.outQueue.length > 0) return;
    try {
      // Cheap self-contained probe (~100B): the room's current compaction
      // epoch, plus any tail rows past our cursor (folded, not imported —
      // importing stays the catch-up's job). Self-contained rather than
      // trusting knownSnapCovers so a compaction landing moments before
      // the audit is still seen THIS cycle.
      const probe = await this.client.fetchUpdates(this.roomId, this.lastSeq, {
        haveSnap: this.verifiedSnapCovers,
      });
      this.noteSnapCovers(probe.snapCovers);
      if (probe.snapshot) {
        try {
          this.foldSnapshotMeta(
            await decryptBlob(this.key, probe.snapshot.blob),
            probe.snapshot.coversThroughSeq,
          );
        } catch {
          /* undecryptable — the escalation below stays the backstop */
        }
      }
      for (const u of probe.updates) {
        try {
          this.foldTailMeta(u.seq, await decryptBlob(this.key, u.blob));
        } catch {
          /* skip */
        }
      }
      // A compaction epoch we haven't verified the CONTENT of (trust is
      // never transitive from a covers number alone): download that one
      // snapshot and fold its meta — once per epoch, and never for the
      // host, whose own uploads verify at export.
      if (this.knownSnapCovers > this.verifiedSnapCovers) {
        const page = await this.client.fetchUpdates(this.roomId, 0, {
          haveSnap: this.verifiedSnapCovers,
        });
        this.noteSnapCovers(page.snapCovers);
        if (page.snapshot) {
          try {
            this.foldSnapshotMeta(
              await decryptBlob(this.key, page.snapshot.blob),
              page.snapshot.coversThroughSeq,
            );
          } catch {
            /* undecryptable — the escalation below stays the backstop */
          }
        }
      }
      // Same benign-false-positive guards as always: the queue must be
      // empty AND flush must have exported everything, so any residual
      // gap is genuinely absent from the room, not merely in-flight.
      this.flush();
      if (this.outQueue.length > 0) return;
      if (this.loroDoc.version().compare(this.lastSentVersion) !== 0) return;
      // Local compare against the accumulated holdings — the steady-state
      // audit costs zero fetches (this loop used to re-download the whole
      // room, snapshot included, every 30 minutes: ~65% of relay egress).
      if (!this.tailOverflow && !this.versionMissingFrom(this.roomHoldings())) return;
      // Possible loss (or ledger overflow): CONFIRM against ground truth
      // before reposting — the full scan is authoritative and this path
      // should be vanishingly rare.
      const roomMax = await this.scanRoomMax();
      this.tailOverflow = false;
      this.flush();
      if (this.outQueue.length > 0) return;
      if (this.loroDoc.version().compare(this.lastSentVersion) !== 0) return;
      if (!this.versionMissingFrom(roomMax)) return;
      if (this.readOnly) return; // nothing of ours can be missing; never write
      console.warn(
        '[collab] the room lost ops this replica holds (compacted away?) — reposting full history',
      );
      this.loroDoc.commit();
      const emptyVersion = new LoroDoc().version();
      for (const chunk of this.exportChunks(emptyVersion)) {
        const seq = await this.client.postUpdate(this.roomId, await encryptBlob(this.key, chunk));
        this.foldTailMeta(seq, chunk);
        if (this.stream?.connected) this.awaitingEcho = { seq, at: Date.now() };
      }
    } catch (err) {
      // Advisory — the next scheduled audit retries — but never silent.
      console.warn('[collab] history audit failed:', (err as Error)?.message ?? err);
    }
  }

  /** Ground-truth room scan: page the ENTIRE room and decode every
   *  blob's version-vector maxima. This was the old audit's every-cycle
   *  body; it now runs only to confirm a suspected loss before the
   *  repost (and re-verifies the snapshot as a side effect). */
  private async scanRoomMax(): Promise<Map<string, number>> {
    const roomMax = new Map<string, number>();
    let after = 0;
    for (;;) {
      const page = await this.client.fetchUpdates(this.roomId, after);
      this.noteSnapCovers(page.snapCovers);
      const blobs: Uint8Array[] = [];
      if (page.snapshot && after < page.snapshot.coversThroughSeq) {
        try {
          const plainSnap = await decryptBlob(this.key, page.snapshot.blob);
          this.foldSnapshotMeta(plainSnap, page.snapshot.coversThroughSeq);
          blobs.push(plainSnap);
        } catch {
          /* undecryptable snapshot — audit what we can */
        }
      }
      const plains = await Promise.all(
        page.updates.map((u) => decryptBlob(this.key, u.blob).catch(() => null)),
      );
      for (const plain of plains) if (plain) blobs.push(plain);
      for (const b of blobs) {
        try {
          const meta = decodeImportBlobMeta(b, false);
          for (const [peer, counter] of meta.partialEndVersionVector.toJSON()) {
            if ((roomMax.get(peer) ?? 0) < counter) roomMax.set(peer, counter);
          }
        } catch {
          /* undecodable blob */
        }
      }
      const next = page.lastSeq;
      if (page.more && next <= after) {
        console.warn('[collab] audit scan page reported more without advancing — stopping');
        break;
      }
      after = next;
      if (!page.more) break;
    }
    return roomMax;
  }

  // --- presence ---

  async sendPresence(blob: Uint8Array, opts: { keepalive?: boolean } = {}): Promise<void> {
    // Spectators are a count, not cursors (and the relay would 403).
    if (this.ended || this.readOnly) return;
    // Without OUR stream a post still reaches every other peer's stream
    // (the relay fans it out) and the relay's recent-presence tail that
    // stream-less peers poll, so a peer syncing over REST must keep
    // announcing itself; without it partners read it as gone (solo
    // auto-end, the shared-file writer election). Skip only when posting
    // really is wasted: no stream at all, a relay-confirmed dead credential
    // (the all-night 401 churn, field observation 2026-08-28), or a REST
    // path that is failing too.
    if (!this.stream) return;
    if (!this.stream.connected && (this.authDead || (!this.relayReachable && !this.restRecentlyOk()))) return;
    try {
      await this.client.postPresence(this.roomId, await encryptBlob(this.key, blob), this.streamSid, opts);
    } catch {
      /* presence is fire-and-forget */
    }
  }

  /** Whether a relay request succeeded lately. The degraded poll hits REST
   *  every few seconds while it works (and the healthy poll does while the
   *  stream is up), so a stale stamp means REST is failing too. */
  private restRecentlyOk(): boolean {
    return Date.now() - this.client.stats.lastOkAt <= 3 * DEGRADED_POLL_MS;
  }

  // --- compaction ---

  /** Pull presence over REST while the push stream is down. Without this a
   *  stream-less peer syncs edits but shows no collaborators, and appears
   *  absent to them — even though its own presence POSTs still land. */
  private async pollPresence(): Promise<void> {
    if (this.ended || !this.callbacks.onPresence) return;
    try {
      for (const sealed of await this.client.fetchPresence(this.roomId)) {
        try {
          this.callbacks.onPresence(await decryptBlob(this.key, sealed));
        } catch {
          /* wrong-key or corrupt frame - drop, same as the stream path */
        }
      }
    } catch {
      /* offline or an older relay - the next tick retries */
    }
  }

  private async uploadSnapshot(): Promise<void> {
    // NEVER compact over ops that haven't integrated: coversThroughSeq
    // truncates the stored log, and a snapshot exported while imports
    // pend does NOT contain them — the room loses them permanently.
    if (this.pendingImports || this.snapshotInFlight) return;
    // The relay drops (204) a snapshot whose covers did not advance past
    // its current one — don't pay the export and upload for nothing.
    if (this.lastSeq <= this.knownSnapCovers) return;
    this.snapshotInFlight = true;
    this.postsAtLastSnapshot = this.postedCount;
    this.lastSnapshotAt = Date.now();
    try {
      this.loroDoc.commit();
      const covers = this.lastSeq;
      const snapshot = this.loroDoc.export({ mode: 'snapshot' });
      const sealed = await encryptBlob(this.key, snapshot);
      await this.client.postSnapshot(this.roomId, bytesToBase64(sealed), covers);
      // We exported it — its content is known without a download.
      this.foldSnapshotMeta(snapshot, covers);
      this.consecutiveSnapshotFailures = 0;
    } catch (err) {
      // Compaction is best-effort (the log just stays longer) — but a host
      // whose snapshot POST always fails must leave evidence: that room
      // never compacts again.
      this.consecutiveSnapshotFailures++;
      if (this.consecutiveSnapshotFailures === 1 || this.consecutiveSnapshotFailures % 5 === 0) {
        console.warn(
          `[collab] snapshot upload failed (${this.consecutiveSnapshotFailures} in a row):`,
          (err as Error)?.message ?? err,
        );
      }
    } finally {
      this.snapshotInFlight = false;
    }
  }

  /** Split the ops between two versions into update blobs that each
   *  fit under the relay's per-update cap (the "chunked client-side"
   *  the wire design promised). Chunks are ORDINARY updates: streams
   *  push them live and importers park early arrivals in the causal-
   *  dependency queue until the set completes — no snapshot detour, no
   *  log truncation, no data-loss surface. */
  private exportChunks(
    from: ReturnType<LoroDoc['version']>,
    toVersion?: ReturnType<LoroDoc['version']>,
  ): Uint8Array[] {
    this.loroDoc.commit();
    // `to` defaults to the live version (the audit's full-history
    // repost); chunkQueueHead passes the entry's own end version so
    // remote ops imported since the entry was queued are not re-posted
    // on exactly the largest payloads (2026-09-01 review, SC15).
    const to = toVersion ?? this.loroDoc.version();
    const spans: { id: { peer: `${number}`; counter: number }; len: number }[] = [];
    for (const [peer, end] of to.toJSON()) {
      const start = from.get(peer) ?? 0;
      if (end > start) spans.push({ id: { peer, counter: start }, len: end - start });
    }
    const out: Uint8Array[] = [];
    const emit = (sp: typeof spans): void => {
      if (sp.length === 0) return;
      const blob = this.loroDoc.export({ mode: 'updates-in-range', spans: sp });
      const totalLen = sp.reduce((n, x) => n + x.len, 0);
      if (blob.length <= this.updateByteLimit || totalLen <= 1) {
        out.push(blob); // single-op blobs ship as-is; the server cap is 8x our limit
        return;
      }
      if (sp.length > 1) {
        const mid = Math.ceil(sp.length / 2);
        emit(sp.slice(0, mid));
        emit(sp.slice(mid));
      } else {
        const span = sp[0]!;
        const half = Math.floor(span.len / 2);
        emit([{ id: span.id, len: half }]);
        emit([{ id: { peer: span.id.peer, counter: span.id.counter + half }, len: span.len - half }]);
      }
    };
    emit(spans);
    return out;
  }

  /** Replace the oversized queue head with its chunked equivalents.
   *  Intermediate chunks ack back to the span's FROM version, so a
   *  crash mid-sequence re-exports the whole span on resume (imports
   *  are idempotent); only the final chunk advances to the head's end
   *  version. */
  private chunkQueueHead(): void {
    const entry = this.outQueue[0]!;
    const chunks = this.exportChunks(entry.from, entry.version);
    const replacements = chunks.map((blob, i) => ({
      blob,
      version: i === chunks.length - 1 ? entry.version : entry.from,
      from: entry.from,
      chunked: true,
    }));
    this.outQueue.splice(0, 1, ...replacements);
    this.emitStatus();
  }

  private authNotified = false;
  /** The stream saw the relay refuse our credential (onAuthDead); cleared by
   *  the next hello. Gates presence posts while the stream is down. */
  private authDead = false;

  /** When the current run of credential refusals began (null: none). */
  private authRefusedSince: number | null = null;

  /** The relay refused our credential. Said to the user only once refusals
   *  have outlasted the grace window: a token being renewed or a relay
   *  restarting answers 401 for a moment and then heals on its own. */
  private noteAuthRefusal(): void {
    const now = Date.now();
    if (this.authRefusedSince === null) this.authRefusedSince = now;
    if (now - this.authRefusedSince >= this.authGraceMs) this.notifyAuthRejected();
  }

  /** A relay request was accepted: the credential works. */
  private noteAuthOk(): void {
    if (this.authRefusedSince !== null && this.sendRetryTimer !== null && !this.stopping) {
      // The credential works again: send now instead of serving out the
      // 30s cooldown a refused post set (a token renewal is a blip).
      clearTimeout(this.sendRetryTimer);
      this.sendRetryTimer = null;
      this.sendRetryMs = 1000;
      queueMicrotask(() => void this.drainQueue());
    }
    this.authRefusedSince = null;
    if (this.authNotified) {
      this.authNotified = false;
      this.callbacks.onAuthRecovered?.();
    }
  }

  /** Whether credential refusals have lasted past the grace window. */
  private authRefusedPastGrace(): boolean {
    return this.authRefusedSince !== null && Date.now() - this.authRefusedSince >= this.authGraceMs;
  }

  private notifyAuthRejected(): void {
    // A guest's refused pass ends the session with its own explanation
    // (handleAuthDead → onGuestAuthExpired); "fix your relay settings"
    // would be wrong advice for an invitee.
    if (this.authNotified || this.client.opts.guestAuth === true) return;
    this.authNotified = true;
    this.callbacks.onAuthRejected?.();
  }

  /** The stream saw two consecutive relay-confirmed 401/403s. For a
   *  GUEST-PASS session that's terminal: the pass is immutable, guests
   *  cannot re-mint one (host-only endpoint), and auth runs before the
   *  room lookup server-side — so the client can never even learn
   *  whether the room still exists. Retrying forever just churned
   *  presence/stream against week-expired passes all night (field
   *  observation 2026-08-28). Members keep today's behavior: notify
   *  once and let the stream retry at its ceiling, because an expired
   *  entitlement can quietly renew and heal the session. */
  private handleAuthDead(): void {
    this.authDead = true;
    this.noteAuthRefusal();
    // Even a guest pass gets the grace window: the stream re-reports every
    // later refusal, so an expired pass still ends the session — just not
    // on a relay's momentary hiccup.
    if (this.client.opts.guestAuth === true && this.authRefusedPastGrace()) {
      this.callbacks.onGuestAuthExpired?.();
      this.handleEnded();
    }
  }

  private emitStatus(): void {
    this.callbacks.onStatus?.({
      connected: this.connected,
      queuedUpdates: this.outQueue.length,
      relayReachable: this.relayReachable,
    });
  }

  private handleEnded(): void {
    if (this.ended) return;
    this.ended = true;
    if (this.inboundTimer) clearTimeout(this.inboundTimer);
    this.inboundTimer = null;
    this.inboundBuf = [];
    this.inboundSeqs = [];
    if (this.flushTimer) clearInterval(this.flushTimer);
    if (this.catchUpTimer) clearInterval(this.catchUpTimer);
    if (this.auditTimer) clearInterval(this.auditTimer);
    if (this.auditKickoff) clearTimeout(this.auditKickoff);
    if (this.sendRetryTimer) clearTimeout(this.sendRetryTimer);
    this.flushTimer = this.catchUpTimer = this.auditTimer = null;
    this.auditKickoff = null;
    this.sendRetryTimer = null;
    this.stream?.stop();
    this.stream = null;
    this.connected = false;
    this.callbacks.onEnded?.();
  }
}

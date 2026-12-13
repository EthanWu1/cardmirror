/**
 * Collaboration-session UI flows: start / join / copy-code / end,
 * wired to the ribbon commands, plus the status-bar chip. Lazily
 * imported (this module pulls the Loro wasm via collab-session).
 *
 * One session per window at a time, bound to the single-doc view. The
 * flows own the editor's collab seams (collab-hooks): while a session
 * is live they register the plugin source (Loro sync + undo manager),
 * the transaction tagger (stamps sync-origin on the binding's remote
 * transactions so read mode and the AI coordinator admit them), and
 * refresh the plugin stack through the injected reconfigure capability.
 *
 * Invite transport: the share code (clipboard) and, on desktop, sealed
 * pairing-mailbox invites (inviteStarredFlow / joinSessionWithCode via
 * the Receive pill's Join).
 */

import {
  createSoloSessionWatch,
  observeSoloSessionPresence,
  type SoloSessionWatch,
} from './solo-session.js';
import type { EditorView } from 'prosemirror-view';
import type { Node as PMNode } from 'prosemirror-model';
import {
  LoroUndoPlugin,
  createNodeFromLoroObj,
  loroSyncPluginKey,
  loroUndoPluginKey,
} from 'loro-prosemirror';
import { createUndoGuard } from './undo-guard.js';
import { settings } from '../settings.js';
import { showToast } from '../toast.js';
import { surfaceError } from '../error-surface.js';
import { warmCausalMarkIndex } from './causal-mark-heal.js';
import { RELAY_FIX_PATH } from '../relay-decline.js';
import { clearNotice, postNotice } from '../status-notices.js';
import { promptForText, promptForRouteChoice, confirmDialog, alertDialog } from '../text-prompt.js';
import { markSyncOrigin } from '../sync-origin.js';
import { readModePlugin } from '../read-mode-plugin.js';
import {
  registerCollabPluginSource,
  unregisterCollabPluginSource,
  setCollabTransactionTagger,
  setCollabCopresenceProvider,
  setCollabDiskWriterYield,
  markSharedDocDetached,
  setCollabJumpToPeer,
  notifyCollabCopresenceChange,
  setCollabCloseActions,
  setCollabHandoffProvider,
  setCollabSessionCountProvider,
  setCollabSessionUidsProvider,
  setCollabLiveRoomProbe,
  setCollabFocusChangeHandler,
  setCollabShareCodeGetter,
  setCollabInviteLinkGetter,
  setCollabViewCodeGetter,
  setCollabViewLinkGetter,
  setCollabChatToggle,
  collabRoomClaimKey,
} from './collab-hooks.js';
import { RoomsError, type RoomsClient } from './room-client.js';
import { getElectronHost } from '../host/index.js';
import { ensureBakedRelay, relayClient, relayClientWithGuestPass, relayClientWithViewPass, endRoomOnRelay } from './collab-relay.js';
import { buildJoinLink, parseJoinLinkHash } from './join-link.js';
import { relayClient as pairingRelayClient } from '../pairing/relay-client.js';
import { resolveStarredTarget } from '../pairing/send-to-starred.js';
import { buildRoomInviteItem, roomInviteFloor } from '../pairing/room-invite.js';
import { collabInvariantHealPlugin } from './collab-invariants.js';
import { causalMarkHealPlugin } from './causal-mark-heal.js';
import {
  installCommentsSync,
  COMMENTS_COMMIT_ORIGIN,
  type CommentsSyncHandle,
} from './collab-comments.js';
import { installChat, CHAT_COMMIT_ORIGIN, type ChatHandle } from './collab-chat.js';
import { createChatPanel, type ChatPanel, type ChatPanelSource } from './chat-panel.js';
import { LoroDoc, UndoManager } from 'loro-crdt';
import { schema } from '../../schema/index.js';
import type { SharedDocMetadata } from '../../native/index.js';
import { attachSessionPersistence, type PersistHandle } from './collab-persist.js';
import { attachSessionHistory, type HistoryHandle } from './collab-history.js';
import { installCursorPresence, type CursorsHandle } from './collab-cursors.js';
import { renderPresenceAvatars } from './presence-avatars.js';
import { collabRepairPlugin, lowestPeerIsLeader } from './collab-repair.js';
import {
  loadSessionRecord,
  deleteSessionRecord,
  loadPrefetch,
  deletePrefetch,
  saveRecentRoom,
  deleteRecentRoom,
} from './collab-store.js';
import { loadRejoinCandidates, pickSessionToJoin } from './rejoin-picker.js';
import { importRoomKey, decryptBlob, viewCodeFromShareCode, deriveDocClaim } from './collab-crypto.js';
import { resetSessionCommentIds } from '../comments-plugin.js';
import { collabEnabled } from './collab-gate.js';
import { decodeShareCode } from './collab-crypto.js';
import { CollabSession, configTextStyle } from './collab-session.js';
import { planLocalReplay } from './shared-doc-replay.js';
import { compareAppVersions } from '../relay-protocol.js';
import { appVersion } from '../install-info.js';

export interface CollabUiDeps {
  getView(): EditorView | null;
  refreshPlugins(): void;
  /** Why a session cannot be started on the focused document right
   *  now, or null when it can. Checked by `startSessionFlow`, the one
   *  entry every route passes through (the command, the session
   *  starter, and the Send pill's invite, which starts a session
   *  first). */
  startBlocked?(): string | null;
  /** The `DocRecord.uid` of the document this session is being started/joined
   *  for — captured at install so the binding plugins only ever attach to that
   *  one doc's view (multi-pane fusion guard). */
  getOwnerUid?(): string | null;
  /** Resolve a doc uid to its live view. A session binds its cursors/comments to
   *  its OWNER's view via this (not the focused view), so in multi-pane each
   *  doc's presence renders in its own pane. Falls back to the focused view. */
  getViewForUid?(uid: string): EditorView | null;
  /** Rebuild the plugin stack of the doc with `uid` (its own view — NOT the
   *  focused one). Session-END paths use this so an unfocused owner pane
   *  doesn't keep dead collab plugins. Falls back to refreshPlugins(). */
  refreshPluginsForUid?(uid: string): void;
  /** Swap THIS window's editor to a fresh unsaved doc for a joined
   *  session — must never spawn a window (the binding installs into the
   *  current view; a spawned window would never get it — field bug on
   *  desktop, 2026-07-03). Resolves false if the user cancelled out of
   *  overwriting unsaved edits. */
  newSessionDoc(): boolean | Promise<boolean>;
  /** Name the (unsaved) session doc in this window: window title, the
   *  filename chip, and the save-as default. Joiners get the host's
   *  title through the room's meta map — without this the window and
   *  the Sessions list just say "collaboration session" (field bug,
   *  2026-07-03). */
  setDocTitle?(title: string): void;
  /** Desktop multi-window: when the current window has a real doc open (not
   *  the disposable starter), spawn a NEW window to host the joined session
   *  and return true — the caller then aborts, and the spawned window runs
   *  the full join itself (so the session + Loro binding land together,
   *  never stranded). Returns false to join in THIS window (starter open, or
   *  single-window / web). */
  spawnJoinWindow?(shareCode: string): boolean;
  /** Record (or clear) the shared-doc room pointer on the doc `uid` — the
   *  persistent room its `.cmir` joins on open. */
  setSharedDocForUid?(uid: string, sharedDoc: SharedDocMetadata | null): void;
  /** Set a newly hosted room's pointer on `uid`'s doc AND write it into its
   *  `.cmir` now: a partner can only auto-join once the file carries it. */
  persistSharedDocForUid?(uid: string, sharedDoc: SharedDocMetadata): void | Promise<void>;
  /** The room pointer `uid`'s doc carries now. A background connect stops
   *  once the doc no longer carries the one it was started for (Save As or a
   *  conflicted copy dropped it). */
  sharedDocForUid?(uid: string): SharedDocMetadata | null;
  /** `uid`'s shared doc will not reach its room in this window (see
   *  markSharedDocDetached): turn its autosave off — it must never write the
   *  shared file now. */
  detachSharedDocForUid?(uid: string): void;
}

/** One live co-editing session, owned by a single open doc (the map key). A
 *  multi-pane window can hold several — one per doc. */
interface ActiveSession {
  session: CollabSession;
  shareCode: string;
  ownerUid: string;
  cursors: CursorsHandle;
  commentsSync: CommentsSyncHandle;
  /** Partner chat (a `chat` list in the session doc — see collab-chat.ts). */
  chat: ChatHandle;
  chatUnsub: () => void;
  /** This session's own doc view (multi-pane: its pane, not the focused one). */
  ownerView: () => EditorView | null;
  persist: PersistHandle;
  /** Session-history writer ({roomId}.cmir-history). Disposed at
   *  teardown but its FILE is always retained — unlike the session
   *  record, which is deleted on Leave/End/tombstone. */
  history: HistoryHandle;
  wakeCleanup: () => void;
  /** Tracks how long this session has been alone, so a session nobody joined
   *  (or everyone left) shuts itself down instead of syncing to no one. */
  soloWatch: SoloSessionWatch;
  autoEndingSolo: boolean;
  /** Removes the pagehide goodbye/flush hook. */
  unloadCleanup: () => void;
  /** Unsubscribe the meta-map (title) watcher installed by installSeams. */
  metaUnsub: () => void;
  /** Spectators in the room, per the relay's last `w` frame / hello. */
  watchers: number;
  /** Latest connection status for THIS session. The shared status-bar chip only
   *  ever reflects the focused doc's session; storing status per session lets
   *  each multi-pane slot footer render its own visible doc's state. */
  lastStatus: SessionStatus | null;
  offlineSince: number | null;
  offlineTimer: ReturnType<typeof setTimeout> | null;
  /** Presence has gone out since the relay first answered (see onStatus). */
  announced: boolean;
  /** The shared-file writer role to keep while cut off from the room (see
   *  diskWriterFor): set at every contact, cleared by collabYieldDiskWriter. */
  writerWhenCutOff: boolean;
  /** Until this time the window does not claim the disk-writer role (see
   *  diskWriterFor): set on joining and on every return to contact. */
  writerSettleUntil: number;
  /** Container-safe undo ledger (undo-guard.ts); disposed at teardown. */
  undoGuardDispose: () => void;
}

const sessions = new Map<string, ActiveSession>();

/** A session's sync status. `relayReachable`: the live stream is down but the
 *  relay answers REST, so edits still sync by polling — not "offline". */
type SessionStatus = { connected: boolean; queuedUpdates: number; relayReachable?: boolean };

/** Commit origin for session meta-map writes (title publishing) — excluded
 *  from the session UndoManager alongside comment writes, so Ctrl+Z never
 *  un-publishes the shared title. */
const META_COMMIT_ORIGIN = 'cm-meta';

/** Focused doc's uid — set by the editor host so no-deps UI helpers (chip,
 *  presence, copy-code, invite) can find the session the user is looking at. */
let focusedUidResolver: (() => string | null) | null = null;
export function setCollabFocusResolver(fn: (() => string | null) | null): void {
  focusedUidResolver = fn;
}

/** Resolve a doc uid → its display filename, set by the host so no-deps helpers
 *  (invite, persist label) and the start flow name a session after its OWNER
 *  doc rather than `document.title` — which in multi-pane is every open doc
 *  joined by " · ". */
let docTitleResolver: ((uid: string) => string | null) | null = null;
export function setCollabDocTitleResolver(fn: ((uid: string) => string | null) | null): void {
  docTitleResolver = fn;
}

/** Resolve a doc uid → its persistent docId (null before first save).
 *  The persistence manager stamps it into the session record so the
 *  open-from-disk path can match a file back to its session. */
let docIdResolver: ((uid: string) => string | null) | null = null;
export function setCollabDocIdResolver(fn: ((uid: string) => string | null) | null): void {
  docIdResolver = fn;
}

/** Whether a session for `roomId` is live in THIS window. */
export function roomLiveInWindow(roomId: string): boolean {
  for (const s of sessions.values()) if (s.session.roomId === roomId) return true;
  return false;
}

/** The session owned by `uid`, or null. */
function sessionFor(uid: string | null | undefined): ActiveSession | null {
  return uid != null ? sessions.get(uid) ?? null : null;
}

/** Whether `sess`'s window writes its shared `.cmir` to disk. One peer does
 *  while the doc is co-edited: the lowest peer among those present (the same
 *  election the repair pass uses). Cut off from the room, a peer keeps the
 *  role it held at its last contact only if it was alone then — a partner who
 *  can still reach the room takes over once this peer drops out of its
 *  presence, while a lone writer keeps its file current through a wifi drop
 *  or a sleep. Every reachable call refreshes that memory. */
function diskWriterFor(sess: ActiveSession): boolean {
  const st = sess.lastStatus;
  if (st && !st.connected && !st.relayReachable) return sess.writerWhenCutOff;
  // Settling: right after a join (or a return to contact) presence has not
  // arrived yet in either direction, so every peer would see itself alone
  // and claim the role — two writers racing the same synced file. Claim
  // nothing until presence has had time to cross both ways; the partner
  // already writing keeps writing meanwhile.
  // (The cut-off memory is left as it was: a lone writer whose wifi flaps
  // keeps the file current through the next drop.)
  if (Date.now() < sess.writerSettleUntil) return false;
  const others = sess.cursors.visiblePeers();
  const writer = lowestPeerIsLeader(sess.session.loroDoc.peerIdStr, others);
  sess.writerWhenCutOff = writer && others.length === 0;
  return writer;
}

/** How long a joining (or reconnecting) window holds off the disk-writer
 *  role: presence is announced the moment the stream connects and the relay
 *  fans it out at once, so a few seconds covers both directions. */
let writerSettleMs = 5_000;
export function __setWriterSettleMsForTests(ms: number | null): void {
  writerSettleMs = ms ?? 5_000;
}

/** Timing overrides for every session the UI flows create (tests compress
 *  backoffs, grace windows and poll cadences so a soak runs in seconds). */
type SessionTuning = Partial<
  Pick<
    Parameters<typeof CollabSession.join>[0],
    | 'flushMs'
    | 'catchUpMs'
    | 'minBackoffMs'
    | 'maxBackoffMs'
    | 'resetAfterMs'
    | 'stallMs'
    | 'sendStuckAfter'
    | 'sendStuckMinMs'
    | 'authGraceMs'
    | 'crowdedAfterMs'
    | 'auditDelayMs'
    | 'receiveBatchMs'
  >
>;
let sessionTuning: SessionTuning = {};
export function __setSessionTuningForTests(t: SessionTuning | null): void {
  sessionTuning = t ?? {};
}

// Feed the multi-pane shell's per-slot footers: each slot paints the copresence
// of ITS visible doc's session (or nothing when that doc isn't in a session).
setCollabCopresenceProvider((uid) => {
  const sess = sessionFor(uid);
  if (!sess) return null;
  const connected = sess.lastStatus?.connected ?? true;
  const polling = !connected && sess.lastStatus?.relayReachable === true;
  const { label, detail } = collabStatusLabel(
    sess.lastStatus ?? { connected: true, queuedUpdates: 0 },
    {
      watching: sess.session.role === 'spectator',
      offlineForMs: sess.offlineSince != null ? Date.now() - sess.offlineSince : undefined,
    },
  );
  return {
    statusLabel: label,
    statusDetail: detail,
    role: sess.session.role,
    // Before the first onStatus, assume connected (start() flushes immediately);
    // the flows also stamp lastStatus so an offline join/resume reads correctly.
    connected,
    polling,
    diskWriter: diskWriterFor(sess),
    queued: sess.lastStatus?.queuedUpdates ?? 0,
    peers: sess.cursors.presence().map((p) => ({ peer: p.peer, name: p.name, color: p.color, self: p.self })),
    watchers: sess.watchers,
    chatUnread: sess.chat.unreadCount(),
  };
});
// A pane footer's status label opens that doc's chat (focus follows the
// footer's slot first, in the shell, so the panel shows the right session).
setCollabChatToggle((uid, focus) => toggleChatFlow(uid, focus));
// A pane footer's profile circle jumps to that partner's cursor in ITS doc.
setCollabJumpToPeer((uid, peer) => sessionFor(uid)?.cursors.jumpToPeer(peer) ?? false);

// A cut-off writer's save found the shared file rewritten meanwhile: a partner
// who can reach the room writes it now — stop writing until back in contact.
setCollabDiskWriterYield((uid) => {
  const sess = sessionFor(uid);
  if (sess) sess.writerWhenCutOff = false;
});

// Close-time actions for a co-edited doc, called by the always-loaded close
// paths (multi-pane shell + single-doc) via collab-hooks. Registered once here.
setCollabCloseActions({
  keepResumable: (uid) => closeKeepResumableSession(uid),
  endOrLeave: (uid) => closeEndOrLeaveSession(uid),
});

// Mode-switch hand-off: flush every live session's record (so unsynced edits
// survive the toggle's reload) and report {uid, roomId} so the post-reload flow
// can auto-resume each into the doc that reopens under its uid.
setCollabHandoffProvider(async () => {
  const list = [...sessions.values()].map((s) => ({ uid: s.ownerUid, roomId: s.session.roomId }));
  // The record AND the history file: history's only other reload hook is
  // the fire-and-forget pagehide write, which a fast teardown cuts off
  // mid-write — the same reason persist is flushed here (2026-09-01
  // review, PH-A5).
  await Promise.all(
    [...sessions.values()].flatMap((s) => [s.persist.flush(), s.history.flush()]),
  );
  return list;
});
setCollabSessionCountProvider(() => sessions.size);
setCollabSessionUidsProvider(() => [...sessions.keys()]);
setCollabLiveRoomProbe((roomId) =>
  [...sessions.values()].some((s) => s.session.roomId === roomId),
);
setCollabFocusChangeHandler(() => {
  refreshChipForFocus();
  // Three-pane: the chat panel follows the focused doc's session.
  safeChatRefresh();
});

// Cross-window live-session claims. Desktop rides the duplicate-open
// path registry in main; web (Phase 3) rides the WEB LOCKS API — an
// exclusive lock named by the claim key, held for the tab's lifetime
// (the browser releases it automatically when the tab dies, crash
// included, which is exactly the lifetime a claim should have).
// All three are best-effort and swallow everything: an old preload, a
// lockless browser, or a test harness must not break session flows.
const webHeldClaims = new Map<string, () => void>();

function claimRoom(roomId: string): void {
  const key = collabRoomClaimKey(roomId);
  try {
    const electron = getElectronHost();
    if (electron) {
      void electron.openPathRegister(key).catch(() => {});
      return;
    }
    if (webHeldClaims.has(key) || typeof navigator.locks?.request !== 'function') return;
    void navigator.locks
      .request(key, { mode: 'exclusive', ifAvailable: true }, (lock) => {
        // null = another tab holds it. We proceed unclaimed (the join
        // guard runs BEFORE the session starts; this path is reached
        // only for sessions already being created here).
        if (!lock) return undefined;
        return new Promise<void>((resolve) => {
          webHeldClaims.set(key, resolve);
        });
      })
      .catch(() => {});
  } catch {
    /* API absent — no cross-window guard, sessions still work */
  }
}
function releaseRoomClaim(roomId: string): void {
  const key = collabRoomClaimKey(roomId);
  try {
    const electron = getElectronHost();
    if (electron) {
      void electron.openPathRelease(key).catch(() => {});
      return;
    }
    webHeldClaims.get(key)?.();
    webHeldClaims.delete(key);
  } catch {
    /* API absent */
  }
}
async function roomLiveElsewhere(roomId: string): Promise<boolean> {
  const key = collabRoomClaimKey(roomId);
  try {
    const electron = getElectronHost();
    if (electron) {
      return (await electron.openPathCheck(key))?.takenByOther ?? false;
    }
    if (typeof navigator.locks?.query !== 'function') return false;
    const held = (await navigator.locks.query()).held ?? [];
    return held.some((l) => l.name === key) && !webHeldClaims.has(key);
  } catch {
    return false;
  }
}

/** The session the shared chip / no-deps flows act on: the focused doc's, or —
 *  when focus isn't resolvable (or that doc has no session) — the sole session
 *  if there's exactly one. (A later step adds a per-slot footer so every
 *  session's status shows at once; until then the single chip follows focus.) */
function chipSession(): ActiveSession | null {
  return (
    sessionFor(focusedUidResolver?.() ?? null) ??
    (sessions.size === 1 ? [...sessions.values()][0]! : null)
  );
}

/** The session UI ACTIONS act on (copy code, invite starred): STRICTLY the
 *  focused doc's session. The sole-session fallback applies only when focus is
 *  unresolvable (no resolver registered — bare single-pane); falling back while
 *  the user is LOOKING at a session-less doc invited partners into a different
 *  doc's session (audit find, 2026-07-10). Display (chipSession) keeps the
 *  fallback — showing the one live session is fine; acting on it is not. */
function actionSession(): ActiveSession | null {
  const focused = focusedUidResolver?.() ?? null;
  if (focused != null) return sessionFor(focused);
  return sessions.size === 1 ? [...sessions.values()][0]! : null;
}

// The Send pill's session action ("Start session" vs "Copy session
// code") keys off the FOCUSED doc's live session — an action, so it
// uses actionSession(), never the display fallback (see above).
setCollabShareCodeGetter(() => actionSession()?.shareCode ?? null);
setCollabInviteLinkGetter(() => {
  const s = actionSession();
  if (!s) return null;
  return buildJoinLink({ shareCode: s.shareCode, guestPass: s.session.guestPass });
});
// Spectator invites: the view code is the share code's twin (any
// participant may hand it out); the view LINK also needs the room's view
// pass, which hosts hold from create and joiners fetch at install — null
// until then (the Send pill hides "Copy view link" meanwhile).
setCollabViewCodeGetter(() => {
  const s = actionSession();
  return s ? viewCodeFromShareCode(s.shareCode) : null;
});
setCollabViewLinkGetter(() => {
  const s = actionSession();
  if (!s || !s.session.viewPass) return null;
  const viewCode = viewCodeFromShareCode(s.shareCode);
  return viewCode ? buildJoinLink({ shareCode: viewCode, guestPass: s.session.viewPass }) : null;
});

function chipEl(): HTMLElement | null {
  return document.getElementById('collab-chip');
}

/** The one co-editing status a user sees. Four calm states, and never a
 *  popup for any of them — the session heals itself from every one:
 *   - Live: connected, everything sent.
 *   - Syncing…: edits on their way, a reconnect in progress, or the live
 *     connection is down while the relay still answers (edits still flow).
 *   - Offline — reconnecting: the relay can't be reached at all (edits are
 *     kept here and sent when it comes back).
 *   - Watching: a view-only seat (same three states underneath).
 *  `offlineForMs`: how long the session has been cut off. A blip shorter
 *  than OFFLINE_LABEL_DELAY_MS (a wake, a wifi hand-off, a relay restart)
 *  reads as Syncing, not Offline. */
export type CollabStatusLabel = 'Live' | 'Syncing…' | 'Offline — reconnecting' | 'Watching';

export function collabStatusLabel(
  status: SessionStatus,
  opts: { watching?: boolean; offlineForMs?: number } = {},
): { label: CollabStatusLabel; detail: string } {
  const q = status.queuedUpdates;
  const waiting = q > 0 ? `${q} change${q === 1 ? '' : 's'} waiting to send. ` : '';
  const cutOff = !status.connected && !status.relayReachable;
  if (cutOff && (opts.offlineForMs ?? Infinity) >= offlineLabelDelayMs) {
    return {
      label: 'Offline — reconnecting',
      detail: `${waiting}Your edits are kept on this computer and sent automatically when the connection is back.`,
    };
  }
  if (opts.watching) {
    return { label: 'Watching', detail: 'You are watching this document live. You can’t edit it.' };
  }
  if (status.connected && q === 0) {
    return { label: 'Live', detail: 'Connected. Everyone sees your edits as you type.' };
  }
  return {
    label: 'Syncing…',
    detail: `${waiting}${status.connected ? '' : 'Reconnecting. '}Edits keep syncing in the background.`,
  };
}

/** How long a session must be cut off before the chip says Offline. */
let offlineLabelDelayMs = 8_000;
export function __setOfflineLabelDelayMsForTests(ms: number | null): void {
  offlineLabelDelayMs = ms ?? 8_000;
}

function updateChip(status: SessionStatus | null): void {
  const chip = chipEl();
  if (!chip) return;
  if (!status) {
    chip.hidden = true;
    chip.replaceChildren();
    return;
  }
  chip.hidden = false;
  const cs = chipSession();
  const watching = cs?.session.role === 'spectator';
  const offlineForMs = cs?.offlineSince != null ? Date.now() - cs.offlineSince : undefined;
  const { label: stateLabel, detail } = collabStatusLabel(status, { watching, offlineForMs });
  let text: string = stateLabel;
  // Spectators post no cursor, so they appear as a count, not a dot.
  const n = cs?.watchers ?? 0;
  if (n > 0) text += ` · ${n} watching`;
  chip.title = detail;
  chip.dataset['collabState'] = stateLabel;
  // Chip = a text label + a presence-dots strip (kept as stable children so
  // the dots can refresh on their own timer without rebuilding the label).
  let label = chip.querySelector('.pmd-collab-chip-label');
  let dots = chip.querySelector('.pmd-collab-chip-dots');
  if (!(label instanceof HTMLElement) || !(dots instanceof HTMLElement)) {
    chip.replaceChildren();
    // The label is the chat button: status word + unread badge.
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pmd-collab-chip-label';
    btn.addEventListener('click', () => toggleChatFlow());
    const word = document.createElement('span');
    word.className = 'pmd-collab-chip-text';
    const badge = document.createElement('span');
    badge.className = 'pmd-chat-unread';
    badge.hidden = true;
    btn.append(word, badge);
    label = btn;
    chip.appendChild(label);
    dots = document.createElement('span');
    dots.className = 'pmd-collab-chip-dots';
    chip.appendChild(dots);
  }
  const word = label.querySelector('.pmd-collab-chip-text');
  if (word) word.textContent = text;
  renderChatBadge(label.querySelector('.pmd-chat-unread'), cs?.chat.unreadCount() ?? 0);
  (label as HTMLElement).title = `${detail}\nClick to open the session chat.`;
  renderPresenceDots(dots as HTMLElement);
}

/** Unread-count badge (status-bar chip and pane footers share the look). */
export function renderChatBadge(badge: Element | null, count: number): void {
  if (!(badge instanceof HTMLElement)) return;
  badge.hidden = count <= 0;
  badge.textContent = count > 99 ? '99+' : String(count);
  badge.setAttribute('aria-label', `${count} unread chat message${count === 1 ? '' : 's'}`);
}

// ---- Partner chat panel (one per window; shows the focused doc's session) ----

let chatPanel: ChatPanel | null = null;

function chatSourceFor(sess: ActiveSession): ChatPanelSource {
  return {
    key: sess.ownerUid,
    chat: sess.chat,
    loroDoc: sess.session.loroDoc,
    title: () => sessionDocTitle(sess.ownerUid) || sharedDocTitle(sess.session) || 'Untitled',
    selfPeer: () => sess.session.loroDoc.peerIdStr,
    view: () => sess.ownerView(),
    nameFor: (peer) => {
      const p = sess.cursors.presence().find((x) => x.peer === peer);
      return p ? p.name : null;
    },
  };
}

/** Refresh the panel; a failure here (bad partner data) must never break the
 *  caller — the pane-focus path runs inside setActiveView. */
function safeChatRefresh(): void {
  try {
    chatPanel?.refresh();
  } catch (e) {
    console.warn('[collab-chat] panel refresh failed', e);
  }
}

function ensureChatPanel(): ChatPanel {
  chatPanel ??= createChatPanel({
    current: () => {
      const s = actionSession();
      return s ? chatSourceFor(s) : null;
    },
    onUnreadChange: () => repaintChatBadges(),
  });
  return chatPanel;
}

function repaintChatBadges(): void {
  const cs = chipSession();
  renderChatBadge(chipEl()?.querySelector('.pmd-chat-unread') ?? null, cs?.chat.unreadCount() ?? 0);
  notifyCollabCopresenceChange();
}

/** Command / chip / footer: open or close the session chat. */
/** `uid` + `focus` (a pane footer): what the panel showed is read BEFORE
 *  `focus` moves to that pane — focusing re-points the open panel at the
 *  pane's session, after which "is it showing this doc?" is always yes and a
 *  click meant to switch the panel would close it. */
export function toggleChatFlow(uid: string | null = null, focus?: () => void): void {
  const panel = ensureChatPanel();
  const wasShowing = panel.showingKey();
  focus?.();
  if (!panel.isOpen() && !actionSession()) {
    showToast('Chat is available while this document is in a co-editing session.');
    return;
  }
  // A pane footer of a DIFFERENT session than the one shown: switch to it
  // rather than closing.
  if (panel.isOpen() && uid !== null && wasShowing !== uid) {
    panel.open({ focusInput: true });
    return;
  }
  panel.toggle();
}

/** A session's chat changed (local send or partner message). */
function onChatChange(sess: ActiveSession): void {
  if (chatPanel?.isOpen() && actionSession() === sess) safeChatRefresh();
  repaintChatBadges();
}

/** One profile circle per person in the room (hover for the name); a
 *  partner's circle jumps to their cursor. The renderer skips the DOM rebuild
 *  when the roster is unchanged (the 3s presence timer and every chip update
 *  land here). */
function renderPresenceDots(container: HTMLElement): void {
  renderPresenceAvatars(container, chipSession()?.cursors.presence() ?? [], jumpToPresencePeer);
}

/** Jump to a partner's cursor in the chip's session (resolved at click time,
 *  so a focus change between render and click acts on the doc now shown). */
function jumpToPresencePeer(peer: string): void {
  const sess = chipSession();
  if (sess && !sess.cursors.jumpToPeer(peer)) showToast('No active cursor for that person yet');
}

/** Re-render just the dots (peers join/leave/expire between chip updates). */
function refreshPresenceDots(): void {
  const dots = chipEl()?.querySelector('.pmd-collab-chip-dots');
  if (dots instanceof HTMLElement) renderPresenceDots(dots);
  checkSoloSessions();
}

/** A "connected" stream that has heard nothing — not even the relay's 25s
 *  heartbeat — for this long is probably half-open, and an empty presence
 *  list on it proves nothing about who is still in the room. */
const SOLO_STREAM_SILENT_MS = 30_000;

function sessionStatusForSolo(sess: ActiveSession): { connected: boolean; queuedUpdates: number } {
  return {
    connected:
      (sess.lastStatus?.connected ?? true) && sess.session.streamSilentMs() < SOLO_STREAM_SILENT_MS,
    queuedUpdates: sess.session.queuedUpdates,
  };
}

function checkSoloSessions(now = Date.now()): void {
  for (const sess of sessions.values()) checkSoloSession(sess, now);
}

/** End a session that has been alone past the grace window. A DURABLE document
 *  is exempt: it is meant to outlive its participants, so being alone in one is
 *  normal rather than a stranded session.
 *
 *  Only the HOST auto-ends, and only once its partners explicitly LEFT: a
 *  host never leaves without tombstoning the room, so a participant that
 *  finds itself alone is looking at a host that slept, lost Wi-Fi, reloaded
 *  or parked the doc — all of which come back. */
function checkSoloSession(sess: ActiveSession, now = Date.now()): void {
  if (sess.session.durableRoom) return;
  if (sess.session.role !== 'host') return;
  if (sess.autoEndingSolo) return;
  const shouldEnd = observeSoloSessionPresence(
    sess.soloWatch,
    sess.cursors.presence(),
    sessionStatusForSolo(sess),
    sess.cursors.partnersLeftExplicitly(now),
    now,
  );
  if (!shouldEnd) return;
  sess.autoEndingSolo = true;
  void autoEndSoloSession(sess).finally(() => {
    const live = sessionFor(sess.ownerUid);
    if (live === sess) sess.autoEndingSolo = false;
  });
}

async function autoEndSoloSession(sess: ActiveSession): Promise<void> {
  if (!sessions.has(sess.ownerUid)) return;
  const ownerUid = sess.ownerUid;
  const wasHost = sess.session.role === 'host';
  if (!(await endOrLeaveSession(sess))) {
    // The tombstone failed and the session was restarted (with a toast).
    // stop()/start() never flip lastStatus, so the armed watch would retry
    // — stop, failed delete, start, toast — on every 3s presence tick.
    sess.soloWatch = createSoloSessionWatch();
    return;
  }
  if (sessions.has(ownerUid)) return;
  showToast(
    wasHost
      ? 'Co-editing ended because only you were left in the session'
      : 'Co-editing stopped because only you were left in the session',
  );
}

let presenceTimer: ReturnType<typeof setInterval> | null = null;


/** Stamp the Loro binding's own transactions as sync-origin: both the
 *  remote-update imports and the init-time content replace carry the
 *  binding's meta, and neither is a user edit — read mode and the AI
 *  coordinator must admit them (rejection desyncs editor from CRDT). */
function collabTagger(tr: Parameters<typeof markSyncOrigin>[0]): void {
  if (tr.getMeta(loroSyncPluginKey) !== undefined || tr.getMeta(loroUndoPluginKey) !== undefined) {
    markSyncOrigin(tr);
  }
}


/** The page is going away — a web tab close or reload, a desktop reload.
 *  Desktop's close flow already said goodbye and drained (and awaited
 *  both) before the window unloads, so there this is an idempotent
 *  leftover; on the web it is the ONLY chance: there is no close flow,
 *  and a plain fetch started during unload is cancelled by the browser.
 *  Both requests go keepalive. Best-effort by nature — the persist record
 *  re-sends unsent ops on resume, and partners expire a silent caret. */
function installUnloadHooks(session: CollabSession, cursors: CursorsHandle): () => void {
  const onPageHide = (e: PageTransitionEvent): void => {
    cursors.farewell({ keepalive: true });
    session.flushForUnload();
    // Free the relay's stream slot synchronously: an unload handler never
    // gets to run an awaited teardown, and a socket left for the OS to reap
    // keeps counting against the room's participant cap (see
    // releaseForUnload). A page entering the back/forward cache may come
    // back, so it keeps its session.
    if (!e.persisted) session.releaseForUnload();
  };
  window.addEventListener('pagehide', onPageHide);
  return () => window.removeEventListener('pagehide', onPageHide);
}

/** Wake-from-sleep / network-return hooks (M3): a resumed laptop's
 *  stream socket is silently dead until timeouts notice — restart it
 *  the moment the OS tells us. Desktop: powerMonitor via the host
 *  seam; both editions: the browser 'online' event. */
function installWakeHooks(session: CollabSession): () => void {
  const onOnline = (): void => session.restart();
  window.addEventListener('online', onOnline);
  const offResume = getElectronHost()?.onPowerResumed?.(() => session.restart()) ?? null;
  // A throttled background tab is exactly where a socket goes stale
  // unnoticed; coming back to the tab is a wake too — but on the web
  // that is every Cmd-Tab, so it reconnects only if the stream is
  // actually stale or sitting out a backoff (web audit 2026-09-04: an
  // unconditional restart() aborted a healthy stream on every tab
  // return). Sleep and network-return keep the unconditional restart:
  // those sockets are dead in practice. ensureLive() also catches up and
  // drains right away when the stream is down, so edits made while the
  // window was backgrounded flow on return instead of on the next tick.
  const onVisible = (): void => {
    if (document.visibilityState === 'visible') session.ensureLive();
  };
  document.addEventListener('visibilitychange', onVisible);
  return () => {
    window.removeEventListener('online', onOnline);
    document.removeEventListener('visibilitychange', onVisible);
    offResume?.();
  };
}

/** Build a session's seams, register it, and return the ActiveSession. The
 *  cursors/comments bind to the OWNER's view (not focus) so each doc's presence
 *  renders in its own pane. Window-level seams (tagger, presence timer, comment-
 *  id mode) are shared across every live session and retired in `teardownSession`
 *  when the last one ends. `ownerUid` is the map key (the focused doc at start). */
/** `ownerUid` is the map key and the doc the seams bind into. It is passed in
 *  (not re-read from `deps.getOwnerUid()` here) because every caller has already
 *  awaited a confirm dialog and/or a relay round-trip by this point: re-reading
 *  focus now would bind the session onto whatever doc the user has since clicked
 *  into. Callers capture it at the moment that fixes the target — start: the
 *  focused doc when Start was chosen; join/resume: the freshly-created session
 *  doc right after newSessionDoc(). */
/** Full-screen "working…" veil for the synchronous CRDT freezes a big
 *  document forces: hosting seeds the whole doc into the CRDT (~36s
 *  measured on a 6.7MB master) and joining materializes it back
 *  (~10s). Neither can yield mid-work, so the honest thing is a
 *  painted banner before the freeze starts. The 30ms wait is what
 *  lets it PAINT — returning the cleanup so callers `finally` it
 *  (via setTimeout(0), which FIFO-orders removal after the binding's
 *  own deferred init freeze). */
async function sessionPrepOverlay(text: string): Promise<() => void> {
  const overlay = document.createElement('div');
  overlay.className = 'pmd-bulk-overlay pmd-session-prep';
  const card = document.createElement('div');
  card.className = 'pmd-session-prep-card';
  card.textContent = text;
  overlay.appendChild(card);
  document.body.appendChild(overlay);
  // Escape hatch: if the flow that owns the release is ever interrupted
  // between here and its finally, a modal veil must not be permanent.
  const failsafe = setTimeout(() => overlay.remove(), 120_000);
  await new Promise((r) => setTimeout(r, 30));
  return () => {
    clearTimeout(failsafe);
    overlay.remove();
  };
}

function installSeams(
  session: CollabSession,
  deps: CollabUiDeps,
  shareCode: string,
  ownerUid: string,
  opts?: { fresh?: boolean },
): ActiveSession {
  const ownerView = (): EditorView | null =>
    (ownerUid ? deps.getViewForUid?.(ownerUid) ?? null : null) ?? deps.getView();
  // One shared tagger stamps ANY binding transaction (keyed off the Loro plugin
  // meta), so it serves every session; installed while ≥1 is live.
  setCollabTransactionTagger(collabTagger);
  const wakeCleanup = installWakeHooks(session);
  const commentsSync = installCommentsSync(session.loroDoc, ownerView);
  // Recent rooms: kept past a Leave so Join session can offer a rejoin.
  rememberRecentRoom(session, shareCode, sessionDocTitle(ownerUid) || sharedDocTitle(session));
  // M3: crash-surviving session record (home-screen Sessions list resumes it).
  const persist = attachSessionPersistence(
    session,
    shareCode,
    () => sessionDocTitle(ownerUid) || sharedDocTitle(session),
    () => docIdResolver?.(ownerUid) ?? null,
    { onFailure: (n) => noteWriterFailure('collab-persist-failing', 'crash-resume record', n) },
  );
  // Recover Previous Version's durable record: full-history snapshots
  // that survive session end (deliberately including a remote
  // tombstone — an attacker ending the session must not destroy it).
  // Build the causal-heal history index at idle rather than inside the
  // first remote frame's appendTransaction (a full op-log decode on a
  // big doc). Idempotent; the plugin rebuilds on demand regardless.
  const idle = (fn: () => void): void => {
    const ric = (window as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number })
      .requestIdleCallback;
    if (ric) ric(fn, { timeout: 5000 });
    else setTimeout(fn, 1500);
  };
  idle(() => warmCausalMarkIndex(session.loroDoc));
  const history = attachSessionHistory(
    session,
    () => sessionDocTitle(ownerUid) || sharedDocTitle(session),
    undefined,
    { onFailure: (n) => noteWriterFailure('collab-history-failing', 'session history', n) },
  );
  const cursors = installCursorPresence(session, ownerView);
  const unloadCleanup = installUnloadHooks(session, cursors);
  // Partner chat: same doc, same encryption, same offline queue. Our name and
  // color are the presence ones (self is always first in presence()).
  const chat = installChat(session.loroDoc, {
    self: () => {
      const me = cursors.presence()[0]!;
      return { peer: session.loroDoc.peerIdStr, name: me.name, color: me.color };
    },
    readOnly: session.readOnly,
  });
  // One shared timer refreshes the focused session's chip dots AND every slot
  // footer's copresence (peers join/leave/expire between status updates).
  if (presenceTimer === null)
    presenceTimer = setInterval(() => {
      refreshPresenceDots();
      // Keep each session's last-contact writer memory current — nothing
      // else may ask between now and a sudden disconnect (single-doc has
      // no footers polling copresence).
      for (const s of sessions.values()) diskWriterFor(s);
      notifyCollabCopresenceChange();
    }, 3000);
  // Comment-id allocation is per-doc now (the host's resolver tests each doc's
  // session state), so nothing to toggle on here — a co-edited doc's new
  // comments get random ids to avoid two peers colliding on the counter.
  // Live title adoption: the host may (re)name the doc mid-session —
  // a session started on an untitled doc was permanently nameless in
  // every joiner window before this, because the title was read exactly
  // once at join/resume. Hosts never adopt (their local filename is the
  // source of truth the republish flows FROM).
  const metaUnsub = session.loroDoc.getMap('meta').subscribe((e) => {
    if (e.by === 'local' || session.role === 'host') return;
    queueMicrotask(() => adoptSharedTitle(deps, session));
  });
  const sess: ActiveSession = {
    session,
    shareCode,
    ownerUid,
    cursors,
    commentsSync,
    chat,
    chatUnsub: () => {},
    ownerView,
    persist,
    history,
    wakeCleanup,
    unloadCleanup,
    metaUnsub,
    soloWatch: createSoloSessionWatch(),
    autoEndingSolo: false,
    watchers: 0,
    lastStatus: null,
    offlineSince: null,
    offlineTimer: null,
    announced: false,
    writerWhenCutOff: false,
    // A room this window just created has nobody else in it yet; any other
    // arrival (join, resume) may be walking in on a partner who already
    // writes the file — wait for presence before claiming the role.
    writerSettleUntil: opts?.fresh ? 0 : Date.now() + writerSettleMs,
    undoGuardDispose: () => undoGuard.dispose(),
  };
  sessions.set(ownerUid, sess);
  sess.chatUnsub = chat.subscribe(() => onChatChange(sess));
  // Bound to its room again (an explicit rejoin of a recovered copy).
  markSharedDocDetached(ownerUid, false);
  // Editors fetch the room's view pass once so "Copy view link" / spectate
  // invites work from any seat, not just the host's. Fire-and-forget: the
  // getters read session.viewPass lazily; a relay without spectators
  // yields null and the view-link affordances stay hidden.
  if (session.role !== 'spectator' && !session.viewPass) {
    void session.ensureViewPass().catch(() => {});
  }
  // Cross-window live-session claim: while this session is live, other
  // windows' Sessions rows (and join-by-code) refuse the same room and focus
  // this window instead — same registry as the duplicate-file-open guard.
  // Best-effort; released in teardownSession (and by main when this window
  // dies).
  claimRoom(session.roomId);
  // A session just appeared — repaint slot footers (this doc's may be visible).
  notifyCollabCopresenceChange();
  const undoManager = new UndoManager(session.loroDoc, {
    // Chat writes too: Ctrl+Z must never un-send a message.
    excludeOriginPrefixes: [COMMENTS_COMMIT_ORIGIN, META_COMMIT_ORIGIN, CHAT_COMMIT_ORIGIN],
  });
  // Container-safe undo: an undo/redo that would delete a container a
  // partner edited since is reversed and explained (see undo-guard.ts).
  const undoGuard = createUndoGuard({
    doc: session.loroDoc,
    undoManager,
    getView: () => (deps.getViewForUid?.(ownerUid) ?? null) ?? deps.getView(),
    onBlocked: (message) => showToast(message),
  });
  registerCollabPluginSource({
    ownerUid,
    plugins: () => [
      ...session.plugins(),
      // A pre-configured manager (the plugin otherwise builds its own):
      // comment-mirror and meta writes commit with excluded origins, so the
      // undo stack holds ONLY document edits — Ctrl+Z was silently deleting
      // comments/replies session-wide when a comment op sat on top of it
      // (audit find, 2026-07-10). The plugin still adds 'sys:init' and wires
      // its own cursor-restore hooks onto this manager.
      LoroUndoPlugin({ doc: session.loroDoc, undoManager }),
      undoGuard.plugin,
      collabInvariantHealPlugin(),
      // Inserter-intent for the read layers: strips highlight/underline/
      // emphasis/shading inherited by text whose typist never saw the
      // mark (Peritext interior coverage) — see causal-mark-heal.ts.
      causalMarkHealPlugin(session.loroDoc),
      collabRepairPlugin(() =>
        lowestPeerIsLeader(session.loroDoc.peerIdStr, cursors.visiblePeers()),
      ),
      commentsSync.plugin,
      ...cursors.plugins(),
    ],
    ownsUndo: () => true,
    canRedo: () => undoManager.canRedo(),
    // Read-mode clamp (M4): swallow undo/redo entirely while reading — the Loro
    // undo transactions carry the binding meta (→ sync-origin) and would
    // otherwise sail through the read-mode lock and revert real edits.
    undo: (state, dispatch, view) =>
      readModePlugin.getState(state)?.on ? true : undoGuard.undo(state, dispatch, view),
    redo: (state, dispatch, view) =>
      readModePlugin.getState(state)?.on ? true : undoGuard.redo(state, dispatch, view),
  });
  return sess;
}

/** Dispose one session's seams + drop it from the registry. Window-level shared
 *  seams (tagger / presence timer / comment-id mode) are retired only when the
 *  LAST session ends. `keepRecord` keeps the resumable persisted record (a
 *  cancelled RESUME, or a close-but-keep); terminal paths clear it. Returns the
 *  record-clear promise so terminal callers can await deletion (so a re-read of
 *  the Sessions list doesn't flash a stale row); most callers ignore it. */
function teardownSession(
  sess: ActiveSession,
  keepRecord = false,
  /** The room itself is over (ended by the host, remotely, or gone from the
   *  relay): forget it from recent rooms too — it can't be rejoined. */
  roomOver = false,
): Promise<void> {
  // Stop the SESSION itself, not just its UI: the room-full and join/resume
  // failure paths reached here without an explicit stop, and the orphaned
  // CollabSession kept its flush / catch-up / audit timers (and the audit's
  // full-history repost) alive for the window's life against a room this
  // window was no longer in (2026-09-01 review). stop() is idempotent, so
  // the End/Leave/close paths that already stopped are unaffected.
  sess.cursors.farewell(); // departure frame needs the stream — before stop()
  if (sess.offlineTimer !== null) clearTimeout(sess.offlineTimer);
  sess.undoGuardDispose();
  clearNotice('collab-401');
  clearNotice('collab-send-stuck');
  void sess.session.stop().catch(() => {});
  unregisterCollabPluginSource(sess.ownerUid);
  sessions.delete(sess.ownerUid);
  // Release the cross-window live-session claim (registered in installSeams).
  releaseRoomClaim(sess.session.roomId);
  // A session went away — repaint slot footers (this doc's may be visible).
  notifyCollabCopresenceChange();
  sess.wakeCleanup();
  sess.unloadCleanup();
  sess.metaUnsub();
  sess.commentsSync.dispose();
  sess.chatUnsub();
  sess.chat.dispose();
  // The chat goes with the session: a panel showing it closes, and (unless
  // another doc's session is focused) the panel never shows it again.
  if (chatPanel?.isOpen() && chatPanel.showingKey() === sess.ownerUid) chatPanel.close();
  else safeChatRefresh();
  sess.cursors.dispose();
  // History stops writing but its file is NEVER cleared here — the
  // whole point is surviving Leave/End/tombstone. Pruning is age-based,
  // in the main process.
  sess.history.dispose();
  if (roomOver) {
    void deleteRecentRoom(sess.session.roomId).catch((e) => surfaceError('collab recent rooms', e));
  } else {
    rememberRecentRoom(
      sess.session,
      sess.shareCode,
      sessionDocTitle(sess.ownerUid) || sharedDocTitle(sess.session),
      Date.now(),
    );
  }
  let cleared: Promise<void> = Promise.resolve();
  if (keepRecord) sess.persist.dispose();
  else cleared = sess.persist.clear();
  if (sessions.size === 0) {
    setCollabTransactionTagger(null);
    // Last session gone — drop the random-id dedup set so it doesn't grow.
    resetSessionCommentIds();
    if (presenceTimer !== null) {
      clearInterval(presenceTimer);
      presenceTimer = null;
    }
  }
  return cleared;
}

/** Record `session`'s room in recent rooms (best-effort). `leftAt` marks a
 *  teardown; omitted on install, which clears an earlier one. */
function rememberRecentRoom(
  session: CollabSession,
  shareCode: string,
  docTitle: string,
  leftAt?: number,
): void {
  void saveRecentRoom({
    roomId: session.roomId,
    shareCode,
    guestPass: session.guestPass ?? null,
    role: session.role,
    docTitle,
    lastActiveAt: Date.now(),
    ...(leftAt !== undefined ? { leftAt } : {}),
  }).catch((e) => surfaceError('collab recent rooms', e));
}

/** Whether `ownerUid`'s session is the one the shared chip reflects. MUST
 *  match chipSession()'s selection exactly: the two used to disagree on the
 *  sole-session fallback (chipSession applied it whenever the focused doc had
 *  no session; this predicate only when focus was unresolvable), so the chip
 *  label froze — and ghosted after that session ended — while its dots kept
 *  rendering from chipSession (audit find, 2026-07-10). */
function isChipSession(ownerUid: string): boolean {
  return chipSession()?.ownerUid === ownerUid;
}

/** Repaint the shared chip from the CURRENT chip session's last status —
 *  called (via collab-hooks) when focus moves between docs; the chip
 *  otherwise held the previous doc's label until its next status event. */
export function refreshChipForFocus(): void {
  const sess = chipSession();
  updateChip(sess ? sess.lastStatus ?? { connected: true, queuedUpdates: 0 } : null);
}

// `getSess` resolves THIS session's ActiveSession lazily — for join/resume the
// entry isn't created (and its owning uid isn't known) until after newSessionDoc
// creates the fresh doc, which is after the CollabSession (and these callbacks)
// exist. Returns null before install / after teardown; callbacks then no-op.
function sessionCallbacks(deps: CollabUiDeps, getSess: () => ActiveSession | null) {
  return {
    onStatus: (s: SessionStatus) => {
      const sess = getSess();
      if (!sess) return;
      // Every session records its own status (each slot footer renders its
      // own); the shared chip still reflects only the focused doc's.
      // Reconnected → re-announce presence (partners saw us absent until
      // the 15s keepalive otherwise). The first time the relay answers
      // counts too: the flows stamp lastStatus "connected" before the
      // stream's hello, and presence posted before it went nowhere.
      const reachable = s.connected || s.relayReachable === true;
      if ((s.connected && !sess.lastStatus?.connected) || (reachable && !sess.announced)) {
        sess.announced = true;
        sess.cursors.rebroadcast();
      }
      // Cut off from the relay (polling through it is not a disconnect:
      // edits are flowing). No popup, ever — it heals by itself. The chip
      // reads "Syncing…" through a short blip and switches to "Offline —
      // reconnecting" only once it has lasted (see offlineLabelDelayMs), so
      // a wake or a wifi hand-off never flashes "Offline".
      const cutOff = (st: SessionStatus | null | undefined): boolean =>
        !!st && !st.connected && !st.relayReachable;
      if (cutOff(s) && !cutOff(sess.lastStatus)) {
        // Last contact: the writer role it ends with (lastStatus is still
        // the reachable one here).
        diskWriterFor(sess);
        sess.offlineSince = Date.now();
        if (sess.offlineTimer === null) {
          sess.offlineTimer = setTimeout(() => {
            sess.offlineTimer = null;
            if (!sessions.has(sess.ownerUid) || !cutOff(sess.lastStatus)) return;
            // A timer can fire a millisecond before Date.now() shows the full
            // delay; the label check would then still read Syncing… and,
            // with no further status change, stay there. The delay has
            // passed, so date the outage back to make the label agree.
            if (sess.offlineSince !== null) {
              sess.offlineSince = Math.min(sess.offlineSince, Date.now() - offlineLabelDelayMs);
            }
            if (isChipSession(sess.ownerUid) && sess.lastStatus) updateChip(sess.lastStatus);
            notifyCollabCopresenceChange();
          }, offlineLabelDelayMs);
        }
      } else if (!cutOff(s) && cutOff(sess.lastStatus)) {
        if (sess.offlineTimer !== null) {
          clearTimeout(sess.offlineTimer);
          sess.offlineTimer = null;
        }
        sess.offlineSince = null;
        // Back in contact: hold the disk-writer role until presence has had
        // a moment to settle (see diskWriterFor).
        sess.writerSettleUntil = Date.now() + writerSettleMs;
      }
      // emitStatus fires from flush() and from every successful post —
      // several times a second while typing. An unchanged status must
      // not repaint every slot footer (each calls into the wasm presence
      // store) and rebuild the presence dots (2026-09-01 review, PH-A11).
      const prev = sess.lastStatus;
      sess.lastStatus = s;
      if (
        prev &&
        prev.connected === s.connected &&
        prev.queuedUpdates === s.queuedUpdates &&
        !!prev.relayReachable === !!s.relayReachable
      ) {
        return;
      }
      if (isChipSession(sess.ownerUid)) updateChip(s);
      notifyCollabCopresenceChange();
    },
    onPresence: (bytes: Uint8Array) => getSess()?.cursors.applyRemote(bytes),
    onWatchers: (n: number) => {
      const sess = getSess();
      if (!sess || sess.watchers === n) return;
      sess.watchers = n;
      if (isChipSession(sess.ownerUid) && sess.lastStatus) updateChip(sess.lastStatus);
      notifyCollabCopresenceChange();
    },
    onGuestAuthExpired: () => {
      // Terminal-cause notice for a guest whose (immutable, 7-day) pass
      // the relay refused: onEnded fires right after this and its toast
      // says the session ended — this says WHY, and what to do about it.
      postNotice({
        severity: 'error',
        title: 'Session invite expired',
        body:
          'Your invite to this session has expired, so it can’t reconnect. ' +
          'Ask the host for a fresh invite link if the session is still going. ' +
          'This copy of the document is yours to keep.',
        key: 'collab-guest-expired',
      });
    },
    onAuthRejected: () => {
      // Mid-session 401/403 — without this the endless retry loop reads
      // exactly like being offline (audit find, 2026-07-10). Fired once
      // per session by CollabSession.
      // Fired only once refusals outlast the session's grace window (a
      // token renewal or relay restart heals inside it and never gets here).
      postNotice({
        severity: 'error',
        title: 'Co-editing can’t sign in',
        body:
          'The co-editing server isn’t accepting this computer’s sign-in. ' +
          RELAY_FIX_PATH +
          ' Your edits are kept here and will sync once it’s fixed.',
        key: 'collab-401',
      });
    },
    onAuthRecovered: () => clearNotice('collab-401'),
    onSendStuck: (n: number) => {
      // Head-of-line blocking used to retry a poison queue entry forever
      // with exponential backoff and no user-visible outcome (2026-09-01
      // review, SC14). Only a relay that keeps REFUSING an edit for a
      // minute gets here — never plain offline (the chip covers that).
      if (n === 0) {
        clearNotice('collab-send-stuck');
        return;
      }
      postNotice({
        severity: 'warning',
        title: 'Some edits aren’t syncing',
        body:
          'The co-editing server keeps refusing some of your recent edits. They are kept here and ' +
          'it keeps trying. If this doesn’t clear up, use Save As to keep a copy, then reopen the shared file.',
        key: 'collab-send-stuck',
      });
    },
    onCrowdedOut: () => {
      // An established session's reconnects keep 409ing past the relay's
      // ghost-reap window. Nothing for the user to do: edits keep syncing
      // over plain requests (the chip reads "Syncing…") and the live
      // connection comes back by itself when a seat opens. No popup.
      console.info('[collab] live connection refused (room full) — syncing by polling until a seat opens');
    },
    onBacklogMerged: (_count: number) => {
      // An offline backlog just landed. Deliberately silent: the chip has
      // said "Offline — reconnecting" and then "Live", which is the whole
      // story, and a popup on every wake read as an error.
    },
    onEnded: () => {
      // The explicit end/leave flows clean up themselves before the
      // session's onEnded fires; only a REMOTELY ended session (host
      // ended it, room GC'd) reaches past this guard.
      const sess = getSess();
      if (!sess || !sessions.has(sess.ownerUid)) return;
      const wasHost = sess.session.role === 'host';
      void teardownSession(sess, false, /* roomOver */ true).catch((e) => surfaceError('collab teardown', e));
      refreshChipForFocus(); // repaint from live truth (a stale snapshot left ghost chips — field find, 2026-08-12)
      // Rebuild the OWNER doc's plugin stack — refreshing the focused view
      // left an unfocused owner pane holding dead session plugins (audit
      // find, 2026-07-10).
      if (deps.refreshPluginsForUid) deps.refreshPluginsForUid(sess.ownerUid);
      else deps.refreshPlugins();
      if (sess.session.durableRoom) {
        // A shared .cmir's room is gone: what stays open is a local copy
        // that must not write the file partners find the document by.
        detachSharedDoc(deps, sess.ownerUid);
        showToast('This shared document’s co-editing room has ended — it stays open as a local copy (use Save As to keep it)');
        return;
      }
      showToast(
        wasHost
          ? 'Collaboration session ended'
          : sess.session.role === 'spectator'
            ? 'Session ended — this copy is now yours to edit'
            : 'Session ended — this copy is now yours alone',
      );
    },
    onFull: (viewPass: string | null) => {
      const sess = getSess();
      if (!sess || !sessions.has(sess.ownerUid)) {
        showToast('That session is full');
        return;
      }
      // The join/resume half-succeeded over REST before the stream's 409:
      // leaving the session mounted showed "Joined the session" + a dead
      // offline chip forever (audit find, 2026-07-10). Tear down but KEEP
      // the record so the user can rejoin from the Sessions list when
      // someone leaves.
      const shareCode = sess.shareCode;
      const ownerUid = sess.ownerUid;
      void teardownSession(sess, /* keepRecord */ true).catch((e) => surfaceError('collab teardown', e));
      refreshChipForFocus(); // repaint from live truth (a stale snapshot left ghost chips — field find, 2026-08-12)
      if (deps.refreshPluginsForUid) deps.refreshPluginsForUid(ownerUid);
      else deps.refreshPlugins();
      // "Watch instead": the relay handed the refused editor a spectator
      // pass (2026-10-24+). Offer it — a full room is exactly the moment a
      // view-only seat is worth having. The kept editor record is deleted
      // on yes (the spectator session writes its own, and a later edit
      // join must not resume into a view-only record or vice versa).
      const viewCode = viewPass ? viewCodeFromShareCode(shareCode) : null;
      if (!viewCode || !viewPass) {
        showToast(
          'The session is full — your copy is saved; rejoin from the ' +
            'Sessions list when someone leaves.',
        );
        return;
      }
      void (async () => {
        const watch = await confirmDialog(
          'Every editing seat is taken. You can watch the document live instead — ' +
            'you will see every edit as it happens but cannot make changes. ' +
            'Your copy is saved either way; rejoin from the Sessions list when a seat opens.',
          { title: 'Session is full — watch instead?', okLabel: 'Watch' },
        );
        if (!watch) {
          showToast('Your copy is saved — rejoin from the Sessions list when someone leaves.');
          return;
        }
        await deleteSessionRecord(decodeShareCode(shareCode)?.roomId ?? '').catch(() => {});
        await joinSessionWithCode(deps, viewCode, { guestPass: viewPass });
      })();
    },
  };
}

/** Turn a relay failure into a user-actionable message. A 401 is the
 *  gating/auth signal — for INITIATING a session (send-gated per §5.4:
 *  paid initiates, free joins) that means a subscription is required;
 *  for join/resume it means the relay rejected the credentials. The
 *  401 is inherently ambiguous between "hosted relay, needs a paid
 *  account" and "self-host, wrong token", so the message names both
 *  without asserting which. Any non-401 keeps its raw reason. */
export function relayFailureMessage(err: unknown, opts: { initiating: boolean; verb: string }): string {
  if (err instanceof RoomsError && err.status === 401) {
    return opts.initiating
      ? 'Starting a collaboration session requires a relay. ' + RELAY_FIX_PATH
      : 'The session relay rejected your credentials. ' + RELAY_FIX_PATH;
  }
  // 410 = the room was ended (host); 404 = the room itself is gone (relay
  // idle GC). Not errors the user can retry into — tell them the session is
  // over rather than leaking the raw "rooms request failed: NNN".
  if (err instanceof RoomsError && (err.status === 410 || err.status === 404)) {
    return 'That co-editing session has ended — ask for a fresh invite to start a new one.';
  }
  return `Could not ${opts.verb}: ${(err as Error).message}`;
}

/** Start-session gate: a session is started FOR a focused document, so a
 *  live view is required (join/resume create their own doc and do not use
 *  this). The message holds in both modes — single-pane always has a doc;
 *  multi-pane hits this only with every slot empty/unfocused. */
function guardReady(deps: CollabUiDeps): EditorView | null {
  if (!collabEnabled()) return null;
  const view = deps.getView();
  if (!view) {
    showToast('Open and focus a document to start a co-editing session');
    return null;
  }
  return view;
}

/** Host a durable room for a shared `.cmir`. A relay that predates document
 *  rooms (no /relay/docs) gets a temporary session room instead — still a
 *  working session, just without the pointer that makes the file auto-join. */
async function hostDurableOrTemporary(
  opts: Parameters<typeof CollabSession.host>[0],
): Promise<{ session: CollabSession; shareCode: string; sharedDoc: SharedDocMetadata | null }> {
  try {
    return await CollabSession.hostPersistent(opts);
  } catch (err) {
    if (err instanceof RoomsError && (err.status === 404 || err.status === 405)) {
      return { ...(await CollabSession.host(opts)), sharedDoc: null };
    }
    throw err;
  }
}

/** Docs with a Start flow mid-confirm/mid-relay: a double-click (or a second
 *  Start command racing the first's awaits) minted TWO rooms for one doc
 *  (audit find, 2026-07-10). */
const startsInFlight = new Set<string>();

/** `persistent`: the doc is a saved `.cmir` — host a durable room and write
 *  its pointer into the file, so a partner who opens that file joins
 *  automatically (no share code needed). */
export async function startSessionFlow(
  deps: CollabUiDeps,
  opts?: { persistent?: boolean },
): Promise<void> {
  if (!collabEnabled()) return; // desktop-only; inert on the web edition
  const blocked = deps.startBlocked?.() ?? null;
  if (blocked) {
    await alertDialog(blocked, { title: 'Co-editing' });
    return;
  }
  const view = guardReady(deps);
  if (!view) return;
  const ownerUid = deps.getOwnerUid?.() ?? '';
  if (sessionFor(ownerUid)) {
    showToast('This document already has a session — end or leave it first');
    return;
  }
  if (startsInFlight.has(ownerUid)) {
    showToast('Starting the session — one moment');
    return;
  }
  startsInFlight.add(ownerUid);
  try {
    await startSessionFlowInner(deps, view, ownerUid, opts?.persistent === true);
  } finally {
    startsInFlight.delete(ownerUid);
  }
}

async function startSessionFlowInner(
  deps: CollabUiDeps,
  view: EditorView,
  ownerUid: string,
  persistent: boolean,
): Promise<void> {
  // Confirm, naming the doc the session will be created for — removes any
  // ambiguity about which doc is being shared (multi-pane: the focused one).
  const startName = sessionDocTitle(ownerUid);
  // A plain yes/no — two equal buttons (confirmDialog), NOT the big
  // route-choice cards, which are reserved for genuine multi-option
  // decisions (field feedback, 2026-07-11).
  const startConfirm = await confirmDialog(
    'Anyone you share the code with can edit this document with you in real time.',
    {
      title: `Start a co-editing session for ${startName ? `"${startName}"` : 'this document'}?`,
      okLabel: 'Start Session',
    },
  );
  if (!startConfirm) return;
  await ensureBakedRelay();
  const client = relayClient();
  if (!client) {
    showToast(`No relay connection — ${RELAY_FIX_PATH}`);
    return;
  }
  try {
    // Host on the CURRENT (focused) doc — no doc swap, so its uid is the owner.
    let sessRef: ActiveSession | null = null;
    // host() seeds the ENTIRE doc into the CRDT synchronously, and the
    // binding's init (a setTimeout(0) inside the sync plugin) then does
    // its own synchronous pass — the veil must outlive BOTH, or it
    // vanishes while the editor is still frozen (field find, 2026-08-12
    // three-pane test). The finally releases it via setTimeout(0).
    const prepDone = await sessionPrepOverlay(
      'Preparing collaboration session — a large document can take a moment…',
    );
    let session: CollabSession;
    let shareCode: string;
    let sess: ActiveSession;
    let sharedDoc: SharedDocMetadata | null = null;
    try {
      const hostOpts = {
        pmDoc: view.state.doc,
        client,
        ...sessionTuning,
        callbacks: sessionCallbacks(deps, () => sessRef),
      };
      ({ session, shareCode, sharedDoc } = persistent
        ? await hostDurableOrTemporary(hostOpts)
        : { ...(await CollabSession.host(hostOpts)), sharedDoc: null });
      if (sharedDoc) {
        // The pointer reaches the file before anyone is told about the room.
        deps.setSharedDocForUid?.(ownerUid, sharedDoc);
        await deps.persistSharedDocForUid?.(ownerUid, sharedDoc);
      }
      // ownerUid captured at flow start (line ~427), under the doc that was
      // focused when Start was chosen — host() shared THAT doc's content, so
      // the seams must bind to it even if focus has since moved.
      sess = installSeams(session, deps, shareCode, ownerUid, { fresh: true });
      sessRef = sess;
      // Seed before start(): the first flush then carries the host's
      // existing comment threads alongside the seeded doc — and the doc
      // title, so joiners can name their unsaved copy.
      sess.commentsSync.seedFromView(view);
      session.loroDoc.getMap('meta').set('title', sessionDocTitle(ownerUid));
      session.loroDoc.commit({ origin: META_COMMIT_ORIGIN });
      deps.refreshPlugins();
      session.start();
    } finally {
      // The binding queued its init (the second synchronous freeze) via
      // setTimeout(0) inside refreshPlugins; same-delay timeouts run
      // FIFO, so queueing the veil's removal NOW runs it right after
      // that init finishes — without inserting awaits into this flow,
      // which lets live session callbacks interleave mid-flow (broke
      // the flow tests when tried).
      setTimeout(prepDone, 0);
    }
    sess.lastStatus = { connected: true, queuedUpdates: 0 };
    updateChip({ connected: true, queuedUpdates: 0 });
    // Web hosts copy the INVITE LINK (their partner most likely joins in
    // a browser; the link carries the guest pass so an account-less
    // joiner works). Desktop keeps the bare code — its partners are
    // other installs, and the code paste-flow is muscle memory there.
    const inviteText = getElectronHost()
      ? shareCode
      : buildJoinLink({ shareCode, guestPass: session.guestPass });
    const copied = await navigator.clipboard?.writeText(inviteText).then(
      () => true,
      () => false,
    );
    showToast(
      sharedDoc
        ? 'Co-editing started — anyone who opens this file joins automatically'
        : copied
          ? getElectronHost()
            ? 'Session started — share code copied, send it to your partner'
            : 'Session started — invite link copied, send it to your partner'
          : 'Session started — use "Copy Session Share Code" to invite',
    );
  } catch (err) {
    showToast(relayFailureMessage(err, { initiating: true, verb: 'start the session' }));
  }
}

export async function joinSessionFlow(deps: CollabUiDeps): Promise<void> {
  if (!collabEnabled()) return;
  // Sessions this user can get back into (saved copies, rooms they left)
  // are listed under the paste box.
  const listed = await loadRejoinCandidates(roomLiveInWindow);
  // A room live in ANOTHER window is not something to rejoin from here: in
  // the single-window shell picking it spawned a window first, whose resume
  // then refused the room and left that window empty.
  const elsewhere = await Promise.all(listed.map((c) => roomLiveElsewhere(c.roomId)));
  const candidates = listed.filter((_, i) => !elsewhere[i]);
  // One dialog: the paste box on top (focused — a new join is paste and
  // Enter), the sessions to get back into below it.
  const pick = await pickSessionToJoin(candidates);
  if (!pick) return;
  if (pick.kind === 'rejoin') {
    await joinSessionWithCode(deps, pick.shareCode, { guestPass: pick.guestPass });
    return;
  }
  const entered = pick.text;
  // A full invite link pastes here too (the Chromebook path: link
  // received in a chat, app already open). Extract code + guest pass.
  const hashIdx = entered.indexOf('#');
  const fromLink = hashIdx >= 0 ? parseJoinLinkHash(entered.slice(hashIdx)) : null;
  if (fromLink) {
    await joinSessionWithCode(deps, fromLink.shareCode, { guestPass: fromLink.guestPass });
    return;
  }
  await joinSessionWithCode(deps, entered);
}

/** Join with a code in hand — the prompt flow above and the Receive
 *  pill's invite Join both land here. Returns true when the join actually
 *  landed (or was handed to a spawned window) — the Receive pill consumes
 *  the invite only then, so a cancelled slot pick or an unreachable relay
 *  doesn't burn the share code. No view is required up front: the flow
 *  creates its own doc via deps.newSessionDoc (multi-pane may be an empty
 *  workspace at this point). */
/** Silent-degradation surfacing (2026-09-01 review, PH-A9): a full disk
 *  or a denied IndexedDB quota used to disable crash recovery AND
 *  Recover Previous Version for the whole session with zero signal —
 *  both writers swallow storage errors by design. Three consecutive
 *  failures post a keyed notice; a later success clears it. */
function noteWriterFailure(key: string, what: string, consecutive: number): void {
  if (consecutive === 0) {
    clearNotice(key);
    return;
  }
  if (consecutive < 3) return;
  postNotice({
    severity: 'warning',
    title: `Session ${what} isn\u2019t being saved`,
    body:
      `CardMirror could not write the ${what} ${consecutive} times in a row (disk full or ` +
      'storage denied?). Your live session still works; save the document to be safe.',
    key,
  });
}


/** In-flight join/resume guards, keyed by room. startSessionFlow had one
 *  (startsInFlight); join and resume did not, so a double-click (or an
 *  invite pill + a Sessions row) raced past the "already installed?"
 *  check before the first call had installed anything — two
 *  ActiveSessions on one room: two persist writers on one IndexedDB
 *  key, two history writers with one silently orphaned (2026-09-01
 *  review, PH-A6). Separate sets: a join that finds a record delegates
 *  to resume for the same room. */
const joinsInFlight = new Set<string>();
const resumesInFlight = new Set<string>();

export async function joinSessionWithCode(
  deps: CollabUiDeps,
  code: string,
  opts?: { guestPass?: string | null },
): Promise<boolean> {
  const roomId = decodeShareCode(code.trim())?.roomId ?? null;
  if (roomId && joinsInFlight.has(roomId)) return true; // already joining — consumed
  if (roomId) joinsInFlight.add(roomId);
  try {
    return await joinSessionWithCodeInner(deps, code, opts);
  } finally {
    if (roomId) joinsInFlight.delete(roomId);
  }
}

async function joinSessionWithCodeInner(
  deps: CollabUiDeps,
  code: string,
  opts?: { guestPass?: string | null },
): Promise<boolean> {
  if (!collabEnabled()) return false;
  // Don't overwrite the doc you're working in — or bump the session you're
  // already in: unless this window holds the disposable starter, hand the
  // join to a fresh window (which re-enters here with the starter open, so it
  // joins in place). Runs BEFORE the `active` guard and the session creation,
  // so an active-session window opens the new join elsewhere instead of
  // refusing, and the session + binding are born in the window that keeps them.
  // (Single-pane desktop only; the multi-pane deps have no spawnJoinWindow.)
  // Counts as consumed: the join continues in the spawned window.
  if (deps.spawnJoinWindow?.(code.trim())) return true;
  // Don't overwrite a doc that's ITSELF in a session (spawnJoinWindow already
  // redirected windows holding a real doc; this guards the edge case).
  if (sessionFor(deps.getOwnerUid?.())) {
    showToast('This document is in a session — end or leave it before joining here');
    return false;
  }
  await ensureBakedRelay();
  const decoded = decodeShareCode(code);
  if (!decoded) {
    showToast('That does not look like a share code');
    return false;
  }
  let client: RoomsClient | null;
  if (decoded.view) {
    // SPECTATOR join: authenticate with the room's view pass and NOTHING
    // else — own credentials would be an editor seat, and the relay
    // enforces view-only per credential. A view link carries the pass;
    // a pasted view code gets one minted with whatever credentials this
    // install has (the relay mints view passes for any room credential).
    let pass = opts?.guestPass ?? null;
    if (!pass) pass = (await relayClient()?.fetchViewPass(decoded.roomId)) ?? null;
    client = pass ? relayClientWithViewPass(pass) : null;
    if (!client) {
      showToast(
        relayClient()
          ? 'Could not get a viewer pass for this session — ask for a fresh view link'
          : `No relay connection — ${RELAY_FIX_PATH}`,
      );
      return false;
    }
  } else {
    // Own credentials (baked token / linked account / self-host settings)
    // outrank a guest pass — they're strictly more capable. The pass is
    // the fallback that lets an account-less browser join at all.
    client = relayClient() ?? (opts?.guestPass ? relayClientWithGuestPass(opts.guestPass) : null);
    if (!client) {
      showToast(`No relay connection — ${RELAY_FIX_PATH}`);
      return false;
    }
  }
  // v2 codes carry the room's compatibility floor. (Old builds never
  // get this far — the v2 format fails their parser above — this check
  // is for FUTURE floors above the running version.)
  if (decoded.minVersion && compareAppVersions(appVersion, decoded.minVersion) < 0) {
    showToast(
      `This session needs CardMirror ${decoded.minVersion} or newer — update to join.`,
    );
    return false;
  }
  // A resumable record for this room means WE'VE been in it before — resume
  // instead of fresh-joining, so the record's unsynced local edits flush to
  // the room. A fresh join minted a second copy from the relay state, and a
  // later Leave deleted the old record, making those edits unrecoverable
  // (audit find, 2026-07-10).
  // …but only a record of the SAME kind: an edit code never resumes into
  // a view-only record (that would silently keep the user a spectator), and
  // a view code never resumes an editor record (whose seat may be the one
  // that is full). The mismatched record is superseded by the new
  // session's own persistence.
  const prior = await loadSessionRecord(decoded.roomId);
  if (prior && (prior.role === 'spectator') === decoded.view) {
    return resumeSessionFlow(deps, decoded.roomId);
  }
  // Resolved after newSessionDoc/installSeams; callbacks read it lazily.
  let sessRef: ActiveSession | null = null;
  try {
    let session: CollabSession;
    let joinedOffline = false;
    try {
      session = await CollabSession.join({
        roomId: decoded.roomId,
        keyBytes: decoded.keyBytes,
        role: decoded.view ? 'spectator' : 'participant',
        client,
        ...sessionTuning,
        callbacks: sessionCallbacks(deps, () => sessRef),
      });
      // A spectator's bearer IS the view pass: persisted as the session's
      // credential (resume authenticates the same way) and as its view
      // pass (so it can hand out view links too).
      session.guestPass = decoded.view ? client.opts.token() : opts?.guestPass ?? null;
      if (decoded.view) session.viewPass = client.opts.token();
    } catch (err) {
      // An ENDED (410) or expired/GC'd (404) room is not an offline
      // condition — the seed would resume a session that no longer exists.
      // Surface it as ended.
      if (err instanceof RoomsError && (err.status === 410 || err.status === 404)) throw err;
      // Offline (or relay unreachable): fall back to the invite's
      // prefetched seed (§4.1). Everything in it came FROM the room,
      // so resume() with no sentVersion is exact; start() syncs at the
      // next connectivity window.
      const pre = await loadPrefetch(decoded.roomId);
      if (!pre) throw err;
      const key = await importRoomKey(decoded.keyBytes);
      const blobs = await Promise.all(pre.blobs.map((b) => decryptBlob(key, b)));
      session = await CollabSession.resume({
        roomId: decoded.roomId,
        keyBytes: decoded.keyBytes,
        role: decoded.view ? 'spectator' : 'participant',
        snapshot: blobs[0]!,
        increments: blobs.slice(1),
        lastSeq: pre.lastSeq,
        client,
        ...sessionTuning,
        callbacks: sessionCallbacks(deps, () => sessRef),
      });
      joinedOffline = true;
    }
    // Create the fresh unsaved session doc — its uid is the session owner
    // (single-pane swaps this window's doc; multi-pane slot-picks). A false
    // return = the user balked (overwrite prompt / slot picker) — unwind
    // without touching the room AND keep the prefetched seed: the invite
    // stays retryable.
    if (!(await deps.newSessionDoc())) {
      await session.stop();
      showToast('Join cancelled');
      return false;
    }
    // The session owner is the doc newSessionDoc() just created — capture its
    // uid NOW, before any later focus change, so the seams bind into it.
    const ownerUid = deps.getOwnerUid?.() ?? '';
    sessRef = installSeams(session, deps, code.trim(), ownerUid);
    // Add the binding to the fresh doc's view — its init replaces the
    // empty content with the session's CRDT state synchronously (~10s
    // on a tournament-master-sized doc), but only after a setTimeout(0)
    // deferral inside the sync plugin: the veil's removal is queued
    // BEHIND that init (FIFO), or it vanishes before the freeze starts.
    const prepDone = await sessionPrepOverlay(
      'Opening the shared document — a large document can take a moment…',
    );
    try {
      deps.refreshPlugins();
      // The join snapshot already carries the host's thread map — land it
      // in the fresh pane's plugin state; same for the published title.
      sessRef.commentsSync.pull();
      adoptSharedTitle(deps, session);
      session.start();
    } finally {
      // FIFO with the binding's own setTimeout(0) init — see the host
      // flow's finally for why this is a timeout, not an await.
      setTimeout(prepDone, 0);
    }
    sessRef.lastStatus = { connected: !joinedOffline, queuedUpdates: 0 };
    updateChip({ connected: !joinedOffline, queuedUpdates: 0 });
    // Only NOW is the seed spent — the join is committed (for the offline
    // path the seed's content lives on in the session + its persist record).
    void deletePrefetch(decoded.roomId).catch((e) => surfaceError('collab seed cleanup', e));
    showToast(
      decoded.view
        ? joinedOffline
          ? 'Watching from the prefetched copy — will catch up when you reconnect'
          : 'Watching the session — you see every edit live; editing here is off'
        : joinedOffline
          ? 'Joined from the prefetched copy — will sync when you reconnect'
          : 'Joined the session',
    );
    deps.getView()?.focus();
    return true;
  } catch (err) {
    if (sessRef) void teardownSession(sessRef).catch((e) => surfaceError('collab teardown', e));
    // A dead room's invite and seed are useless — purge the seed and report
    // consumed so the Receive pill clears the row. Every other failure keeps
    // both, so the user can retry once the network/slot situation changes.
    const ended = err instanceof RoomsError && (err.status === 410 || err.status === 404);
    if (ended) {
      void deletePrefetch(decoded.roomId).catch((e) => surfaceError('collab seed cleanup', e));
      void deleteRecentRoom(decoded.roomId).catch((e) => surfaceError('collab recent rooms', e));
    }
    showToast(relayFailureMessage(err, { initiating: false, verb: 'join' }));
    return ended;
  }
}

/** Resume a persisted session (home-screen Sessions list, M3). The
 *  persisted CRDT carries this peer's full history — including edits
 *  that never reached the relay before the app died — so start()'s
 *  first flush sends exactly the unsent diff and catch-up resumes from
 *  the stored cursor. A tombstoned room degrades through the normal
 *  onEnded path ("this copy is now yours alone") and clears the record.
 *  Returns true when the session is live in this window afterwards (also
 *  when it already was) — joinSessionWithCode delegates here for rooms
 *  with a resumable record, and the Receive pill consumes the invite on
 *  true. */
/** `durableRoom`: resume with a shared `.cmir`'s durable-room semantics
 *  (defaults to what the record says). `quiet`: no success toast — the
 *  shared-doc auto-join reconnects on every open. `canBind`: a last check
 *  before the resumed copy replaces the doc's content; false = stop, keep
 *  the record. */
export async function resumeSessionFlow(
  deps: CollabUiDeps,
  roomId: string,
  opts?: ResumeOpts,
): Promise<boolean> {
  if (resumesInFlight.has(roomId)) return true; // already resuming — consumed
  resumesInFlight.add(roomId);
  try {
    return await resumeSessionFlowInner(deps, roomId, opts);
  } finally {
    resumesInFlight.delete(roomId);
  }
}

interface ResumeOpts {
  existingDoc?: boolean;
  durableRoom?: boolean;
  quiet?: boolean;
  canBind?: (session: CollabSession, view: EditorView) => boolean;
}

async function resumeSessionFlowInner(
  deps: CollabUiDeps,
  roomId: string,
  opts?: ResumeOpts,
): Promise<boolean> {
  if (!collabEnabled()) return false; // desktop-only; inert on the web edition
  // No up-front view requirement: unless resuming into an existing doc, the
  // flow creates its own via deps.newSessionDoc (multi-pane may be an empty
  // workspace reached from the home screen's Sessions list).
  if (opts?.existingDoc && !deps.getView()) return false;
  if (sessionFor(deps.getOwnerUid?.())) {
    showToast('This document is in a session — end or leave it first');
    return false;
  }
  for (const s of sessions.values()) {
    if (s.session.roomId === roomId) {
      showToast('That session is already active in this window');
      // Already live here — an invite for it is redundant, so report success.
      return true;
    }
  }
  // Cross-WINDOW guard: another window holding this room live claims its
  // synthetic key in the duplicate-open registry; probing it also focuses
  // that window (so the user lands on the live session, not an error).
  if (await roomLiveElsewhere(roomId)) {
    showToast('That session is already open in another CardMirror window.');
    return true; // live elsewhere — an invite/row for it is redundant here
  }
  const record = await loadSessionRecord(roomId);
  if (!record) {
    showToast('No saved session to resume');
    return false;
  }
  await ensureBakedRelay();
  // A spectator record resumes with its view pass ONLY (see the join flow);
  // everyone else prefers their own credentials.
  const client =
    record.role === 'spectator'
      ? record.guestPass
        ? relayClientWithViewPass(record.guestPass)
        : null
      : relayClient() ?? (record.guestPass ? relayClientWithGuestPass(record.guestPass) : null);
  if (!client) {
    showToast(
      record.role === 'spectator'
        ? 'This watched session has no viewer pass saved — ask for a fresh view link'
        : `No relay connection — ${RELAY_FIX_PATH}`,
    );
    return false;
  }
  const decoded = decodeShareCode(record.shareCode);
  if (!decoded) {
    showToast('Saved session record is unreadable');
    return false;
  }
  let sessRef: ActiveSession | null = null;
  try {
    const session = await CollabSession.resume({
      roomId: record.roomId,
      keyBytes: decoded.keyBytes,
      role: record.role,
      snapshot: record.snapshot,
      increments: record.increments,
      lastSeq: record.lastSeq,
      sentVersion: record.sentVersion,
      client,
      durableRoom: opts?.durableRoom ?? record.durableRoom === true,
      ...sessionTuning,
      callbacks: sessionCallbacks(deps, () => sessRef),
    });
    session.guestPass = record.guestPass ?? null;
    if (record.role === 'spectator') session.viewPass = record.guestPass ?? null;
    // Host resume without a stored pass: re-mint so fresh invite links
    // stay possible (no-op 404 while the relay flip is off, and guests
    // never pass the send-auth gate on this endpoint).
    if (record.role === 'host' && !session.guestPass) {
      void client.fetchGuestPass(record.roomId).then((p) => {
        if (p) session.guestPass = p;
      });
    }
    // Fresh doc first — its uid owns the session. A false return keeps the
    // record (still resumable) — no seams installed yet, so nothing to unwind.
    // EXCEPT `existingDoc`: bind into an ALREADY-open doc under its uid instead
    // of creating one (the binding replaces its content with the CRDT's —
    // same doc). A capability for resuming in place; no caller today.
    if (!opts?.existingDoc && !(await deps.newSessionDoc())) {
      await session.stop();
      showToast('Resume cancelled');
      return false;
    }
    // Owner = the doc that will hold the session: for existingDoc it is the
    // already-open doc under its uid; otherwise the fresh doc newSessionDoc()
    // just made (single-pane swap, or multi-pane slot). Capture past the awaits.
    const ownerUid = deps.getOwnerUid?.() ?? '';
    const ownerView = deps.getView();
    if (opts?.canBind && (!ownerView || !opts.canBind(session, ownerView))) {
      await session.stop();
      return false;
    }
    sessRef = installSeams(session, deps, record.shareCode, ownerUid);
    deps.refreshPlugins();
    sessRef.commentsSync.pull();
    adoptSharedTitle(deps, session);
    session.start();
    sessRef.lastStatus = { connected: false, queuedUpdates: session.queuedUpdates };
    if (isChipSession(ownerUid)) updateChip(sessRef.lastStatus);
    if (!opts?.quiet) {
      showToast(record.role === 'spectator' ? 'Watching again — catching up' : 'Session resumed — syncing');
      deps.getView()?.focus();
    }
    return true;
  } catch (err) {
    // KEEP the record on a failed resume: it existed before this attempt and
    // may hold unsynced edits — the default teardown would delete it (audit
    // find, 2026-07-10). Still resumable from the Sessions list.
    const ended = err instanceof RoomsError && (err.status === 410 || err.status === 404);
    if (sessRef) {
      void teardownSession(sessRef, /* keepRecord */ true, /* roomOver */ ended).catch((e) =>
        surfaceError('collab teardown', e),
      );
    } else if (ended) {
      void deleteRecentRoom(roomId).catch((e) => surfaceError('collab recent rooms', e));
    }
    // Quiet (the shared-doc auto-join): its background retry says it once.
    if (!opts?.quiet) showToast(relayFailureMessage(err, { initiating: false, verb: 'resume' }));
    return false;
  }
}

// ─── Shared .cmir documents (persistent rooms) ───────────────────────────
//
// A saved .cmir is a shared working document. The first person to open it
// (with collaboration on) hosts a persistent room and writes the room's
// pointer into the file; everyone who opens the file afterwards joins from
// that pointer — no share code, no Start button. Once connected the room is
// the document's live state; the file is how people find it, and one peer at
// a time keeps it current (the copresence `diskWriter`).

/** Background reconnect for a shared doc whose room could not be reached
 *  yet, keyed by owner doc uid. */
interface SharedDocRetry {
  timer: ReturnType<typeof setTimeout> | null;
  attempt: number;
  /** Run the next attempt now (the network came back). */
  run: () => void;
  /** Last failure toast — a retry failing the same way stays quiet. */
  lastToast?: string;
  /** When the current run of refused-credential attempts began (null: none). */
  authFailSince: number | null;
}
const sharedDocRetries = new Map<string, SharedDocRetry>();
const SHARED_DOC_RETRY_MIN_MS = 1_000;
const SHARED_DOC_RETRY_MAX_MS = 15_000;
/** How long a shared doc's connect must keep being refused (401) before the
 *  user hears about it. */
const SHARED_DOC_AUTH_GRACE_MS = 60_000;
/** Shared-doc connects in flight, by owner uid (a retry racing a manual one). */
const sharedDocConnects = new Set<string>();
/** Each connecting shared doc's content as opened — the baseline that tells
 *  the user's own edits (typed before the room was reached) apart from the
 *  room's copy that binding is about to show instead. */
const sharedDocBaselines = new Map<string, PMNode>();

let sharedDocWakeHooked = false;
/** Network back / machine awake: run every pending shared-doc retry now
 *  rather than waiting out its backoff. Installed with the first retry. */
function hookSharedDocWake(): void {
  if (sharedDocWakeHooked) return;
  sharedDocWakeHooked = true;
  const retryAll = (): void => {
    for (const r of [...sharedDocRetries.values()]) r.run();
  };
  window.addEventListener('online', retryAll);
  getElectronHost()?.onPowerResumed?.(retryAll);
}

/** Stop trying to connect `ownerUid`'s shared doc (connected, closed, or
 *  given up). */
function endSharedDocConnect(ownerUid: string): void {
  const r = sharedDocRetries.get(ownerUid);
  if (r?.timer) clearTimeout(r.timer);
  sharedDocRetries.delete(ownerUid);
  sharedDocBaselines.delete(ownerUid);
}

/** Keep trying to connect `ownerUid`'s shared doc in the background —
 *  jittered, capped backoff and no dialog; `toast` explains a failure once
 *  per cause. Returns false (this attempt did not connect). */
function retrySharedDocLater(
  deps: CollabUiDeps,
  ownerUid: string,
  sharedDoc: SharedDocMetadata,
  toast?: string,
  authFailSince: number | null = null,
): false {
  const prev = sharedDocRetries.get(ownerUid);
  if (prev?.timer) clearTimeout(prev.timer);
  if (toast && prev?.lastToast !== toast) showToast(toast);
  const attempt = (prev?.attempt ?? 0) + 1;
  const delay =
    Math.min(SHARED_DOC_RETRY_MIN_MS * 2 ** Math.min(attempt - 1, 4), SHARED_DOC_RETRY_MAX_MS) *
    (0.8 + Math.random() * 0.4);
  const entry: SharedDocRetry = {
    timer: null,
    attempt,
    lastToast: toast ?? prev?.lastToast,
    authFailSince,
    run: () => {
      if (sharedDocRetries.get(ownerUid) !== entry || entry.timer === null) return;
      clearTimeout(entry.timer);
      entry.timer = null;
      void connectSharedDocFlow(deps, sharedDoc);
    },
  };
  entry.timer = setTimeout(entry.run, delay);
  sharedDocRetries.set(ownerUid, entry);
  hookSharedDocWake();
  return false;
}

/** The open doc `ownerUid`'s view, or null once it has closed — strictly by
 *  uid, so a background retry never binds whatever doc has focus now. */
function ownerViewFor(deps: CollabUiDeps, ownerUid: string): EditorView | null {
  return deps.getViewForUid ? deps.getViewForUid(ownerUid) : deps.getView();
}

function refreshOwnerPlugins(deps: CollabUiDeps, ownerUid: string): void {
  if (deps.refreshPluginsForUid) deps.refreshPluginsForUid(ownerUid);
  else deps.refreshPlugins();
}

/** True only when the relay ANSWERS that the room is gone (ended, archived,
 *  no such document). An outage or auth trouble is not proof — those retry. */
async function durableRoomGone(client: RoomsClient, sharedDoc: SharedDocMetadata): Promise<boolean> {
  try {
    const info = await client.getPersistentDoc(sharedDoc.docId);
    return info.archived || info.ended;
  } catch (err) {
    return err instanceof RoomsError && (err.status === 404 || err.status === 410);
  }
}

/** Whether `session`'s copy can be bound into the owner doc without losing
 *  what the user typed since it opened: true when nothing was typed, or when
 *  those edits can be replayed on top (see planLocalReplay); false when the
 *  room changed the same blocks. */
function sharedDocCanBind(ownerUid: string, view: EditorView, session: CollabSession): boolean {
  const base = sharedDocBaselines.get(ownerUid);
  if (!base || view.state.doc === base || view.state.doc.eq(base)) return true;
  const ldoc = new LoroDoc();
  configTextStyle(ldoc);
  ldoc.import(session.loroDoc.export({ mode: 'snapshot' }));
  const room = createNodeFromLoroObj(schema, ldoc.getMap('doc') as never, new Map()) as PMNode;
  return planLocalReplay(base, view.state.doc, room) !== null;
}

/** After the binding's init (a setTimeout(0) inside the sync plugin, queued
 *  by the plugin refresh — same FIFO ordering the prep veil relies on) has
 *  shown the room's copy, put the user's pre-connect edits back on top. */
function replayAfterBind(deps: CollabUiDeps, ownerUid: string, local: PMNode): void {
  const base = sharedDocBaselines.get(ownerUid);
  if (!base || local === base) return;
  setTimeout(() => {
    const v = ownerViewFor(deps, ownerUid);
    if (!v) return;
    const plan = planLocalReplay(base, local, v.state.doc);
    if (!plan || (plan.from === plan.to && plan.content.length === 0)) return;
    v.dispatch(v.state.tr.replaceWith(plan.from, plan.to, plan.content));
  }, 0);
}

/** Stop connecting `ownerUid`'s shared doc for good: from here it is a local
 *  copy that must never write the shared file (see markSharedDocDetached). */
function detachSharedDoc(deps: CollabUiDeps, ownerUid: string): false {
  endSharedDocConnect(ownerUid);
  markSharedDocDetached(ownerUid);
  deps.detachSharedDocForUid?.(ownerUid);
  return false;
}

/** The user's edits and the room's changed the same part of the doc: keep it
 *  a local copy (nothing is lost) and say how to rejoin. */
function pauseConflictedSharedDoc(deps: CollabUiDeps, ownerUid: string): false {
  detachSharedDoc(deps, ownerUid);
  const name = sessionDocTitle(ownerUid);
  postNotice({
    severity: 'warning',
    title: 'Co-editing paused for this document',
    body:
      `${name ? `“${name}”` : 'This document'} was edited here before it could reach its ` +
      'co-editing room, and the shared copy changed in the same place. It stays a local copy so ' +
      'neither version is lost — use Save As to keep yours, then reopen the shared file to rejoin.',
    key: `shared-doc-conflict-${ownerUid}`,
  });
  return false;
}

/** Connect an open shared `.cmir` (it carries a room pointer) to its room,
 *  silently, binding into THAT doc — no share code, no new document. Resumes
 *  from this machine's session record when there is one (its unsynced edits
 *  flush to the room); otherwise joins, and the room's copy — the shared
 *  document's live state — replaces what the file held, with anything the
 *  user typed meanwhile replayed on top. A room the relay says is gone is
 *  re-hosted from this copy under a fresh pointer; an unreachable relay is
 *  retried in the background until the doc closes. `manual` (the Start
 *  command on a shared doc that hasn't connected): retry now and say what
 *  failed. `openedDoc`: the content as opened, captured by the open path
 *  before anything could be typed. True when the doc is in its room. */
export async function connectSharedDocFlow(
  deps: CollabUiDeps,
  sharedDoc: SharedDocMetadata,
  opts?: { manual?: boolean; openedDoc?: PMNode | null },
): Promise<boolean> {
  if (!collabEnabled()) return false;
  const ownerUid = deps.getOwnerUid?.() ?? '';
  if (!ownerUid || sharedDocConnects.has(ownerUid)) return false;
  sharedDocConnects.add(ownerUid);
  try {
    if (opts?.manual) {
      const r = sharedDocRetries.get(ownerUid);
      if (r?.timer) clearTimeout(r.timer);
      sharedDocRetries.delete(ownerUid);
    }
    if (!sharedDocBaselines.has(ownerUid)) {
      const base = opts?.openedDoc ?? ownerViewFor(deps, ownerUid)?.state.doc;
      if (base) sharedDocBaselines.set(ownerUid, base);
    }
    return await connectSharedDocInner(deps, ownerUid, sharedDoc, opts?.manual === true);
  } finally {
    sharedDocConnects.delete(ownerUid);
  }
}

async function connectSharedDocInner(
  deps: CollabUiDeps,
  ownerUid: string,
  sharedDoc: SharedDocMetadata,
  manual: boolean,
): Promise<boolean> {
  // Closed meanwhile (a retry outliving its doc), or already connected.
  if (!ownerViewFor(deps, ownerUid)) {
    endSharedDocConnect(ownerUid);
    return false;
  }
  const current = sessionFor(ownerUid);
  if (current) {
    endSharedDocConnect(ownerUid);
    return current.session.roomId === sharedDoc.roomId;
  }
  // Saved as something else (Save As, a conflicted copy) since this connect
  // began: that copy is its own document and must not join the room.
  const stillShared = (): boolean =>
    !deps.sharedDocForUid || deps.sharedDocForUid(ownerUid)?.roomId === sharedDoc.roomId;
  if (!stillShared()) {
    endSharedDocConnect(ownerUid);
    return false;
  }
  // The give-ups below leave the doc a local copy for good (detachSharedDoc).
  const decoded = decodeShareCode(sharedDoc.shareCode);
  if (!decoded || decoded.roomId !== sharedDoc.roomId) {
    showToast('This shared document’s co-editing link is unreadable — it stays a local copy.');
    return detachSharedDoc(deps, ownerUid);
  }
  if (decoded.minVersion && compareAppVersions(appVersion, decoded.minVersion) < 0) {
    showToast(`Co-editing this document needs CardMirror ${decoded.minVersion} or newer — update to join.`);
    return detachSharedDoc(deps, ownerUid);
  }
  for (const s of sessions.values()) {
    if (s.session.roomId === decoded.roomId) {
      showToast('This shared document is already being co-edited in this window.');
      return detachSharedDoc(deps, ownerUid);
    }
  }
  await ensureBakedRelay();
  const client = relayClient();
  if (!client) {
    // No relay configured: the doc is simply a local copy.
    showToast(
      manual
        ? `No relay connection — ${RELAY_FIX_PATH}`
        : 'Co-editing isn’t set up on this computer, so this shared document is a local copy here — use Save As to keep changes.',
    );
    return detachSharedDoc(deps, ownerUid);
  }
  if (await durableRoomGone(client, sharedDoc)) {
    // Gone for good (relay redeploy, wiped storage, an ended document): a
    // pointer to it can never connect. Host a fresh room from this copy and
    // point the file there, so every opener converges on the new room.
    endSharedDocConnect(ownerUid);
    await deleteSessionRecord(decoded.roomId).catch(() => {});
    deps.setSharedDocForUid?.(ownerUid, null);
    const ok = await autoStartSharedDocFlow(deps);
    // Silent: the room is simply new; the chip shows Live as before.
    if (ok) console.info('[collab] the shared document room had ended — hosting a fresh one');
    return ok;
  }
  if (await roomLiveElsewhere(decoded.roomId)) {
    showToast('This shared document is already being co-edited in another CardMirror window.');
    return detachSharedDoc(deps, ownerUid);
  }
  if (await loadSessionRecord(decoded.roomId)) {
    // Been in this room before: resume, so the record's unsynced edits flush.
    let local: PMNode | null = null;
    let conflict = false;
    const ok = await resumeSessionFlow(deps, decoded.roomId, {
      existingDoc: true,
      durableRoom: true,
      quiet: true,
      canBind: (session, view) => {
        if (!stillShared()) return false;
        local = view.state.doc;
        conflict = !sharedDocCanBind(ownerUid, view, session);
        return !conflict;
      },
    });
    if (conflict) return pauseConflictedSharedDoc(deps, ownerUid);
    if (!ok || sessionFor(ownerUid)?.session.roomId !== decoded.roomId) {
      if (!stillShared()) {
        endSharedDocConnect(ownerUid);
        return false;
      }
      return retrySharedDocLater(deps, ownerUid, sharedDoc);
    }
    deps.setSharedDocForUid?.(ownerUid, sharedDoc);
    if (local) replayAfterBind(deps, ownerUid, local);
    endSharedDocConnect(ownerUid);
    return true;
  }
  let sessRef: ActiveSession | null = null;
  try {
    const session = await CollabSession.join({
      ...decoded,
      client,
      durableRoom: true,
      ...sessionTuning,
      callbacks: sessionCallbacks(deps, () => sessRef),
    });
    const view = ownerViewFor(deps, ownerUid);
    if (!view || sessionFor(ownerUid) || !stillShared()) {
      // Closed, connected another way, or saved as another file while the
      // room loaded.
      await session.stop();
      if (!stillShared()) endSharedDocConnect(ownerUid);
      return sessionFor(ownerUid)?.session.roomId === decoded.roomId;
    }
    if (!sharedDocCanBind(ownerUid, view, session)) {
      await session.stop();
      return pauseConflictedSharedDoc(deps, ownerUid);
    }
    const local = view.state.doc;
    sessRef = installSeams(session, deps, sharedDoc.shareCode, ownerUid);
    deps.setSharedDocForUid?.(ownerUid, sharedDoc);
    refreshOwnerPlugins(deps, ownerUid);
    replayAfterBind(deps, ownerUid, local);
    sessRef.commentsSync.pull();
    session.start();
    sessRef.lastStatus = { connected: true, queuedUpdates: 0 };
    if (isChipSession(ownerUid)) updateChip(sessRef.lastStatus);
    endSharedDocConnect(ownerUid);
    return true;
  } catch (err) {
    if (sessRef) {
      void teardownSession(sessRef, /* keepRecord */ true).catch((e) => surfaceError('collab teardown', e));
      refreshOwnerPlugins(deps, ownerUid);
    }
    // A 404/410 here means the room vanished since the probe; the retry
    // re-hosts it. Credentials trouble is worth saying once; a plain outage
    // just keeps retrying (a manual attempt reports whatever happened).
    // A refused credential is said only once it has kept being refused for a
    // minute: at startup and after a wake the sign-in may still be renewing.
    const authFail = err instanceof RoomsError && err.status === 401;
    const since = authFail ? (sharedDocRetries.get(ownerUid)?.authFailSince ?? Date.now()) : null;
    const say = manual || (since !== null && Date.now() - since >= SHARED_DOC_AUTH_GRACE_MS);
    return retrySharedDocLater(
      deps,
      ownerUid,
      sharedDoc,
      say
        ? `${relayFailureMessage(err, { initiating: false, verb: 'connect this shared document' })} Co-editing keeps retrying.`
        : undefined,
      since,
    );
  }
}

/** Make an open saved `.cmir` a shared document: host a persistent room
 *  seeded from it and write the room's pointer into the file, so the next
 *  person to open it joins automatically. Silent — no confirm, no share
 *  code — and quietly false when no relay is configured or it can't host
 *  document rooms. Anything typed while the room was being set up is
 *  replayed on top once it binds. */
export async function autoStartSharedDocFlow(deps: CollabUiDeps): Promise<boolean> {
  const r = await autoStartSharedDocInner(deps);
  if (typeof r === 'boolean') return r;
  // Another machine opened this same file first and hosts its room: join
  // that room instead of hosting a second one. Its pointer stays in memory
  // only — the claimer writes it into the file, and two machines writing
  // the same synced file is the very race this avoids. Anything typed here
  // since the file opened is replayed on top of the room's copy.
  //
  // Follow the claim only into a room holding EXACTLY this machine's copy of
  // the file, checked on the very state the session binds (no re-fetch
  // between check and use). Anyone who once had the file can derive its
  // claim; a room seeded with anything else, or already edited past the
  // shared starting point, is never joined automatically — host normally.
  // Residual risk, accepted: someone holding an EXACT copy of the file who
  // races its opener inside the claim window can host the room both end up
  // in, and so read edits made there. They already hold the content; the
  // window stays short (2 min TTL on the relay and here) and the winner
  // deletes the claim the moment its pointer is in the file.
  const ownerUid = deps.getOwnerUid?.() ?? '';
  const client = relayClient();
  const joined =
    ownerUid && client && (await roomSeeded(client, r.joinInstead.roomId))
      ? await joinClaimedRoom(deps, ownerUid, client, r.joinInstead, r.seeded)
      : 'mismatch';
  if (joined === 'mismatch') {
    console.info('[collab] not joining the claimed room (unseeded or different content) — hosting here instead');
    return (await autoStartSharedDocInner(deps, { noClaim: true })) === true;
  }
  return joined;
}

/** Join a claimed room and bind it into `ownerUid`'s doc — but only when the
 *  document the session imported is exactly `seeded` (this machine's copy of
 *  the file as opened). The session is checked before it is started: until
 *  then nothing is posted and no presence is announced, so a mismatch leaves
 *  no trace in the room. */
async function joinClaimedRoom(
  deps: CollabUiDeps,
  ownerUid: string,
  client: RoomsClient,
  pointer: SharedDocMetadata,
  seeded: PMNode,
): Promise<boolean | 'mismatch'> {
  const decoded = decodeShareCode(pointer.shareCode);
  if (!decoded || decoded.roomId !== pointer.roomId) return 'mismatch';
  let session: CollabSession;
  let sessRef: ActiveSession | null = null;
  try {
    session = await CollabSession.join({
      ...decoded,
      client,
      durableRoom: true,
      ...sessionTuning,
      callbacks: sessionCallbacks(deps, () => sessRef),
    });
  } catch {
    return 'mismatch';
  }
  if (!claimedStateMatches(session, seeded)) {
    await session.stop().catch(() => {});
    return 'mismatch';
  }
  const view = ownerViewFor(deps, ownerUid);
  if (!view || sessionFor(ownerUid)) {
    await session.stop().catch(() => {});
    return sessionFor(ownerUid)?.session.roomId === pointer.roomId;
  }
  // The room is the file as opened; what was typed here since goes on top.
  const local = view.state.doc;
  sharedDocBaselines.set(ownerUid, seeded);
  sessRef = installSeams(session, deps, pointer.shareCode, ownerUid);
  deps.setSharedDocForUid?.(ownerUid, pointer);
  refreshOwnerPlugins(deps, ownerUid);
  replayAfterBind(deps, ownerUid, local);
  sharedDocBaselines.delete(ownerUid);
  sessRef.commentsSync.pull();
  session.start();
  sessRef.lastStatus = { connected: true, queuedUpdates: 0 };
  if (isChipSession(ownerUid)) updateChip(sessRef.lastStatus);
  return true;
}

/** Whether the state `session` imported is exactly `seeded`. Any failure to
 *  read it (a malformed or hostile room) counts as a mismatch. */
function claimedStateMatches(session: CollabSession, seeded: PMNode): boolean {
  try {
    const ldoc = new LoroDoc();
    configTextStyle(ldoc);
    ldoc.import(session.loroDoc.export({ mode: 'snapshot' }));
    const room = createNodeFromLoroObj(schema, ldoc.getMap('doc') as never, new Map()) as PMNode;
    return room.eq(seeded);
  } catch {
    return false;
  }
}

/** Wait (bounded) for a just-claimed room to receive its seed: the claimer
 *  uploads it right after creating the room, and joining before that would
 *  show an empty document. */
async function roomSeeded(client: RoomsClient, roomId: string, timeoutMs = claimSeedWaitMs): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      const page = await client.fetchUpdates(roomId, 0);
      if (page.lastSeq > 0 || page.snapshot || page.snapshotUnchanged) return true;
    } catch {
      /* transient — keep waiting within the bound */
    }
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, 250));
  }
}
let claimSeedWaitMs = 20_000;
export function __setClaimSeedWaitMsForTests(ms: number | null): void {
  claimSeedWaitMs = ms ?? 20_000;
}

async function autoStartSharedDocInner(
  deps: CollabUiDeps,
  opts?: { noClaim?: boolean },
): Promise<boolean | { joinInstead: SharedDocMetadata; seeded: PMNode }> {
  if (!collabEnabled()) return false;
  const ownerUid = deps.getOwnerUid?.() ?? '';
  const view = ownerUid ? ownerViewFor(deps, ownerUid) : null;
  if (!view) return false;
  if (sessionFor(ownerUid)) return true;
  if (startsInFlight.has(ownerUid)) return false;
  startsInFlight.add(ownerUid);
  const seeded = view.state.doc;
  let sessRef: ActiveSession | null = null;
  try {
    await ensureBakedRelay();
    const client = relayClient();
    if (!client) return false;
    // First-opener claim: two machines opening this same file at once both
    // got here and each hosted a room (and wrote its own pointer into the
    // synced file). The claim lets the relay pick one; the other joins it.
    const fileDocId = docIdResolver?.(ownerUid) ?? null;
    const claim = fileDocId && !opts?.noClaim
      ? await deriveDocClaim(fileDocId, JSON.stringify(seeded.toJSON())).catch(() => undefined)
      : undefined;
    const hosted = await CollabSession.claimOrHostPersistent({
      pmDoc: seeded,
      client,
      claim,
      ...sessionTuning,
      callbacks: sessionCallbacks(deps, () => sessRef),
    });
    if ('claimedElsewhere' in hosted) return { joinInstead: hosted.claimedElsewhere, seeded };
    const { session, shareCode, sharedDoc } = hosted;
    // Pointer first: a partner opening the file must find THIS room rather
    // than host another.
    deps.setSharedDocForUid?.(ownerUid, sharedDoc);
    await deps.persistSharedDocForUid?.(ownerUid, sharedDoc);
    // The pointer is in the file: the claim has done its job. Retire it now
    // rather than leave it routing openers for its whole TTL.
    if (claim) void client.releaseDocClaim(claim.claimId).catch(() => {});
    const live = ownerViewFor(deps, ownerUid);
    if (!live || sessionFor(ownerUid)) {
      await session.stop();
      // Closed meanwhile: nothing will ever use this room — don't leave a
      // persistent one behind on the relay.
      if (!live) void client.deletePersistentDoc(sharedDoc.docId).catch(() => {});
      return sessionFor(ownerUid) != null;
    }
    const local = live.state.doc;
    sessRef = installSeams(session, deps, shareCode, ownerUid, { fresh: true });
    sessRef.commentsSync.seedFromView(live);
    session.loroDoc.getMap('meta').set('title', sessionDocTitle(ownerUid));
    session.loroDoc.commit({ origin: META_COMMIT_ORIGIN });
    refreshOwnerPlugins(deps, ownerUid);
    // The room was seeded from `seeded`; edits typed since go back on top.
    sharedDocBaselines.set(ownerUid, seeded);
    replayAfterBind(deps, ownerUid, local);
    sharedDocBaselines.delete(ownerUid);
    session.start();
    sessRef.lastStatus = { connected: true, queuedUpdates: 0 };
    if (isChipSession(ownerUid)) updateChip(sessRef.lastStatus);
    return true;
  } catch (err) {
    if (sessRef) void teardownSession(sessRef, /* keepRecord */ true).catch((e) => surfaceError('collab teardown', e));
    console.warn('[collab] could not start co-editing for a shared document:', err);
    return false;
  } finally {
    startsInFlight.delete(ownerUid);
  }
}

export async function copyInviteLinkFlow(): Promise<void> {
  const sess = actionSession();
  if (!sess) {
    showToast('This document has no active session');
    return;
  }
  const link = buildJoinLink({
    shareCode: sess.shareCode,
    guestPass: sess.session.guestPass,
  });
  const ok = await navigator.clipboard?.writeText(link).then(
    () => true,
    () => false,
  );
  showToast(ok ? 'Invite link copied' : 'Could not copy the invite link');
}

/** Copy the focused session's VIEW code (spectator twin of the share code). */
export async function copyViewCodeFlow(): Promise<void> {
  const sess = actionSession();
  const code = sess ? viewCodeFromShareCode(sess.shareCode) : null;
  if (!sess || !code) {
    showToast('This document has no active session');
    return;
  }
  const ok = await navigator.clipboard?.writeText(code).then(
    () => true,
    () => false,
  );
  showToast(ok ? 'View code copied — whoever joins with it watches, without editing' : 'Could not copy the view code');
}

/** Copy the focused session's VIEW link (view code + view pass). */
export async function copyViewLinkFlow(): Promise<void> {
  const sess = actionSession();
  if (!sess) {
    showToast('This document has no active session');
    return;
  }
  const pass = await sess.session.ensureViewPass().catch(() => null);
  const code = viewCodeFromShareCode(sess.shareCode);
  if (!pass || !code) {
    showToast('View links are not available for this session — share the view code instead');
    return;
  }
  const link = buildJoinLink({ shareCode: code, guestPass: pass });
  const ok = await navigator.clipboard?.writeText(link).then(
    () => true,
    () => false,
  );
  showToast(ok ? 'View link copied — whoever opens it watches, without editing' : 'Could not copy the view link');
}

export async function copyShareCodeFlow(): Promise<void> {
  const sess = actionSession();
  if (!sess) {
    showToast('This document has no active session');
    return;
  }
  const ok = await navigator.clipboard?.writeText(sess.shareCode).then(
    () => true,
    () => false,
  );
  showToast(ok ? 'Share code copied' : 'Could not copy the share code');
}

/** Re-publish the owner doc's display name to its live session's meta
 *  map. Host-only (the shared title tracks the HOST's file; a joiner's
 *  local Save-As must not rename the session for everyone), and a
 *  no-op without a session for `uid`, without a resolvable name, or
 *  when the name is unchanged. The shells call this whenever a doc's
 *  filename commits (Save / Save-As), so a session started on an
 *  untitled doc gets its name the moment the host saves — and every
 *  joiner's meta subscription adopts it live. */
export function republishSessionTitle(uid: string | null): void {
  if (!uid) return;
  const sess = sessions.get(uid);
  if (!sess || sess.session.role !== 'host') return;
  const name = sessionDocTitle(uid);
  if (!name || name === sharedDocTitle(sess.session)) return;
  sess.session.loroDoc.getMap('meta').set('title', name);
  sess.session.loroDoc.commit({ origin: META_COMMIT_ORIGIN });
}

/** The host-published doc title from the room's meta map ('' when the
 *  host predates title publishing or hasn't named the doc). */
function sharedDocTitle(session: CollabSession): string {
  const t = session.loroDoc.getMap('meta').get('title');
  return typeof t === 'string' ? t.trim() : '';
}

/** Adopt the shared title in this window (joiner/resume paths). */
function adoptSharedTitle(deps: CollabUiDeps, session: CollabSession): void {
  const title = sharedDocTitle(session);
  if (title) deps.setDocTitle?.(title);
}

/** The name to publish/label a session with: the OWNER doc's own filename (via
 *  the host-set resolver), NOT `document.title` — in multi-pane that's every
 *  open doc joined by " · ", so a joiner would inherit a window title naming all
 *  of the host's open docs. Falls back to parsing the single-doc window title
 *  when no resolver is set (tests / pre-wire) or the uid can't be resolved. */
function sessionDocTitle(ownerUid: string | null | undefined): string {
  const byUid = ownerUid ? docTitleResolver?.(ownerUid) : null;
  if (byUid != null) return byUid.trim();
  const t = document.title;
  const cut = t.lastIndexOf(' — CardMirror');
  if (cut > 0) return t.slice(0, cut);
  return t === 'CardMirror' ? '' : t;
}

/** Shared invite-send tail: sealed pairing message, version-floored so
 *  pre-invite clients get the update-required toast instead of a dead
 *  card row. Assumes an active session. */
async function sendInviteTo(
  target: { codes: string[]; label: string; via?: string },
  shareCode: string,
  ownerUid: string | null | undefined,
  mode: 'edit' | 'view' = 'edit',
): Promise<void> {
  const item = buildRoomInviteItem({
    shareCode,
    title: sessionDocTitle(ownerUid),
  });
  // Movable-format rooms carry the higher floor: a pre-movable build
  // joining one couldn't read its containers at all, so it must get
  // the decline-with-update-toast instead of a broken join.
  const format = actionSession()?.session.childrenFormat() ?? 'list';
  const res = await pairingRelayClient.send(target.codes, item, {
    via: target.via,
    minReceiverVersion: roomInviteFloor(format, mode),
  });
  const verb = mode === 'view' ? 'Invited to watch' : 'Invited';
  if (res.fail === 0) showToast(`${verb} ${target.label} ✓`);
  else if (res.ok === 0) showToast(`Couldn't reach ${target.label}`);
  else showToast(`${verb} ${target.label} (${res.fail} failed)`);
}

/** Send a session invite to the starred partner/group. */
export async function inviteStarredFlow(): Promise<void> {
  if (!collabEnabled()) return;
  const sess = actionSession();
  if (!sess) {
    showToast('This document has no active session — start one first');
    return;
  }
  if (!settings.get('pairingEnabled')) {
    showToast('Card sharing is off — invites travel through it');
    return;
  }
  const target = resolveStarredTarget(
    settings.get('pairingStarred'),
    settings.get('pairingPartners'),
    settings.get('pairingGroups'),
  );
  if (!target) {
    showToast('Star a partner or group in the Send pill first');
    return;
  }
  if (target.codes.length === 0) {
    showToast('The starred group has no recipients yet');
    return;
  }
  await sendInviteTo(target, sess.shareCode, sess.ownerUid);
}

/** The Send pill's click-to-invite (§6 picker-first flow): with no
 *  active session, START one on the current doc, then invite the
 *  picked partner/group; with one active, just invite. */
export async function inviteTargetFlow(
  deps: CollabUiDeps,
  target: { codes: string[]; label: string; via?: string; mode?: 'edit' | 'view' },
): Promise<void> {
  if (!collabEnabled()) return;
  if (!settings.get('pairingEnabled')) {
    showToast('Card sharing is off — invites travel through it');
    return;
  }
  if (target.codes.length === 0) {
    showToast('That group has no recipients yet');
    return;
  }
  let sess = sessionFor(deps.getOwnerUid?.());
  if (!sess) {
    await startSessionFlow(deps);
    sess = sessionFor(deps.getOwnerUid?.());
    if (!sess) return; // start failed/cancelled — its toast explains
  }
  if (target.mode === 'view') {
    const viewCode = viewCodeFromShareCode(sess.shareCode);
    if (!viewCode) return;
    await sendInviteTo(target, viewCode, sess.ownerUid, 'view');
    return;
  }
  await sendInviteTo(target, sess.shareCode, sess.ownerUid);
}

/** Terminate/leave a session and clear its resumable record — the shared core
 *  of the explicit End command and the close dialog's End/Leave choice (no
 *  prompt; the caller already confirmed). Host ends for everyone (tombstones the
 *  room); a participant just disconnects. */
/** End (host) or leave (guest) a session. Returns false when a host End
 *  couldn't tombstone the room (offline / filtered network) — the session is
 *  left LIVE and nothing is torn down, so the caller must abort whatever
 *  close it was driving. Reporting success without the tombstone let invited
 *  peers keep editing a room the host believed was over, with the local
 *  record (the host's only handle for ending it) already deleted (audit +
 *  field find, 2026-07-10). A guest Leave has no server side and always
 *  succeeds. */
async function endOrLeaveSession(sess: ActiveSession): Promise<boolean> {
  const isHost = sess.session.role === 'host';
  // Disconnect first (final drain attempt), THEN tombstone for a host end —
  // and only tear down once the room is actually gone. endRoomOnRelay treats
  // an already-ended/expired room (410/404) as success.
  sess.cursors.farewell(); // announce departure while the stream is still up
  // ...and that it is a real departure, which the host's solo auto-end acts
  // on (a reload or keep-the-session close sends only the farewell above).
  sess.cursors.announceLeave();
  await sess.session.stop();
  if (isHost) {
    try {
      await endRoomOnRelay(sess.session.roomId);
    } catch (err) {
      // Reconnect and keep the session (and its record) intact — the user
      // retries once the relay is reachable.
      sess.session.start();
      showToast(
        `Couldn't end the session — check your connection and try again. (${err instanceof Error ? err.message : err})`,
      );
      return false;
    }
  }
  // Registry drop before the record delete, so a late stream frame's
  // onEnded no-ops.
  // A host End tombstoned the room; a guest Leave leaves it alive and
  // rejoinable from Join session.
  const cleared = teardownSession(sess, false, /* roomOver */ isHost);
  refreshChipForFocus(); // repaint from live truth (a stale snapshot left ghost chips — field find, 2026-08-12)
  await cleared; // record actually gone before we return
  return true;
}

/** Close a co-edited doc but KEEP its session resumable: disconnect (a final
 *  drain attempt), persist the CRDT — including edits that never reached the
 *  relay — then drop the live binding while leaving the stored record behind.
 *  The home-screen Sessions list resumes it; unsynced edits flush on rejoin.
 *  Called from the always-loaded close paths via collab-hooks. */
async function closeKeepResumableSession(uid: string): Promise<boolean> {
  const sess = sessionFor(uid);
  if (!sess) return true;
  await sess.session.stop(); // disconnect only — the room + record survive
  // Capture the final state (incl. any still-unsynced edits) AFTER the drain so
  // sentVersion is accurate — VERIFIED: the close path drops the recovery
  // journal, so this record is about to be the doc's only copy. A silent
  // storage failure must abort the close, not lose the doc (audit find,
  // 2026-07-10).
  if (!(await sess.persist.verifiedFlush())) {
    sess.session.start(); // reconnect; the session stays live, caller aborts
    return false;
  }
  void teardownSession(sess, /* keepRecord */ true).catch((e) => surfaceError('collab teardown', e));
  refreshChipForFocus(); // repaint from live truth (a stale snapshot left ghost chips — field find, 2026-08-12)
  return true;
}

/** Close a co-edited doc by ending/leaving its session (clears the record).
 *  False = a host End failed to tombstone; nothing was torn down. */
async function closeEndOrLeaveSession(uid: string): Promise<boolean> {
  const sess = sessionFor(uid);
  if (!sess) return true;
  return endOrLeaveSession(sess);
}

export async function endSessionFlow(deps: CollabUiDeps): Promise<void> {
  // Ends the FOCUSED doc's session (the one the user is looking at).
  const sess = sessionFor(deps.getOwnerUid?.());
  if (!sess) {
    showToast('No active session');
    return;
  }
  const isHost = sess.session.role === 'host';
  const isSpectator = sess.session.role === 'spectator';
  // In-app overlay, NOT window.confirm: Electron's native confirm on
  // Windows/Linux never hands keyboard focus back to the renderer —
  // the editor was untypeable until a reload (field bug, 2026-07-03).
  const choice = await confirmDialog(
    isHost
      ? 'Participants keep their current copy.'
      : isSpectator
        ? 'This copy stays as it is now and becomes editable.'
        : 'Your copy stays as it is now.',
    {
      title: isHost ? 'End the session for everyone?' : isSpectator ? 'Stop watching?' : 'Leave the session?',
      okLabel: isHost ? 'End Session' : isSpectator ? 'Stop Watching' : 'Leave Session',
    },
  );
  if (!choice) return;
  // A failed host End (relay unreachable) already toasted and left the
  // session live — don't repaint plugins or claim success.
  if (!(await endOrLeaveSession(sess))) return;
  if (deps.refreshPluginsForUid) deps.refreshPluginsForUid(sess.ownerUid);
  else deps.refreshPlugins();
  showToast(isHost ? 'Session ended' : isSpectator ? 'Stopped watching' : 'Left the session');
  deps.getView()?.focus();
}

/** Test seam: the session the user is looking at (focused doc's, or the sole
 *  session), or null. */
export function activeSession(): CollabSession | null {
  return chipSession()?.session ?? null;
}

/** Recover Previous Version command body. Lives here (not in the
 *  recover module) so the lazy-loaded collab-ui module is the single
 *  entry point index.ts's command wiring already uses, and so the
 *  recover module needs no import back into this one. */
export async function recoverPreviousVersionFlow(
  openDoc?: import('./collab-recover-ui.js').OpenRecoveredDoc,
  solo?: {
    docId: string | null;
    docTitle: string;
    currentDoc?: import('prosemirror-model').Node | null;
  },
): Promise<void> {
  const m = await import('./collab-recover-ui.js');
  await m.openRecoverPreviousVersion(activeSession(), openDoc, solo);
}

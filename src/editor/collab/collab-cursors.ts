/**
 * Presence cursors (M4, in v1 by decision) + AI-lease advertisement.
 *
 * Transport: the room's presence channel — encrypted fan-out frames the
 * relay never stores (hot path at cursor-move rates; a lost frame just
 * means a briefly stale cursor). Every frame carries a 1-byte type:
 *
 *   0x01  loro EphemeralStore bytes — partner cursor/selection state.
 *         loro-prosemirror's cursor plugin does all the hard parts
 *         (PM selection → stable loro cursors → decorations); we only
 *         pipe its store's local updates out and apply remote bytes in.
 *   0x02  lease advertisement JSON — "AI is editing here" (§4.6,
 *         NON-enforcing). Raw PM positions, valid when converged and
 *         advisory always: the partner maps them through local edits
 *         and repaints on each re-broadcast (every LEASE_MS while any
 *         lease is held, cleared when none are).
 *   0x03  RESERVED — the fork's original build (main, 0.1.0-beta.14)
 *         sends membership heartbeats {peer, name, color, cursor,
 *         leave, at} on this id every 5s. Never reuse it: a mixed-
 *         version room would read every heartbeat as something else.
 *   0x04  explicit departure JSON {t:'leave', peer} — the peer chose
 *         Leave/End. Unlike the store delete of farewell() (also sent
 *         on reload and on a keep-the-session close) and unlike expiry
 *         (sleep, Wi-Fi loss), this is what the solo auto-end acts on.
 *         Older clients (upstream and main) ignore unknown frame types.
 *
 * Throttling: local cursor updates coalesce to ≤1 frame per
 * CURSOR_THROTTLE_MS (trailing edge, so the final resting position
 * always ships). A 15s keepalive re-broadcast defeats the ephemeral
 * store's timeout while the user reads without moving the caret.
 */

import { Plugin, PluginKey, Selection } from 'prosemirror-state';
import { Decoration, DecorationSet } from 'prosemirror-view';
import type { EditorView } from 'prosemirror-view';
import { CursorEphemeralStore, LoroEphemeralCursorPlugin } from 'loro-prosemirror';
import type { PeerID } from 'loro-crdt';
import { settings } from '../settings.js';
import type { CollabSession } from './collab-session.js';
import { leasedRanges } from '../ai/edit-coordinator.js';
import { preciseScrollIntoView } from '../precise-scroll.js';

/** Fallback presence name when no display name is set. Desktop keeps
 *  the old 'Partner'; web guests get a STABLE per-browser 'Guest NNN'
 *  (persisted) so two link-joiners in one room are tellable apart. */
function defaultPresenceName(): string {
  try {
    if (!window.localStorage || (window as { electronAPI?: unknown }).electronAPI) {
      return 'Partner';
    }
    const existing = window.localStorage.getItem('pmd-web-guest-name');
    if (existing) return existing;
    const name = `Guest ${100 + Math.floor(Math.random() * 900)}`;
    window.localStorage.setItem('pmd-web-guest-name', name);
    return name;
  } catch {
    return 'Partner';
  }
}

const FRAME_CURSOR = 0x01;
const FRAME_LEASE = 0x02;
// 0x03 is main's member heartbeat (see header) — never send or parse it.
const FRAME_LEAVE = 0x04;
// 250ms: a cursor that repaints four times a second still reads as live
// (the trailing edge sends the final resting position), and presence
// egress scales linearly with this while a typist holds the throttle
// open (2026-07-24 egress audit).
const CURSOR_THROTTLE_MS = 250;
// Receive-side drain cadence (perf study 2026-08-06): every remote
// cursor frame used to trigger its own full editor dispatch + an
// all-peers decoration rebuild in the vendored cursor plugin — up to
// ~20/sec with five active typists, and SSE chunk bursts amplified
// rather than coalesced. One notch coarser than the send throttle:
// arrivals from N peers interleave, so the receive side sees N× the
// per-peer rate.
const CURSOR_RECEIVE_COALESCE_MS = 150;
const KEEPALIVE_MS = 15_000;
const LEASE_MS = 2_000;
const STORE_TIMEOUT_MS = 45_000;

/** Deterministic per-peer cursor color: readable on light and dark
 *  themes (fixed S/L, hue from the peer id). */
export function peerColor(peerId: string): string {
  let h = 0;
  for (const ch of peerId) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return `hsl(${h}, 70%, 45%)`;
}

/** CursorEphemeralStore that can absorb a BATCH of remote payloads
 *  with exactly ONE listener notification at the end — the vendored
 *  cursor plugin schedules a full dispatch + decoration rebuild per
 *  notification, so per-frame apply made every arriving frame a full
 *  editor update. Presence is display-only state (nothing here touches
 *  the document CRDT); the only behavior change is remote cursors
 *  repainting on the drain cadence, and the send throttle's own
 *  comment already declares 4/sec "reads as live". */
/** CursorEphemeralStore that can absorb a BATCH of remote payloads
 *  with exactly ONE listener notification at the end — the vendored
 *  cursor plugin (via the ephemeral adapter's `subscribeBy`) schedules
 *  a full dispatch + all-peers decoration rebuild per notification, so
 *  per-frame apply made every arriving frame a full editor update.
 *  Presence is display-only state (nothing here touches the document
 *  CRDT); the only behavior change is remote cursors repainting on the
 *  drain cadence, and the send throttle's own comment already declares
 *  4/sec "reads as live".
 *
 *  NOTE the override target: the plugin subscribes through
 *  `subscribeBy` (whose implementation calls super.subscribe directly),
 *  NOT through `subscribe` — overriding the latter intercepts nothing. */
class CoalescingCursorStore extends CursorEphemeralStore {
  private readonly originals = new Set<(by: 'local' | 'import' | 'timeout') => void>();
  private suppress = false;
  private pending: 'import' | 'timeout' | null = null;
  /** getAll() memo: the vendored plugin calls getAll() once per rebuild
   *  PLUS once per peer from the default createCursor, and each call
   *  Cursor.decode()s every peer's anchor and focus (wasm) — (1+P)×2P
   *  decodes per rebuild, on every remote doc transaction (2026-09-01
   *  review, PH-A3). One decode pass per store mutation instead. */
  private allMemo: ReturnType<CursorEphemeralStore['getAll']> | null = null;
  /** This peer's name/colour, kept in the store even with no caret: the
   *  cursor plugin clears the local state when the editor loses focus (and
   *  isn't installed at all with partner cursors off), and that made the
   *  peer vanish from the room for everyone — the presence dots and the
   *  shared-file writer election both count members from this store. */
  presenceUser: { name: string; color: string } | null = null;

  private invalidate(): void {
    this.allMemo = null;
  }

  override getAll(): ReturnType<CursorEphemeralStore['getAll']> {
    if (this.allMemo === null) this.allMemo = super.getAll();
    return this.allMemo;
  }

  override setLocal(...args: Parameters<CursorEphemeralStore['setLocal']>): ReturnType<CursorEphemeralStore['setLocal']> {
    this.invalidate();
    const [state] = args;
    // A clear (blur / plugin teardown) drops only the caret; the farewell
    // is the one way out of the room (it deletes the entry directly).
    if (this.presenceUser && !state.anchor && !state.focus && !state.user) {
      return super.setLocal({ user: this.presenceUser });
    }
    return super.setLocal(...args);
  }

  override apply(...args: Parameters<CursorEphemeralStore['apply']>): ReturnType<CursorEphemeralStore['apply']> {
    this.invalidate();
    return super.apply(...args);
  }

  override subscribeBy(listener: (by: 'local' | 'import' | 'timeout') => void): () => void {
    this.originals.add(listener);
    const unsub = super.subscribeBy((by: 'local' | 'import' | 'timeout') => {
      this.invalidate(); // covers 'timeout' expiry (a removal we never see as apply/setLocal)
      if (this.suppress && by !== 'local') {
        // 'timeout' beats 'import' for the replay: expiry removes
        // peers, and a rebuild must not resurrect them under a
        // softer label.
        this.pending = this.pending === 'timeout' ? 'timeout' : by;
        return;
      }
      listener(by);
    });
    return () => {
      this.originals.delete(listener);
      unsub();
    };
  }

  /** Apply buffered remote payloads; notify subscribers once. Store
   *  notifications are synchronous within apply(), so a synchronous
   *  release window is sufficient (verified against loro-crdt 1.13). */
  applyBatch(payloads: Uint8Array[]): void {
    this.suppress = true;
    this.pending = null;
    try {
      for (const p of payloads) {
        try {
          this.apply(p);
        } catch {
          /* malformed/foreign frame — drop it alone */
        }
      }
    } finally {
      this.suppress = false;
      const by = this.pending;
      this.pending = null;
      if (by) for (const l of this.originals) l(by);
    }
  }
}

function frame(type: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(payload.length + 1);
  out[0] = type;
  out.set(payload, 1);
  return out;
}

interface LeaseAd {
  /** Sender's loro peer id — the receiver drops its own echoes (the
   *  relay's presence fan-out includes the poster's own stream). */
  peer: string;
  /** Sender's display name for the tag ("Priya's AI"). */
  name: string;
  ranges: { from: number; to: number; label: string }[];
}

const leaseAdsKey = new PluginKey<DecorationSet>('collab-lease-ads');

export interface CursorsHandle {
  /** Announce departure to partners now (call before dispose/stop).
   *  `keepalive`: the page is unloading — let the browser finish the post. */
  farewell(opts?: { keepalive?: boolean }): void;
  /** Tell partners this peer is LEAVING the session for good (explicit
   *  Leave/End — not a reload, a parked close or a dropped connection).
   *  Call alongside farewell(), before stop(). */
  announceLeave(): void;
  /** True when no partner is visible now AND the last one(s) to go left
   *  explicitly (announceLeave) — never when a partner merely went quiet
   *  (sleep, Wi-Fi loss, a reload, a keep-the-session close). */
  partnersLeftExplicitly(now?: number): boolean;
  /** Re-announce presence (after a stream reconnect). */
  rebroadcast(): void;
  /** Session plugins: the stock cursor plugin + the lease-ad renderer. */
  plugins(): Plugin[];
  /** Feed an incoming (decrypted) presence frame. */
  applyRemote(bytes: Uint8Array): void;
  /** Peer ids currently visible in the presence store (self excluded).
   *  Every peer announces itself whether or not it shows partner cursors
   *  (or has its editor focused), so this is the room's membership as of
   *  the last keepalive — still best-effort: a peer that just joined may
   *  not have been heard from yet. */
  visiblePeers(): string[];
  /** Everyone in the room right now — self first, then visible remotes —
   *  each with a display name + dot color, for the "who's here" presence
   *  dots. Remotes appear once they've broadcast presence (on join, and on
   *  every keepalive); self is always included. */
  presence(): { peer: string; name: string; color: string; self: boolean }[];
  /** Jump to partner `peer`'s live cursor: put the local caret there, focus
   *  the editor and scroll it to the middle of the view (clicking their
   *  profile circle). False when they have no rendered caret right now
   *  (cursors off, expired, or not broadcast yet). */
  jumpToPeer(peer: string): boolean;
  dispose(): void;
}

export function installCursorPresence(
  session: CollabSession,
  getView: () => EditorView | null,
): CursorsHandle {
  const peerId = session.loroDoc.peerIdStr as PeerID;
  const store = new CoalescingCursorStore(peerId, STORE_TIMEOUT_MS);
  let disposed = false;

  // --- outbound: cursor bytes, throttled trailing-edge ---
  let sendTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingBytes: Uint8Array | null = null;
  /** Last frame actually sent — an unchanged cursor re-emitted by the
   *  store produces identical bytes, and resending them buys nothing.
   *  Cleared by the keepalive so idle-expiry refresh still goes out. */
  let lastSentBytes: Uint8Array | null = null;
  /** Local state at the moment of farewell(). The departure frame is a
   *  store DELETE, and the store's local state is our own entry — so an
   *  aborted departure (host End that failed to tombstone, keep-resumable
   *  close whose flush failed → session.start()) had nothing to
   *  re-announce until the next editor transaction. rebroadcast() restores
   *  it (knock-on audit 2026-09-02). */
  let partingLocal: ReturnType<typeof store.getLocal> = undefined;
  const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  };
  const unsubLocal = store.subscribeLocalUpdates((bytes: Uint8Array) => {
    if (disposed) return;
    // Partner cursors off: our caret stays private, but our presence (name
    // and colour) still goes out — the keepalive below re-sends it caret-free.
    if (!cursorsEnabled() && store.getLocal()?.anchor) return;
    pendingBytes = bytes;
    sendTimer ??= setTimeout(() => {
      sendTimer = null;
      if (pendingBytes && !disposed && !(lastSentBytes && sameBytes(pendingBytes, lastSentBytes))) {
        lastSentBytes = pendingBytes;
        void session.sendPresence(frame(FRAME_CURSOR, pendingBytes));
      }
      pendingBytes = null;
    }, CURSOR_THROTTLE_MS);
  });

  // Keepalive: the store expires idle entries; a reading (not typing)
  // partner must not vanish. Re-setting the local state re-emits it —
  // and clears the dedupe baseline so the (byte-identical) refresh
  // frame actually reaches peers before their expiry timer fires.
  const keepalive = setInterval(() => {
    if (disposed) return;
    const local = store.getLocal();
    if (local) {
      lastSentBytes = null;
      store.setLocal(cursorsEnabled() ? local : { user });
    }
  }, KEEPALIVE_MS);

  const user = {
    name: settings.get('pairingDisplayName').trim() || defaultPresenceName(),
    color: peerColor(peerId),
  };
  // In the room from the start, caret or not (see presenceUser).
  store.presenceUser = user;
  store.setLocal({ user });

  /** Re-send our presence now (a partner just appeared, or the stream came
   *  back) rather than at the next keepalive. Nothing after a farewell. */
  const reannounce = (): void => {
    const local = store.getLocal();
    if (!local) return;
    lastSentBytes = null;
    store.setLocal(local);
  };

  // --- inbound cursor coalescing buffer (see CURSOR_RECEIVE_COALESCE_MS) ---
  let cursorBuf: Uint8Array[] = [];
  let drainTimer: ReturnType<typeof setTimeout> | null = null;

  // --- explicit departures (FRAME_LEAVE), for the solo auto-end ---
  /** Peers that announced Leave → whether the store has since dropped them
   *  (a peer seen gone and then present again came back, and is un-left). */
  const leftPeers = new Map<string, boolean>();
  /** When each remote peer was last seen present (stamped by
   *  partnersLeftExplicitly) — picks out the LAST partner to go. */
  const lastSeen = new Map<string, number>();

  // --- outbound: lease ads on a slow heartbeat ---
  let lastLeaseCount = 0;
  const leaseTimer = setInterval(() => {
    if (disposed) return;
    const view = getView();
    if (!view) return;
    const ranges = leasedRanges(view.state).map((r) => ({ ...r, label: 'AI' }));
    if (ranges.length === 0 && lastLeaseCount === 0) return; // nothing, and nothing to clear
    lastLeaseCount = ranges.length;
    const ad: LeaseAd = { peer: peerId, name: user.name, ranges };
    void session.sendPresence(frame(FRAME_LEASE, new TextEncoder().encode(JSON.stringify(ad))));
  }, LEASE_MS);

  // --- inbound lease rendering ---
  const applyLeaseAd = (ad: LeaseAd): void => {
    // The relay fans presence back to the poster's own stream — the
    // sender must not render its own advertisement on top of the real
    // local AI-working box (field: "partner's AI" on the running machine).
    if (ad.peer === peerId) return;
    const view = getView();
    if (!view || view.isDestroyed) return;
    const who = (ad.name || 'Partner').trim() || 'Partner';
    const decos = ad.ranges
      .filter((r) => r.from >= 0 && r.to > r.from && r.to <= view.state.doc.content.size)
      .flatMap((r) => [
        Decoration.inline(r.from, r.to, { class: 'pmd-collab-lease-ad' }),
        Decoration.widget(r.from, () => {
          const tag = document.createElement('span');
          tag.className = 'pmd-collab-lease-ad-tag';
          tag.textContent = `✦ ${who}'s ${r.label}`;
          return tag;
        }),
      ]);
    const tr = view.state.tr.setMeta(leaseAdsKey, DecorationSet.create(view.state.doc, decos));
    view.dispatch(tr);
  };

  const leaseAdsPlugin = new Plugin<DecorationSet>({
    key: leaseAdsKey,
    state: {
      init: () => DecorationSet.empty,
      apply(tr, prev) {
        const next = tr.getMeta(leaseAdsKey) as DecorationSet | undefined;
        if (next) return next;
        // Advisory ranges ride along with local edits between
        // re-broadcasts; each fresh ad replaces them wholesale.
        return prev.map(tr.mapping, tr.doc);
      },
    },
    props: {
      decorations(state) {
        return leaseAdsKey.getState(state);
      },
    },
  });

  const cursorEls = new Map<string, { sig: string; el: HTMLElement }>();
  const cursorElementFor = (peer: string): HTMLElement => {
    let name = 'Partner';
    let color = peerColor(peer);
    try {
      const st = (store.getAllStates() as Record<string, { user?: { name?: string; color?: string } }>)[peer];
      if (typeof st?.user?.name === 'string' && st.user.name.trim()) name = st.user.name;
      if (typeof st?.user?.color === 'string' && st.user.color) color = st.user.color;
    } catch {
      /* store shape/timing — defaults are fine */
    }
    const sig = `${name}\u0000${color}`;
    const hit = cursorEls.get(peer);
    if (hit && hit.sig === sig) return hit.el;
    const el = document.createElement('span');
    el.classList.add('ProseMirror-loro-cursor');
    el.setAttribute('style', `border-color: ${color}`);
    const label = document.createElement('div');
    label.setAttribute('style', `background-color: ${color}`);
    label.textContent = name;
    el.append(document.createTextNode('\u2060'), label, document.createTextNode('\u2060'));
    cursorEls.set(peer, { sig, el });
    return el;
  };

  return {
    plugins(): Plugin[] {
      if (!cursorsEnabled()) return [leaseAdsPlugin];
      return [
        LoroEphemeralCursorPlugin(store, {
          user,
          // Per-peer selection tint (the stock default is one fixed
          // yellow for everyone).
          createSelection: (peer) => ({
            class: 'loro-selection',
            style: `background-color: ${peerColor(peer).replace(')', ', 0.22)').replace('hsl', 'hsla')}`,
          }),
          // Memoized caret widgets: the stock createCursor built a fresh
          // <span>+<div> per peer per rebuild, so WidgetType.eq failed
          // and ProseMirror re-inserted every remote caret on every
          // remote transaction — layout churn at up to ~8Hz on a big
          // doc (2026-09-01 review, PH-A3). Same element while the
          // peer's name/color are unchanged → PM leaves it alone.
          createCursor: (peer) => cursorElementFor(peer),
        }),
        leaseAdsPlugin,
      ];
    },
    visiblePeers(): string[] {
      try {
        return Object.keys(store.getAllStates()).filter((p) => p !== peerId);
      } catch {
        return [];
      }
    },
    presence(): { peer: string; name: string; color: string; self: boolean }[] {
      const out = [{ peer: String(peerId), name: user.name, color: user.color, self: true }];
      try {
        const states = store.getAllStates() as Record<
          string,
          { user?: { name?: string; color?: string } }
        >;
        for (const p of Object.keys(states)) {
          if (p === peerId) continue;
          const nm = states[p]?.user?.name;
          const name = (typeof nm === 'string' && nm.trim()) || 'Partner';
          out.push({ peer: p, name, color: peerColor(p), self: false });
        }
      } catch {
        /* store shape / timing — self-only is safe */
      }
      return out;
    },
    jumpToPeer(peer: string): boolean {
      // The partner's caret widget is the memoized element above — it sits
      // in the editor DOM exactly while the cursor plugin renders their
      // caret, so its DOM position IS their cursor position.
      const view = getView();
      const el = cursorEls.get(peer)?.el;
      if (disposed || !view || view.isDestroyed || !el || !view.dom.contains(el)) return false;
      try {
        const pos = Math.max(0, Math.min(view.posAtDOM(el, 0), view.state.doc.content.size));
        view.dispatch(view.state.tr.setSelection(Selection.near(view.state.doc.resolve(pos))));
        view.focus();
      } catch {
        /* unresolvable position — still bring their caret on screen */
      }
      if (el.isConnected) preciseScrollIntoView(view, el, 'center');
      else view.dispatch(view.state.tr.scrollIntoView());
      return true;
    },
    applyRemote(bytes: Uint8Array): void {
      if (disposed || bytes.length < 2) return;
      const type = bytes[0];
      const payload = bytes.subarray(1);
      if (type === FRAME_CURSOR) {
        // Buffer + trailing drain: one store batch (→ one dispatch,
        // one decoration rebuild) per window, however many frames or
        // SSE-burst fragments arrived. Expiry stays the store's timer.
        cursorBuf.push(payload);
        drainTimer ??= setTimeout(() => {
          drainTimer = null;
          if (disposed) return;
          const batch = cursorBuf;
          cursorBuf = [];
          const known = new Set(Object.keys(store.getAllStates()));
          store.applyBatch(batch);
          // Someone new in the room: tell them we're here now, not at our
          // next keepalive — until they hear from us they count themselves
          // alone (and, for a shared file, its one writer).
          if (Object.keys(store.getAllStates()).some((p) => p !== peerId && !known.has(p))) reannounce();
        }, CURSOR_RECEIVE_COALESCE_MS);
      } else if (type === FRAME_LEASE) {
        try {
          applyLeaseAd(JSON.parse(new TextDecoder().decode(payload)) as LeaseAd);
        } catch {
          /* malformed — drop */
        }
      } else if (type === FRAME_LEAVE) {
        try {
          const { t, peer } = JSON.parse(new TextDecoder().decode(payload)) as { t?: unknown; peer?: unknown };
          if (t === 'leave' && typeof peer === 'string' && peer && peer !== peerId && !leftPeers.has(peer)) {
            leftPeers.set(peer, false);
          }
        } catch {
          /* malformed — drop */
        }
      }
    },
    announceLeave(): void {
      if (disposed) return;
      void session.sendPresence(frame(FRAME_LEAVE, new TextEncoder().encode(JSON.stringify({ t: 'leave', peer: peerId }))));
    },
    partnersLeftExplicitly(now = Date.now()): boolean {
      let present: string[];
      try {
        present = Object.keys(store.getAllStates()).filter((p) => p !== peerId);
      } catch {
        return false; // store shape / timing — never end on a guess
      }
      const inStore = new Set(present);
      for (const [p, seenGone] of leftPeers) {
        if (!inStore.has(p)) leftPeers.set(p, true);
        else if (seenGone) leftPeers.delete(p); // back after leaving: a rejoin, not a departure
      }
      // A leaver's own farewell delete may land after its leave frame, so
      // a left peer still in the store counts as gone.
      let partnerHere = false;
      for (const p of present) {
        if (leftPeers.has(p)) continue;
        lastSeen.set(p, now);
        partnerHere = true;
      }
      if (partnerHere || leftPeers.size === 0) return false;
      // Alone, and someone left on purpose. Act only if the LAST partner(s)
      // to disappear are among the leavers: a partner who went to sleep
      // after another one left must not be ended out of the session.
      let last = -1;
      for (const t of lastSeen.values()) last = Math.max(last, t);
      for (const [p, t] of lastSeen) if (t === last && !leftPeers.has(p)) return false;
      return true;
    },
    farewell(opts: { keepalive?: boolean } = {}): void {
      // Departure frame, sent SYNCHRONOUSLY and before dispose/stop: the
      // ephemeral store's only expiry is its 45s timeout, and dispose()
      // set `disposed` before unhooking, so a leaving peer's caret and
      // presence dot lingered on every partner for up to 45s — during
      // exactly the "did they leave?" moment (2026-09-01 review, PH-A10).
      // An ephemeral delete is a payload shape old clients already apply.
      if (disposed) return;
      try {
        partingLocal = store.getLocal() ?? partingLocal;
        let bytes: Uint8Array | null = null;
        const off = store.subscribeLocalUpdates((b: Uint8Array) => {
          bytes = b;
        });
        try {
          store.delete(peerId as never);
        } finally {
          off();
        }
        if (bytes) void session.sendPresence(frame(FRAME_CURSOR, bytes), opts);
      } catch {
        /* best-effort — the 45s expiry remains the backstop */
      }
    },
    rebroadcast(): void {
      // After a stream reconnect nothing re-announced presence until the
      // 15s keepalive; partners saw us absent for up to that long.
      if (disposed) return;
      const local = store.getLocal() ?? partingLocal;
      partingLocal = undefined;
      if (local) {
        lastSentBytes = null;
        store.setLocal(cursorsEnabled() ? local : { user });
      }
    },
    dispose(): void {
      disposed = true;
      unsubLocal();
      clearInterval(keepalive);
      clearInterval(leaseTimer);
      if (sendTimer) clearTimeout(sendTimer);
      if (drainTimer) clearTimeout(drainTimer);
    },
  };
}

function cursorsEnabled(): boolean {
  return settings.get('collabShowCursors');
}

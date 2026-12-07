/**
 * Partner chat for co-editing sessions.
 *
 * Messages live in the session's own Loro doc as a `chat` root LoroList,
 * next to the `comments` map (collab-comments.ts). That one choice gives
 * chat everything the document already has, with no relay change:
 *  - end-to-end encrypted (rides the same encrypted update blobs),
 *  - convergent (list order is the CRDT's order, the same on every peer),
 *  - survives reconnects (the offline send queue carries chat ops too),
 *  - persists with the SESSION, not the file: the crash-resume record is
 *    cleared on Leave/End like the rest of the session, and nothing here
 *    is ever written into the `.cmir` (the file saves the ProseMirror doc,
 *    which chat never touches).
 *
 * Writes commit with CHAT_COMMIT_ORIGIN, which the session's UndoManager
 * excludes — Ctrl+Z must never un-send a message.
 *
 * Entries come from partners, so every read validates and clamps them:
 * nothing from the list is trusted as HTML, CSS or a length.
 */

import type { LoroDoc, LoroList } from 'loro-crdt';

export const CHAT_ROOT_KEY = 'chat';
export const CHAT_COMMIT_ORIGIN = 'cm-chat';
export const CHAT_MAX_TEXT = 2000;
/** The list is trimmed (oldest first) past this many messages, so a
 *  long-lived document room doesn't grow without bound. */
export const CHAT_MAX_MESSAGES = 500;
const MAX_NAME = 60;
const MAX_LABEL = 120;
const MAX_SNIPPET = 80;
/** Loro's marker for a string that is a container reference. */
const LORO_REF_PREFIX = '\u{1F99C}:';

/** A place in the document the sender was at ("Share where I am"). */
export interface ChatAnchor {
  /** Base64 Loro cursor into the text container — follows the text
   *  through partners' edits. Absent when the position wasn't in text. */
  cursor?: string;
  /** Text right at the position: the fallback when the cursor's text
   *  container is gone (its paragraph was deleted or replaced). */
  snippet: string;
  /** Position when sent — tie-breaks between equal snippets. */
  pos: number;
  /** What the link reads as: the nearest heading or card tag. */
  label: string;
}

/** "Look at this card": the card's tag. */
export interface ChatCardRef {
  /** The tag's stable heading id (null on a tag that has none yet). */
  tagId: string | null;
  title: string;
}

export interface ChatMessage {
  id: string;
  /** Sender's Loro peer id (presence peer — same id the avatars use). */
  peer: string;
  name: string;
  color: string;
  /** ms since epoch, sender's clock. */
  time: number;
  text: string;
  anchor?: ChatAnchor;
  card?: ChatCardRef;
}

export interface ChatSelf {
  peer: string;
  name: string;
  color: string;
}

export interface ChatChange {
  /** Messages from partners that arrived since the last notification. */
  incoming: number;
}

export interface ChatHandle {
  readonly readOnly: boolean;
  messages(): ChatMessage[];
  /** Send a message. Null when nothing was sent (empty text, read-only
   *  seat, disposed). Text is trimmed and clamped to CHAT_MAX_TEXT. */
  send(text: string, extras?: { anchor?: ChatAnchor | null; card?: ChatCardRef | null }): ChatMessage | null;
  /** Partner messages not yet marked read. */
  unreadCount(): number;
  markRead(): void;
  /** Called (coalesced, async) after any change, local or remote. */
  subscribe(fn: (change: ChatChange) => void): () => void;
  dispose(): void;
}

const COLOR_RE =
  /^(#[0-9a-f]{3,8}|hsla?\(\s*\d{1,3}(\.\d+)?\s*,\s*\d{1,3}(\.\d+)?%\s*,\s*\d{1,3}(\.\d+)?%\s*(,\s*[\d.]+\s*)?\))$/i;
const FALLBACK_COLOR = '#6b7280';

function str(v: unknown, max: number): string | null {
  return typeof v === 'string' ? v.slice(0, max) : null;
}

/** Largest |ms| a JS Date can hold — beyond it toISOString() throws. */
const MAX_DATE_MS = 8.64e15;

/** Validate one list entry (a partner wrote it). Null drops it. A time that
 *  is missing or outside what a Date can hold becomes `fallbackTime` (the
 *  receive time). */
export function sanitizeChatEntry(raw: unknown, fallbackTime = 0): ChatMessage | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = str(r['id'], 64);
  const peer = str(r['peer'], 64);
  const text = str(r['text'], CHAT_MAX_TEXT);
  if (!id || peer === null || text === null) return null;
  const t = r['time'];
  const time = typeof t === 'number' && Number.isFinite(t) && Math.abs(t) <= MAX_DATE_MS ? t : fallbackTime;
  const name = (str(r['name'], MAX_NAME) ?? '').trim() || 'Partner';
  const colorRaw = str(r['color'], 64) ?? '';
  const msg: ChatMessage = {
    id,
    peer,
    name,
    color: COLOR_RE.test(colorRaw) ? colorRaw : FALLBACK_COLOR,
    time,
    text,
  };
  const a = r['anchor'];
  if (a && typeof a === 'object' && !Array.isArray(a)) {
    const ar = a as Record<string, unknown>;
    const cursor = str(ar['cursor'], 512);
    msg.anchor = {
      ...(cursor && /^[A-Za-z0-9+/=]+$/.test(cursor) ? { cursor } : {}),
      snippet: str(ar['snippet'], MAX_SNIPPET) ?? '',
      pos: typeof ar['pos'] === 'number' && Number.isFinite(ar['pos']) ? Math.max(0, ar['pos']) : 0,
      label: str(ar['label'], MAX_LABEL) ?? '',
    };
  }
  const c = r['card'];
  if (c && typeof c === 'object' && !Array.isArray(c)) {
    const cr = c as Record<string, unknown>;
    msg.card = { tagId: str(cr['tagId'], 64), title: str(cr['title'], MAX_LABEL) ?? '' };
  }
  return msg;
}

/** Identity of a message: its verified author plus its id (a partner can
 *  reuse someone else's id, never their author). */
function msgKey(m: ChatMessage): string {
  return `${m.peer}:${m.id}`;
}

function newId(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function installChat(
  doc: LoroDoc,
  opts: { self: () => ChatSelf; readOnly: boolean; now?: () => number },
): ChatHandle {
  const list: LoroList = doc.getList(CHAT_ROOT_KEY);
  const now = opts.now ?? Date.now;
  const listeners = new Set<(c: ChatChange) => void>();
  let disposed = false;

  // Receive time per message, for entries whose own time is unusable.
  const received = new Map<string, number>();
  const receivedAt = (k: string): number => {
    let t = received.get(k);
    if (t === undefined) {
      t = now();
      received.set(k, t);
    }
    return t;
  };

  const read = (): ChatMessage[] => {
    const out: ChatMessage[] = [];
    let raw: unknown[] = [];
    try {
      raw = list.toJSON() as unknown[];
    } catch {
      return out;
    }
    const entries = Array.isArray(raw) ? raw : [];
    const keys = new Set<string>();
    for (let i = 0; i < entries.length; i++) {
      // The AUTHOR is the peer that made the insert op — read from the CRDT,
      // never from the entry, which any partner can fill with someone else's
      // peer id (posing as them, or as "you"). An entry whose claimed peer
      // isn't its op's author is forged: drop it.
      let author: string | undefined;
      try {
        author = list.getIdAt(i)?.peer;
      } catch {
        author = undefined;
      }
      if (!author) continue;
      const r = entries[i];
      const rawId = r && typeof r === 'object' ? (r as { id?: unknown }).id : undefined;
      const m = sanitizeChatEntry(r, receivedAt(`${author}:${String(rawId)}`));
      if (!m || m.peer !== author) continue;
      const k = msgKey(m);
      if (keys.has(k)) continue;
      keys.add(k);
      out.push(m);
    }
    // Chronological by the sender's clock, CRDT order breaking ties: both
    // keys are the same on every peer, so every peer shows the same order —
    // and two messages written offline at 10:00 and online at 10:05 read
    // in the order they were written, not in the list's concurrent-insert
    // order. (Array.prototype.sort is stable.)
    return out.sort((x, y) => x.time - y.time);
  };

  // Everything already in the room when this seat arrives counts as read:
  // joining a document room with old chat shouldn't light up a badge.
  const seen = new Set<string>(read().map(msgKey));
  let notified = new Set<string>(seen);

  const unread = (msgs: ChatMessage[]): number => {
    const selfPeer = opts.self().peer;
    let n = 0;
    for (const m of msgs) if (m.peer !== selfPeer && !seen.has(msgKey(m))) n++;
    return n;
  };

  let queued = false;
  const notify = (): void => {
    if (queued || disposed) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (disposed) return;
      const msgs = read();
      const selfPeer = opts.self().peer;
      let incoming = 0;
      for (const m of msgs) if (!notified.has(msgKey(m)) && m.peer !== selfPeer) incoming++;
      notified = new Set(msgs.map(msgKey));
      for (const fn of [...listeners]) {
        try {
          fn({ incoming });
        } catch (e) {
          console.warn('[collab-chat] listener failed', e);
        }
      }
    });
  };

  const unsubscribe = list.subscribe(() => notify());

  return {
    readOnly: opts.readOnly,
    messages: read,
    send(text, extras) {
      if (disposed || opts.readOnly) return null;
      const body = text.replace(/\r\n?/g, '\n').trim().slice(0, CHAT_MAX_TEXT);
      if (!body) return null;
      const self = opts.self();
      const msg: ChatMessage = {
        id: newId(),
        peer: self.peer,
        name: self.name.trim().slice(0, MAX_NAME) || 'Partner',
        color: COLOR_RE.test(self.color) ? self.color : FALLBACK_COLOR,
        time: now(),
        text: body,
      };
      if (extras?.anchor) msg.anchor = extras.anchor;
      if (extras?.card) msg.card = extras.card;
      // Plain JSON value (no nested containers): one op per message, and
      // a partner can't half-edit someone else's message. Loro reads any
      // string starting with its container prefix as a container reference
      // and refuses the value, so such a string gets an invisible lead char.
      const value = JSON.parse(JSON.stringify(msg), (_k, v: unknown) =>
        typeof v === 'string' && v.startsWith(LORO_REF_PREFIX) ? `​${v}` : v,
      ) as Record<string, unknown>;
      try {
        list.push(value);
      } catch {
        return null;
      }
      const over = list.length - CHAT_MAX_MESSAGES;
      if (over > 0) list.delete(0, over);
      seen.add(msgKey(msg));
      doc.commit({ origin: CHAT_COMMIT_ORIGIN });
      notify();
      return msg;
    },
    unreadCount: () => unread(read()),
    markRead() {
      for (const m of read()) seen.add(msgKey(m));
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    dispose() {
      disposed = true;
      listeners.clear();
      unsubscribe();
    },
  };
}

// @vitest-environment jsdom
/**
 * Partner chat (collab-chat.ts + chat-anchor.ts).
 *
 * Pinned:
 *  - two real sessions through the rooms mock converge on the same chat
 *  - messages typed while the relay is down queue and arrive on reconnect
 *  - unread counts: partner messages only, existing history counts as read
 *  - a spectator seat can read but never sends
 *  - "Share where I am" anchors follow the text through remote edits
 *  - chat writes stay off the document undo stack
 *  - partner-written entries are validated (no CSS/length injection)
 */
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { LoroDoc, UndoManager } from 'loro-crdt';
import { CollabSession } from '../../src/editor/collab/collab-session.js';
import { RoomsClient } from '../../src/editor/collab/room-client.js';
import { decodeShareCode } from '../../src/editor/collab/collab-crypto.js';
import {
  installChat,
  sanitizeChatEntry,
  CHAT_COMMIT_ORIGIN,
  CHAT_MAX_TEXT,
  CHAT_ROOT_KEY,
  type ChatHandle,
} from '../../src/editor/collab/collab-chat.js';
import { anchorAt, resolveAnchor, cardAt, resolveCard } from '../../src/editor/collab/chat-anchor.js';
import { startRoomsMock, type RoomsMock } from './_rooms-mock.js';
import {
  createLoroPeers,
  syncAll,
  settle,
  sleep,
  mkView,
  mixedDoc,
  docOf,
  para,
  cardNode,
  findText,
  typeAfter,
} from './_loro-helpers.js';

let mock: RoomsMock;
let client: RoomsClient;
beforeAll(async () => {
  mock = await startRoomsMock();
  mock.setViewPass('VIEW-PASS');
  client = new RoomsClient({ baseUrl: () => mock.url, token: () => mock.token });
});
afterAll(async () => {
  await mock.close();
});

const FAST = { flushMs: 25, minBackoffMs: 20, maxBackoffMs: 60, catchUpMs: 60_000 };

function chatFor(session: CollabSession, name: string): ChatHandle {
  return installChat(session.loroDoc, {
    self: () => ({ peer: session.loroDoc.peerIdStr, name, color: 'hsl(210, 70%, 45%)' }),
    readOnly: session.readOnly,
  });
}

async function hostAndJoin() {
  const { session: host, shareCode } = await CollabSession.host({ pmDoc: mixedDoc(), client, ...FAST });
  const hostView = mkView(host.plugins());
  await settle();
  host.start();
  const decoded = decodeShareCode(shareCode)!;
  const joiner = await CollabSession.join({ ...decoded, client, ...FAST });
  const joinView = mkView(joiner.plugins());
  await settle();
  joiner.start();
  await sleep(80);
  return { host, hostView, joiner, joinView, decoded };
}

const texts = (c: ChatHandle): string[] => c.messages().map((m) => m.text);

describe('partner chat over a live session', () => {
  it('two peers converge on the same messages in the same order', async () => {
    const { host, joiner, hostView, joinView } = await hostAndJoin();
    const a = chatFor(host, 'Avery Host');
    const b = chatFor(joiner, 'Blake Joiner');
    a.send('reading the second card now');
    b.send('ok, I will take the impact block');
    a.send('sounds good');
    await sleep(300);
    expect(texts(a)).toHaveLength(3);
    expect(texts(a)).toEqual(texts(b));
    expect(b.messages().find((m) => m.text === 'sounds good')!.name).toBe('Avery Host');
    // Chat never touches the ProseMirror document.
    expect(joinView.state.doc.eq(hostView.state.doc)).toBe(true);
    a.dispose();
    b.dispose();
    await joiner.stop();
    await host.stop();
  }, 15_000);

  it('queues messages while offline and delivers them on reconnect', async () => {
    const { host, joiner } = await hostAndJoin();
    const a = chatFor(host, 'Avery');
    const b = chatFor(joiner, 'Blake');
    mock.pause();
    host.restart();
    joiner.restart();
    await sleep(60);
    a.send('sent from the bus');
    b.send('sent from the library');
    await sleep(150);
    expect(texts(a)).toEqual(['sent from the bus']);
    expect(host.queuedUpdates).toBeGreaterThan(0);
    mock.resume();
    await sleep(600);
    expect(texts(a).sort()).toEqual(['sent from the bus', 'sent from the library']);
    expect(texts(a)).toEqual(texts(b));
    a.dispose();
    b.dispose();
    await joiner.stop();
    await host.stop();
  }, 15_000);

  it('a spectator reads the chat but cannot send', async () => {
    const { session: host, shareCode } = await CollabSession.host({ pmDoc: mixedDoc(), client, ...FAST });
    mkView(host.plugins());
    await settle();
    host.start();
    const a = chatFor(host, 'Avery');
    a.send('before the spectator arrived');
    await sleep(150);
    const decoded = decodeShareCode(shareCode)!;
    const viewer = new RoomsClient({ baseUrl: () => mock.url, token: () => 'VIEW-PASS', guestAuth: true });
    const spec = await CollabSession.join({ ...decoded, role: 'spectator', client: viewer, ...FAST });
    mkView(spec.plugins());
    await settle();
    spec.start();
    const s = chatFor(spec, 'Sam Spectator');
    expect(s.readOnly).toBe(true);
    expect(texts(s)).toEqual(['before the spectator arrived']);
    const before = mock.updateCount(decoded.roomId);
    expect(s.send('can I talk?')).toBeNull();
    a.send('live message');
    await sleep(250);
    expect(texts(s)).toEqual(['before the spectator arrived', 'live message']);
    expect(texts(a)).not.toContain('can I talk?');
    // Only the host's message reached the room.
    expect(mock.updateCount(decoded.roomId)).toBe(before + 1);
    a.dispose();
    s.dispose();
    await spec.stop();
    await host.stop();
  }, 15_000);
});

describe('chat model', () => {
  function pair(): { a: ChatHandle; b: ChatHandle; da: LoroDoc; db: LoroDoc; sync(): void } {
    const da = new LoroDoc();
    const db = new LoroDoc();
    const a = installChat(da, { self: () => ({ peer: da.peerIdStr, name: 'A', color: '#123456' }), readOnly: false });
    const b = installChat(db, { self: () => ({ peer: db.peerIdStr, name: 'B', color: '#654321' }), readOnly: false });
    return {
      a,
      b,
      da,
      db,
      sync() {
        db.import(da.export({ mode: 'update' }));
        da.import(db.export({ mode: 'update' }));
      },
    };
  }

  it('counts only partner messages as unread, and markRead clears them', async () => {
    const { a, b, sync } = pair();
    let incoming = 0;
    b.subscribe((c) => (incoming += c.incoming));
    a.send('one');
    a.send('two');
    b.send('mine');
    sync();
    await settle();
    expect(b.unreadCount()).toBe(2);
    expect(incoming).toBe(2);
    expect(a.unreadCount()).toBe(1);
    b.markRead();
    expect(b.unreadCount()).toBe(0);
    a.send('three');
    sync();
    await settle();
    expect(b.unreadCount()).toBe(1);
  });

  it("sends text that looks like Loro's container marker instead of throwing", async () => {
    const { a, b, sync } = pair();
    const tricky = '\u{1F99C}:cid:root-doc:Map';
    expect(() => a.send(tricky)).not.toThrow();
    sync();
    await settle();
    const got = b.messages().map((m) => m.text);
    expect(got).toHaveLength(1);
    expect(got[0]!.replace(/​/g, '')).toBe(tricky);
  });

  it('history already in the room when a seat arrives counts as read', () => {
    const da = new LoroDoc();
    const a = installChat(da, { self: () => ({ peer: da.peerIdStr, name: 'A', color: '#123' }), readOnly: false });
    a.send('old news');
    const db = new LoroDoc();
    db.import(da.export({ mode: 'update' }));
    const b = installChat(db, { self: () => ({ peer: db.peerIdStr, name: 'B', color: '#321' }), readOnly: false });
    expect(b.messages()).toHaveLength(1);
    expect(b.unreadCount()).toBe(0);
  });

  it('trims, clamps and refuses empty text', () => {
    const { a } = pair();
    expect(a.send('   \n ')).toBeNull();
    const long = a.send('x'.repeat(CHAT_MAX_TEXT + 500));
    expect(long!.text).toHaveLength(CHAT_MAX_TEXT);
    expect(a.send('  hi\r\nthere  ')!.text).toBe('hi\nthere');
  });

  it('chat writes stay off the document undo stack', () => {
    const doc = new LoroDoc();
    const um = new UndoManager(doc, { excludeOriginPrefixes: [CHAT_COMMIT_ORIGIN] });
    const chat = installChat(doc, { self: () => ({ peer: doc.peerIdStr, name: 'A', color: '#123' }), readOnly: false });
    chat.send('do not undo me');
    expect(um.canUndo()).toBe(false);
    um.undo();
    expect(chat.messages()).toHaveLength(1);
  });

  it('validates partner-written entries', () => {
    expect(sanitizeChatEntry(null)).toBeNull();
    expect(sanitizeChatEntry({ id: 'x', peer: '1' })).toBeNull();
    const m = sanitizeChatEntry({
      id: 'x',
      peer: '1',
      text: 'y'.repeat(9000),
      name: 'n'.repeat(500),
      color: 'red; background-image: url(https://evil.example)',
      anchor: { cursor: '<script>', snippet: 5, pos: -3 },
    })!;
    expect(m.text).toHaveLength(CHAT_MAX_TEXT);
    expect(m.name.length).toBeLessThanOrEqual(60);
    expect(m.color).toBe('#6b7280');
    expect(m.anchor).toEqual({ snippet: '', pos: 0, label: '' });
    // A non-list `chat` value or junk entries never throw.
    const doc = new LoroDoc();
    doc.getList(CHAT_ROOT_KEY).push(42);
    doc.getList(CHAT_ROOT_KEY).push({ id: 'ok', peer: doc.peerIdStr, text: 'fine', time: 1 });
    const chat = installChat(doc, { self: () => ({ peer: 'me', name: 'A', color: '#123' }), readOnly: false });
    expect(chat.messages().map((x) => x.text)).toEqual(['fine']);
  });

  it('a partner cannot post as someone else or hide their messages', async () => {
    const { a, da, db, sync } = pair();
    const mine = a.send('my real message')!;
    sync();
    // B forges entries claiming to be A: same peer, and a reused message id
    // inserted in front of A's real one.
    const list = db.getList(CHAT_ROOT_KEY);
    list.push({ id: 'forged', peer: da.peerIdStr, name: 'A', text: 'I concede the round', time: Date.now() });
    list.insert(0, { id: mine.id, peer: da.peerIdStr, name: 'A', text: 'replaced', time: mine.time });
    db.commit();
    sync();
    await settle();
    const texts = a.messages().map((m) => m.text);
    expect(texts).toEqual(['my real message']);
    // B reusing A's id under B's OWN peer is a separate message, not a replacement.
    db.getList(CHAT_ROOT_KEY).insert(0, { id: mine.id, peer: db.peerIdStr, name: 'B', text: 'mine too', time: mine.time });
    db.commit();
    sync();
    const msgs = a.messages();
    expect(msgs.map((m) => m.text).sort()).toEqual(['mine too', 'my real message']);
    expect(msgs.find((m) => m.text === 'my real message')!.peer).toBe(da.peerIdStr);
    expect(msgs.find((m) => m.text === 'mine too')!.peer).toBe(db.peerIdStr);
  });

  it('a time a Date cannot hold falls back to the receive time', () => {
    const doc = new LoroDoc();
    doc.getList(CHAT_ROOT_KEY).push({ id: 'x', peer: doc.peerIdStr, text: 'from the far future', time: 1e300 });
    const chat = installChat(doc, { self: () => ({ peer: 'me', name: 'A', color: '#123' }), readOnly: false, now: () => 1234 });
    const m = chat.messages()[0]!;
    expect(m.time).toBe(1234);
    expect(() => new Date(m.time).toISOString()).not.toThrow();
    expect(sanitizeChatEntry({ id: 'x', peer: 'p', text: 't', time: -9e15 }, 7)!.time).toBe(7);
    expect(sanitizeChatEntry({ id: 'x', peer: 'p', text: 't', time: Number.NaN }, 7)!.time).toBe(7);
  });
});

describe('jump anchors and card references', () => {
  it('a shared position follows its text through a partner edit above it', async () => {
    const [a, b] = await createLoroPeers(
      docOf(para('first paragraph'), para('the warrant is here in the middle'), para('last')),
      2,
    );
    const at = findText(a!.doc(), 'warrant').from;
    const anchor = anchorAt(a!.view.state, a!.ldoc, at);
    expect(anchor.cursor).toBeTruthy();
    expect(anchor.snippet).toContain('warrant');

    // B inserts text BEFORE the anchored spot, in an earlier paragraph and in
    // the same paragraph.
    typeAfter(b!.view, 'first', ' (a much longer opening line now)');
    typeAfter(b!.view, 'the', ' really');
    await settle();
    await syncAll([a!, b!]);

    for (const peer of [a!, b!]) {
      const pos = resolveAnchor(peer.view.state, peer.ldoc, anchor);
      expect(pos).toBe(findText(peer.doc(), 'warrant').from);
    }
    a!.destroy();
    b!.destroy();
  });

  it('falls back to the snippet when the cursor cannot be used', async () => {
    const [a] = await createLoroPeers(docOf(para('alpha'), para('the impact outweighs on timeframe')), 1);
    const anchor = anchorAt(a!.view.state, a!.ldoc, findText(a!.doc(), 'impact').from);
    const noCursor = { ...anchor, cursor: undefined };
    expect(resolveAnchor(a!.view.state, null, noCursor)).toBe(findText(a!.doc(), 'impact').from);
    expect(resolveAnchor(a!.view.state, null, { snippet: 'not in this doc', pos: 0, label: '' })).toBeNull();
    a!.destroy();
  });

  it('card references find the card by tag id, then by title', async () => {
    const [a] = await createLoroPeers(
      docOf(para('intro'), cardNode('Warming causes conflict', ['body one']), cardNode('Second card', ['b'])),
      1,
    );
    const inBody = findText(a!.doc(), 'body one').from;
    const ref = cardAt(a!.view.state, inBody)!;
    expect(ref.title).toBe('Warming causes conflict');
    expect(ref.tagId).toBeTruthy();
    expect(resolveCard(a!.doc(), ref)).toBe(findText(a!.doc(), 'Warming').from);
    expect(resolveCard(a!.doc(), { tagId: 'gone', title: 'Second card' })).toBe(findText(a!.doc(), 'Second card').from);
    expect(resolveCard(a!.doc(), { tagId: 'gone', title: 'nope' })).toBeNull();
    expect(cardAt(a!.view.state, findText(a!.doc(), 'intro').from)).toBeNull();
    a!.destroy();
  });
});

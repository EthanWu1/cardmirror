// @vitest-environment jsdom

/**
 * Session history + Recover Previous Version (collab-history.ts).
 *
 * The load-bearing claim: a version chosen from the derived list —
 * frontier computed from the change graph alone, rebuilt on a scratch
 * doc from the file's snapshot — reproduces the document EXACTLY as it
 * stood, marks and attrs included. Everything else (grouping,
 * local-time bookkeeping, retention-on-dispose) supports that claim.
 */

import { describe, it, expect } from 'vitest';
import { LoroDoc, LoroText } from 'loro-crdt';
import type { Node as PMNode } from 'prosemirror-model';
import { schema, newHeadingId } from '../../src/schema/index.js';
import type { CollabSession } from '../../src/editor/collab/collab-session.js';
import type { HistoryEnvelope, HistoryEnvelopeWrite } from '../../src/editor/host/types.js';
import {
  attachSessionHistory,
  collapseSeedPrefix,
  createVersionMaterializer,
  deriveVersionRows,
  groupVersionRows,
  historyHandleFor,
  materializeVersion,
  type HistoryHostLike,
  type VersionRow,
} from '../../src/editor/collab/collab-history.js';
import { installChat } from '../../src/editor/collab/collab-chat.js';
import { createLoroPeers, syncAll, docText, settle, findText, type LoroPeer } from './_loro-helpers.js';

function card(i: number): PMNode {
  return schema.nodes['card']!.createChecked(null, [
    schema.nodes['tag']!.create({ id: newHeadingId() }, schema.text(`Tag ${i}`)),
    schema.nodes['card_body']!.create(null, schema.text(`ANCHOR${i} body text ${i}`)),
  ]);
}
const seed = (): PMNode =>
  schema.nodes['doc']!.createChecked(null, Array.from({ length: 6 }, (_, i) => card(i)));

describe('round-trip: derived frontier → checkout → materialize', () => {
  it('reproduces the exact pre-vandalism doc, marks and attrs included', async () => {
    const peers = await createLoroPeers(seed(), 2);
    const [a, b] = peers as [LoroPeer, LoroPeer];

    // Phase 1: the state worth recovering — typing plus two mark kinds.
    {
      const r = findText(a.view.state.doc, 'ANCHOR3');
      a.view.dispatch(a.view.state.tr.insert(r.to, schema.text('-KEEPME')));
      const r2 = findText(a.view.state.doc, 'body text 3');
      a.view.dispatch(
        a.view.state.tr.addMark(r2.from, r2.to, schema.marks['highlight']!.create({ color: 'cyan' })),
      );
      const r3 = findText(a.view.state.doc, 'body text 5');
      a.view.dispatch(a.view.state.tr.addMark(r3.from, r3.to, schema.marks['bold']!.create()));
    }
    await settle();
    await syncAll(peers);
    const expected = a.view.state.doc;
    const changesAtCheckpoint = [...a.ldoc.getAllChanges().values()].flat().length;

    // Phase 2: the vandalism, after the checkpoint.
    {
      const r = findText(b.view.state.doc, 'ANCHOR1');
      b.view.dispatch(
        b.view.state.tr.delete(r.from, Math.min(r.from + 150, b.view.state.doc.content.size - 2)),
      );
    }
    await settle();
    await syncAll(peers);
    expect(docText(a.doc())).not.toContain('ANCHOR1'); // damage landed

    // Recovery: rows derived from the final snapshot alone.
    const snapshot = a.exportAll();
    const scratch = new LoroDoc();
    scratch.import(snapshot);
    const rows = deriveVersionRows(scratch, []);
    const recovered = materializeVersion(snapshot, rows[changesAtCheckpoint - 1]!.frontier);

    expect(recovered.eq(expected), 'recovered doc equals the checkpoint doc').toBe(true);
    let cyan = false;
    let bold = false;
    recovered.descendants((n) => {
      for (const m of n.marks) {
        if (m.type.name === 'highlight' && m.attrs['color'] === 'cyan') cyan = true;
        if (m.type.name === 'bold') bold = true;
      }
    });
    expect(cyan && bold, 'marks with attrs survive').toBe(true);
    peers.forEach((p) => p.destroy());
  }, 120_000);

  it('EVERY derived row materializes — no cut of the graph yields an invalid frontier', async () => {
    const peers = await createLoroPeers(seed(), 2);
    const [a, b] = peers as [LoroPeer, LoroPeer];
    // Interleaved cross-peer editing so the change graph actually branches.
    for (let i = 0; i < 4; i++) {
      const ra = findText(a.view.state.doc, `ANCHOR${i}`);
      a.view.dispatch(a.view.state.tr.insert(ra.to, schema.text(`-A${i}`)));
      await settle();
      await syncAll(peers);
      const rb = findText(b.view.state.doc, `ANCHOR${i + 1}`);
      b.view.dispatch(b.view.state.tr.insert(rb.to, schema.text(`-B${i}`)));
      await settle();
      await syncAll(peers);
    }
    const snapshot = a.exportAll();
    const scratch = new LoroDoc();
    scratch.import(snapshot);
    const rows = deriveVersionRows(scratch, []);
    expect(rows.length).toBeGreaterThan(4);
    for (const [i, row] of rows.entries()) {
      const node = materializeVersion(snapshot, row.frontier);
      expect(node.type.name, `row ${i} materializes`).toBe('doc');
    }
    // The final row is the current document.
    const final = materializeVersion(snapshot, rows[rows.length - 1]!.frontier);
    expect(final.eq(a.view.state.doc)).toBe(true);
    peers.forEach((p) => p.destroy());
  }, 120_000);

  it('a shared materializer over ONE imported source matches per-call materialization for every row', async () => {
    // The recover dialog materializes per preview click and again on
    // "Open copy"; each call re-imported the whole snapshot (2026-09-01
    // review, PH-A7). One source doc, same output.
    const peers = await createLoroPeers(seed(), 2);
    const [a, b] = peers as [LoroPeer, LoroPeer];
    for (let i = 0; i < 3; i++) {
      const ra = findText(a.view.state.doc, `ANCHOR${i}`);
      a.view.dispatch(a.view.state.tr.insert(ra.to, schema.text(`-A${i}`)));
      await settle();
      await syncAll(peers);
      const rb = findText(b.view.state.doc, `ANCHOR${i + 1}`);
      b.view.dispatch(b.view.state.tr.insert(rb.to, schema.text(`-B${i}`)));
      await settle();
      await syncAll(peers);
    }
    const snapshot = a.exportAll();
    const scratch = new LoroDoc();
    scratch.import(snapshot);
    const rows = deriveVersionRows(scratch, []);
    const materialize = createVersionMaterializer(snapshot);
    for (const [i, row] of rows.entries()) {
      const shared = materialize(row.frontier);
      const direct = materializeVersion(snapshot, row.frontier);
      expect(shared.eq(direct), `row ${i} identical via the shared source`).toBe(true);
    }
    peers.forEach((p) => p.destroy());
  }, 120_000);

  it('never calls checkout() — the hang class is structurally excluded', async () => {
    // Loro's checkout() spun unboundedly (100% CPU, no return) on a
    // real movable-room history, 2026-08-13, hanging Recover on every
    // machine in the session. materializeVersion now rebuilds state by
    // importing the update log up to the row's version instead. Pin
    // that: with checkout() booby-trapped, materialization must still
    // succeed — so no future edit can quietly reintroduce the call.
    const peers = await createLoroPeers(seed(), 1);
    const a = peers[0]!;
    const snapshot = a.exportAll();
    const scratch = new LoroDoc();
    scratch.import(snapshot);
    const rows = deriveVersionRows(scratch, []);
    const proto = LoroDoc.prototype as unknown as { checkout: (...args: never[]) => unknown };
    const original = proto.checkout;
    proto.checkout = () => {
      throw new Error('materializeVersion must not use checkout()');
    };
    try {
      const node = materializeVersion(snapshot, rows[Math.floor(rows.length / 2)]!.frontier);
      expect(node.type.name).toBe('doc');
    } finally {
      proto.checkout = original;
    }
    peers.forEach((p) => p.destroy());
  }, 120_000);
});

describe('seeding', () => {
  it('the seed splits into several changes; collapse folds them into one flagged row', async () => {
    // Seeding alone (zero user edits) — Loro splits the one big commit.
    const bigSeed = schema.nodes['doc']!.createChecked(
      null,
      Array.from({ length: 60 }, (_, i) => card(i)),
    );
    const peers = await createLoroPeers(bigSeed, 1);
    const a = peers[0]!;
    const snapshot = a.exportAll();
    const scratch = new LoroDoc();
    scratch.import(snapshot);
    const rows = deriveVersionRows(scratch, []);
    expect(rows.length, 'seeding splits into multiple changes').toBeGreaterThan(1);

    // EVERY cut materializes — including mid-seed cuts that land inside
    // a half-built node (the binding reader creates missing containers;
    // the prefix-built scratch doc is attached, so those writes are
    // ordinary edits).
    for (const [i, row] of rows.entries()) {
      const node = materializeVersion(snapshot, row.frontier);
      expect(node.type.name, `row ${i} materializes`).toBe('doc');
    }

    // Collapsed: one seed row, flagged, reproducing the FULL seed state.
    const collapsed = collapseSeedPrefix(rows);
    expect(collapsed).toHaveLength(1);
    expect(collapsed[0]!.isSeed).toBe(true);
    const seedDoc = materializeVersion(snapshot, collapsed[0]!.frontier);
    expect(docText(seedDoc)).toContain('ANCHOR59'); // bottom card present
    peers.forEach((p) => p.destroy());
  }, 120_000);

  it('collapse folds only the leading same-peer same-tick run', () => {
    const row = (atMs: number | null, peer = '1'): VersionRow => ({
      frontier: [{ peer: '1', counter: 0 }],
      peer,
      atMs,
    });
    // Seed run of 3 (same peer, same tick), then later edits.
    const collapsed = collapseSeedPrefix([row(100), row(100), row(100), row(100_000), row(200_000, '2')]);
    expect(collapsed).toHaveLength(3);
    expect(collapsed[0]!.isSeed).toBe(true);
    expect(collapsed[1]!.atMs).toBe(100_000);
    // A different PEER right after the first row ends the run immediately.
    const mixed = collapseSeedPrefix([row(100, '1'), row(100, '2'), row(100, '1')]);
    expect(mixed).toHaveLength(3);
    expect(mixed[0]!.isSeed).toBe(true);
  });
});

describe('grouping', () => {
  const row = (atMs: number | null, peer = '1'): VersionRow => ({
    frontier: [{ peer: '1', counter: 0 }],
    peer,
    atMs,
  });

  it('splits on gaps over the threshold, not under it', () => {
    const groups = groupVersionRows(
      [row(0), row(30_000), row(59_000), row(121_000), row(130_000)],
      60_000,
    );
    expect(groups.map((g) => g.rows.length)).toEqual([3, 2]);
    expect(groups[0]!.startMs).toBe(0);
    expect(groups[0]!.endMs).toBe(59_000);
    expect(groups[1]!.startMs).toBe(121_000);
  });

  it('a gap of exactly the threshold stays in one group', () => {
    const groups = groupVersionRows([row(0), row(60_000)], 60_000);
    expect(groups).toHaveLength(1);
  });

  it('untimed rows extend the current group and lead without one', () => {
    const groups = groupVersionRows([row(null), row(null), row(5_000), row(200_000)], 60_000);
    expect(groups.map((g) => g.rows.length)).toEqual([3, 1]);
    expect(groups[0]!.startMs).toBe(5_000); // first KNOWN time
  });

  it('collects distinct peers per group', () => {
    const groups = groupVersionRows([row(0, 'p1'), row(1_000, 'p2'), row(2_000, 'p1')], 60_000);
    expect(groups[0]!.peers.sort()).toEqual(['p1', 'p2']);
  });

  it('single change → single group', () => {
    const groups = groupVersionRows([row(42)], 60_000);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.startMs).toBe(42);
  });
});

describe('the writer', () => {
  /** Minimal real-CRDT session stand-in: enough surface for the writer. */
  async function fakeSession(): Promise<{ session: CollabSession; peer: LoroPeer; edit: () => void }> {
    const peers = await createLoroPeers(seed(), 1);
    const peer = peers[0]!;
    const session = {
      roomId: 'room-test-1',
      loroDoc: peer.ldoc,
      encodedVersion: () => {
        peer.ldoc.commit();
        return peer.ldoc.version().encode();
      },
      exportSnapshot: () => {
        peer.ldoc.commit();
        return peer.ldoc.export({ mode: 'snapshot' });
      },
    } as unknown as CollabSession;
    const edit = (): void => {
      const r = findText(peer.view.state.doc, 'ANCHOR0');
      peer.view.dispatch(peer.view.state.tr.insert(r.to, schema.text('x')));
    };
    return { session, peer, edit };
  }

  function captureHost(prior: HistoryEnvelope | null = null): {
    host: HistoryHostLike;
    writes: HistoryEnvelopeWrite[];
  } {
    const writes: HistoryEnvelopeWrite[] = [];
    return {
      writes,
      host: {
        writeHistory: (envelope) => {
          writes.push({ ...envelope, changeTimes: [...envelope.changeTimes] });
          return Promise.resolve();
        },
        readHistory: () => Promise.resolve(prior),
      },
    };
  }

  it('writes on first flush, skips idle rewrites, writes again on change', async () => {
    const { session, peer, edit } = await fakeSession();
    const { host, writes } = captureHost();
    const handle = attachSessionHistory(session, () => 'My Doc', host);
    await handle.flush();
    expect(writes.length).toBe(1);
    expect(writes[0]!.docTitle).toBe('My Doc');
    expect(writes[0]!.roomId).toBe('room-test-1');
    expect(writes[0]!.changeTimes.length).toBeGreaterThan(0);

    await handle.flush(); // no doc change → no write
    expect(writes.length).toBe(1);

    edit();
    await settle();
    await handle.flush();
    expect(writes.length).toBe(2);
    // The new ops got a NEW observation entry.
    expect(writes[1]!.changeTimes.length).toBeGreaterThan(writes[0]!.changeTimes.length);
    handle.dispose();
    peer.destroy();
  });

  it('visibilitychange: writes when the tab HIDES, never when it comes back', async () => {
    // Field cost: the handler fired on both transitions, and a write is a
    // synchronous full snapshot export (0.3-0.8s on a 20 MB master) — so
    // alt-tabbing BACK to a big co-edited doc froze the renderer.
    const { session, peer, edit } = await fakeSession();
    const { host, writes } = captureHost();
    const handle = attachSessionHistory(session, () => 'Vis Doc', host);
    await handle.flush();
    expect(writes.length).toBe(1);
    edit();
    await settle();
    const setVisibility = (state: 'visible' | 'hidden'): void => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    setVisibility('visible');
    await new Promise((r) => setTimeout(r, 20));
    expect(writes.length, 'tab-in must not export a snapshot').toBe(1);
    setVisibility('hidden');
    await new Promise((r) => setTimeout(r, 20));
    expect(writes.length, 'tab-out flushes').toBe(2);
    handle.dispose();
    peer.destroy();
  });

  it('dispose writes one final time and NEVER deletes; handle unregisters', async () => {
    const { session, peer, edit } = await fakeSession();
    const { host, writes } = captureHost();
    const handle = attachSessionHistory(session, () => 'T', host);
    await handle.flush();
    expect(historyHandleFor('room-test-1')).toBe(handle);
    edit();
    await settle();
    const before = writes.length;
    handle.dispose();
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(writes.length, 'dispose flushed the final state').toBeGreaterThan(before);
    expect(historyHandleFor('room-test-1')).toBeNull();
    // The HistoryHostLike surface has no delete at all — retention is
    // structural, not a code path this module could take by mistake.
    peer.destroy();
  });

  it('merges a prior file: startedAt and old observation times survive', async () => {
    const { session, peer } = await fakeSession();
    const prior: HistoryEnvelope = {
      v: 1,
      roomId: 'room-test-1',
      docTitle: 'Old title',
      startedAt: 1000,
      updatedAt: 2000,
      changeTimes: [{ peer: '42', counter: 7, at: 1500 }],
      snapshotB64: 'ignored',
    };
    const { host, writes } = captureHost(prior);
    const handle = attachSessionHistory(session, () => 'New title', host);
    await handle.flush();
    expect(writes[0]!.startedAt).toBe(1000);
    expect(writes[0]!.changeTimes.some((t) => t.peer === '42' && t.at === 1500)).toBe(true);
    expect(writes[0]!.docTitle).toBe('New title');
    handle.dispose();
    peer.destroy();
  });

  it('round-trips through its own envelope: derived rows carry the write times', async () => {
    const { session, peer, edit } = await fakeSession();
    const { host, writes } = captureHost();
    const handle = attachSessionHistory(session, () => 'T', host);
    await handle.flush();
    edit();
    await settle();
    await handle.flush();
    const envelope = writes[writes.length - 1]!;
    expect(envelope.snapshot.byteLength, 'snapshot rides as raw bytes').toBeGreaterThan(0);
    const scratch = new LoroDoc();
    scratch.import(peer.ldoc.export({ mode: 'snapshot' }));
    const rows = deriveVersionRows(scratch, envelope.changeTimes);
    expect(rows.length).toBeGreaterThan(0);
    // The final change was observed by the second flush → it has a time.
    expect(rows[rows.length - 1]!.atMs).not.toBeNull();
    handle.dispose();
    peer.destroy();
  });
});

describe('partner chat never reaches the history file', () => {
  const SECRET = 'SECRET-CHAT-the plan is to kick the K';

  function sessionFor(peer: LoroPeer, roomId: string): CollabSession {
    return {
      roomId,
      loroDoc: peer.ldoc,
      encodedVersion: () => {
        peer.ldoc.commit();
        return peer.ldoc.version().encode();
      },
      exportSnapshot: () => {
        peer.ldoc.commit();
        return peer.ldoc.export({ mode: 'snapshot' });
      },
    } as unknown as CollabSession;
  }

  function capture(): { host: HistoryHostLike; writes: HistoryEnvelopeWrite[] } {
    const writes: HistoryEnvelopeWrite[] = [];
    return {
      writes,
      host: {
        writeHistory: (e) => {
          writes.push({ ...e, changeTimes: [...e.changeTimes] });
          return Promise.resolve();
        },
        readHistory: () => Promise.resolve(null),
      },
    };
  }

  /** Every way chat text could survive in a snapshot: the raw bytes, the
   *  imported chat list, and the full exported op log. */
  function expectNoChatText(snapshot: Uint8Array): void {
    const raw = new TextDecoder('latin1').decode(snapshot);
    expect(raw.includes('SECRET-CHAT'), 'raw snapshot bytes').toBe(false);
    const d = new LoroDoc();
    d.import(snapshot);
    expect(JSON.stringify(d.getList('chat').toJSON())).not.toContain('SECRET-CHAT');
    expect(JSON.stringify(d.exportJsonUpdates()), 'full op log').not.toContain('SECRET-CHAT');
  }

  const self = (peer: LoroPeer) => () => ({ peer: peer.ldoc.peerIdStr, name: 'Me', color: '#123456' });

  it('chatting alone writes nothing new and adds no version rows; later writes carry no chat text', async () => {
    const peers = await createLoroPeers(seed(), 2);
    const [a, b] = peers as [LoroPeer, LoroPeer];
    const { host, writes } = capture();
    const handle = attachSessionHistory(sessionFor(a, 'room-chat-1'), () => 'T', host);
    await handle.flush();
    expect(writes.length).toBe(1);
    const rowsOf = (snap: Uint8Array): number => {
      const d = new LoroDoc();
      d.import(snap);
      return deriveVersionRows(d, []).length;
    };
    const rowsBefore = rowsOf(writes[0]!.snapshot);

    // Both a local and a partner's message.
    const chatA = installChat(a.ldoc, { self: self(a), readOnly: false });
    const chatB = installChat(b.ldoc, { self: self(b), readOnly: false });
    chatA.send(`${SECRET} (local)`);
    chatB.send(`${SECRET} (partner)`, { anchor: { snippet: 'ANCHOR2', pos: 3, label: 'Tag 2' } });
    await syncAll(peers);
    expect(chatA.messages().length).toBe(2);

    await handle.flush();
    expect(writes.length, 'chat alone is not a new version').toBe(1);
    // The list derived from the LIVE doc (chat text and all) doesn't grow
    // from chat either — chat-only changes get no row.
    expect(deriveVersionRows(a.ldoc, []).length).toBe(rowsBefore);

    // A real edit afterwards is written — without the chat text, and the
    // newest version still reproduces the live document exactly.
    const r = findText(a.view.state.doc, 'ANCHOR4');
    a.view.dispatch(a.view.state.tr.insert(r.to, schema.text('-EDIT')));
    await settle();
    await handle.flush();
    expect(writes.length).toBe(2);
    const snap = writes[1]!.snapshot;
    expectNoChatText(snap);
    const src = new LoroDoc();
    src.import(snap);
    const rows = deriveVersionRows(src, writes[1]!.changeTimes);
    expect(rows.length).toBeGreaterThan(rowsBefore);
    expect(materializeVersion(snap, rows[rows.length - 1]!.frontier).eq(a.view.state.doc)).toBe(true);
    // The snapshot's op log covers the live one op-for-op (chat ops are
    // there, emptied), so every peer counter and frontier lines up.
    expect(src.oplogVersion().toJSON()).toEqual(a.ldoc.oplogVersion().toJSON());

    chatA.dispose();
    chatB.dispose();
    handle.dispose();
    peers.forEach((p) => p.destroy());
  }, 60_000);

  it('a room that already has chat before the first write (resume) is written chat-free', async () => {
    const peers = await createLoroPeers(seed(), 1);
    const a = peers[0]!;
    const chat = installChat(a.ldoc, { self: self(a), readOnly: false });
    for (let i = 0; i < 3; i++) chat.send(`${SECRET} #${i}`);
    const r = findText(a.view.state.doc, 'ANCHOR1');
    a.view.dispatch(a.view.state.tr.insert(r.to, schema.text('-MID')));
    await settle();
    chat.send(`${SECRET} last`);

    const { host, writes } = capture();
    const handle = attachSessionHistory(sessionFor(a, 'room-chat-2'), () => 'T', host);
    await handle.flush();
    expect(writes.length).toBe(1);
    const snap = writes[0]!.snapshot;
    expectNoChatText(snap);
    const src = new LoroDoc();
    src.import(snap);
    const rows = deriveVersionRows(src, writes[0]!.changeTimes);
    for (const row of rows) expect(materializeVersion(snap, row.frontier).type.name).toBe('doc');
    expect(materializeVersion(snap, rows[rows.length - 1]!.frontier).eq(a.view.state.doc)).toBe(true);

    // And it keeps tracking incrementally: more chat + an edit.
    chat.send(`${SECRET} after`);
    const r2 = findText(a.view.state.doc, 'ANCHOR5');
    a.view.dispatch(a.view.state.tr.insert(r2.to, schema.text('-END')));
    await settle();
    await handle.flush();
    expect(writes.length).toBe(2);
    expectNoChatText(writes[1]!.snapshot);
    const rows2 = deriveVersionRows(
      (() => {
        const d = new LoroDoc();
        d.import(writes[1]!.snapshot);
        return d;
      })(),
      [],
    );
    expect(materializeVersion(writes[1]!.snapshot, rows2[rows2.length - 1]!.frontier).eq(a.view.state.doc)).toBe(true);

    chat.dispose();
    handle.dispose();
    a.destroy();
  }, 60_000);

  it('only the changes that touch chat go through JSON; the rest of the history imports as binary', async () => {
    // A joiner (or a resumed session) whose first write already sees
    // chat must not push the whole document through JSON — a full-doc
    // JSON round trip is seconds of renderer freeze on a big file.
    const peers = await createLoroPeers(seed(), 2);
    const [a, b] = peers as [LoroPeer, LoroPeer];
    const chatB = installChat(b.ldoc, { self: self(b), readOnly: false });
    chatB.send(`${SECRET} partner`);
    await syncAll(peers);
    const r = findText(a.view.state.doc, 'ANCHOR2');
    a.view.dispatch(a.view.state.tr.insert(r.to, schema.text('-LATER')));
    await settle();

    const jsonPeers: string[] = [];
    const real = a.ldoc.exportJsonUpdates.bind(a.ldoc);
    (a.ldoc as unknown as { exportJsonUpdates: typeof real }).exportJsonUpdates = (...args) => {
      const out = real(...args);
      for (const c of out.changes) {
        const ref = c.id.slice(c.id.indexOf('@') + 1);
        jsonPeers.push(out.peers?.[Number(ref)] ?? ref); // ids may be peer-compressed
      }
      return out;
    };
    const { host, writes } = capture();
    const handle = attachSessionHistory(sessionFor(a, 'room-chat-4'), () => 'T', host);
    await handle.flush();
    expect(writes.length).toBe(1);
    expectNoChatText(writes[0]!.snapshot);
    // Only B's chat change went through JSON — not the seed, not A's edit.
    expect(jsonPeers).toEqual([b.ldoc.peerIdStr]);
    const snap = writes[0]!.snapshot;
    const src = new LoroDoc();
    src.import(snap);
    expect(src.oplogVersion().toJSON()).toEqual(a.ldoc.oplogVersion().toJSON());
    const rows = deriveVersionRows(src, []);
    expect(materializeVersion(snap, rows[rows.length - 1]!.frontier).eq(a.view.state.doc)).toBe(true);
    chatB.dispose();
    handle.dispose();
    peers.forEach((p) => p.destroy());
  }, 60_000);

  it('text written into a container a (modified) client put in the chat list is blanked too', async () => {
    const peers = await createLoroPeers(seed(), 2);
    const [a, b] = peers as [LoroPeer, LoroPeer];
    const { host, writes } = capture();
    const handle = attachSessionHistory(sessionFor(a, 'room-chat-5'), () => 'T', host);
    await handle.flush();
    const child = b.ldoc.getList('chat').insertContainer(0, new LoroText());
    child.insert(0, `${SECRET} in a child`);
    b.ldoc.commit();
    await syncAll(peers);
    // Later text in that child, in its own sync.
    child.insert(0, 'SECRET-CHAT more ');
    b.ldoc.commit();
    await syncAll(peers);
    await handle.flush();
    expect(writes.length, 'chat containers alone are not a version').toBe(1);
    const r = findText(a.view.state.doc, 'ANCHOR3');
    a.view.dispatch(a.view.state.tr.insert(r.to, schema.text('-EDIT')));
    await settle();
    await handle.flush();
    expect(writes.length).toBe(2);
    expectNoChatText(writes[1]!.snapshot);
    const src = new LoroDoc();
    src.import(writes[1]!.snapshot);
    expect(src.oplogVersion().toJSON()).toEqual(a.ldoc.oplogVersion().toJSON());
    handle.dispose();
    peers.forEach((p) => p.destroy());
  }, 60_000);

  it('a chat value that only LOOKS like a container reference is blanked; document and comments stay intact', async () => {
    // Loro's own encoders refuse such strings, but a crafted binary update
    // could carry one as plain text, and its JSON export is then
    // indistinguishable from a real reference. Simulate that decode: the
    // chat insert's values become forged references to the document and
    // comment roots (top level and nested). Redaction must not trust the
    // look — only a reference to the container the op itself creates.
    const peers = await createLoroPeers(seed(), 2);
    const [a, b] = peers as [LoroPeer, LoroPeer];
    a.ldoc.getMap('comments').set('t1', 'thread one');
    a.ldoc.commit();
    await syncAll(peers);
    const { host, writes } = capture();
    const handle = attachSessionHistory(sessionFor(a, 'room-chat-6'), () => 'T', host);
    await handle.flush();
    const rowsBefore = (() => {
      const d = new LoroDoc();
      d.import(writes[0]!.snapshot);
      return deriveVersionRows(d, []).length;
    })();

    const chatB = installChat(b.ldoc, { self: self(b), readOnly: false });
    chatB.send(`${SECRET} one`);
    chatB.send(`${SECRET} two`);
    await syncAll(peers);
    const real = a.ldoc.exportJsonUpdates.bind(a.ldoc);
    const forged: unknown[] = ['\u{1F99C}:cid:root-doc:Map', { text: '\u{1F99C}:cid:root-comments:Map' }];
    (a.ldoc as unknown as { exportJsonUpdates: typeof real }).exportJsonUpdates = (...args) => {
      const out = real(...args);
      for (const c of out.changes) {
        for (const op of c.ops) {
          const content = op.content as { type?: string; value?: unknown };
          if (op.container === 'cid:root-chat:List' && content.type === 'insert' && Array.isArray(content.value)) {
            content.value = content.value.map((_, i) => forged[i % forged.length]);
          }
        }
      }
      return out;
    };
    const r = findText(a.view.state.doc, 'ANCHOR4');
    a.view.dispatch(a.view.state.tr.insert(r.to, schema.text('-EDIT')));
    await settle();
    await handle.flush();
    expect(writes.length, 'the write still succeeds').toBe(2);
    const snap = writes[1]!.snapshot;
    expectNoChatText(snap);
    const src = new LoroDoc();
    src.import(snap);
    const strip = (j: Record<string, unknown>): Record<string, unknown> => {
      const { chat: _chat, ...rest } = j;
      return rest;
    };
    expect(strip(src.toJSON() as Record<string, unknown>)).toEqual(strip(a.ldoc.toJSON() as Record<string, unknown>));
    expect(src.getList('chat').toJSON()).toEqual([null, null]);
    const rows = deriveVersionRows(src, []);
    expect(rows.length).toBeGreaterThan(rowsBefore);
    expect(materializeVersion(snap, rows[rows.length - 1]!.frontier).eq(a.view.state.doc)).toBe(true);
    chatB.dispose();
    handle.dispose();
    peers.forEach((p) => p.destroy());
  }, 60_000);

  it('a session that never chats still writes the session snapshot as-is', async () => {
    const peers = await createLoroPeers(seed(), 1);
    const a = peers[0]!;
    let exported = 0;
    const session = sessionFor(a, 'room-chat-3');
    const base = session.exportSnapshot.bind(session);
    (session as unknown as { exportSnapshot: () => Uint8Array }).exportSnapshot = () => {
      exported++;
      return base();
    };
    const { host, writes } = capture();
    const handle = attachSessionHistory(session, () => 'T', host);
    await handle.flush();
    expect(writes.length).toBe(1);
    expect(exported, 'no mirror doc while there is no chat').toBe(1);
    handle.dispose();
    a.destroy();
  }, 60_000);
});

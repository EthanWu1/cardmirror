// @vitest-environment jsdom
/**
 * Shared `.cmir` co-editing through the UI flows: opening a file that
 * carries a room pointer joins that room with no prompt, and opening a saved
 * `.cmir` without one hosts a persistent room and hands its pointer back to be
 * written into the file.
 *
 * The "other machine" in these tests is a bare CollabSession (a second
 * collab-ui session for the same room would be the same window).
 */

import 'fake-indexeddb/auto';
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { EditorState } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import type { Node as PMNode } from 'prosemirror-model';
import {
  collabPluginsFor,
  tagCollabTransaction,
  collabCopresenceFor,
  collabCloseKeepResumable,
  collabYieldDiskWriter,
  sharedDocDetached,
} from '../../src/editor/collab/collab-hooks.js';
import { installCursorPresence } from '../../src/editor/collab/collab-cursors.js';
import { settings } from '../../src/editor/settings.js';
import { CollabSession } from '../../src/editor/collab/collab-session.js';
import * as collabUi from '../../src/editor/collab/collab-ui.js';
import { decodeShareCode, deriveDocClaim } from '../../src/editor/collab/collab-crypto.js';
import { RoomsClient } from '../../src/editor/collab/room-client.js';
import { noticeCount } from '../../src/editor/status-notices.js';
import { parseNative, serializeNativeAsync, type SharedDocMetadata } from '../../src/native/index.js';
import { startRoomsMock, type RoomsMock } from './_rooms-mock.js';
import { settle, sleep, mkView, docOf, para, docText, typeAfter } from './_loro-helpers.js';

let mock: RoomsMock;
let client: RoomsClient;
const FAST = { flushMs: 25, minBackoffMs: 20, maxBackoffMs: 60, catchUpMs: 60_000 };

beforeAll(async () => {
  mock = await startRoomsMock();
  client = new RoomsClient({ baseUrl: () => mock.url, token: () => mock.token });
  (window as unknown as { electronAPI?: unknown }).electronAPI = {};
  localStorage.setItem('pmd-collab', '1');
  settings.set('pairingRelayUrl', mock.url);
  settings.set('pairingRelayToken', mock.token);
  // Election tests below assume the role is decided at once; the settle
  // window has its own test.
  collabUi.__setWriterSettleMsForTests(0);
  const chip = document.createElement('div');
  chip.id = 'collab-chip';
  chip.hidden = true;
  document.body.appendChild(chip);
});
afterAll(async () => {
  await mock.close();
  localStorage.removeItem('pmd-collab');
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  mock.setMaxStreams(10);
  while (cleanups.length) await cleanups.pop()!();
});

/** An open doc the way index.ts mounts one: collab plugins by uid, every
 *  transaction tagged. */
function openDoc(uid: string, doc: PMNode) {
  const el = document.createElement('div');
  document.body.appendChild(el);
  const view: EditorView = new EditorView(el, {
    state: EditorState.create({ doc, plugins: collabPluginsFor(uid) }),
    dispatchTransaction(tx) {
      tagCollabTransaction(tx);
      view.updateState(view.state.apply(tx));
    },
  });
  const pointers: (SharedDocMetadata | null)[] = [];
  const persisted: SharedDocMetadata[] = [];
  const detached: string[] = [];
  const deps = {
    getView: () => view,
    getViewForUid: (u: string) => (u === uid ? view : null),
    getOwnerUid: () => uid,
    refreshPlugins: () => view.updateState(view.state.reconfigure({ plugins: collabPluginsFor(uid) })),
    refreshPluginsForUid: (u: string) => {
      if (u === uid) view.updateState(view.state.reconfigure({ plugins: collabPluginsFor(uid) }));
    },
    newSessionDoc: () => false,
    setSharedDocForUid: (_u: string, p: SharedDocMetadata | null) => {
      pointers.push(p);
    },
    persistSharedDocForUid: (_u: string, p: SharedDocMetadata) => {
      persisted.push(p);
    },
    detachSharedDocForUid: (u: string) => {
      detached.push(u);
    },
  };
  cleanups.push(() => collabCloseKeepResumable(uid));
  return { view, deps, pointers, persisted, detached };
}

/** The other machine: hosts the shared doc's room. */
async function hostElsewhere(doc: PMNode) {
  const hosted = await CollabSession.hostPersistent({ pmDoc: doc, client, ...FAST });
  const view = mkView(hosted.session.plugins());
  await settle();
  hosted.session.start();
  cleanups.push(() => hosted.session.stop());
  return { ...hosted, view };
}

async function until(cond: () => boolean, ms = 8_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await sleep(25);
  }
  return cond();
}

/** The session's live stream has said hello (no later status will flip it). */
function streamUp(session: CollabSession): boolean {
  return (session as unknown as { connected: boolean }).connected;
}

/** Drive a session's status the way its stream / REST layer reports it. */
function emitStatus(
  session: CollabSession,
  s: { connected: boolean; queuedUpdates: number; relayReachable: boolean },
): void {
  (session as unknown as { callbacks: { onStatus(st: typeof s): void } }).callbacks.onStatus(s);
}

function blockTexts(d: PMNode): string[] {
  const out: string[] = [];
  d.forEach((c) => out.push(c.textContent));
  return out;
}

describe('shared .cmir co-editing flows', () => {
  it('opening a file with a room pointer joins its durable room, no prompt', async () => {
    const other = await hostElsewhere(docOf(para('room copy of the shared doc')));
    // The file on disk is a stale copy; the room is the live state.
    const fileBytes = await serializeNativeAsync(docOf(para('stale disk copy')), {
      sharedDoc: other.sharedDoc,
    });
    const opened = parseNative(fileBytes);
    expect(opened.sharedDoc).toEqual(other.sharedDoc);

    const join = vi.spyOn(CollabSession, 'join');
    const me = openDoc('shared-join', opened.doc);
    const ok = await collabUi.connectSharedDocFlow(me.deps, opened.sharedDoc!, { openedDoc: opened.doc });
    expect(ok).toBe(true);
    expect(join).toHaveBeenCalledTimes(1);
    expect(join.mock.calls[0]![0]).toMatchObject({ durableRoom: true, roomId: other.sharedDoc.roomId });
    expect(me.pointers.at(-1)).toEqual(other.sharedDoc);

    await settle();
    expect(docText(me.view.state.doc)).toContain('room copy of the shared doc');
    // Alone and connected: this window writes the file.
    expect(collabCopresenceFor('shared-join')).toMatchObject({ connected: true, diskWriter: true });

    // Live both ways.
    typeAfter(me.view, 'room copy', ' (edited here)');
    expect(await until(() => docText(other.view.state.doc).includes('(edited here)'))).toBe(true);
  }, 30_000);

  it('a window that just joined holds off the disk-writer role until presence settles', async () => {
    // Right after a join neither side has seen the other's presence yet, so
    // both read themselves as alone and BOTH wrote the shared file — two
    // machines racing one synced file. The joiner now waits a beat; the
    // partner already writing keeps the role meanwhile.
    collabUi.__setWriterSettleMsForTests(600);
    try {
      const other = await hostElsewhere(docOf(para('settle before writing')));
      const me = openDoc('shared-settle', docOf(para('settle before writing')));
      expect(await collabUi.connectSharedDocFlow(me.deps, other.sharedDoc)).toBe(true);
      expect(collabCopresenceFor('shared-settle')!.diskWriter, 'not right after the join').toBe(false);
      // Alone once it has settled: this window writes.
      expect(await until(() => collabCopresenceFor('shared-settle')!.diskWriter === true, 5_000)).toBe(true);
    } finally {
      collabUi.__setWriterSettleMsForTests(0);
    }
  }, 30_000);

  it('replays what was typed before the room was reached on top of the room copy', async () => {
    const base = docOf(para('alpha'), para('beta'));
    const other = await hostElsewhere(base);
    typeAfter(other.view, 'alpha', ' from partner');
    await sleep(200); // flushed to the relay

    const me = openDoc('shared-replay', base);
    const openedDoc = me.view.state.doc;
    typeAfter(me.view, 'beta', ' typed while connecting');
    const ok = await collabUi.connectSharedDocFlow(me.deps, other.sharedDoc, { openedDoc });
    expect(ok).toBe(true);
    await settle();
    expect(blockTexts(me.view.state.doc)).toEqual(['alpha from partner', 'beta typed while connecting']);
    expect(
      await until(() => docText(other.view.state.doc).includes('beta typed while connecting')),
    ).toBe(true);
  }, 30_000);

  it('pauses (keeps the local copy, posts a notice) when the room changed the same block', async () => {
    const base = docOf(para('alpha'), para('beta'));
    const other = await hostElsewhere(base);
    typeAfter(other.view, 'beta', ' from partner');
    await sleep(200);

    const me = openDoc('shared-conflict', base);
    const openedDoc = me.view.state.doc;
    typeAfter(me.view, 'beta', ' from me');
    const notices = noticeCount();
    const ok = await collabUi.connectSharedDocFlow(me.deps, other.sharedDoc, { openedDoc });
    expect(ok).toBe(false);
    expect(collabCopresenceFor('shared-conflict')).toBeNull();
    expect(blockTexts(me.view.state.doc)).toEqual(['alpha', 'beta from me']);
    expect(noticeCount()).toBe(notices + 1);
    // …and that local copy is detached: it never writes the shared file
    // (whose writer would overwrite it), saves through Save As, and asks on close.
    expect(sharedDocDetached('shared-conflict')).toBe(true);
    expect(me.detached).toEqual(['shared-conflict']);
  }, 30_000);

  it('a second copy of a shared doc already live in this window stays a detached local copy', async () => {
    const other = await hostElsewhere(docOf(para('open twice')));
    const first = openDoc('shared-twice-a', docOf(para('open twice')));
    expect(await collabUi.connectSharedDocFlow(first.deps, other.sharedDoc)).toBe(true);
    const second = openDoc('shared-twice-b', docOf(para('open twice')));
    expect(await collabUi.connectSharedDocFlow(second.deps, other.sharedDoc)).toBe(false);
    expect(collabCopresenceFor('shared-twice-b')).toBeNull();
    expect(sharedDocDetached('shared-twice-b')).toBe(true);
    expect(second.detached).toEqual(['shared-twice-b']);
    expect(sharedDocDetached('shared-twice-a')).toBe(false);
  }, 30_000);

  it('a connect stops once the doc no longer carries its pointer (Save As, a conflicted copy)', async () => {
    const other = await hostElsewhere(docOf(para('forked away')));
    const join = vi.spyOn(CollabSession, 'join');
    const me = openDoc('shared-forked', docOf(para('forked away')));
    const ok = await collabUi.connectSharedDocFlow({ ...me.deps, sharedDocForUid: () => null }, other.sharedDoc);
    expect(ok).toBe(false);
    expect(join).not.toHaveBeenCalled();
    expect(collabCopresenceFor('shared-forked')).toBeNull();
    expect(sharedDocDetached('shared-forked')).toBe(false);
  }, 30_000);

  it('a room the relay says is gone is re-hosted under a fresh pointer', async () => {
    const gone = await CollabSession.hostPersistent({ pmDoc: docOf(para('old room')), client, ...FAST });
    await gone.session.stop();
    await client.deletePersistentDoc(gone.sharedDoc.docId);

    const me = openDoc('shared-gone', docOf(para('my copy survives')));
    const ok = await collabUi.connectSharedDocFlow(me.deps, gone.sharedDoc, { openedDoc: me.view.state.doc });
    expect(ok).toBe(true);
    expect(me.pointers[0]).toBeNull();
    const fresh = me.pointers.at(-1)!;
    expect(fresh.docId).not.toBe(gone.sharedDoc.docId);
    expect(me.persisted).toEqual([fresh]);

    // The new pointer joins a room holding this copy.
    const joiner = await CollabSession.join({ ...decodeShareCode(fresh.shareCode)!, client, durableRoom: true, ...FAST });
    const jv = mkView(joiner.plugins());
    cleanups.push(() => joiner.stop());
    await settle();
    expect(docText(jv.state.doc)).toContain('my copy survives');
  }, 30_000);

  it('a saved .cmir without a pointer hosts a persistent room and writes its pointer', async () => {
    const me = openDoc('shared-host', docOf(para('first opener hosts')));
    const ok = await collabUi.autoStartSharedDocFlow(me.deps);
    expect(ok).toBe(true);
    const pointer = me.pointers.at(-1)!;
    expect(pointer).toBeTruthy();
    expect(me.persisted).toEqual([pointer]);
    expect(collabCopresenceFor('shared-host')).toMatchObject({ diskWriter: true });

    // What autosave writes keeps the pointer, and a partner joins from it.
    const reopened = parseNative(await serializeNativeAsync(me.view.state.doc, { sharedDoc: pointer }));
    expect(reopened.sharedDoc).toEqual(pointer);
    const joiner = await CollabSession.join({
      ...decodeShareCode(reopened.sharedDoc!.shareCode)!,
      client,
      durableRoom: true,
      ...FAST,
    });
    const jv = mkView(joiner.plugins());
    cleanups.push(() => joiner.stop());
    await settle();
    expect(docText(jv.state.doc)).toContain('first opener hosts');
  }, 30_000);

  it('a lone writer keeps writing the shared file while cut off, until a save finds it rewritten', async () => {
    const host = vi.spyOn(CollabSession, 'claimOrHostPersistent');
    const me = openDoc('shared-cutoff-solo', docOf(para('solo writer')));
    expect(await collabUi.autoStartSharedDocFlow(me.deps)).toBe(true);
    const { session } = await host.mock.results[0]!.value;
    expect(await until(() => streamUp(session))).toBe(true);
    expect(collabCopresenceFor('shared-cutoff-solo')).toMatchObject({ diskWriter: true });

    // Wifi drops: no stream, no REST. Nobody else was here, so this window
    // keeps the file current (unforced — see liveSharedDocWrite).
    emitStatus(session, { connected: false, queuedUpdates: 0, relayReachable: false });
    expect(collabCopresenceFor('shared-cutoff-solo')).toMatchObject({ connected: false, diskWriter: true });

    // Its save found the file changed: someone who reaches the room writes it now.
    collabYieldDiskWriter('shared-cutoff-solo');
    expect(collabCopresenceFor('shared-cutoff-solo')!.diskWriter).toBe(false);

    // Back in contact, the election decides again.
    emitStatus(session, { connected: true, queuedUpdates: 0, relayReachable: true });
    expect(collabCopresenceFor('shared-cutoff-solo')!.diskWriter).toBe(true);
  }, 30_000);

  it('cut off with a partner in the room, this window stops writing the shared file', async () => {
    const other = await hostElsewhere(docOf(para('two writers would race')));
    const otherCursors = installCursorPresence(other.session, () => other.view);
    cleanups.push(() => otherCursors.dispose());
    const join = vi.spyOn(CollabSession, 'join');
    const me = openDoc('shared-cutoff-pair', docOf(para('two writers would race')));
    expect(await collabUi.connectSharedDocFlow(me.deps, other.sharedDoc)).toBe(true);
    const session = await join.mock.results[0]!.value;
    expect(await until(() => streamUp(session))).toBe(true);
    otherCursors.rebroadcast();
    expect(
      await until(() => (collabCopresenceFor('shared-cutoff-pair')?.peers.length ?? 0) === 2),
    ).toBe(true);

    emitStatus(session, { connected: false, queuedUpdates: 0, relayReachable: false });
    expect(collabCopresenceFor('shared-cutoff-pair')).toMatchObject({ connected: false, diskWriter: false });
  }, 30_000);

  it('a stream-less peer that still reaches the relay reads as syncing, not offline', async () => {
    const other = await hostElsewhere(docOf(para('polling peer')));
    await sleep(150);
    // The other machine holds the only stream slot: this one polls over REST.
    mock.setMaxStreams(1);
    const me = openDoc('shared-poll', docOf(para('polling peer')));
    expect(await collabUi.connectSharedDocFlow(me.deps, other.sharedDoc)).toBe(true);
    expect(
      await until(() => collabCopresenceFor('shared-poll')?.polling === true, 15_000),
    ).toBe(true);
    const cp = collabCopresenceFor('shared-poll')!;
    expect(cp.connected).toBe(false);
    expect(cp.diskWriter).toBe(true);
    // Edits still flow by polling: one calm "Syncing…", never "Offline".
    expect(document.getElementById('collab-chip')!.textContent).toContain('Syncing…');
  }, 30_000);
  describe('two machines opening the same pointer-less file at once', () => {
    const FILE_DOC_ID = 'file-doc-id-shared-by-both-copies';
    afterEach(() => {
      collabUi.setCollabDocIdResolver(null);
      mock.setClaimsHonored(true);
    });

    /** The other machine's first-open: the same claim the app derives. */
    async function otherMachineOpens(doc: PMNode) {
      const claim = await deriveDocClaim(FILE_DOC_ID, JSON.stringify(doc.toJSON()));
      return CollabSession.claimOrHostPersistent({ pmDoc: doc, client, claim, ...FAST });
    }

    it('the second opener joins the first one’s room instead of hosting another, and writes no pointer', async () => {
      const content = docOf(para('opened on two laptops at once'), para('second block'));
      const first = await otherMachineOpens(content);
      expect('session' in first).toBe(true);
      if (!('session' in first)) return;
      const otherView = mkView(first.session.plugins());
      first.session.start();
      cleanups.push(() => first.session.stop());

      const host = vi.spyOn(CollabSession, 'claimOrHostPersistent');
      collabUi.setCollabDocIdResolver(() => FILE_DOC_ID);
      const me = openDoc('shared-claim-2nd', content);
      expect(await collabUi.autoStartSharedDocFlow(me.deps)).toBe(true);
      expect(host).toHaveBeenCalledTimes(1);
      // In the first opener's room, under its pointer — and nothing persisted.
      expect(me.pointers.at(-1)?.roomId).toBe(first.sharedDoc.roomId);
      expect(me.persisted).toEqual([]);
      // One shared document, live both ways.
      typeAfter(me.view, 'second block', ' (from laptop B)');
      expect(await until(() => docText(otherView.state.doc).includes('(from laptop B)'))).toBe(true);
      expect(docText(me.view.state.doc).match(/opened on two laptops/g)?.length, 'no duplicated content').toBe(1);
    }, 30_000);

    it('racing opens converge on ONE room whichever lands first', async () => {
      const content = docOf(para('a true race'));
      collabUi.setCollabDocIdResolver(() => FILE_DOC_ID + '-race');
      const claim = await deriveDocClaim(FILE_DOC_ID + '-race', JSON.stringify(content.toJSON()));
      const me = openDoc('shared-claim-race', content);
      const [mine, theirs] = await Promise.all([
        collabUi.autoStartSharedDocFlow(me.deps),
        CollabSession.claimOrHostPersistent({ pmDoc: content, client, claim, ...FAST }),
      ]);
      expect(mine).toBe(true);
      const theirRoom = 'session' in theirs ? theirs.sharedDoc.roomId : theirs.claimedElsewhere.roomId;
      if ('session' in theirs) cleanups.push(() => theirs.session.stop());
      expect(me.pointers.at(-1)?.roomId, 'both machines in the same room').toBe(theirRoom);
    }, 30_000);

    it('a copy whose content differs (same docId, edited apart) hosts its own room', async () => {
      const first = await otherMachineOpens(docOf(para('original wording')));
      if ('session' in first) cleanups.push(() => first.session.stop());
      collabUi.setCollabDocIdResolver(() => FILE_DOC_ID);
      const me = openDoc('shared-claim-diverged', docOf(para('edited apart since')));
      expect(await collabUi.autoStartSharedDocFlow(me.deps)).toBe(true);
      const mine = me.persisted.at(-1);
      expect(mine).toBeTruthy();
      expect(mine!.roomId).not.toBe('session' in first ? first.sharedDoc.roomId : '');
    }, 30_000);

    it('an expired claim is never followed: the later opener hosts its own room', async () => {
      // A claim only bridges two opens at the same moment; someone holding an
      // old copy of the file must not be able to route a later opener.
      mock.setClaimTtl(50);
      try {
        const content = docOf(para('claimed long ago'));
        const first = await otherMachineOpens(content);
        if ('session' in first) cleanups.push(() => first.session.stop());
        await sleep(120);
        collabUi.setCollabDocIdResolver(() => FILE_DOC_ID);
        const me = openDoc('shared-claim-expired', content);
        expect(await collabUi.autoStartSharedDocFlow(me.deps)).toBe(true);
        expect(me.persisted.length, 'hosted and wrote its own pointer').toBe(1);
        expect(me.persisted[0]!.roomId).not.toBe('session' in first ? first.sharedDoc.roomId : '');
      } finally {
        mock.setClaimTtl(120_000);
      }
    }, 30_000);

    it('a claimed room seeded with anything but this file is never joined (a squatter with a copy)', async () => {
      // The squatter derives the right claim from a copy of the file but
      // seeds the room with other content: the opener checks the room's
      // document against its own before following, and hosts instead.
      const content = docOf(para('the real file'));
      const claim = await deriveDocClaim(FILE_DOC_ID + '-squat', JSON.stringify(content.toJSON()));
      const squat = await CollabSession.claimOrHostPersistent({
        pmDoc: docOf(para('something else entirely')),
        client,
        claim,
        ...FAST,
      });
      if ('session' in squat) cleanups.push(() => squat.session.stop());
      const squatRoom = 'session' in squat ? squat.sharedDoc.roomId : '';
      collabUi.setCollabDocIdResolver(() => FILE_DOC_ID + '-squat');
      const me = openDoc('shared-claim-squat', content);
      expect(await collabUi.autoStartSharedDocFlow(me.deps)).toBe(true);
      expect(me.persisted.length).toBe(1);
      expect(me.persisted[0]!.roomId).not.toBe(squatRoom);
      expect(docText(me.view.state.doc)).toContain('the real file');
      expect(docText(me.view.state.doc)).not.toContain('something else');
    }, 30_000);

    it('a relay refusing the claim (rate limit) never fails the open: it hosts without one', async () => {
      mock.setClaimRateLimited(true);
      try {
        collabUi.setCollabDocIdResolver(() => FILE_DOC_ID + '-429');
        const me = openDoc('shared-claim-429', docOf(para('rate limited opener')));
        expect(await collabUi.autoStartSharedDocFlow(me.deps)).toBe(true);
        expect(me.persisted.length, 'hosted and wrote its pointer').toBe(1);
      } finally {
        mock.setClaimRateLimited(false);
      }
    }, 30_000);

    it('the content check runs on the very session that gets bound — no second fetch between check and use', async () => {
      const content = docOf(para('checked then used'));
      const first = await otherMachineOpens(content);
      if (!('session' in first)) throw new Error('expected to host');
      first.session.start();
      cleanups.push(() => first.session.stop());
      const join = vi.spyOn(CollabSession, 'join');
      collabUi.setCollabDocIdResolver(() => FILE_DOC_ID);
      const me = openDoc('shared-claim-once', content);
      expect(await collabUi.autoStartSharedDocFlow(me.deps)).toBe(true);
      expect(join, 'one join: the checked session is the bound one').toHaveBeenCalledTimes(1);
      const checked = await join.mock.results[0]!.value;
      expect(collabCopresenceFor('shared-claim-once')).not.toBeNull();
      expect(collabUi.activeSession()).toBe(checked);
    }, 30_000);

    it('a claimed room whose state cannot be read is a mismatch: the probe is stopped and the opener hosts', async () => {
      const content = docOf(para('unreadable claimed room'));
      const first = await otherMachineOpens(content);
      if (!('session' in first)) throw new Error('expected to host');
      cleanups.push(() => first.session.stop());
      const realJoin = CollabSession.join.bind(CollabSession);
      let probe: CollabSession | null = null;
      vi.spyOn(CollabSession, 'join').mockImplementationOnce(async (o) => {
        const s = await realJoin(o);
        probe = s;
        // A malformed / hostile room: reading its imported state throws.
        s.loroDoc.export = (() => {
          throw new Error('corrupt room state');
        }) as typeof s.loroDoc.export;
        return s;
      });
      const stopped = vi.spyOn(CollabSession.prototype, 'stop');
      collabUi.setCollabDocIdResolver(() => FILE_DOC_ID);
      const me = openDoc('shared-claim-throws', content);
      expect(await collabUi.autoStartSharedDocFlow(me.deps)).toBe(true);
      expect(probe).not.toBeNull();
      expect(stopped.mock.contexts, 'the probe session was stopped').toContain(probe);
      expect(me.persisted.length, 'hosted its own room').toBe(1);
      expect(me.persisted[0]!.roomId).not.toBe(first.sharedDoc.roomId);
    }, 30_000);

    it('the winner retires its claim as soon as its pointer is in the file', async () => {
      const before = mock.claimReleases();
      collabUi.setCollabDocIdResolver(() => FILE_DOC_ID + '-release');
      const me = openDoc('shared-claim-release', docOf(para('first and only opener')));
      expect(await collabUi.autoStartSharedDocFlow(me.deps)).toBe(true);
      expect(await until(() => mock.claimReleases() > before)).toBe(true);
    }, 30_000);

    it('a relay that predates claims still hosts (each opener its own room, as before)', async () => {
      mock.setClaimsHonored(false);
      const content = docOf(para('old relay'));
      const first = await otherMachineOpens(content);
      expect('session' in first).toBe(true);
      if ('session' in first) cleanups.push(() => first.session.stop());
      collabUi.setCollabDocIdResolver(() => FILE_DOC_ID);
      const me = openDoc('shared-claim-old-relay', content);
      expect(await collabUi.autoStartSharedDocFlow(me.deps)).toBe(true);
      expect(me.persisted.length).toBe(1);
    }, 30_000);
  });
});

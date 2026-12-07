// @vitest-environment jsdom
/**
 * Three-pane shared `.cmir` (a file carrying a co-editing room pointer): a
 * partner's write is not a "changed on disk" conflict while the pane's doc is
 * live in its room, and Save As makes a document of its own — written without
 * the pointer, out of the original's room.
 *
 * The live session is faked through the collab-hooks seams (copresence and
 * the close actions): these steps are about what the window does with them.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { bootApp, cmirBytes, sampleDoc, type App } from './_harness.js';
import { parseNative, type SharedDocMetadata } from '../../src/native/index.js';
import {
  markSharedDocDetached,
  sharedDocDetached,
  setCollabCloseActions,
  setCollabCopresenceProvider,
} from '../../src/editor/collab/collab-hooks.js';
import { diskInfoFor } from '../../src/editor/disk-conflict.js';

const PATH = '/docs/Shared.cmir';
const FORK = '/docs/Fork.cmir';
const POINTER: SharedDocMetadata = {
  docId: 'shared-doc-1',
  roomId: 'room-1',
  shareCode: 'not-a-share-code',
  createdAt: '2026-12-01T00:00:00.000Z',
};
let app: App;
let uid = '';
let isLive = false;
const leftRoom: string[] = [];

beforeAll(async () => {
  app = await bootApp({
    settings: { multiDocWorkspace: true },
    open: { path: PATH, doc: sampleDoc('Body text'), docId: 'doc-id-1', sharedDoc: POINTER },
  });
}, 60_000);

afterEach(() => vi.useRealTimers());

async function after(ms: number, fn: () => void): Promise<void> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  fn();
  await vi.advanceTimersByTimeAsync(ms);
  vi.useRealTimers();
  await app.settle();
}

function fakeSession(): void {
  setCollabCopresenceProvider((u) =>
    isLive && u === uid
      ? {
          role: 'participant',
          connected: true,
          diskWriter: false,
          queued: 0,
          watchers: 0,
          peers: [
            { peer: '1', name: 'Me', color: 'red', self: true },
            { peer: '2', name: 'Partner', color: 'blue', self: false },
          ],
        }
      : null,
  );
  setCollabCloseActions({
    keepResumable: async (u) => {
      leftRoom.push(u);
      if (u === uid) isLive = false;
      return true;
    },
    endOrLeave: async () => true,
  });
}

describe('three-pane shared .cmir (whole app, fake disk)', () => {
  it('a change on disk while the pane is live in its room is the writer partner, not a conflict', async () => {
    // The unreadable link detaches the doc; the journal names it.
    await after(10_000, () => app.type(' local'));
    uid = [...app.disk.journals.keys()][0] ?? '';
    await app.until(() => sharedDocDetached(uid), 'the connect to give up');
    markSharedDocDetached(uid, false);
    fakeSession();
    isLive = true;

    const registers = app.called('openPathRegister');
    app.disk.files.set(PATH, cmirBytes(sampleDoc('Partner wrote this'), 'doc-id-1', POINTER));
    app.emit('onDiskChanged', { path: PATH, mtimeMs: 2, size: 1 });
    await app.settle();
    expect(diskInfoFor(PATH)?.state).not.toBe('changed');
    expect(app.called('openPathRegister')).toBe(registers + 1);
  });

  it('Save As of a co-edited shared doc writes a pointer-free file and leaves the room', async () => {
    app.disk.nextSaveAsPath = FORK;
    const done = app.mod.runSaveAsFlow();
    await app.settle();
    app.clickDialog('Save'); // the dialog's primary (As-Is) save
    expect(await done).toBe(true);
    await app.settle();
    expect(app.textOnDisk(FORK)).toBe('TagBody text local');
    expect(parseNative(app.disk.files.get(FORK)!).sharedDoc).toBeNull();
    // The session stays resumable for the original file; the fork is out.
    expect(leftRoom).toEqual([uid]);
    // The original is the partners' to write.
    expect(app.textOnDisk(PATH)).toBe('TagPartner wrote this');

    // The fork's own saves stay pointer-free.
    app.type(' forked');
    expect(await app.mod.runSaveFlow()).toBe(true);
    expect(app.textOnDisk(FORK)).toBe('TagBody text local forked');
    expect(parseNative(app.disk.files.get(FORK)!).sharedDoc).toBeNull();
  });
});

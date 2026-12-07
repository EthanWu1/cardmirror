// @vitest-environment jsdom
/**
 * Single-pane shared `.cmir` (a file carrying a co-editing room pointer):
 * the window code's side of the single-disk-writer rules — a copy that gave
 * up on its room never writes the shared file, a partner's write is not a
 * "changed on disk" conflict while the doc is live in its room, Ctrl+S
 * defers to the co-editor who writes the file only when that partner is
 * actually there, and a conflicted copy is a document of its own.
 *
 * The live session is faked through the copresence seam (collab-hooks):
 * these steps are about what the window does with it, not about the relay.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { bootApp, cmirBytes, sampleDoc, type App } from './_harness.js';
import { parseNative, type SharedDocMetadata } from '../../src/native/index.js';
import {
  markSharedDocDetached,
  sharedDocDetached,
  setCollabCopresenceProvider,
  type CollabCopresence,
} from '../../src/editor/collab/collab-hooks.js';
import { diskInfoFor } from '../../src/editor/disk-conflict.js';
import { settings } from '../../src/editor/settings.js';

const PATH = '/docs/Shared.cmir';
const COPY = '/docs/Shared (conflicted copy).cmir';
// An unreadable share code: the connect gives up at once, as it would for a
// too-new link or a room already open in another window.
const POINTER: SharedDocMetadata = {
  docId: 'shared-doc-1',
  roomId: 'room-1',
  shareCode: 'not-a-share-code',
  createdAt: '2026-12-01T00:00:00.000Z',
};
let app: App;
let uid = '';

beforeAll(async () => {
  app = await bootApp({ open: { path: PATH, doc: sampleDoc('Body text'), docId: 'doc-id-1', sharedDoc: POINTER } });
}, 60_000);

afterEach(() => vi.useRealTimers());

async function after(ms: number, fn: () => void): Promise<void> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  fn();
  await vi.advanceTimersByTimeAsync(ms);
  vi.useRealTimers();
  await app.settle();
}

async function closeAsks(): Promise<boolean> {
  const closes = app.called('closeSelf');
  app.emit('onCloseRequest');
  await app.settle();
  if (app.dialog()) {
    app.clickDialog('Cancel');
    await app.settle();
    return true;
  }
  expect(app.called('closeSelf')).toBe(closes + 1);
  return false;
}

/** Fake this window's session for the open doc. */
function live(cp: Partial<CollabCopresence> | null): void {
  setCollabCopresenceProvider((u) =>
    cp && u === uid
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
          ...cp,
        }
      : null,
  );
}

describe('single-pane shared .cmir (whole app, fake disk)', () => {
  it('a shared doc whose connect gives up is detached: it never writes the shared file, saves through Save As, and asks on close', async () => {
    await app.until(() => settings.get('autosaveEnabled') === false, 'the connect to give up');
    await after(10_000, () => app.type(' local'));
    // The journal names the doc; the shared file was never written.
    uid = [...app.disk.journals.keys()][0] ?? '';
    expect(sharedDocDetached(uid)).toBe(true);
    expect(app.disk.writes.get(PATH)).toBeUndefined();

    const done = app.mod.runSaveFlow();
    await app.settle();
    expect(app.dialog()).not.toBeNull(); // Save As options, not a write
    app.clickDialog('Cancel');
    expect(await done).toBe(false);
    expect(app.disk.writes.get(PATH)).toBeUndefined();
    expect(await closeAsks()).toBe(true);
  });

  it('a change on disk while the doc is live in its room is the writer partner, not a conflict', async () => {
    // Back in the room (an explicit rejoin re-attaches the doc).
    markSharedDocDetached(uid, false);
    live({});
    const registers = app.called('openPathRegister');
    app.disk.files.set(PATH, cmirBytes(sampleDoc('Partner wrote this'), 'doc-id-1', POINTER));
    app.emit('onDiskChanged', { path: PATH, mtimeMs: 2, size: 1 });
    await app.settle();
    expect(diskInfoFor(PATH)?.state).not.toBe('changed');
    // The partner's write is the new baseline.
    expect(app.called('openPathRegister')).toBe(registers + 1);

    // With no live session the same change is a conflict to show.
    live(null);
    app.emit('onDiskChanged', { path: PATH, mtimeMs: 3, size: 1 });
    await app.settle();
    expect(diskInfoFor(PATH)?.state).toBe('changed');
  });

  it('Ctrl+S defers to the co-editor writing the file only while that partner is in the room', async () => {
    live({});
    expect(await app.mod.runSaveFlow()).toBe(true);
    expect(app.disk.writes.get(PATH)).toBeUndefined();
    expect(document.body.textContent).toContain('a co-editor’s CardMirror writes the shared file');

    // Cut off and nobody else here: the save writes the file itself — with
    // the room pointer partners find the room by.
    live({ connected: false, diskWriter: false, peers: [{ peer: '1', name: 'Me', color: 'red', self: true }] });
    app.type(' alone');
    expect(await app.mod.runSaveFlow()).toBe(true);
    expect(app.disk.writes.get(PATH)).toBe(1);
    expect(app.textOnDisk(PATH)).toBe('TagBody text local alone');
    expect(parseNative(app.disk.files.get(PATH)!).sharedDoc).toEqual(POINTER);
  });

  it('a conflicted copy of a shared doc is written without the room pointer, and the window drops it', async () => {
    live(null);
    app.type(' mine');
    app.disk.changedOnDisk.add(PATH);
    expect(await app.mod.runSaveFlow()).toBe(true);
    await app.until(() => app.disk.files.has(COPY), 'the conflicted copy');
    expect(app.textOnDisk(COPY)).toBe('TagBody text local alone mine');
    expect(parseNative(app.disk.files.get(COPY)!).sharedDoc).toBeNull();
    expect(parseNative(app.disk.files.get(PATH)!).sharedDoc).toEqual(POINTER);
    await app.until(() => document.title.includes('conflicted copy'), 'the window to move to the copy');

    // Later saves of the copy stay pointer-free: it is its own document.
    app.type(' again');
    expect(await app.mod.runSaveFlow()).toBe(true);
    expect(app.textOnDisk(COPY)).toBe('TagBody text local alone mine again');
    expect(parseNative(app.disk.files.get(COPY)!).sharedDoc).toBeNull();
  });
});

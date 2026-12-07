// @vitest-environment jsdom
/**
 * Layout switch with a co-edited shared `.cmir` open: the shared file is
 * journaled into the switch and reopens (clean, so it reconnects), instead
 * of closing to a Sessions list it never appears in. Other co-edited docs
 * still close resumable, and the confirm says so only for them.
 *
 * The live sessions are faked through the collab-hooks seams.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { bootApp, sampleDoc, type App } from './_harness.js';
import type { SharedDocMetadata } from '../../src/native/index.js';
import {
  markSharedDocDetached,
  sharedDocDetached,
  setCollabCopresenceProvider,
  setCollabHandoffProvider,
  setCollabSessionUidsProvider,
} from '../../src/editor/collab/collab-hooks.js';
import { settings } from '../../src/editor/settings.js';

const PATH = '/docs/Shared.cmir';
const MARKER = 'cardmirror:mode-switch-recovery';
const POINTER: SharedDocMetadata = {
  docId: 'shared-doc-1',
  roomId: 'room-1',
  shareCode: 'not-a-share-code',
  createdAt: '2026-12-01T00:00:00.000Z',
};
let app: App;

beforeAll(async () => {
  app = await bootApp({ open: { path: PATH, doc: sampleDoc('Body text'), docId: 'doc-id-1', sharedDoc: POINTER } });
}, 60_000);

afterEach(() => vi.useRealTimers());

describe('layout switch with a co-edited shared .cmir (whole app, fake disk)', () => {
  it('journals the shared doc to reopen clean, and only other sessions are said to close', async () => {
    await app.until(() => settings.get('autosaveEnabled') === false, 'the connect to give up');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    app.type(' unsynced');
    await vi.advanceTimersByTimeAsync(10_000);
    vi.useRealTimers();
    await app.settle();
    const uid = [...app.disk.journals.keys()][0] ?? '';
    expect(sharedDocDetached(uid)).toBe(true);
    // Live in its room again, beside one other (non-shared) session.
    markSharedDocDetached(uid, false);
    const live = [uid, 'other-session-doc'];
    setCollabSessionUidsProvider(() => live);
    setCollabHandoffProvider(async () => live.map((u) => ({ uid: u, roomId: `room-of-${u}` })));
    setCollabCopresenceProvider((u) =>
      live.includes(u)
        ? { role: 'participant', connected: true, diskWriter: false, queued: 0, watchers: 0, peers: [] }
        : null,
    );

    settings.set('multiDocWorkspace', true);
    await app.until(() => app.dialog() !== null, 'the switch confirm');
    const text = app.dialog()!.textContent ?? '';
    expect(text).toContain('Your co-editing session will close'); // the other one, singular
    app.clickDialog('Switch');
    await app.until(() => sessionStorage.getItem(MARKER) !== null, 'the switch marker');

    const marker = JSON.parse(sessionStorage.getItem(MARKER)!) as { docs: { uid: string; dirty: boolean }[] };
    // Reopened clean (its edits are in the flushed session record), so the
    // reopen reconnects rather than detaching it as a recovered draft.
    expect(marker.docs).toEqual([{ uid, dirty: false }]);
    expect(app.disk.journals.has(uid)).toBe(true);
  }, 30_000);
});

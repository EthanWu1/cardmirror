// @vitest-environment jsdom
/**
 * After a layout switch into three-pane: a shared `.cmir` the switch journaled clean reopens
 * and reconnects to its room, as opening the file does — it is not treated
 * as a recovered draft (which never joins). Here the reconnect meets an
 * unreadable link, whose toast is the sign the connect ran.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { bootApp, cmirBytes, sampleDoc, type App } from './_harness.js';
import type { SharedDocMetadata } from '../../src/native/index.js';

const PATH = '/docs/Shared.cmir';
const UID = 'shared-doc-uid';
const POINTER: SharedDocMetadata = {
  docId: 'shared-doc-1',
  roomId: 'room-1',
  shareCode: 'not-a-share-code',
  createdAt: '2026-12-01T00:00:00.000Z',
};
let app: App;

beforeAll(async () => {
  const bytes = cmirBytes(sampleDoc('Reopened text'), 'doc-id-1', POINTER);
  sessionStorage.setItem('cardmirror:mode-switch-recovery', JSON.stringify({ docs: [{ uid: UID, dirty: false }] }));
  app = await bootApp({
    settings: { multiDocWorkspace: true },
    files: { [PATH]: bytes },
    journals: [
      { uid: UID, filename: 'Shared.cmir', handle: PATH, format: 'cmir', savedAt: new Date().toISOString(), bytes },
    ],
  });
}, 60_000);

describe('layout-switch reopen of a shared .cmir into a pane (whole app, fake disk)', () => {
  it('reopens the shared doc and connects it to its room', async () => {
    await app.until(() => app.view().state.doc.textContent === 'TagReopened text', 'the reopen');
    await app.until(
      () => [...document.querySelectorAll('.pmd-toast')].some((t) => (t.textContent ?? '').includes('co-editing link is unreadable')),
      'the connect',
    );
  }, 30_000);
});

// @vitest-environment jsdom
/**
 * Home-screen Sessions list: a session-store change re-reads the list only
 * while home is showing. A live co-edit session persists (and notifies) every
 * few seconds, and each read pulls every record's full CRDT snapshot out of
 * IndexedDB — so re-reading under a hidden home screen was multi-MB of work
 * thrown away while the user typed. show() re-reads on open instead.
 */

import { describe, it, expect, vi } from 'vitest';

const store = vi.hoisted(() => ({ list: vi.fn(() => Promise.resolve([])) }));
vi.mock('../../src/editor/collab/collab-store.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/editor/collab/collab-store.js')>()),
  listSessionRecords: store.list,
}));
vi.mock('../../src/editor/collab/collab-gate.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/editor/collab/collab-gate.js')>()),
  collabEnabled: () => true,
}));

import { homeScreen } from '../../src/editor/home-screen.js';
import { notifySessionRecordListeners } from '../../src/editor/collab/collab-store.js';

describe('home-screen sessions list', () => {
  it('re-reads the session store on changes only while visible', () => {
    homeScreen.mount(document.body, {
      newDoc: vi.fn(),
      newSpeechDoc: vi.fn(),
      newFlow: vi.fn(),
      open: vi.fn(),
      openRecent: vi.fn(),
      manageQuickCards: vi.fn(),
    });
    expect(store.list).toHaveBeenCalledTimes(1); // the mount render

    notifySessionRecordListeners(); // a persist write while editing
    expect(store.list).toHaveBeenCalledTimes(1);

    homeScreen.show();
    expect(store.list).toHaveBeenCalledTimes(2); // re-read on open

    notifySessionRecordListeners();
    expect(store.list).toHaveBeenCalledTimes(3); // live while showing

    homeScreen.hide();
    notifySessionRecordListeners();
    expect(store.list).toHaveBeenCalledTimes(3);
  });
});

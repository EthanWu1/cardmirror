// @vitest-environment jsdom
/**
 * The tab strip's unsaved dot (three-pane, tabbed workspace) follows the
 * document's clean state: an edit lights it, and a manual Save clears it.
 * The Save used to mark the document clean without repainting the strip,
 * so the dot stayed lit until something else refreshed it.
 *
 * Also pins the fork's default: a saved .cmir autosaves with no toggle.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { bootApp, sampleDoc, type App } from './_harness.js';

const PATH = '/docs/File.cmir';
const AUTO = '/docs/Auto.cmir';
let app: App;

const dots = (): boolean[] =>
  [...document.querySelectorAll<HTMLElement>('.pmd-tab-dirty')].map((d) => !d.hidden);

beforeAll(async () => {
  app = await bootApp({
    settings: { multiDocWorkspace: true, tabbedWorkspace: true },
    open: { path: PATH, doc: sampleDoc('Body text'), docId: 'doc-id-1' },
    autosaveOff: [PATH],
  });
}, 60_000);

describe('tab strip unsaved dot (three-pane, tabbed)', () => {
  it('starts clean', async () => {
    await app.until(() => dots().length === 1, 'the tab strip');
    expect(dots()).toEqual([false]);
  });

  it('an edit lights the dot', async () => {
    app.type(' one');
    await app.until(() => dots()[0] === true, 'the dot to light');
  });

  it('a manual Save clears it', async () => {
    expect(await app.mod.runSaveFlow()).toBe(true);
    await app.settle();
    expect(app.textOnDisk(PATH)).toBe('TagBody text one');
    expect(dots()).toEqual([false]);
  });
});

describe('fork defaults (three-pane)', () => {
  it('an edit to a file not listed in autosaveOff is written a few seconds later', async () => {
    const { cmirBytes } = await import('./_harness.js');
    app.disk.files.set(AUTO, cmirBytes(sampleDoc('Auto text'), 'doc-id-2'));
    const before = app.mod.getActiveView();
    app.mod.openDocumentAtPath(AUTO, 'Auto.cmir');
    await app.until(
      () => app.mod.getActiveView() !== before && app.view().state.doc.textContent === 'TagAuto text',
      'the second file to open',
    );
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    app.type(' edited');
    await vi.advanceTimersByTimeAsync(6000);
    vi.useRealTimers();
    await app.until(() => (app.disk.writes.get(AUTO) ?? 0) === 1, 'the autosave write');
    expect(app.textOnDisk(AUTO)).toBe('TagAuto text edited');
  });

  it('with two different documents open, closing the window asks first', async () => {
    const closes = app.called('closeSelf');
    app.emit('onCloseRequest');
    await app.until(() => app.dialog() !== null, 'the close-all confirm');
    expect(app.dialog()!.textContent).toContain('2 tabs open');
    app.clickDialog('Keep open');
    await app.settle();
    expect(app.called('closeSelf')).toBe(closes);
  });
});

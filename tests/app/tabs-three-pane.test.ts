// @vitest-environment jsdom
/**
 * The tab strip (setting `tabbedWorkspace`) in the three-pane workspace,
 * end to end: whole app on a fake disk (see _harness.ts), steps against
 * one running app.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { bootApp, cmirBytes, sampleDoc, type App } from './_harness.js';

const A = '/docs/Aff.cmir';
const B = '/docs/Neg.cmir';
const C = '/docs/Notes.cmir';
let app: App;

const tabs = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('.pmd-tab-strip .pmd-tab')];
const names = (): string[] => tabs().map((t) => t.querySelector('.pmd-tab-name')!.textContent ?? '');
const tab = (name: string): HTMLElement => {
  const t = tabs().find((el) => el.querySelector('.pmd-tab-name')!.textContent === name);
  if (!t) throw new Error(`no tab "${name}" (have ${names().join(', ')})`);
  return t;
};
const active = (): string =>
  document.querySelector('.pmd-tab-strip .pmd-tab-active .pmd-tab-name')?.textContent ?? '';
const dirty = (name: string): boolean => !tab(name).querySelector<HTMLElement>('.pmd-tab-dirty')!.hidden;
const text = (): string => app.view().state.doc.textContent;
/** Paths in this window's live workspace snapshot (Reopen Last Workspace). */
const workspacePaths = (): string[] => {
  const live = JSON.parse(localStorage.getItem('pmd-live-workspace') ?? '{}') as Record<
    string,
    { docs: Array<{ path: string }> }
  >;
  return Object.values(live).flatMap((e) => e.docs.map((d) => d.path));
};

/** A left click on a tab: press and release in place (no drag). */
function clickTab(name: string): void {
  const t = tab(name);
  t.dispatchEvent(new PointerEvent('pointerdown', { button: 0, clientX: 5, clientY: 5, bubbles: true }));
  window.dispatchEvent(new PointerEvent('pointerup', { button: 0, clientX: 5, clientY: 5, bubbles: true }));
}

async function open(path: string, name: string, body: string): Promise<void> {
  app.disk.files.set(path, cmirBytes(sampleDoc(body)));
  app.mod.openDocumentAtPath(path, name);
  await app.until(() => text() === `Tag${body}`, `${name} to open`);
  await app.settle();
}

beforeAll(async () => {
  app = await bootApp({
    settings: { multiDocWorkspace: true, tabbedWorkspace: true, lastWorkspaceEnabled: true },
    open: { path: A, doc: sampleDoc('Aff text'), docId: 'doc-a' },
  });
}, 60_000);

describe('three-pane tab strip (whole app, fake disk)', () => {
  it('shows one tab for the open document', async () => {
    await app.until(() => tabs().length === 1, 'the tab strip');
    expect(names()).toEqual(['Aff.cmir']);
    expect(document.body.classList.contains('pmd-tabbed')).toBe(true);
  });

  it('Open adds a tab to the same pane without asking for a slot', async () => {
    await open(B, 'Neg.cmir', 'Neg text');
    expect(app.dialog()).toBeNull();
    expect(names()).toEqual(['Aff.cmir', 'Neg.cmir']);
    expect(document.querySelectorAll('.pmd-tab-strip .pmd-tab-seg')).toHaveLength(1);
    expect(active()).toBe('Neg.cmir');
  });

  it('clicking a tab shows that document', async () => {
    clickTab('Aff.cmir');
    await app.settle();
    expect(text()).toBe('TagAff text');
    expect(active()).toBe('Aff.cmir');
  });

  it("an edit lights the tab's unsaved dot and Save clears it", async () => {
    app.type(' edited');
    await app.until(() => dirty('Aff.cmir'), 'the dot to light');
    expect(dirty('Neg.cmir')).toBe(false);
    expect(await app.mod.runSaveFlow()).toBe(true);
    await app.settle();
    expect(app.textOnDisk(A)).toBe('TagAff text edited');
    expect(dirty('Aff.cmir')).toBe(false);
  });

  it('Close others stops at a Cancel and leaves the rest open', async () => {
    await open(C, 'Notes.cmir', 'Notes text');
    // Two dirty background tabs (Neg, then Notes), Aff kept.
    clickTab('Neg.cmir');
    await app.settle();
    app.type(' n');
    clickTab('Aff.cmir');
    await app.settle();
    await app.until(() => dirty('Neg.cmir'), 'Neg to be dirty');
    tab('Aff.cmir').dispatchEvent(new MouseEvent('contextmenu', { clientX: 10, clientY: 10, bubbles: true }));
    const item = [...document.querySelectorAll<HTMLButtonElement>('.pmd-tab-menu-item')].find(
      (b) => b.textContent === 'Close others',
    )!;
    item.click();
    await app.until(() => app.dialog() !== null, 'the save prompt for Neg');
    expect(text()).toBe('TagNeg text n'); // the prompt is about the doc on screen
    app.clickDialog('Cancel');
    await app.settle();
    await app.settle();
    // Cancel kept Neg, and Notes (clean, after it) was not closed either.
    expect(app.dialog()).toBeNull();
    expect(names()).toEqual(['Aff.cmir', 'Neg.cmir', 'Notes.cmir']);
  });

  it('× closes a clean background tab', async () => {
    clickTab('Aff.cmir');
    await app.settle();
    tab('Notes.cmir').querySelector<HTMLButtonElement>('.pmd-tab-close')!.click();
    await app.settle();
    expect(names()).toEqual(['Aff.cmir', 'Neg.cmir']);
    expect(text()).toBe('TagAff text edited');
    // Reopen Last Workspace forgets it too (the pane still holds others,
    // so no layout change republished the snapshot before).
    expect(workspacePaths()).toEqual([A, B]);
  });

  it('Close others in a pane hidden behind an expanded one asks about the right document', async () => {
    const { settings } = await import('../../src/editor/settings.js');
    // Two documents in slot 2 (tabs off, so Open asks which slot), the
    // background one with unsaved changes.
    settings.set('tabbedWorkspace', false);
    const intoSlot2 = async (path: string, name: string, body: string): Promise<void> => {
      app.disk.files.set(path, cmirBytes(sampleDoc(body)));
      app.mod.openDocumentAtPath(path, name);
      await app.until(() => app.dialog() !== null, 'the slot prompt');
      app.clickDialog('Slot 2');
      await app.until(() => text() === `Tag${body}`, `${name} to open`);
      await app.settle();
    };
    await intoSlot2('/docs/Two.cmir', 'Two.cmir', 'Two text');
    app.type(' t');
    await intoSlot2('/docs/Three.cmir', 'Three.cmir', 'Three text');
    settings.set('tabbedWorkspace', true);
    await app.until(() => tabs().length === 4, 'four tabs');
    // Expand slot 1: slot 2 is hidden behind it.
    clickTab('Aff.cmir');
    await app.settle();
    document.querySelector<HTMLButtonElement>('.pmd-pane[data-slot="slot1"] .pmd-pane-chip-expand')!.click();
    await app.settle();
    expect(document.querySelector<HTMLElement>('.pmd-pane[data-slot="slot2"]')!.hidden).toBe(true);

    tab('Three.cmir').dispatchEvent(new MouseEvent('contextmenu', { clientX: 10, clientY: 10, bubbles: true }));
    [...document.querySelectorAll<HTMLButtonElement>('.pmd-tab-menu-item')]
      .find((b) => b.textContent === 'Close others')!
      .click();
    await app.until(() => app.dialog() !== null, 'the save prompt for Two');
    // The prompt is about Two, and Two is the document a Save would write.
    expect(text()).toBe('TagTwo text t');
    app.clickDialog('Cancel');
    await app.settle();
    expect(names()).toEqual(['Aff.cmir', 'Neg.cmir', 'Two.cmir', 'Three.cmir']);
  });

  it('turning the setting off removes the strip, live', async () => {
    const { settings } = await import('../../src/editor/settings.js');
    settings.set('tabbedWorkspace', false);
    await app.settle();
    expect(document.querySelector('.pmd-tab-strip')).toBeNull();
    expect(document.body.classList.contains('pmd-tabbed')).toBe(false);
    settings.set('tabbedWorkspace', true);
    await app.until(() => tabs().length === 4, 'the strip to come back');
  });
});

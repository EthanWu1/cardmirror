// @vitest-environment jsdom
/**
 * The three-pane workspace shares a document with a Flow window's speech
 * pane: the workspace keeps the file and does every save, its pane
 * becomes a view of the document host, and when the other window leaves
 * the document comes back and the pane is an ordinary editor again.
 *
 * Whole app on a fake disk (see _harness.ts) as the workspace; the host
 * service runs in-process; the Flow window's pane is a bare follower (the
 * same RemoteDocView a real window uses).
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { EditorState } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { bootApp, sampleDoc, type App } from './_harness.js';
import { schema } from '../../src/schema/index.js';
import { DocHostService, type ServiceReply, type ServiceRequest } from '../../src/editor/doc-host-service.js';
import { setDocHostLineFactoryForTests, type DocHostLine } from '../../src/editor/doc-host-client.js';
import { RemoteDocView, remoteViewState } from '../../src/editor/remote-doc.js';
import { commentsPlugin } from '../../src/editor/comments-plugin.js';
import { isLinkedView } from '../../src/editor/doc-views.js';
import type { SpeechPaneAnswer } from '../../src/editor/speech-pane-protocol.js';

// The modules imported below load the settings store, which reads its
// stored values once: the three-pane setting must be in place first.
vi.hoisted(() => localStorage.setItem('pmd-settings', JSON.stringify({ multiDocWorkspace: true })));

const PATH = '/docs/File.cmir';
let app: App;

const handlers = new Map<string, (r: ServiceReply) => void>();
const service = new DocHostService(schema, (view, reply) => {
  const copy = JSON.parse(JSON.stringify(reply)) as ServiceReply;
  setTimeout(() => handlers.get(view)?.(copy), 0);
});
let lines = 0;
function openLine(): DocHostLine {
  const view = `line-${++lines}`;
  return {
    view,
    send: (req) => {
      const copy = JSON.parse(JSON.stringify(req)) as ServiceRequest;
      setTimeout(() => service.handle(view, copy), 0);
    },
    onReply: (h) => void handlers.set(view, h),
    close: () => {
      handlers.delete(view);
      setTimeout(() => service.viewGone(view), 0);
    },
  };
}

/** The Flow window's speech pane. Leaves when asked to (as the real pane
 *  does), after what it typed has been answered. */
class Pane {
  state!: EditorState;
  link!: RemoteDocView;
  notes: unknown[] = [];
  gone = false;
  left = false;
  readOnly = false;
  line = openLine();
  constructor(readonly doc: string) {
    this.line.onReply((r) => {
      if (r.t === 'attached') {
        this.readOnly = r.readOnly === true;
        this.state = remoteViewState(schema, r.snapshot, [commentsPlugin]);
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        const self = this;
        this.link = new RemoteDocView({
          id: this.line.view,
          editor: { get state() { return self.state; }, apply: (tr) => { self.state = self.state.apply(tr); } },
          send: (msg) => this.line.send({ t: 'doc', doc, msg }),
          version: r.snapshot.seq,
        });
        this.link.adoptSnapshot(r.snapshot);
      } else if (r.t === 'doc') this.link.receive(r.msg);
      else if (r.t === 'gone') this.gone = true;
      else if (r.t === 'note') {
        this.notes.push(r.note);
        if ((r.note as { t: string }).t === 'release') void this.leave();
      }
    });
    this.line.send({ t: 'attach', doc });
  }
  type(text: string): void {
    this.link.dispatch(this.state.tr.insertText(text, this.state.doc.content.size - 2));
  }
  async leave(): Promise<void> {
    while (this.link.pendingCount > 0) await new Promise((r) => setTimeout(r, 5));
    this.left = true;
    this.line.send({ t: 'detach', doc: this.doc });
    this.line.close();
  }
}

const text = (v: EditorView = app.view()): string => v.state.doc.textContent;
const pause = (): Promise<void> => new Promise((r) => setTimeout(r, 600));
async function share(): Promise<Extract<SpeechPaneAnswer, { kind: 'share' }>> {
  const answer = await app.mod.answerSpeechPaneRequest({ kind: 'share' });
  if (!answer.ok || answer.kind !== 'share') throw new Error(`share refused: ${JSON.stringify(answer)}`);
  return answer;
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
const chips = (): string[] =>
  [...document.querySelectorAll<HTMLElement>('.pmd-pane-chip-name')]
    .filter((e) => !(e.closest('.pmd-pane') as HTMLElement | null)?.hidden)
    .map((e) => e.textContent ?? '')
    .filter(Boolean);

beforeAll(async () => {
  setDocHostLineFactoryForTests(async () => openLine());
  app = await bootApp({
    settings: { multiDocWorkspace: true },
    open: { path: PATH, doc: sampleDoc('Body text'), docId: 'doc-id-1' },
    autosaveOff: [PATH],
  });
}, 60_000);

let pane: Pane;

describe('Speech pane share from the three-pane workspace', { timeout: 30_000 }, () => {
  it('says when no speech doc is marked, and lists what is open', async () => {
    expect(await app.mod.answerSpeechPaneRequest({ kind: 'share' })).toEqual({ ok: false, reason: 'no-speech' });
    const list = await app.mod.answerSpeechPaneRequest({ kind: 'list' });
    expect(list.ok && list.kind === 'list' && list.docs.map((d) => d.name)).toEqual(['File.cmir']);
  });

  it('hands the marked speech doc to the host; the pane follows it', async () => {
    app.mod.runRibbon('markActiveAsSpeech');
    await app.settle();
    app.type(' ONE');
    await pause();
    const answer = await share();
    expect(answer.name).toBe('File.cmir');
    expect(answer.readOnly).toBe(false);
    await app.until(() => service.documentCount === 1, 'the host to receive the document');
    pane = new Pane(answer.linkDoc);
    await app.until(() => pane.state !== undefined, 'the pane to attach');
    expect(pane.state.doc.textContent).toBe(text());
    // The workspace pane is a view of the document now, still named plainly.
    expect(isLinkedView(app.view().state)).toBe(true);
    expect(chips()).toEqual(['File.cmir']);
  });

  it('edits in either window show in both and mark the workspace document unsaved', async () => {
    await app.mod.runSaveFlow();
    expect(await closeAsks()).toBe(false);
    pane.type(' FROM FLOW');
    await app.until(() => text().includes('FROM FLOW'), 'the pane edit to reach the workspace');
    expect(await closeAsks()).toBe(true);
    app.type(' FROM WORKSPACE');
    await app.until(() => pane.state.doc.textContent.includes('FROM WORKSPACE'), 'the workspace edit to reach the pane');
    expect(pane.state.doc.eq(app.view().state.doc)).toBe(true);
  });

  it('the workspace window saves (one disk writer), on its own or when the pane asks', async () => {
    const writes = app.disk.writes.get(PATH) ?? 0;
    pane.line.send({ t: 'note', doc: pane.doc, note: { t: 'please-save' } });
    await app.until(() => app.textOnDisk(PATH).includes('FROM FLOW'), 'the asked-for save to land');
    expect(app.disk.writes.get(PATH)).toBe(writes + 1);
    await app.until(
      () => pane.notes.some((n) => (n as { t: string; dirty?: boolean }).t === 'doc-state' && (n as { dirty: boolean }).dirty === false),
      'the pane to hear it is saved',
    );
  });

  it('the pane asks for a Send Doc copy and the workspace saves it from that document', async () => {
    const before = app.called('saveSendDoc');
    // The bridge call that writes a preset copy beside the source file.
    pane.line.send({ t: 'note', doc: pane.doc, note: { t: 'please-export', what: 'send-doc' } });
    await app.until(() => app.called('saveSendDoc') === before + 1, 'the Send Doc copy to be saved');
    // Anything else (Read doc is the pane's own view setting) does nothing.
    pane.line.send({ t: 'note', doc: pane.doc, note: { t: 'please-export', what: 'read-doc' } });
    await pause();
    expect(app.called('saveSendDoc')).toBe(before + 1);
  });

  it('undo is one history: from the workspace it reverts what the pane typed', async () => {
    await pause();
    pane.type(' UNDOME');
    await app.until(() => text().includes('UNDOME'), 'the pane edit');
    await pause();
    app.mod.runRibbon('undo');
    await app.until(() => !text().includes('UNDOME'), 'the undo here');
    await app.until(() => !pane.state.doc.textContent.includes('UNDOME'), 'the undo in the pane');
  });

  it('when the pane leaves, the document comes back: an ordinary editor with its whole undo history', async () => {
    pane.type(' LAST');
    await app.until(() => text().includes('LAST'), 'the last pane edit');
    await pane.leave();
    await app.until(() => !isLinkedView(app.view().state), 'the document to come back');
    expect(service.documentCount).toBe(0);
    expect(text()).toContain('LAST');
    await pause();
    app.type('!');
    expect(text().endsWith('LAST!')).toBe(true);
    // Undo walks back over the edit made alone, then the pane's.
    app.mod.runRibbon('undo');
    expect(text().endsWith('LAST')).toBe(true);
    app.mod.runRibbon('undo');
    expect(text()).not.toContain('LAST');
    app.mod.runRibbon('redo');
    expect(text()).toContain('LAST');
  });

  it('closing the document in the workspace asks the pane to leave first, then prompts with its edits', async () => {
    const answer = await share();
    pane = new Pane(answer.linkDoc);
    await app.until(() => pane.state !== undefined, 'the pane to attach');
    pane.type(' BEFORE CLOSE');
    await app.until(() => text().includes('BEFORE CLOSE'), 'the edit');
    const v = app.view();
    v.dom.closest('.pmd-pane')!.querySelector<HTMLElement>('.pmd-pane-chip-close')!.click();
    await app.until(() => app.dialog() !== null, 'the unsaved-changes prompt');
    expect(pane.left).toBe(true);
    expect(service.documentCount).toBe(0);
    expect(isLinkedView(v.state)).toBe(false);
    expect(text(v)).toContain('BEFORE CLOSE');
    app.clickDialog('Cancel');
    await app.settle();
  });

  it('a document split inside the workspace shares as one document', async () => {
    app.mod.runRibbon('newWindow');
    await app.until(() => app.dialog() !== null, 'the which-pane prompt');
    const v1 = app.view();
    app.pickSlot(2);
    await app.until(() => app.mod.getActiveView() !== v1, 'the new view');
    const v2 = app.view();
    expect(chips()).toEqual(['File.cmir:1', 'File.cmir:2']);
    const answer = await share();
    pane = new Pane(answer.linkDoc);
    await app.until(() => pane.state !== undefined, 'the pane to attach');
    pane.type(' THREE WAYS');
    await app.until(() => text(v1).includes('THREE WAYS') && text(v2).includes('THREE WAYS'), 'both panes to follow');
    v2.dispatch(v2.state.tr.insertText(' V2', v2.state.doc.content.size - 2));
    await app.until(() => pane.state.doc.textContent.includes('V2') && text(v1).includes('V2'), 'the second pane edit everywhere');
    // Closing one of the two panes keeps the share.
    v2.dom.closest('.pmd-pane')!.querySelector<HTMLElement>('.pmd-pane-chip-close')!.click();
    await app.settle();
    expect(app.dialog()).toBeNull();
    expect(chips()).toEqual(['File.cmir']);
    v1.dispatch(v1.state.tr.insertText(' V1', v1.state.doc.content.size - 2));
    await app.until(() => pane.state.doc.textContent.includes('V1'), 'the remaining pane still shared');
    await pane.leave();
    await app.until(() => !isLinkedView(v1.state), 'the document to come back');
    expect(text(v1)).toContain('V1');
    expect(await app.mod.runSaveFlow()).toBe(true);
    expect(app.textOnDisk(PATH)).toContain('THREE WAYS');
  });

  it('the pane window going away (crash, reload) hands the document back too', async () => {
    const answer = await share();
    pane = new Pane(answer.linkDoc);
    await app.until(() => pane.state !== undefined, 'the pane to attach');
    pane.type(' CRASH');
    await app.until(() => text().includes('CRASH'), 'the edit');
    pane.line.close(); // no detach: the port just closes
    await app.until(() => !isLinkedView(app.view().state), 'the document to come back');
    expect(text()).toContain('CRASH');
  });

  it('a pane toggled off and straight back on gets a fresh share, not the one going home', async () => {
    const first = await share();
    pane = new Pane(first.linkDoc);
    await app.until(() => pane.state !== undefined, 'the pane to attach');
    // Leave and ask again at once: the hand-back is under way.
    const leaving = pane.leave();
    const again = share();
    await leaving;
    const answer = await again;
    expect(answer.linkDoc).toBe(first.linkDoc);
    pane = new Pane(answer.linkDoc);
    await app.until(() => pane.state !== undefined || pane.gone, 'the pane to attach');
    expect(pane.gone).toBe(false);
    pane.type(' AGAIN');
    await app.until(() => text().includes('AGAIN'), 'the edit after the re-share');
    await pane.leave();
    await app.until(() => !isLinkedView(app.view().state), 'the document to come back');
  });
});

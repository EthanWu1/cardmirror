/**
 * Workspace share — the three-pane workspace's side of a document that
 * another window (a Flow window's speech pane) shows too.
 *
 * Single-pane New Window moves a document into the document host for
 * good (remote-window.ts). The workspace works differently, because it
 * must stay the one window that does the document's file work: its
 * pane(s) keep the document, and the host holds a copy only while the
 * other window shows it.
 *
 *   - `WorkspaceShare.start`: pack the document (content, threads,
 *     cursor, undo history, locks) from the document's in-page
 *     `LinkedViews` and hand it to the host. The LinkedViews switches to
 *     following the host (doc-views.ts `goUpstream`) in the same
 *     synchronous step, so no edit falls between. The workspace's panes
 *     keep working as views of the LinkedViews; every change, from here
 *     or from the other window, lands in `links.state` — which is what
 *     the workspace saves, journals and autosaves.
 *   - `handBack`: take the document back (`reclaim`): its state and undo
 *     history as the host has them, plus this window's own edits still
 *     on their way there. `links` is a plain in-page document again.
 *     Runs by itself when the last other view leaves; the workspace
 *     calls it (asking the other views to leave first) before it closes
 *     the document or replaces it from disk.
 *
 * `ReadOnlyFeed` is the co-editing fallback: a document in a live
 * session cannot move (the session's binding owns it), so the workspace
 * hands the host a read-only COPY and feeds it what the session does.
 */

import { EditorState, Selection, type Plugin, type Transaction } from 'prosemirror-state';
import type { Schema } from 'prosemirror-model';
import { Step } from 'prosemirror-transform';
import { getCommentsState, loadThreads } from './comments-plugin.js';
import { queuedThreadAdds } from './comment-clipboard.js';
import { coordinatorKey, leaseRecords } from './ai/edit-coordinator.js';
import { restoreHistory, serializeHistory } from './history-plugin.js';
import type { LinkedViews } from './doc-views.js';
import { RemoteDocView, remoteViewGuardPlugin } from './remote-doc.js';
import { openDocHostLine, type DocHostLine } from './doc-host-client.js';
import type { DocHandoff, ServiceReply } from './doc-host-service.js';
import type { SpeechPaneAsk } from './speech-pane-protocol.js';

/** Notes between the workspace (owner) and the windows following a
 *  shared document. Relayed by the host as is. */
export type ShareNote =
  /** Owner → followers: the document's name and unsaved state. */
  | { t: 'doc-state'; name: string; dirty: boolean }
  /** Owner → followers: please stop following (the owner is closing the
   *  document, or replacing it from disk — then `rejoin`). */
  | { t: 'release'; rejoin?: boolean }
  /** Follower → owner: save the document. */
  | { t: 'please-save' }
  /** Follower → owner: save a Send Doc copy of it (the owner's Save Send
   *  Doc, run on this document). */
  | { t: 'please-export'; what: 'send-doc' };

/** What a follower's note asks of the owner; null for other notes and
 *  anything malformed (notes cross windows). */
export function shareNoteAsk(note: unknown): SpeechPaneAsk | null {
  const n = note as { t?: unknown; what?: unknown } | null;
  if (!n || typeof n !== 'object') return null;
  if (n.t === 'please-save') return 'save';
  if (n.t === 'please-export' && n.what === 'send-doc') return 'send-doc';
  return null;
}

/** How long the owner waits for followers to leave before taking the
 *  document back anyway, and for the host to answer. Well over a
 *  follower's own wait for its edits to settle (1.5 s) plus its leave. */
const RELEASE_WAIT_MS = 4000;
const RECLAIM_WAIT_MS = 4000;
/** After the last follower leaves, how long a new one may join before
 *  the document is taken back. */
const IDLE_GRACE_MS = 1500;
/** A share nobody joined is taken back after this long. */
const JOIN_WAIT_MS = 15_000;

export interface WorkspaceShareDeps {
  schema: Schema;
  /** The document's in-page views (one pane or several). */
  links: LinkedViews;
  /** A view's plugin list without history (the follower host state's;
   *  the guard is added here). */
  followerPlugins(): Plugin[];
  /** The full plugin set, history included. */
  hostPlugins(): Plugin[];
  /** Undo / redo availability changed. */
  onHistory?(): void;
  /** How many other windows follow the document changed. */
  onFollowers?(count: number): void;
  onNote?(note: ShareNote): void;
  /** The document is an in-page document again (`links` holds it with
   *  its full plugin set). `historyKept` is false when the undo history
   *  could not come back. `warning`: what may be missing, for the user. */
  onReturned(historyKept: boolean, warning?: string): void;
}

export class WorkspaceShare {
  private link!: RemoteDocView;
  private views: string[] = [];
  private seenFollower = false;
  private finished = false;
  private returning: Promise<void> | null = null;
  private joinTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private viewWaiters: Array<() => void> = [];
  private reclaimWaiter: ((reply: Extract<ServiceReply, { t: 'reclaimed' }> | null) => void) | null = null;

  private constructor(
    readonly doc: string,
    private readonly line: DocHostLine,
    private readonly deps: WorkspaceShareDeps,
  ) {}

  /** Other windows following the document right now. */
  get followers(): number {
    return Math.max(0, this.views.filter((v) => v !== this.line.view).length);
  }

  /** Whether the document still lives in the host. */
  get active(): boolean {
    return !this.finished;
  }

  /** The document is on its way home (or home already): a new share has
   *  to wait for `handBack()` and start afresh. */
  get ending(): boolean {
    return this.finished || this.returning !== null;
  }

  /** Hand the document to the host. Null when no line could be opened or
   *  the undo history could not be packed (nothing changed). */
  static async start(doc: string, deps: WorkspaceShareDeps): Promise<WorkspaceShare | null> {
    const line = await openDocHostLine();
    return line ? WorkspaceShare.startOn(line, doc, deps) : null;
  }

  /** `start` on a line already open: synchronous, so the caller can set
   *  up `deps.links` and hand it over with nothing in between. */
  static startOn(line: DocHostLine, doc: string, deps: WorkspaceShareDeps): WorkspaceShare | null {
    // From here to the switch nothing awaits.
    const state = deps.links.state;
    const history = serializeHistory(state);
    if (!history) {
      line.close();
      return null;
    }
    const share = new WorkspaceShare(doc, line, deps);
    line.onReply((reply) => share.onReply(reply));
    line.send({
      t: 'create',
      doc,
      handoff: {
        doc: state.doc.toJSON(),
        threads: Array.from(getCommentsState(state).threads.values()),
        selection: state.selection.toJSON(),
        locks: leaseRecords(state),
        history,
      },
    });
    line.send({ t: 'attach', doc });
    deps.links.goUpstream([remoteViewGuardPlugin, ...deps.followerPlugins()], (editor) => {
      share.link = new RemoteDocView({
        id: line.view,
        editor,
        send: (msg) => line.send({ t: 'doc', doc, msg }),
        version: 0,
        pastedThreads: queuedThreadAdds,
        onHistory: () => deps.onHistory?.(),
      });
      return share.link;
    });
    share.joinTimer = setTimeout(() => {
      if (!share.seenFollower) void share.handBack();
    }, JOIN_WAIT_MS);
    return share;
  }

  private onReply(reply: ServiceReply): void {
    if (this.finished || reply.doc !== this.doc) return;
    try {
      if (reply.t === 'attached') {
        this.link.adoptSnapshot({ locks: reply.snapshot.locks, undoDepth: reply.snapshot.undoDepth, redoDepth: reply.snapshot.redoDepth });
      } else if (reply.t === 'doc') {
        this.link.receive(reply.msg);
      } else if (reply.t === 'views') {
        this.views = reply.views;
        for (const w of this.viewWaiters.splice(0)) w();
        const n = this.followers;
        if (n > 0) this.seenFollower = true;
        this.deps.onFollowers?.(n);
        // The last other window left: the document comes home, after a
        // moment in case it is back at once (the pane toggled off and on).
        if (this.idleTimer) clearTimeout(this.idleTimer);
        this.idleTimer = null;
        if (n === 0 && this.seenFollower) {
          this.idleTimer = setTimeout(() => {
            this.idleTimer = null;
            if (this.followers === 0) void this.handBack();
          }, IDLE_GRACE_MS);
        }
      } else if (reply.t === 'note') {
        this.deps.onNote?.(reply.note as ShareNote);
      } else if (reply.t === 'reclaimed') {
        this.reclaimWaiter?.(reply);
      } else if (reply.t === 'missing') {
        this.reclaimWaiter?.(null);
      }
    } catch (err) {
      // This window's copy could not take what the host sent. It keeps
      // what it has and stops sharing (the other window is told).
      console.error('[cardmirror] workspace share: lost step with the document', err);
      void this.handBack();
    }
  }

  /** Tell the windows following the document something. */
  note(note: ShareNote): void {
    if (!this.finished) this.line.send({ t: 'note', doc: this.doc, note });
  }

  /** Take the document back. With `askFollowers`, other windows are first
   *  asked to leave (and given a moment to send what they typed). Safe to
   *  call more than once; resolves when the document is home. */
  handBack(opts: { askFollowers?: boolean; rejoin?: boolean } = {}): Promise<void> {
    if (this.finished) return Promise.resolve();
    this.returning ??= this.runHandBack(opts);
    return this.returning;
  }

  private async runHandBack(opts: { askFollowers?: boolean; rejoin?: boolean }): Promise<void> {
    if (this.joinTimer) clearTimeout(this.joinTimer);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (opts.askFollowers && this.followers > 0) {
      this.note({ t: 'release', ...(opts.rejoin ? { rejoin: true } : {}) });
      const deadline = Date.now() + RELEASE_WAIT_MS;
      while (this.followers > 0 && Date.now() < deadline) {
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, Math.max(0, deadline - Date.now()));
          this.viewWaiters.push(() => {
            clearTimeout(t);
            resolve();
          });
        });
      }
    }
    // Everything this window typed should have reached the host; what has
    // not is carried over below either way.
    const reply = await new Promise<Extract<ServiceReply, { t: 'reclaimed' }> | null>((resolve) => {
      const t = setTimeout(() => resolve(null), RECLAIM_WAIT_MS);
      this.reclaimWaiter = (r) => {
        clearTimeout(t);
        resolve(r);
      };
      try {
        this.line.send({ t: 'reclaim', doc: this.doc });
      } catch {
        resolve(null);
      }
    });
    this.reclaimWaiter = null;
    this.finished = true;
    this.line.close();
    const links = this.deps.links;
    const showing = links.state;
    let back: EditorState | null = null;
    let historyKept = true;
    let warning: string | undefined;
    if (reply) {
      // The host's copy has everything either window typed. In step with
      // it, this window's unsent edits go on top exactly; out of step
      // (this window missed a commit), they go on where they still fit.
      const exact = reply.seq === this.link.appliedVersion;
      const pending = this.link.pendingSteps();
      const rebuilt = rebuild(this.deps, reply.handoff, pending);
      if (rebuilt) {
        back = rebuilt.state;
        historyKept = rebuilt.historyKept;
        if (rebuilt.dropped > 0) warning = 'some of the last edits made here could not be kept.';
        else if (!exact && pending.length > 0) warning = 'check the last edits made here; they were re-applied after a sync problem.';
        if (!exact) console.warn('[cardmirror] workspace share: came back out of step; took the host\'s copy');
      }
    }
    if (!back) {
      // No answer from the host: keep exactly what the panes show.
      back = showing.reconfigure({ plugins: this.deps.hostPlugins() });
      historyKept = false;
      if (this.seenFollower) warning = 'edits from the other window that had not arrived yet may be missing.';
    }
    try {
      back = back.apply(
        back.tr.setSelection(Selection.fromJSON(back.doc, showing.selection.toJSON())).setMeta('addToHistory', false),
      );
    } catch {
      /* keep the host's cursor */
    }
    links.comeBack(back);
    for (const w of this.viewWaiters.splice(0)) w();
    this.deps.onReturned(historyKept, warning);
  }
}

/** The document as the host handed it back, with this window's own
 *  still-pending steps on top (those that no longer fit are counted as
 *  `dropped`). Null when the host's copy cannot be read. */
function rebuild(
  deps: WorkspaceShareDeps,
  handoff: DocHandoff,
  pending: Step[],
): { state: EditorState; historyKept: boolean; dropped: number } | null {
  try {
    let state = EditorState.create({ doc: deps.schema.nodeFromJSON(handoff.doc), plugins: deps.hostPlugins() });
    if (handoff.threads.length > 0) state = state.apply(loadThreads(state, handoff.threads));
    for (const lease of handoff.locks ?? []) {
      state = state.apply(state.tr.setMeta(coordinatorKey, { t: 'register', lease }).setMeta('addToHistory', false));
    }
    const restored = handoff.history ? restoreHistory(state, handoff.history) : null;
    if (restored) state = restored;
    let dropped = 0;
    if (pending.length > 0) {
      const tr = state.tr;
      for (const step of pending) if (tr.maybeStep(step).failed) dropped++;
      state = state.apply(tr);
    }
    return { state, historyKept: restored !== null, dropped };
  } catch (err) {
    console.warn('[cardmirror] workspace share: could not rebuild the document', err);
    return null;
  }
}

/** The co-editing fallback: a read-only copy of the document in the host,
 *  fed with every change the workspace's editor makes or receives. */
export class ReadOnlyFeed {
  private link!: RemoteDocView;
  private shadow: EditorState;
  private views: string[] = [];
  private seenFollower = false;
  private finished = false;
  private joinTimer: ReturnType<typeof setTimeout> | null = null;

  private constructor(
    readonly doc: string,
    private readonly line: DocHostLine,
    state: EditorState,
    private readonly onEnd: () => void,
    private readonly onNote?: (note: ShareNote) => void,
  ) {
    this.shadow = EditorState.create({ doc: state.doc, plugins: [remoteViewGuardPlugin] });
  }

  get active(): boolean {
    return !this.finished;
  }

  get followers(): number {
    return this.views.filter((v) => v !== this.line.view).length;
  }

  static async start(
    doc: string,
    state: EditorState,
    onEnd: () => void,
    onNote?: (note: ShareNote) => void,
  ): Promise<ReadOnlyFeed | null> {
    const line = await openDocHostLine();
    if (!line) return null;
    const feed = new ReadOnlyFeed(doc, line, state, onEnd, onNote);
    line.onReply((reply) => {
      if (feed.finished || reply.doc !== doc) return;
      if (reply.t === 'doc') feed.link.receive(reply.msg);
      else if (reply.t === 'note') feed.onNote?.(reply.note as ShareNote);
      else if (reply.t === 'views') {
        feed.views = reply.views;
        if (feed.followers > 0) feed.seenFollower = true;
        else if (feed.seenFollower) feed.end();
      }
    });
    line.send({
      t: 'create',
      doc,
      handoff: { doc: state.doc.toJSON(), threads: [], selection: state.selection.toJSON(), history: null, readOnly: true },
    });
    line.send({ t: 'attach', doc });
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = feed;
    feed.link = new RemoteDocView({
      id: line.view,
      editor: {
        get state() {
          return self.shadow;
        },
        apply: (tr) => {
          self.shadow = self.shadow.apply(tr);
        },
      },
      send: (msg) => line.send({ t: 'doc', doc, msg }),
      version: 0,
    });
    feed.joinTimer = setTimeout(() => {
      if (!feed.seenFollower) feed.end();
    }, JOIN_WAIT_MS);
    return feed;
  }

  note(note: ShareNote): void {
    if (!this.finished) this.line.send({ t: 'note', doc: this.doc, note });
  }

  /** The workspace's editor applied `tr`; `doc` is its document after. */
  feed(tr: Transaction, doc: EditorState['doc']): void {
    if (this.finished || !tr.docChanged) return;
    const next = this.shadow.tr;
    let ok = true;
    for (const step of tr.steps) {
      if (next.maybeStep(step).failed) {
        ok = false;
        break;
      }
    }
    if (!ok || !next.doc.eq(doc)) {
      // Out of step (should not happen): send the whole document instead.
      const whole = this.shadow.tr.replaceWith(0, this.shadow.doc.content.size, doc.content);
      this.link.dispatch(whole);
      return;
    }
    this.link.dispatch(next);
  }

  /** Stop: the followers are told the document is gone. */
  end(): void {
    if (this.finished) return;
    this.finished = true;
    if (this.joinTimer) clearTimeout(this.joinTimer);
    try {
      this.line.send({ t: 'reclaim', doc: this.doc });
    } catch {
      /* the line is gone */
    }
    // Let the reclaim go out before the port closes.
    setTimeout(() => this.line.close(), 50);
    this.onEnd();
  }
}

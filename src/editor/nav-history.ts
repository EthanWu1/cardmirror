/**
 * Back / forward navigation history — browser-style, for a round.
 *
 * Every BIG jump records where the caret was before it: a nav-pane click,
 * Go to Card, a pinned card, find / search results, Next / Previous
 * heading, a click far away, or a switch to another document (tab, pane,
 * speech-doc toggle). Go Back returns there; Go Forward undoes the Back.
 * Like a browser, a new jump after going back drops the forward list.
 *
 * What counts as big (`isBigJump`): the caret lands two or more top-level
 * blocks away, or far enough through one long block. Typing, arrowing,
 * and extending a selection never record. A transaction can force a
 * record (`markNavJump`) or suppress one (`skipNavHistory`).
 *
 * Entries hold the view plus a {@link DocRef} (heading id + offset), so a
 * location stays right after edits — including a co-editor's — and an
 * entry whose document was closed is skipped.
 *
 * The window wires two hooks with {@link installNavHistory}: how to read
 * the focused view, and how to bring a view's document on screen (the
 * three-pane shell raises the tab / focuses the slot).
 */
import type { Node as PMNode } from 'prosemirror-model';
import {
  AllSelection,
  Plugin,
  PluginKey,
  Selection,
  TextSelection,
  type EditorState,
  type Transaction,
} from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { docRefAlive, makeDocRef, resolveDocRef, type DocRef } from './doc-anchor.js';
import { preciseScrollIntoView } from './precise-scroll.js';

export interface NavEntry {
  view: EditorView;
  ref: DocRef;
}

/** Most entries kept each way. */
export const NAV_HISTORY_LIMIT = 50;

/** Within one top-level block, a jump this many positions long counts. */
const BIG_JUMP_CHARS = 1500;

/** Pure: whether moving the caret from `from` to `to` in `doc` is a jump
 *  worth remembering. */
export function isBigJump(doc: PMNode, from: number, to: number): boolean {
  if (from === to) return false;
  const size = doc.content.size;
  const a = Math.max(0, Math.min(from, size));
  const b = Math.max(0, Math.min(to, size));
  let ia: number;
  let ib: number;
  try {
    ia = doc.resolve(a).index(0);
    ib = doc.resolve(b).index(0);
  } catch {
    return false;
  }
  if (Math.abs(ia - ib) >= 2) return true;
  return Math.abs(a - b) >= BIG_JUMP_CHARS;
}

/** Two entries name the same place when they're in the same view and the
 *  same top-level block — recording both would make Back a no-op step. */
function samePlace(a: NavEntry, b: NavEntry): boolean {
  if (a.view !== b.view) return false;
  const doc = a.view.state.doc;
  try {
    const pa = resolveDocRef(a.ref, doc);
    const pb = resolveDocRef(b.ref, doc);
    return !isBigJump(doc, pa, pb);
  } catch {
    return false;
  }
}

function entryAlive(e: NavEntry): boolean {
  if (e.view.isDestroyed) return false;
  return docRefAlive(e.ref, e.view.state.doc);
}

/** The history stacks. One per window (module singleton below); a class so
 *  tests get a fresh one. */
export class NavHistory {
  back: NavEntry[] = [];
  forward: NavEntry[] = [];
  private listeners = new Set<() => void>();

  /** Remember `entry` as the place a new jump left. Clears forward. */
  record(entry: NavEntry): void {
    // Drop entries of closed documents so they don't hold views in memory.
    this.back = this.back.filter((e) => !e.view.isDestroyed);
    this.forward = this.forward.filter((e) => !e.view.isDestroyed);
    const top = this.back[this.back.length - 1];
    if (top && samePlace(top, entry)) {
      this.back[this.back.length - 1] = entry;
    } else {
      this.back.push(entry);
      if (this.back.length > NAV_HISTORY_LIMIT) this.back.shift();
    }
    this.forward = [];
    this.fire();
  }

  /** Pop the newest live entry from `from`, pushing `current` (if any) onto
   *  `to`. Dead entries (closed doc, deleted card) are dropped on the way.
   *  An entry at the current place is skipped too. */
  private step(from: NavEntry[], to: NavEntry[], current: NavEntry | null): NavEntry | null {
    while (from.length > 0) {
      const e = from.pop()!;
      if (!entryAlive(e)) continue;
      if (current && samePlace(e, current)) continue;
      if (current) {
        to.push(current);
        if (to.length > NAV_HISTORY_LIMIT) to.shift();
      }
      this.fire();
      return e;
    }
    this.fire();
    return null;
  }

  goBack(current: NavEntry | null): NavEntry | null {
    return this.step(this.back, this.forward, current);
  }

  goForward(current: NavEntry | null): NavEntry | null {
    return this.step(this.forward, this.back, current);
  }

  canGoBack(): boolean {
    return this.back.some(entryAlive);
  }

  canGoForward(): boolean {
    return this.forward.some(entryAlive);
  }

  clear(): void {
    this.back = [];
    this.forward = [];
    this.fire();
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private fire(): void {
    for (const fn of this.listeners) {
      try {
        fn();
      } catch (err) {
        console.error('nav-history listener error', err);
      }
    }
  }
}

export const navHistory = new NavHistory();

// ── Window hooks ──────────────────────────────────────────────────────

interface NavHistoryHooks {
  /** The focused document's view, or null (home screen, a Flow). */
  getActiveView(): EditorView | null;
}

let hooks: NavHistoryHooks = { getActiveView: () => null };
/** Bring `view`'s document on screen and focus it. True when it is now the
 *  focused view. Installed by the three-pane shell; single-doc only ever
 *  has the one view. */
let revealer: (view: EditorView) => boolean = (view) => hooks.getActiveView() === view;

export function installNavHistory(h: NavHistoryHooks): void {
  hooks = h;
}

export function setNavRevealer(fn: ((view: EditorView) => boolean) | null): void {
  revealer = fn ?? ((view) => hooks.getActiveView() === view);
}

/** The focused document's view, through the installed hook. */
export function activeNavView(): EditorView | null {
  const v = hooks.getActiveView();
  return v && !v.isDestroyed ? v : null;
}

/** Bring `view` on screen and focus it, through the installed revealer
 *  (shared by Go to Card, pinned cards and the speech toggle). */
export function revealView(view: EditorView): boolean {
  if (view.isDestroyed) return false;
  return revealer(view);
}

/** Set while history itself is moving the caret / switching documents, so
 *  those moves don't record new entries. */
let navigating = 0;

/** Where the last step (Next / Previous heading) landed. A step taken from
 *  there continues the same run and records nothing, so Back after
 *  pressing Next Tag ten times returns to where the run started — not one
 *  card up. Any other recorded jump ends the run. */
let lastStepLanding: NavEntry | null = null;

function entryFor(view: EditorView, pos?: number): NavEntry {
  return { view, ref: makeDocRef(view.state.doc, pos ?? view.state.selection.head) };
}

/** The focused view switched from `prev` to `next` (tab, pane, speech
 *  toggle). Records where `prev` was, as a cross-document jump. Called by
 *  the window's `setActiveView`. */
export function noteViewSwitch(prev: EditorView | null, next: EditorView | null): void {
  if (navigating > 0) return;
  if (!prev || prev === next || prev.isDestroyed) return;
  lastStepLanding = null;
  navHistory.record(entryFor(prev));
  switchedInto = next;
  switchedAt = Date.now();
}

/** The view a document switch just focused, and when: the click that did
 *  it lands as a far caret jump in that view, which must not record. */
let switchedInto: EditorView | null = null;
let switchedAt = 0;
const SWITCH_CLICK_MS = 600;

// ── The plugin that spots jumps ───────────────────────────────────────

interface JumpState {
  /** Bumped on every recorded jump; the view consumes each once. */
  seq: number;
  /** Where the caret was before the latest jump, in the current doc. */
  from: number | null;
  /** The latest jump was a step (Next / Previous heading). */
  step: boolean;
  /** The latest jump was marked (forced or a step), not just far. */
  forced: boolean;
}

interface NavMeta {
  force?: boolean;
  skip?: boolean;
  step?: boolean;
}

export const navHistoryKey = new PluginKey<JumpState>('navHistory');

/** Force `tr` to record a history entry (nav-pane click, Go to Card, a
 *  pinned card) even when the jump is short. */
export function markNavJump(tr: Transaction): Transaction {
  return tr.setMeta(navHistoryKey, { force: true } satisfies NavMeta);
}

/** Mark `tr` as one step of a Next / Previous heading run (see
 *  `lastStepLanding`): recorded whatever its length, once per run. */
export function markNavStep(tr: Transaction): Transaction {
  return tr.setMeta(navHistoryKey, { step: true } satisfies NavMeta);
}

/** Keep `tr` out of the history (history's own moves). */
export function skipNavHistory(tr: Transaction): Transaction {
  return tr.setMeta(navHistoryKey, { skip: true } satisfies NavMeta);
}

/** Pure: the jump `tr` makes, if it is one to remember — the old caret
 *  position, else null. */
export function jumpOrigin(tr: Transaction, oldState: EditorState): number | null {
  const meta = tr.getMeta(navHistoryKey) as NavMeta | undefined;
  if (meta?.skip) return null;
  if (!tr.selectionSet) return null;
  const before = oldState.selection;
  const after = tr.selection;
  if (meta?.force || meta?.step) return before.head;
  // Content changes move the caret as a side effect (typing, paste, undo,
  // a co-editor's edit): not navigation.
  if (tr.docChanged) return null;
  if (after instanceof AllSelection) return null;
  // Extending a selection (shift-click, drag) keeps its anchor.
  if (!after.empty && after.anchor === before.anchor) return null;
  return isBigJump(oldState.doc, before.head, after.head) ? before.head : null;
}

/** Record a jump in `view` that left `from`. Steps chain (see
 *  `lastStepLanding`). */
function recordJump(view: EditorView, from: number, step: boolean): void {
  const origin = entryFor(view, from);
  const continuesRun = step && lastStepLanding !== null && samePlace(lastStepLanding, origin);
  if (!continuesRun) navHistory.record(origin);
  lastStepLanding = step ? entryFor(view) : null;
}

export function navHistoryPlugin(): Plugin<JumpState> {
  return new Plugin<JumpState>({
    key: navHistoryKey,
    state: {
      init: () => ({ seq: 0, from: null, step: false, forced: false }),
      apply(tr, value, oldState) {
        const origin = jumpOrigin(tr, oldState);
        if (origin !== null) {
          const meta = tr.getMeta(navHistoryKey) as NavMeta | undefined;
          return { seq: value.seq + 1, from: origin, step: meta?.step === true, forced: meta?.force === true || meta?.step === true };
        }
        // Keep a pending origin valid through later transactions of the
        // same update (an appended normalization).
        if (value.from !== null && tr.docChanged) {
          return { ...value, from: tr.mapping.map(value.from, -1) };
        }
        return value;
      },
    },
    view(view) {
      let seen = navHistoryKey.getState(view.state)?.seq ?? 0;
      return {
        update(v) {
          const st = navHistoryKey.getState(v.state);
          if (!st || st.seq === seen) return;
          seen = st.seq;
          if (navigating > 0 || st.from === null) return;
          // The click that focused this pane is part of the document switch
          // already recorded (noteViewSwitch); its jump from the pane's old
          // caret is not a place the user was.
          const switched = switchedInto === v && Date.now() - switchedAt < SWITCH_CLICK_MS;
          if (switchedInto === v) switchedInto = null;
          if (switched && !st.forced) return;
          recordJump(v, st.from, st.step);
        },
      };
    },
  });
}

// ── Going back / forward ──────────────────────────────────────────────

/** Scroll the block holding `pos` into the middle of the pane. */
function scrollPosIntoView(view: EditorView, pos: number): void {
  let el: Node | null = null;
  try {
    el = view.domAtPos(pos).node;
  } catch {
    return;
  }
  while (el && el.nodeType !== 1) el = el.parentNode;
  if (el instanceof HTMLElement && view.dom.contains(el)) preciseScrollIntoView(view, el, 'center');
}

/** Put the caret at `entry` (switching documents if needed), without
 *  recording. True when it landed. */
export function goToEntry(entry: NavEntry): boolean {
  navigating++;
  lastStepLanding = null;
  try {
    const { view } = entry;
    if (view.isDestroyed) return false;
    if (hooks.getActiveView() !== view && !revealer(view)) return false;
    const doc = view.state.doc;
    const pos = resolveDocRef(entry.ref, doc);
    let sel: Selection;
    try {
      sel = TextSelection.near(doc.resolve(pos));
    } catch {
      sel = Selection.atStart(doc);
    }
    view.dispatch(skipNavHistory(view.state.tr.setSelection(sel)));
    view.focus();
    scrollPosIntoView(view, sel.head);
    return true;
  } finally {
    navigating--;
  }
}

function currentEntry(): NavEntry | null {
  const view = hooks.getActiveView();
  return view && !view.isDestroyed ? entryFor(view) : null;
}

/** Go Back. False when there is nowhere to go. */
export function navigateBack(): boolean {
  return navigate(1);
}

/** Go Forward. False when there is nowhere to go. */
export function navigateForward(): boolean {
  return navigate(-1);
}

function navigate(dir: 1 | -1): boolean {
  // Taken once: a failed reveal may already have switched tabs, and the
  // tab it showed is not where the user was.
  const current = currentEntry();
  let pushed = false;
  for (;;) {
    const e = dir === 1 ? navHistory.goBack(pushed ? null : current) : navHistory.goForward(pushed ? null : current);
    if (!e) return false;
    if (current) pushed = true;
    if (goToEntry(e)) return true;
  }
}

/** Run `fn` (a cross-document move made by a navigation feature — Go to
 *  Card in another doc, a pinned card) recording ONE entry for where the
 *  caret was, instead of a view-switch entry plus a jump entry. */
export function withRecordedJump(fn: () => boolean): boolean {
  const from = currentEntry();
  let landed = false;
  navigating++;
  try {
    landed = fn();
  } finally {
    navigating--;
  }
  if (!landed) return false;
  lastStepLanding = null;
  if (from) navHistory.record(from);
  return true;
}

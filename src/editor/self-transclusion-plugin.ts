/**
 * Live view CONTENT plugin — keeps each `self_ref`'s children equal to its
 * projected source, and enforces read-only.
 *
 * A live view now holds its mirrored section as REAL, id-less child content (so
 * native selection just works — no atom boundary). Those children are DERIVED,
 * not authored:
 *  - RE-DERIVE (appendTransaction + an initial pass on mount): whenever the
 *    source changes, replace a view's children with the projected source
 *    (`makeProjectionResolver`, ids blanked). Idempotent — a view whose children
 *    already match is skipped — `addToHistory:false`, and tagged so the read-only
 *    filter lets it through. The children are held OUT of collab sync (a
 *    loro-prosemirror patch makes `self_ref` sync childless), so every peer runs
 *    this LOCALLY against the shared source: the projection is never a CRDT value,
 *    so there is no concurrent-re-projection conflict to reconcile. A transaction
 *    whose steps miss every view and source section (`viewReads`) skips it.
 *  - READ-ONLY (filterTransaction): reject a transaction whose edits ALL land
 *    INSIDE views (typing into one, a single find/replace match inside one)
 *    — except the re-derive. A transaction that ALSO edits outside a view
 *    (a bulk operation: condense, repair paragraph integrity, replace-all, a
 *    formatting sweep whose scope spans a view) is let through: the
 *    re-derive that follows restores every view from its source in the same
 *    dispatch, so the in-view steps can do no harm, while the rest of the
 *    document gets the operation. Rejecting those whole used to make every
 *    bulk operation a silent no-op in any document holding a view (design
 *    call 2026-09-09). The view is still selectable-across, deletable, and
 *    movable as a whole unit.
 */

import { Plugin, PluginKey } from 'prosemirror-state';
import type { Transaction, EditorState } from 'prosemirror-state';
import type { Node as PMNode, Fragment, Slice } from 'prosemirror-model';
import {
  AddMarkStep,
  AddNodeMarkStep,
  RemoveMarkStep,
  RemoveNodeMarkStep,
  ReplaceAroundStep,
  ReplaceStep,
  type Mappable,
  type Step,
} from 'prosemirror-transform';
import { isSelfRef, makeProjectionResolver, typesHoldingSelfRef } from './self-transclusion.js';
import { rewriteHeadingIdsInFragment } from './transclusion.js';
import { TYPE_TO_LEVEL } from './headings.js';
import { isSyncOrigin } from './sync-origin.js';

export const selfRefPluginKey = new PluginKey('selfRefContent');

/** Meta stamped on the plugin's own re-derive transaction: the read-only filter
 *  lets it through, and appendTransaction won't re-fire on its own output. */
export const SELF_REF_REDERIVE = 'selfRefRederive';

/** The content range `[from,to]` of the self_ref whose CONTENT contains `pos`, or
 *  null when `pos` isn't inside a live view. */
function enclosingSelfRefContent(doc: PMNode, pos: number): { from: number; to: number } | null {
  const $pos = doc.resolve(Math.max(0, Math.min(pos, doc.content.size)));
  for (let d = $pos.depth; d > 0; d--) {
    if (isSelfRef($pos.node(d))) {
      const before = $pos.before(d);
      return { from: before + 1, to: before + $pos.node(d).nodeSize - 1 };
    }
  }
  return null;
}

/** Does any step edit the INTERIOR of a live view? Both endpoints inside the same
 *  view's content = an interior edit (the view node itself is untouched). A step
 *  that reaches out of the view (delete/move the whole unit) has an endpoint past
 *  the content, so it's allowed.
 *
 *  Each step is checked against `tr.docs[i]` — the doc that step actually
 *  applies to — NOT the pre-transaction doc: steps after the first are
 *  expressed in intermediate coordinates. Checking them all against the
 *  original doc rejected legitimate multi-step transactions whose later
 *  steps happened to land numerically inside a view's ORIGINAL span — a
 *  drag's delete-then-insert dropping just past a view (the insert,
 *  shifted down by the delete, read as an interior edit), and the undo of
 *  moving a view by less than its own size (the re-insert read as inside
 *  the not-yet-restored span), which silently killed the undo chain. */
/** True when every ranged step of `tr` lands inside a view's content (and
 *  there is at least one) — an edit made THROUGH a view. A transaction with
 *  any step outside a view is a document-wide operation and passes. */
function editsInsideView(tr: Transaction): boolean {
  let inside = 0;
  for (let i = 0; i < tr.steps.length; i++) {
    const s = tr.steps[i] as unknown as { from?: number; to?: number };
    if (typeof s.from !== 'number' || typeof s.to !== 'number') continue;
    const doc = tr.docs[i]!;
    const range = enclosingSelfRefContent(doc, s.from);
    if (range && s.from >= range.from && s.to <= range.to) inside++;
    else return false;
  }
  return inside > 0;
}

type Span = { from: number; to: number };

/** Per doc: the spans its views READ — each view's own node and its source
 *  section, heading included (a nested view inside a source is a real node
 *  with its own entry). Recorded by every re-derive, carried forward through
 *  edits that touch none of them. Keyed by doc, it is a pure function of the
 *  doc, so any state or pane holding that doc can share it. */
const viewReads = new WeakMap<PMNode, Span[]>();

/** A transaction re-deriving every stale view's children, or null when all views
 *  already match their projected source. Records the doc's `viewReads`. */
function rederiveTransaction(state: EditorState): Transaction | null {
  const doc = state.doc;
  const resolve = makeProjectionResolver(doc);
  const holders = typesHoldingSelfRef(doc.type.schema);
  const edits: { from: number; to: number; content: Fragment }[] = [];
  const reads: Span[] = [];
  doc.descendants((node, pos) => {
    if (!isSelfRef(node)) return holders.has(node.type);
    const projection = resolve(String(node.attrs['source_heading_id'] ?? ''));
    reads.push({ from: pos, to: pos + node.nodeSize });
    if (projection.source) reads.push(projection.source);
    const target = rewriteHeadingIdsInFragment(projection.content, () => '');
    if (!node.content.eq(target)) edits.push({ from: pos + 1, to: pos + node.nodeSize - 1, content: target });
    return false; // a view's children hold no nested view (they're inlined) — don't descend
  });
  if (!edits.length) {
    viewReads.set(doc, reads);
    return null;
  }
  const tr = state.tr;
  // High position first, so an earlier replacement never shifts a later one.
  for (const e of edits.sort((a, b) => b.from - a.from)) {
    tr.replaceWith(e.from, e.to, e.content);
  }
  tr.setMeta(SELF_REF_REDERIVE, true);
  tr.setMeta('addToHistory', false);
  viewReads.set(tr.doc, mapSpans(reads, tr.mapping));
  return tr;
}

function mapSpans(spans: readonly Span[], mapping: Mappable): Span[] {
  return spans.map((s) => ({ from: mapping.map(s.from, -1), to: mapping.map(s.to, 1) }));
}

/** Does the slice bring in a view (a new, childless one to fill) or a heading
 *  (a missing source coming back, or an earlier heading with a source's id,
 *  which `extractSection` would pick instead)? */
function sliceBringsViewOrHeading(slice: Slice): boolean {
  let hit = false;
  slice.content.descendants((node) => {
    if (hit) return false;
    if (isSelfRef(node) || node.type.name in TYPE_TO_LEVEL) hit = true;
    return !hit && !node.isTextblock;
  });
  return hit;
}

/** Could `step` change what some view shows, given the spans views read (in
 *  the coordinates `step` applies to)? Mark and node-mark steps have empty
 *  StepMaps, so read their positions directly. An unknown step kind (an attr
 *  step) is a maybe. */
function stepReachesViews(step: Step, reads: readonly Span[]): boolean {
  let from: number;
  let to: number;
  if (step instanceof ReplaceStep || step instanceof ReplaceAroundStep) {
    if (sliceBringsViewOrHeading(step.slice)) return true;
    ({ from, to } = step);
  } else if (step instanceof AddMarkStep || step instanceof RemoveMarkStep) {
    ({ from, to } = step);
  } else if (step instanceof AddNodeMarkStep || step instanceof RemoveNodeMarkStep) {
    from = step.pos;
    to = step.pos + 1;
  } else {
    return true;
  }
  // Inclusive: an edit right at a section's end (the next heading inserted,
  // deleted or retyped) moves the section's boundary.
  return reads.some((s) => from <= s.to && to >= s.from);
}

/** The views' read spans carried through `trs`, or null when some step could
 *  change what a view shows (a re-derive is needed). */
function readsAfter(trs: readonly Transaction[], reads: readonly Span[]): Span[] | null {
  let spans = reads as Span[];
  for (const tr of trs) {
    for (let i = 0; i < tr.steps.length; i++) {
      if (stepReachesViews(tr.steps[i]!, spans)) return null;
      spans = mapSpans(spans, tr.mapping.maps[i]!);
    }
  }
  return spans;
}

export function makeSelfRefPlugin(): Plugin {
  return new Plugin({
    key: selfRefPluginKey,
    filterTransaction(tr) {
      if (tr.getMeta(SELF_REF_REDERIVE)) return true;
      if (!tr.docChanged) return true;
      // Already-merged content (a partner's edit, or — in a linked view —
      // the document host's own re-derive arriving here) is a fact, not
      // a proposal: every filter admits it (see sync-origin.ts).
      if (isSyncOrigin(tr)) return true;
      return !editsInsideView(tr);
    },
    appendTransaction(trs, oldState, newState) {
      if (!trs.some((t) => t.docChanged)) return null;
      if (trs.some((t) => t.getMeta(SELF_REF_REDERIVE))) return null; // our own output
      // Typing outside every view and source can't change any view: carry the
      // read spans forward instead of re-deriving (a heading walk per source,
      // a copy and a deep compare per view, on every keystroke and every
      // received co-edit batch).
      const reads = viewReads.get(oldState.doc);
      const carried = reads && readsAfter(trs, reads);
      if (carried) {
        viewReads.set(newState.doc, carried);
        return null;
      }
      return rederiveTransaction(newState);
    },
    view(editorView) {
      // No transaction fires on state init / load / a fresh collab peer receiving
      // a (childless) view — fill them once on mount.
      const tr = rederiveTransaction(editorView.state);
      if (tr) editorView.dispatch(tr);
      return {};
    },
  });
}

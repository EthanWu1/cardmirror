/**
 * Edits typed into a shared `.cmir` before its room was reached.
 *
 * Binding a document to its room replaces the editor's content with the
 * room's copy — the shared document's live state. Whatever the user typed
 * between opening the file and that bind (the second or so a connect takes,
 * or a whole offline stretch) would vanish with it. `planLocalReplay` finds
 * those edits and where they belong in the room's copy, so they can be
 * re-applied on top as an ordinary edit.
 *
 * Top-level granularity: the run of blocks the user changed (between the
 * longest unchanged prefix and suffix of `base` vs `local`) is replayed
 * where the room's copy still holds that run exactly as it was opened, next
 * to at least one of its original neighbours. If the room changed the same
 * blocks, or the run can't be placed unambiguously, there is no safe merge
 * and the plan is null.
 */

import type { Node as PMNode } from 'prosemirror-model';

export interface LocalReplayPlan {
  /** Range in the ROOM's document to replace… */
  from: number;
  to: number;
  /** …with these top-level blocks from the local document. */
  content: PMNode[];
}

function children(doc: PMNode, from: number, to: number): PMNode[] {
  const out: PMNode[] = [];
  for (let i = from; i < to; i++) out.push(doc.child(i));
  return out;
}

/**
 * `base` — the document as opened; `local` — the editor's document now;
 * `room` — the room's copy that is about to replace it. Returns the replay,
 * an empty one when `local` holds no edits, or null when the user's edited
 * blocks were also changed in the room.
 */
export function planLocalReplay(base: PMNode, local: PMNode, room: PMNode): LocalReplayPlan | null {
  const bn = base.childCount;
  const ln = local.childCount;
  let p = 0;
  while (p < bn && p < ln && base.child(p).eq(local.child(p))) p++;
  let q = 0;
  while (q < bn - p && q < ln - p && base.child(bn - 1 - q).eq(local.child(ln - 1 - q))) q++;
  const baseRun = children(base, p, bn - q);
  const localRun = children(local, p, ln - q);
  if (baseRun.length === 0 && localRun.length === 0) return { from: 0, to: 0, content: [] };

  // Where the run sits in the room's copy: every index holding it intact,
  // beside its original block above or below (or the doc's edge, when it
  // had none). Both neighbours beat one; a tie goes to the run's own index.
  const rn = room.childCount;
  const len = baseRun.length;
  const startOk = (i: number): boolean =>
    p === 0 ? i === 0 : i > 0 && room.child(i - 1).eq(base.child(p - 1));
  const endOk = (i: number): boolean =>
    q === 0 ? i === rn : i < rn && room.child(i).eq(base.child(bn - q));
  const both: number[] = [];
  const one: number[] = [];
  for (let i = 0; i + len <= rn; i++) {
    let intact = true;
    for (let k = 0; k < len && intact; k++) intact = room.child(i + k).eq(baseRun[k]!);
    if (!intact) continue;
    const s = startOk(i);
    const e = endOk(i + len);
    if (s && e) both.push(i);
    else if (s || e) one.push(i);
  }
  const pick = (c: number[]): number => (c.length === 1 ? c[0]! : c.includes(p) ? p : -1);
  const a = both.length > 0 ? pick(both) : pick(one);
  if (a === -1) return null;
  let from = 0;
  for (let i = 0; i < a; i++) from += room.child(i).nodeSize;
  let to = from;
  for (const n of baseRun) to += n.nodeSize;
  return { from, to, content: localRun };
}

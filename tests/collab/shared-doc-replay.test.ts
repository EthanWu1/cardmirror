/**
 * planLocalReplay — edits typed into a shared `.cmir` before its room bound.
 *
 * Binding replaces the editor's content with the room's copy; the plan says
 * where the user's own edits (base → local) go in that copy, or null when the
 * room changed the same blocks (no safe merge — the caller pauses co-editing
 * rather than lose either side).
 */

import { describe, it, expect } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { planLocalReplay } from '../../src/editor/collab/shared-doc-replay.js';
import { para, docOf } from './_loro-helpers.js';

/** Apply a plan to `room` the way the flow does (replaceWith). */
function apply(room: PMNode, plan: NonNullable<ReturnType<typeof planLocalReplay>>): PMNode {
  const slice = room.slice(0, plan.from).content.append(
    docOf(...plan.content).content,
  ).append(room.slice(plan.to).content);
  return room.type.create(null, slice);
}

function texts(d: PMNode): string[] {
  const out: string[] = [];
  d.forEach((c) => out.push(c.textContent));
  return out;
}

describe('planLocalReplay', () => {
  const base = docOf(para('A'), para('B'), para('C'));

  it('is an empty plan when nothing was typed', () => {
    const room = docOf(para('A'), para('B2'), para('C'));
    expect(planLocalReplay(base, base, room)).toEqual({ from: 0, to: 0, content: [] });
  });

  it('replays an edit onto a room that changed elsewhere', () => {
    const local = docOf(para('A'), para('B local'), para('C'));
    const room = docOf(para('A'), para('B'), para('C'), para('D from partner'));
    const plan = planLocalReplay(base, local, room);
    expect(plan).not.toBeNull();
    expect(texts(apply(room, plan!))).toEqual(['A', 'B local', 'C', 'D from partner']);
  });

  it('finds the run by its unique anchor when blocks above moved', () => {
    const local = docOf(para('A'), para('B local'), para('C'));
    const room = docOf(para('new top'), para('A'), para('B'), para('C'));
    const plan = planLocalReplay(base, local, room);
    expect(plan).not.toBeNull();
    expect(texts(apply(room, plan!))).toEqual(['new top', 'A', 'B local', 'C']);
  });

  it('replays an insertion at the end', () => {
    const local = docOf(para('A'), para('B'), para('C'), para('typed offline'));
    const room = docOf(para('A2'), para('B'), para('C'));
    const plan = planLocalReplay(base, local, room);
    expect(plan).not.toBeNull();
    expect(texts(apply(room, plan!))).toEqual(['A2', 'B', 'C', 'typed offline']);
  });

  it('is null when the room changed the same block', () => {
    const local = docOf(para('A'), para('B local'), para('C'));
    const room = docOf(para('A'), para('B partner'), para('C'));
    expect(planLocalReplay(base, local, room)).toBeNull();
  });

  it('replays next to the one neighbour the partner left alone', () => {
    const local = docOf(para('A'), para('B local'), para('C'));
    const room = docOf(para('A partner'), para('B'), para('C'));
    const plan = planLocalReplay(base, local, room);
    expect(plan).not.toBeNull();
    expect(texts(apply(room, plan!))).toEqual(['A partner', 'B local', 'C']);
  });

  it('keeps both sides when both appended at the end', () => {
    const local = docOf(para('A'), para('B'), para('C'), para('mine'));
    const room = docOf(para('A'), para('B'), para('C'), para('partner'));
    const plan = planLocalReplay(base, local, room);
    expect(plan).not.toBeNull();
    expect(texts(apply(room, plan!))).toEqual(['A', 'B', 'C', 'mine', 'partner']);
  });

  it('is null when the run cannot be placed unambiguously', () => {
    const b = docOf(para('X'), para('B'), para('C'));
    const local = docOf(para('X'), para('B local'), para('C'));
    const room = docOf(para('Y'), para('X'), para('B'), para('Q'), para('X'), para('B'), para('Z'));
    expect(planLocalReplay(b, local, room)).toBeNull();
  });
});

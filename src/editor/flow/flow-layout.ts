/**
 * Row layout for a Flow sheet's argument tree.
 *
 * Each entry sits in its speech's column. An entry's answers start on the
 * entry's own row and stack downward; an entry's block is as tall as its
 * answers need (at least one row), so rows grow automatically and an
 * answer is always level with what it answers. New arguments (roots)
 * stack after one another. `gapBefore` keeps blank rows a grid had.
 *
 * Pure and O(entries): it runs on structural edits, never per keystroke.
 */
import type { FlowEntry } from './flow-schema.js';

/** Hard ceiling on laid-out rows: a hostile model (huge gapBefore values)
 *  can never make the view or the grid writer allocate millions of rows. */
export const MAX_LAYOUT_ROWS = 20000;

export interface FlowTree {
  readonly roots: readonly string[];
  childrenOf(id: string): readonly string[];
  get(id: string): FlowEntry | undefined;
}

export interface FlowLayout {
  readonly rowCount: number;
  readonly colCount: number;
  /** Row of each placed entry. */
  readonly rowOf: ReadonlyMap<string, number>;
  /** Column of each placed entry (its speech, clamped to the sheet). */
  readonly colOf: ReadonlyMap<string, number>;
  /** Exclusive end row of each entry's block. */
  readonly blockEnd: ReadonlyMap<string, number>;
  /** Entries no later speech answered, though the next speech has content. */
  readonly unanswered: ReadonlySet<string>;
  /** Entries whose cell was already taken (only from malformed models). */
  readonly collisions: readonly string[];
  /** Entries in reading order (pre-order). */
  readonly order: readonly string[];
  /** Entry id at a grid position, or null. */
  at(row: number, col: number): string | null;
}

export function layoutTree(tree: FlowTree, colCount: number): FlowLayout {
  const cols = Math.max(1, Math.trunc(colCount));
  const rowOf = new Map<string, number>();
  const colOf = new Map<string, number>();
  const blockEnd = new Map<string, number>();
  const cells = new Map<number, string>();
  const collisions: string[] = [];
  const order: string[] = [];
  const colHasEntries = new Array<boolean>(cols).fill(false);
  const visiting = new Set<string>();

  function place(id: string, row: number): number {
    const entry = tree.get(id);
    if (!entry || rowOf.has(id) || visiting.has(id)) return row;
    visiting.add(id);
    const col = Math.min(Math.max(0, entry.speech), cols - 1);
    rowOf.set(id, row);
    colOf.set(id, col);
    order.push(id);
    colHasEntries[col] = true;
    const key = row * cols + col;
    if (cells.has(key)) collisions.push(id);
    else cells.set(key, id);

    let cursor = row;
    for (const childId of tree.childrenOf(id)) {
      const child = tree.get(childId);
      if (!child) continue;
      cursor = Math.min(cursor + gapOf(child), MAX_LAYOUT_ROWS);
      cursor = place(childId, cursor);
    }
    const end = Math.max(row + 1, cursor);
    blockEnd.set(id, end);
    visiting.delete(id);
    return end;
  }

  let cursor = 0;
  for (const rootId of tree.roots) {
    const root = tree.get(rootId);
    if (!root) continue;
    cursor = Math.min(cursor + gapOf(root), MAX_LAYOUT_ROWS);
    cursor = place(rootId, cursor);
  }

  const unanswered = new Set<string>();
  for (const id of order) {
    const entry = tree.get(id);
    const col = colOf.get(id) ?? 0;
    if (!entry || col + 1 >= cols || !colHasEntries[col + 1]) continue;
    if (entry.status === 'conceded') continue;
    if (tree.childrenOf(id).length > 0) continue;
    unanswered.add(id);
  }

  return {
    rowCount: Math.min(cursor, MAX_LAYOUT_ROWS + 1),
    colCount: cols,
    rowOf,
    colOf,
    blockEnd,
    unanswered,
    collisions,
    order,
    at(row, col) {
      if (col < 0 || col >= cols || row < 0) return null;
      return cells.get(row * cols + col) ?? null;
    },
  };
}

function gapOf(entry: FlowEntry): number {
  const gap = entry.gapBefore ?? 0;
  return Number.isInteger(gap) && gap > 0 ? gap : 0;
}

/**
 * Where a new entry typed at an empty grid position belongs: the entry
 * whose block covers that row in the nearest column to the left answers
 * it; with none, it is a new argument.
 */
export function ownerForPosition(
  layout: FlowLayout,
  row: number,
  col: number,
): string | null {
  for (let c = col - 1; c >= 0; c -= 1) {
    // Walk up the column to the nearest entry at or above `row`.
    for (let r = row; r >= 0; r -= 1) {
      const id = layout.at(r, c);
      if (!id) continue;
      const end = layout.blockEnd.get(id) ?? r + 1;
      if (row < end) return id;
      break;
    }
  }
  return null;
}

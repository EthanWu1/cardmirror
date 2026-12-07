/**
 * Grid <-> argument model.
 *
 * gridToModel reads a v1 grid in reading order. A cell answers the most
 * recent open entry in the nearest column to its left; a cell in some
 * column closes every open entry to its right. Blank rows become
 * `gapBefore`, so modelToGrid(gridToModel(grid)) puts every non-blank cell
 * back where it was. Every non-blank cell becomes exactly one entry: no
 * text is ever dropped.
 */
import type { FlowCell, FlowRound, FlowSheet } from './flow-types.js';
import { layoutTree, type FlowLayout, type FlowTree } from './flow-layout.js';
import {
  createEntryId,
  readArgumentModel,
  type FlowArgumentModel,
  type FlowEntry,
  type FlowSheetArguments,
} from './flow-schema.js';

const ROOT = '';
/** Older builds show at least this many rows; matches flow-model's default. */
const MIN_GRID_ROWS = 40;

export function hasText(text: string | undefined | null): boolean {
  return typeof text === 'string' && /\S/.test(text);
}

/** Stable hash of a grid's non-blank cells (position, bold, text). */
export function hashGrid(rows: readonly (readonly (FlowCell | undefined)[])[]): string {
  let hash = 0x811c9dc5;
  for (let r = 0; r < rows.length; r += 1) {
    const row = rows[r];
    if (!row) continue;
    for (let c = 0; c < row.length; c += 1) {
      const cell = row[c];
      if (!cell || !hasText(cell.text)) continue;
      hash = fnvUpdate(hash, `${r}|${c}|${cell.bold ? 1 : 0}|${cell.text}\n`);
    }
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function fnvUpdate(seed: number, input: string): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/** Build the argument tree implied by a v1 grid. */
export function gridToModel(sheet: Pick<FlowSheet, 'rows' | 'columns'>): FlowEntry[] {
  const colCount = Math.max(1, sheet.columns.length);
  const open: (FlowEntry | null)[] = new Array(colCount).fill(null);
  const entries: FlowEntry[] = [];
  const rowOf = new Map<string, number>();
  const kids = new Map<string, FlowEntry[]>();
  const usedIds = new Set<string>();

  for (let r = 0; r < sheet.rows.length; r += 1) {
    const row = sheet.rows[r] ?? [];
    // Cells past the sheet's columns still hold text: fold them into the
    // last column so nothing is lost.
    const width = Math.max(row.length, 0);
    for (let c = 0; c < width; c += 1) {
      const cell = row[c];
      if (!cell || !hasText(cell.text)) continue;
      const col = Math.min(c, colCount - 1);
      let parent: FlowEntry | null = null;
      for (let p = col - 1; p >= 0; p -= 1) {
        const candidate = open[p];
        if (candidate) {
          parent = candidate;
          break;
        }
      }
      let id = typeof cell.id === 'string' && cell.id ? cell.id : createEntryId();
      while (usedIds.has(id)) id = createEntryId();
      usedIds.add(id);
      const entry: FlowEntry = {
        id,
        speech: col,
        parentId: parent ? parent.id : null,
        order: 0,
        text: cell.text,
      };
      if (cell.bold) entry.bold = true;
      if (cell.italic) entry.italic = true;
      if (cell.underline) entry.underline = true;
      if (cell.color) entry.color = cell.color;
      if (cell.backgroundColor) entry.backgroundColor = cell.backgroundColor;
      // Same position as an earlier entry (only when folding extra
      // columns): keep the text in its own row below via the tree order.
      const key = parent ? parent.id : ROOT;
      const list = kids.get(key) ?? [];
      entry.order = list.length;
      list.push(entry);
      kids.set(key, list);
      entries.push(entry);
      rowOf.set(id, r);
      open[col] = entry;
      for (let k = col + 1; k < colCount; k += 1) open[k] = null;
    }
  }

  // Blank rows -> gapBefore, simulating the layout's cursor.
  function place(entry: FlowEntry, expected: number): number {
    const actual = rowOf.get(entry.id) ?? expected;
    const gap = actual - expected;
    if (gap > 0) entry.gapBefore = gap;
    const row = Math.max(actual, expected);
    let cursor = row;
    for (const child of kids.get(entry.id) ?? []) cursor = place(child, cursor);
    return Math.max(row + 1, cursor);
  }
  let cursor = 0;
  for (const root of kids.get(ROOT) ?? []) cursor = place(root, cursor);

  return entries;
}

/** A FlowTree over an entry list, repairing anything malformed. */
export class EntryTree implements FlowTree {
  readonly byId = new Map<string, FlowEntry>();
  readonly kids = new Map<string, string[]>();

  constructor(entries: readonly FlowEntry[], colCount: number) {
    const cols = Math.max(1, Math.trunc(colCount));
    const indexed = entries.map((entry, index) => ({ entry, index }));
    for (const { entry } of indexed) {
      if (this.byId.has(entry.id)) continue;
      if (entry.speech >= cols) entry.speech = cols - 1;
      if (entry.speech < 0) entry.speech = 0;
      this.byId.set(entry.id, entry);
    }
    // Validate parents: must exist, be in an earlier speech, and not cycle.
    for (const entry of this.byId.values()) {
      if (entry.parentId === null) continue;
      const parent = this.byId.get(entry.parentId);
      if (!parent || parent.speech >= entry.speech) entry.parentId = null;
    }
    for (const entry of this.byId.values()) {
      const seen = new Set<string>([entry.id]);
      let cur = entry.parentId ? this.byId.get(entry.parentId) : undefined;
      while (cur) {
        if (seen.has(cur.id)) {
          entry.parentId = null;
          break;
        }
        seen.add(cur.id);
        cur = cur.parentId ? this.byId.get(cur.parentId) : undefined;
      }
    }
    const groups = new Map<string, { id: string; order: number; index: number }[]>();
    for (const { entry, index } of indexed) {
      if (this.byId.get(entry.id) !== entry) continue;
      const key = entry.parentId ?? ROOT;
      const list = groups.get(key) ?? [];
      list.push({ id: entry.id, order: entry.order, index });
      groups.set(key, list);
    }
    for (const [key, list] of groups) {
      list.sort((a, b) => a.order - b.order || a.index - b.index);
      this.kids.set(
        key,
        list.map((item) => item.id),
      );
    }
    if (!this.kids.has(ROOT)) this.kids.set(ROOT, []);
  }

  get roots(): readonly string[] {
    return this.kids.get(ROOT) ?? [];
  }

  childrenOf(id: string): readonly string[] {
    return this.kids.get(id) ?? [];
  }

  get(id: string): FlowEntry | undefined {
    return this.byId.get(id);
  }
}

/** Write a tree back as v1 grid rows. */
export function modelToGrid(
  tree: FlowTree,
  colCount: number,
  opts: { minRows?: number; flowId?: string; layout?: FlowLayout } = {},
): FlowCell[][] {
  const cols = Math.max(1, Math.trunc(colCount));
  const layout = opts.layout ?? layoutTree(tree, cols);
  const rowCount = Math.max(layout.rowCount, opts.minRows ?? 0);
  const prefix = opts.flowId ?? 'cell';
  const rows: FlowCell[][] = [];
  for (let r = 0; r < rowCount; r += 1) {
    const row: FlowCell[] = [];
    for (let c = 0; c < cols; c += 1) {
      const id = layout.at(r, c);
      const entry = id ? tree.get(id) : undefined;
      row.push(entry ? entryCell(entry) : { id: `${prefix}-r${r}c${c}`, text: '' });
    }
    rows.push(row);
  }
  // Malformed models only: never drop a colliding entry's text.
  for (const id of layout.collisions) {
    const entry = tree.get(id);
    const r = layout.rowOf.get(id);
    const c = layout.colOf.get(id);
    if (!entry || r === undefined || c === undefined) continue;
    const cell = rows[r]?.[c];
    if (cell && hasText(entry.text)) cell.text = cell.text ? `${cell.text}\n${entry.text}` : entry.text;
  }
  return rows;
}

function entryCell(entry: FlowEntry): FlowCell {
  const cell: FlowCell = { id: entry.id, text: entry.text };
  if (entry.bold) cell.bold = true;
  if (entry.italic) cell.italic = true;
  if (entry.underline) cell.underline = true;
  if (entry.color) cell.color = entry.color;
  if (entry.backgroundColor) cell.backgroundColor = entry.backgroundColor;
  return cell;
}

/** Saved grids never exceed MAX_STORED_ROWS (flow-model's row cap), so a
 *  stored model that could lay out more rows than that is not ours:
 *  hostile or corrupt. Its grid is used instead. */
const MAX_STORED_ROWS = 10000;

export function modelWithinLimits(entries: readonly FlowEntry[]): boolean {
  if (entries.length > MAX_STORED_ROWS * 16) return false;
  let rows = 0;
  for (const entry of entries) {
    rows += (entry.gapBefore ?? 0) + 1;
    if (rows > MAX_STORED_ROWS) return false;
  }
  return true;
}

/** The entries for one sheet: the stored model when it matches the grid,
 *  otherwise rebuilt from the grid (an older build edited the file). */
export function sheetEntries(sheet: FlowSheet, stored: FlowSheetArguments | undefined): FlowEntry[] {
  if (stored && stored.gridHash === hashGrid(sheet.rows) && modelWithinLimits(stored.entries)) {
    return stored.entries.map((entry) => ({ ...entry }));
  }
  return gridToModel(sheet);
}

/** Entries per sheet for a whole round. */
export function roundEntries(round: FlowRound): Map<string, FlowEntry[]> {
  const model = readArgumentModel((round as { argumentModel?: unknown }).argumentModel);
  const storedById = new Map<string, FlowSheetArguments>();
  for (const sheet of model?.sheets ?? []) storedById.set(sheet.flowId, sheet);
  const result = new Map<string, FlowEntry[]>();
  for (const sheet of round.flows) result.set(sheet.id, sheetEntries(sheet, storedById.get(sheet.id)));
  return result;
}

/** Stamp a round's grids from its trees and attach the argument model. */
export function attachModel(
  round: FlowRound,
  trees: ReadonlyMap<string, { tree: FlowTree; layout?: FlowLayout }>,
): FlowRound {
  const sheets: FlowSheetArguments[] = [];
  const flows = round.flows.map((sheet) => {
    const source = trees.get(sheet.id);
    if (!source) return sheet;
    const rows = modelToGrid(source.tree, sheet.columns.length, {
      minRows: MIN_GRID_ROWS,
      flowId: sheet.id,
      ...(source.layout ? { layout: source.layout } : {}),
    });
    const entries = exportEntries(source.tree);
    sheets.push({ flowId: sheet.id, gridHash: hashGrid(rows), entries });
    return { ...sheet, rows };
  });
  let combined = 0x811c9dc5;
  for (const sheet of sheets) combined = fnvUpdate(combined, `${sheet.flowId}:${sheet.gridHash};`);
  const argumentModel: FlowArgumentModel = {
    v: 2,
    gridHash: (combined >>> 0).toString(16).padStart(8, '0'),
    sheets,
  };
  const rowCount = flows.reduce((max, sheet) => Math.max(max, sheet.rows.length), MIN_GRID_ROWS);
  return { ...round, settings: { ...round.settings, rowCount }, flows, argumentModel };
}

/** Entries in tree order with `order` renumbered per parent. */
export function exportEntries(tree: FlowTree): FlowEntry[] {
  const out: FlowEntry[] = [];
  const visit = (ids: readonly string[]): void => {
    ids.forEach((id, index) => {
      const entry = tree.get(id);
      if (!entry) return;
      const copy: FlowEntry = { ...entry, order: index };
      if (!copy.gapBefore) delete copy.gapBefore;
      out.push(copy);
      visit(tree.childrenOf(id));
    });
  };
  visit(tree.roots);
  return out;
}

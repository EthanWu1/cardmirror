/**
 * Store-level operations behind the Flow integrations (send to Flow, fill
 * from the speech doc, import positions). Pure over a FlowStore: the view
 * supplies its cursor and applies the returned focus. Each operation is one
 * undo step.
 */
import type { FlowStore } from './flow-store.js';
import type { FlowSide } from './flow-types.js';
import type { FlowSeed, PositionSheet } from './flow-outline.js';

export interface LandCursor {
  row: number;
  col: number;
  entryId: string | null;
}

export interface LandResult {
  ids: string[];
  /** 'answers': they answer the entry at the cursor; 'column': they are new
   *  entries in the cursor's speech. */
  mode: 'answers' | 'column';
}

/**
 * Land sent text on the sheet.
 * - `continueAfter` (the last entry an earlier send landed, while the cursor
 *   is still on it): the text continues that list, in the same speech.
 * - Cursor on an entry: the text answers it, in the next speech.
 * - Cursor on an empty cell: the text starts there, in that speech (a new
 *   argument, or an answer to what owns that row).
 */
export function landEntries(
  store: FlowStore,
  flowId: string,
  cursor: LandCursor,
  texts: readonly string[],
  continueAfter: string | null = null,
): LandResult {
  const sheet = store.sheet(flowId);
  const clean = texts.map((t) => String(t ?? '').replace(/\r\n?/g, '\n').trim()).filter(Boolean);
  if (!sheet || clean.length === 0) return { ids: [], mode: 'column' };
  const cols = sheet.columns.length;
  const ids: string[] = [];
  return store.transact(() => {
    const target = cursor.entryId ? store.entry(flowId, cursor.entryId) : undefined;
    if (target && continueAfter === target.id) {
      let prev = target.id;
      for (const text of clean) {
        const id = store.insertSiblingAfter(flowId, prev, text);
        if (!id) break;
        ids.push(id);
        prev = id;
      }
      return { ids, mode: 'column' };
    }
    if (target && target.speech + 1 < cols) {
      for (const text of clean) {
        const id = store.insertEntry(flowId, { parentId: target.id, speech: target.speech + 1, text });
        if (id) ids.push(id);
      }
      return { ids, mode: 'answers' };
    }
    let prev: string | null = null;
    if (target) {
      // Last speech: nothing can answer it, so continue its list.
      prev = target.id;
    }
    for (const text of clean) {
      const id: string | null = prev
        ? store.insertSiblingAfter(flowId, prev, text)
        : store.createAt(flowId, cursor.row, Math.max(0, Math.min(cols - 1, cursor.col)), text);
      if (!id) break;
      ids.push(id);
      prev = id;
    }
    return { ids, mode: 'column' };
  });
}

/** Add seeds as new arguments in speech `col`, after the sheet's other
 *  entries. Seeds whose heading is already on the sheet are skipped. */
export function fillColumn(store: FlowStore, flowId: string, col: number, seeds: readonly FlowSeed[]): string[] {
  const sheet = store.sheet(flowId);
  if (!sheet) return [];
  const speech = Math.max(0, Math.min(sheet.columns.length - 1, Math.trunc(col)));
  const ids: string[] = [];
  store.transact(() => {
    for (const s of seeds) {
      if (!s.text) continue;
      if (s.sourceHeadingId && store.findBySource(flowId, s.sourceHeadingId)) continue;
      const id = store.insertEntry(flowId, {
        parentId: null,
        speech,
        text: s.text,
        ...(s.bold ? { bold: true } : {}),
        ...(s.sourceHeadingId ? { sourceHeadingId: s.sourceHeadingId } : {}),
      });
      if (id) ids.push(id);
    }
  });
  return ids;
}

/** One sheet per position, its arguments in the first speech. A sheet with
 *  the same title and side is reused (and only gains what it lacks), so
 *  importing twice does not duplicate. Returns the sheets touched, in order. */
export function importPositions(
  store: FlowStore,
  sheets: readonly PositionSheet[],
  defaultSide: FlowSide,
): { sheetIds: string[]; added: number } {
  const sheetIds: string[] = [];
  let added = 0;
  store.transact(() => {
    for (const position of sheets) {
      const side = position.side ?? defaultSide;
      // Compare the title as addSheet stores it; a position with no side
      // of its own matches a sheet of either side.
      const title = storedSheetTitle(position.title);
      const existing = store
        .sheets()
        .find((s) => s.title === title && (position.side === null || s.side === position.side));
      const flowId = existing ? existing.id : store.addSheet(side, position.title);
      sheetIds.push(flowId);
      added += fillColumn(store, flowId, 0, position.entries).length;
    }
  });
  return { sheetIds, added };
}

/** A sheet title as FlowStore.addSheet stores it. */
export function storedSheetTitle(title: string): string {
  return String(title ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
}

/** True for the titles sheets get by default ("AFF 1", "NEG flow",
 *  "Sheet 2", "Unnamed1"): those show their first entry instead. */
export function isDefaultSheetTitle(title: string): boolean {
  return /^\s*(aff|neg|flow|sheet|unnamed)\s*(flow|\d+)?\s*$/i.test(String(title ?? ''));
}

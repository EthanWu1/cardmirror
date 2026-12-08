/**
 * Mutable Flow state with typed events and undo.
 *
 * The keystroke path is `setText`: one Map lookup, one string write, an
 * undo merge, a version bump and one event. Nothing serializes or
 * normalizes the round until `toRound()` (save, export), which is cached
 * by generation.
 *
 * `version` names the content state: every edit gets a fresh number and
 * undo/redo restore the number of the state they return to, so "dirty" is
 * just `version !== savedVersion` and undoing back to the saved state is
 * clean again. `generation` counts every change (for autosave triggers).
 */
import { clampZoomPercent, createSheet, normalizeRound } from './flow-model.js';
import type { FlowColumn, FlowRound, FlowSheet, FlowSide } from './flow-types.js';
import { layoutTree, MAX_LAYOUT_ROWS, ownerForPosition, type FlowLayout, type FlowTree } from './flow-layout.js';
import { MAX_CLIP_ROWS, type CellRect, type FlowClip, type FlowClipCell } from './flow-range.js';
import { attachModel, EntryTree, gridToModel, hasText, roundEntries } from './flow-migrate.js';
import { createEntryId, type FlowEntry, type FlowEntryStatus } from './flow-schema.js';

export type FlowStoreEvent =
  | { type: 'text'; flowId: string; entryId: string }
  | { type: 'entry'; flowId: string; entryId: string }
  | { type: 'structure'; flowId: string }
  | { type: 'sheets' }
  | { type: 'settings' }
  | { type: 'reset' };

export type FlowStoreListener = (event: FlowStoreEvent) => void;

export interface FlowSheetMeta {
  readonly id: string;
  readonly title: string;
  readonly side: FlowSide;
  readonly columns: readonly FlowColumn[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface FlowFocus {
  flowId: string;
  entryId: string | null;
}

/** Typing into one entry within this window is one undo step. */
export const TYPING_MERGE_MS = 1200;

const ROOT = '';

interface SheetState {
  meta: Omit<FlowSheet, 'rows'>;
  entries: Map<string, FlowEntry>;
  kids: Map<string, string[]>;
  layout: FlowLayout | null;
  tree: FlowTree;
}

interface UndoRecord {
  undo(): void;
  redo(): void;
  before: number;
  after: number;
  at: number;
  mergeKey?: string;
  /** For merged typing: the latest text. */
  text?: string;
  focusUndo: FlowFocus | null;
  focusRedo: FlowFocus | null;
  /** Set when the step inserted exactly this entry. */
  insertedId?: string;
}

interface RemovedSubtree {
  entries: FlowEntry[];
  kids: Map<string, string[]>;
  parentKey: string;
  index: number;
}

export class FlowStore {
  private meta: Omit<FlowRound, 'flows'>;
  private sheetList: SheetState[] = [];
  private readonly listeners = new Set<FlowStoreListener>();
  private undoStack: UndoRecord[] = [];
  private redoStack: UndoRecord[] = [];
  private versionCounter = 0;
  private currentVersion = 0;
  private gen = 0;
  private sealed = true;
  private batch: UndoRecord[] | null = null;
  private batchDepth = 0;
  private roundCache: { gen: number; round: FlowRound } | null = null;
  private lastEditAt = 0;
  /** Clock (ms); replaceable in tests. */
  now: () => number = () => Date.now();

  constructor(round: FlowRound) {
    this.meta = stripFlows(round);
    this.load(round);
  }

  // ── reading ──────────────────────────────────────────────────────────

  get version(): number {
    return this.currentVersion;
  }

  get generation(): number {
    return this.gen;
  }

  get format(): FlowRound['format'] {
    return this.meta.format;
  }

  get zoomPercent(): number {
    return this.meta.settings.zoomPercent;
  }

  sheets(): readonly FlowSheetMeta[] {
    return this.sheetList.map((sheet) => sheet.meta);
  }

  sheet(flowId: string): FlowSheetMeta | undefined {
    return this.state(flowId)?.meta;
  }

  entry(flowId: string, entryId: string): FlowEntry | undefined {
    return this.state(flowId)?.entries.get(entryId);
  }

  entryCount(flowId: string): number {
    return this.state(flowId)?.entries.size ?? 0;
  }

  children(flowId: string, entryId: string | null): readonly string[] {
    return this.state(flowId)?.kids.get(entryId ?? ROOT) ?? [];
  }

  tree(flowId: string): FlowTree | undefined {
    return this.state(flowId)?.tree;
  }

  layout(flowId: string): FlowLayout {
    const state = this.state(flowId);
    if (!state) return layoutTree({ roots: [], childrenOf: () => [], get: () => undefined }, 1);
    if (!state.layout) state.layout = layoutTree(state.tree, state.meta.columns.length);
    return state.layout;
  }

  canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  subscribe(listener: FlowStoreListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The full round (v1 grid + argument model). Cached per generation. */
  toRound(): FlowRound {
    if (this.roundCache && this.roundCache.gen === this.gen) return this.roundCache.round;
    const updatedAt = this.lastEditAt ? new Date(this.lastEditAt).toISOString() : this.meta.updatedAt;
    const base: FlowRound = {
      ...this.meta,
      settings: { ...this.meta.settings, layout: { ...this.meta.settings.layout }, colors: { ...this.meta.settings.colors } },
      updatedAt,
      flows: this.sheetList.map((sheet) => ({ ...sheet.meta, columns: sheet.meta.columns.map((c) => ({ ...c })), rows: [] })),
    };
    const trees = new Map<string, { tree: FlowTree; layout: FlowLayout }>();
    for (const sheet of this.sheetList) trees.set(sheet.meta.id, { tree: sheet.tree, layout: this.layout(sheet.meta.id) });
    const round = attachModel(base, trees);
    this.roundCache = { gen: this.gen, round };
    return round;
  }

  // ── whole-round ──────────────────────────────────────────────────────

  /** Replace everything (setRound): clears undo, new version. */
  replaceRound(round: FlowRound): void {
    this.meta = stripFlows(round);
    this.load(round);
    this.undoStack = [];
    this.redoStack = [];
    this.sealed = true;
    this.currentVersion = ++this.versionCounter;
    this.touch();
    this.emit({ type: 'reset' });
  }

  /** Run several edits as one undo step. */
  transact<T>(fn: () => T): T {
    this.beginBatch();
    try {
      return fn();
    } finally {
      this.endBatch();
    }
  }

  /** The entry in `flowId` that came from speech-doc heading `headingId`. */
  findBySource(flowId: string, headingId: string): string | null {
    const state = this.state(flowId);
    if (!state || !headingId) return null;
    for (const entry of state.entries.values()) if (entry.sourceHeadingId === headingId) return entry.id;
    return null;
  }

  // ── text ─────────────────────────────────────────────────────────────

  /** The keystroke path. Consecutive typing in one entry merges into one
   *  undo step until `sealTyping()` or a pause. */
  setText(flowId: string, entryId: string, text: string): void {
    const entry = this.entry(flowId, entryId);
    if (!entry) return;
    const next = String(text ?? '');
    if (entry.text === next) return;
    const key = `text:${flowId}:${entryId}`;
    const at = this.now();
    const last = this.undoStack[this.undoStack.length - 1];
    const previous = entry.text;
    entry.text = next;
    if (!this.batch && !this.sealed && last && last.mergeKey === key && at - last.at < TYPING_MERGE_MS) {
      last.text = next;
      last.at = at;
      this.redoStack = [];
      this.currentVersion = ++this.versionCounter;
      last.after = this.currentVersion;
    } else {
      const record: UndoRecord = {
        undo: () => this.applyText(flowId, entryId, previous),
        redo: () => this.applyText(flowId, entryId, record.text ?? next),
        before: 0,
        after: 0,
        at,
        mergeKey: key,
        text: next,
        focusUndo: { flowId, entryId },
        focusRedo: { flowId, entryId },
      };
      this.commit(record);
    }
    this.sealed = false;
    this.touch();
    this.emit({ type: 'text', flowId, entryId });
  }

  /** End the current typing burst (edit start/stop, selection change). */
  sealTyping(): void {
    this.sealed = true;
  }

  // ── structure ────────────────────────────────────────────────────────

  /** Insert a new entry. Returns its id, or null if the spot is invalid. */
  insertEntry(
    flowId: string,
    opts: {
      parentId: string | null;
      speech: number;
      index?: number;
      text?: string;
      gapBefore?: number;
      bold?: boolean;
      sourceHeadingId?: string;
    },
  ): string | null {
    const state = this.state(flowId);
    if (!state) return null;
    const cols = state.meta.columns.length;
    const speech = Math.trunc(opts.speech);
    if (speech < 0 || speech >= cols) return null;
    if (opts.parentId !== null) {
      const parent = state.entries.get(opts.parentId);
      if (!parent || parent.speech >= speech) return null;
    }
    const key = opts.parentId ?? ROOT;
    const siblings = state.kids.get(key) ?? [];
    const index = clampIndex(opts.index ?? siblings.length, siblings.length);
    const entry: FlowEntry = { id: createEntryId(), speech, parentId: opts.parentId, order: index, text: opts.text ?? '' };
    if (opts.gapBefore && opts.gapBefore > 0) entry.gapBefore = Math.trunc(opts.gapBefore);
    if (opts.bold) entry.bold = true;
    if (opts.sourceHeadingId) entry.sourceHeadingId = opts.sourceHeadingId;
    const focusBefore = this.neighbourFocus(state, key, index);
    const doInsert = (): void => {
      this.attach(state, entry, key, index);
      this.structureChanged(state);
    };
    const doRemove = (): void => {
      this.detach(state, entry.id);
      this.structureChanged(state);
    };
    this.sealed = true;
    doInsert();
    this.commit({
      undo: doRemove,
      redo: doInsert,
      before: 0,
      after: 0,
      at: this.now(),
      focusUndo: focusBefore,
      focusRedo: { flowId, entryId: entry.id },
      insertedId: entry.id,
    });
    this.touch();
    return entry.id;
  }

  /** A new entry after `entryId`, in the same speech, answering the same entry. */
  insertSiblingAfter(flowId: string, entryId: string, text = ''): string | null {
    const entry = this.entry(flowId, entryId);
    if (!entry) return null;
    const siblings = this.children(flowId, entry.parentId);
    return this.insertEntry(flowId, {
      parentId: entry.parentId,
      speech: entry.speech,
      index: siblings.indexOf(entryId) + 1,
      text,
    });
  }

  /** A new answer to `entryId` in the next speech, after its other answers. */
  insertAnswer(flowId: string, entryId: string, text = ''): string | null {
    const entry = this.entry(flowId, entryId);
    const state = this.state(flowId);
    if (!entry || !state || entry.speech + 1 >= state.meta.columns.length) return null;
    return this.insertEntry(flowId, { parentId: entryId, speech: entry.speech + 1, text });
  }

  /** A new entry typed at an empty grid position. Keeps it on that row
   *  when the row is free, without moving the entries below it. */
  createAt(flowId: string, row: number, col: number, text = '', opts: { split?: boolean } = {}): string | null {
    const state = this.state(flowId);
    if (!state || col < 0 || col >= state.meta.columns.length || row < 0) return null;
    const layout = this.layout(flowId);
    const parentId = ownerForPosition(layout, row, col);
    const key = parentId ?? ROOT;
    const siblings = state.kids.get(key) ?? [];
    if (opts.split !== false) {
      const split = this.splitAt(state, layout, siblings, parentId, row, col, text);
      if (split !== undefined) return split;
    }
    let index = siblings.length;
    for (let i = 0; i < siblings.length; i += 1) {
      const sibRow = layout.rowOf.get(siblings[i]!) ?? 0;
      if (sibRow > row) {
        index = i;
        break;
      }
    }
    const prevId = index > 0 ? siblings[index - 1] : undefined;
    const expected = prevId
      ? layout.blockEnd.get(prevId) ?? 0
      : parentId
        ? layout.rowOf.get(parentId) ?? 0
        : 0;
    const gap = Math.max(0, row - expected);
    const start = expected + gap;
    const nextId = siblings[index];
    const next = nextId ? state.entries.get(nextId) : undefined;
    const nextOldGap = next?.gapBefore ?? 0;
    const nextNewGap = next ? Math.max(0, (layout.rowOf.get(next.id) ?? 0) - (start + 1)) : 0;

    this.beginBatch();
    try {
      const id = this.insertEntry(flowId, { parentId, speech: col, index, text, gapBefore: gap });
      if (id && next && nextNewGap !== nextOldGap) this.setGap(flowId, next.id, nextNewGap);
      return id;
    } finally {
      this.endBatch();
    }
  }

  /**
   * Typing into an empty cell that lies inside another entry's block (a
   * 1AC cell beside a 1NC answer, a 1NC cell left of a 2AR line): the
   * tree has no free slot there, so a plain insert would land below the
   * block and the text would jump. Instead the new entry takes that row
   * and adopts what sits at or below it in later speeches, the way a grid
   * reads (a cell answers the nearest cell to its left, at or above it):
   *
   * - a sibling starting on this row in a later speech becomes the new
   *   entry's answer;
   * - a sibling that started above keeps its rows above; its answers on
   *   this row and below now answer the new entry.
   *
   * Gaps are recomputed so every existing entry keeps its row. One undo
   * step, one structure event. Returns undefined when the row is free
   * (the caller's plain insert keeps it in place).
   */
  private splitAt(
    state: SheetState,
    layout: FlowLayout,
    siblings: readonly string[],
    parentId: string | null,
    row: number,
    col: number,
    text: string,
  ): string | null | undefined {
    const coverIndex = siblings.findIndex((id) => {
      const r = layout.rowOf.get(id);
      const end = layout.blockEnd.get(id);
      return r !== undefined && end !== undefined && r <= row && row < end;
    });
    if (coverIndex < 0) return undefined;
    const coverId = siblings[coverIndex]!;
    const cover = state.entries.get(coverId);
    const coverRow = layout.rowOf.get(coverId) ?? 0;
    if (!cover || cover.speech < col || (coverRow === row && cover.speech === col)) return undefined;

    const entry: FlowEntry = { id: createEntryId(), speech: col, parentId, order: 0, text };
    const adopt: Array<{ id: string; gap: number }> = [];
    let index: number;
    let gap: number;
    let next: { id: string; gap: number } | null = null;
    if (coverRow === row) {
      // The new entry takes the sibling's slot; the sibling answers it.
      index = coverIndex;
      gap = cover.gapBefore ?? 0;
      adopt.push({ id: coverId, gap: 0 });
    } else {
      // Cut the sibling's block at `row`: answers starting there or below
      // move to the new entry (pre-order is row order).
      const moved: string[] = [];
      const cut = (id: string): number => {
        let end = (layout.rowOf.get(id) ?? 0) + 1;
        for (const childId of state.kids.get(id) ?? []) {
          const r = layout.rowOf.get(childId);
          if (r === undefined) continue;
          if (r >= row) {
            moved.push(childId);
            continue;
          }
          const childEnd = layout.blockEnd.get(childId) ?? r + 1;
          end = Math.max(end, childEnd > row ? cut(childId) : childEnd);
        }
        return end;
      };
      const coverEnd = cut(coverId);
      index = coverIndex + 1;
      gap = Math.max(0, row - coverEnd);
      let cursor = row;
      for (const id of moved) {
        const r = layout.rowOf.get(id) ?? cursor;
        adopt.push({ id, gap: Math.max(0, r - cursor) });
        cursor = layout.blockEnd.get(id) ?? r + 1;
      }
      const newEnd = Math.max(row + 1, cursor);
      const nextId = siblings[coverIndex + 1];
      if (nextId) {
        const nextGap = Math.max(0, (layout.rowOf.get(nextId) ?? newEnd) - newEnd);
        if (nextGap !== (state.entries.get(nextId)?.gapBefore ?? 0)) next = { id: nextId, gap: nextGap };
      }
    }
    if (gap > 0) entry.gapBefore = gap;

    const key = parentId ?? ROOT;
    const undoMoves: Array<{ id: string; key: string; index: number; parentId: string | null; gap: number }> = [];
    const nextOldGap = next ? state.entries.get(next.id)?.gapBefore ?? 0 : 0;
    const setGap = (e: FlowEntry | undefined, value: number): void => {
      if (!e) return;
      if (value > 0) e.gapBefore = value;
      else delete e.gapBefore;
    };
    const apply = (): void => {
      this.attach(state, entry, key, index);
      const own = state.kids.get(entry.id) ?? [];
      undoMoves.length = 0;
      for (const move of adopt) {
        const e = state.entries.get(move.id);
        if (!e) continue;
        const fromKey = e.parentId ?? ROOT;
        const list = state.kids.get(fromKey) ?? [];
        const at = list.indexOf(move.id);
        if (at >= 0) list.splice(at, 1);
        undoMoves.push({ id: move.id, key: fromKey, index: at, parentId: e.parentId, gap: e.gapBefore ?? 0 });
        own.push(move.id);
        e.parentId = entry.id;
        setGap(e, move.gap);
      }
      state.kids.set(entry.id, own);
      if (next) setGap(state.entries.get(next.id), next.gap);
      this.structureChanged(state);
    };
    const revert = (): void => {
      if (next) setGap(state.entries.get(next.id), nextOldGap);
      for (let i = undoMoves.length - 1; i >= 0; i -= 1) {
        const move = undoMoves[i]!;
        const e = state.entries.get(move.id);
        if (!e) continue;
        const list = state.kids.get(move.key) ?? [];
        if (move.index >= 0) list.splice(clampIndex(move.index, list.length), 0, move.id);
        state.kids.set(move.key, list);
        e.parentId = move.parentId;
        setGap(e, move.gap);
      }
      state.kids.delete(entry.id);
      this.detach(state, entry.id);
      this.structureChanged(state);
    };
    const focusBefore = this.neighbourFocus(state, key, index);
    this.sealed = true;
    apply();
    this.commit({
      undo: revert,
      redo: apply,
      before: 0,
      after: 0,
      at: this.now(),
      focusUndo: focusBefore,
      focusRedo: { flowId: state.meta.id, entryId: entry.id },
      insertedId: entry.id,
    });
    this.touch();
    return entry.id;
  }

  /** Delete an entry and its answers. */
  deleteEntry(flowId: string, entryId: string): boolean {
    const state = this.state(flowId);
    const entry = state?.entries.get(entryId);
    if (!state || !entry) return false;
    const key = entry.parentId ?? ROOT;
    const siblings = state.kids.get(key) ?? [];
    const index = siblings.indexOf(entryId);
    const focusAfter =
      siblings[index + 1] ?? siblings[index - 1] ?? entry.parentId ?? null;
    let removed: RemovedSubtree | null = null;
    const doRemove = (): void => {
      removed = this.removeSubtree(state, entryId);
      this.structureChanged(state);
    };
    const doRestore = (): void => {
      if (removed) this.restoreSubtree(state, removed);
      this.structureChanged(state);
    };
    this.sealed = true;
    doRemove();
    this.commit({
      undo: doRestore,
      redo: doRemove,
      before: 0,
      after: 0,
      at: this.now(),
      focusUndo: { flowId, entryId },
      focusRedo: { flowId, entryId: focusAfter },
    });
    this.touch();
    return true;
  }

  /** Move an entry up (-1) or down (+1) among its siblings. */
  moveEntry(flowId: string, entryId: string, delta: number): boolean {
    const state = this.state(flowId);
    const entry = state?.entries.get(entryId);
    if (!state || !entry || !delta) return false;
    const key = entry.parentId ?? ROOT;
    const siblings = state.kids.get(key) ?? [];
    const from = siblings.indexOf(entryId);
    const to = from + Math.sign(delta);
    if (from < 0 || to < 0 || to >= siblings.length) return false;
    const swap = (a: number, b: number): void => {
      const list = state.kids.get(key);
      if (!list) return;
      const tmp = list[a]!;
      list[a] = list[b]!;
      list[b] = tmp;
      this.structureChanged(state);
    };
    this.sealed = true;
    swap(from, to);
    this.commit({
      undo: () => swap(to, from),
      redo: () => swap(from, to),
      before: 0,
      after: 0,
      at: this.now(),
      focusUndo: { flowId, entryId },
      focusRedo: { flowId, entryId },
    });
    this.touch();
    return true;
  }

  // ── marks ────────────────────────────────────────────────────────────

  toggleBold(flowId: string, entryIds: readonly string[]): void {
    const state = this.state(flowId);
    if (!state) return;
    const entries = entryIds.map((id) => state.entries.get(id)).filter((e): e is FlowEntry => !!e);
    if (entries.length === 0) return;
    const bold = !entries.every((e) => e.bold === true);
    const previous = entries.map((e) => e.bold === true);
    const apply = (values: readonly boolean[]): void => {
      entries.forEach((e, i) => {
        if (values[i]) e.bold = true;
        else delete e.bold;
        this.emitEntry(flowId, e.id);
      });
    };
    this.sealed = true;
    apply(entries.map(() => bold));
    this.commit({
      undo: () => apply(previous),
      redo: () => apply(entries.map(() => bold)),
      before: 0,
      after: 0,
      at: this.now(),
      focusUndo: { flowId, entryId: entries[0]!.id },
      focusRedo: { flowId, entryId: entries[0]!.id },
    });
    this.touch();
  }

  /** Toggle a status mark (setting the same mark again clears it). */
  toggleStatus(flowId: string, entryId: string, status: FlowEntryStatus): void {
    const state = this.state(flowId);
    const entry = state?.entries.get(entryId);
    if (!state || !entry) return;
    const previous = entry.status;
    const next = previous === status ? undefined : status;
    const apply = (value: FlowEntryStatus | undefined): void => {
      if (value) entry.status = value;
      else delete entry.status;
      // `conceded` changes the unanswered set.
      state.layout = null;
      this.emitEntry(flowId, entryId);
    };
    this.sealed = true;
    apply(next);
    this.commit({
      undo: () => apply(previous),
      redo: () => apply(next),
      before: 0,
      after: 0,
      at: this.now(),
      focusUndo: { flowId, entryId },
      focusRedo: { flowId, entryId },
    });
    this.touch();
  }

  // ── clipboard ────────────────────────────────────────────────────────

  /** An entry and its answers as TSV (its block of the grid). */
  copyAsTsv(flowId: string, entryId: string): string {
    const state = this.state(flowId);
    if (!state) return '';
    const layout = this.layout(flowId);
    const row = layout.rowOf.get(entryId);
    const col = layout.colOf.get(entryId);
    if (row === undefined || col === undefined) return '';
    const end = layout.blockEnd.get(entryId) ?? row + 1;
    const lines: string[] = [];
    for (let r = row; r < end; r += 1) {
      const values: string[] = [];
      for (let c = col; c < layout.colCount; c += 1) {
        const id = layout.at(r, c);
        // Only this entry's block: cells in its column below it belong to it
        // only when they are its descendants (never in practice).
        values.push(id ? cleanTsvCell(state.entries.get(id)?.text ?? '') : '');
      }
      while (values.length > 1 && values[values.length - 1] === '') values.pop();
      lines.push(values.join('\t'));
    }
    return lines.join('\n');
  }

  /**
   * Paste TSV as entries. Each line is a row and each tab a later speech,
   * read the way a grid is (a cell answers the nearest cell to its left).
   * After a selected entry the new entries follow it as siblings;
   * at an empty position they start there. One undo step.
   */
  pasteTsv(flowId: string, anchor: { row: number; col: number; entryId: string | null }, tsv: string): string[] {
    const state = this.state(flowId);
    if (!state) return [];
    const cols = state.meta.columns.length;
    const lines = String(tsv ?? '')
      .replace(/\r\n?/g, '\n')
      .replace(/\n+$/, '')
      .split('\n');
    const startCol = anchor.entryId ? (state.entries.get(anchor.entryId)?.speech ?? anchor.col) : anchor.col;
    const width = Math.max(1, cols - startCol);
    const rows = lines.map((line) => {
      const parts = line.split('\t');
      if (parts.length > width) parts.splice(width - 1, parts.length, parts.slice(width - 1).filter(Boolean).join(' '));
      return parts.map((text) => ({ id: '', text }));
    });
    const mini = gridToModel({ rows, columns: Array.from({ length: width }, (_, i) => ({ id: `c${i}`, label: `c${i}` })) });
    if (mini.length === 0) return [];
    for (const entry of mini) {
      entry.speech += startCol;
      delete entry.gapBefore;
    }
    const miniRoots = mini.filter((e) => e.parentId === null);
    const created: string[] = [];
    this.beginBatch();
    try {
      let parentId: string | null;
      let index: number;
      if (anchor.entryId && state.entries.has(anchor.entryId)) {
        const sel = state.entries.get(anchor.entryId)!;
        parentId = sel.parentId;
        index = (state.kids.get(parentId ?? ROOT) ?? []).indexOf(sel.id) + 1;
      } else {
        // Same placement as typing at that spot.
        const first = miniRoots[0]!;
        // A single cell takes the row like typing does (even inside another
        // block); a multi-cell block keeps its shape, placed as before.
        const id = this.createAt(flowId, anchor.row, first.speech, first.text, { split: mini.length === 1 });
        if (!id) return [];
        this.copyStyle(state, first, id);
        created.push(id);
        this.graftChildren(state, mini, first.id, id, created);
        const placed = state.entries.get(id)!;
        parentId = placed.parentId;
        index = (state.kids.get(parentId ?? ROOT) ?? []).indexOf(id) + 1;
        miniRoots.shift();
      }
      for (const root of miniRoots) {
        const parent = parentId ? state.entries.get(parentId) : undefined;
        if (parent && parent.speech >= root.speech) {
          // Cannot answer from an equal speech: start a new argument.
          parentId = null;
          index = state.kids.get(ROOT)?.length ?? 0;
        }
        const id = this.insertEntry(flowId, { parentId, speech: root.speech, index, text: root.text });
        if (!id) continue;
        this.copyStyle(state, root, id);
        created.push(id);
        this.graftChildren(state, mini, root.id, id, created);
        index += 1;
      }
    } finally {
      this.endBatch();
    }
    return created;
  }

  // ── cell ranges ──────────────────────────────────────────────────────

  /** The cells of a grid rectangle (inclusive), as a clip. */
  clipRange(flowId: string, rect: CellRect, shape: FlowClip['shape'] = 'range'): FlowClip {
    const state = this.state(flowId);
    const cells: (FlowClipCell | null)[][] = [];
    if (!state) return { v: 1, shape, cells: [[null]] };
    const layout = this.layout(flowId);
    for (let r = rect.top; r <= rect.bottom; r += 1) {
      const row: (FlowClipCell | null)[] = [];
      for (let c = rect.left; c <= rect.right; c += 1) {
        const id = layout.at(r, c);
        const entry = id ? state.entries.get(id) : undefined;
        if (!entry) {
          row.push(null);
          continue;
        }
        const cell: FlowClipCell = { text: entry.text };
        if (entry.bold) cell.bold = true;
        if (entry.italic) cell.italic = true;
        if (entry.underline) cell.underline = true;
        if (entry.status) cell.status = entry.status;
        row.push(cell);
      }
      cells.push(row);
    }
    return { v: 1, shape, cells };
  }

  /** An entry and its answers (its block of the grid), as a clip. */
  clipBlock(flowId: string, entryId: string): FlowClip | null {
    const layout = this.layout(flowId);
    const row = layout.rowOf.get(entryId);
    const col = layout.colOf.get(entryId);
    if (row === undefined || col === undefined) return null;
    const end = layout.blockEnd.get(entryId) ?? row + 1;
    return this.clipRange(flowId, { top: row, left: col, bottom: end - 1, right: layout.colCount - 1 }, 'block');
  }

  /**
   * Clear every cell in a rectangle, as one undo step. An entry goes when
   * all its answers are in the rectangle too; one with answers outside it
   * keeps them and only loses its text (as Delete does on one entry).
   * Returns how many entries changed.
   */
  clearRange(flowId: string, rect: CellRect): number {
    const state = this.state(flowId);
    if (!state) return 0;
    const layout = this.layout(flowId);
    const inside = new Set<string>();
    for (let r = rect.top; r <= rect.bottom; r += 1) {
      for (let c = rect.left; c <= rect.right; c += 1) {
        const id = layout.at(r, c);
        if (id) inside.add(id);
      }
    }
    if (inside.size === 0) return 0;
    const allInside = (id: string): boolean =>
      (state.kids.get(id) ?? []).every((kid) => inside.has(kid) && allInside(kid));
    let changed = 0;
    this.sealed = true;
    this.transact(() => {
      // Pre-order: a parent is seen before its answers.
      for (const id of layout.order) {
        if (!inside.has(id) || !state.entries.has(id)) continue;
        if (allInside(id)) {
          if (this.deleteEntry(flowId, id)) changed += 1;
        } else if (state.entries.get(id)!.text !== '') {
          this.setText(flowId, id, '');
          changed += 1;
        }
      }
    });
    this.sealed = true;
    return changed;
  }

  /**
   * Paste a clip cell for cell, its top-left at (row, col), as one undo
   * step. A cell with text writes over the entry at its position or makes
   * one there the way typing does (rows grow as needed); empty cells leave
   * the position alone. Columns past the sheet's last speech join the last
   * one. Returns the rectangle written and the entries it touched.
   */
  pasteRange(flowId: string, row: number, col: number, clip: FlowClip): { rect: CellRect; entryIds: string[] } | null {
    const state = this.state(flowId);
    if (!state) return null;
    const cols = state.meta.columns.length;
    const startRow = Math.max(0, Math.trunc(row));
    const startCol = Math.max(0, Math.min(cols - 1, Math.trunc(col)));
    const room = cols - startCol;
    const rows = clip.cells.slice(0, MAX_CLIP_ROWS).map((cells) => {
      if (cells.length <= room) return cells;
      const kept = cells.slice(0, room - 1);
      const rest = cells.slice(room - 1).filter((c): c is FlowClipCell => Boolean(c && c.text));
      kept.push(rest.length ? { ...rest[0]!, text: rest.map((c) => c.text).join(' ') } : null);
      return kept;
    });
    const width = Math.max(1, ...rows.map((r) => r.length));
    const entryIds: string[] = [];
    this.sealed = true;
    this.transact(() => {
      rows.forEach((cells, i) => {
        cells.forEach((cell, j) => {
          if (!cell || !cell.text) return;
          const r = startRow + i;
          const c = startCol + j;
          if (r > MAX_LAYOUT_ROWS) return;
          const existing = this.layout(flowId).at(r, c);
          let id: string | null = existing;
          if (existing) {
            this.setText(flowId, existing, cell.text);
            this.setStyle(flowId, existing, cell);
          } else {
            id = this.createAt(flowId, r, c, cell.text);
            const entry = id ? state.entries.get(id) : undefined;
            if (entry) {
              // Inserted in this step: undo takes the entry away whole.
              if (cell.bold) entry.bold = true;
              if (cell.italic) entry.italic = true;
              if (cell.underline) entry.underline = true;
              if (cell.status) entry.status = cell.status;
              if (cell.status) state.layout = null;
            }
          }
          if (id) entryIds.push(id);
        });
      });
    });
    this.sealed = true;
    if (entryIds.length > 0) this.emit({ type: 'structure', flowId });
    return {
      rect: { top: startRow, left: startCol, bottom: startRow + rows.length - 1, right: startCol + width - 1 },
      entryIds,
    };
  }

  /** Set an entry's marks (bold, italic, underline, status) to a cell's, undoably. */
  private setStyle(flowId: string, entryId: string, style: Omit<FlowClipCell, 'text'>): void {
    const state = this.state(flowId);
    const entry = state?.entries.get(entryId);
    if (!state || !entry) return;
    type Marks = Pick<FlowEntry, 'bold' | 'italic' | 'underline' | 'status'>;
    const read = (): Marks => ({
      bold: entry.bold,
      italic: entry.italic,
      underline: entry.underline,
      status: entry.status,
    });
    const previous = read();
    const next: Marks = {
      bold: style.bold || undefined,
      italic: style.italic || undefined,
      underline: style.underline || undefined,
      status: style.status,
    };
    if (
      Boolean(previous.bold) === Boolean(next.bold) &&
      Boolean(previous.italic) === Boolean(next.italic) &&
      Boolean(previous.underline) === Boolean(next.underline) &&
      previous.status === next.status
    ) {
      return;
    }
    const apply = (marks: Marks): void => {
      for (const key of ['bold', 'italic', 'underline'] as const) {
        if (marks[key]) entry[key] = true;
        else delete entry[key];
      }
      if (marks.status) entry.status = marks.status;
      else delete entry.status;
      state.layout = null;
      this.emitEntry(flowId, entryId);
    };
    apply(next);
    this.commit({
      undo: () => apply(previous),
      redo: () => apply(next),
      before: 0,
      after: 0,
      at: this.now(),
      focusUndo: { flowId, entryId },
      focusRedo: { flowId, entryId },
    });
    this.touch();
  }

  // ── sheets ───────────────────────────────────────────────────────────

  addSheet(side: FlowSide, title?: string): string {
    const count = this.sheetList.filter((s) => s.meta.side === side).length + 1;
    const named = String(title ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const sheet = createSheet(this.meta.format, side, named || `${side === 'neg' ? 'NEG' : 'AFF'} ${count}`);
    const state = makeState(sheet, []);
    const index = this.sheetList.length;
    const add = (): void => {
      this.sheetList.splice(index, 0, state);
      this.emit({ type: 'sheets' });
    };
    const remove = (): void => {
      this.sheetList = this.sheetList.filter((s) => s !== state);
      this.emit({ type: 'sheets' });
    };
    this.sealed = true;
    add();
    this.commit({
      undo: remove,
      redo: add,
      before: 0,
      after: 0,
      at: this.now(),
      focusUndo: null,
      focusRedo: { flowId: sheet.id, entryId: null },
    });
    this.touch();
    return sheet.id;
  }

  /** Copy a sheet (its speeches and every entry, with fresh ids) to just
   *  after it, as one undo step. Returns the copy's id, or null. */
  duplicateSheet(flowId: string, title?: string): string | null {
    const index = this.sheetList.findIndex((s) => s.meta.id === flowId);
    if (index < 0) return null;
    const source = this.sheetList[index]!;
    const named = String(title ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const fresh = createSheet(this.meta.format, source.meta.side, named || `${source.meta.title} copy`.slice(0, 80));
    const sheet: FlowSheet = {
      ...fresh,
      columns: source.meta.columns.map((column, i) => ({ id: fresh.columns[i]?.id ?? `${column.id}-copy`, label: column.label })),
    };
    const ids = new Map<string, string>();
    for (const id of source.entries.keys()) ids.set(id, createEntryId());
    // Sibling order lives in `kids`; write it back into `order` so the
    // copy's tree is rebuilt in the same order.
    const order = new Map<string, number>();
    for (const list of source.kids.values()) list.forEach((id, i) => order.set(id, i));
    const entries: FlowEntry[] = [...source.entries.values()].map((entry) => ({
      ...entry,
      id: ids.get(entry.id)!,
      parentId: entry.parentId ? (ids.get(entry.parentId) ?? null) : null,
      order: order.get(entry.id) ?? entry.order,
    }));
    const state = makeState(sheet, entries);
    const at = index + 1;
    const add = (): void => {
      this.sheetList.splice(Math.min(at, this.sheetList.length), 0, state);
      this.emit({ type: 'sheets' });
    };
    const remove = (): void => {
      this.sheetList = this.sheetList.filter((s) => s !== state);
      this.emit({ type: 'sheets' });
    };
    this.sealed = true;
    add();
    this.commit({
      undo: remove,
      redo: add,
      before: 0,
      after: 0,
      at: this.now(),
      focusUndo: { flowId, entryId: null },
      focusRedo: { flowId: sheet.id, entryId: null },
    });
    this.touch();
    return sheet.id;
  }

  deleteSheet(flowId: string): boolean {
    if (this.sheetList.length <= 1) return false;
    const index = this.sheetList.findIndex((s) => s.meta.id === flowId);
    if (index < 0) return false;
    const state = this.sheetList[index]!;
    const neighbour = this.sheetList[index + 1] ?? this.sheetList[index - 1];
    const remove = (): void => {
      this.sheetList = this.sheetList.filter((s) => s !== state);
      this.emit({ type: 'sheets' });
    };
    const restore = (): void => {
      this.sheetList.splice(Math.min(index, this.sheetList.length), 0, state);
      this.emit({ type: 'sheets' });
    };
    this.sealed = true;
    remove();
    this.commit({
      undo: restore,
      redo: remove,
      before: 0,
      after: 0,
      at: this.now(),
      focusUndo: { flowId, entryId: null },
      focusRedo: neighbour ? { flowId: neighbour.meta.id, entryId: null } : null,
    });
    this.touch();
    return true;
  }

  /** Rename a sheet (undoable). False when the name is blank or unchanged. */
  renameSheet(flowId: string, title: string): boolean {
    const state = this.state(flowId);
    if (!state) return false;
    const next = String(title ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const prev = state.meta.title;
    if (!next || next === prev) return false;
    const set = (value: string): void => {
      state.meta = { ...state.meta, title: value };
      this.emit({ type: 'sheets' });
    };
    this.sealed = true;
    set(next);
    this.commit({
      undo: () => set(prev),
      redo: () => set(next),
      before: 0,
      after: 0,
      at: this.now(),
      focusUndo: { flowId, entryId: null },
      focusRedo: { flowId, entryId: null },
    });
    this.touch();
    return true;
  }

  reorderSheet(flowId: string, targetIndex: number): boolean {
    const from = this.sheetList.findIndex((s) => s.meta.id === flowId);
    if (from < 0) return false;
    const to = clampIndex(targetIndex, this.sheetList.length - 1);
    if (from === to) return false;
    const move = (a: number, b: number): void => {
      const [state] = this.sheetList.splice(a, 1);
      if (state) this.sheetList.splice(b, 0, state);
      this.emit({ type: 'sheets' });
    };
    this.sealed = true;
    move(from, to);
    this.commit({
      undo: () => move(to, from),
      redo: () => move(from, to),
      before: 0,
      after: 0,
      at: this.now(),
      focusUndo: { flowId, entryId: null },
      focusRedo: { flowId, entryId: null },
    });
    this.touch();
    return true;
  }

  // ── settings ─────────────────────────────────────────────────────────

  setZoom(percent: number): void {
    const next = clampZoomPercent(percent);
    if (next === this.meta.settings.zoomPercent) return;
    this.meta = { ...this.meta, settings: { ...this.meta.settings, zoomPercent: next } };
    // Saved with the file, so it dirties it; not an undo step.
    this.currentVersion = ++this.versionCounter;
    this.touch();
    this.emit({ type: 'settings' });
  }

  // ── undo ─────────────────────────────────────────────────────────────

  undo(): FlowFocus | null {
    const record = this.undoStack.pop();
    if (!record) return null;
    this.sealed = true;
    record.undo();
    this.redoStack.push(record);
    this.currentVersion = record.before;
    this.touch();
    return record.focusUndo;
  }

  redo(): FlowFocus | null {
    const record = this.redoStack.pop();
    if (!record) return null;
    this.sealed = true;
    record.redo();
    this.undoStack.push(record);
    this.currentVersion = record.after;
    this.touch();
    return record.focusRedo;
  }

  /**
   * Drop an entry that was just inserted and never filled (Escape on a new
   * empty entry): takes the insertion off the undo stack instead of
   * recording a delete, so undo never brings back an empty entry. Falls
   * back to a normal delete. Returns whether the entry is gone.
   */
  discardEmpty(flowId: string, entryId: string): boolean {
    const entry = this.entry(flowId, entryId);
    if (!entry || hasText(entry.text)) return false;
    const depth = this.freshDepth(flowId, entryId);
    if (depth > 0) {
      // Undoing the insertion (and the entry's own typing above it, now
      // erased) also hands back any answers it adopted (splitAt).
      this.sealed = true;
      let before = this.currentVersion;
      for (let i = 0; i < depth; i += 1) {
        const record = this.undoStack.pop()!;
        record.undo();
        before = record.before;
      }
      this.currentVersion = before;
      this.touch();
      return true;
    }
    if (this.children(flowId, entryId).length > 0) return false;
    return this.deleteEntry(flowId, entryId);
  }

  /** Whether `entryId` is empty and was just inserted: the top of the undo
   *  stack is its insertion, under only its own text edits. Such an entry
   *  can be discarded without a trace (discardEmpty), even if it adopted
   *  answers when it was typed into another block. */
  isFreshEmpty(flowId: string, entryId: string): boolean {
    const entry = this.entry(flowId, entryId);
    return !!entry && !hasText(entry.text) && this.freshDepth(flowId, entryId) > 0;
  }

  // ── internals ────────────────────────────────────────────────────────

  /** How many undo records to pop to take back `entryId`'s insertion
   *  (its own text edits on top, then the insertion); 0 if not on top. */
  private freshDepth(flowId: string, entryId: string): number {
    const textKey = `text:${flowId}:${entryId}`;
    for (let i = this.undoStack.length - 1; i >= 0; i -= 1) {
      const record = this.undoStack[i]!;
      if (record.insertedId === entryId) return this.undoStack.length - i;
      if (record.mergeKey !== textKey) return 0;
    }
    return 0;
  }

  private load(round: FlowRound): void {
    const normalized = round.flows.length > 0 ? round : normalizeRound(round);
    const entriesBySheet = roundEntries(normalized);
    this.sheetList = normalized.flows.map((sheet) => makeState(sheet, entriesBySheet.get(sheet.id) ?? []));
    this.roundCache = null;
  }

  private state(flowId: string): SheetState | undefined {
    for (const sheet of this.sheetList) if (sheet.meta.id === flowId) return sheet;
    return undefined;
  }

  private applyText(flowId: string, entryId: string, text: string): void {
    const entry = this.entry(flowId, entryId);
    if (!entry) return;
    entry.text = text;
    this.emit({ type: 'text', flowId, entryId });
  }

  private setGap(flowId: string, entryId: string, gap: number): void {
    const state = this.state(flowId);
    const entry = state?.entries.get(entryId);
    if (!state || !entry) return;
    const previous = entry.gapBefore ?? 0;
    const apply = (value: number): void => {
      if (value > 0) entry.gapBefore = value;
      else delete entry.gapBefore;
      this.structureChanged(state);
    };
    apply(gap);
    this.commit({
      undo: () => apply(previous),
      redo: () => apply(gap),
      before: 0,
      after: 0,
      at: this.now(),
      focusUndo: null,
      focusRedo: null,
    });
  }

  private copyStyle(state: SheetState, from: FlowEntry, toId: string): void {
    const to = state.entries.get(toId);
    if (!to) return;
    if (from.bold) to.bold = true;
    if (from.italic) to.italic = true;
    if (from.underline) to.underline = true;
  }

  private graftChildren(
    state: SheetState,
    mini: readonly FlowEntry[],
    miniParentId: string,
    realParentId: string,
    created: string[],
  ): void {
    for (const child of mini.filter((e) => e.parentId === miniParentId)) {
      const id = this.insertEntry(state.meta.id, { parentId: realParentId, speech: child.speech, text: child.text });
      if (!id) continue;
      this.copyStyle(state, child, id);
      created.push(id);
      this.graftChildren(state, mini, child.id, id, created);
    }
  }

  private neighbourFocus(state: SheetState, key: string, index: number): FlowFocus {
    const siblings = state.kids.get(key) ?? [];
    return {
      flowId: state.meta.id,
      entryId: siblings[index - 1] ?? siblings[index] ?? (key === ROOT ? null : key),
    };
  }

  private attach(state: SheetState, entry: FlowEntry, key: string, index: number): void {
    state.entries.set(entry.id, entry);
    const list = state.kids.get(key) ?? [];
    list.splice(clampIndex(index, list.length), 0, entry.id);
    state.kids.set(key, list);
  }

  private detach(state: SheetState, entryId: string): void {
    const entry = state.entries.get(entryId);
    if (!entry) return;
    const list = state.kids.get(entry.parentId ?? ROOT);
    if (list) {
      const i = list.indexOf(entryId);
      if (i >= 0) list.splice(i, 1);
    }
    state.entries.delete(entryId);
  }

  private removeSubtree(state: SheetState, entryId: string): RemovedSubtree | null {
    const entry = state.entries.get(entryId);
    if (!entry) return null;
    const parentKey = entry.parentId ?? ROOT;
    const index = (state.kids.get(parentKey) ?? []).indexOf(entryId);
    const entries: FlowEntry[] = [];
    const kids = new Map<string, string[]>();
    const collect = (id: string): void => {
      const e = state.entries.get(id);
      if (!e) return;
      entries.push(e);
      const children = state.kids.get(id);
      if (children) {
        kids.set(id, children.slice());
        for (const child of children) collect(child);
      }
    };
    collect(entryId);
    const list = state.kids.get(parentKey);
    if (list && index >= 0) list.splice(index, 1);
    for (const e of entries) {
      state.entries.delete(e.id);
      state.kids.delete(e.id);
    }
    return { entries, kids, parentKey, index };
  }

  private restoreSubtree(state: SheetState, removed: RemovedSubtree): void {
    for (const e of removed.entries) state.entries.set(e.id, e);
    for (const [id, children] of removed.kids) state.kids.set(id, children.slice());
    const list = state.kids.get(removed.parentKey) ?? [];
    list.splice(clampIndex(removed.index, list.length), 0, removed.entries[0]!.id);
    state.kids.set(removed.parentKey, list);
  }

  private structureChanged(state: SheetState): void {
    state.layout = null;
    this.emit({ type: 'structure', flowId: state.meta.id });
  }

  private emitEntry(flowId: string, entryId: string): void {
    this.emit({ type: 'entry', flowId, entryId });
  }

  private beginBatch(): void {
    this.batchDepth += 1;
    if (this.batch) return;
    this.batch = [];
  }

  private endBatch(): void {
    // Nested batches (createAt inside transact) close with the outermost.
    this.batchDepth = Math.max(0, this.batchDepth - 1);
    if (this.batchDepth > 0) return;
    const records = this.batch;
    this.batch = null;
    if (!records || records.length === 0) return;
    if (records.length === 1) {
      this.pushRecord(records[0]!);
      return;
    }
    const first = records[0]!;
    const last = records[records.length - 1]!;
    this.pushRecord({
      undo: () => {
        for (let i = records.length - 1; i >= 0; i -= 1) records[i]!.undo();
      },
      redo: () => {
        for (const r of records) r.redo();
      },
      before: first.before,
      after: last.after,
      at: last.at,
      focusUndo: first.focusUndo,
      focusRedo: last.focusRedo ?? first.focusRedo,
      ...(first.insertedId && records.slice(1).every((r) => !r.insertedId) ? { insertedId: first.insertedId } : {}),
    });
  }

  private commit(record: UndoRecord): void {
    record.before = this.currentVersion;
    this.currentVersion = ++this.versionCounter;
    record.after = this.currentVersion;
    if (this.batch) {
      this.batch.push(record);
      return;
    }
    this.pushRecord(record);
  }

  private pushRecord(record: UndoRecord): void {
    this.undoStack.push(record);
    if (this.undoStack.length > 500) this.undoStack.shift();
    this.redoStack = [];
  }

  private touch(): void {
    this.gen += 1;
    this.lastEditAt = this.now();
  }

  private emit(event: FlowStoreEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

function stripFlows(round: FlowRound): Omit<FlowRound, 'flows'> {
  const { flows: _flows, argumentModel: _model, ...rest } = round;
  void _flows;
  void _model;
  return { ...rest, settings: { ...round.settings } };
}

function makeState(sheet: FlowSheet, entries: FlowEntry[]): SheetState {
  const { rows: _rows, ...meta } = sheet;
  void _rows;
  const tree = new EntryTree(entries, sheet.columns.length);
  const state: SheetState = {
    meta,
    entries: tree.byId,
    kids: tree.kids,
    layout: null,
    tree: {
      get roots() {
        return state.kids.get(ROOT) ?? [];
      },
      childrenOf: (id) => state.kids.get(id) ?? [],
      get: (id) => state.entries.get(id),
    },
  };
  if (!state.kids.has(ROOT)) state.kids.set(ROOT, []);
  return state;
}

function clampIndex(index: number, max: number): number {
  const n = Math.trunc(Number(index));
  if (!Number.isFinite(n)) return max;
  return Math.max(0, Math.min(max, n));
}

function cleanTsvCell(text: string): string {
  return String(text ?? '').replace(/\t/g, ' ').replace(/[\r\n]+/g, ' ');
}

/** True when a pasted text should become entries rather than cell text. */
export function isStructuredPaste(text: string): boolean {
  const trimmed = String(text ?? '').replace(/\r\n?/g, '\n').replace(/\n+$/, '');
  return trimmed.includes('\t') || trimmed.includes('\n');
}

export { hasText };

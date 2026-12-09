/**
 * Flow sheet view: virtualized rows over a FlowStore.
 *
 * - Rows are absolutely positioned inside a body sized to the measured
 *   (or estimated) height of every row; only the rows in view (plus a
 *   margin) exist in the DOM, so a 1,000-entry flow renders ~40 rows.
 * - Store events patch just what changed: a text event rewrites one cell's
 *   text node; structure events re-place the visible rows.
 * - One textarea moves into the cell being edited. The cell's own text is
 *   kept in sync underneath it as a mirror, which gives the textarea its
 *   height with no measuring on the keystroke path.
 * - All pointer and key handling is delegated to a few root listeners.
 */
import { commandForKey, type FlowCaretEdges, type FlowCommand } from './flow-keys.js';
import { revealScrollLeft, stepSheet, tabInkTransform, tabStripEdges } from './flow-tab-strip.js';
import { FLOW_STATUS_LABEL, type FlowEntry } from './flow-schema.js';
import { isStructuredPaste, type FlowFocus, type FlowStore, type FlowStoreEvent } from './flow-store.js';
import type { FlowLayout } from './flow-layout.js';
import type { FlowSide } from './flow-types.js';
import { fillColumn, importPositions, isDefaultSheetTitle, landEntries } from './flow-integrate.js';
import type { FlowSeed, PositionSheet } from './flow-outline.js';
import {
  buildVocabulary,
  expandShorthandAt,
  flowAssistConfig,
  suggestCompletion,
  type Vocabulary,
} from './flow-assist.js';
import { ArgHints, isArgHintKey } from './flow-arg-hints.js';
import { clampRect, readClip, rectOf, rectSize, stepPoint, writeClip, type CellRect, type GridPoint } from './flow-range.js';

export type FlowDensity = 'compact' | 'comfortable';

/** Fired (bubbling, on the view's element) when the cursor moves to
 *  another speech column or sheet. */
export const FLOW_SPEECH_EVENT = 'cm-flow-speech';

export interface FlowSpeechFocus {
  flowId: string;
  col: number;
  label: string;
}

export interface FlowViewOptions {
  store: FlowStore;
  onRequestSave?: () => void;
  onConfirmDeleteSheet?: (title: string) => boolean | Promise<boolean>;
  /** The user moved to another speech column (or sheet). */
  onActiveSpeech?: (focus: FlowSpeechFocus) => void;
}

interface Cursor {
  row: number;
  col: number;
  entryId: string | null;
}

interface EditState {
  flowId: string;
  entryId: string | null;
  row: number;
  col: number;
}

/** Blank rows kept below the last entry so there is always room to click. */
const TRAILING_ROWS = 24;
const OVERSCAN_ROWS = 8;
const DENSITY_KEY = 'cm-flow-density';
const ROW_MIN_PX: Record<FlowDensity, number> = { compact: 27, comfortable: 35 };
const MARK_LETTER: Record<string, string> = { dropped: 'D', conceded: 'C', extended: 'E', turned: 'T' };
/** Row flag: a new top-level argument starts on this row (a firmer rule). */
const BAND_START = 1;
/** How long focus() keeps retrying while the Flow is not yet on screen. */
const FOCUS_RETRY_FRAMES = 30;
/** Motion: ease-out, short. Big changes (an import, a paste) skip it. */
const EASE_OUT = 'cubic-bezier(0.2, 0.8, 0.2, 1)';
const MAX_MOTION = 160;

interface RowSnapshot {
  ys: Map<string, number>;
  rowOf: ReadonlyMap<string, number>;
  quiet: boolean;
}

/** Where an answer sits among its parent's answers in the same speech;
 *  CSS draws the bracket that ties them to what they answer. */
type LinkShape = 'only' | 'first' | 'mid' | 'last';

export class FlowView {
  readonly element: HTMLElement;
  private readonly store: FlowStore;
  private readonly opts: FlowViewOptions;
  private readonly scroller: HTMLElement;
  private readonly grid: HTMLElement;
  private readonly head: HTMLElement;
  private readonly body: HTMLElement;
  private readonly tabsEl: HTMLElement;
  /** The active sheet's ink: one line that glides between tabs. */
  private readonly tabInk: HTMLElement;
  private readonly sheetsBtn: HTMLButtonElement;
  private readonly addsEl: HTMLElement;
  private readonly tabsObserver: ResizeObserver | null;
  private observedTab: HTMLElement | null = null;
  private revealedKey = '';
  private inkKey = '';
  private inkPlaced = false;
  private readonly findEl: HTMLElement;
  private readonly zoomLabel: HTMLElement;
  private readonly densityBtn: HTMLButtonElement;
  private readonly editor: HTMLTextAreaElement;
  /** Holds focus while not editing, so text that arrives without a key
   *  press (IME composition, dictation, insertText) still starts an edit. */
  private readonly sink: HTMLTextAreaElement;
  private readonly unsubscribe: () => void;
  private readonly resizeObserver: ResizeObserver | null;
  private readonly paneObserver: ResizeObserver | null;
  private paneHeight = 0;

  private activeFlowId: string;
  private cursors = new Map<string, Cursor>();
  private edit: EditState | null = null;
  /** Empty entries passed over while editing (Enter on an empty entry, or
   *  an arrow out of one). They stay as blank lines while the edit goes
   *  on; text typed below one in its column keeps it as a gap, and ending
   *  the edit drops the rest, so a run of Enters leaves no empty tail. */
  private pendingBlanks: string[] = [];
  private density: FlowDensity;
  private destroyed = false;

  // Virtualization state (active sheet only).
  private layout: FlowLayout | null = null;
  private layoutVersion = 0;
  private rowKeys: string[] = [];
  private rowBand: Uint8Array = new Uint8Array(0);
  private readonly linkShape = new Map<string, LinkShape>();
  private readonly emptyEl: HTMLElement;
  private focusRetry = 0;
  private currentHeadCol = -1;
  private heightByKey = new Map<string, number>();
  private offsets: Float64Array = new Float64Array(1);
  private offsetsDirty = true;
  private rowMin = ROW_MIN_PX.compact;
  private readonly rendered = new Map<number, HTMLElement>();
  private readonly pool: HTMLElement[] = [];
  private readonly cellByEntry = new Map<string, HTMLElement>();
  private activeCellEl: HTMLElement | null = null;
  private frame = 0;
  private findQuery = '';
  private findMatches: string[] = [];
  private labelEntry = new Map<string, string | null>();
  private dragFlowId: string | null = null;
  /** Which side gives each column's speech (active sheet). */
  private colSides: FlowSide[] = [];
  /** The last entry a send landed, so the next send continues its list
   *  while the cursor stays on it. */
  private lastLanded: { flowId: string; entryId: string } | null = null;
  /** Ghost-text completion shown after the edited text. */
  private readonly ghost: HTMLElement;
  private ghostSuffix: string | null = null;
  private vocab: Vocabulary | null = null;
  /** The last shorthand expansion, so Backspace right after undoes it. */
  private lastExpansion: { before: string; beforeCaret: number; after: string; afterCaret: number } | null = null;
  private lastSpeechKey = '';
  private renaming: { flowId: string; input: HTMLInputElement } | null = null;
  private sheetMenu: { element: HTMLElement; dispose(): void } | null = null;
  /** The active-cell ring: one element that glides between cells. */
  private readonly ring: HTMLElement;
  /** The current speech: a faint wash down its column and an ink line
   *  under its header, both sliding when the speech changes. */
  private readonly headInk: HTMLElement;
  private ringKey = '';
  private colKey = '';
  /** False until the ring / column marks have a place: the next move jumps. */
  private ringPlaced = false;
  private colPlaced = false;
  /** Entries made by typing into a blank cell: no grow-in. */
  private quietStructure = false;
  /** Argument suggestions chip + answer list (flow-arg-hints.ts). */
  readonly argHints: ArgHints;
  /** A selected rectangle of cells (drag, Shift+click, Shift+arrows). The
   *  cursor stays on the anchor; the head is the end that moves. */
  private range: { flowId: string; anchor: GridPoint; head: GridPoint } | null = null;
  /** One calm wash over the selected rectangle. */
  private readonly rangeEl: HTMLElement;
  private rangeKey = '';
  /** A mouse drag in progress: where it started, and whether it began in
   *  the open editor (text selection until it leaves the cell). */
  private drag: { flowId: string; start: GridPoint; fromEditor: boolean } | null = null;

  constructor(opts: FlowViewOptions) {
    this.opts = opts;
    this.store = opts.store;
    this.activeFlowId = this.store.sheets()[0]?.id ?? '';
    this.density = readDensity();

    const root = el('div', 'cm-flow');
    root.dataset.density = this.density;
    this.element = root;

    this.scroller = el('div', 'cm-flow-scroller');
    this.grid = el('div', 'cm-flow-grid');
    this.grid.tabIndex = -1;
    this.grid.setAttribute('role', 'grid');
    this.head = el('div', 'cm-flow-head');
    this.head.setAttribute('role', 'row');
    this.body = el('div', 'cm-flow-body');
    this.body.setAttribute('role', 'rowgroup');
    this.emptyEl = el('div', 'cm-flow-empty');
    this.emptyEl.setAttribute('aria-hidden', 'true');
    this.emptyEl.hidden = true;
    this.grid.append(this.head, this.body);
    this.body.appendChild(this.emptyEl);
    this.ring = el('div', 'cm-flow-ring');
    this.ring.setAttribute('aria-hidden', 'true');
    this.ring.hidden = true;
    this.rangeEl = el('div', 'cm-flow-range');
    this.rangeEl.setAttribute('aria-hidden', 'true');
    this.rangeEl.hidden = true;
    this.body.append(this.rangeEl, this.ring);
    this.grid.setAttribute('aria-multiselectable', 'true');
    this.argHints = new ArgHints({
      store: this.store,
      layer: this.body,
      speechSide: (flowId, col) => {
        const sheet = this.store.sheet(flowId);
        return speechSide(sheet?.columns[col]?.label ?? '', col, sheet?.side ?? 'aff');
      },
      focusSheet: () => this.focusSink(),
      locate: () => {
        const cell = this.activeCellEl;
        if (!cell?.isConnected) return null;
        const row = Number(cell.dataset.row);
        return { cell, box: { x: cell.offsetLeft, y: this.offsets[row] ?? 0, w: cell.offsetWidth, h: this.rowHeight(row) } };
      },
      locateEntry: (flowId, entryId) => {
        if (flowId !== this.activeFlowId) return null;
        const cell = this.cellByEntry.get(entryId);
        if (!cell?.isConnected) return null;
        const row = Number(cell.dataset.row);
        return { cell, box: { x: cell.offsetLeft, y: this.offsets[row] ?? 0, w: cell.offsetWidth, h: this.rowHeight(row) } };
      },
      editBox: () => {
        const cell = this.edit ? this.editor.parentElement : null;
        if (!cell?.isConnected) return null;
        const row = Number(cell.dataset.row);
        return { x: cell.offsetLeft, y: this.offsets[row] ?? 0, w: cell.offsetWidth, h: this.rowHeight(row) };
      },
      editorEmpty: () => Boolean(this.edit) && !/\S/.test(this.editor.value),
      endEditAt: (flowId, entryId) => {
        if (flowId !== this.activeFlowId) return;
        this.stopEdit(false);
        this.selectEntry(entryId);
        this.focusSink();
      },
    });
    this.headInk = el('div', 'cm-flow-head-ink');
    this.headInk.setAttribute('aria-hidden', 'true');
    this.scroller.append(this.grid);

    const bar = el('div', 'cm-flow-bar');
    this.tabsEl = el('div', 'cm-flow-tabs');
    this.tabsEl.setAttribute('role', 'tablist');
    this.tabsEl.setAttribute('aria-label', 'Flow sheets');
    this.tabInk = el('div', 'cm-flow-tab-ink');
    this.tabInk.setAttribute('aria-hidden', 'true');
    this.tabInk.hidden = true;
    // Shown when the tabs do not all fit: every sheet in one list.
    this.sheetsBtn = button('cm-flow-sheets', '', 'sheet-list');
    this.sheetsBtn.setAttribute('aria-haspopup', 'menu');
    this.sheetsBtn.setAttribute('aria-expanded', 'false');
    this.sheetsBtn.setAttribute('aria-label', 'All sheets');
    this.sheetsBtn.title = 'All sheets';
    this.sheetsBtn.hidden = true;
    this.addsEl = el('div', 'cm-flow-adds');
    this.addsEl.setAttribute('role', 'group');
    this.addsEl.setAttribute('aria-label', 'New sheet');
    const addAff = button('cm-flow-add side-aff', 'Aff', 'add-aff');
    addAff.title = 'New Aff sheet';
    addAff.setAttribute('aria-label', 'New Aff sheet');
    const addNeg = button('cm-flow-add side-neg', 'Neg', 'add-neg');
    addNeg.title = 'New Neg sheet';
    addNeg.setAttribute('aria-label', 'New Neg sheet');
    this.addsEl.append(addAff, addNeg);
    this.findEl = el('div', 'cm-flow-find');
    this.findEl.setAttribute('role', 'status');
    this.findEl.setAttribute('aria-live', 'polite');
    this.findEl.hidden = true;
    const tools = el('div', 'cm-flow-tools');
    this.densityBtn = button('cm-flow-tool cm-flow-density', '', 'density');
    const zoomOut = button('cm-flow-tool', '\u2212', 'zoom-out');
    zoomOut.title = 'Zoom out';
    zoomOut.setAttribute('aria-label', 'Zoom out');
    this.zoomLabel = el('span', 'cm-flow-zoom');
    const zoomIn = button('cm-flow-tool', '+', 'zoom-in');
    zoomIn.title = 'Zoom in';
    zoomIn.setAttribute('aria-label', 'Zoom in');
    const zoom = el('div', 'cm-flow-zoom-group');
    zoom.setAttribute('role', 'group');
    zoom.setAttribute('aria-label', 'Zoom');
    zoom.append(zoomOut, this.zoomLabel, zoomIn);
    tools.append(this.densityBtn, zoom);
    bar.append(this.tabsEl, this.sheetsBtn, this.addsEl, this.findEl, tools);
    root.append(this.scroller, bar);

    this.editor = document.createElement('textarea');
    this.editor.className = 'cm-flow-editor';
    this.editor.rows = 1;
    this.editor.spellcheck = true;

    this.ghost = el('div', 'cm-flow-ghost');
    this.ghost.setAttribute('aria-hidden', 'true');

    this.sink = document.createElement('textarea');
    this.sink.className = 'cm-flow-sink';
    this.sink.rows = 1;
    this.sink.spellcheck = false;
    this.sink.setAttribute('aria-label', 'Flow sheet: type to edit, Enter for a new argument, Tab to answer');
    this.sink.setAttribute('autocomplete', 'off');
    // Outside the scroller, so focusing or typing into it never scrolls.
    root.appendChild(this.sink);

    this.resizeObserver =
      typeof ResizeObserver === 'function' ? new ResizeObserver((items) => this.onRowsResized(items)) : null;

    // The pane resizing changes how many blank rows fill it.
    this.paneObserver =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => {
            const height = this.scroller.clientHeight;
            if (this.destroyed || Math.abs(height - this.paneHeight) < 1) return;
            this.paneHeight = height;
            this.ringPlaced = false;
            this.colPlaced = false;
            this.colKey = '';
            this.relayout();
            this.renderWindow();
          })
        : null;
    this.paneObserver?.observe(this.scroller);

    // The strip (window width) or a tab (its name) changed size: move the
    // ink and recheck which ends hide tabs.
    this.tabsObserver =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => {
            if (this.destroyed) return;
            // First laid out (the Flow was built off screen): show the
            // active tab too.
            const first = !this.inkPlaced;
            this.placeTabInk();
            this.paintTabOverflow();
            if (first && this.inkPlaced) this.revealActiveTab(true);
          })
        : null;
    this.tabsObserver?.observe(this.tabsEl);

    this.bindEvents(tools);
    this.unsubscribe = this.store.subscribe((event) => this.onStoreEvent(event));
    this.applyScale();
    this.renderTabs();
    this.renderHead();
    this.relayout();
    this.renderWindow();
  }

  // ── public ───────────────────────────────────────────────────────────

  get activeSheetId(): string {
    return this.activeFlowId;
  }

  setActiveSheet(flowId: string): void {
    if (!this.store.sheet(flowId) || flowId === this.activeFlowId) return;
    const sheets = this.store.sheets();
    const from = sheets.findIndex((s) => s.id === this.activeFlowId);
    const to = sheets.findIndex((s) => s.id === flowId);
    this.stopEdit();
    this.activeFlowId = flowId;
    this.resetSheetView();
    // A short crossfade with a small rise (vertical, so the scroller never
    // grows a horizontal scrollbar mid-animation).
    if (from >= 0 && to >= 0) {
      this.play(this.grid, [{ opacity: 0.3, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], 180);
    }
  }

  /** Take the keyboard. A Flow opened into a pane that is not laid out
   *  yet (hidden slot, home screen still closing) cannot take focus, so
   *  keep trying for a few frames until it is on screen; otherwise keys
   *  would go to whatever document had focus before. */
  focus(): void {
    if (this.destroyed) return;
    if (this.focusRetry) {
      cancelFrame(this.focusRetry);
      this.focusRetry = 0;
    }
    let tries = 0;
    // Focus that was elsewhere when we were asked; if the user moves it
    // somewhere new while we wait, they meant to, so stop trying.
    const before = document.activeElement;
    const attempt = (): void => {
      this.focusRetry = 0;
      if (this.destroyed) return;
      const now = document.activeElement;
      if (tries > 0 && now && now !== before && now !== document.body && !this.element.contains(now)) return;
      const target = this.edit ? this.editor : this.sink;
      focusNoScroll(target);
      if (document.activeElement === target || tries >= FOCUS_RETRY_FRAMES) return;
      tries += 1;
      this.focusRetry = requestFrame(attempt);
    };
    attempt();
  }

  /** Highlight matches in every sheet's entries and jump to the next one. */
  find(query: string): void {
    this.findQuery = String(query ?? '').trim();
    this.refreshFind();
    if (this.findMatches.length > 0) {
      // A new search starts at the cursor when it is already on a match.
      const current = this.cursorFor(this.activeFlowId).entryId;
      const index = current ? this.findMatches.indexOf(current) : -1;
      if (index >= 0) {
        this.selectEntry(current);
        this.findEl.textContent = `Find “${this.findQuery}”: ${index + 1} of ${this.findMatches.length}`;
      } else {
        this.findNext(1);
      }
    }
    this.repatchVisible();
  }

  /** Test hook: run pending render work now. */
  flush(): void {
    if (this.frame) {
      cancelFrame(this.frame);
      this.frame = 0;
    }
    this.renderWindow();
  }

  get cursor(): Readonly<Cursor> {
    return this.cursorFor(this.activeFlowId);
  }

  get isEditing(): boolean {
    return this.edit !== null;
  }

  /** The active sheet's side. */
  get activeSide(): FlowSide {
    return this.store.sheet(this.activeFlowId)?.side ?? 'aff';
  }

  /** Text sent from a document: answers to the selected entry, else new
   *  entries in the selected speech (see landEntries). */
  receiveEntries(texts: readonly string[]): { written: number; mode: 'answers' | 'column' } {
    if (this.destroyed || !this.store.sheet(this.activeFlowId)) return { written: 0, mode: 'column' };
    // A send can arrive mid-edit (from another window): keep the keyboard
    // in the Flow.
    const hadFocus = document.activeElement === this.editor;
    this.stopEdit(false);
    if (hadFocus) this.focusSink();
    if (!this.layout) this.relayout();
    const flowId = this.activeFlowId;
    const cursor = this.cursorFor(flowId);
    const continueAfter =
      this.lastLanded && this.lastLanded.flowId === flowId && this.lastLanded.entryId === cursor.entryId
        ? this.lastLanded.entryId
        : null;
    const result = landEntries(this.store, flowId, cursor, texts, continueAfter);
    if (result.ids.length > 0) {
      if (result.mode === 'column') {
        const last = result.ids[result.ids.length - 1]!;
        this.selectEntry(last);
        this.lastLanded = { flowId, entryId: last };
      } else {
        this.lastLanded = null;
        this.selectEntry(result.ids[result.ids.length - 1]!, true);
        if (cursor.entryId) this.selectEntry(cursor.entryId, false);
      }
    }
    return { written: result.ids.length, mode: result.mode };
  }

  /** Add seeds as new arguments in the cursor's speech on the active sheet. */
  fillActiveColumn(seeds: readonly FlowSeed[]): number {
    if (this.destroyed || !this.store.sheet(this.activeFlowId)) return 0;
    this.stopEdit(false);
    const col = this.cursorFor(this.activeFlowId).col;
    const ids = fillColumn(this.store, this.activeFlowId, col, seeds);
    if (ids[0]) this.selectEntry(ids[0]);
    return ids.length;
  }

  /** One sheet per position; shows the first. */
  importPositions(sheets: readonly PositionSheet[], defaultSide: FlowSide): { sheets: number; added: number } {
    if (this.destroyed || sheets.length === 0) return { sheets: 0, added: 0 };
    this.stopEdit(false);
    const result = importPositions(this.store, sheets, defaultSide);
    const first = result.sheetIds[0];
    if (first) {
      this.setActiveSheet(first);
      this.renderTabs();
    }
    return { sheets: result.sheetIds.length, added: result.added };
  }

  /** A new sheet with a title (named from a heading); shows it. */
  addNamedSheet(title: string, side: FlowSide): string {
    this.stopEdit(false);
    const id = this.store.addSheet(side, title);
    this.setActiveSheet(id);
    this.renderTabs();
    this.focusSink();
    return id;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.frame) cancelFrame(this.frame);
    if (this.focusRetry) cancelFrame(this.focusRetry);
    this.closeSheetMenu(false);
    this.renaming = null;
    this.argHints.destroy();
    this.unsubscribe();
    this.resizeObserver?.disconnect();
    this.paneObserver?.disconnect();
    this.tabsObserver?.disconnect();
    document.removeEventListener('copy', this.onDocCopy);
    document.removeEventListener('cut', this.onDocCut);
    document.removeEventListener('paste', this.onDocPaste);
    this.endDrag();
    this.element.remove();
    this.element.replaceChildren();
    this.rendered.clear();
    this.cellByEntry.clear();
  }

  // ── store events ─────────────────────────────────────────────────────

  private onStoreEvent(event: FlowStoreEvent): void {
    if (this.destroyed) return;
    switch (event.type) {
      case 'text': {
        if (event.flowId !== this.activeFlowId) {
          this.maybeUpdateLabel(event.flowId, event.entryId);
          return;
        }
        const cell = this.cellByEntry.get(event.entryId);
        const entry = this.store.entry(event.flowId, event.entryId);
        if (cell && entry) {
          setCellText(cell, entry.text);
          cell.classList.toggle('is-unanswered', this.isUnanswered(entry));
          if (this.findQuery) this.patchFindClass(cell, entry);
        }
        if (this.edit?.entryId === event.entryId && entry && this.editor.value !== entry.text) {
          // Undo / redo while editing: show the store's text.
          this.editor.value = entry.text;
        }
        if (!this.edit) this.argHints.invalidate();
        this.maybeUpdateLabel(event.flowId, event.entryId);
        return;
      }
      case 'entry': {
        if (event.flowId !== this.activeFlowId) return;
        const before = this.cellByEntry.get(event.entryId)?.dataset.status;
        this.relayout();
        this.repatchVisible();
        const cell = this.cellByEntry.get(event.entryId);
        if (cell?.dataset.status && cell.dataset.status !== before) this.popMark(cell);
        return;
      }
      case 'structure':
        this.labelEntry.delete(event.flowId);
        if (event.flowId !== this.activeFlowId) {
          this.renderTabs();
          return;
        }
        {
          const moves = this.motionOK() ? this.snapshotRows() : null;
          this.relayout();
          this.reconcileCursor();
          this.renderWindow();
          this.updateTabLabel(event.flowId);
          if (moves) this.playMoves(moves);
        }
        return;
      case 'sheets':
        if (!this.store.sheet(this.activeFlowId)) {
          this.stopEdit(false);
          this.activeFlowId = this.store.sheets()[0]?.id ?? '';
          this.resetSheetView();
        }
        this.renderTabs();
        return;
      case 'settings':
        this.applyScale();
        this.heightByKey.clear();
        this.offsetsDirty = true;
        this.renderWindow();
        return;
      case 'reset':
        this.edit = null;
        this.range = null;
        this.pendingBlanks = [];
        this.cursors.clear();
        this.labelEntry.clear();
        if (!this.store.sheet(this.activeFlowId)) this.activeFlowId = this.store.sheets()[0]?.id ?? '';
        this.applyScale();
        this.renderTabs();
        this.resetSheetView();
        return;
    }
  }

  private resetSheetView(): void {
    // The old sheet's layout must not answer for the new one: the header
    // asks for the new sheet's cursor before relayout(), and a cursor made
    // from the old layout pointed at the old sheet's first entry, so the
    // first key typed there was lost.
    this.layout = null;
    this.ringPlaced = false;
    this.colPlaced = false;
    this.range = null;
    this.endDrag();
    for (const row of this.rendered.values()) this.recycleRow(row);
    this.rendered.clear();
    this.cellByEntry.clear();
    this.heightByKey.clear();
    this.activeCellEl = null;
    this.scroller.scrollTop = 0;
    this.renderHead();
    this.renderTabs();
    this.relayout();
    this.refreshFind();
    this.renderWindow();
  }

  // ── layout + virtualization ──────────────────────────────────────────

  private relayout(): void {
    this.layout = this.store.layout(this.activeFlowId);
    this.layoutVersion += 1;
    const layout = this.layout;
    // Enough blank rows to fill the pane, and room to click below the end.
    const fill = Math.ceil((this.scroller.clientHeight || 0) / Math.max(1, this.rowMin));
    const total = Math.max(layout.rowCount + TRAILING_ROWS, fill + 2);
    const rootOf = this.indexArguments(layout);
    const keys: string[] = new Array(total);
    const band = new Uint8Array(total);
    let prevRoot = -1;
    for (let r = 0; r < total; r += 1) {
      let key = '';
      let root = -1;
      for (let c = 0; c < layout.colCount; c += 1) {
        const id = layout.at(r, c);
        if (!id) continue;
        key += `${id}|`;
        if (root < 0) root = rootOf.get(id) ?? -1;
      }
      keys[r] = key;
      if (root >= 0) {
        band[r] = root !== prevRoot && r > 0 ? BAND_START : 0;
        prevRoot = root;
      }
    }
    this.rowKeys = keys;
    this.rowBand = band;
    this.updateEmpty();
    this.offsetsDirty = true;
    this.grid.setAttribute('aria-rowcount', String(total + 1));
  }

  private totalRows(): number {
    return this.rowKeys.length;
  }

  /** Number each top-level argument (its band) and work out the bracket
   *  shape of every answer. Structure changes only; O(entries). */
  private indexArguments(layout: FlowLayout): Map<string, number> {
    const flowId = this.activeFlowId;
    const rootOf = new Map<string, number>();
    this.linkShape.clear();
    let roots = -1;
    for (const id of layout.order) {
      const entry = this.store.entry(flowId, id);
      const parentId = entry?.parentId && layout.rowOf.has(entry.parentId) ? entry.parentId : null;
      if (!parentId) {
        roots += 1;
        rootOf.set(id, roots);
        continue;
      }
      rootOf.set(id, rootOf.get(parentId) ?? Math.max(0, roots));
      const col = layout.colOf.get(id);
      const siblings = this.store.children(flowId, parentId).filter((s) => layout.colOf.get(s) === col);
      const index = siblings.indexOf(id);
      const last = siblings.length - 1;
      const level = layout.rowOf.get(id) === layout.rowOf.get(parentId);
      const shape: LinkShape =
        last <= 0 ? 'only' : index === 0 ? (level ? 'first' : 'mid') : index === last ? 'last' : 'mid';
      this.linkShape.set(id, shape);
    }
    return rootOf;
  }

  /** The blank-sheet hint, in the speech the cursor is on. */
  private updateEmpty(): void {
    const empty = (this.layout?.order.length ?? 0) === 0 && !this.edit;
    if (!empty) {
      if (!this.emptyEl.hidden) this.emptyEl.hidden = true;
      return;
    }
    const sheet = this.store.sheet(this.activeFlowId);
    const { col, row } = this.cursorFor(this.activeFlowId);
    const label = sheet?.columns[col]?.label ?? 'first speech';
    // The hint sits under the cursor's row, so the active-cell ring never
    // lands on it (a blank sheet's rows are all one height).
    this.emptyEl.style.setProperty('--cm-flow-empty-row', String(Math.max(0, row)));
    const key = `${col}:${label}`;
    if (!this.emptyEl.hidden && this.emptyEl.dataset.key === key) return;
    this.emptyEl.dataset.key = key;
    const title = el('div', 'cm-flow-empty-title');
    title.textContent = `Start typing the ${label}`;
    const keys = el('div', 'cm-flow-empty-keys');
    for (const [k, what] of [
      ['Enter', 'new argument'],
      ['Tab', 'answer it'],
      ['D C E T', 'mark'],
    ] as const) {
      const item = el('span', 'cm-flow-empty-key');
      const kbd = el('kbd', '');
      kbd.textContent = k;
      item.append(kbd, ` ${what}`);
      keys.appendChild(item);
    }
    this.emptyEl.replaceChildren(title, keys);
    this.emptyEl.style.setProperty('--cm-flow-empty-col', String(col));
    this.emptyEl.hidden = false;
  }

  private rowHeight(row: number): number {
    const key = this.rowKeys[row] ?? '';
    if (!key) return this.rowMin;
    return this.heightByKey.get(key) ?? this.rowMin;
  }

  private ensureOffsets(): void {
    if (!this.offsetsDirty) return;
    const total = this.totalRows();
    if (this.offsets.length !== total + 1) this.offsets = new Float64Array(total + 1);
    let acc = 0;
    for (let r = 0; r < total; r += 1) {
      this.offsets[r] = acc;
      acc += this.rowHeight(r);
    }
    this.offsets[total] = acc;
    this.offsetsDirty = false;
    this.body.style.height = `${acc}px`;
  }

  private rowAtOffset(y: number): number {
    const total = this.totalRows();
    let lo = 0;
    let hi = total - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((this.offsets[mid] ?? 0) <= y) lo = mid;
      else hi = mid - 1;
    }
    return Math.max(0, lo);
  }

  private scheduleRender(): void {
    if (this.frame || this.destroyed) return;
    this.frame = requestFrame(() => {
      this.frame = 0;
      this.renderWindow();
    });
  }

  private renderWindow(): void {
    if (this.destroyed || !this.layout) return;
    this.ensureOffsets();
    const total = this.totalRows();
    const headHeight = this.head.offsetHeight || 0;
    const viewTop = Math.max(0, this.scroller.scrollTop - headHeight);
    const viewHeight = this.scroller.clientHeight || 900;
    let start = this.rowAtOffset(viewTop);
    let end = this.rowAtOffset(viewTop + viewHeight) + 1;
    start = Math.max(0, start - OVERSCAN_ROWS);
    end = Math.min(total, end + OVERSCAN_ROWS);

    const patched: HTMLElement[] = [];
    const wanted = new Set<number>();
    for (let r = start; r < end; r += 1) wanted.add(r);
    const cursor = this.cursorFor(this.activeFlowId);
    if (cursor.row < total) wanted.add(cursor.row);
    if (this.edit && this.edit.flowId === this.activeFlowId && this.edit.row < total) wanted.add(this.edit.row);

    for (const [row, rowEl] of this.rendered) {
      if (!wanted.has(row)) {
        this.rendered.delete(row);
        this.recycleRow(rowEl);
      }
    }
    for (const row of wanted) {
      let rowEl = this.rendered.get(row);
      if (!rowEl) {
        rowEl = this.takeRow();
        rowEl.dataset.row = String(row);
        rowEl.dataset.lv = '';
        this.rendered.set(row, rowEl);
        this.body.appendChild(rowEl);
        this.resizeObserver?.observe(rowEl);
      }
      if (rowEl.dataset.lv !== String(this.layoutVersion)) {
        this.patchRow(rowEl, row);
        patched.push(rowEl);
      }
      rowEl.style.top = `${this.offsets[row] ?? 0}px`;
    }
    this.placeEditor();
    this.paintCursor();
    // A structure change can give a row new content (and a new height key)
    // without its box changing size, so the ResizeObserver stays silent:
    // measure re-patched rows here, all reads after all writes.
    if (patched.length > 0) this.measureRows(patched);
    this.placeRing();
  }

  private measureRows(rows: readonly HTMLElement[]): void {
    let changed = false;
    for (const rowEl of rows) {
      const key = this.rowKeys[Number(rowEl.dataset.row)];
      if (!key || !rowEl.isConnected) continue;
      const height = rowEl.offsetHeight;
      if (height && Math.abs((this.heightByKey.get(key) ?? this.rowMin) - height) > 0.5) {
        this.heightByKey.set(key, height);
        changed = true;
      }
    }
    if (!changed) return;
    this.offsetsDirty = true;
    this.ensureOffsets();
    for (const [row, rowEl] of this.rendered) rowEl.style.top = `${this.offsets[row] ?? 0}px`;
    this.placeRing();
  }

  private takeRow(): HTMLElement {
    const cols = this.layout?.colCount ?? 1;
    const pooled = this.pool.pop();
    if (pooled && pooled.childElementCount === cols) return pooled;
    const rowEl = el('div', 'cm-flow-row');
    rowEl.setAttribute('role', 'row');
    for (let c = 0; c < cols; c += 1) {
      const cell = el('div', 'cm-flow-cell');
      cell.setAttribute('role', 'gridcell');
      cell.dataset.col = String(c);
      const text = el('div', 'cm-flow-text');
      cell.appendChild(text);
      rowEl.appendChild(cell);
    }
    return rowEl;
  }

  private recycleRow(rowEl: HTMLElement): void {
    this.resizeObserver?.unobserve(rowEl);
    for (const cell of Array.from(rowEl.children) as HTMLElement[]) {
      const id = cell.dataset.entry;
      if (id && this.cellByEntry.get(id) === cell) this.cellByEntry.delete(id);
      if (cell === this.activeCellEl) this.activeCellEl = null;
      if (this.editor.parentElement === cell) this.editor.remove();
      if (this.ghost.parentElement === cell) this.ghost.remove();
    }
    rowEl.remove();
    if (this.pool.length < 80) this.pool.push(rowEl);
  }

  private patchRow(rowEl: HTMLElement, row: number): void {
    const layout = this.layout;
    if (!layout) return;
    rowEl.dataset.lv = String(this.layoutVersion);
    rowEl.dataset.row = String(row);
    rowEl.setAttribute('aria-rowindex', String(row + 2));
    const band = this.rowBand[row] ?? 0;
    rowEl.classList.toggle('band-start', (band & BAND_START) !== 0);
    const cells = rowEl.children;
    for (let c = 0; c < cells.length; c += 1) {
      const cell = cells[c] as HTMLElement;
      cell.dataset.row = String(row);
      const side = this.colSides[c];
      cell.classList.toggle('side-aff', side === 'aff');
      cell.classList.toggle('side-neg', side === 'neg');
      this.patchCell(cell, layout.at(row, c));
    }
  }

  /** A blank line (an entry with no text) is spacing, not an argument
   *  left unanswered. */
  private isUnanswered(entry: FlowEntry | undefined): boolean {
    return Boolean(entry && /\S/.test(entry.text) && this.layout?.unanswered.has(entry.id));
  }

  private patchCell(cell: HTMLElement, entryId: string | null): void {
    const previous = cell.dataset.entry || null;
    if (previous && previous !== entryId && this.cellByEntry.get(previous) === cell) this.cellByEntry.delete(previous);
    const entry = entryId ? this.store.entry(this.activeFlowId, entryId) : undefined;
    if (entry && entryId) {
      cell.dataset.entry = entryId;
      this.cellByEntry.set(entryId, cell);
      setCellText(cell, entry.text);
    } else {
      delete cell.dataset.entry;
      setCellText(cell, '');
    }
    const cls = cell.classList;
    cls.toggle('has-entry', Boolean(entry));
    cls.toggle('is-bold', Boolean(entry?.bold));
    cls.toggle('is-italic', Boolean(entry?.italic));
    cls.toggle('is-underline', Boolean(entry?.underline));
    cls.toggle('is-unanswered', this.isUnanswered(entry));
    const link = entry ? this.linkShape.get(entry.id) : undefined;
    if (link) cell.dataset.link = link;
    else delete cell.dataset.link;
    if (entry?.status) {
      cell.dataset.mark = MARK_LETTER[entry.status] ?? '';
      cell.dataset.status = entry.status;
      cell.title = FLOW_STATUS_LABEL[entry.status];
    } else {
      delete cell.dataset.mark;
      delete cell.dataset.status;
      cell.removeAttribute('title');
    }
    if (entry) this.patchFindClass(cell, entry);
    else cls.remove('is-match');
  }

  private patchFindClass(cell: HTMLElement, entry: FlowEntry): void {
    const match = Boolean(this.findQuery) && entry.text.toLowerCase().includes(this.findQuery.toLowerCase());
    cell.classList.toggle('is-match', match);
  }

  private repatchVisible(): void {
    this.layoutVersion += 1;
    this.renderWindow();
  }

  private onRowsResized(items: readonly ResizeObserverEntry[]): void {
    if (this.destroyed) return;
    this.measureRows(items.map((item) => item.target as HTMLElement));
  }

  // ── head + tabs ──────────────────────────────────────────────────────

  private renderHead(): void {
    const sheet = this.store.sheet(this.activeFlowId);
    const cols = sheet?.columns ?? [];
    this.colSides = cols.map((column, index) => speechSide(column.label, index, sheet?.side ?? 'aff'));
    this.element.style.setProperty('--cm-flow-cols', String(Math.max(1, cols.length)));
    this.head.replaceChildren(
      ...cols.map((column, index) => {
        const side = this.colSides[index] ?? 'aff';
        const cell = el('div', `cm-flow-head-cell side-${side}`);
        cell.setAttribute('role', 'columnheader');
        cell.setAttribute('aria-label', `${column.label}, ${side === 'aff' ? 'Affirmative' : 'Negative'}`);
        // The side tag is drawn from this attribute, so the header's text
        // stays the speech name.
        cell.dataset.side = side === 'aff' ? 'Aff' : 'Neg';
        cell.textContent = column.label;
        return cell;
      }),
    );
    this.head.appendChild(this.headInk);
    this.grid.setAttribute('aria-label', `${sheet ? this.sheetLabel(sheet.id) : 'Flow'} sheet`);
    this.grid.setAttribute('aria-colcount', String(cols.length));
    this.currentHeadCol = -1;
    this.colPlaced = false;
    this.colKey = '';
    this.paintHead();
  }

  /** Mark the header of the speech the cursor is in. */
  private paintHead(): void {
    const col = this.cursorFor(this.activeFlowId).col;
    if (col === this.currentHeadCol) return;
    (this.head.children[this.currentHeadCol] as HTMLElement | undefined)?.classList.remove('is-current');
    (this.head.children[col] as HTMLElement | undefined)?.classList.add('is-current');
    this.currentHeadCol = col;
    this.placeColumn();
    // Hosts (the Flow toolbar) show which speech the cursor is in.
    this.element.dispatchEvent(new CustomEvent(FLOW_SPEECH_EVENT, { bubbles: true }));
  }

  private renderTabs(): void {
    const sheets = this.store.sheets();
    const tabs = sheets.map((sheet) => {
      const active = sheet.id === this.activeFlowId;
      const tab = el('div', `cm-flow-tab side-${sheet.side}`);
      tab.setAttribute('role', 'tab');
      tab.tabIndex = -1;
      tab.draggable = true;
      tab.dataset.flowId = sheet.id;
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
      tab.title = 'Double-click to rename, right-click for more';
      const label = el('span', 'cm-flow-tab-label');
      label.textContent = this.sheetLabel(sheet.id);
      // Drawn in CSS (two strokes), so it sits on the text's centre.
      const close = button('cm-flow-tab-close', '', 'close-sheet');
      close.setAttribute('aria-label', `Delete ${label.textContent} sheet`);
      close.title = 'Delete sheet';
      close.tabIndex = -1;
      // The last sheet cannot go.
      close.hidden = sheets.length <= 1;
      // A rename in progress survives a re-render (its input moves over).
      if (this.renaming?.flowId === sheet.id) {
        tab.draggable = false;
        tab.classList.add('is-renaming');
        tab.append(this.renaming.input, close);
      } else {
        tab.append(label, close);
      }
      return tab;
    });
    this.tabsEl.replaceChildren(...tabs, this.tabInk);
    this.inkKey = '';
    this.placeTabInk();
    this.paintTabOverflow();
    // Only when the shown sheet (or the set of sheets) changed: a re-render
    // for another reason leaves where the user scrolled the strip alone.
    const revealKey = `${this.activeFlowId}|${sheets.length}`;
    if (revealKey !== this.revealedKey) {
      this.revealedKey = revealKey;
      this.revealActiveTab();
    }
    if (this.renaming) {
      // The sheet went away (undo, delete): drop the rename.
      if (!this.renaming.input.isConnected) this.renaming = null;
      else if (document.activeElement !== this.renaming.input) focusNoScroll(this.renaming.input);
    }
  }

  private activeTab(): HTMLElement | null {
    return this.tabsEl.querySelector<HTMLElement>('.cm-flow-tab[aria-selected="true"]');
  }

  /** Put the ink under the active tab: it glides there from the last one
   *  (transform only), and jumps the first time and with reduced motion. */
  private placeTabInk(): void {
    const tab = this.activeTab();
    const ink = this.tabInk;
    if (tab !== this.observedTab) {
      // Its own size changes too (a font arriving, a rename): watch it.
      if (this.observedTab) this.tabsObserver?.unobserve(this.observedTab);
      if (tab) this.tabsObserver?.observe(tab);
      this.observedTab = tab;
    }
    if (!tab || tab.offsetWidth === 0) {
      ink.hidden = true;
      this.inkKey = '';
      this.inkPlaced = false;
      return;
    }
    const side = tab.classList.contains('side-neg') ? 'neg' : 'aff';
    const transform = tabInkTransform(tab.offsetLeft, tab.offsetWidth);
    const key = `${transform}|${side}`;
    if (key === this.inkKey && !ink.hidden) return;
    this.inkKey = key;
    const glide = this.inkPlaced && !ink.hidden && this.motionOK();
    ink.classList.toggle('is-instant', !glide);
    ink.dataset.side = side;
    ink.style.transform = transform;
    ink.hidden = false;
    this.inkPlaced = true;
    if (!glide) requestFrame(() => ink.classList.remove('is-instant'));
  }

  /** Fade the strip's ends where tabs are cut off; the sheet list shows
   *  while any are. */
  private paintTabOverflow(): void {
    const strip = this.tabsEl;
    const edges = tabStripEdges(strip.scrollLeft, strip.scrollWidth, strip.clientWidth);
    strip.classList.toggle('is-cut-start', edges.start);
    strip.classList.toggle('is-cut-end', edges.end);
    const hidden = !(edges.start || edges.end);
    if (this.sheetsBtn.hidden !== hidden) this.sheetsBtn.hidden = hidden;
    this.sheetsBtn.textContent = String(this.store.sheets().length);
  }

  /** Scroll the strip so the active tab is whole and clear of the fades. */
  private revealActiveTab(instant = false): void {
    const tab = this.activeTab();
    const strip = this.tabsEl;
    if (!tab || strip.scrollWidth <= strip.clientWidth) return;
    const next = revealScrollLeft(
      { left: tab.offsetLeft, width: tab.offsetWidth },
      { scrollLeft: strip.scrollLeft, clientWidth: strip.clientWidth, scrollWidth: strip.scrollWidth },
    );
    if (next === Math.round(strip.scrollLeft)) return;
    if (!instant && this.motionOK() && typeof strip.scrollTo === 'function') strip.scrollTo({ left: next, behavior: 'smooth' });
    else strip.scrollLeft = next;
  }

  /** Show the sheet `delta` tabs away (Ctrl+PageDown / PageUp). */
  private stepSheet(delta: -1 | 1): void {
    const id = stepSheet(
      this.store.sheets().map((s) => s.id),
      this.activeFlowId,
      delta,
    );
    if (!id) return;
    this.switchSheet(id);
  }

  /** Show a sheet from its tab, the list or a key: the keyboard stays on
   *  the sheet. */
  private switchSheet(flowId: string): void {
    if (flowId === this.activeFlowId) {
      this.focusSink();
      return;
    }
    this.setActiveSheet(flowId);
    this.renderTabs();
    this.focusSink();
    this.notifySpeech();
  }

  // ── sheet tab rename + menu ──────────────────────────────────────────

  /** Rename a sheet in place: its tab turns into a text box. Enter or
   *  leaving the box keeps the name, Escape cancels. */
  startRenameSheet(flowId: string = this.activeFlowId): void {
    if (this.destroyed || !this.store.sheet(flowId)) return;
    this.closeSheetMenu(false);
    if (this.renaming?.flowId === flowId) {
      this.renaming.input.select();
      return;
    }
    this.finishRename(true);
    this.stopEdit(false);
    if (flowId !== this.activeFlowId) this.setActiveSheet(flowId);
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'cm-flow-tab-rename';
    input.value = this.sheetLabel(flowId);
    input.maxLength = 80;
    input.spellcheck = false;
    input.setAttribute('aria-label', 'Sheet name');
    input.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.key === 'Enter') {
        event.preventDefault();
        this.finishRename(true);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        this.finishRename(false);
      }
    });
    input.addEventListener('blur', () => {
      // A re-render moves the box and refocuses it; only a real leave ends it.
      queueMicrotask(() => {
        if (this.renaming?.input === input && document.activeElement !== input) this.finishRename(true, false);
      });
    });
    input.addEventListener('mousedown', (event) => event.stopPropagation());
    this.renaming = { flowId, input };
    this.renderTabs();
    input.select();
  }

  /** Whether a sheet tab is being renamed. */
  get isRenamingSheet(): boolean {
    return this.renaming !== null;
  }

  private finishRename(keep: boolean, refocus = true): void {
    const current = this.renaming;
    if (!current) return;
    this.renaming = null;
    const next = current.input.value;
    if (!keep || !this.store.renameSheet(current.flowId, next)) this.renderTabs();
    if (refocus) this.focusSink();
  }

  /** The right-click menu of a sheet tab. `at` is a viewport point; with
   *  none it opens under the tab (keyboard). */
  openSheetMenu(flowId: string = this.activeFlowId, at?: { x: number; y: number }): void {
    if (this.destroyed || !this.store.sheet(flowId)) return;
    this.closeSheetMenu(false);
    this.finishRename(true, false);
    if (flowId !== this.activeFlowId) {
      this.setActiveSheet(flowId);
      this.notifySpeech();
    }
    const sheets = this.store.sheets();
    const index = sheets.findIndex((s) => s.id === flowId);
    const menu = el('div', 'cm-flow-menu');
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', `${this.sheetLabel(flowId)} sheet`);
    const item = (action: string, text: string, hint = '', disabled = false): HTMLButtonElement => {
      const row = button('cm-flow-menu-item', '', action);
      row.setAttribute('role', 'menuitem');
      row.tabIndex = -1;
      const name = el('span', 'cm-flow-menu-label');
      name.textContent = text;
      row.append(name);
      if (hint) {
        const kbd = el('kbd', 'cm-flow-menu-hint');
        kbd.textContent = hint;
        row.append(kbd);
      }
      row.disabled = disabled;
      return row;
    };
    const sep = (): HTMLElement => {
      const node = el('div', 'cm-flow-menu-sep');
      node.setAttribute('role', 'separator');
      return node;
    };
    menu.append(
      item('rename', 'Rename', 'Double-click'),
      item('duplicate', 'Duplicate'),
      sep(),
      item('move-left', 'Move left', '', index <= 0),
      item('move-right', 'Move right', '', index < 0 || index >= sheets.length - 1),
      sep(),
      item('delete', 'Delete sheet', '', sheets.length <= 1),
    );
    menu.addEventListener('mousedown', (event) => event.preventDefault());
    menu.addEventListener('click', (event) => {
      const row = (event.target as HTMLElement).closest<HTMLButtonElement>('.cm-flow-menu-item');
      if (!row || row.disabled) return;
      this.runSheetMenu(flowId, row.dataset.action ?? '');
    });
    menu.addEventListener('keydown', (event) => this.menuKeys(menu, event));
    const tab = this.tabsEl.querySelector<HTMLElement>(`.cm-flow-tab[data-flow-id="${cssEscape(flowId)}"]`);
    this.presentMenu(menu, tab, at);
    tab?.classList.add('has-menu');
    menu.querySelector<HTMLButtonElement>('.cm-flow-menu-item:not(:disabled)')?.focus();
  }

  /** Every sheet in one menu (the strip's list button, when tabs are cut
   *  off). Picking one shows it. */
  openSheetList(): void {
    if (this.destroyed) return;
    const wasOpen = this.sheetMenu?.element.classList.contains('is-sheet-list') ?? false;
    this.closeSheetMenu(false);
    if (wasOpen) {
      this.focusSink();
      return;
    }
    this.finishRename(true, false);
    const menu = el('div', 'cm-flow-menu is-sheet-list');
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', 'Sheets');
    for (const sheet of this.store.sheets()) {
      const row = button(`cm-flow-menu-item side-${sheet.side}`, '', 'show-sheet');
      row.setAttribute('role', 'menuitemradio');
      row.setAttribute('aria-checked', sheet.id === this.activeFlowId ? 'true' : 'false');
      row.tabIndex = -1;
      row.dataset.flowId = sheet.id;
      const name = el('span', 'cm-flow-menu-label');
      name.textContent = this.sheetLabel(sheet.id);
      const side = el('span', 'cm-flow-menu-hint');
      side.textContent = sheet.side === 'aff' ? 'Aff' : 'Neg';
      row.append(name, side);
      menu.append(row);
    }
    menu.addEventListener('mousedown', (event) => event.preventDefault());
    menu.addEventListener('click', (event) => {
      const id = (event.target as HTMLElement).closest<HTMLElement>('.cm-flow-menu-item')?.dataset.flowId;
      if (!id) return;
      this.closeSheetMenu(false);
      this.switchSheet(id);
    });
    menu.addEventListener('keydown', (event) => this.menuKeys(menu, event));
    this.sheetsBtn.setAttribute('aria-expanded', 'true');
    this.presentMenu(menu, this.sheetsBtn);
    menu.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus();
  }

  /** Arrow keys, Home / End, Escape and Tab in a strip menu. */
  private menuKeys(menu: HTMLElement, event: KeyboardEvent): void {
    const rows = [...menu.querySelectorAll<HTMLButtonElement>('.cm-flow-menu-item')].filter((r) => !r.disabled);
    const at = rows.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'Escape' || event.key === 'Tab') {
      event.preventDefault();
      event.stopPropagation();
      this.closeSheetMenu(true);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      rows[(at + step + rows.length) % rows.length]?.focus();
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      event.stopPropagation();
      rows[event.key === 'Home' ? 0 : rows.length - 1]?.focus();
    }
  }

  /** Show a strip menu at the pointer (or over `owner`), kept inside the
   *  window; it opens upward since the strip is at the bottom. */
  private presentMenu(menu: HTMLElement, owner: HTMLElement | null, at?: { x: number; y: number }): void {
    this.element.appendChild(menu);
    const anchor = at ?? (() => {
      const r = owner?.getBoundingClientRect();
      return r ? { x: r.left, y: r.top } : { x: 8, y: 8 };
    })();
    const width = menu.offsetWidth || 200;
    const height = menu.offsetHeight || 200;
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;
    const x = Math.max(4, Math.min(anchor.x, vw - width - 4));
    // Tabs sit at the bottom, so the menu opens upward when it would not fit.
    const up = anchor.y + height + 4 > vh;
    const y = up ? Math.max(4, anchor.y - height - (at ? 0 : 4)) : anchor.y;
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
    // It unfolds from the point it was opened at.
    menu.style.transformOrigin = `${Math.round(anchor.x - x)}px ${up ? '100%' : '0'}`;
    const onOutside = (event: Event): void => {
      // The list button toggles its own menu on click.
      if (owner === this.sheetsBtn && this.sheetsBtn.contains(event.target as Node)) return;
      if (!menu.contains(event.target as Node)) this.closeSheetMenu(false);
    };
    const onBlur = (): void => this.closeSheetMenu(false);
    document.addEventListener('mousedown', onOutside, true);
    window.addEventListener('blur', onBlur);
    window.addEventListener('resize', onBlur);
    this.sheetMenu = {
      element: menu,
      dispose: () => {
        document.removeEventListener('mousedown', onOutside, true);
        window.removeEventListener('blur', onBlur);
        window.removeEventListener('resize', onBlur);
        this.tabsEl.querySelector('.has-menu')?.classList.remove('has-menu');
        this.sheetsBtn.setAttribute('aria-expanded', 'false');
        menu.remove();
      },
    };
  }

  /** Whether a sheet tab menu is open. */
  get isSheetMenuOpen(): boolean {
    return this.sheetMenu !== null;
  }

  closeSheetMenu(refocus = true): void {
    const menu = this.sheetMenu;
    if (!menu) return;
    this.sheetMenu = null;
    menu.dispose();
    if (refocus) this.focusSink();
  }

  private runSheetMenu(flowId: string, action: string): void {
    this.closeSheetMenu(false);
    const index = this.store.sheets().findIndex((s) => s.id === flowId);
    switch (action) {
      case 'rename':
        this.startRenameSheet(flowId);
        return;
      case 'duplicate':
        this.duplicateSheet(flowId);
        return;
      case 'move-left':
      case 'move-right':
        if (index >= 0) this.store.reorderSheet(flowId, index + (action === 'move-left' ? -1 : 1));
        this.focusSink();
        return;
      case 'delete':
        void this.deleteSheet(flowId);
        return;
    }
    this.focusSink();
  }

  /** Copy a sheet next to it and show the copy. */
  duplicateSheet(flowId: string = this.activeFlowId): string | null {
    if (this.destroyed) return null;
    this.stopEdit(false);
    const id = this.store.duplicateSheet(flowId, `${this.sheetLabel(flowId)} copy`);
    if (id) {
      this.setActiveSheet(id);
      this.renderTabs();
      this.notifySpeech();
    }
    this.focusSink();
    return id;
  }

  private sheetLabel(flowId: string): string {
    const sheet = this.store.sheet(flowId);
    if (!sheet) return 'Flow';
    // A sheet named on purpose (from a heading, an import) keeps its name.
    if (sheet.title && !isDefaultSheetTitle(sheet.title)) return sheet.title.slice(0, 40);
    let entryId = this.labelEntry.get(flowId);
    if (entryId === undefined) {
      entryId = null;
      for (const id of this.store.layout(flowId).order) {
        if (/\S/.test(this.store.entry(flowId, id)?.text ?? '')) {
          entryId = id;
          break;
        }
      }
      this.labelEntry.set(flowId, entryId);
    }
    const text = entryId ? (this.store.entry(flowId, entryId)?.text ?? '') : '';
    const clean = text.replace(/\s+/g, ' ').trim();
    return clean ? clean.slice(0, 40) : sheet.title;
  }

  private maybeUpdateLabel(flowId: string, entryId: string): void {
    const current = this.labelEntry.get(flowId);
    if (current === undefined || current === entryId || current === null) {
      this.labelEntry.delete(flowId);
      this.updateTabLabel(flowId);
    }
  }

  private updateTabLabel(flowId: string): void {
    const tab = this.tabsEl.querySelector<HTMLElement>(`.cm-flow-tab[data-flow-id="${cssEscape(flowId)}"] .cm-flow-tab-label`);
    const label = this.sheetLabel(flowId);
    if (tab && tab.textContent !== label) {
      tab.textContent = label;
      // A longer or shorter name moves the ink (no ResizeObserver: tests).
      this.placeTabInk();
      this.paintTabOverflow();
    }
  }

  // ── scale ────────────────────────────────────────────────────────────

  private applyScale(): void {
    this.ringPlaced = false;
    this.colPlaced = false;
    this.colKey = '';
    const zoom = this.store.zoomPercent;
    const scale = zoom / 100;
    this.rowMin = Math.round(ROW_MIN_PX[this.density] * scale);
    this.element.style.setProperty('--cm-flow-scale', String(scale));
    this.element.style.setProperty('--cm-flow-row-min', `${this.rowMin}px`);
    this.element.dataset.density = this.density;
    this.zoomLabel.textContent = `${zoom}%`;
    this.densityBtn.textContent = this.density === 'compact' ? 'Compact' : 'Comfortable';
    this.densityBtn.title = `Row spacing: ${this.densityBtn.textContent} (click to switch)`;
    this.offsetsDirty = true;
  }

  // ── motion ───────────────────────────────────────────────────────────
  // Motion only answers the user (a move, an insert, a mark), uses
  // transform / opacity, and never runs per keystroke. Off with reduced
  // motion, and where the Web Animations API is missing (jsdom).

  private motionOK(): boolean {
    if (typeof this.element.animate !== 'function') return false;
    return !(globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false);
  }

  private play(target: Element, frames: Keyframe[], duration: number, options: KeyframeAnimationOptions = {}): void {
    if (!this.motionOK() || !target.isConnected) return;
    try {
      target.animate(frames, { duration, easing: EASE_OUT, ...options });
    } catch {
      // A pseudo-element animation the engine cannot run: skip it.
    }
  }

  /** Run a store change made by typing into a blank cell: it gets no grow-in. */
  private quietly<T>(fn: () => T): T {
    this.quietStructure = true;
    try {
      return fn();
    } finally {
      this.quietStructure = false;
    }
  }

  /** Where each on-screen entry sits before a structure change, from the
   *  layout and row offsets (no DOM reads). */
  private snapshotRows(): RowSnapshot | null {
    const layout = this.layout;
    if (!layout || this.cellByEntry.size === 0 || this.cellByEntry.size > MAX_MOTION * 4) return null;
    this.ensureOffsets();
    const ys = new Map<string, number>();
    for (const id of this.cellByEntry.keys()) {
      const row = layout.rowOf.get(id);
      if (row !== undefined) ys.set(id, this.offsets[row] ?? 0);
    }
    return { ys, rowOf: layout.rowOf, quiet: this.quietStructure };
  }

  /** After a structure change: entries that moved slide from where they
   *  were (FLIP), new ones grow in and draw their answer bracket. */
  private playMoves(before: RowSnapshot): void {
    const layout = this.layout;
    if (!layout) return;
    this.ensureOffsets();
    const moved: [HTMLElement, number][] = [];
    const grown: HTMLElement[] = [];
    for (const [id, cell] of this.cellByEntry) {
      const row = layout.rowOf.get(id);
      if (row === undefined) continue;
      const y = this.offsets[row] ?? 0;
      const old = before.ys.get(id);
      if (old !== undefined) {
        if (Math.abs(old - y) > 0.5) moved.push([cell, old - y]);
      } else if (!before.rowOf.has(id) && !before.quiet) {
        grown.push(cell);
      }
    }
    if (moved.length > MAX_MOTION || grown.length > MAX_MOTION / 4) return;
    for (const [cell, dy] of moved) {
      this.play(cell, [{ transform: `translateY(${dy}px)` }, { transform: 'none' }], 200);
    }
    for (const cell of grown) {
      this.play(cell, [{ opacity: 0, transform: 'translateY(-6px) scale(0.98)' }, { opacity: 1, transform: 'none' }], 180);
      const link = cell.dataset.link;
      const text = cell.firstElementChild;
      if (link && text) {
        this.play(text, [{ transform: link === 'only' ? 'scaleX(0)' : 'scaleY(0)' }, { transform: 'none' }], 220, {
          pseudoElement: '::before',
        });
      }
    }
  }

  /** A mark (D C E T) pops into its corner. */
  private popMark(cell: HTMLElement): void {
    this.play(
      cell,
      [
        { opacity: 0, transform: 'scale(0.4)' },
        { opacity: 1, transform: 'scale(1.12)', offset: 0.6 },
        { opacity: 1, transform: 'none' },
      ],
      220,
      { pseudoElement: '::after' },
    );
  }

  /** Put the ring on the active cell. It glides (transform) from the last
   *  cell; it jumps after a sheet switch, a zoom or a resize, and steps
   *  aside while the cell is being edited (the editing card has its own). */
  private placeRing(): void {
    this.placeRange();
    const ring = this.ring;
    const cell = this.activeCellEl;
    const editing = Boolean(this.edit && this.edit.flowId === this.activeFlowId);
    const entryId = this.cursors.get(this.activeFlowId)?.entryId ?? null;
    if (!cell || !cell.isConnected || editing) {
      if (!ring.hidden) ring.hidden = true;
      this.ringKey = '';
      this.argHints.update({ flowId: this.activeFlowId, entryId, editing, box: null, cell: null });
      return;
    }
    const row = Number(cell.dataset.row);
    const y = this.offsets[row] ?? 0;
    const h = this.rowHeight(row);
    const x = cell.offsetLeft;
    const w = cell.offsetWidth;
    this.argHints.update({ flowId: this.activeFlowId, entryId, editing, box: { x, y, w, h }, cell });
    const key = `${x}|${y}|${w}|${h}`;
    if (key === this.ringKey && !ring.hidden) return;
    this.ringKey = key;
    const glide = this.ringPlaced && !ring.hidden && this.motionOK();
    ring.classList.toggle('is-instant', !glide);
    ring.style.transform = `translate(${x}px, ${y}px)`;
    ring.style.width = `${w}px`;
    ring.style.height = `${h}px`;
    ring.hidden = false;
    this.ringPlaced = true;
    if (!glide) requestFrame(() => ring.classList.remove('is-instant'));
  }

  /** Move the header ink to the cursor's column (no column wash: the grid stays still). */
  private placeColumn(): void {
    const head = this.head.children[this.currentHeadCol] as HTMLElement | undefined;
    const marks = [this.headInk];
    if (!head || !head.classList.contains('cm-flow-head-cell')) {
      for (const node of marks) node.hidden = true;
      this.colKey = '';
      return;
    }
    const x = head.offsetLeft;
    const w = head.offsetWidth;
    const key = `${x}|${w}`;
    if (key === this.colKey) return;
    this.colKey = key;
    const glide = this.colPlaced && this.motionOK();
    for (const node of marks) {
      node.classList.toggle('is-instant', !glide);
      node.style.transform = `translateX(${x}px)`;
      node.style.width = `${w}px`;
      node.hidden = false;
    }
    this.colPlaced = true;
    if (!glide) requestFrame(() => marks.forEach((node) => node.classList.remove('is-instant')));
  }

  // ── cursor ───────────────────────────────────────────────────────────

  private cursorFor(flowId: string): Cursor {
    let cursor = this.cursors.get(flowId);
    if (!cursor) {
      const layout = flowId === this.activeFlowId && this.layout ? this.layout : this.store.layout(flowId);
      const first = layout.order[0] ?? null;
      cursor = first
        ? { row: layout.rowOf.get(first) ?? 0, col: layout.colOf.get(first) ?? 0, entryId: first }
        : { row: 0, col: 0, entryId: null };
      this.cursors.set(flowId, cursor);
    }
    return cursor;
  }

  private setCursor(row: number, col: number, opts: { reveal?: boolean } = {}): void {
    const layout = this.layout;
    if (!layout) return;
    const maxRow = Math.max(0, this.totalRows() - 1);
    const r = Math.max(0, Math.min(maxRow, row));
    const c = Math.max(0, Math.min(layout.colCount - 1, col));
    this.store.sealTyping();
    this.cursors.set(this.activeFlowId, { row: r, col: c, entryId: layout.at(r, c) });
    this.renderWindow();
    if (opts.reveal !== false) this.reveal(r, c);
  }

  private selectEntry(entryId: string | null, reveal = true): void {
    const layout = this.layout;
    if (!layout || !entryId) return;
    const row = layout.rowOf.get(entryId);
    const col = layout.colOf.get(entryId);
    if (row === undefined || col === undefined) return;
    this.setCursor(row, col, { reveal });
  }

  /** After a structure change, keep the cursor on its entry. */
  private reconcileCursor(): void {
    const layout = this.layout;
    const cursor = this.cursors.get(this.activeFlowId);
    if (!layout || !cursor) return;
    if (cursor.entryId && layout.rowOf.has(cursor.entryId)) {
      cursor.row = layout.rowOf.get(cursor.entryId)!;
      cursor.col = layout.colOf.get(cursor.entryId)!;
    } else {
      cursor.entryId = layout.at(cursor.row, cursor.col);
    }
    if (this.edit?.entryId && layout.rowOf.has(this.edit.entryId)) {
      this.edit.row = layout.rowOf.get(this.edit.entryId)!;
      this.edit.col = layout.colOf.get(this.edit.entryId)!;
    }
  }

  private paintCursor(): void {
    const cursor = this.cursorFor(this.activeFlowId);
    this.paintHead();
    if (!this.emptyEl.hidden) this.updateEmpty();
    const cell = this.cellAt(cursor.row, cursor.col);
    if (cell === this.activeCellEl) return;
    this.activeCellEl?.classList.remove('is-active');
    this.activeCellEl?.removeAttribute('aria-selected');
    this.activeCellEl = cell;
    if (cell) {
      cell.classList.add('is-active');
      cell.setAttribute('aria-selected', 'true');
    }
  }

  private cellAt(row: number, col: number): HTMLElement | null {
    const rowEl = this.rendered.get(row);
    return (rowEl?.children[col] as HTMLElement | undefined) ?? null;
  }

  private reveal(row: number, col: number): void {
    this.ensureOffsets();
    const headHeight = this.head.offsetHeight || 0;
    const top = (this.offsets[row] ?? 0) + headHeight;
    const bottom = top + this.rowHeight(row);
    const viewTop = this.scroller.scrollTop + headHeight;
    const viewBottom = this.scroller.scrollTop + this.scroller.clientHeight;
    if (this.scroller.clientHeight > 0) {
      if (top < viewTop) this.scroller.scrollTop = top - headHeight;
      else if (bottom > viewBottom) this.scroller.scrollTop = bottom - this.scroller.clientHeight;
    }
    const cell = this.cellAt(row, col);
    if (cell && this.scroller.clientWidth > 0) {
      const left = cell.offsetLeft;
      const right = left + cell.offsetWidth;
      if (left < this.scroller.scrollLeft) this.scroller.scrollLeft = left;
      else if (right > this.scroller.scrollLeft + this.scroller.clientWidth) {
        this.scroller.scrollLeft = right - this.scroller.clientWidth;
      }
    }
    this.renderWindow();
  }

  // ── cell range ───────────────────────────────────────────────────────

  /** The selected rectangle on the sheet on screen, kept inside the grid. */
  rangeRect(): CellRect | null {
    const range = this.range;
    const layout = this.layout;
    if (!range || !layout || range.flowId !== this.activeFlowId) return null;
    return clampRect(rectOf(range.anchor, range.head), this.totalRows(), layout.colCount);
  }

  /** Select from `anchor` to `head`. One cell is no range: it clears. */
  private setRange(anchor: GridPoint, head: GridPoint): void {
    if (anchor.row === head.row && anchor.col === head.col) {
      this.clearRange();
      return;
    }
    this.range = { flowId: this.activeFlowId, anchor: { ...anchor }, head: { ...head } };
    this.element.classList.add('has-range');
    this.placeRange();
  }

  private clearRange(): void {
    if (!this.range) return;
    this.range = null;
    this.element.classList.remove('has-range');
    this.placeRange();
  }

  /** Shift+arrow: grow or shrink the range from the cursor. */
  private extendRange(dRow: number, dCol: number): void {
    const layout = this.layout;
    if (!layout) return;
    const cursor = this.cursorFor(this.activeFlowId);
    const anchor = this.range?.flowId === this.activeFlowId ? this.range.anchor : { row: cursor.row, col: cursor.col };
    const from = this.range?.flowId === this.activeFlowId ? this.range.head : anchor;
    const head = stepPoint(from, dRow, dCol, this.totalRows(), layout.colCount);
    this.setRange(anchor, head);
    this.reveal(head.row, head.col);
  }

  /** Lay the wash over the range: column edges from the header cells,
   *  row edges from the row offsets, so rows out of view still count. */
  private placeRange(): void {
    const wash = this.rangeEl;
    const rect = this.rangeRect();
    const left = rect ? (this.head.children[rect.left] as HTMLElement | undefined) : undefined;
    const right = rect ? (this.head.children[rect.right] as HTMLElement | undefined) : undefined;
    if (!rect || !left || !right) {
      if (!wash.hidden) wash.hidden = true;
      this.rangeKey = '';
      return;
    }
    this.ensureOffsets();
    const y = this.offsets[rect.top] ?? 0;
    const h = (this.offsets[rect.bottom + 1] ?? y + this.rowHeight(rect.bottom)) - y;
    const x = left.offsetLeft;
    const w = right.offsetLeft + right.offsetWidth - x;
    const size = rectSize(rect);
    const key = `${x}|${y}|${w}|${h}|${rect.top},${rect.left},${size.rows}x${size.cols}`;
    if (key === this.rangeKey && !wash.hidden) return;
    this.rangeKey = key;
    wash.style.transform = `translate(${x}px, ${y}px)`;
    wash.style.width = `${w}px`;
    wash.style.height = `${h}px`;
    wash.dataset.rows = String(size.rows);
    wash.dataset.cols = String(size.cols);
    wash.hidden = false;
  }

  /** The grid cell under a pointer, or null. */
  private cellFromPoint(event: MouseEvent): GridPoint | null {
    const hit =
      typeof document.elementFromPoint === 'function' ? document.elementFromPoint(event.clientX, event.clientY) : null;
    const node = (hit ?? event.target) as Element | null;
    const cell = node instanceof Element ? node.closest<HTMLElement>('.cm-flow-cell') : null;
    if (!cell || !this.body.contains(cell)) return null;
    const row = Number(cell.dataset.row);
    const col = Number(cell.dataset.col);
    return Number.isFinite(row) && Number.isFinite(col) ? { row, col } : null;
  }

  private beginDrag(start: GridPoint, fromEditor: boolean): void {
    this.endDrag();
    this.drag = { flowId: this.activeFlowId, start, fromEditor };
    document.addEventListener('mousemove', this.onDragMove);
    document.addEventListener('mouseup', this.onDragEnd);
    window.addEventListener('blur', this.onDragEnd);
  }

  private endDrag(): void {
    if (this.drag) this.element.classList.remove('is-range-dragging');
    this.drag = null;
    document.removeEventListener('mousemove', this.onDragMove);
    document.removeEventListener('mouseup', this.onDragEnd);
    window.removeEventListener('blur', this.onDragEnd);
  }

  private readonly onDragEnd = (): void => {
    this.endDrag();
  };

  /** A drag that stays in its cell is left alone (text selection in the
   *  editor); once it reaches another cell it selects a range of cells. */
  private readonly onDragMove = (event: MouseEvent): void => {
    const drag = this.drag;
    if (!drag || this.destroyed) return;
    if ((event.buttons & 1) === 0 || drag.flowId !== this.activeFlowId) {
      this.endDrag();
      return;
    }
    this.autoScroll(event);
    let at = this.cellFromPoint(event);
    if (!at) return;
    const same = at.row === drag.start.row && at.col === drag.start.col;
    if (drag.fromEditor) {
      if (same) return;
      // Leaving the edited cell: the edit ends (its text is saved) and the
      // drag becomes a cell range.
      drag.fromEditor = false;
      const edited = this.edit?.entryId ?? null;
      if (this.edit) this.stopEdit(false);
      this.focusSink();
      globalThis.getSelection?.()?.removeAllRanges();
      // Ending the edit can drop an empty entry and move rows up: anchor
      // on where the edited entry is now, and read the cell under the
      // pointer again from the re-placed rows.
      const pos = edited ? this.entryPos(edited) : null;
      if (pos) drag.start = pos;
      else if (edited) {
        const cursor = this.cursorFor(this.activeFlowId);
        drag.start = { row: cursor.row, col: cursor.col };
      }
      const now = this.cellFromPoint(event);
      if (now) at = now;
    }
    event.preventDefault();
    this.element.classList.add('is-range-dragging');
    this.setRange(drag.start, at);
  };

  /** Where an entry of the sheet on screen sits now, or null. */
  private entryPos(entryId: string): GridPoint | null {
    const layout = this.store.layout(this.activeFlowId);
    const row = layout.rowOf.get(entryId);
    const col = layout.colOf.get(entryId);
    return row === undefined || col === undefined ? null : { row, col };
  }

  /** Dragging past the top or bottom edge scrolls the sheet a step. */
  private autoScroll(event: MouseEvent): void {
    const box = this.scroller.getBoundingClientRect();
    if (!box.height) return;
    const edge = 24;
    if (event.clientY > box.bottom - edge) this.scroller.scrollTop += 20;
    else if (event.clientY < box.top + (this.head.offsetHeight || 0) + edge / 2) this.scroller.scrollTop -= 20;
  }

  // ── editing ──────────────────────────────────────────────────────────

  private startEdit(initialText?: string, caretAt: 'start' | 'end' = 'end'): void {
    if (this.destroyed) return;
    this.clearRange();
    const cursor = this.cursorFor(this.activeFlowId);
    let entryId = cursor.entryId;
    this.store.sealTyping();
    if (initialText !== undefined) {
      if (entryId) this.store.setText(this.activeFlowId, entryId, initialText);
      else entryId = this.quietly(() => this.store.createAt(this.activeFlowId, cursor.row, cursor.col, initialText));
    }
    const entry = entryId ? this.store.entry(this.activeFlowId, entryId) : undefined;
    this.edit = { flowId: this.activeFlowId, entryId: entry ? entry.id : null, row: cursor.row, col: cursor.col };
    if (entry) this.selectEntry(entry.id);
    this.editor.value = entry?.text ?? '';
    this.updateEmpty();
    this.renderWindow();
    this.placeEditor();
    focusNoScroll(this.editor);
    const at = caretAt === 'start' ? 0 : this.editor.value.length;
    this.editor.setSelectionRange(at, at);
    this.element.classList.add('is-editing');
    this.placeRing();
    this.vocab = null;
    this.lastExpansion = null;
    this.updateGhost();
  }

  // ── typing help (shorthand, ghost completion) ───────────────────────

  private vocabulary(): Vocabulary {
    if (!this.vocab) {
      const texts: string[] = [];
      for (const sheet of this.store.sheets()) {
        for (const id of this.store.layout(sheet.id).order) {
          if (this.edit && id === this.edit.entryId) continue;
          const text = this.store.entry(sheet.id, id)?.text;
          if (text) texts.push(text);
        }
      }
      for (const phrase of flowAssistConfig().headingPhrases()) texts.push(phrase);
      this.vocab = buildVocabulary(texts);
    }
    return this.vocab;
  }

  /** Show (or hide) the completion for the edited text. */
  private updateGhost(): void {
    const config = flowAssistConfig();
    const area = this.editor;
    const value = area.value;
    const atEnd = area.selectionStart === value.length && area.selectionEnd === value.length;
    let suffix: string | null = null;
    if (this.edit && atEnd && value) {
      // An answer to a recognised argument: offer the library's answer first.
      suffix = this.argHints.ghostFor(this.edit.flowId, this.edit.entryId, null, value);
    }
    if (!suffix && this.edit && config.autocomplete && atEnd && value && !/\s$/.test(value)) {
      suffix = suggestCompletion(value, this.vocabulary(), config.headingPhrases());
    }
    this.ghostSuffix = suffix || null;
    if (!this.ghostSuffix) {
      if (this.ghost.parentElement) this.ghost.remove();
      return;
    }
    const typed = document.createElement('span');
    typed.className = 'cm-flow-ghost-typed';
    typed.textContent = value;
    const rest = document.createElement('span');
    rest.className = 'cm-flow-ghost-rest';
    rest.textContent = this.ghostSuffix;
    this.ghost.replaceChildren(typed, rest);
    const cell = this.editor.parentElement;
    if (cell && this.ghost.parentElement !== cell) cell.appendChild(this.ghost);
  }

  /** Right Arrow at the end of the text takes the completion. */
  private acceptGhost(): boolean {
    const suffix = this.ghostSuffix;
    const area = this.editor;
    if (!suffix || !this.edit) return false;
    const end = area.value.length;
    if (area.selectionStart !== end || area.selectionEnd !== end) return false;
    area.setRangeText(suffix, end, end, 'end');
    this.lastExpansion = null;
    this.onEditorInput();
    return true;
  }

  /** Backspace right after a shorthand expansion restores the shorthand. */
  private revertExpansion(): boolean {
    const last = this.lastExpansion;
    const area = this.editor;
    if (!last || area.value !== last.after || area.selectionStart !== last.afterCaret || area.selectionEnd !== last.afterCaret) {
      return false;
    }
    area.value = last.before;
    area.setSelectionRange(last.beforeCaret, last.beforeCaret);
    this.lastExpansion = null;
    this.onEditorInput();
    return true;
  }

  /** Put the textarea in the edited cell (after any re-render). */
  private placeEditor(): void {
    if (!this.edit || this.edit.flowId !== this.activeFlowId) {
      if (this.editor.parentElement) this.editor.remove();
      return;
    }
    const cell = this.edit.entryId ? this.cellByEntry.get(this.edit.entryId) : this.cellAt(this.edit.row, this.edit.col);
    if (!cell) return;
    if (this.editor.parentElement !== cell) {
      const hadFocus = document.activeElement === this.editor;
      const start = this.editor.selectionStart;
      const end = this.editor.selectionEnd;
      this.grid.querySelector('.cm-flow-cell.is-editing')?.classList.remove('is-editing');
      cell.appendChild(this.editor);
      cell.classList.add('is-editing');
      if (hadFocus) {
        focusNoScroll(this.editor);
        this.editor.setSelectionRange(start, end);
      }
      // The completion follows the editor to its new cell.
      if (this.ghostSuffix && this.ghost.parentElement !== cell) cell.appendChild(this.ghost);
    }
    if (!this.edit.entryId) setCellText(cell, this.editor.value);
  }

  private onEditorInput(event?: Event): void {
    const edit = this.edit;
    if (!edit) return;
    const input = event as InputEvent | undefined;
    if (input && input.inputType === 'insertText' && typeof input.data === 'string' && input.data.length === 1) {
      this.lastExpansion = null;
      const config = flowAssistConfig();
      if (config.shorthandEnabled) {
        const area = this.editor;
        const caret = area.selectionStart ?? area.value.length;
        if (caret === area.selectionEnd) {
          const before = area.value;
          const expanded = expandShorthandAt(before, caret, config.shorthand);
          if (expanded) {
            area.value = expanded.value;
            area.setSelectionRange(expanded.caret, expanded.caret);
            this.lastExpansion = { before, beforeCaret: caret, after: expanded.value, afterCaret: expanded.caret };
          }
        }
      }
    } else if (input) {
      this.lastExpansion = null;
    }
    this.syncEditorText(edit);
    this.updateGhost();
    this.argHints.noteTyping(edit.flowId, edit.entryId);
  }

  private syncEditorText(edit: EditState): void {
    const value = this.editor.value;
    if (edit.entryId && this.store.entry(edit.flowId, edit.entryId)) {
      this.store.setText(edit.flowId, edit.entryId, value);
      return;
    }
    if (!value) return;
    const id = this.quietly(() => this.store.createAt(edit.flowId, edit.row, edit.col, value));
    if (id) {
      edit.entryId = id;
      this.selectEntry(id);
      this.placeEditor();
    }
  }

  /** Whether an entry with text sits below `entryId` in its column. */
  private hasTextBelow(flowId: string, entryId: string): boolean {
    const layout = flowId === this.activeFlowId && this.layout ? this.layout : this.store.layout(flowId);
    const row = layout.rowOf.get(entryId);
    const col = layout.colOf.get(entryId);
    if (row === undefined || col === undefined) return false;
    for (let r = row + 1; r < layout.rowCount; r += 1) {
      const id = layout.at(r, col);
      const below = id ? this.store.entry(flowId, id) : undefined;
      if (below && /\S/.test(below.text)) return true;
    }
    return false;
  }

  /** Where the caret sits in the editor, for arrow keys; null with a
   *  selection (the browser collapses it first). Visual lines come from
   *  the cell's own text under the editor (same font, width and wrap),
   *  measured only on an arrow press; without layout (tests) the text's
   *  line breaks stand in. */
  private caretEdges(): FlowCaretEdges | null {
    const area = this.editor;
    const value = area.value;
    const start = area.selectionStart ?? value.length;
    const end = area.selectionEnd ?? start;
    if (start !== end) return null;
    const edges: FlowCaretEdges = {
      atStart: start === 0,
      atEnd: start === value.length,
      firstLine: !value.slice(0, start).includes('\n'),
      lastLine: !value.slice(start).includes('\n'),
    };
    if (!edges.firstLine && !edges.lastLine) return edges;
    const node = area.parentElement?.querySelector('.cm-flow-text')?.firstChild;
    if (!node || node.nodeType !== Node.TEXT_NODE || (node as Text).data !== value || value.length === 0) return edges;
    const text = node as Text;
    const range = document.createRange();
    const lineTop = (offset: number): number | null => {
      // The caret's line is the line of the character after it (a soft
      // wrap puts the caret at the start of the next line); at the very
      // end, the last character's line.
      const from = offset < value.length ? offset : offset - 1;
      range.setStart(text, from);
      range.setEnd(text, from + 1);
      const rect = typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : null;
      return rect && rect.height > 0 ? rect.top : null;
    };
    const here = start === value.length && value.endsWith('\n') ? null : lineTop(start);
    if (here === null) return edges;
    const first = lineTop(0);
    const last = value.endsWith('\n') ? null : lineTop(value.length);
    if (first === null) return edges;
    const half = 2;
    if (edges.firstLine) edges.firstLine = here <= first + half;
    if (edges.lastLine && last !== null) edges.lastLine = here >= last - half;
    return edges;
  }

  /** Arrow past the edge of the text: go on editing the neighbouring cell,
   *  the caret on the side it came in from. An empty entry left behind
   *  stays as a blank line until the edit ends. */
  private moveEditing(dRow: number, dCol: number): void {
    const edit = this.edit;
    const layout = this.layout;
    if (!edit || !layout) return;
    const row = edit.row + dRow;
    const col = edit.col + dCol;
    if (row < 0 || col < 0 || col >= layout.colCount || row >= this.totalRows()) return;
    const flowId = edit.flowId;
    const leaving = edit.entryId;
    const entry = leaving ? this.store.entry(flowId, leaving) : undefined;
    const targetId = layout.at(row, col);
    this.stopEdit(false, true);
    if (
      leaving &&
      entry &&
      this.store.children(flowId, leaving).length > 0 &&
      this.store.isFreshEmpty(flowId, leaving)
    ) {
      // Typed into a cell inside another block, then erased: hand the
      // answers back (no row moves, so the target cell is unchanged).
      this.store.discardEmpty(flowId, leaving);
    } else if (
      leaving &&
      entry &&
      !/\S/.test(entry.text) &&
      this.store.children(flowId, leaving).length === 0 &&
      !this.pendingBlanks.includes(leaving)
    ) {
      // An empty line with nothing below it goes now, while it is still
      // the last undo step, when the move's target survives its removal
      // (the cell above, or an entry found again by id). Otherwise it
      // waits as a blank line until the edit ends.
      if (!this.hasTextBelow(flowId, leaving) && (dRow < 0 || targetId) && this.store.discardEmpty(flowId, leaving)) {
        if (targetId) this.selectEntry(targetId);
        else this.setCursor(row, col);
        this.startEdit(undefined, dRow > 0 || dCol > 0 ? 'start' : 'end');
        return;
      }
      this.pendingBlanks.push(leaving);
    }
    this.setCursor(row, col);
    this.startEdit(undefined, dRow > 0 || dCol > 0 ? 'start' : 'end');
    if (leaving && entry && /\S/.test(entry.text)) this.argHints.noteLeft(flowId, leaving);
  }

  /** The edit is over: blank lines with text below them in their column
   *  stay as spacing; the empty tail of a run of Enters goes. Runs once
   *  per edit, not per keystroke. */
  private dropPendingBlanks(flowId: string): void {
    const blanks = this.pendingBlanks;
    this.pendingBlanks = [];
    // Newest first, so each is still the top of the undo stack.
    for (let i = blanks.length - 1; i >= 0; i -= 1) {
      const id = blanks[i]!;
      if (!this.hasTextBelow(flowId, id)) this.store.discardEmpty(flowId, id);
    }
  }

  /** Leave edit mode. An entry left empty is removed, with any blank lines
   *  passed over on the way (`keepBlanks` keeps them all: the edit is only
   *  moving to another cell). */
  private stopEdit(refocus = true, keepBlanks = false): void {
    const edit = this.edit;
    if (!edit) return;
    this.edit = null;
    this.store.sealTyping();
    const cell = this.editor.parentElement;
    cell?.classList.remove('is-editing');
    const hadFocus = document.activeElement === this.editor;
    this.editor.remove();
    this.ghost.remove();
    this.ghostSuffix = null;
    this.lastExpansion = null;
    this.element.classList.remove('is-editing');
    if (!keepBlanks) {
      if (edit.entryId && !this.pendingBlanks.includes(edit.entryId)) this.store.discardEmpty(edit.flowId, edit.entryId);
      if (this.pendingBlanks.length > 0) this.dropPendingBlanks(edit.flowId);
    }
    if (!edit.entryId && cell) setCellText(cell, '');
    this.updateEmpty();
    this.placeRing();
    if (refocus && hadFocus) this.focusSink();
  }

  // ── commands ─────────────────────────────────────────────────────────

  private run(command: FlowCommand): void {
    const flowId = this.activeFlowId;
    const cursor = this.cursorFor(flowId);
    const entryId = this.edit ? this.edit.entryId : cursor.entryId;
    switch (command.kind) {
      case 'move': {
        if (this.edit) this.stopEdit();
        const c = this.cursorFor(flowId);
        this.setCursor(c.row + command.dRow, c.col + command.dCol);
        return;
      }
      case 'moveTo': {
        const layout = this.layout;
        if (!layout) return;
        const row = command.row === 'first' ? 0 : cursor.row;
        const col = command.col === 'first' ? 0 : command.col === 'last' ? layout.colCount - 1 : cursor.col;
        this.setCursor(row, col);
        return;
      }
      case 'sibling': {
        const edit = this.edit;
        let fromId = entryId;
        if (edit && !fromId) {
          // Editing an empty cell: give it an (empty) entry so the next
          // line is its sibling, as on paper.
          fromId = this.quietly(() => this.store.createAt(edit.flowId, edit.row, edit.col, ''));
          if (fromId && this.store.children(flowId, fromId).length > 0) {
            // The cell is inside another block: a blank entry there would
            // take over that block's answers. Take it back and just go
            // down a line, still editing.
            this.quietly(() => this.store.discardEmpty(flowId, fromId!));
            edit.entryId = null;
            this.moveEditing(1, 0);
            return;
          }
        }
        if (!fromId) {
          if (this.edit) this.stopEdit();
          this.run({ kind: 'move', dRow: 1, dCol: 0 });
          return;
        }
        if (edit) {
          // Enter while editing always gives a new line below, even from an
          // empty one: that one stays a blank line while the edit goes on.
          const entry = this.store.entry(flowId, fromId);
          this.stopEdit(false, true);
          if (entry && !/\S/.test(entry.text) && this.store.children(flowId, fromId).length === 0) {
            if (!this.pendingBlanks.includes(fromId)) this.pendingBlanks.push(fromId);
          }
        } else {
          this.stopEdit(false);
        }
        const id = this.store.insertSiblingAfter(flowId, fromId);
        if (id) {
          this.selectEntry(id);
          this.startEdit();
          this.argHints.noteLeft(flowId, fromId);
        } else if (this.pendingBlanks.length > 0) {
          this.dropPendingBlanks(flowId);
          this.focusSink();
        }
        return;
      }
      case 'editMove':
        this.moveEditing(command.dRow, command.dCol);
        return;
      case 'answer': {
        if (!entryId) {
          if (this.edit) this.stopEdit();
          this.run({ kind: 'move', dRow: 0, dCol: 1 });
          return;
        }
        this.stopEdit(false);
        const exists = this.store.entry(flowId, entryId);
        if (!exists) {
          // Tab on an empty new line: the line is dropped, keep the keyboard.
          this.focusSink();
          return;
        }
        const id = this.store.insertAnswer(flowId, entryId);
        if (id) {
          this.selectEntry(id);
          this.startEdit();
          this.argHints.noteLeft(flowId, entryId);
        } else {
          this.focusSink();
        }
        return;
      }
      case 'parent': {
        const entry = entryId ? this.store.entry(flowId, entryId) : undefined;
        const parentId = entry?.parentId ?? null;
        this.stopEdit();
        if (parentId && this.store.entry(flowId, parentId)) this.selectEntry(parentId);
        else if (!entry) this.run({ kind: 'move', dRow: 0, dCol: -1 });
        this.focusSink();
        return;
      }
      case 'reorder':
        if (entryId && this.store.moveEntry(flowId, entryId, command.delta)) {
          this.selectEntry(entryId);
          this.placeEditor();
        }
        return;
      case 'edit':
        this.startEdit();
        return;
      case 'type':
        this.startEdit(command.text);
        return;
      case 'stopEdit':
        this.stopEdit();
        return;
      case 'newline': {
        const area = this.editor;
        const start = area.selectionStart ?? area.value.length;
        const end = area.selectionEnd ?? start;
        area.setRangeText('\n', start, end, 'end');
        this.onEditorInput();
        return;
      }
      case 'mark':
        if (entryId) this.store.toggleStatus(flowId, entryId, command.status);
        return;
      case 'bold':
        if (entryId) this.store.toggleBold(flowId, [entryId]);
        return;
      case 'undo':
      case 'redo': {
        const wasEditing = Boolean(this.edit);
        // Undo walks the inserts back itself; blanks it leaves are kept.
        this.pendingBlanks = [];
        if (this.edit) {
          this.edit = null;
          this.editor.parentElement?.classList.remove('is-editing');
          this.editor.remove();
          this.ghost.remove();
          this.ghostSuffix = null;
          this.element.classList.remove('is-editing');
        }
        const focus = command.kind === 'undo' ? this.store.undo() : this.store.redo();
        this.applyFocus(focus);
        if (wasEditing) this.focusSink();
        return;
      }
      case 'save':
        this.opts.onRequestSave?.();
        return;
      case 'delete':
        if (!entryId) return;
        if (this.store.children(flowId, entryId).length > 0) {
          // Keep its answers: clear the text instead of deleting the block.
          this.store.setText(flowId, entryId, '');
          this.store.sealTyping();
        } else {
          this.store.deleteEntry(flowId, entryId);
        }
        return;
      case 'clear':
        if (this.findQuery) this.find('');
        return;
      case 'findNext':
        this.findNext(command.delta);
        return;
      case 'zoom':
        this.store.setZoom(command.delta === 0 ? 100 : this.store.zoomPercent + command.delta);
        return;
      case 'sheet':
        this.closeSheetMenu(false);
        this.finishRename(true, false);
        this.stepSheet(command.delta);
        return;
    }
  }

  private applyFocus(focus: FlowFocus | null): void {
    if (!focus) return;
    if (focus.flowId !== this.activeFlowId && this.store.sheet(focus.flowId)) {
      this.activeFlowId = focus.flowId;
      this.resetSheetView();
    }
    if (focus.entryId) this.selectEntry(focus.entryId);
    this.renderTabs();
  }

  private findNext(delta: 1 | -1): void {
    if (this.findMatches.length === 0) return;
    const cursor = this.cursorFor(this.activeFlowId);
    const index = cursor.entryId ? this.findMatches.indexOf(cursor.entryId) : -1;
    const next = index < 0 ? (delta > 0 ? 0 : this.findMatches.length - 1) : (index + delta + this.findMatches.length) % this.findMatches.length;
    const id = this.findMatches[next];
    if (id) this.selectEntry(id);
    this.findEl.textContent = `Find \u201c${this.findQuery}\u201d: ${next + 1} of ${this.findMatches.length}`;
  }

  private refreshFind(): void {
    const query = this.findQuery.toLowerCase();
    this.findMatches = [];
    if (query) {
      const layout = this.store.layout(this.activeFlowId);
      for (const id of layout.order) {
        if ((this.store.entry(this.activeFlowId, id)?.text ?? '').toLowerCase().includes(query)) {
          this.findMatches.push(id);
        }
      }
    }
    this.findEl.hidden = !query;
    this.findEl.textContent = query
      ? this.findMatches.length
        ? `Find \u201c${this.findQuery}\u201d: ${this.findMatches.length} found`
        : `Find \u201c${this.findQuery}\u201d: no matches`
      : '';
  }

  // ── clipboard ────────────────────────────────────────────────────────

  private hasFocus(): boolean {
    const active = document.activeElement;
    return Boolean(active && this.element.contains(active));
  }

  private readonly onDocCopy = (event: ClipboardEvent): void => {
    if (this.hasFocus()) this.onCopy(event, false);
  };

  private readonly onDocCut = (event: ClipboardEvent): void => {
    if (this.hasFocus()) this.onCopy(event, true);
  };

  private readonly onDocPaste = (event: ClipboardEvent): void => {
    if (this.hasFocus()) this.onPaste(event);
  };

  private onCopy(event: ClipboardEvent, cut: boolean): void {
    if (this.edit) return; // the textarea handles its own text
    const flowId = this.activeFlowId;
    const rect = this.rangeRect();
    if (rect) {
      // A range: every cell in it, in its shape.
      event.preventDefault();
      writeClip(event.clipboardData, this.store.clipRange(flowId, rect));
      if (cut) {
        this.store.clearRange(flowId, rect);
        this.clearRange();
      }
      return;
    }
    const cursor = this.cursorFor(flowId);
    if (!cursor.entryId) return;
    const clip = this.store.clipBlock(flowId, cursor.entryId);
    if (!clip) return;
    event.preventDefault();
    writeClip(event.clipboardData, clip);
    if (cut) this.store.deleteEntry(flowId, cursor.entryId);
  }

  private onPaste(event: ClipboardEvent): void {
    const clip = readClip(event.clipboardData);
    if (clip && clip.shape === 'range' && this.pasteClip(event, clip)) return;
    const text = event.clipboardData?.getData('text/plain') ?? '';
    if (!text) return;
    if (this.edit && !isStructuredPaste(text)) return; // plain text into the textarea
    event.preventDefault();
    const flowId = this.activeFlowId;
    let anchor: { row: number; col: number; entryId: string | null };
    if (this.edit) {
      const edit = this.edit;
      this.stopEdit(false);
      const alive = edit.entryId && this.store.entry(flowId, edit.entryId) ? edit.entryId : null;
      anchor = { row: edit.row, col: edit.col, entryId: alive };
    } else {
      const cursor = this.cursorFor(flowId);
      anchor = { row: cursor.row, col: cursor.col, entryId: cursor.entryId };
    }
    const created = this.store.pasteTsv(flowId, anchor, text);
    const last = created[created.length - 1];
    if (last) this.selectEntry(created[0] ?? last);
    this.focusSink();
  }

  /** Paste a copied range cell for cell from the cursor (or the selected
   *  range's top-left), keeping its shape; the pasted cells end up
   *  selected. False when the paste is left to the open editor. */
  private pasteClip(event: ClipboardEvent, clip: Parameters<FlowStore['pasteRange']>[3]): boolean {
    const single = clip.cells.length === 1 && (clip.cells[0]?.length ?? 0) <= 1;
    if (this.edit && single) return false; // one cell's text goes into the textarea
    event.preventDefault();
    const flowId = this.activeFlowId;
    let at: GridPoint;
    const rect = this.rangeRect();
    // Blank lines the edit made (the entry being edited, lines passed
    // over): kept while pasting, so the rows below do not shift up under
    // the paste (it would write over the next line); any still empty
    // afterwards go in the same undo step.
    let blanks: string[] = [];
    if (this.edit) {
      const edit = this.edit;
      blanks = [...this.pendingBlanks, ...(edit.entryId ? [edit.entryId] : [])];
      this.pendingBlanks = [];
      this.stopEdit(false, true);
      const pos = edit.entryId ? this.entryPos(edit.entryId) : null;
      at = pos ?? { row: edit.row, col: edit.col };
    } else if (rect) {
      at = { row: rect.top, col: rect.left };
    } else {
      const cursor = this.cursorFor(flowId);
      at = { row: cursor.row, col: cursor.col };
    }
    const result = this.store.transact(() => {
      const pasted = this.store.pasteRange(flowId, at.row, at.col, clip);
      const first = pasted?.entryIds[0];
      const before = first ? this.store.layout(flowId).rowOf.get(first) : undefined;
      for (const id of blanks) {
        const entry = this.store.entry(flowId, id);
        if (entry && !/\S/.test(entry.text) && this.store.children(flowId, id).length === 0) {
          this.store.deleteEntry(flowId, id);
        }
      }
      if (!pasted || !first || before === undefined) return pasted;
      // A blank above the paste going moves it up: keep the selection on it.
      const shift = (this.store.layout(flowId).rowOf.get(first) ?? before) - before;
      const r = pasted.rect;
      return { ...pasted, rect: { ...r, top: r.top + shift, bottom: r.bottom + shift } };
    });
    this.clearRange();
    if (result) {
      if (!this.layout) this.relayout();
      this.setCursor(result.rect.top, result.rect.left);
      this.setRange({ row: result.rect.top, col: result.rect.left }, { row: result.rect.bottom, col: result.rect.right });
    }
    this.focusSink();
    return true;
  }

  // ── events ───────────────────────────────────────────────────────────

  private bindEvents(tools: HTMLElement): void {
    this.scroller.addEventListener(
      'scroll',
      () => {
        this.scheduleRender();
        this.argHints.onScroll();
      },
      { passive: true },
    );

    this.grid.addEventListener('mousedown', (event) => {
      const target = event.target as HTMLElement;
      if (target === this.editor) {
        // Text selection inside the cell stays the textarea's; a drag out
        // of the cell turns into a cell range (onDragMove).
        if (event.button === 0 && this.edit) this.beginDrag({ row: this.edit.row, col: this.edit.col }, true);
        return;
      }
      const cell = target.closest<HTMLElement>('.cm-flow-cell');
      if (!cell || event.button !== 0) return;
      event.preventDefault();
      const row = Number(cell.dataset.row);
      const col = Number(cell.dataset.col);
      if (this.edit) this.stopEdit(false);
      if (event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
        // Shift+click: a range from the cursor (or the range's anchor).
        const cursor = this.cursorFor(this.activeFlowId);
        const anchor = this.range?.flowId === this.activeFlowId ? this.range.anchor : { row: cursor.row, col: cursor.col };
        this.setRange(anchor, { row, col });
        this.focusSink();
        return;
      }
      this.clearRange();
      this.setCursor(row, col, { reveal: false });
      this.focusSink();
      this.notifySpeech();
      this.beginDrag({ row, col }, false);
    });
    this.grid.addEventListener('dblclick', (event) => {
      const target = event.target as HTMLElement;
      if (target === this.editor) return;
      if (!target.closest('.cm-flow-cell')) return;
      event.preventDefault();
      this.startEdit();
    });
    // On the root: keys come from the focus sink or the editor, both outside
    // or inside the grid.
    this.element.addEventListener('keydown', (event) => this.onKeyDown(event));
    this.grid.addEventListener('focus', () => this.focusSink());
    this.sink.addEventListener('input', (event) => {
      if ((event as InputEvent).isComposing) return;
      this.takeSinkText();
    });
    this.sink.addEventListener('compositionend', () => this.takeSinkText());
    // While an entry is open the keyboard belongs to its textarea.
    this.sink.addEventListener('focus', () => {
      if (this.edit && this.edit.flowId === this.activeFlowId && this.editor.isConnected) focusNoScroll(this.editor);
    });
    // Document-level: with no text selection the browser targets <body>,
    // not the focused grid, so filter on focus instead.
    document.addEventListener('copy', this.onDocCopy);
    document.addEventListener('cut', this.onDocCut);
    document.addEventListener('paste', this.onDocPaste);
    this.editor.addEventListener('input', (event) => this.onEditorInput(event));
    // Moving the caret off the end hides the completion.
    this.editor.addEventListener('keyup', (event) => {
      if (event.key.startsWith('Arrow') || event.key === 'Home' || event.key === 'End') this.updateGhost();
    });
    this.editor.addEventListener('blur', () => {
      // Clicking elsewhere in the app ends the edit (text is already saved).
      queueMicrotask(() => {
        if (this.destroyed || !this.edit || document.activeElement === this.editor) return;
        if (this.element.contains(document.activeElement)) return;
        this.stopEdit(false);
      });
    });
    this.scroller.addEventListener(
      'wheel',
      (event) => {
        if (!(event.ctrlKey || event.metaKey)) return;
        event.preventDefault();
        this.store.setZoom(this.store.zoomPercent + (event.deltaY < 0 ? 10 : -10));
      },
      { passive: false },
    );

    this.addsEl.addEventListener('click', (event) => {
      const action = (event.target as HTMLElement).closest<HTMLElement>('[data-action]')?.dataset.action;
      if (action === 'add-aff' || action === 'add-neg') this.addSheet(action === 'add-aff' ? 'aff' : 'neg');
    });
    this.sheetsBtn.addEventListener('click', () => this.openSheetList());
    // Tabs that do not fit scroll sideways: the wheel scrolls them too, and
    // the faded ends follow.
    this.tabsEl.addEventListener('scroll', () => this.paintTabOverflow(), { passive: true });
    this.tabsEl.addEventListener(
      'wheel',
      (event) => {
        if (event.ctrlKey || event.metaKey || this.tabsEl.scrollWidth <= this.tabsEl.clientWidth) return;
        const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
        if (!delta) return;
        event.preventDefault();
        this.tabsEl.scrollLeft += delta;
      },
      { passive: false },
    );

    this.tabsEl.addEventListener('click', (event) => {
      const target = event.target as HTMLElement;
      const action = target.closest<HTMLElement>('[data-action]')?.dataset.action;
      const tab = target.closest<HTMLElement>('.cm-flow-tab');
      const flowId = tab?.dataset.flowId;
      if (!flowId) return;
      if (action === 'close-sheet') {
        event.stopPropagation();
        void this.deleteSheet(flowId);
        return;
      }
      if (target.closest('input')) return;
      // The active tab keeps its node, so a second click can make a
      // double-click.
      this.switchSheet(flowId);
    });
    this.tabsEl.addEventListener('dragstart', (event) => {
      const tab = (event.target as HTMLElement).closest<HTMLElement>('.cm-flow-tab');
      if (!tab?.dataset.flowId) return;
      this.dragFlowId = tab.dataset.flowId;
      tab.classList.add('is-dragging');
      event.dataTransfer?.setData('text/plain', tab.dataset.flowId);
      if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
    });
    this.tabsEl.addEventListener('dragover', (event) => {
      const tab = (event.target as HTMLElement).closest<HTMLElement>('.cm-flow-tab');
      if (!this.dragFlowId || !tab || tab.dataset.flowId === this.dragFlowId) return;
      event.preventDefault();
      this.tabsEl.querySelector('.is-drop-target')?.classList.remove('is-drop-target');
      tab.classList.add('is-drop-target');
    });
    this.tabsEl.addEventListener('drop', (event) => {
      const tab = (event.target as HTMLElement).closest<HTMLElement>('.cm-flow-tab');
      const dragged = this.dragFlowId;
      this.dragFlowId = null;
      if (!tab || !dragged) return;
      event.preventDefault();
      const index = this.store.sheets().findIndex((s) => s.id === tab.dataset.flowId);
      if (index >= 0) this.store.reorderSheet(dragged, index);
    });
    this.tabsEl.addEventListener('dragend', () => {
      this.dragFlowId = null;
      this.renderTabs();
    });
    // Double-click a tab to rename it; right-click for the sheet menu.
    this.tabsEl.addEventListener('dblclick', (event) => {
      const target = event.target as HTMLElement;
      if (target.closest('button, input')) return;
      const flowId = target.closest<HTMLElement>('.cm-flow-tab')?.dataset.flowId;
      if (!flowId) return;
      event.preventDefault();
      this.startRenameSheet(flowId);
    });
    this.tabsEl.addEventListener('contextmenu', (event) => {
      const target = event.target as HTMLElement;
      if (target.closest('input')) return;
      const flowId = target.closest<HTMLElement>('.cm-flow-tab')?.dataset.flowId;
      if (!flowId) return;
      event.preventDefault();
      event.stopPropagation();
      this.openSheetMenu(flowId, { x: event.clientX, y: event.clientY });
    });

    // Bar buttons act without taking focus: keys keep going to the sheet
    // (a focused button would swallow typing, and app shortcuts pressed on
    // it would reach the document behind the Flow).
    const keepFocus = (event: MouseEvent): void => {
      if ((event.target as HTMLElement).closest('button')) event.preventDefault();
    };
    tools.addEventListener('mousedown', keepFocus);
    this.tabsEl.addEventListener('mousedown', keepFocus);
    this.addsEl.addEventListener('mousedown', keepFocus);
    this.sheetsBtn.addEventListener('mousedown', keepFocus);
    tools.addEventListener('click', (event) => {
      const action = (event.target as HTMLElement).closest<HTMLElement>('[data-action]')?.dataset.action;
      if (action && !this.edit && !this.hasFocus()) this.focusSink();
      if (action === 'zoom-in') this.store.setZoom(this.store.zoomPercent + 10);
      else if (action === 'zoom-out') this.store.setZoom(this.store.zoomPercent - 10);
      else if (action === 'density') {
        this.density = this.density === 'compact' ? 'comfortable' : 'compact';
        writeDensity(this.density);
        this.applyScale();
        this.heightByKey.clear();
        this.offsetsDirty = true;
        this.repatchVisible();
      }
    });
  }

  private focusSink(): void {
    if (this.destroyed) return;
    focusNoScroll(this.sink);
  }

  /** Text typed into the focus sink (no keydown we could map): edit with it. */
  private takeSinkText(): void {
    const text = this.sink.value;
    this.sink.value = '';
    if (!text) return;
    if (this.edit) {
      // Focus slipped to the sink mid-edit (a click that landed between
      // the cells, an automation tool, dictation): the text belongs to the
      // entry being edited. Dropping it here used to lose the entry, since
      // the next Escape found it empty and removed it.
      const area = this.editor;
      const end = area.value.length;
      area.setRangeText(text, end, end, 'end');
      focusNoScroll(area);
      this.onEditorInput();
      return;
    }
    this.startEdit(text);
  }

  private onKeyDown(event: KeyboardEvent): void {
    if (this.destroyed || event.isComposing) return;
    if (event.target !== this.sink && event.target !== this.editor) return;
    const editing = Boolean(this.edit) && event.target === this.editor;
    if (this.edit && !editing) {
      // Focus left the textarea but we are still editing: end it first.
      this.stopEdit(false);
    }
    if (editing && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
      if (event.key === 'ArrowRight' && this.acceptGhost()) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (event.key === 'Backspace' && this.revertExpansion()) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
    }
    if (editing && this.onArgFollowKey(event)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (!editing && isArgHintKey(event)) {
      // Ctrl+Space: suggested answers for the selected argument.
      event.preventDefault();
      event.stopPropagation();
      this.argHints.open();
      return;
    }
    if (!editing && (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) {
      // The keyboard way to the sheet tab menu.
      event.preventDefault();
      event.stopPropagation();
      this.openSheetMenu(this.activeFlowId);
      return;
    }
    if (!editing && this.onRangeKey(event)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const cursor = this.cursorFor(this.activeFlowId);
    const hasEntry = Boolean(editing ? this.edit?.entryId : cursor.entryId);
    // Caret edges are measured only for a plain arrow while editing.
    const caret =
      editing && event.key.startsWith('Arrow') && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey
        ? this.caretEdges() ?? undefined
        : undefined;
    const command = commandForKey(event, editing ? 'edit' : 'nav', caret ? { hasEntry, caret } : { hasEntry });
    if (!command) return;
    event.preventDefault();
    event.stopPropagation();
    // Any other command acts on the cursor alone: the range goes.
    if (command.kind !== 'save' && command.kind !== 'zoom') this.clearRange();
    this.run(command);
    if (command.kind === 'move' || command.kind === 'editMove' || command.kind === 'moveTo' || command.kind === 'answer' || command.kind === 'parent') {
      this.notifySpeech();
    }
  }

  /** Keys for the suggestion chip that follows the typing (an argument
   *  just finished): Tab on an empty line or Ctrl+Space opens its
   *  answers, Esc hides it. True when the key was used. */
  private onArgFollowKey(event: KeyboardEvent): boolean {
    if (!this.argHints.editSubject()) return false;
    const plain = !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
    if (isArgHintKey(event)) return this.argHints.openSubject();
    if (plain && event.key === 'Tab' && !/\S/.test(this.editor.value)) return this.argHints.openSubject();
    if (plain && event.key === 'Escape') return this.argHints.dismissEdit();
    return false;
  }

  /** Range keys (not editing): Shift+arrows grow the range from the
   *  cursor; with a range, Escape drops it and Delete / Backspace clear
   *  its cells (one undo step). True when the key was used. */
  private onRangeKey(event: KeyboardEvent): boolean {
    const plainShift = event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey;
    const step: Record<string, [number, number]> = {
      ArrowUp: [-1, 0],
      ArrowDown: [1, 0],
      ArrowLeft: [0, -1],
      ArrowRight: [0, 1],
    };
    const delta = step[event.key];
    if (plainShift && delta) {
      this.extendRange(delta[0], delta[1]);
      return true;
    }
    const rect = this.rangeRect();
    if (!rect || event.ctrlKey || event.metaKey || event.altKey) return false;
    if (event.key === 'Escape') {
      this.clearRange();
      return true;
    }
    if (event.key === 'Delete' || event.key === 'Backspace') {
      this.store.clearRange(this.activeFlowId, rect);
      this.clearRange();
      return true;
    }
    return false;
  }

  /** Tell the host which speech the cursor is in, when that changed. */
  private notifySpeech(): void {
    const sheet = this.store.sheet(this.activeFlowId);
    if (!sheet || !this.opts.onActiveSpeech) return;
    const col = this.cursorFor(this.activeFlowId).col;
    const label = sheet.columns[col]?.label ?? '';
    const key = `${sheet.id}:${col}`;
    if (key === this.lastSpeechKey) return;
    this.lastSpeechKey = key;
    this.opts.onActiveSpeech({ flowId: sheet.id, col, label });
  }

  private addSheet(side: FlowSide): void {
    this.stopEdit(false);
    const id = this.store.addSheet(side);
    this.setActiveSheet(id);
    this.renderTabs();
    this.focusSink();
  }

  private async deleteSheet(flowId: string): Promise<void> {
    if (this.store.sheets().length <= 1) return;
    if (this.store.entryCount(flowId) > 0) {
      const title = this.sheetLabel(flowId);
      const ok = this.opts.onConfirmDeleteSheet
        ? await this.opts.onConfirmDeleteSheet(title)
        : Boolean(globalThis.confirm?.(`Delete "${title}"?`));
      if (this.destroyed) return;
      if (!ok) {
        this.focusSink();
        return;
      }
    }
    if (flowId === this.activeFlowId) this.stopEdit(false);
    this.store.deleteSheet(flowId);
    // The confirm dialog took focus; give it back to the sheet.
    this.focusSink();
  }

  /** Programmatic add (ribbon Add AFF / NEG). */
  addSheetFromCommand(side: FlowSide): void {
    this.addSheet(side);
  }

  /** The speech (column) the cursor is in on the sheet on screen. */
  activeSpeech(): { label: string; col: number; side: FlowSide } | null {
    const sheet = this.store.sheet(this.activeFlowId);
    if (!sheet || sheet.columns.length === 0) return null;
    const col = Math.max(0, Math.min(sheet.columns.length - 1, this.cursorFor(this.activeFlowId).col));
    const label = sheet.columns[col]?.label ?? '';
    return { label, col, side: speechSide(label, col, sheet.side) };
  }

  /** The name shown on the active sheet's tab. */
  activeSheetLabel(): string {
    return this.sheetLabel(this.activeFlowId);
  }

  /** Rename the sheet on screen (toolbar). */
  renameActiveSheet(title: string): boolean {
    const ok = this.store.renameSheet(this.activeFlowId, title);
    this.focusSink();
    return ok;
  }

  /** Delete the sheet on screen (toolbar); asks first when it has entries. */
  deleteActiveSheet(): Promise<void> {
    return this.deleteSheet(this.activeFlowId);
  }

  get sheetCount(): number {
    return this.store.sheets().length;
  }

  get currentDensity(): FlowDensity {
    return this.density;
  }

  /** Switch row spacing (toolbar); returns the new density. */
  toggleDensity(): FlowDensity {
    this.density = this.density === 'compact' ? 'comfortable' : 'compact';
    writeDensity(this.density);
    this.applyScale();
    this.heightByKey.clear();
    this.offsetsDirty = true;
    this.repatchVisible();
    return this.density;
  }
}

// ── helpers ────────────────────────────────────────────────────────────

function el(tag: string, className: string): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  return node;
}

function button(className: string, text: string, action: string): HTMLButtonElement {
  const node = document.createElement('button');
  node.type = 'button';
  node.className = className;
  node.textContent = text;
  node.dataset.action = action;
  return node;
}

function setCellText(cell: HTMLElement, text: string): void {
  const textEl = cell.firstElementChild as HTMLElement | null;
  if (!textEl) return;
  if (textEl.textContent !== text) textEl.textContent = text;
}

function focusNoScroll(node: HTMLElement): void {
  try {
    node.focus({ preventScroll: true });
  } catch {
    node.focus();
  }
}

function cssEscape(value: string): string {
  return globalThis.CSS?.escape ? globalThis.CSS.escape(value) : value.replace(/["\\]/g, '\\$&');
}

/** Which side gives a speech, from its label (1AC, NC, Block, 2AR...). */
export function speechSide(label: string, index: number, sheetSide: FlowSide): FlowSide {
  const upper = label.toUpperCase();
  if (/\bBLOCK\b/.test(upper)) return 'neg';
  if (/^\d?N/.test(upper)) return 'neg';
  if (/^\d?A/.test(upper)) return 'aff';
  // Unknown label: alternate from the sheet's own side.
  return index % 2 === 0 ? sheetSide : sheetSide === 'aff' ? 'neg' : 'aff';
}

function readDensity(): FlowDensity {
  try {
    return globalThis.localStorage?.getItem(DENSITY_KEY) === 'comfortable' ? 'comfortable' : 'compact';
  } catch {
    return 'compact';
  }
}

function writeDensity(density: FlowDensity): void {
  try {
    globalThis.localStorage?.setItem(DENSITY_KEY, density);
  } catch {
    // Storage blocked: the choice lasts for this session only.
  }
}

function requestFrame(fn: () => void): number {
  if (typeof requestAnimationFrame === 'function') return requestAnimationFrame(fn);
  return setTimeout(fn, 16) as unknown as number;
}

function cancelFrame(id: number): void {
  if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id);
  else clearTimeout(id);
}

// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditorState } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { createRound } from '../../src/editor/flow/flow-model.js';
import { FlowStore } from '../../src/editor/flow/flow-store.js';
import { createFlowWorkspace, type FlowWorkspace } from '../../src/editor/flow/flow-workspace.js';
import type { FlowCell } from '../../src/editor/flow/flow-types.js';
import {
  FLOW_CLIP_MIME,
  clampRect,
  clipFromHtml,
  clipToHtml,
  clipToParagraphs,
  clipToPlain,
  readClip,
  rectContains,
  rectOf,
  rectSize,
  stepPoint,
  type FlowClip,
} from '../../src/editor/flow/flow-range.js';
import { buildPastePlugin, flowClipSlice, type PastePluginCtx } from '../../src/editor/paste-plugin.js';
import { schema, newHeadingId } from '../../src/schema/index.js';

// ── range math ─────────────────────────────────────────────────────────

describe('Flow range math', () => {
  it('normalizes a rectangle from any two corners', () => {
    expect(rectOf({ row: 4, col: 2 }, { row: 1, col: 0 })).toEqual({ top: 1, left: 0, bottom: 4, right: 2 });
    expect(rectSize(rectOf({ row: 4, col: 2 }, { row: 1, col: 0 }))).toEqual({ rows: 4, cols: 3 });
    const rect = rectOf({ row: 1, col: 1 }, { row: 2, col: 3 });
    expect(rectContains(rect, 2, 3)).toBe(true);
    expect(rectContains(rect, 0, 1)).toBe(false);
    expect(rectContains(rect, 1, 4)).toBe(false);
  });

  it('clamps to the grid and steps the moving end inside it', () => {
    expect(clampRect({ top: -3, left: -1, bottom: 99, right: 9 }, 10, 5)).toEqual({ top: 0, left: 0, bottom: 9, right: 4 });
    expect(stepPoint({ row: 0, col: 4 }, -1, 1, 10, 5)).toEqual({ row: 0, col: 4 });
    expect(stepPoint({ row: 3, col: 2 }, 1, -1, 10, 5)).toEqual({ row: 4, col: 1 });
  });
});

// ── serialisation ──────────────────────────────────────────────────────

const sample: FlowClip = {
  v: 1,
  shape: 'range',
  cells: [
    [{ text: 'Util is the standard', bold: true }, { text: 'No — rights first' }, null],
    [null, { text: 'Extinction <outweighs> & "more"', status: 'extended' }, null],
  ],
};

function clipboard(flavors: Record<string, string> = {}) {
  return {
    flavors,
    getData: (type: string) => flavors[type] ?? '',
    setData: (type: string, value: string) => {
      flavors[type] = value;
    },
  };
}

describe('Flow clip serialisation', () => {
  it('plain text is tab-separated, one line per row, trailing blanks dropped', () => {
    expect(clipToPlain(sample)).toBe('Util is the standard\tNo — rights first\n\tExtinction <outweighs> & "more"');
    const multi: FlowClip = { v: 1, shape: 'range', cells: [[{ text: 'a\tb\nc' }]] };
    expect(clipToPlain(multi)).toBe('a b c');
  });

  it('html is a simple escaped table that carries the private format', () => {
    const html = clipToHtml(sample);
    expect(html).toContain('<table data-cm-flow=');
    expect(html).toContain('<td><b>Util is the standard</b></td>');
    expect(html).toContain('<td>Extinction &lt;outweighs&gt; &amp; &quot;more&quot;</td>');
    expect((html.match(/<tr>/g) ?? []).length).toBe(2);
    expect(clipFromHtml(html)).toEqual(sample);
  });

  it('reads the private flavour first, then the html fallback; junk reads as nothing', () => {
    const cb = clipboard({ [FLOW_CLIP_MIME]: JSON.stringify(sample) });
    expect(readClip(cb)).toEqual(sample);
    expect(readClip(clipboard({ 'text/html': clipToHtml(sample) }))).toEqual(sample);
    expect(readClip(clipboard({ [FLOW_CLIP_MIME]: '{not json', 'text/plain': 'x' }))).toBeNull();
    expect(readClip(clipboard({ [FLOW_CLIP_MIME]: JSON.stringify({ v: 2, cells: [] }) }))).toBeNull();
    // A getData that answers every type with the same text (some test
    // doubles, odd clipboards) is not mistaken for a Flow clip.
    expect(readClip({ getData: () => 'X\tY' })).toBeNull();
  });

  it('drops unknown fields and bad statuses from a pasted clip', () => {
    const raw = { v: 1, shape: 'range', cells: [[{ text: 'a', status: 'nuked', onclick: 'x', bold: 'yes' }, 7]] };
    expect(readClip(clipboard({ [FLOW_CLIP_MIME]: JSON.stringify(raw) }))).toEqual({
      v: 1,
      shape: 'range',
      cells: [[{ text: 'a' }, null]],
    });
  });

  it('a document paste reads one paragraph per non-empty cell, row by row', () => {
    expect(clipToParagraphs(sample)).toEqual(['Util is the standard', 'No — rights first', 'Extinction <outweighs> & "more"']);
  });
});

// ── store: copy, clear, paste ──────────────────────────────────────────

function setup() {
  const store = new FlowStore(createRound({ format: 'ld' }));
  const flowId = store.sheets()[0]!.id;
  return { store, flowId };
}

function cells(store: FlowStore, flowId: string): string[] {
  const layout = store.layout(flowId);
  const out: string[] = [];
  for (let r = 0; r < layout.rowCount; r += 1) {
    for (let c = 0; c < layout.colCount; c += 1) {
      const id = layout.at(r, c);
      if (id) out.push(`${r},${c}:${store.entry(flowId, id)!.text}`);
    }
  }
  return out;
}

/** A: a1 (a1x), a2 ; B: b1 */
function sampleSheet() {
  const { store, flowId } = setup();
  const a = store.createAt(flowId, 0, 0, 'A')!;
  const a1 = store.insertAnswer(flowId, a, 'a1')!;
  store.insertAnswer(flowId, a1, 'a1x');
  store.insertSiblingAfter(flowId, a1, 'a2');
  const b = store.insertSiblingAfter(flowId, a, 'B')!;
  store.insertAnswer(flowId, b, 'b1');
  store.toggleBold(flowId, [a1]);
  return { store, flowId, a, a1, b };
}

describe('FlowStore ranges', () => {
  it('copies a rectangle in its shape, with marks', () => {
    const { store, flowId } = sampleSheet();
    expect(cells(store, flowId)).toEqual(['0,0:A', '0,1:a1', '0,2:a1x', '1,1:a2', '2,0:B', '2,1:b1']);
    const clip = store.clipRange(flowId, { top: 0, left: 1, bottom: 2, right: 2 });
    expect(clip.cells).toEqual([
      [{ text: 'a1', bold: true }, { text: 'a1x' }],
      [{ text: 'a2' }, null],
      [{ text: 'b1' }, null],
    ]);
    expect(clipToPlain(clip)).toBe('a1\ta1x\na2\nb1');
  });

  it('clears a range as one undo step; an entry with answers outside keeps them', () => {
    const { store, flowId } = sampleSheet();
    // Column 0 rows 0-2: A has answers outside (cleared text), B too.
    store.clearRange(flowId, { top: 0, left: 1, bottom: 1, right: 2 });
    expect(cells(store, flowId)).toEqual(['0,0:A', '1,0:B', '1,1:b1']);
    store.undo();
    expect(cells(store, flowId)).toEqual(['0,0:A', '0,1:a1', '0,2:a1x', '1,1:a2', '2,0:B', '2,1:b1']);
    store.clearRange(flowId, { top: 0, left: 0, bottom: 0, right: 0 });
    expect(cells(store, flowId)).toEqual(['0,0:', '0,1:a1', '0,2:a1x', '1,1:a2', '2,0:B', '2,1:b1']);
  });

  it('pastes a clip cell for cell from a position, growing rows, as one undo step', () => {
    const { store, flowId } = sampleSheet();
    const clip = store.clipRange(flowId, { top: 0, left: 0, bottom: 2, right: 1 });
    const before = cells(store, flowId);
    const result = store.pasteRange(flowId, 5, 2, clip)!;
    expect(result.rect).toEqual({ top: 5, left: 2, bottom: 7, right: 3 });
    expect(cells(store, flowId).filter((c) => !before.includes(c))).toEqual(['5,2:A', '5,3:a1', '6,3:a2', '7,2:B', '7,3:b1']);
    // Marks come along.
    const at = store.layout(flowId).at(5, 3)!;
    expect(store.entry(flowId, at)!.bold).toBe(true);
    store.undo();
    expect(cells(store, flowId)).toEqual(before);
    store.redo();
    expect(cells(store, flowId)).toContain('7,3:b1');
  });

  it('pasting over entries rewrites their text and marks; undo restores both', () => {
    const { store, flowId } = sampleSheet();
    const clip: FlowClip = { v: 1, shape: 'range', cells: [[{ text: 'X', italic: true, status: 'dropped' }, { text: 'Y' }]] };
    store.pasteRange(flowId, 2, 0, clip);
    expect(cells(store, flowId)).toContain('2,0:X');
    expect(cells(store, flowId)).toContain('2,1:Y');
    const b = store.layout(flowId).at(2, 0)!;
    expect(store.entry(flowId, b)).toMatchObject({ italic: true, status: 'dropped' });
    store.undo();
    expect(cells(store, flowId)).toContain('2,0:B');
    expect(store.entry(flowId, b)!.italic).toBeUndefined();
    expect(store.entry(flowId, b)!.status).toBeUndefined();
  });

  it('columns past the last speech join the last one', () => {
    const { store, flowId } = setup();
    const cols = store.sheet(flowId)!.columns.length;
    const clip: FlowClip = { v: 1, shape: 'range', cells: [[{ text: 'p' }, { text: 'q' }, { text: 'r' }]] };
    store.pasteRange(flowId, 0, cols - 2, clip);
    expect(cells(store, flowId)).toEqual([`0,${cols - 2}:p`, `0,${cols - 1}:q r`]);
  });
});

// ── view: drag, keys, clipboard events ─────────────────────────────────

let ws: FlowWorkspace | null = null;
let mount: HTMLElement;

function open(rows: string[][]) {
  mount = document.createElement('div');
  document.body.appendChild(mount);
  const round = createRound({ format: 'ld' });
  const sheet = round.flows[0]!;
  sheet.rows = rows.map((row, r) => sheet.columns.map((_, c): FlowCell => ({ id: `c${r}-${c}`, text: row[c] ?? '' })));
  ws = createFlowWorkspace({ mount, round, onChange: vi.fn() });
  return ws;
}

afterEach(() => {
  ws?.destroy();
  ws = null;
  mount?.remove();
});

const sink = () => mount.querySelector<HTMLElement>('.cm-flow-sink')!;
const editor = () => mount.querySelector<HTMLTextAreaElement>('.cm-flow-editor');
const wash = () => mount.querySelector<HTMLElement>('.cm-flow-range')!;
const cellEl = (row: number, col: number) =>
  mount.querySelector<HTMLElement>(`.cm-flow-cell[data-row="${row}"][data-col="${col}"]`)!;

function mouse(target: HTMLElement, type: string, init: MouseEventInit = {}): void {
  target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, buttons: 1, ...init }));
}

function key(target: HTMLElement, k: string, mods: KeyboardEventInit = {}): void {
  target.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...mods }));
}

function clipEvent(type: 'copy' | 'cut' | 'paste', flavors: Record<string, string>): ClipboardEvent {
  const event = new Event(type, { bubbles: true, cancelable: true }) as ClipboardEvent;
  Object.defineProperty(event, 'clipboardData', { value: clipboard(flavors) });
  document.dispatchEvent(event);
  return event;
}

function visibleCells(): string[] {
  const out: string[] = [];
  mount.querySelectorAll<HTMLElement>('.cm-flow-cell.has-entry').forEach((cell) => {
    out.push(`${cell.dataset.row},${cell.dataset.col}:${cell.textContent}`);
  });
  return out.sort();
}

describe('Flow view ranges', () => {
  const rows = [
    ['A', 'a1'],
    ['', 'a2'],
    ['B', 'b1'],
  ];

  it('a drag across cells selects the rectangle; a plain click clears it', () => {
    open(rows);
    mouse(cellEl(0, 0), 'mousedown');
    mouse(cellEl(1, 0), 'mousemove');
    mouse(cellEl(2, 1), 'mousemove');
    mouse(cellEl(2, 1), 'mouseup', { buttons: 0 });
    expect(wash().hidden).toBe(false);
    expect(wash().dataset.rows).toBe('3');
    expect(wash().dataset.cols).toBe('2');
    // The cursor stays where the drag began.
    expect(ws!.element.querySelector('.cm-flow-cell.is-active')).toBe(cellEl(0, 0));
    mouse(cellEl(1, 1), 'mousedown');
    mouse(cellEl(1, 1), 'mouseup', { buttons: 0 });
    expect(wash().hidden).toBe(true);
  });

  it('a drag that stays in the edited cell stays a text selection; leaving it makes a range', () => {
    open(rows);
    sink().focus();
    key(sink(), 'F2');
    const area = editor()!;
    expect(area).not.toBeNull();
    mouse(area, 'mousedown');
    mouse(area, 'mousemove');
    mouse(cellEl(0, 0), 'mousemove');
    expect(editor()).not.toBeNull();
    expect(wash().hidden).toBe(true);
    // Out of the cell: the edit ends and the drag selects cells.
    mouse(cellEl(1, 1), 'mousemove');
    expect(editor()).toBeNull();
    expect(wash().hidden).toBe(false);
    expect(wash().dataset.rows).toBe('2');
    expect(wash().dataset.cols).toBe('2');
  });

  it('Shift+click and Shift+arrows extend from the cursor; Escape clears', () => {
    open(rows);
    sink().focus();
    mouse(cellEl(2, 1), 'mousedown', { shiftKey: true });
    expect(wash().dataset.rows).toBe('3');
    expect(wash().dataset.cols).toBe('2');
    key(sink(), 'Escape');
    expect(wash().hidden).toBe(true);
    key(sink(), 'ArrowDown', { shiftKey: true });
    key(sink(), 'ArrowRight', { shiftKey: true });
    expect(wash().dataset.rows).toBe('2');
    expect(wash().dataset.cols).toBe('2');
    // Back to one cell: no range.
    key(sink(), 'ArrowUp', { shiftKey: true });
    key(sink(), 'ArrowLeft', { shiftKey: true });
    expect(wash().hidden).toBe(true);
    // A plain arrow moves the cursor and drops a range.
    key(sink(), 'ArrowDown', { shiftKey: true });
    key(sink(), 'ArrowRight');
    expect(wash().hidden).toBe(true);
  });

  it('copies a range as plain, html and private flavours', () => {
    open(rows);
    sink().focus();
    mouse(cellEl(2, 1), 'mousedown', { shiftKey: true });
    const flavors: Record<string, string> = {};
    const event = clipEvent('copy', flavors);
    expect(event.defaultPrevented).toBe(true);
    expect(flavors['text/plain']).toBe('A\ta1\n\ta2\nB\tb1');
    expect(flavors['text/html']).toContain('<td>b1</td>');
    expect(JSON.parse(flavors[FLOW_CLIP_MIME]!).cells[2][0]).toEqual({ text: 'B' });
  });

  it('cut copies then clears the range; one undo brings it all back', () => {
    open(rows);
    sink().focus();
    mouse(cellEl(1, 1), 'mousedown');
    mouse(cellEl(2, 1), 'mousedown', { shiftKey: true });
    const flavors: Record<string, string> = {};
    clipEvent('cut', flavors);
    expect(flavors['text/plain']).toBe('a2\nb1');
    expect(visibleCells()).toEqual(['0,0:A', '0,1:a1', '1,0:B']);
    key(sink(), 'z', { ctrlKey: true });
    expect(visibleCells()).toEqual(['0,0:A', '0,1:a1', '1,1:a2', '2,0:B', '2,1:b1']);
  });

  it('Delete clears the range as one undo step', () => {
    open(rows);
    sink().focus();
    mouse(cellEl(0, 1), 'mousedown');
    mouse(cellEl(1, 1), 'mousedown', { shiftKey: true });
    key(sink(), 'Delete');
    expect(visibleCells()).toEqual(['0,0:A', '1,0:B', '1,1:b1']);
    key(sink(), 'z', { ctrlKey: true });
    expect(visibleCells()).toEqual(['0,0:A', '0,1:a1', '1,1:a2', '2,0:B', '2,1:b1']);
  });

  it('pastes a copied range in its shape at the cursor, selects it, one undo step', () => {
    open(rows);
    sink().focus();
    mouse(cellEl(0, 0), 'mousedown');
    mouse(cellEl(2, 1), 'mousedown', { shiftKey: true });
    const flavors: Record<string, string> = {};
    clipEvent('copy', flavors);
    mouse(cellEl(4, 2), 'mousedown');
    clipEvent('paste', flavors);
    expect(visibleCells()).toEqual([
      '0,0:A',
      '0,1:a1',
      '1,1:a2',
      '2,0:B',
      '2,1:b1',
      '4,2:A',
      '4,3:a1',
      '5,3:a2',
      '6,2:B',
      '6,3:b1',
    ]);
    expect(wash().dataset.rows).toBe('3');
    key(sink(), 'z', { ctrlKey: true });
    expect(visibleCells()).toEqual(['0,0:A', '0,1:a1', '1,1:a2', '2,0:B', '2,1:b1']);
  });

  it('a range copied in one Flow pastes into another (system clipboard flavours only)', () => {
    open(rows);
    sink().focus();
    mouse(cellEl(2, 1), 'mousedown', { shiftKey: true });
    const flavors: Record<string, string> = {};
    clipEvent('copy', flavors);
    ws!.destroy();
    mount.remove();
    open([['Other']]);
    sink().focus();
    mouse(cellEl(2, 0), 'mousedown');
    // Only the html flavour survives some hops: it still carries the shape.
    clipEvent('paste', { 'text/html': flavors['text/html']!, 'text/plain': flavors['text/plain']! });
    expect(visibleCells()).toEqual(['0,0:Other', '2,0:A', '2,1:a1', '3,1:a2', '4,0:B', '4,1:b1']);
  });

  it('pasting a range while editing a new empty line pastes on that line, not over the next', () => {
    open([['A'], ['C']]);
    sink().focus();
    key(sink(), 'F2');
    key(editor()!, 'Enter'); // empty sibling under A, C pushed down
    expect(editor()).not.toBeNull();
    const clip: FlowClip = { v: 1, shape: 'range', cells: [[{ text: 'P' }, { text: 'p' }]] };
    clipEvent('paste', { [FLOW_CLIP_MIME]: JSON.stringify(clip) });
    expect(visibleCells()).toEqual(['0,0:A', '1,0:P', '1,1:p', '2,0:C']);
    expect(wash().dataset.cols).toBe('2');
  });

  it('dragging out of an editor whose empty line goes anchors on the cursor row, not a phantom row', () => {
    open([['A'], ['C']]);
    sink().focus();
    key(sink(), 'F2');
    key(editor()!, 'Enter'); // empty line under A, C pushed to row 2
    const area = editor()!;
    expect(area.closest<HTMLElement>('.cm-flow-cell')!.dataset.row).toBe('1');
    mouse(area, 'mousedown');
    mouse(cellEl(2, 1), 'mousemove');
    expect(editor()).toBeNull();
    // The empty line went, so C is back on row 1; the range is rows 1-2.
    expect(visibleCells()).toEqual(['0,0:A', '1,0:C']);
    expect(wash().hidden).toBe(false);
    expect(wash().dataset.rows).toBe('2');
    expect(wash().dataset.cols).toBe('2');
  });

  it('spreadsheet text still fills cells as entries', () => {
    open([['A']]);
    sink().focus();
    clipEvent('paste', { 'text/plain': 'X\tx answer\nY' });
    expect(visibleCells()).toEqual(['0,0:A', '1,0:X', '1,1:x answer', '2,0:Y']);
  });
});

// ── document paste ─────────────────────────────────────────────────────

describe('Flow cells pasted into a document', () => {
  const ctx: PastePluginCtx = {
    condenseOnPaste: () => false,
    paragraphIntegrity: () => false,
    usePilcrows: () => false,
    headingMode: () => 'respect',
    smartPasteConversion: () => false,
  };

  it('into a single-line block (tag, cite) the cells join on one line', () => {
    const data = clipboard({ [FLOW_CLIP_MIME]: JSON.stringify(sample) });
    for (const parent of ['tag', 'cite_paragraph']) {
      const slice = flowClipSlice(data as unknown as DataTransfer, parent)!;
      expect(slice.content.childCount).toBe(1);
      expect(slice.content.textBetween(0, slice.content.size)).toBe(
        'Util is the standard No — rights first Extinction <outweighs> & "more"',
      );
    }
  });

  it('become one paragraph per cell, not a table or tab soup', () => {
    const data = clipboard({ [FLOW_CLIP_MIME]: JSON.stringify(sample), 'text/html': clipToHtml(sample) });
    const slice = flowClipSlice(data as unknown as DataTransfer)!;
    expect(slice.content.childCount).toBe(3);
    expect(slice.content.child(2).textContent).toBe('Extinction <outweighs> & "more"');
    expect(flowClipSlice(clipboard({ 'text/plain': 'a\tb' }) as unknown as DataTransfer)).toBeNull();

    const doc = schema.nodes['doc']!.create(null, [
      schema.nodes['card']!.createChecked(null, [
        schema.nodes['tag']!.create({ id: newHeadingId() }, schema.text('T')),
        schema.nodes['card_body']!.create(null, schema.text('body')),
      ]),
    ]);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const view = new EditorView(container, { state: EditorState.create({ doc, plugins: [buildPastePlugin(ctx)] }) });
    const plugin = view.state.plugins.find((p) => p.props.handlePaste)!;
    const event = { preventDefault: () => {}, clipboardData: { files: [], ...data } } as unknown as ClipboardEvent;
    const handled = plugin.props.handlePaste!.call(plugin, view, event, view.state.doc.slice(0, 0));
    expect(handled).toBe(true);
    const text = view.state.doc.textContent;
    expect(text).toContain('Util is the standard');
    expect(text).toContain('No — rights first');
    expect(text).not.toContain('\t');
    let tables = 0;
    view.state.doc.descendants((node) => {
      if (node.type.name === 'table') tables += 1;
    });
    expect(tables).toBe(0);
    view.destroy();
    container.remove();
  });
});

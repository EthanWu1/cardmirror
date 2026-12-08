/**
 * Cell ranges and the Flow clipboard format. Pure: no DOM besides an
 * optional DOMParser for reading HTML.
 *
 * A range is a rectangle of grid positions (rows x speeches) on one sheet,
 * the way the grid looks on screen. Copying it writes three flavours:
 *
 * - text/plain: one line per row, a tab between columns (spreadsheets and
 *   plain text editors);
 * - text/html: a simple table (rich editors, spreadsheets), carrying the
 *   private format in a data attribute as a fallback;
 * - FLOW_CLIP_MIME: the private format, so a Flow-to-Flow paste keeps the
 *   shape and each cell's marks exactly.
 */
import { isFlowEntryStatus, type FlowEntryStatus } from './flow-schema.js';

export const FLOW_CLIP_MIME = 'application/x-cardmirror-flow+json';
/** Hard limits on a pasted range: a hostile clipboard cannot make the
 *  Flow build a million entries. */
export const MAX_CLIP_ROWS = 2000;
export const MAX_CLIP_COLS = 32;
const MAX_CELL_CHARS = 20000;

export interface GridPoint {
  row: number;
  col: number;
}

/** Inclusive rectangle of grid positions. */
export interface CellRect {
  top: number;
  left: number;
  bottom: number;
  right: number;
}

export interface FlowClipCell {
  text: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  status?: FlowEntryStatus;
}

export interface FlowClip {
  v: 1;
  /** 'range': a selected rectangle (pastes cell for cell at the cursor).
   *  'block': one entry and its answers (pastes as new entries). */
  shape: 'range' | 'block';
  /** Rows of cells; null is an empty position. */
  cells: (FlowClipCell | null)[][];
}

export function rectOf(a: GridPoint, b: GridPoint): CellRect {
  return {
    top: Math.min(a.row, b.row),
    left: Math.min(a.col, b.col),
    bottom: Math.max(a.row, b.row),
    right: Math.max(a.col, b.col),
  };
}

export function rectContains(rect: CellRect, row: number, col: number): boolean {
  return row >= rect.top && row <= rect.bottom && col >= rect.left && col <= rect.right;
}

export function rectSize(rect: CellRect): { rows: number; cols: number } {
  return { rows: rect.bottom - rect.top + 1, cols: rect.right - rect.left + 1 };
}

/** Keep a rectangle inside a grid of `rows` x `cols` (both at least 1). */
export function clampRect(rect: CellRect, rows: number, cols: number): CellRect {
  const maxRow = Math.max(0, rows - 1);
  const maxCol = Math.max(0, cols - 1);
  const clamp = (v: number, max: number): number => Math.max(0, Math.min(max, Math.trunc(v)));
  return {
    top: clamp(rect.top, maxRow),
    left: clamp(rect.left, maxCol),
    bottom: clamp(rect.bottom, maxRow),
    right: clamp(rect.right, maxCol),
  };
}

/** Move a range's moving end (Shift+arrow), kept inside the grid. */
export function stepPoint(point: GridPoint, dRow: number, dCol: number, rows: number, cols: number): GridPoint {
  return {
    row: Math.max(0, Math.min(Math.max(0, rows - 1), point.row + dRow)),
    col: Math.max(0, Math.min(Math.max(0, cols - 1), point.col + dCol)),
  };
}

function cleanCell(text: string): string {
  return String(text ?? '').replace(/\t/g, ' ').replace(/[\r\n]+/g, ' ');
}

/** Tab-separated: one line per row; trailing empty cells dropped. */
export function clipToPlain(clip: FlowClip): string {
  return clip.cells
    .map((row) => {
      const values = row.map((cell) => (cell ? cleanCell(cell.text) : ''));
      while (values.length > 1 && values[values.length - 1] === '') values.pop();
      return values.join('\t');
    })
    .join('\n');
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** A simple table; the private format rides along in `data-cm-flow`. */
export function clipToHtml(clip: FlowClip): string {
  const rows = clip.cells
    .map((row) => {
      const cells = row
        .map((cell) => {
          if (!cell || !cell.text) return '<td></td>';
          let inner = escapeHtml(cell.text).replace(/\r?\n/g, '<br>');
          if (cell.underline) inner = `<u>${inner}</u>`;
          if (cell.italic) inner = `<i>${inner}</i>`;
          if (cell.bold) inner = `<b>${inner}</b>`;
          return `<td>${inner}</td>`;
        })
        .join('');
      return `<tr>${cells}</tr>`;
    })
    .join('');
  const data = escapeHtml(JSON.stringify(clip));
  return `<meta charset="utf-8"><table data-cm-flow="${data}"><tbody>${rows}</tbody></table>`;
}

/** The texts of a clip, one per non-empty cell, row by row: what a
 *  document paste shows (one paragraph per cell). */
export function clipToParagraphs(clip: FlowClip): string[] {
  const out: string[] = [];
  for (const row of clip.cells) {
    for (const cell of row) {
      const text = cell ? cell.text.replace(/\s+/g, ' ').trim() : '';
      if (text) out.push(text);
    }
  }
  return out;
}

/** Validate a parsed clip; null when unusable. Sizes are capped. */
export function readClipValue(raw: unknown): FlowClip | null {
  if (!isRecord(raw) || raw.v !== 1 || !Array.isArray(raw.cells)) return null;
  const shape = raw.shape === 'block' ? 'block' : 'range';
  const cells: (FlowClipCell | null)[][] = [];
  for (const rawRow of raw.cells.slice(0, MAX_CLIP_ROWS)) {
    if (!Array.isArray(rawRow)) return null;
    const row: (FlowClipCell | null)[] = [];
    for (const rawCell of rawRow.slice(0, MAX_CLIP_COLS)) {
      if (!isRecord(rawCell) || typeof rawCell.text !== 'string') {
        row.push(null);
        continue;
      }
      const cell: FlowClipCell = { text: rawCell.text.slice(0, MAX_CELL_CHARS) };
      if (rawCell.bold === true) cell.bold = true;
      if (rawCell.italic === true) cell.italic = true;
      if (rawCell.underline === true) cell.underline = true;
      if (isFlowEntryStatus(rawCell.status)) cell.status = rawCell.status;
      row.push(cell);
    }
    cells.push(row);
  }
  if (cells.length === 0) return null;
  return { v: 1, shape, cells };
}

export function parseClipJson(json: string): FlowClip | null {
  if (!json || json.length > 8_000_000) return null;
  try {
    return readClipValue(JSON.parse(json));
  } catch {
    return null;
  }
}

/** The private clip carried in an HTML table's `data-cm-flow`. */
export function clipFromHtml(html: string): FlowClip | null {
  if (!html || !html.includes('data-cm-flow')) return null;
  if (typeof DOMParser !== 'function') return null;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const value = doc.querySelector('[data-cm-flow]')?.getAttribute('data-cm-flow');
  return value ? parseClipJson(value) : null;
}

interface ClipboardReader {
  getData(type: string): string;
  types?: readonly string[] | DOMStringList;
}

/** The Flow clip on a clipboard (private flavour, then the HTML fallback). */
export function readClip(data: ClipboardReader | null | undefined): FlowClip | null {
  if (!data) return null;
  let clip: FlowClip | null = null;
  try {
    clip = parseClipJson(data.getData(FLOW_CLIP_MIME) ?? '');
  } catch {
    clip = null;
  }
  if (clip) return clip;
  try {
    return clipFromHtml(data.getData('text/html') ?? '');
  } catch {
    return null;
  }
}

/** Write every flavour of a clip. text/plain goes last. */
export function writeClip(data: { setData(type: string, value: string): void } | null | undefined, clip: FlowClip): void {
  if (!data) return;
  try {
    data.setData(FLOW_CLIP_MIME, JSON.stringify(clip));
  } catch {
    // A clipboard that refuses custom types still gets the HTML fallback.
  }
  data.setData('text/html', clipToHtml(clip));
  data.setData('text/plain', clipToPlain(clip));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

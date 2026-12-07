/**
 * Argument model for a Flow sheet.
 *
 * The v1 file stores each sheet as a grid of cells (rows x speeches). The
 * argument model stores what the grid only implies: each entry is one
 * argument in one speech, and `parentId` names the argument it answers
 * (an entry in an earlier speech). Rows are derived from this tree by
 * flow-layout.ts, so an answer always sits on the row of what it answers.
 *
 * Files keep the v1 grid (so older builds still open them) and add
 * `round.argumentModel` with a hash of the grid it was written with. When
 * an older build edits the grid, the hash no longer matches and the model
 * is rebuilt from the grid (flow-migrate.ts), so no text is ever lost.
 */

export type FlowEntryStatus = 'dropped' | 'conceded' | 'extended' | 'turned';

export const FLOW_ENTRY_STATUSES: readonly FlowEntryStatus[] = ['dropped', 'conceded', 'extended', 'turned'];

/** Single-key marks (not editing): D, C, E, T. */
export const FLOW_STATUS_BY_KEY: Readonly<Record<string, FlowEntryStatus>> = {
  d: 'dropped',
  c: 'conceded',
  e: 'extended',
  t: 'turned',
};

export const FLOW_STATUS_LABEL: Readonly<Record<FlowEntryStatus, string>> = {
  dropped: 'Dropped',
  conceded: 'Conceded',
  extended: 'Extended',
  turned: 'Turned',
};

export interface FlowEntry {
  id: string;
  /** Column (speech) index in the sheet. */
  speech: number;
  /** The entry this one answers, in an earlier speech; null for a new argument. */
  parentId: string | null;
  /** Position among the parent's answers (or among the sheet's new arguments). */
  order: number;
  text: string;
  bold?: boolean;
  status?: FlowEntryStatus;
  /** Blank rows kept above this entry's block (preserves a grid's spacing). */
  gapBefore?: number;
  italic?: boolean;
  underline?: boolean;
  color?: string;
  backgroundColor?: string;
  /** Id of the speech-doc heading this entry came from (fill / import). */
  sourceHeadingId?: string;
}

export interface FlowSheetArguments {
  flowId: string;
  /** Hash of the grid this model was written alongside (see hashGrid). */
  gridHash: string;
  entries: FlowEntry[];
}

export interface FlowArgumentModel {
  v: 2;
  /** Hash over every sheet's grid hash, in order. */
  gridHash: string;
  sheets: FlowSheetArguments[];
}

export function createEntryId(): string {
  return `e-${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 6)}`;
}

/** FNV-1a 32-bit, hex. Fast and stable; not cryptographic. */
export function fnv1a(input: string, seed = 0x811c9dc5): string {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

export function isFlowEntryStatus(value: unknown): value is FlowEntryStatus {
  return typeof value === 'string' && (FLOW_ENTRY_STATUSES as readonly string[]).includes(value);
}

/** Validate a stored argument model. Returns null when it is unusable. */
export function readArgumentModel(raw: unknown): FlowArgumentModel | null {
  if (!isRecord(raw) || raw.v !== 2 || !Array.isArray(raw.sheets)) return null;
  const sheets: FlowSheetArguments[] = [];
  for (const rawSheet of raw.sheets) {
    if (!isRecord(rawSheet) || typeof rawSheet.flowId !== 'string' || typeof rawSheet.gridHash !== 'string') continue;
    if (!Array.isArray(rawSheet.entries)) continue;
    const entries: FlowEntry[] = [];
    for (const rawEntry of rawSheet.entries) {
      const entry = readEntry(rawEntry);
      if (entry) entries.push(entry);
    }
    sheets.push({ flowId: rawSheet.flowId, gridHash: rawSheet.gridHash, entries });
  }
  return { v: 2, gridHash: typeof raw.gridHash === 'string' ? raw.gridHash : '', sheets };
}

function readEntry(raw: unknown): FlowEntry | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || !raw.id) return null;
  const speech = Number(raw.speech);
  if (!Number.isInteger(speech) || speech < 0) return null;
  const entry: FlowEntry = {
    id: raw.id,
    speech,
    parentId: typeof raw.parentId === 'string' && raw.parentId ? raw.parentId : null,
    order: Number.isFinite(Number(raw.order)) ? Number(raw.order) : 0,
    text: typeof raw.text === 'string' ? raw.text : String(raw.text ?? ''),
  };
  if (raw.bold === true) entry.bold = true;
  if (isFlowEntryStatus(raw.status)) entry.status = raw.status;
  const gap = Number(raw.gapBefore);
  if (Number.isInteger(gap) && gap > 0) entry.gapBefore = Math.min(gap, 10000);
  if (raw.italic === true) entry.italic = true;
  if (raw.underline === true) entry.underline = true;
  if (typeof raw.color === 'string' && raw.color) entry.color = raw.color;
  if (typeof raw.backgroundColor === 'string' && raw.backgroundColor) entry.backgroundColor = raw.backgroundColor;
  if (typeof raw.sourceHeadingId === 'string' && raw.sourceHeadingId) entry.sourceHeadingId = raw.sourceHeadingId;
  return entry;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

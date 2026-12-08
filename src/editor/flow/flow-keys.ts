/**
 * Flowline-style key map. Pure: maps a key press to a command so the view
 * stays a thin dispatcher and the bindings are unit-tested.
 *
 *   Enter          new argument below (same speech, answers the same thing);
 *                  again on an empty one gives another line below
 *   Tab            answer it in the next speech
 *   Shift+Tab      back to what it answers
 *   Alt+Up/Down    move it among its siblings
 *   Arrows         move the cell cursor; while editing they move the caret,
 *                  and past the text's edge go on editing the next cell
 *   F2 / typing    edit (typing replaces, like a spreadsheet)
 *   Escape         stop editing
 *   Alt+Enter      line break inside an entry
 *   D C E T        dropped / conceded / extended / turned (not editing)
 *   Ctrl+B Z Y     bold, undo, redo (Ctrl+Shift+Z redoes too)
 *   F3             next find match (Shift+F3 previous)
 *   Ctrl+= - 0     zoom the sheet in / out / back to 100%
 *   Ctrl+PgDn/PgUp next / previous sheet tab
 *
 * Ctrl+C / X / V are left to the browser so copy / cut / paste events fire
 * with real clipboard access; the view handles those events.
 */
import { FLOW_STATUS_BY_KEY, type FlowEntryStatus } from './flow-schema.js';

export type FlowKeyMode = 'nav' | 'edit';

export interface FlowKeyInput {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}

export type FlowCommand =
  | { kind: 'move'; dRow: number; dCol: number }
  /** While editing: go on editing the neighbouring cell. */
  | { kind: 'editMove'; dRow: number; dCol: number }
  | { kind: 'moveTo'; row: 'first' | 'keep'; col: 'first' | 'last' | 'keep' }
  | { kind: 'sibling' }
  | { kind: 'answer' }
  | { kind: 'parent' }
  | { kind: 'reorder'; delta: -1 | 1 }
  | { kind: 'edit' }
  | { kind: 'type'; text: string }
  | { kind: 'stopEdit' }
  | { kind: 'newline' }
  | { kind: 'mark'; status: FlowEntryStatus }
  | { kind: 'bold' }
  | { kind: 'undo' }
  | { kind: 'redo' }
  | { kind: 'save' }
  | { kind: 'delete' }
  | { kind: 'clear' }
  | { kind: 'findNext'; delta: -1 | 1 }
  /** Zoom by `delta` percent; 0 resets to 100%. */
  | { kind: 'zoom'; delta: number }
  /** The next (1) or previous (-1) sheet tab, wrapping. */
  | { kind: 'sheet'; delta: -1 | 1 };

export interface FlowKeyContext {
  /** The cursor is on an entry (not an empty cell). */
  hasEntry: boolean;
  /** While editing with a collapsed selection: where the caret is. Only
   *  needed for arrow keys; the caret moves inside the text unless it is
   *  already at the edge it is moving towards. */
  caret?: FlowCaretEdges;
}

export interface FlowCaretEdges {
  atStart: boolean;
  atEnd: boolean;
  /** On the first / last visual line (wrapped lines count). */
  firstLine: boolean;
  lastLine: boolean;
}

export function commandForKey(input: FlowKeyInput, mode: FlowKeyMode, ctx: FlowKeyContext): FlowCommand | null {
  const mod = Boolean(input.ctrlKey || input.metaKey);
  const alt = Boolean(input.altKey);
  const shift = Boolean(input.shiftKey);
  const key = input.key;
  const lower = key.length === 1 ? key.toLowerCase() : key;

  if (mod && !alt) {
    if (lower === 's') return { kind: 'save' };
    if (lower === 'b') return { kind: 'bold' };
    if (lower === 'z') return shift ? { kind: 'redo' } : { kind: 'undo' };
    if (lower === 'y') return { kind: 'redo' };
    if (key === '=' || key === '+') return { kind: 'zoom', delta: 10 };
    if (key === '-' || key === '_') return { kind: 'zoom', delta: -10 };
    if (key === '0') return { kind: 'zoom', delta: 0 };
    // Sheets, as in Excel: Ctrl+PageDown the next, Ctrl+PageUp the previous.
    if (!shift && key === 'PageDown') return { kind: 'sheet', delta: 1 };
    if (!shift && key === 'PageUp') return { kind: 'sheet', delta: -1 };
    if (mode === 'nav' && key === 'Home') return { kind: 'moveTo', row: 'first', col: 'first' };
    return null;
  }

  if (alt && !mod) {
    if (key === 'ArrowUp') return { kind: 'reorder', delta: -1 };
    if (key === 'ArrowDown') return { kind: 'reorder', delta: 1 };
    if (key === 'Enter' && mode === 'edit') return { kind: 'newline' };
    return null;
  }
  if (alt || mod) return null;

  if (key === 'F3') return { kind: 'findNext', delta: shift ? -1 : 1 };

  if (mode === 'edit') {
    if (key === 'Escape') return { kind: 'stopEdit' };
    if (key === 'Enter') return shift ? { kind: 'move', dRow: -1, dCol: 0 } : { kind: 'sibling' };
    if (key === 'Tab') return shift ? { kind: 'parent' } : { kind: 'answer' };
    const caret = shift ? undefined : ctx.caret;
    if (caret) {
      if (key === 'ArrowLeft' && caret.atStart) return { kind: 'editMove', dRow: 0, dCol: -1 };
      if (key === 'ArrowRight' && caret.atEnd) return { kind: 'editMove', dRow: 0, dCol: 1 };
      if (key === 'ArrowUp' && caret.firstLine) return { kind: 'editMove', dRow: -1, dCol: 0 };
      if (key === 'ArrowDown' && caret.lastLine) return { kind: 'editMove', dRow: 1, dCol: 0 };
    }
    return null;
  }

  switch (key) {
    case 'ArrowUp':
      return { kind: 'move', dRow: -1, dCol: 0 };
    case 'ArrowDown':
      return { kind: 'move', dRow: 1, dCol: 0 };
    case 'ArrowLeft':
      return { kind: 'move', dRow: 0, dCol: -1 };
    case 'ArrowRight':
      return { kind: 'move', dRow: 0, dCol: 1 };
    case 'PageUp':
      return { kind: 'move', dRow: -15, dCol: 0 };
    case 'PageDown':
      return { kind: 'move', dRow: 15, dCol: 0 };
    case 'Home':
      return { kind: 'moveTo', row: 'keep', col: 'first' };
    case 'End':
      return { kind: 'moveTo', row: 'keep', col: 'last' };
    case 'Enter':
      if (shift) return { kind: 'move', dRow: -1, dCol: 0 };
      return ctx.hasEntry ? { kind: 'sibling' } : { kind: 'edit' };
    case 'Tab':
      if (shift) return ctx.hasEntry ? { kind: 'parent' } : { kind: 'move', dRow: 0, dCol: -1 };
      return ctx.hasEntry ? { kind: 'answer' } : { kind: 'move', dRow: 0, dCol: 1 };
    case 'F2':
      return { kind: 'edit' };
    case 'Escape':
      return { kind: 'clear' };
    case 'Delete':
    case 'Backspace':
      return ctx.hasEntry ? { kind: 'delete' } : null;
    default:
      break;
  }

  if (key.length === 1) {
    // Shift+letter types (a capital), so marks never eat the start of a word.
    const status = ctx.hasEntry && !shift ? FLOW_STATUS_BY_KEY[lower] : undefined;
    if (status) return { kind: 'mark', status };
    if (key === ' ' && ctx.hasEntry) return { kind: 'edit' };
    return { kind: 'type', text: key };
  }
  return null;
}

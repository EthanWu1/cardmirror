import { describe, expect, it } from 'vitest';
import { commandForKey } from '../../src/editor/flow/flow-keys.js';

const nav = (key: string, mods: Record<string, boolean> = {}, hasEntry = true) =>
  commandForKey({ key, ...mods }, 'nav', { hasEntry });
const edit = (key: string, mods: Record<string, boolean> = {}, hasEntry = true) =>
  commandForKey({ key, ...mods }, 'edit', { hasEntry });

describe('Flowline-style keys', () => {
  it('Enter adds a sibling, Tab answers in the next speech, Shift+Tab goes back', () => {
    expect(edit('Enter')).toEqual({ kind: 'sibling' });
    expect(nav('Enter')).toEqual({ kind: 'sibling' });
    expect(edit('Tab')).toEqual({ kind: 'answer' });
    expect(nav('Tab')).toEqual({ kind: 'answer' });
    expect(edit('Tab', { shiftKey: true })).toEqual({ kind: 'parent' });
    expect(nav('Tab', { shiftKey: true })).toEqual({ kind: 'parent' });
  });

  it('on an empty cell Enter edits and Tab moves right', () => {
    expect(nav('Enter', {}, false)).toEqual({ kind: 'edit' });
    expect(nav('Tab', {}, false)).toEqual({ kind: 'move', dRow: 0, dCol: 1 });
  });

  it('Alt+Up/Down reorders in both modes; Alt+Enter is a line break while editing', () => {
    expect(nav('ArrowUp', { altKey: true })).toEqual({ kind: 'reorder', delta: -1 });
    expect(edit('ArrowDown', { altKey: true })).toEqual({ kind: 'reorder', delta: 1 });
    expect(edit('Enter', { altKey: true })).toEqual({ kind: 'newline' });
  });

  it('arrows move the cursor, but belong to the caret while editing', () => {
    expect(nav('ArrowRight')).toEqual({ kind: 'move', dRow: 0, dCol: 1 });
    expect(nav('ArrowUp')).toEqual({ kind: 'move', dRow: -1, dCol: 0 });
    expect(edit('ArrowRight')).toBeNull();
    expect(edit('a')).toBeNull();
  });

  it('while editing, arrows past the edge of the text go on to the neighbouring cell', () => {
    const at = (caret: Partial<Record<'atStart' | 'atEnd' | 'firstLine' | 'lastLine', boolean>>) => ({
      hasEntry: true,
      caret: { atStart: false, atEnd: false, firstLine: false, lastLine: false, ...caret },
    });
    const ed = (key: string, ctx: ReturnType<typeof at>, mods: Record<string, boolean> = {}) =>
      commandForKey({ key, ...mods }, 'edit', ctx);
    // Mid-text: the caret moves, no command.
    expect(ed('ArrowLeft', at({}))).toBeNull();
    expect(ed('ArrowRight', at({ atStart: true }))).toBeNull();
    expect(ed('ArrowUp', at({ lastLine: true }))).toBeNull();
    expect(ed('ArrowDown', at({ firstLine: true }))).toBeNull();
    // At the edge: on to the next cell.
    expect(ed('ArrowLeft', at({ atStart: true }))).toEqual({ kind: 'editMove', dRow: 0, dCol: -1 });
    expect(ed('ArrowRight', at({ atEnd: true }))).toEqual({ kind: 'editMove', dRow: 0, dCol: 1 });
    expect(ed('ArrowUp', at({ firstLine: true }))).toEqual({ kind: 'editMove', dRow: -1, dCol: 0 });
    expect(ed('ArrowDown', at({ lastLine: true }))).toEqual({ kind: 'editMove', dRow: 1, dCol: 0 });
    // Shift+arrow selects text instead.
    expect(ed('ArrowRight', at({ atEnd: true }), { shiftKey: true })).toBeNull();
  });

  it('F2 and typing edit; Escape stops editing', () => {
    expect(nav('F2')).toEqual({ kind: 'edit' });
    expect(nav('x', {}, false)).toEqual({ kind: 'type', text: 'x' });
    expect(nav('x')).toEqual({ kind: 'type', text: 'x' });
    expect(edit('Escape')).toEqual({ kind: 'stopEdit' });
  });

  it('D C E T mark an entry when not editing; Shift types a capital instead', () => {
    expect(nav('d')).toEqual({ kind: 'mark', status: 'dropped' });
    expect(nav('c')).toEqual({ kind: 'mark', status: 'conceded' });
    expect(nav('e')).toEqual({ kind: 'mark', status: 'extended' });
    expect(nav('t')).toEqual({ kind: 'mark', status: 'turned' });
    expect(nav('D', { shiftKey: true })).toEqual({ kind: 'type', text: 'D' });
    expect(nav('d', {}, false)).toEqual({ kind: 'type', text: 'd' });
    expect(edit('d')).toBeNull();
  });

  it('Ctrl+B / Z / Y / Shift+Z / S; copy, cut and paste are left to the browser', () => {
    expect(nav('b', { ctrlKey: true })).toEqual({ kind: 'bold' });
    expect(edit('z', { ctrlKey: true })).toEqual({ kind: 'undo' });
    expect(edit('y', { metaKey: true })).toEqual({ kind: 'redo' });
    expect(nav('Z', { ctrlKey: true, shiftKey: true })).toEqual({ kind: 'redo' });
    expect(nav('s', { ctrlKey: true })).toEqual({ kind: 'save' });
    expect(nav('c', { ctrlKey: true })).toBeNull();
    expect(nav('v', { ctrlKey: true })).toBeNull();
    expect(nav('x', { ctrlKey: true })).toBeNull();
  });

  it('Delete removes an entry; nothing to delete on an empty cell', () => {
    expect(nav('Delete')).toEqual({ kind: 'delete' });
    expect(nav('Backspace', {}, false)).toBeNull();
  });

  it('Ctrl+= / Ctrl+- / Ctrl+0 zoom the sheet in both modes', () => {
    expect(nav('=', { ctrlKey: true })).toEqual({ kind: 'zoom', delta: 10 });
    expect(nav('+', { ctrlKey: true, shiftKey: true })).toEqual({ kind: 'zoom', delta: 10 });
    expect(edit('-', { metaKey: true })).toEqual({ kind: 'zoom', delta: -10 });
    expect(nav('0', { ctrlKey: true })).toEqual({ kind: 'zoom', delta: 0 });
    // Sheets, as in Excel, in both modes; plain PageUp/Down still page.
    expect(nav('PageDown', { ctrlKey: true })).toEqual({ kind: 'sheet', delta: 1 });
    expect(edit('PageUp', { metaKey: true })).toEqual({ kind: 'sheet', delta: -1 });
    expect(nav('PageDown', { ctrlKey: true, shiftKey: true })).toBeNull();
    expect(nav('PageDown')).toEqual({ kind: 'move', dRow: 15, dCol: 0 });
    // Without the modifier they are just typing.
    expect(nav('-')).toEqual({ kind: 'type', text: '-' });
  });
});

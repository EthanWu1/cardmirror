// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRound } from '../../src/editor/flow/flow-model.js';
import { createFlowWorkspace, type FlowWorkspace } from '../../src/editor/flow/flow-workspace.js';
import type { FlowCell } from '../../src/editor/flow/flow-types.js';

let ws: FlowWorkspace | null = null;
let mount: HTMLElement;

function open(rows?: string[][], format: 'ld' | 'policy' = 'ld') {
  mount = document.createElement('div');
  document.body.appendChild(mount);
  const round = createRound({ format });
  if (rows) {
    const sheet = round.flows[0]!;
    sheet.rows = rows.map((row, r) =>
      sheet.columns.map((_, c): FlowCell => ({ id: `c${r}-${c}`, text: row[c] ?? '' })),
    );
  }
  const onChange = vi.fn();
  ws = createFlowWorkspace({ mount, round, onChange });
  return { ws, onChange };
}

afterEach(() => {
  ws?.destroy();
  ws = null;
  mount?.remove();
});

// Keys go to the focus sink while not editing.
const grid = () => mount.querySelector<HTMLElement>('.cm-flow-sink')!;
const editor = () => mount.querySelector<HTMLTextAreaElement>('.cm-flow-editor');

function key(target: HTMLElement, k: string, mods: KeyboardEventInit = {}): void {
  target.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...mods }));
}

function type(text: string): void {
  const area = editor()!;
  area.value += text;
  area.dispatchEvent(new Event('input', { bubbles: true }));
}

function visibleCells(): string[] {
  const out: string[] = [];
  mount.querySelectorAll<HTMLElement>('.cm-flow-cell.has-entry').forEach((cell) => {
    out.push(`${cell.dataset.row},${cell.dataset.col}:${cell.textContent}`);
  });
  return out.sort();
}

describe('Flow view', () => {
  it('opens a grid file with speech headers and one row per argument row', () => {
    open([
      ['Framework', 'Answer'],
      ['', 'Second answer'],
      ['Contention'],
    ]);
    const heads = [...mount.querySelectorAll('.cm-flow-head-cell')].map((h) => h.textContent);
    expect(heads).toEqual(['1AC', '1NC', '1AR', '2NR', '2AR']);
    expect(visibleCells()).toEqual(['0,0:Framework', '0,1:Answer', '1,1:Second answer', '2,0:Contention']);
    expect(mount.querySelector('.cm-flow-head-cell.side-neg')?.textContent).toBe('1NC');
  });

  it('types into an empty cell, Enter adds a sibling, Tab answers, Escape finishes', () => {
    open();
    grid().focus();
    key(grid(), 'C');
    expect(editor()).not.toBeNull();
    type('ontention one');
    key(editor()!, 'Tab');
    type('No link');
    key(editor()!, 'Enter');
    type('Non-unique');
    key(editor()!, 'Escape');
    expect(editor()).toBeNull();
    expect(visibleCells()).toEqual(['0,0:Contention one', '0,1:No link', '1,1:Non-unique']);
    const rows = ws!.getRound().flows[0]!.rows;
    expect(rows[0]![0]!.text).toBe('Contention one');
    expect(rows[1]![1]!.text).toBe('Non-unique');
  });

  it('text that arrives without a key press (IME, dictation) starts an edit', () => {
    open();
    const sink = grid() as HTMLTextAreaElement;
    sink.focus();
    sink.value = 'Hi';
    sink.dispatchEvent(new Event('input', { bubbles: true }));
    expect(editor()).not.toBeNull();
    expect(editor()!.value).toBe('Hi');
    expect(visibleCells()).toEqual(['0,0:Hi']);
  });

  it('Escape on a fresh empty entry removes it and leaves nothing to undo', () => {
    open([['A']]);
    grid().focus();
    key(grid(), 'Enter'); // sibling below A, editing
    expect(editor()).not.toBeNull();
    const versionBefore = ws!.getVersion();
    key(editor()!, 'Escape');
    expect(visibleCells()).toEqual(['0,0:A']);
    expect(ws!.getVersion()).not.toBe(versionBefore);
  });

  it('patches only the edited cell on a keystroke and tints unanswered arguments', () => {
    open([['A', 'answer'], ['B']]);
    const cellB = [...mount.querySelectorAll<HTMLElement>('.cm-flow-cell.has-entry')].find(
      (c) => c.textContent === 'B',
    )!;
    expect(cellB.classList.contains('is-unanswered')).toBe(true);
    const cellA = [...mount.querySelectorAll<HTMLElement>('.cm-flow-cell.has-entry')].find(
      (c) => c.textContent === 'A',
    )!;
    expect(cellA.classList.contains('is-unanswered')).toBe(false);
    // Select A (cursor starts on the first entry) and edit it.
    grid().focus();
    key(grid(), 'F2');
    const rowsBefore = [...mount.querySelectorAll('.cm-flow-row')];
    type(' plus');
    expect(cellA.querySelector('.cm-flow-text')!.textContent).toBe('A plus');
    // Same row elements: nothing was rebuilt.
    expect([...mount.querySelectorAll('.cm-flow-row')]).toEqual(rowsBefore);
  });

  it('marks with D/C/E/T, bolds with Ctrl+B, and undoes with Ctrl+Z', () => {
    open([['A']]);
    grid().focus();
    key(grid(), 'd');
    const cell = mount.querySelector<HTMLElement>('.cm-flow-cell.has-entry')!;
    expect(cell.dataset.mark).toBe('D');
    expect(cell.title).toBe('Dropped');
    key(grid(), 'b', { ctrlKey: true });
    expect(mount.querySelector('.cm-flow-cell.has-entry')!.classList.contains('is-bold')).toBe(true);
    key(grid(), 'z', { ctrlKey: true });
    key(grid(), 'z', { ctrlKey: true });
    const after = mount.querySelector<HTMLElement>('.cm-flow-cell.has-entry')!;
    expect(after.dataset.mark).toBeUndefined();
    expect(after.classList.contains('is-bold')).toBe(false);
  });

  it('Alt+Down moves an argument below its sibling', () => {
    open([['A'], ['B']]);
    grid().focus();
    key(grid(), 'ArrowDown', { altKey: true });
    expect(visibleCells()).toEqual(['0,0:B', '1,0:A']);
    expect(mount.querySelector('.cm-flow-cell.is-active')!.textContent).toBe('A');
  });

  it('arrows move the active ring; Shift+Tab returns to what an answer answers', () => {
    open([['A', 'answer']]);
    grid().focus();
    key(grid(), 'ArrowRight');
    expect(mount.querySelector('.cm-flow-cell.is-active')!.textContent).toBe('answer');
    key(grid(), 'Tab', { shiftKey: true });
    expect(mount.querySelector('.cm-flow-cell.is-active')!.textContent).toBe('A');
  });

  it('virtualizes: 1,000 entries render only a window of rows', () => {
    const rows = Array.from({ length: 500 }, (_, i) => [`arg ${i}`, `answer ${i}`]);
    const start = performance.now();
    open(rows, 'policy');
    const elapsed = performance.now() - start;
    expect(mount.querySelectorAll('.cm-flow-row').length).toBeLessThan(120);
    expect(elapsed).toBeLessThan(150);
  });

  it('a keystroke at 500 entries stays well under a frame', () => {
    const rows = Array.from({ length: 250 }, (_, i) => [`arg ${i}`, `answer ${i}`]);
    open(rows, 'policy');
    grid().focus();
    key(grid(), 'F2');
    const start = performance.now();
    for (let i = 0; i < 100; i += 1) type('x');
    expect((performance.now() - start) / 100).toBeLessThan(8);
  });

  it('pastes TSV as entries and copies an entry block as TSV', () => {
    open([['A']]);
    grid().focus();
    const paste = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(paste, 'clipboardData', { value: { getData: () => 'X\tx answer\nY' } });
    document.dispatchEvent(paste);
    expect(visibleCells()).toEqual(['0,0:A', '1,0:X', '1,1:x answer', '2,0:Y']);
    let copied = '';
    const copy = new Event('copy', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(copy, 'clipboardData', { value: { setData: (_t: string, v: string) => (copied = v) } });
    document.dispatchEvent(copy);
    expect(copied).toBe('X\tx answer');
  });

  it('find highlights matches and jumps to them', () => {
    open([['alpha'], ['beta'], ['alphabet']]);
    ws!.find('alpha');
    expect(mount.querySelectorAll('.cm-flow-cell.is-match')).toHaveLength(2);
    expect(mount.querySelector('.cm-flow-find')!.textContent).toContain('1 of 2');
  });

  it('adds sheets from the tab bar and labels tabs by their first argument', () => {
    open([['Topicality']]);
    expect(mount.querySelector('.cm-flow-tab[aria-selected="true"] .cm-flow-tab-label')!.textContent).toBe('Topicality');
    mount.querySelector<HTMLElement>('[data-action="add-neg"]')!.click();
    expect(mount.querySelectorAll('.cm-flow-tab')).toHaveLength(3);
    expect(mount.querySelector('.cm-flow-tab[aria-selected="true"]')!.classList.contains('side-neg')).toBe(true);
  });

  it('type, Enter, type more, Escape keeps both entries', () => {
    open();
    grid().focus();
    key(grid(), 'A');
    type('dv one');
    key(editor()!, 'Enter');
    type('Uniqueness');
    key(editor()!, 'Escape');
    expect(editor()).toBeNull();
    expect(visibleCells()).toEqual(['0,0:Adv one', '1,0:Uniqueness']);
  });

  it('text that lands in the focus holder mid-edit goes into the open entry', () => {
    open();
    grid().focus();
    key(grid(), 'A');
    key(editor()!, 'Enter');
    // Focus slips to the holder (a tool, dictation) and text arrives there.
    const sink = mount.querySelector<HTMLTextAreaElement>('.cm-flow-sink')!;
    sink.value = 'Second';
    sink.dispatchEvent(new Event('input', { bubbles: true }));
    expect(document.activeElement).toBe(editor());
    key(editor()!, 'Escape');
    expect(visibleCells()).toEqual(['0,0:A', '1,0:Second']);
  });

  it('focus() takes the keyboard, waiting until the Flow is on the page', async () => {
    mount = document.createElement('div');
    ws = createFlowWorkspace({ mount, round: createRound({ format: 'ld' }), onChange: vi.fn() });
    ws.focus(); // not in the document yet: cannot take focus now
    document.body.appendChild(mount);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(document.activeElement).toBe(grid());
    key(grid(), 'X');
    expect(editor()!.value).toBe('X');
  });

  it('bar buttons do not take focus from the sheet', () => {
    open([['A']]);
    grid().focus();
    for (const action of ['zoom-in', 'density', 'add-aff']) {
      const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
      mount.querySelector<HTMLElement>(`[data-action="${action}"]`)!.dispatchEvent(down);
      expect(down.defaultPrevented).toBe(true);
    }
  });

  it('shows a start hint on a blank sheet, and bands and brackets arguments', () => {
    open();
    const hint = mount.querySelector<HTMLElement>('.cm-flow-empty')!;
    expect(hint.hidden).toBe(false);
    expect(hint.textContent).toContain('Start typing the 1AC');
    // The hint sits under the cursor's row, clear of the active-cell ring.
    expect(hint.style.getPropertyValue('--cm-flow-empty-row')).toBe('0');
    key(grid(), 'ArrowDown');
    key(grid(), 'ArrowDown');
    expect(hint.hidden).toBe(false);
    expect(hint.style.getPropertyValue('--cm-flow-empty-row')).toBe('2');
    ws!.destroy();
    mount.remove();
    open([['A', 'a1'], ['', 'a2'], ['B']]);
    expect(mount.querySelector<HTMLElement>('.cm-flow-empty')!.hidden).toBe(true);
    const cell = (text: string) =>
      [...mount.querySelectorAll<HTMLElement>('.cm-flow-cell.has-entry')].find((c) => c.textContent === text)!;
    expect(cell('a1').dataset.link).toBe('first');
    expect(cell('a2').dataset.link).toBe('last');
    expect(cell('A').dataset.link).toBeUndefined();
    const rowOf = (text: string) => cell(text).parentElement!;
    // A firmer rule starts each new argument; no alternating row fills
    // and no column wash, so rows never change colour as arguments move.
    expect(rowOf('B').classList.contains('band-start')).toBe(true);
    expect(rowOf('a2').classList.contains('band-start')).toBe(false);
    expect(mount.querySelector('.cm-flow-row.band-alt')).toBeNull();
    expect(mount.querySelector('.cm-flow-colwash')).toBeNull();
    expect(mount.querySelector('.cm-flow-head-ink')).not.toBeNull();
  });

  it('reports changes with the version, at most once per throttle window', () => {
    vi.useFakeTimers();
    try {
      const { onChange } = open([['A']]);
      grid().focus();
      key(grid(), 'F2');
      type('1');
      type('2');
      type('3');
      expect(onChange).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(200);
      expect(onChange).toHaveBeenCalledTimes(2);
      expect(onChange.mock.calls[1]![0].version).toBe(ws!.getVersion());
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Flow typing into empty cells of earlier speeches', () => {
  // A 1AC argument with two 1NC answers; the second has two 1AR answers.
  const rows = [['A', 'a1'], ['', 'a2', 'b1'], ['', '', 'b2'], [], ['C']];
  const base = ['0,0:A', '0,1:a1', '1,1:a2', '1,2:b1', '2,2:b2', '4,0:C'];
  const editingAt = () => {
    const cell = editor()!.parentElement as HTMLElement;
    return `${cell.dataset.row},${cell.dataset.col}`;
  };

  it('typing in a 1AC cell beside a 1NC answer writes there; no row moves', () => {
    open(rows);
    grid().focus();
    expect(visibleCells()).toEqual(base);
    key(grid(), 'ArrowDown'); // row 1, 1AC: empty
    key(grid(), 'N');
    expect(editor()).not.toBeNull();
    expect(editingAt()).toBe('1,0');
    type('ew arg');
    expect(editingAt()).toBe('1,0');
    key(editor()!, 'Escape');
    expect(visibleCells()).toEqual(['0,0:A', '0,1:a1', '1,0:New arg', '1,1:a2', '1,2:b1', '2,2:b2', '4,0:C']);
  });

  it('F2 in a 1NC cell left of a 1AR answer, then typing, keeps the text in that cell', () => {
    open(rows);
    grid().focus();
    key(grid(), 'ArrowDown');
    key(grid(), 'ArrowDown');
    key(grid(), 'ArrowRight'); // row 2, 1NC: empty
    key(grid(), 'F2');
    expect(editingAt()).toBe('2,1');
    type('a3');
    expect(editingAt()).toBe('2,1');
    key(editor()!, 'Escape');
    expect(visibleCells()).toEqual(['0,0:A', '0,1:a1', '1,1:a2', '1,2:b1', '2,1:a3', '2,2:b2', '4,0:C']);
  });

  it('Enter after typing there gives a line below the new entry (later arguments move down one, as any new line does)', () => {
    open(rows);
    grid().focus();
    key(grid(), 'ArrowDown');
    key(grid(), 'ArrowDown'); // row 2, 1AC: empty
    key(grid(), 'X');
    expect(editingAt()).toBe('2,0');
    key(editor()!, 'Enter');
    expect(editingAt()).toBe('3,0');
    type('Y');
    key(editor()!, 'Escape');
    expect(visibleCells()).toEqual(['0,0:A', '0,1:a1', '1,1:a2', '1,2:b1', '2,0:X', '2,2:b2', '3,0:Y', '5,0:C']);
  });

  it('Enter on an empty cell starts writing there, and the text stays there', () => {
    open(rows);
    grid().focus();
    key(grid(), 'ArrowDown');
    key(grid(), 'ArrowDown'); // row 2, 1AC: empty
    key(grid(), 'Enter');
    expect(editingAt()).toBe('2,0');
    type('X');
    expect(editingAt()).toBe('2,0');
    key(editor()!, 'Escape');
    expect(visibleCells()).toEqual(['0,0:A', '0,1:a1', '1,1:a2', '1,2:b1', '2,0:X', '2,2:b2', '4,0:C']);
  });

  it('Enter with nothing typed there just goes down a line; leaving changes nothing', () => {
    open(rows);
    grid().focus();
    key(grid(), 'ArrowDown');
    key(grid(), 'F2');
    key(editor()!, 'Enter');
    expect(editingAt()).toBe('2,0');
    key(editor()!, 'Escape');
    expect(visibleCells()).toEqual(base);
    // a2 still answers A in the saved grid model.
    const round = ws!.getRound();
    const entries = round.argumentModel!.sheets[0]!.entries;
    const a = entries.find((e) => e.text === 'A')!;
    expect(entries.find((e) => e.text === 'a2')!.parentId).toBe(a.id);
  });

  it('typing there and erasing it hands the answers back (Escape or arrow away)', () => {
    for (const leave of ['Escape', 'ArrowUp']) {
      open(rows);
      grid().focus();
      key(grid(), 'ArrowDown');
      key(grid(), 'x');
      editor()!.value = '';
      editor()!.dispatchEvent(new Event('input', { bubbles: true }));
      key(editor()!, leave);
      if (editor()) key(editor()!, 'Escape');
      expect(visibleCells()).toEqual(base);
      const entries = ws!.getRound().argumentModel!.sheets[0]!.entries;
      expect(entries).toHaveLength(6);
      ws!.destroy();
      ws = null;
      mount.remove();
    }
  });

  it('starting to edit and leaving with nothing typed changes nothing', () => {
    open(rows);
    grid().focus();
    key(grid(), 'ArrowDown');
    key(grid(), 'F2');
    key(editor()!, 'Escape');
    expect(visibleCells()).toEqual(base);
  });

  it('paste into such a cell lands on that row', () => {
    open(rows);
    grid().focus();
    key(grid(), 'ArrowDown');
    const paste = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(paste, 'clipboardData', { value: { getData: () => 'P1' } });
    document.dispatchEvent(paste);
    expect(visibleCells()).toEqual(['0,0:A', '0,1:a1', '1,0:P1', '1,1:a2', '1,2:b1', '2,2:b2', '4,0:C']);
  });
});

describe('Flow typing: Enter for lines, arrows in text mode', () => {
  const at = () => {
    const cell = editor()?.closest<HTMLElement>('.cm-flow-cell');
    return cell ? `${cell.dataset.row},${cell.dataset.col}` : null;
  };
  const caret = () => editor()!.selectionStart;
  const putCaret = (pos: number) => editor()!.setSelectionRange(pos, pos);

  it('typing on a selected entry or an empty cell edits it with that first key', () => {
    open([['A']]);
    grid().focus();
    key(grid(), 'h');
    expect(editor()!.value).toBe('h');
    type('ello');
    key(editor()!, 'Escape');
    key(grid(), 'ArrowDown');
    key(grid(), 'X');
    expect(editor()!.value).toBe('X');
    key(editor()!, 'Escape');
    expect(visibleCells()).toEqual(['0,0:hello', '1,0:X']);
  });

  it('Enter on an empty new line still goes to another line below, and keeps editing', () => {
    open();
    grid().focus();
    key(grid(), 'A');
    type('lpha');
    key(editor()!, 'Enter');
    expect(at()).toBe('1,0');
    key(editor()!, 'Enter');
    expect(editor()).not.toBeNull();
    expect(at()).toBe('2,0');
    key(editor()!, 'Enter');
    expect(at()).toBe('3,0');
    type('Beta');
    key(editor()!, 'Escape');
    // Blank lines between text stay, like spacing on a paper flow.
    expect(visibleCells()).toEqual(['0,0:Alpha', '1,0:', '2,0:', '3,0:Beta']);
    const blank = mount.querySelector<HTMLElement>('.cm-flow-cell[data-row="1"][data-col="0"]')!;
    expect(blank.classList.contains('is-unanswered')).toBe(false);
    const rows = ws!.getRound().flows[0]!.rows;
    expect(rows[3]![0]!.text).toBe('Beta');
  });

  it('a run of Enters with nothing typed after leaves no empty tail', () => {
    open();
    grid().focus();
    key(grid(), 'A');
    key(editor()!, 'Enter');
    key(editor()!, 'Enter');
    key(editor()!, 'Enter');
    key(editor()!, 'Escape');
    expect(visibleCells()).toEqual(['0,0:A']);
    // Nothing empty to undo back into: one undo takes the typing away.
    key(grid(), 'z', { ctrlKey: true });
    expect(visibleCells()).toEqual([]);
  });

  it('Enter while editing an empty cell starts a line below it', () => {
    open([['A']]);
    grid().focus();
    key(grid(), 'ArrowRight');
    key(grid(), 'F2');
    expect(at()).toBe('0,1');
    key(editor()!, 'Enter');
    expect(at()).toBe('1,1');
    type('answer two');
    key(editor()!, 'Escape');
    expect(visibleCells()).toEqual(['0,0:A', '0,1:', '1,1:answer two']);
  });

  it('Enter in an answer column stays in that column at the same level; Tab still answers', () => {
    open([['A', 'a1']]);
    grid().focus();
    key(grid(), 'ArrowRight');
    key(grid(), 'F2');
    key(editor()!, 'Enter');
    type('a2');
    key(editor()!, 'Enter');
    key(editor()!, 'Enter');
    type('a4');
    key(editor()!, 'Tab');
    expect(at()).toBe('3,2');
    type('extend');
    key(editor()!, 'Escape');
    expect(visibleCells()).toEqual(['0,0:A', '0,1:a1', '1,1:a2', '2,1:', '3,1:a4', '3,2:extend']);
  });

  it('Left/Right move to the neighbouring cell only from the edge of the text', () => {
    open([['Alpha', 'Bee'], ['Cat']]);
    grid().focus();
    key(grid(), 'F2');
    expect(caret()).toBe(5);
    key(editor()!, 'ArrowRight');
    expect(at()).toBe('0,1');
    expect(caret()).toBe(0);
    putCaret(1);
    key(editor()!, 'ArrowLeft'); // mid-text: the caret's, not a cell move
    expect(at()).toBe('0,1');
    putCaret(0);
    key(editor()!, 'ArrowLeft');
    expect(at()).toBe('0,0');
    expect(caret()).toBe(5);
    putCaret(0);
    key(editor()!, 'ArrowLeft'); // first column: nowhere to go
    expect(at()).toBe('0,0');
  });

  it('Up/Down move between lines of an entry, then to the cell above or below', () => {
    open([['one\ntwo'], ['Cat']]);
    grid().focus();
    key(grid(), 'F2');
    expect(caret()).toBe(7); // end of the second line
    key(editor()!, 'ArrowUp'); // not on the first line: stays
    expect(at()).toBe('0,0');
    putCaret(1);
    key(editor()!, 'ArrowDown'); // not on the last line: stays
    expect(at()).toBe('0,0');
    putCaret(6);
    key(editor()!, 'ArrowDown');
    expect(at()).toBe('1,0');
    expect(editor()!.value).toBe('Cat');
    expect(caret()).toBe(0);
    key(editor()!, 'ArrowUp');
    expect(at()).toBe('0,0');
    expect(caret()).toBe(7);
    type('!');
    key(editor()!, 'Escape');
    expect(visibleCells()).toEqual(['0,0:one\ntwo!', '1,0:Cat']);
  });

  it('text typed below blank lines and then deleted leaves no empty tail', () => {
    open();
    grid().focus();
    key(grid(), 'A');
    key(editor()!, 'Enter');
    key(editor()!, 'Enter');
    type('B');
    const area = editor()!;
    area.value = '';
    area.dispatchEvent(new Event('input', { bubbles: true }));
    key(editor()!, 'Escape');
    expect(visibleCells()).toEqual(['0,0:A']);
  });

  it('arrowing up off an empty new line drops it at once, so undo is not cluttered', () => {
    open([['A']]);
    grid().focus();
    key(grid(), 'F2');
    key(editor()!, 'Enter');
    key(editor()!, 'ArrowUp');
    expect(at()).toBe('0,0');
    expect(visibleCells()).toEqual(['0,0:A']);
    type('!');
    key(editor()!, 'Escape');
    key(grid(), 'z', { ctrlKey: true });
    expect(visibleCells()).toEqual(['0,0:A']);
  });

  it('Tab on an empty new line keeps the keyboard', () => {
    open([['A']]);
    grid().focus();
    key(grid(), 'F2');
    key(editor()!, 'Enter');
    key(editor()!, 'Enter');
    key(editor()!, 'Tab');
    expect(visibleCells()).toEqual(['0,0:A']);
    expect(document.activeElement).toBe(grid());
    key(grid(), 'X');
    expect(editor()!.value).toBe('X');
  });

  it('arrowing sideways off an empty new line keeps it until the edit ends, then drops it', () => {
    open([['A', 'x']]);
    grid().focus();
    key(grid(), 'F2');
    key(editor()!, 'Enter');
    expect(at()).toBe('1,0');
    key(editor()!, 'ArrowRight'); // into an empty cell: the row must stay put
    expect(at()).toBe('1,1');
    expect(visibleCells()).toEqual(['0,0:A', '0,1:x', '1,0:']);
    key(editor()!, 'Escape');
    expect(editor()).toBeNull();
    expect(visibleCells()).toEqual(['0,0:A', '0,1:x']);
  });
});

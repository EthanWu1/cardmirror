import { describe, expect, it } from 'vitest';
import { createRound } from '../../src/editor/flow/flow-model.js';
import { FlowStore, TYPING_MERGE_MS, type FlowStoreEvent } from '../../src/editor/flow/flow-store.js';
import { parseFlowFile, serializeFlowFile } from '../../src/editor/flow/flow-file.js';
import { roundEntries } from '../../src/editor/flow/flow-migrate.js';

function setup(format: 'ld' | 'policy' = 'ld') {
  const store = new FlowStore(createRound({ format }));
  let clock = 1000;
  store.now = () => clock;
  const events: FlowStoreEvent[] = [];
  store.subscribe((e) => events.push(e));
  const flowId = store.sheets()[0]!.id;
  return {
    store,
    flowId,
    events,
    tick: (ms: number) => {
      clock += ms;
    },
  };
}

/** Grid of the sheet as "row,col:text". */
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

describe('FlowStore structure', () => {
  it('builds arguments with siblings and answers aligned to their rows', () => {
    const { store, flowId } = setup();
    const a = store.createAt(flowId, 0, 0, 'A')!;
    const b = store.insertSiblingAfter(flowId, a, 'B')!;
    const a1 = store.insertAnswer(flowId, a, 'A answer 1')!;
    store.insertSiblingAfter(flowId, a1, 'A answer 2');
    store.insertAnswer(flowId, b, 'B answer');
    expect(cells(store, flowId)).toEqual([
      '0,0:A',
      '0,1:A answer 1',
      '1,1:A answer 2',
      '2,0:B',
      '2,1:B answer',
    ]);
    // A's block grew to two rows, pushing B down automatically.
    expect(store.layout(flowId).blockEnd.get(a)).toBe(2);
  });

  it('marks arguments nothing answered once the next speech has content', () => {
    const { store, flowId } = setup();
    const a = store.createAt(flowId, 0, 0, 'A')!;
    const b = store.insertSiblingAfter(flowId, a, 'B')!;
    expect(store.layout(flowId).unanswered.size).toBe(0);
    store.insertAnswer(flowId, a, 'answer');
    expect([...store.layout(flowId).unanswered]).toEqual([b]);
    store.toggleStatus(flowId, b, 'conceded');
    expect(store.layout(flowId).unanswered.size).toBe(0);
  });

  it('createAt keeps a new argument on the clicked row without moving others', () => {
    const { store, flowId } = setup();
    store.createAt(flowId, 0, 0, 'A');
    store.createAt(flowId, 6, 0, 'C');
    store.createAt(flowId, 3, 0, 'B');
    store.createAt(flowId, 3, 2, 'answer far right');
    expect(cells(store, flowId)).toEqual(['0,0:A', '3,0:B', '3,2:answer far right', '6,0:C']);
  });

  it('moves an entry among its siblings with its answers', () => {
    const { store, flowId } = setup();
    const a = store.createAt(flowId, 0, 0, 'A')!;
    store.insertAnswer(flowId, a, 'a1');
    const b = store.insertSiblingAfter(flowId, a, 'B')!;
    expect(store.moveEntry(flowId, b, -1)).toBe(true);
    expect(cells(store, flowId)).toEqual(['0,0:B', '1,0:A', '1,1:a1']);
    expect(store.moveEntry(flowId, b, -1)).toBe(false);
  });

  it('deletes a subtree and undo brings it all back', () => {
    const { store, flowId } = setup();
    const a = store.createAt(flowId, 0, 0, 'A')!;
    const a1 = store.insertAnswer(flowId, a, 'a1')!;
    store.insertAnswer(flowId, a1, 'a1x');
    store.insertSiblingAfter(flowId, a, 'B');
    const before = cells(store, flowId);
    store.deleteEntry(flowId, a);
    expect(cells(store, flowId)).toEqual(['0,0:B']);
    store.undo();
    expect(cells(store, flowId)).toEqual(before);
    store.redo();
    expect(cells(store, flowId)).toEqual(['0,0:B']);
  });

  it('refuses answers that would not be in a later speech', () => {
    const { store, flowId } = setup();
    const cols = store.sheet(flowId)!.columns.length;
    const a = store.createAt(flowId, 0, cols - 1, 'last speech')!;
    expect(store.insertAnswer(flowId, a)).toBeNull();
    expect(store.insertEntry(flowId, { parentId: a, speech: 0 })).toBeNull();
  });
});

describe('FlowStore typing, undo and dirty state', () => {
  it('merges a typing burst into one undo step and fires one text event per key', () => {
    const { store, flowId, events, tick } = setup();
    const a = store.createAt(flowId, 0, 0, '')!;
    events.length = 0;
    for (const text of ['H', 'He', 'Hel', 'Hell', 'Hello']) {
      tick(100);
      store.setText(flowId, a, text);
    }
    expect(events).toHaveLength(5);
    expect(events.every((e) => e.type === 'text')).toBe(true);
    store.undo();
    expect(store.entry(flowId, a)!.text).toBe('');
    store.redo();
    expect(store.entry(flowId, a)!.text).toBe('Hello');
  });

  it('starts a new undo step after a pause or a seal', () => {
    const { store, flowId, tick } = setup();
    const a = store.createAt(flowId, 0, 0, 'one')!;
    store.sealTyping();
    store.setText(flowId, a, 'one two');
    tick(TYPING_MERGE_MS + 1);
    store.setText(flowId, a, 'one two three');
    store.undo();
    expect(store.entry(flowId, a)!.text).toBe('one two');
    store.undo();
    expect(store.entry(flowId, a)!.text).toBe('one');
  });

  it('dirty by version: undo back to the saved state is clean again', () => {
    const { store, flowId } = setup();
    const saved = store.version;
    const a = store.createAt(flowId, 0, 0, 'x')!;
    expect(store.version).not.toBe(saved);
    store.setText(flowId, a, 'xy');
    store.undo();
    store.undo();
    expect(store.version).toBe(saved);
    store.redo();
    expect(store.version).not.toBe(saved);
  });

  it('never serializes on the keystroke path; toRound is cached by generation', () => {
    const { store, flowId } = setup();
    const a = store.createAt(flowId, 0, 0, 'x')!;
    const first = store.toRound();
    expect(store.toRound()).toBe(first);
    store.setText(flowId, a, 'xy');
    expect(store.toRound()).not.toBe(first);
  });

  it('discardEmpty takes a fresh empty entry off the undo stack', () => {
    const { store, flowId } = setup();
    const a = store.createAt(flowId, 0, 0, 'A')!;
    const versionWithA = store.version;
    const b = store.insertSiblingAfter(flowId, a)!;
    expect(store.discardEmpty(flowId, b)).toBe(true);
    expect(store.entry(flowId, b)).toBeUndefined();
    expect(store.version).toBe(versionWithA);
    store.undo();
    expect(store.entry(flowId, a)).toBeUndefined();
  });

  it('keystroke path stays fast at 500 entries', () => {
    const { store, flowId } = setup('policy');
    let prev = store.createAt(flowId, 0, 0, 'root')!;
    for (let i = 0; i < 499; i += 1) prev = store.insertSiblingAfter(flowId, prev, `arg ${i}`)!;
    store.layout(flowId);
    const start = performance.now();
    for (let i = 0; i < 200; i += 1) store.setText(flowId, prev, `typed ${i}`);
    const perKey = (performance.now() - start) / 200;
    expect(perKey).toBeLessThan(1);
  });
});

describe('FlowStore clipboard', () => {
  it('copies an entry block as TSV and pastes it back as entries', () => {
    const { store, flowId } = setup();
    const a = store.createAt(flowId, 0, 0, 'A')!;
    const a1 = store.insertAnswer(flowId, a, 'a1')!;
    store.insertAnswer(flowId, a1, 'a1x');
    store.insertSiblingAfter(flowId, a1, 'a2');
    const tsv = store.copyAsTsv(flowId, a);
    expect(tsv).toBe('A\ta1\ta1x\n\ta2');
    const created = store.pasteTsv(flowId, { row: 0, col: 0, entryId: a }, tsv);
    expect(created).toHaveLength(4);
    expect(cells(store, flowId)).toEqual([
      '0,0:A',
      '0,1:a1',
      '0,2:a1x',
      '1,1:a2',
      '2,0:A',
      '2,1:a1',
      '2,2:a1x',
      '3,1:a2',
    ]);
    // One undo step for the whole paste.
    store.undo();
    expect(cells(store, flowId)).toHaveLength(4);
  });

  it('pastes lines at an empty position as new arguments there', () => {
    const { store, flowId } = setup();
    store.pasteTsv(flowId, { row: 2, col: 1, entryId: null }, 'one\ntwo\r\nthree\n');
    expect(cells(store, flowId)).toEqual(['2,1:one', '3,1:two', '4,1:three']);
  });
});

describe('FlowStore sheets and persistence', () => {
  it('adds, reorders and deletes sheets with undo', () => {
    const { store } = setup();
    const id = store.addSheet('neg');
    expect(store.sheets().map((s) => s.title)).toEqual(['AFF 1', 'NEG 1', 'NEG 2']);
    store.reorderSheet(id, 0);
    expect(store.sheets()[0]!.id).toBe(id);
    store.deleteSheet(id);
    expect(store.sheets()).toHaveLength(2);
    store.undo();
    expect(store.sheets()[0]!.id).toBe(id);
  });

  it('saves marks and structure through a .cmflow round-trip', () => {
    const { store, flowId } = setup();
    const a = store.createAt(flowId, 0, 0, 'A')!;
    const answer = store.insertAnswer(flowId, a, 'answer')!;
    store.toggleStatus(flowId, answer, 'turned');
    store.toggleBold(flowId, [a]);
    const bytes = serializeFlowFile({ round: store.toRound() });
    const reopened = new FlowStore(parseFlowFile(bytes).round);
    expect(cells(reopened, flowId)).toEqual(['0,0:A', '0,1:answer']);
    expect(reopened.entry(flowId, answer)!.status).toBe('turned');
    expect(reopened.entry(flowId, a)!.bold).toBe(true);
    // The v1 grid older builds read has the same text.
    const grid = parseFlowFile(bytes).round.flows[0]!.rows;
    expect(grid[0]![0]!.text).toBe('A');
    expect(grid[0]![1]!.text).toBe('answer');
    expect(roundEntries(parseFlowFile(bytes).round).get(flowId)).toHaveLength(2);
  });
});

describe('FlowStore: typing into empty cells inside another block', () => {
  /** A 1AC argument answered twice in the 1NC, the second answer answered
   *  twice in the 1AR, then a second 1AC argument below a blank row. */
  function build() {
    const ctx = setup();
    const { store, flowId } = ctx;
    const a = store.createAt(flowId, 0, 0, 'A')!;
    const a1 = store.insertAnswer(flowId, a, 'a1')!;
    const a2 = store.insertSiblingAfter(flowId, a1, 'a2')!;
    const b1 = store.insertAnswer(flowId, a2, 'b1')!;
    store.insertSiblingAfter(flowId, b1, 'b2');
    store.createAt(flowId, 4, 0, 'C');
    return { ...ctx, a, a1, a2 };
  }
  const base = ['0,0:A', '0,1:a1', '1,1:a2', '1,2:b1', '2,2:b2', '4,0:C'];
  const parentText = (store: FlowStore, flowId: string, text: string): string | null => {
    const layout = store.layout(flowId);
    const id = layout.order.find((e) => store.entry(flowId, e)!.text === text)!;
    const parent = store.entry(flowId, id)!.parentId;
    return parent ? store.entry(flowId, parent)!.text : null;
  };

  it('a 1AC cell beside a 1NC answer takes the text on that row; nothing else moves', () => {
    const { store, flowId } = build();
    expect(cells(store, flowId)).toEqual(base);
    const id = store.createAt(flowId, 1, 0, 'New arg')!;
    expect(store.layout(flowId).rowOf.get(id)).toBe(1);
    expect(store.layout(flowId).colOf.get(id)).toBe(0);
    expect(cells(store, flowId)).toEqual(['0,0:A', '0,1:a1', '1,0:New arg', '1,1:a2', '1,2:b1', '2,2:b2', '4,0:C']);
    // The answer on that row now answers the new argument, as a grid reads.
    expect(parentText(store, flowId, 'a2')).toBe('New arg');
    expect(parentText(store, flowId, 'a1')).toBe('A');
  });

  it('a 1AC cell left of a 1AR line only (two speeches over) stays on its row', () => {
    const { store, flowId } = build();
    store.createAt(flowId, 2, 0, 'X');
    expect(cells(store, flowId)).toEqual(['0,0:A', '0,1:a1', '1,1:a2', '1,2:b1', '2,0:X', '2,2:b2', '4,0:C']);
    expect(parentText(store, flowId, 'b2')).toBe('X');
    expect(parentText(store, flowId, 'b1')).toBe('a2');
  });

  it('a 1NC cell left of a 1AR answer becomes a sibling answer on that row', () => {
    const { store, flowId } = build();
    store.createAt(flowId, 2, 1, 'a3');
    expect(cells(store, flowId)).toEqual(['0,0:A', '0,1:a1', '1,1:a2', '1,2:b1', '2,1:a3', '2,2:b2', '4,0:C']);
    expect(parentText(store, flowId, 'a3')).toBe('A');
    expect(parentText(store, flowId, 'b2')).toBe('a3');
  });

  it('a cell left of a new argument that starts in a later speech adopts it', () => {
    const { store, flowId } = setup();
    store.createAt(flowId, 0, 0, 'A');
    store.createAt(flowId, 2, 1, 'Off-case');
    store.createAt(flowId, 5, 0, 'C');
    expect(cells(store, flowId)).toEqual(['0,0:A', '2,1:Off-case', '5,0:C']);
    store.createAt(flowId, 2, 0, 'Label');
    expect(cells(store, flowId)).toEqual(['0,0:A', '2,0:Label', '2,1:Off-case', '5,0:C']);
    expect(parentText(store, flowId, 'Off-case')).toBe('Label');
  });

  it('is one undo step, and undo / redo keep every row', () => {
    const { store, flowId } = build();
    store.createAt(flowId, 1, 0, 'New arg');
    const after = cells(store, flowId);
    store.undo();
    expect(cells(store, flowId)).toEqual(base);
    expect(parentText(store, flowId, 'a2')).toBe('A');
    store.redo();
    expect(cells(store, flowId)).toEqual(after);
  });

  it('discarding the new entry while still empty hands its answers back', () => {
    const { store, flowId } = build();
    const id = store.createAt(flowId, 2, 0, '')!;
    expect(store.discardEmpty(flowId, id)).toBe(true);
    expect(cells(store, flowId)).toEqual(base);
    expect(parentText(store, flowId, 'b2')).toBe('a2');
    expect(store.canUndo()).toBe(true);
    store.undo();
    // The step before (C) is what undo takes next; the discarded entry is gone.
    expect(cells(store, flowId)).toEqual(['0,0:A', '0,1:a1', '1,1:a2', '1,2:b1', '2,2:b2']);
  });

  it('paste at such a cell starts on that row too', () => {
    const { store, flowId } = build();
    const created = store.pasteTsv(flowId, { row: 1, col: 0, entryId: null }, 'Pasted');
    expect(created).toHaveLength(1);
    expect(store.layout(flowId).rowOf.get(created[0]!)).toBe(1);
    expect(cells(store, flowId)).toContain('1,0:Pasted');
    expect(cells(store, flowId)).toContain('4,0:C');
  });

  it('saves and reopens with the same grid', () => {
    const { store, flowId } = build();
    store.createAt(flowId, 1, 0, 'New arg');
    store.createAt(flowId, 2, 1, 'a3');
    const reopened = new FlowStore(parseFlowFile(serializeFlowFile({ round: store.toRound() })).round);
    expect(cells(reopened, flowId)).toEqual(cells(store, flowId));
  });
});

describe('FlowStore: multi-cell paste and erased entries', () => {
  it('a multi-cell paste inside another block keeps its shape (placed below the block)', () => {
    const { store, flowId } = setup();
    const a = store.createAt(flowId, 0, 0, 'A')!;
    const a1 = store.insertAnswer(flowId, a, 'a1')!;
    store.insertSiblingAfter(flowId, a1, 'a2');
    store.pasteTsv(flowId, { row: 1, col: 0, entryId: null }, 'P1\tP2\nQ1');
    expect(cells(store, flowId)).toEqual(['0,0:A', '0,1:a1', '1,1:a2', '2,0:P1', '2,1:P2', '3,0:Q1']);
  });

  it('discardEmpty takes back an entry typed and then erased, without a trace', () => {
    const { store, flowId, tick } = setup();
    const a = store.createAt(flowId, 0, 0, 'A')!;
    store.insertAnswer(flowId, a, 'a1');
    store.createAt(flowId, 3, 0, 'C');
    const before = cells(store, flowId);
    store.sealTyping();
    const x = store.createAt(flowId, 1, 0, 'x')!;
    tick(10);
    store.setText(flowId, x, 'xy');
    tick(10);
    store.setText(flowId, x, '');
    expect(store.isFreshEmpty(flowId, x)).toBe(true);
    expect(store.discardEmpty(flowId, x)).toBe(true);
    expect(cells(store, flowId)).toEqual(before);
    store.undo();
    expect(cells(store, flowId)).toEqual(['0,0:A', '0,1:a1']);
  });
});

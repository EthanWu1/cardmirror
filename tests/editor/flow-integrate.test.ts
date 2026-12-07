import { describe, expect, it } from 'vitest';
import { createRound } from '../../src/editor/flow/flow-model.js';
import { FlowStore } from '../../src/editor/flow/flow-store.js';
import {
  fillColumn,
  importPositions,
  isDefaultSheetTitle,
  landEntries,
} from '../../src/editor/flow/flow-integrate.js';
import { readArgumentModel } from '../../src/editor/flow/flow-schema.js';
import { roundEntries } from '../../src/editor/flow/flow-migrate.js';

function setup() {
  const store = new FlowStore(createRound({ format: 'policy' }));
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

describe('landEntries (Send to Flow)', () => {
  it('lands in the cursor speech when the cursor is on an empty cell', () => {
    const { store, flowId } = setup();
    const result = landEntries(store, flowId, { row: 0, col: 0, entryId: null }, ['Plan', ' Adv 1 ', '']);
    expect(result.mode).toBe('column');
    expect(result.ids).toHaveLength(2);
    expect(cells(store, flowId)).toEqual(['0,0:Plan', '1,0:Adv 1']);
  });

  it('answers the selected entry in the next speech', () => {
    const { store, flowId } = setup();
    const a = store.createAt(flowId, 0, 0, 'Adv 1')!;
    const result = landEntries(store, flowId, { row: 0, col: 0, entryId: a }, ['No link', 'Turn']);
    expect(result.mode).toBe('answers');
    expect(cells(store, flowId)).toEqual(['0,0:Adv 1', '0,1:No link', '1,1:Turn']);
    for (const id of result.ids) expect(store.entry(flowId, id)!.parentId).toBe(a);
  });

  it('continues the list it landed last while the cursor stays on it', () => {
    const { store, flowId } = setup();
    const first = landEntries(store, flowId, { row: 0, col: 0, entryId: null }, ['One']);
    const last = first.ids[0]!;
    const next = landEntries(store, flowId, { row: 0, col: 0, entryId: last }, ['Two'], last);
    expect(next.mode).toBe('column');
    expect(cells(store, flowId)).toEqual(['0,0:One', '1,0:Two']);
  });

  it('is one undo step', () => {
    const { store, flowId } = setup();
    landEntries(store, flowId, { row: 0, col: 0, entryId: null }, ['A', 'B', 'C']);
    store.undo();
    expect(cells(store, flowId)).toEqual([]);
  });
});

describe('fillColumn / importPositions', () => {
  it('fills roots with bold and source ids, and skips headings already there', () => {
    const { store, flowId } = setup();
    const seeds = [
      { text: 'Advantage 1', bold: true, sourceHeadingId: 'h1' },
      { text: 'Warming bad', sourceHeadingId: 't1' },
    ];
    expect(fillColumn(store, flowId, 0, seeds)).toHaveLength(2);
    expect(fillColumn(store, flowId, 0, seeds)).toHaveLength(0);
    const id = store.findBySource(flowId, 'h1')!;
    expect(store.entry(flowId, id)!.bold).toBe(true);
    expect(cells(store, flowId)).toEqual(['0,0:Advantage 1', '1,0:Warming bad']);
  });

  it('keeps sourceHeadingId through save (argument model)', () => {
    const { store, flowId } = setup();
    fillColumn(store, flowId, 0, [{ text: 'Tag', sourceHeadingId: 'abc' }]);
    const round = JSON.parse(JSON.stringify(store.toRound()));
    const model = readArgumentModel(round.argumentModel)!;
    expect(model.sheets[0]!.entries[0]!.sourceHeadingId).toBe('abc');
    expect(roundEntries(round).get(flowId)![0]!.sourceHeadingId).toBe('abc');
  });

  it('makes one titled sheet per position and reuses it on a second import', () => {
    const { store } = setup();
    const sheets = [
      { title: 'Cap K', side: 'neg' as const, entries: [{ text: 'Link', sourceHeadingId: 'l' }] },
      { title: 'T - Subs', side: null, entries: [{ text: 'Interp', sourceHeadingId: 'i' }] },
    ];
    const first = importPositions(store, sheets, 'aff');
    expect(first.sheetIds).toHaveLength(2);
    expect(first.added).toBe(2);
    expect(store.sheet(first.sheetIds[0]!)!).toMatchObject({ title: 'Cap K', side: 'neg' });
    expect(store.sheet(first.sheetIds[1]!)!.side).toBe('aff');
    const again = importPositions(store, sheets, 'aff');
    expect(again.sheetIds).toEqual(first.sheetIds);
    expect(again.added).toBe(0);
    expect(store.sheets()).toHaveLength(4);
  });

  it('reuses sheets for long titles and for positions with no side', () => {
    const { store } = setup();
    const long = `Topicality ${'x'.repeat(100)}`;
    const sheets = [{ title: long, side: null, entries: [{ text: 'Interp', sourceHeadingId: 'i' }] }];
    const first = importPositions(store, sheets, 'aff');
    const again = importPositions(store, sheets, 'neg');
    expect(again.sheetIds).toEqual(first.sheetIds);
    expect(store.sheets()).toHaveLength(3);
  });

  it('names sheets from addSheet titles and knows the default ones', () => {
    const { store } = setup();
    const id = store.addSheet('neg', '  Politics   DA ');
    expect(store.sheet(id)!.title).toBe('Politics DA');
    expect(isDefaultSheetTitle('AFF 1')).toBe(true);
    expect(isDefaultSheetTitle('NEG flow')).toBe(true);
    expect(isDefaultSheetTitle('Unnamed1')).toBe(true);
    expect(isDefaultSheetTitle('Politics DA')).toBe(false);
  });
});

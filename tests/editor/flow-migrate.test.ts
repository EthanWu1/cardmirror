import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseAnyFlowFile, parseFlowFile, serializeFlowFile, exportFlowlineJson } from '../../src/editor/flow/flow-file.js';
import { createRound } from '../../src/editor/flow/flow-model.js';
import {
  EntryTree,
  attachModel,
  gridToModel,
  hashGrid,
  modelToGrid,
  roundEntries,
} from '../../src/editor/flow/flow-migrate.js';
import { layoutTree } from '../../src/editor/flow/flow-layout.js';
import type { FlowCell, FlowRound, FlowSheet } from '../../src/editor/flow/flow-types.js';

const fixture = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(resolve(__dirname, 'fixtures/flow', name)));

/** Non-blank cells as "row,col:text" (positions included). */
function cellsOf(rows: readonly (readonly (FlowCell | undefined)[])[]): string[] {
  const out: string[] = [];
  rows.forEach((row, r) =>
    row.forEach((cell, c) => {
      if (cell && /\S/.test(cell.text)) out.push(`${r},${c}:${cell.text}${cell.bold ? ' [b]' : ''}`);
    }),
  );
  return out;
}

function roundTrip(sheet: FlowSheet): FlowCell[][] {
  const entries = gridToModel(sheet);
  return modelToGrid(new EntryTree(entries, sheet.columns.length), sheet.columns.length);
}

function grid(columns: number, texts: (string | null)[][]): FlowSheet {
  return {
    id: 'g',
    title: 'G',
    side: 'aff',
    columns: Array.from({ length: columns }, (_, i) => ({ id: `c${i}`, label: `C${i}` })),
    rows: texts.map((row, r) => row.map((text, c) => ({ id: `x${r}-${c}`, text: text ?? '' }))),
    createdAt: '',
    updatedAt: '',
  };
}

describe('gridToModel / modelToGrid', () => {
  it('infers answers from the nearest open column to the left', () => {
    const sheet = grid(4, [
      ['A', 'B', null, null],
      [null, 'C', null, null],
      [null, null, 'D', null],
      ['E', null, null, null],
      [null, null, 'F', null],
    ]);
    const entries = gridToModel(sheet);
    const byText = new Map(entries.map((e) => [e.text, e]));
    expect(byText.get('A')!.parentId).toBeNull();
    expect(byText.get('B')!.parentId).toBe(byText.get('A')!.id);
    expect(byText.get('C')!.parentId).toBe(byText.get('A')!.id);
    expect(byText.get('D')!.parentId).toBe(byText.get('C')!.id);
    expect(byText.get('E')!.parentId).toBeNull();
    // Column 1 closed by E, so F answers E across a skipped speech.
    expect(byText.get('F')!.parentId).toBe(byText.get('E')!.id);
  });

  it('puts every non-blank cell back where it was, blank rows included', () => {
    const sheet = grid(5, [
      [null, null, 'late root', null, null],
      ['A', 'B', null, 'x', null],
      [null, null, null, null, null],
      [null, null, 'gap child', null, 'y'],
      [null, null, null, null, null],
      [null, null, null, null, null],
      ['Z', null, null, null, null],
    ]);
    expect(cellsOf(roundTrip(sheet))).toEqual(cellsOf(sheet.rows));
  });

  it('round-trips the .cmflow fixture exactly and keeps every word', () => {
    const file = parseFlowFile(fixture('ld-round.cmflow'));
    for (const sheet of file.round.flows) {
      expect(cellsOf(roundTrip(sheet))).toEqual(cellsOf(sheet.rows));
    }
  });

  it('round-trips the Flowline fixture exactly (object rows and array rows)', () => {
    const parsed = parseAnyFlowFile(fixture('flowline-round.json'));
    expect(parsed.format).toBe('flowline-json');
    const pro = parsed.round.flows[0]!;
    expect(cellsOf(pro.rows)).toEqual([
      '0,0:C1: Economy',
      '0,1:Turn: inflation',
      '0,2:No turn [b]',
      '1,1:Delink',
      '3,0:C2: Health',
      '3,4:Extend C2',
    ]);
    for (const sheet of parsed.round.flows) {
      expect(cellsOf(roundTrip(sheet))).toEqual(cellsOf(sheet.rows));
    }
  });

  it('never loses text from cells past the last column or with odd ids', () => {
    const sheet = grid(2, [['A', 'B']]);
    sheet.rows[0]!.push({ id: 'x0-0', text: 'overflow' }); // duplicate id, extra column
    const entries = gridToModel(sheet);
    expect(entries.map((e) => e.text).sort()).toEqual(['A', 'B', 'overflow']);
    expect(new Set(entries.map((e) => e.id)).size).toBe(3);
    const out = cellsOf(modelToGrid(new EntryTree(entries, 2), 2));
    expect(out.join('|')).toContain('overflow');
  });
});

describe('file keeps the v1 grid plus round.argumentModel', () => {
  function withModel(round: FlowRound): FlowRound {
    const entries = roundEntries(round);
    const trees = new Map(
      round.flows.map((sheet) => {
        const tree = new EntryTree(entries.get(sheet.id) ?? [], sheet.columns.length);
        return [sheet.id, { tree }] as const;
      }),
    );
    return attachModel(round, trees);
  }

  it('saves a grid older builds read, and a model whose hash matches it', () => {
    const file = parseFlowFile(fixture('ld-round.cmflow'));
    const saved = withModel(file.round);
    expect(saved.argumentModel?.v).toBe(2);
    const bytes = serializeFlowFile({ round: saved });
    const reread = parseFlowFile(bytes);
    for (const sheet of reread.round.flows) {
      const stored = reread.round.argumentModel!.sheets.find((s) => s.flowId === sheet.id)!;
      expect(stored.gridHash).toBe(hashGrid(sheet.rows));
    }
    // Same visible cells as the original file.
    expect(reread.round.flows.map((s) => cellsOf(s.rows))).toEqual(file.round.flows.map((s) => cellsOf(s.rows)));
  });

  it('uses the stored model while the grid is unchanged (keeps marks)', () => {
    const file = parseFlowFile(fixture('ld-round.cmflow'));
    const saved = withModel(file.round);
    const sheet = saved.argumentModel!.sheets[0]!;
    sheet.entries[0]!.italic = true;
    const reread = parseFlowFile(serializeFlowFile({ round: saved }));
    const entries = roundEntries(reread.round).get(sheet.flowId)!;
    expect(entries.find((e) => e.id === sheet.entries[0]!.id)?.italic).toBe(true);
  });

  it('opens files from builds that had status marks and drops the marks', () => {
    const file = parseFlowFile(fixture('ld-round.cmflow'));
    const saved = withModel(file.round);
    const sheet = saved.argumentModel!.sheets[0]!;
    (sheet.entries[0] as unknown as Record<string, unknown>).status = 'extended';
    const reread = parseFlowFile(serializeFlowFile({ round: saved }));
    const entry = roundEntries(reread.round).get(sheet.flowId)!.find((e) => e.id === sheet.entries[0]!.id)!;
    expect(entry.text).toBe(sheet.entries[0]!.text);
    expect('status' in entry).toBe(false);
  });

  it('rebuilds from the grid when an older build edited it', () => {
    const file = parseFlowFile(fixture('ld-round.cmflow'));
    const saved = withModel(file.round);
    // An older build types into the grid and keeps the stale model.
    const edited = JSON.parse(new TextDecoder().decode(serializeFlowFile({ round: saved })));
    edited.round.flows[0].rows[2][1].text = 'Typed in an older build';
    const reread = parseFlowFile(new TextEncoder().encode(JSON.stringify(edited)));
    const entries = roundEntries(reread.round).get('flow-aff')!;
    expect(entries.map((e) => e.text)).toContain('Typed in an older build');
    expect(entries.map((e) => e.text)).toContain('Framework: util');
  });

  it('ignores a hostile model whose gaps would lay out millions of rows', () => {
    const file = parseFlowFile(fixture('ld-round.cmflow'));
    const saved = withModel(file.round);
    const raw = JSON.parse(new TextDecoder().decode(serializeFlowFile({ round: saved })));
    // Each gap passes the per-entry cap; together they are far past any grid.
    for (const sheet of raw.round.argumentModel.sheets) {
      for (const entry of sheet.entries) entry.gapBefore = 9999;
      for (let i = 0; i < 500; i += 1) {
        sheet.entries.push({ id: `evil-${i}`, speech: 0, parentId: null, order: 100 + i, text: '', gapBefore: 9999 });
      }
    }
    const reread = parseFlowFile(new TextEncoder().encode(JSON.stringify(raw)));
    const entries = roundEntries(reread.round).get('flow-aff')!;
    // Fell back to the grid: original text, no injected entries.
    expect(entries.some((e) => e.id.startsWith('evil-'))).toBe(false);
    expect(entries.map((e) => e.text)).toContain('Framework: util');
    // And layout clamps even when handed such a tree directly.
    const evil = Array.from({ length: 1000 }, (_, i) => ({
      id: `x${i}`, speech: 0, parentId: null, order: i, text: 'x', gapBefore: 9999,
    }));
    const start = performance.now();
    const layout = layoutTree(new EntryTree(evil, 5), 5);
    expect(layout.rowCount).toBeLessThanOrEqual(20001);
    expect(performance.now() - start).toBeLessThan(500);
  });

  it('Flowline export stays plain (no argument model)', () => {
    const saved = withModel(createRound({ format: 'policy' }));
    expect(JSON.parse(exportFlowlineJson(saved)).argumentModel).toBeUndefined();
  });

  it('opens 1,000 entries quickly', () => {
    const round = createRound({ format: 'policy' });
    const sheet = round.flows[0]!;
    const rows: FlowCell[][] = [];
    for (let r = 0; r < 500; r += 1) {
      rows.push(sheet.columns.map((_, c) => ({ id: `p${r}-${c}`, text: c < 2 ? `arg ${r}.${c} with some words` : '' })));
    }
    sheet.rows = rows;
    const bytes = serializeFlowFile({ round });
    const start = performance.now();
    const parsed = parseAnyFlowFile(bytes);
    const entries = roundEntries(parsed.round);
    const tree = new EntryTree(entries.get(sheet.id)!, sheet.columns.length);
    const layout = layoutTree(tree, sheet.columns.length);
    const elapsed = performance.now() - start;
    expect(layout.order.length).toBe(1000);
    expect(elapsed).toBeLessThan(150);
  });
});

describe('parseAnyFlowFile', () => {
  const enc = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

  it('reads a wrapper of a newer or missing version', () => {
    const round = createRound();
    expect(parseAnyFlowFile(enc({ kind: 'cardmirror-flow', version: 3, round })).format).toBe('cmflow');
    expect(parseAnyFlowFile(enc({ kind: 'cardmirror-flow', round })).format).toBe('cmflow');
  });

  it('reads a Flowline export with a round key, and a BOM', () => {
    const round = createRound();
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...enc({ round })]);
    expect(parseAnyFlowFile(withBom).round.flows.length).toBe(2);
  });

  it('refuses JSON that is not a Flow with a clear message', () => {
    expect(() => parseAnyFlowFile(enc({ name: 'package', version: '1.0.0' }))).toThrow(/no flows/);
    expect(() => parseAnyFlowFile(enc({ kind: 'cardmirror-doc' }))).toThrow(/not a Flow/);
    expect(() => parseAnyFlowFile(new TextEncoder().encode('{oops'))).toThrow(/not valid JSON/);
  });
});

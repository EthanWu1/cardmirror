import { describe, expect, it } from 'vitest';
import { createRound } from '../../src/editor/flow/flow-model.js';
import { FlowStore } from '../../src/editor/flow/flow-store.js';
import { flowPrintHtml, flowRoundToDoc, sheetHeading, usedRows } from '../../src/editor/flow/flow-export.js';
import { exportDoc } from '../../src/export/exporter.js';
import { toDocx } from '../../src/export/index.js';

function round() {
  const store = new FlowStore(createRound({ format: 'ld' }));
  const flowId = store.sheets()[0]!.id;
  const a = store.createAt(flowId, 0, 0, 'Framework')!;
  store.toggleBold(flowId, [a]);
  store.insertAnswer(flowId, a, 'No <link> & turn');
  store.insertSiblingAfter(flowId, a, 'Contention\nsecond line');
  store.addSheet('neg', 'Cap K');
  return store.toRound();
}

describe('Flow export', () => {
  it('builds a Pocket and a table per sheet', () => {
    const r = round();
    const doc = flowRoundToDoc(r);
    const types = doc.content.content.map((n) => n.type.name);
    expect(types).toEqual(['pocket', 'table', 'paragraph', 'pocket', 'table', 'paragraph']);
    expect(doc.child(0).textContent).toBe('Framework (AFF)');
    expect(doc.child(3).textContent).toBe('Cap K (NEG)');
    const table = doc.child(1);
    expect(table.childCount).toBe(1 + usedRows(r.flows[0]!).length);
    expect(table.child(0).childCount).toBe(5);
    expect(table.child(0).child(0).textContent).toBe('1AC');
    const framework = table.child(1).child(0).firstChild!.firstChild!;
    expect(framework.marks.map((m) => m.type.name)).toContain('bold');
    expect(table.child(2).child(0).childCount).toBe(2);
    expect(sheetHeading(r.flows[2]!)).toBe('Cap K (NEG)');
    expect(sheetHeading(r.flows[1]!)).toBe('NEG 1 (NEG)');
  });

  it('writes a landscape .docx with the tables', async () => {
    const doc = flowRoundToDoc(round());
    const xml = exportDoc(doc, { landscape: true }).documentXml;
    expect(xml).toContain('w:orient="landscape"');
    expect(xml).toContain('<w:tbl>');
    expect(exportDoc(doc).documentXml).not.toContain('landscape');
    const bytes = await toDocx(doc, { landscape: true });
    expect(bytes.byteLength).toBeGreaterThan(1000);
  });

  it('prints landscape with escaped text', () => {
    const html = flowPrintHtml(round());
    expect(html).toContain('@page { size: landscape');
    expect(html).toContain('No &lt;link&gt; &amp; turn');
    expect(html).toContain('<td class="b">Framework</td>');
    expect(html).toContain('Contention<br>second line');
  });
});

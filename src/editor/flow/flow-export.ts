/**
 * Flow -> Word (.docx) and print.
 *
 * Word: one Pocket heading plus one table per sheet (a header row of speech
 * names, then the sheet's grid rows), built as a CardMirror document and
 * written by the normal .docx exporter in landscape.
 * Print: the same tables as a small HTML page printed landscape.
 */
import type { Node as PMNode, Mark } from 'prosemirror-model';
import { schema } from '../../schema/index.js';
import type { FlowCell, FlowRound, FlowSheet } from './flow-types.js';
import { isDefaultSheetTitle } from './flow-integrate.js';

/** Rows up to the last one with text. */
export function usedRows(sheet: FlowSheet): FlowCell[][] {
  let last = -1;
  sheet.rows.forEach((row, index) => {
    if (row.some((cell) => /\S/.test(cell.text ?? ''))) last = index;
  });
  return sheet.rows.slice(0, last + 1);
}

/** Sheets worth exporting: skips blank sheets that were never named
 *  (keeps everything when every sheet is blank). */
export function exportedSheets(round: FlowRound): FlowSheet[] {
  const kept = round.flows.filter((sheet) => usedRows(sheet).length > 0 || !isDefaultSheetTitle(sheet.title));
  return kept.length > 0 ? kept : round.flows;
}

/** A sheet's heading: its title, or its first entry when it has the default
 *  title, plus the side. */
export function sheetHeading(sheet: FlowSheet): string {
  let title = sheet.title;
  if (isDefaultSheetTitle(title)) {
    const first = usedRows(sheet)
      .flat()
      .find((cell) => /\S/.test(cell.text ?? ''));
    if (first) title = first.text.replace(/\s+/g, ' ').trim().slice(0, 60);
  }
  return `${title} (${sheet.side === 'neg' ? 'NEG' : 'AFF'})`;
}

function cellParagraphs(cell: FlowCell | undefined, header = false): PMNode[] {
  const marks: Mark[] = [];
  if (header || cell?.bold) marks.push(schema.marks.bold!.create());
  if (cell?.italic) marks.push(schema.marks.italic!.create());
  const lines = String(cell?.text ?? '').replace(/\r\n?/g, '\n').split('\n');
  return lines.map((line) =>
    schema.nodes.paragraph!.create(null, line ? schema.text(line, marks) : null),
  );
}

/** The round as a CardMirror document (Pocket + table per sheet). */
export function flowRoundToDoc(round: FlowRound): PMNode {
  const blocks: PMNode[] = [];
  for (const sheet of exportedSheets(round)) {
    blocks.push(schema.nodes.pocket!.create(null, schema.text(sheetHeading(sheet))));
    const header = schema.nodes.table_row!.create(
      null,
      sheet.columns.map((column) =>
        schema.nodes.table_cell!.create(null, cellParagraphs({ id: '', text: column.label }, true)),
      ),
    );
    const rows = usedRows(sheet).map((row) =>
      schema.nodes.table_row!.create(
        null,
        sheet.columns.map((_column, c) => schema.nodes.table_cell!.create(null, cellParagraphs(row[c]))),
      ),
    );
    blocks.push(schema.nodes.table!.create(null, [header, ...rows]));
    blocks.push(schema.nodes.paragraph!.create());
  }
  if (blocks.length === 0) blocks.push(schema.nodes.paragraph!.create());
  return schema.nodes.doc!.create(null, blocks);
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

/** A printable page: one table per sheet, landscape, a sheet per page. */
export function flowPrintHtml(round: FlowRound): string {
  const sections = exportedSheets(round).map((sheet) => {
    const head = sheet.columns.map((c) => `<th>${escapeHtml(c.label)}</th>`).join('');
    const body = usedRows(sheet)
      .map(
        (row) =>
          `<tr>${sheet.columns
            .map((_c, i) => {
              const cell = row[i];
              const text = escapeHtml(cell?.text ?? '').replace(/\n/g, '<br>');
              return `<td${cell?.bold ? ' class="b"' : ''}>${text}</td>`;
            })
            .join('')}</tr>`,
      )
      .join('');
    return `<section><h1>${escapeHtml(sheetHeading(sheet))}</h1><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></section>`;
  });
  return [
    '<!DOCTYPE html><html><head><meta charset="utf-8">',
    `<title>${escapeHtml(round.title || 'Flow')}</title>`,
    '<style>',
    '@page { size: landscape; margin: 0.5in; }',
    'body { font: 10pt/1.3 system-ui, sans-serif; color: #000; }',
    'section { break-after: page; }',
    'section:last-child { break-after: auto; }',
    'h1 { font-size: 13pt; margin: 0 0 6pt; }',
    'table { width: 100%; border-collapse: collapse; table-layout: fixed; }',
    'th, td { border: 1px solid #999; padding: 2pt 4pt; vertical-align: top; white-space: normal; overflow-wrap: anywhere; }',
    'th { background: #eee; }',
    'td.b { font-weight: 700; }',
    'thead { display: table-header-group; }',
    'tr { break-inside: avoid; }',
    '</style></head><body>',
    ...sections,
    '</body></html>',
  ].join('');
}

/** Print through a hidden frame (the app window itself is not printed). */
export function printFlowRound(round: FlowRound): void {
  const frame = document.createElement('iframe');
  frame.setAttribute('aria-hidden', 'true');
  frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden;';
  document.body.appendChild(frame);
  const doc = frame.contentDocument;
  const win = frame.contentWindow;
  if (!doc || !win) {
    frame.remove();
    return;
  }
  doc.open();
  doc.write(flowPrintHtml(round));
  doc.close();
  const cleanup = (): void => {
    setTimeout(() => frame.remove(), 1000);
  };
  win.addEventListener('afterprint', cleanup, { once: true });
  setTimeout(() => {
    try {
      win.focus();
      win.print();
    } finally {
      // Some hosts never fire afterprint; drop the frame after a while.
      setTimeout(() => frame.remove(), 60_000);
    }
  }, 50);
}

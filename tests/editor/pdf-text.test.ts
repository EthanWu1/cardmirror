// @vitest-environment node
/** PDF text: paragraph reconstruction (pure) and pdf.js on generated PDFs. No network. */
import { describe, expect, it } from 'vitest';
import { extractPdfText, reconstructParagraphs, referenceTail, type PdfJsLike, type PdfPageText, type PdfTextItem } from '../../src/editor/pdf-text.js';
import { makePdf, type PdfLine } from './fixtures/make-pdf.js';

/** pdf.js for Node: the same package, worker run in-process. */
async function nodePdfJs(): Promise<PdfJsLike> {
  const lib = await import('pdfjs-dist/legacy/build/pdf.mjs');
  return lib as unknown as PdfJsLike;
}

const W = 612;
const H = 792;
/** Approximate Helvetica width for synthetic items. */
const item = (str: string, x: number, y: number, h = 10): PdfTextItem => ({ str, x, y, w: str.length * h * 0.5, h });

/** Lines of one column, 12pt leading, from y downward. */
function column(texts: string[], x: number, y: number, opts: { lead?: number; indentFirst?: number[] } = {}): PdfTextItem[] {
  const lead = opts.lead ?? 12;
  return texts.map((t, i) => item(t, x + (opts.indentFirst?.includes(i) ? 12 : 0), y - i * lead));
}

describe('reconstructParagraphs', () => {
  it('joins wrapped lines, repairs hyphenation, and breaks on a blank-line gap and an indent', () => {
    const page: PdfPageText = {
      width: W,
      height: H,
      items: [
        ...column(['The committee found that the eco-', 'nomic effects were large and lasting', 'across every region studied.'], 72, 700),
        ...column(['A second paragraph starts after a gap', 'and continues here.'], 72, 650),
        ...column(['Third paragraph, indented first line', 'runs on to this one.'], 72, 610, { indentFirst: [0] }),
      ],
    };
    expect(reconstructParagraphs([page])).toEqual([
      'The committee found that the economic effects were large and lasting across every region studied.',
      'A second paragraph starts after a gap and continues here.',
      'Third paragraph, indented first line runs on to this one.',
    ]);
  });

  it('drops running headers, footers, page numbers and margin line numbers', () => {
    const pages: PdfPageText[] = [1, 2, 3].map((n) => ({
      width: W,
      height: H,
      items: [
        item('Journal of Testing, Vol. 12', 72, 770),
        ...column([`Body text on page ${n} keeps going and going across`, 'the whole width of the column here and'], 100, 700),
        item(`${n}`, 300, 30),
      ],
    }));
    const out = reconstructParagraphs(pages);
    expect(out.join(' ')).not.toMatch(/Journal of Testing/);
    expect(out.join(' ')).not.toMatch(/\b[123]$/);
    expect(out[0]).toMatch(/^Body text on page 1/);

    const numbered: PdfPageText = {
      width: W,
      height: H,
      items: Array.from({ length: 6 }, (_v, i) => [item(String(i + 1), 40, 700 - i * 12), item(`numbered line ${i + 1} of the draft text that wraps`, 100, 700 - i * 12)]).flat(),
    };
    const text = reconstructParagraphs([numbered]).join(' ');
    expect(text).toMatch(/^numbered line 1 of the draft text that wraps numbered line 2/);
    expect(text).not.toMatch(/\s\d\s+numbered/);
  });

  it('reads two columns left then right, with the full-width title first, and carries a sentence across', () => {
    const left = column(['Left column opens the argument and', 'keeps going until the end of the', 'column where the sentence is cut', 'off in the middle of a clause that', 'must continue in the right column', 'without any break in between it', 'and the next words over there', 'so the reader never sees a seam'], 60, 650);
    const right = column(['which finishes the sentence here.', 'Then the right column carries on', 'with more text for a while longer', 'and ends its paragraph at last.', 'Another line to fill the column up', 'and one more to make it longer', 'still more words in this column', 'final words of the right column.'], 320, 650);
    const page: PdfPageText = { width: W, height: H, items: [item('A Study of Two Column Layouts in Practice and Theory', 120, 740, 16), ...left, ...right] };
    const out = reconstructParagraphs([page]);
    expect(out[0]).toBe('A Study of Two Column Layouts in Practice and Theory');
    expect(out[1]).toMatch(/^Left column opens .* so the reader never sees a seam which finishes the sentence here\. Then the right column/);
  });

  it('marks the references section for unticking', () => {
    expect(referenceTail(['a', 'b', 'c', 'd', 'References', 'Smith 2020.'])).toEqual([4, 5]);
    expect(referenceTail(['a', 'b'])).toEqual([]);
  });
});

describe('extractPdfText (pdf.js, generated PDFs)', () => {
  const lines = (texts: string[], x: number, y: number, lead = 12, size = 10): PdfLine[] => texts.map((text, i) => ({ text, x, y: y - i * lead, size }));

  it('extracts paragraphs and the info dictionary, skipping a rotated side stamp', async () => {
    const pdf = makePdf(
      [
        [
          { text: 'arXiv:2301.01234v1 [cs.CL] 3 Jan 2023', x: 30, y: 300, size: 18, rotated: true },
          ...lines(['Deterrence Stability Revisited'], 150, 720, 20, 18),
          ...lines(['Nuclear deterrence has held for decades because the costs', 'of a first strike remain unacceptable to every rational', 'leader who has ever held the codes.'], 72, 660),
          ...lines(['Critics argue that this stability is fragile and depends on', 'luck as much as on design.'], 72, 600),
        ],
      ],
      { title: 'Deterrence Stability Revisited', author: 'Ann Smith' },
    );
    const r = await extractPdfText(pdf, { pdfjs: await nodePdfJs() });
    expect(r.info).toEqual({ title: 'Deterrence Stability Revisited', author: 'Ann Smith' });
    expect(r.pages).toBe(1);
    expect(r.paragraphs).toEqual([
      'Deterrence Stability Revisited',
      'Nuclear deterrence has held for decades because the costs of a first strike remain unacceptable to every rational leader who has ever held the codes.',
      'Critics argue that this stability is fragile and depends on luck as much as on design.',
    ]);
    expect(r.paragraphs.join(' ')).not.toMatch(/arXiv:2301/);
  });

  it('says so plainly for a file that is not a PDF, and for a PDF with no text', async () => {
    const lib = await nodePdfJs();
    await expect(extractPdfText(new TextEncoder().encode('not a pdf at all'), { pdfjs: lib })).rejects.toThrow(/could not be read as a PDF/);
    await expect(extractPdfText(makePdf([[]]), { pdfjs: lib })).rejects.toThrow(/no text layer/);
  });
});

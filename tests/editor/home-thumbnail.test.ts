/**
 * Home preview cards: the first paragraphs of a .docx (document.xml head
 * scan) or a .cmir (envelope doc JSON) with their debate style and marks,
 * and a flow's first columns. Only the head of document.xml is inflated,
 * text is cut short, and nothing throws.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { gzipSync, strToU8, zipSync } from 'fflate';
import {
  extractPreview,
  extractPreviewOffThread,
  previewFromDocJson,
  previewFromDocumentXml,
  previewFromFlowJson,
  PREVIEW_BLOCKS,
  PREVIEW_BLOCK_CHARS,
  PREVIEW_DOCX_HEAD,
} from '../../src/editor/home-thumbnail.js';
import { readDocumentXmlHead } from '../../src/editor/home-outline.js';

const documentXml = (body: string): string =>
  `<?xml version="1.0"?><w:document xmlns:w="x"><w:body>${body}</w:body></w:document>`;
const run = (text: string, rPr = ''): string =>
  `<w:r>${rPr ? `<w:rPr>${rPr}</w:rPr>` : ''}<w:t xml:space="preserve">${text}</w:t></w:r>`;
const para = (style: string | null, ...runs: string[]): string =>
  `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}${runs.join('')}</w:p>`;

describe('previewFromDocumentXml', () => {
  it('maps Verbatim styles to debate kinds and reads the run marks', () => {
    const xml = documentXml(
      para('Heading1', run('1AC')) +
        para('Heading2', run('Adv 1')) +
        para('Heading3', run('Uniqueness')) +
        para('Heading4', run('Warming is real &amp; fast')) +
        para(null, run('Smith 24', '<w:rStyle w:val="Style13ptBold"/>'), run(', Nature')) +
        para(
          null,
          run('It is '),
          run('very hot', '<w:rStyle w:val="StyleUnderline"/><w:highlight w:val="cyan"/>'),
          run(' and '),
          run('rising', '<w:rStyle w:val="Emphasis"/>'),
          run(' fast', '<w:u w:val="single"/><w:b/>'),
        ) +
        para('Analytic', run('Extend Smith')) +
        para('Undertag', run('Read with the CP')),
    );
    expect(previewFromDocumentXml(xml)).toEqual([
      { kind: 'pocket', runs: [{ text: '1AC' }] },
      { kind: 'hat', runs: [{ text: 'Adv 1' }] },
      { kind: 'block', runs: [{ text: 'Uniqueness' }] },
      { kind: 'tag', runs: [{ text: 'Warming is real & fast' }] },
      { kind: 'cite', runs: [{ text: 'Smith 24', cite: true }, { text: ', Nature' }] },
      {
        kind: 'body',
        runs: [
          { text: 'It is ' },
          { text: 'very hot', u: true, hl: 'cyan' },
          { text: ' and ' },
          { text: 'rising', em: true },
          { text: ' fast', u: true, b: true },
        ],
      },
      { kind: 'analytic', runs: [{ text: 'Extend Smith' }] },
      { kind: 'undertag', runs: [{ text: 'Read with the CP' }] },
    ]);
  });

  it('skips empty paragraphs, a cut-off last paragraph, deleted text and tracked old styles', () => {
    const xml =
      documentXml(
        para(null) +
          `<w:p><w:pPr><w:pPrChange w:id="1"><w:pPr><w:pStyle w:val="Heading1"/></w:pPr></w:pPrChange></w:pPr>${run('Now body')}</w:p>` +
          `<w:p><w:r><w:rPr><w:rPrChange w:id="2"><w:rPr><w:highlight w:val="yellow"/></w:rPr></w:rPrChange></w:rPr><w:t>plain</w:t></w:r><w:del><w:r><w:delText>gone</w:delText></w:r></w:del></w:p>` +
          `<w:p><w:r><w:rPr><w:highlight w:val="none"/><w:u w:val="none"/><w:b w:val="0"/></w:rPr><w:t>off</w:t></w:r></w:p>`,
      ) + '<w:p><w:r><w:t>cut off mid-para';
    expect(previewFromDocumentXml(xml)).toEqual([
      { kind: 'body', runs: [{ text: 'Now body' }] },
      { kind: 'body', runs: [{ text: 'plain' }] },
      { kind: 'body', runs: [{ text: 'off' }] },
    ]);
  });

  it('stays fast on a head full of paragraphs that never close', () => {
    const xml = documentXml(para('Heading4', run('Real'))) + '<w:p>'.repeat(200_000);
    const t0 = performance.now();
    expect(previewFromDocumentXml(xml)).toEqual([{ kind: 'tag', runs: [{ text: 'Real' }] }]);
    expect(previewFromDocumentXml('<w:p>'.repeat(200_000))).toEqual([]);
    expect(performance.now() - t0).toBeLessThan(1000);
  });

  it('merges same-mark runs, folds whitespace and tabs, and cuts long text and long docs', () => {
    const long = 'x'.repeat(PREVIEW_BLOCK_CHARS + 50);
    const xml = documentXml(
      para(null, run('a  b'), `<w:r><w:tab/></w:r>`, run(' c')) +
        para(null, run(long)) +
        Array.from({ length: PREVIEW_BLOCKS + 5 }, (_, i) => para('Heading4', run(`t${i}`))).join(''),
    );
    const out = previewFromDocumentXml(xml);
    expect(out[0]).toEqual({ kind: 'body', runs: [{ text: 'a b c' }] });
    expect(out[1]!.runs[0]!.text).toHaveLength(PREVIEW_BLOCK_CHARS);
    expect(out).toHaveLength(PREVIEW_BLOCKS);
  });
});

describe('previewFromDocJson', () => {
  it('opens cards and analytic units and reads marks', () => {
    const doc = {
      type: 'doc',
      content: [
        { type: 'pocket', content: [{ type: 'text', text: 'Neg' }] },
        {
          type: 'card',
          content: [
            { type: 'tag', content: [{ type: 'text', text: 'States solve' }] },
            { type: 'cite_paragraph', content: [{ type: 'text', text: 'Lee 23', marks: [{ type: 'cite_mark' }] }] },
            {
              type: 'card_body',
              content: [
                { type: 'text', text: 'States ' },
                { type: 'text', text: 'can act', marks: [{ type: 'underline_mark' }, { type: 'highlight', attrs: { color: 'green' } }] },
                { type: 'hard_break' },
                { type: 'text', text: 'now', marks: [{ type: 'emphasis_mark' }, { type: 'highlight', attrs: { color: 'none' } }] },
              ],
            },
            { type: 'table', content: [] },
          ],
        },
        { type: 'analytic_unit', content: [{ type: 'analytic', content: [{ type: 'text', text: 'Perm fails', marks: [{ type: 'bold' }] }] }] },
        { type: 'image', attrs: {} },
        { type: 'paragraph', content: [] },
      ],
    };
    expect(previewFromDocJson(doc)).toEqual([
      { kind: 'pocket', runs: [{ text: 'Neg' }] },
      { kind: 'tag', runs: [{ text: 'States solve' }] },
      { kind: 'cite', runs: [{ text: 'Lee 23', cite: true }] },
      { kind: 'body', runs: [{ text: 'States ' }, { text: 'can act', u: true, hl: 'green' }, { text: ' ' }, { text: 'now', em: true }] },
      { kind: 'analytic', runs: [{ text: 'Perm fails', b: true }] },
    ]);
  });

  it('stops at the cap and survives junk', () => {
    const content = Array.from({ length: PREVIEW_BLOCKS + 3 }, (_, i) => ({ type: 'tag', content: [{ type: 'text', text: `t${i}` }] }));
    expect(previewFromDocJson({ content })).toHaveLength(PREVIEW_BLOCKS);
    expect(previewFromDocJson(null)).toEqual([]);
    expect(previewFromDocJson({ content: [null, 3, { type: 7 }, { type: 'tag', content: 'x' }] })).toEqual([]);
  });
});

describe('previewFromFlowJson', () => {
  const round = {
    flows: [
      {
        title: 'Aff case',
        side: 'aff',
        columns: [{ label: '1AC' }, { label: '1NC' }, { label: '2AC' }, { label: '2NC' }, { label: '1NR' }, { label: '1AR' }],
        rows: [
          [{ text: 'Adv 1' }, { text: '' }, { text: 'Perm' }],
          [{ text: '  Plan  ' }, { text: 'T' }],
          ...Array.from({ length: 10 }, (_, i) => [{ text: `e${i}` }]),
        ],
      },
    ],
  };

  it('reads the first sheet: column labels and a few entries each', () => {
    const p = previewFromFlowJson({ kind: 'cardmirror-flow', version: 1, round });
    expect(p.kind).toBe('flow');
    if (p.kind !== 'flow') return;
    expect(p.title).toBe('Aff case');
    expect(p.side).toBe('aff');
    expect(p.columns.map((c) => c.label)).toEqual(['1AC', '1NC', '2AC', '2NC', '1NR']);
    expect(p.columns[0]!.entries).toEqual(['Adv 1', 'Plan', 'e0', 'e1', 'e2', 'e3']);
    expect(p.columns[1]!.entries).toEqual(['T']);
    expect(p.columns[2]!.entries).toEqual(['Perm']);
    // A plain Flowline round works too.
    expect(previewFromFlowJson(round).kind).toBe('flow');
  });

  it('a flow with no sheets is an empty grid; not a flow at all is none', () => {
    expect(previewFromFlowJson({ round: { flows: [] } })).toEqual({ kind: 'flow', title: '', side: null, columns: [] });
    expect(previewFromFlowJson({ hello: 1 })).toEqual({ kind: 'none' });
    expect(previewFromFlowJson(null)).toEqual({ kind: 'none' });
  });
});

describe('extractPreview', () => {
  const xml = documentXml(para('Heading4', run('Tag')) + para(null, run('Body')));

  it('reads a .docx and a gzipped or plain .cmir', () => {
    const docx = zipSync({ '[Content_Types].xml': strToU8('<x/>'), 'word/document.xml': strToU8(xml) });
    expect(extractPreview(docx, 'docx')).toEqual({
      kind: 'doc',
      blocks: [
        { kind: 'tag', runs: [{ text: 'Tag' }] },
        { kind: 'body', runs: [{ text: 'Body' }] },
      ],
    });
    const env = JSON.stringify({ doc: { content: [{ type: 'hat', content: [{ type: 'text', text: 'H' }] }] } });
    const expected = { kind: 'doc', blocks: [{ kind: 'hat', runs: [{ text: 'H' }] }] };
    expect(extractPreview(gzipSync(strToU8(env)), 'cmir')).toEqual(expected);
    expect(extractPreview(strToU8(env), 'cmir')).toEqual(expected);
  });

  it('reads a .cmflow', () => {
    const bytes = strToU8(JSON.stringify({ kind: 'cardmirror-flow', round: { flows: [{ columns: [{ label: '1AC' }], rows: [] }] } }));
    expect(extractPreview(bytes, 'cmflow')).toEqual({ kind: 'flow', title: '', side: null, columns: [{ label: '1AC', entries: [] }] });
  });

  it('gives none for empty, broken and unknown files, never throwing', () => {
    expect(extractPreview(new Uint8Array(), 'docx')).toEqual({ kind: 'none' });
    expect(extractPreview(strToU8('not a zip'), 'docx')).toEqual({ kind: 'none' });
    expect(extractPreview(zipSync({ 'other.xml': strToU8('<x/>') }), 'docx')).toEqual({ kind: 'none' });
    expect(extractPreview(strToU8('{broken'), 'cmir')).toEqual({ kind: 'none' });
    expect(extractPreview(strToU8('{broken'), 'cmflow')).toEqual({ kind: 'none' });
    expect(extractPreview(strToU8('{}'), 'pdf')).toEqual({ kind: 'none' });
  });

  it('runs inline where there is no Worker; an aborted request gives null', async () => {
    const env = strToU8(JSON.stringify({ doc: { content: [{ type: 'tag', content: [{ type: 'text', text: 'T' }] }] } }));
    expect(await extractPreviewOffThread(env, 'cmir')).toEqual({ kind: 'doc', blocks: [{ kind: 'tag', runs: [{ text: 'T' }] }] });
    const ctrl = new AbortController();
    ctrl.abort();
    expect(await extractPreviewOffThread(env, 'cmir', ctrl.signal)).toBeNull();
  });
});

describe('preview worker client', () => {
  class FakeWorker {
    static all: FakeWorker[] = [];
    onmessage: ((e: MessageEvent) => void) | null = null;
    onerror: (() => void) | null = null;
    onmessageerror: (() => void) | null = null;
    posted: Array<{ id: number; job: string; format: string }> = [];
    terminated = false;
    constructor() {
      FakeWorker.all.push(this);
    }
    postMessage(msg: { id: number; job: string; format: string }): void {
      this.posted.push(msg);
    }
    terminate(): void {
      this.terminated = true;
    }
  }

  beforeEach(() => {
    vi.resetModules();
    FakeWorker.all = [];
    vi.stubGlobal('Worker', FakeWorker);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('asks the worker for a preview job and reads its reply; junk replies are none', async () => {
    const m = await import('../../src/editor/home-thumbnail.js');
    const first = m.extractPreviewOffThread(new Uint8Array([1, 2]), 'docx');
    const w = FakeWorker.all[0]!;
    expect(w.posted[0]).toMatchObject({ job: 'preview', format: 'docx' });
    const preview = { kind: 'doc', blocks: [] };
    w.onmessage!({ data: { id: w.posted[0]!.id, preview } } as MessageEvent);
    expect(await first).toEqual(preview);
    const second = m.extractPreviewOffThread(new Uint8Array([3]), 'cmir');
    w.onmessage!({ data: { id: w.posted[1]!.id, preview: { kind: 'evil' } } } as MessageEvent);
    expect(await second).toEqual({ kind: 'none' });
  });

  it('aborting the job the worker is on stops that worker', async () => {
    const m = await import('../../src/editor/home-thumbnail.js');
    const ctrl = new AbortController();
    const p = m.extractPreviewOffThread(new Uint8Array([1]), 'docx', ctrl.signal);
    ctrl.abort();
    expect(await p).toBeNull();
    expect(FakeWorker.all[0]!.terminated).toBe(true);
  });
});

describe('document.xml head', () => {
  // 3 MB of document.xml compresses to a few KB: a stand-in for a zip bomb.
  const big = new Uint8Array(3 * 1024 * 1024).fill(0x20);

  it('inflates only the head, whatever the header claims', () => {
    const zip = zipSync({ 'word/document.xml': big });
    expect(readDocumentXmlHead(zip, 64 * 1024)?.byteLength).toBe(64 * 1024);
    // Headers that understate the size are not consulted.
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    view.setUint32(22, 1, true);
    const cd = zip.length - 22 - (46 + 'word/document.xml'.length);
    view.setUint32(cd + 24, 1, true);
    expect(readDocumentXmlHead(zip, 64 * 1024)?.byteLength).toBe(64 * 1024);
    // A short document comes back whole.
    expect(readDocumentXmlHead(zipSync({ 'word/document.xml': strToU8('<a/>') }), 1024)).toEqual(strToU8('<a/>'));
  });

  it('a huge .docx still previews from its head', () => {
    const head = documentXml(para('Heading1', run('Big file'))).replace('</w:body></w:document>', '');
    const filler = '<w:p><w:r><w:t>filler</w:t></w:r></w:p>'.repeat(Math.ceil((PREVIEW_DOCX_HEAD * 3) / 40));
    const zip = zipSync({ 'word/document.xml': strToU8(head + filler) }, { level: 9 });
    const p = extractPreview(zip, 'docx');
    expect(p.kind).toBe('doc');
    if (p.kind === 'doc') {
      expect(p.blocks[0]).toEqual({ kind: 'pocket', runs: [{ text: 'Big file' }] });
      expect(p.blocks).toHaveLength(PREVIEW_BLOCKS);
    }
  });
});

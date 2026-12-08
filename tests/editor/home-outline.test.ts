/**
 * Home preview outline: pocket / hat / block headings read cheaply from a
 * .docx (document.xml scan) or a .cmir (envelope doc JSON); flows and
 * broken files give none, and nothing throws.
 */

import { describe, it, expect } from 'vitest';
import { gzipSync, strToU8, zipSync } from 'fflate';
import {
  extractOutline,
  extractOutlineOffThread,
  outlineFromDocJson,
  outlineFromDocumentXml,
  OUTLINE_MAX,
} from '../../src/editor/home-outline.js';

const para = (style: string | null, ...runs: string[]): string =>
  `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}${runs
    .map((t) => `<w:r><w:t xml:space="preserve">${t}</w:t></w:r>`)
    .join('')}</w:p>`;

const documentXml = (body: string): string =>
  `<?xml version="1.0"?><w:document xmlns:w="x"><w:body>${body}</w:body></w:document>`;

describe('outlineFromDocumentXml', () => {
  it('keeps Heading1-3 paragraphs in order, joins runs and decodes entities', () => {
    const xml = documentXml(
      para('Heading1', '1AC') +
        para('Heading2', 'Adv 1 ', '&amp; Extinction') +
        para('Heading4', 'A tag is not in the outline') +
        para(null, 'Card text') +
        para('Heading3', 'Uniqueness &#8212; now'),
    );
    expect(outlineFromDocumentXml(xml)).toEqual([
      { level: 1, text: '1AC' },
      { level: 2, text: 'Adv 1 & Extinction' },
      { level: 3, text: 'Uniqueness — now' },
    ]);
  });

  it('skips empty headings and stops at the cap', () => {
    const body = para('Heading1') + Array.from({ length: 60 }, (_, i) => para('Heading3', `B${i}`)).join('');
    const out = outlineFromDocumentXml(documentXml(body));
    expect(out).toHaveLength(OUTLINE_MAX);
    expect(out[0]).toEqual({ level: 3, text: 'B0' });
  });
});

describe('outlineFromDocJson', () => {
  it('reads top-level pocket / hat / block nodes only', () => {
    const doc = {
      type: 'doc',
      content: [
        { type: 'pocket', content: [{ type: 'text', text: 'Neg' }] },
        { type: 'hat', content: [{ type: 'text', text: 'Cap ' }, { type: 'text', text: 'K' }] },
        { type: 'card', content: [{ type: 'tag', content: [{ type: 'text', text: 'tag' }] }] },
        { type: 'block', content: [{ type: 'text', text: '  Link  ' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'body' }] },
      ],
    };
    expect(outlineFromDocJson(doc)).toEqual([
      { level: 1, text: 'Neg' },
      { level: 2, text: 'Cap K' },
      { level: 3, text: 'Link' },
    ]);
    expect(outlineFromDocJson(null)).toEqual([]);
  });
});

describe('extractOutline', () => {
  it('reads a .docx without importing it', () => {
    const bytes = zipSync({
      '[Content_Types].xml': strToU8('<Types/>'),
      'word/document.xml': strToU8(documentXml(para('Heading1', 'Aff') + para('Heading2', 'Plan'))),
    });
    expect(extractOutline(bytes, 'docx')).toEqual([
      { level: 1, text: 'Aff' },
      { level: 2, text: 'Plan' },
    ]);
  });

  it('reads gzipped and plain .cmir envelopes', () => {
    const envelope = JSON.stringify({
      format: 'x',
      formatVersion: 1,
      doc: { type: 'doc', content: [{ type: 'hat', content: [{ type: 'text', text: 'T' }] }] },
    });
    expect(extractOutline(gzipSync(strToU8(envelope)), 'cmir')).toEqual([{ level: 2, text: 'T' }]);
    expect(extractOutline(strToU8(envelope), 'cmir')).toEqual([{ level: 2, text: 'T' }]);
  });

  it('gives null for flows, empty and broken files', () => {
    expect(extractOutline(strToU8('{}'), 'cmflow')).toBeNull();
    expect(extractOutline(new Uint8Array(), 'docx')).toBeNull();
    expect(extractOutline(strToU8('not a zip'), 'docx')).toBeNull();
    expect(extractOutline(strToU8('{oops'), 'cmir')).toBeNull();
  });

  it('runs inline where there is no Worker, and an aborted request gives null', async () => {
    const bytes = strToU8(JSON.stringify({ doc: { content: [{ type: 'pocket', content: [{ type: 'text', text: 'P' }] }] } }));
    expect(await extractOutlineOffThread(bytes, 'cmir')).toEqual([{ level: 1, text: 'P' }]);
    const ctrl = new AbortController();
    ctrl.abort();
    expect(await extractOutlineOffThread(bytes, 'cmir', ctrl.signal)).toBeNull();
  });
});

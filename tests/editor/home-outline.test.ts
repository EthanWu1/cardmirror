/**
 * Home preview outline: pocket / hat / block headings read cheaply from a
 * .docx (document.xml scan) or a .cmir (envelope doc JSON); flows and
 * broken files give none, and nothing throws.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { gzipSync, strToU8, zipSync } from 'fflate';
import {
  extractOutline,
  extractOutlineOffThread,
  gunzipCapped,
  outlineFromDocJson,
  outlineFromDocumentXml,
  readDocumentXml,
  OUTLINE_MAX,
  OUTLINE_MAX_INFLATED,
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
    // A file with no outline to give is a real (cacheable) empty answer.
    expect(await extractOutlineOffThread(strToU8('not a zip'), 'docx')).toEqual([]);
  });
});

describe('decompression caps', () => {
  // 3 MB of zeros compresses to a few KB: a stand-in for a zip bomb, with a
  // cap of 1 MB so the test stays fast.
  const big = new Uint8Array(3 * 1024 * 1024);

  it('stops inflating document.xml once it passes the cap', () => {
    const zip = zipSync({ 'word/document.xml': big });
    expect(zip.byteLength).toBeLessThan(64 * 1024);
    expect(readDocumentXml(zip, 1024 * 1024)).toBeNull();
    expect(readDocumentXml(zip, 4 * 1024 * 1024)?.byteLength).toBe(big.byteLength);
  });

  it('does not trust a header that understates the size', () => {
    const zip = zipSync({ 'word/document.xml': big });
    // Patch the central-directory and local "uncompressed size" fields to 1.
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    view.setUint32(22, 1, true); // local file header
    const cd = zip.length - 22 - (46 + 'word/document.xml'.length);
    view.setUint32(cd + 24, 1, true); // central directory entry
    expect(readDocumentXml(zip, 1024 * 1024)).toBeNull();
  });

  it('stops a gzip stream once it passes the cap', () => {
    const gz = gzipSync(big);
    expect(gunzipCapped(gz, 1024 * 1024)).toBeNull();
    expect(gunzipCapped(gz, 4 * 1024 * 1024)?.byteLength).toBe(big.byteLength);
  });

  it('a crafted .cmir or .docx over the real cap gives no outline', () => {
    const huge = new Uint8Array(OUTLINE_MAX_INFLATED + 1024);
    expect(extractOutline(gzipSync(huge, { level: 9 }), 'cmir')).toBeNull();
    expect(extractOutline(zipSync({ 'word/document.xml': huge }, { level: 9 }), 'docx')).toBeNull();
  });
});

describe('docx scan edge cases', () => {
  it('an out-of-range character reference does not drop the outline', () => {
    const xml = documentXml(para('Heading1', 'Bad &#x110000; ref') + para('Heading2', 'Fine'));
    expect(outlineFromDocumentXml(xml)).toEqual([
      { level: 1, text: 'Bad &#x110000; ref' },
      { level: 2, text: 'Fine' },
    ]);
  });

  it("accepts single-quoted styles and ignores a tracked change's old style", () => {
    const xml = documentXml(
      `<w:p><w:pPr><w:pStyle w:val='Heading1'/></w:pPr><w:r><w:t>Single</w:t></w:r></w:p>` +
        `<w:p><w:pPr><w:pPrChange w:id="1"><w:pPr><w:pStyle w:val="Heading2"/></w:pPr></w:pPrChange></w:pPr><w:r><w:t>Now normal</w:t></w:r></w:p>` +
        para('Heading3', 'Block'),
    );
    expect(outlineFromDocumentXml(xml)).toEqual([
      { level: 1, text: 'Single' },
      { level: 3, text: 'Block' },
    ]);
  });
});

describe('outline worker client', () => {
  class FakeWorker {
    static all: FakeWorker[] = [];
    static failOnStart = false;
    onmessage: ((e: MessageEvent) => void) | null = null;
    onerror: (() => void) | null = null;
    onmessageerror: (() => void) | null = null;
    posted: Array<{ id: number }> = [];
    terminated = false;
    constructor() {
      FakeWorker.all.push(this);
      if (FakeWorker.failOnStart) queueMicrotask(() => this.onerror?.());
    }
    postMessage(msg: { id: number }): void {
      this.posted.push(msg);
    }
    terminate(): void {
      this.terminated = true;
    }
    reply(id: number, outline: unknown): void {
      this.onmessage?.({ data: { id, outline } } as MessageEvent);
    }
  }

  beforeEach(() => {
    vi.resetModules();
    FakeWorker.all = [];
    FakeWorker.failOnStart = false;
    vi.stubGlobal('Worker', FakeWorker);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('aborting the request the worker is on stops that worker; the next gets a fresh one', async () => {
    const m = await import('../../src/editor/home-outline.js');
    const ctrl = new AbortController();
    const first = m.extractOutlineOffThread(new Uint8Array([1, 2, 3]), 'docx', ctrl.signal);
    ctrl.abort();
    expect(await first).toBeNull();
    expect(FakeWorker.all[0]!.terminated).toBe(true);
    const second = m.extractOutlineOffThread(new Uint8Array([4]), 'docx');
    const w = FakeWorker.all[1]!;
    w.reply(w.posted[0]!.id, [{ level: 1, text: 'X' }]);
    expect(await second).toEqual([{ level: 1, text: 'X' }]);
  });

  it('a worker that fails to load is not respawned on every request', async () => {
    FakeWorker.failOnStart = true;
    const m = await import('../../src/editor/home-outline.js');
    expect(await m.extractOutlineOffThread(new Uint8Array([1]), 'docx')).toBeNull();
    expect(await m.extractOutlineOffThread(new Uint8Array([1]), 'docx')).toBeNull();
    expect(FakeWorker.all).toHaveLength(1);
  });
});

/**
 * Evidence index with the REAL parsers: .cmir and .docx files on disk,
 * parsed by the renderer's own DOM-free code (evidence-parse.ts), indexed,
 * and found. When the esbuild bundle of the worker_threads parse worker
 * exists (apps/desktop: `npm run build:service`), the pool is exercised
 * through it too and must produce the same rows as the in-process parse.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { schema, newHeadingId } from '../../src/schema/index.js';
import { serializeNative } from '../../src/native/index.js';
import { toDocx } from '../../src/export/index.js';
import { extractEvidenceFromBytes } from '../../src/editor/evidence-parse.js';
import { makeFileEntry } from '../../src/editor/file-search.js';
import {
  createEvidenceIndexCore,
  SERVICE_EXTRACT_LIMITS,
  type EvidenceIndexCore,
} from '../../apps/desktop/src/evidence-index/core.js';
import { createParsePool } from '../../apps/desktop/src/evidence-index/parse-pool.js';

const WORKER_BUNDLE = path.resolve(__dirname, '../../apps/desktop/dist/evidence-parse-worker.cjs');

const block = (t: string) => schema.nodes['block']!.create({ id: newHeadingId() }, schema.text(t));
const card = (tag: string, cite: string, body: string) =>
  schema.nodes['card']!.createChecked(null, [
    schema.nodes['tag']!.create({ id: newHeadingId() }, schema.text(tag)),
    schema.nodes['cite_paragraph']!.create(null, schema.text(cite)),
    schema.nodes['card_body']!.create(null, schema.text(body)),
  ]);

let tmp: string;
let root: string;
let core: EvidenceIndexCore | null;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-evparse-'));
  root = path.join(tmp, 'root');
  fs.mkdirSync(path.join(root, 'Neg'), { recursive: true });
  core = null;
});

afterEach(async () => {
  await core?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function writeFixtures(): Promise<Array<{ path: string; relPath: string; mtimeMs: number; size: number }>> {
  const cmirDoc = schema.nodes['doc']!.create(null, [
    block('Warming DA'),
    card('Warming causes extinction', 'Smith 2019', 'The evidence says warming kills everyone.'),
    card('Adaptation fails', 'Jones 2021', 'Adaptation cannot keep pace with change.'),
  ]);
  const docxDoc = schema.nodes['doc']!.create(null, [
    block('Hegemony'),
    card('Hegemony solves war', 'Brooks 2016', 'Primacy deters great power war.'),
  ]);
  const files = [
    { rel: 'Neg/Warming.cmir', bytes: serializeNative(cmirDoc) },
    { rel: 'Neg/Heg.docx', bytes: await toDocx(docxDoc) },
  ];
  return files.map((f) => {
    const p = path.join(root, ...f.rel.split('/'));
    fs.writeFileSync(p, f.bytes);
    const st = fs.statSync(p);
    return { path: p, relPath: f.rel, mtimeMs: st.mtimeMs, size: st.size };
  });
}

describe('evidence index with real parsers', () => {
  it('indexes .cmir and .docx files and finds tags, cites and bodies', async () => {
    const entries = await writeFixtures();
    core = createEvidenceIndexCore({
      dataDir: tmp,
      parse: (job) => extractEvidenceFromBytes(job.bytes, job.format, job.entry, job.limits),
      flushDelayMs: 0,
      retireDelayMs: 0,
    });
    await core.sync(entries);
    await core.idle();
    const status = core.status();
    expect(status.files).toBe(2);
    let qid = 0;
    const q = (query: string) => core!.query('t', { qid: ++qid, query, limit: 50 });

    const warming = await q('warming kills');
    expect(warming.hits[0]!.kind).toBe('body');
    expect(warming.hits[0]!.fileName).toBe('Warming');
    expect(warming.hits[0]!.anchor.quote).toContain('warming kills');

    const cite = await q('smith 2019');
    expect(cite.hits[0]!.kind).toBe('cite');
    expect(cite.hits[0]!.label).toBe('Warming causes extinction');

    const inDocx = await q('brooks 2016');
    expect(inDocx.total).toBeGreaterThan(0);
    expect(inDocx.hits[0]!.filePath.endsWith('Heg.docx')).toBe(true);

    const tag = await q('hegemony solves');
    expect(tag.hits[0]!.kind).toBe('tag');
    expect(tag.hits[0]!.tier).toBe(1); // prefix of the tag text
  });

  it.skipIf(!fs.existsSync(WORKER_BUNDLE))('the worker_threads pool parses like the in-process path', async () => {
    const entries = await writeFixtures();
    const pool = createParsePool(WORKER_BUNDLE, 2);
    try {
      for (const e of entries) {
        const bytes = fs.readFileSync(e.path);
        const job = {
          entry: makeFileEntry(e.path, e.relPath, e.mtimeMs),
          bytes,
          format: e.path.endsWith('.docx') ? ('docx' as const) : ('cmir' as const),
          limits: SERVICE_EXTRACT_LIMITS,
        };
        const viaPool = await pool.parse(job);
        const inProcess = await extractEvidenceFromBytes(job.bytes, job.format, job.entry, job.limits);
        expect(viaPool.map((r) => [r.kind, r.text, r.from, r.to])).toEqual(
          inProcess.map((r) => [r.kind, r.text, r.from, r.to]),
        );
        expect(viaPool.length).toBeGreaterThan(2);
      }
      // A file that is not a document fails its job, not the pool.
      await expect(
        pool.parse({
          entry: makeFileEntry(path.join(root, 'bad.cmir'), 'bad.cmir', 1),
          bytes: new Uint8Array([1, 2, 3]),
          format: 'cmir',
          limits: {},
        }),
      ).rejects.toThrow();
      const again = await pool.parse({
        entry: makeFileEntry(entries[0]!.path, entries[0]!.relPath, entries[0]!.mtimeMs),
        bytes: fs.readFileSync(entries[0]!.path),
        format: 'cmir',
        limits: {},
      });
      expect(again.length).toBeGreaterThan(0);
    } finally {
      await pool.close();
    }
  });
});

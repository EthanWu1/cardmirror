/**
 * Evidence index service `headings` request (Flow's From your files):
 * heading / tag / analytic rows only, a match through the file name does
 * not count, a tag carries its block heading, its own qid line, and the
 * ranker on top of it finds the right blocks in the synthetic corpus.
 * Real temp dirs, fake parser, invented rows only.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createEvidenceIndexCore, type EvidenceIndexCore } from '../../apps/desktop/src/evidence-index/core.js';
import type { EvidenceSearchRow } from '../../src/editor/file-search.js';
import { planFileQuery, rankFileAnswers } from '../../src/editor/flow/flow-arg-files.js';
import { FILE_CASES, FIXTURE_FILES } from '../editor/_arg-files-fixture.js';
import { writeCorpus, type FixtureFile } from './_evidence-fixture.js';

let tmp: string;
let core: EvidenceIndexCore | null = null;
const rowsByPath = new Map<string, EvidenceSearchRow[]>();

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-evhead-'));
  rowsByPath.clear();
});

afterEach(async () => {
  await core?.close();
  core = null;
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** The synthetic answer-block corpus as index rows, plus a body row per
 *  tag (bodies must never come back from `headings`). */
function corpus(): FixtureFile[] {
  const root = path.join(tmp, 'root');
  return FIXTURE_FILES.map((f) => {
    const abs = path.join(root, `${f.fileName}.docx`);
    const rows: EvidenceSearchRow[] = [];
    let label = '';
    let pos = 1;
    for (const r of f.rows) {
      label = r.text;
      const push = (kind: EvidenceSearchRow['kind'], text: string): void => {
        rows.push({
          kind,
          filePath: abs,
          fileName: f.fileName,
          relPath: `${f.fileName}.docx`,
          mtimeMs: 0,
          label,
          text,
          snippet: '',
          anchor: { quote: text.slice(0, 40), prefix: '', suffix: '', approxPos: pos },
          from: pos,
          to: pos + text.length,
        });
        pos += text.length + 2;
      };
      push(r.kind, r.text);
      if (r.kind === 'tag') push('body', `Body text that repeats the tag words: ${r.text}. More prose follows.`);
    }
    return { entry: { path: abs, relPath: `${f.fileName}.docx`, mtimeMs: 0, size: 1 }, rows };
  });
}

async function makeCore(files: FixtureFile[]): Promise<EvidenceIndexCore> {
  writeCorpus(files);
  for (const f of files) rowsByPath.set(f.entry.path, f.rows);
  core = createEvidenceIndexCore({
    dataDir: tmp,
    parse: async (job) => (rowsByPath.get(job.entry.path) ?? []).map((r) => ({ ...r, mtimeMs: job.entry.mtimeMs })),
    concurrency: 2,
    flushDelayMs: 0,
    retireDelayMs: 0,
  });
  await core.sync(files.map((f) => f.entry));
  await core.idle();
  return core;
}

describe('evidence index headings', () => {
  it('returns heading, tag and analytic rows only, with the tag block heading', async () => {
    const c = await makeCore(corpus());
    const res = await c.headings('s1', { qid: 1, queries: ['condo'], limit: 40 });
    expect(res.cancelled).toBe(false);
    expect(res.rows).toBeGreaterThan(0);
    expect(res.hits.length).toBeGreaterThan(3);
    for (const h of res.hits) expect(['pocket', 'hat', 'block', 'tag', 'analytic']).toContain(h.kind);
    expect(res.hits.map((h) => h.text)).toContain('AT: Condo Bad');
    const card = res.hits.find((h) => h.text.startsWith('Condo good - the 2AC'))!;
    expect(card.parent).toBe('Condo Good - 2NC');
    expect(res.hits.find((h) => h.text === 'AT: Condo Bad')!.parent).toBeUndefined();
  });

  it('a match through the file name alone does not count', async () => {
    const c = await makeCore(corpus());
    // "Theory" is in the file name "Aff Theory" and "Theory Master", and in one heading.
    const res = await c.headings('s1', { qid: 1, queries: ['theory'], limit: 40 });
    expect(res.hits.map((h) => h.text).sort()).toEqual(['Aff Theory', 'Theory']);
  });

  it('a newer headings request cancels an older one, but never a search query', async () => {
    const c = await makeCore(corpus());
    const search = c.query('s1', { qid: 5, query: 'condo', limit: 10 });
    const older = c.headings('s1', { qid: 1, queries: ['condo'], limit: 10 });
    const newer = c.headings('s1', { qid: 2, queries: ['perm'], limit: 10 });
    const [s, o, n] = await Promise.all([search, older, newer]);
    expect(s.cancelled).toBe(false);
    expect(s.hits.length).toBeGreaterThan(0);
    expect(o.cancelled).toBe(true);
    expect(n.cancelled).toBe(false);
    // A stale qid is refused.
    expect((await c.headings('s1', { qid: 2, queries: ['perm'], limit: 10 })).cancelled).toBe(true);
    // Another window (session) has its own line.
    expect((await c.headings('s2', { qid: 1, queries: ['perm'], limit: 10 })).cancelled).toBe(false);
  });

  it('an empty index answers at once with rows 0', async () => {
    const c = await makeCore([]);
    const res = await c.headings('s1', { qid: 1, queries: ['condo'], limit: 10 });
    expect(res).toMatchObject({ cancelled: false, rows: 0, hits: [] });
  });

  it('end to end: the right blocks come first, distractors never show', async () => {
    const c = await makeCore(corpus());
    let qid = 0;
    for (const fc of FILE_CASES) {
      const plan = planFileQuery({ pattern: fc.pattern, text: fc.text, side: fc.side, sheetName: fc.sheet });
      const hits = plan ? (await c.headings('flow', { qid: ++qid, queries: plan.queries, limit: 20 })).hits : [];
      const got = plan ? rankFileAnswers(plan, hits).map((a) => a.text) : [];
      for (const bad of fc.excluded) expect(got, `${fc.name}: ${bad}`).not.toContain(bad);
      if (fc.relevant.length) expect(fc.relevant, fc.name).toContain(got[0]);
      else expect(got, fc.name).toEqual([]);
    }
  });
});

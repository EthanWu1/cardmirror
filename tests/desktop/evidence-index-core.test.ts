/**
 * Evidence index service core (B1/B2): golden tier parity with the
 * renderer's searchEvidenceRows, segment round-trip, crash-safe manifest,
 * incremental edit/delete, saved-file priority, compaction, IndexedDB
 * import, and query cancellation ordering. Runs against real temp dirs
 * with a fake parser (rows come from the fixture, not the file bytes).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import {
  createEvidenceIndexCore,
  type EvidenceIndexCore,
  type EvidenceIndexCoreOptions,
} from '../../apps/desktop/src/evidence-index/core.js';
import {
  SegmentBuilder,
  loadSegment,
  readRecord,
  fileMeta,
} from '../../apps/desktop/src/evidence-index/segment.js';
import { runQuery, pageRefs, preparePage } from '../../apps/desktop/src/evidence-index/query.js';
import type { Segment } from '../../apps/desktop/src/evidence-index/segment.js';
import type { SemanticHook } from '../../apps/desktop/src/evidence-index/semantic/engine.js';
import type { SemHit } from '../../apps/desktop/src/evidence-index/semantic/hybrid.js';
import type { SemanticStatus } from '../../src/editor/evidence-index-protocol.js';
import {
  evidenceRowTier,
  searchEvidenceRows,
  type EvidenceSearchRow,
} from '../../src/editor/file-search.js';
import { tokenizeQuery } from '../../src/editor/evidence-tier.js';
import { rowMatchesTokens } from '../../apps/desktop/src/evidence-index/query.js';
import { makeCorpus, writeCorpus, type FixtureFile } from './_evidence-fixture.js';

let tmp: string;
let root: string;
let cores: EvidenceIndexCore[];
let rowsByPath: Map<string, EvidenceSearchRow[]>;
let parseLog: string[];

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-evidx-'));
  root = path.join(tmp, 'root');
  cores = [];
  rowsByPath = new Map();
  parseLog = [];
});

afterEach(async () => {
  for (const c of cores) await c.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function makeCore(over: Partial<EvidenceIndexCoreOptions> = {}): EvidenceIndexCore {
  const core = createEvidenceIndexCore({
    dataDir: tmp,
    parse: async (job) => {
      parseLog.push(job.entry.path);
      const rows = rowsByPath.get(job.entry.path);
      if (!rows) throw new Error('no fixture rows');
      return rows.map((r) => ({ ...r, mtimeMs: job.entry.mtimeMs }));
    },
    concurrency: 2,
    flushDelayMs: 0,
    retireDelayMs: 0,
    ...over,
  });
  cores.push(core);
  return core;
}

function load(files: FixtureFile[]): void {
  writeCorpus(files);
  for (const f of files) rowsByPath.set(f.entry.path, f.rows);
}

const key = (filePath: string, from: number): string => `${filePath}#${from}`;

let qidCounter = 0;
async function allHits(core: EvidenceIndexCore, q: string, session = 's') {
  const res = await core.query(session, { qid: ++qidCounter, query: q, limit: 1_000_000 });
  expect(res.cancelled).toBe(false);
  return res;
}

function expectedTiers(rows: EvidenceSearchRow[], q: string): Map<string, number> {
  const tokens = tokenizeQuery(q);
  const qq = tokens.join(' ');
  const out = new Map<string, number>();
  for (const row of rows) {
    const fresh = { ...row };
    delete fresh.searchText;
    const tier = evidenceRowTier(fresh, tokens, qq, tokens[0] ?? '');
    if (tier !== null) out.set(key(row.filePath, row.from), tier);
  }
  return out;
}

const PARITY_QUERIES = [
  'climate',
  'climate change',
  'change climate',
  'clim',
  'lima', // infix
  'war', // word and infix of software/warming/warrant
  'arm', // infix only
  'u.s.',
  '(2019)',
  'it’s',
  '“unprecedented”',
  'unprecedented',
  'hegemony decline',
  'CLIMATE   Change',
  'nuclear war escalation',
  'warming da', // folder-only token (Neg/Warming DA)
  'counterplans cp',
  'backfiles',
  'file 3', // file name
  'econ',
  'the of',
  'zzzz-not-there',
  'k-turn solves',
  'a',
  'al.',
];

describe('golden parity with searchEvidenceRows', () => {
  it('matches the same rows at the same tiers for every query', async () => {
    const files = makeCorpus(root, 24, 60);
    load(files);
    const core = makeCore();
    await core.sync(files.map((f) => f.entry));
    await core.idle();
    const allRows = files.flatMap((f) => f.rows);
    for (const q of PARITY_QUERIES) {
      const res = await allHits(core, q);
      const got = new Map(res.hits.map((h) => [key(h.filePath, h.from), h.tier]));
      const want = expectedTiers(allRows, q);
      expect(res.total, q).toBe(want.size);
      expect(got, q).toEqual(want);
      // Tiers come out best first.
      for (let i = 1; i < res.hits.length; i++) {
        expect(res.hits[i]!.tier).toBeGreaterThanOrEqual(res.hits[i - 1]!.tier);
      }
      // Same row set as the renderer path itself.
      const legacy = searchEvidenceRows(allRows.map((r) => ({ ...r, searchText: undefined })), q);
      expect(new Set(legacy.map((r) => key(r.filePath, r.from))), q).toEqual(new Set(got.keys()));
    }
  });

  it('returns display rows: snippet, anchor, trimmed text', async () => {
    const files = makeCorpus(root, 3, 20);
    load(files);
    const core = makeCore();
    await core.sync(files.map((f) => f.entry));
    await core.idle();
    const res = await allHits(core, 'climate');
    const hit = res.hits[0]!;
    const src = files.flatMap((f) => f.rows).find((r) => r.filePath === hit.filePath && r.from === hit.from)!;
    expect(hit.anchor).toEqual(src.anchor);
    expect(hit.kind).toBe(src.kind);
    expect(hit.fileName).toBe(src.fileName);
    expect(hit.relPath).toBe(src.relPath);
    expect(hit.snippet.toLowerCase()).toContain('climate');
    expect(hit.text.length).toBeLessThanOrEqual(400);
  });

  it('pages through a result in order without repeats', async () => {
    const files = makeCorpus(root, 10, 80);
    load(files);
    const core = makeCore();
    await core.sync(files.map((f) => f.entry));
    await core.idle();
    const first = await core.query('p', { qid: 1, query: 'the', limit: 50 });
    const keys = first.hits.map((h) => key(h.filePath, h.from));
    for (let off = 50; off < Math.min(first.total, 400); off += 50) {
      const next = await core.page('p', { qid: 1, offset: off, limit: 50 });
      expect(next.cancelled).toBe(false);
      keys.push(...next.hits.map((h) => key(h.filePath, h.from)));
    }
    expect(new Set(keys).size).toBe(keys.length);
    const full = await core.query('p2', { qid: 1, query: 'the', limit: 400 });
    expect(full.hits.map((h) => key(h.filePath, h.from))).toEqual(keys.slice(0, 400));
  });
});

describe('lazy phrase resolution', () => {
  it('a first page answered early equals the head of the fully ranked list', async () => {
    const files = makeCorpus(root, 30, 120, 3, 60);
    load(files);
    const core = makeCore();
    await core.sync(files.map((f) => f.entry));
    await core.idle();
    for (const q of ['the a', 'a the', 'of the', 'climate change', 'the i', 'war es']) {
      const partial = await core.query('lazy', { qid: ++qidCounter, query: q, limit: 50 });
      const second = await core.page('lazy', { qid: qidCounter, offset: 50, limit: 50 });
      const full = await allHits(core, q, 'full');
      const k = (h: { filePath: string; from: number; tier: number }): string => `${key(h.filePath, h.from)}@${h.tier}`;
      expect(partial.total, q).toBe(full.total);
      expect([...partial.hits, ...second.hits].map(k), q).toEqual(full.hits.slice(0, 100).map(k));
    }
  });
});

describe('segments', () => {
  it('round-trip through disk with identical query results and records', async () => {
    const files = makeCorpus(root, 6, 40);
    const dir = path.join(tmp, 'segs');
    fs.mkdirSync(dir, { recursive: true });
    const b = new SegmentBuilder();
    for (const f of files) b.addFile(fileMeta(f.entry), f.rows);
    const built = await b.write(dir, 7);
    const loaded = loadSegment(dir, 7);
    expect(loaded.rowCount).toBe(built.rowCount);
    expect(loaded.files.map((f) => f.path)).toEqual(built.files.map((f) => f.path));
    expect(loaded.lowerBlob).toBe(built.lowerBlob);
    expect(loaded.termBlob).toBe(built.termBlob);
    expect([...loaded.postRows]).toEqual([...built.postRows]);
    expect([...loaded.recOff]).toEqual([...built.recOff]);
    const ctl = { aborted: () => false, yieldNow: async () => {} };
    for (const q of ['climate change', 'war', 'u.s.', 'file 2']) {
      const a = await runQuery([built], q, ctl);
      const c = await runQuery([loaded], q, ctl);
      const ka = pageRefs(a!, 0, 10_000).map((r) => `${r.row}:${r.tier}`);
      const kc = pageRefs(c!, 0, 10_000).map((r) => `${r.row}:${r.tier}`);
      expect(kc).toEqual(ka);
    }
    const rows = files.flatMap((f) => f.rows);
    for (const r of [0, 17, rows.length - 1]) {
      const rec = readRecord(loaded, r);
      expect(rec.text).toBe(rows[r]!.text);
      expect(rec.label).toBe(rows[r]!.label);
      expect(rec.anchor).toEqual(rows[r]!.anchor);
    }
  });

  it('refuses a truncated segment', async () => {
    const dir = path.join(tmp, 'segs');
    fs.mkdirSync(dir, { recursive: true });
    const b = new SegmentBuilder();
    const files = makeCorpus(root, 1, 10);
    b.addFile(fileMeta(files[0]!.entry), files[0]!.rows);
    await b.write(dir, 1);
    const p = path.join(dir, 'seg-1.idx');
    const buf = fs.readFileSync(p);
    fs.writeFileSync(p, buf.subarray(0, buf.length - 20));
    expect(() => loadSegment(dir, 1)).toThrow();
  });
});

describe('persistence and crash safety', () => {
  it('reopens from disk without re-parsing, and ignores orphans and temps', async () => {
    const files = makeCorpus(root, 8, 30);
    load(files);
    const core = makeCore();
    await core.sync(files.map((f) => f.entry));
    await core.idle();
    const before = await allHits(core, 'climate change');
    await core.close();

    const idx = path.join(tmp, 'evidence-index', 'v1');
    // A crash mid-flush: a segment written but never named by the
    // manifest, a half-written manifest temp, a stray record file.
    fs.writeFileSync(path.join(idx, 'seg-999.idx'), 'garbage');
    fs.writeFileSync(path.join(idx, 'seg-999.rec'), 'garbage');
    fs.writeFileSync(path.join(idx, 'manifest.json.123.456.tmp'), '{"v":1,"segm');

    parseLog = [];
    const again = makeCore();
    await again.ready;
    await again.sync(files.map((f) => f.entry));
    await again.idle();
    expect(parseLog).toEqual([]);
    const after = await allHits(again, 'climate change');
    expect(after.hits.map((h) => key(h.filePath, h.from))).toEqual(
      before.hits.map((h) => key(h.filePath, h.from)),
    );
    expect(fs.existsSync(path.join(idx, 'seg-999.idx'))).toBe(false);
    expect(fs.existsSync(path.join(idx, 'manifest.json.123.456.tmp'))).toBe(false);
  });

  it('drops an unreadable segment and re-parses its files', async () => {
    const files = makeCorpus(root, 4, 20);
    load(files);
    const core = makeCore();
    await core.sync(files.map((f) => f.entry));
    await core.idle();
    await core.close();
    const idx = path.join(tmp, 'evidence-index', 'v1');
    const seg = fs.readdirSync(idx).find((n) => n.endsWith('.idx'))!;
    fs.writeFileSync(path.join(idx, seg), 'corrupt');
    parseLog = [];
    const again = makeCore();
    await again.sync(files.map((f) => f.entry));
    await again.idle();
    expect(parseLog.length).toBeGreaterThan(0);
    const want = expectedTiers(files.flatMap((f) => f.rows), 'warming');
    expect((await allHits(again, 'warming')).total).toBe(want.size);
  });

  it('survives an unreadable manifest by starting empty', async () => {
    const files = makeCorpus(root, 3, 10);
    load(files);
    const core = makeCore();
    await core.sync(files.map((f) => f.entry));
    await core.idle();
    await core.close();
    fs.writeFileSync(path.join(tmp, 'evidence-index', 'v1', 'manifest.json'), '{not json');
    const again = makeCore();
    await again.ready;
    expect(again.status().files).toBe(0);
    await again.sync(files.map((f) => f.entry));
    await again.idle();
    expect(again.status().files).toBe(3);
  });
});

describe('incremental updates', () => {
  it('re-indexes an edited file and drops a deleted one', async () => {
    const files = makeCorpus(root, 5, 20);
    load(files);
    const core = makeCore();
    await core.sync(files.map((f) => f.entry));
    await core.idle();

    // Edit file 0: new content, new mtime.
    const edited = files[0]!;
    edited.rows = edited.rows.map((r, i) => ({ ...r, text: i === 0 ? 'zebra crossing evidence' : r.text }));
    rowsByPath.set(edited.entry.path, edited.rows);
    const t = new Date(edited.entry.mtimeMs + 60_000);
    fs.utimesSync(edited.entry.path, t, t);
    edited.entry.mtimeMs = fs.statSync(edited.entry.path).mtimeMs;
    // Delete file 1.
    const deleted = files[1]!;
    fs.rmSync(deleted.entry.path);
    const remaining = files.filter((f) => f !== deleted);

    parseLog = [];
    const res = await core.sync(remaining.map((f) => f.entry));
    expect(res.removed).toBe(1);
    expect(res.queued).toBe(1);
    await core.idle();
    expect(parseLog).toEqual([edited.entry.path]);
    const zebra = await allHits(core, 'zebra');
    expect(zebra.total).toBe(1);
    expect(zebra.hits[0]!.mtimeMs).toBe(edited.entry.mtimeMs);
    const fromDeleted = (await allHits(core, 'the')).hits.filter((h) => h.filePath === deleted.entry.path);
    expect(fromDeleted).toEqual([]);
    // The tombstones persist.
    await core.close();
    const again = makeCore();
    await again.ready;
    expect((await allHits(again, 'zebra')).total).toBe(1);
    expect((await allHits(again, 'the')).hits.some((h) => h.filePath === deleted.entry.path)).toBe(false);
  });

  it('keeps rows from a folder that cannot be read, and drops them once it is back without them', async () => {
    const files = makeCorpus(root, 6, 10);
    load(files);
    const core = makeCore();
    await core.sync(files.map((f) => f.entry));
    await core.idle();
    const dir = path.dirname(files[0]!.entry.path);
    const inDir = files.filter((f) => path.dirname(f.entry.path) === dir);
    const elsewhere = files.filter((f) => path.dirname(f.entry.path) !== dir);
    const countIn = async (): Promise<number> =>
      (await allHits(core, 'the')).hits.filter((h) => path.dirname(h.filePath) === dir).length;
    const before = await countIn();
    expect(before).toBeGreaterThan(0);

    // The folder goes offline (unplugged drive, cloud folder): the listing
    // no longer has its files, and they can't be read.
    const parked = `${dir}-offline`;
    fs.renameSync(dir, parked);
    parseLog = [];
    const offline = await core.sync(elsewhere.map((f) => f.entry));
    expect(offline.removed).toBe(0);
    expect(offline.queued).toBe(0);
    await core.idle();
    expect(parseLog).toEqual([]);
    expect(await countIn()).toBe(before);

    // Back, but those files were deleted meanwhile: now they really go.
    fs.renameSync(parked, dir);
    for (const f of inDir) fs.rmSync(f.entry.path);
    const back = await core.sync(elsewhere.map((f) => f.entry));
    expect(back.removed).toBe(inDir.length);
    expect(await countIn()).toBe(0);
  });

  it('indexes a saved file ahead of the rest of the queue', async () => {
    const files = makeCorpus(root, 30, 5);
    load(files);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const core = makeCore({
      concurrency: 1,
      parse: async (job) => {
        parseLog.push(job.entry.path);
        if (parseLog.length === 1) await gate;
        return rowsByPath.get(job.entry.path)!;
      },
    });
    await core.sync(files.map((f) => f.entry));
    const saved = files[25]!;
    const t = new Date(saved.entry.mtimeMs + 5000);
    fs.utimesSync(saved.entry.path, t, t);
    await core.notifySaved([saved.entry.path]);
    release();
    await core.idle();
    expect(parseLog[1]).toBe(saved.entry.path);
  });

  it('compacts small segments without changing results, and drops tombstoned rows', async () => {
    const files = makeCorpus(root, 12, 15);
    load(files);
    const core = makeCore({ concurrency: 1, flushRows: 1, compaction: { smallRows: 10_000, maxSmall: 3 } });
    await core.sync(files.map((f) => f.entry));
    await core.idle();
    expect(core.status().segments).toBeLessThan(12);
    const want = expectedTiers(files.flatMap((f) => f.rows), 'climate change');
    const got = await allHits(core, 'climate change');
    expect(new Map(got.hits.map((h) => [key(h.filePath, h.from), h.tier]))).toEqual(want);
    // Delete most files: mostly-dead segments are rewritten or dropped.
    await core.sync(files.slice(0, 2).map((f) => f.entry));
    await core.idle();
    const idx = path.join(tmp, 'evidence-index', 'v1');
    const manifest = JSON.parse(fs.readFileSync(path.join(idx, 'manifest.json'), 'utf8')) as {
      segments: Array<{ id: number; dead: number[] }>;
    };
    const onDisk = fs.readdirSync(idx).filter((n) => n.endsWith('.idx')).length;
    expect(onDisk).toBe(manifest.segments.length);
    expect(core.status().files).toBe(2);
    const left = await allHits(core, 'the');
    expect(new Set(left.hits.map((h) => h.filePath))).toEqual(new Set(files.slice(0, 2).map((f) => f.entry.path)));
  });
});

describe('ingestion edge cases (review findings)', () => {
  it('takes an older file copied over a newer one, and stops re-parsing it', async () => {
    const files = makeCorpus(root, 2, 5);
    load(files);
    const core = makeCore();
    await core.sync(files.map((f) => f.entry));
    await core.idle();
    const f = files[0]!;
    rowsByPath.set(f.entry.path, f.rows.map((r, i) => ({ ...r, text: i === 0 ? 'quokka older copy' : r.text })));
    const older = new Date(f.entry.mtimeMs - 3_600_000);
    fs.utimesSync(f.entry.path, older, older);
    f.entry.mtimeMs = fs.statSync(f.entry.path).mtimeMs;
    await core.sync(files.map((x) => x.entry));
    await core.idle();
    expect((await allHits(core, 'quokka')).total).toBe(1);
    parseLog = [];
    await core.sync(files.map((x) => x.entry));
    await core.idle();
    expect(parseLog).toEqual([]);
  });

  it('never parses one path twice at once, and the newest save wins', async () => {
    const files = makeCorpus(root, 1, 5);
    load(files);
    const f = files[0]!;
    let running = 0;
    let maxRunning = 0;
    let release!: () => void;
    let gate: Promise<void> | null = new Promise<void>((r) => (release = r));
    const core = makeCore({
      concurrency: 3,
      parse: async (job) => {
        running++;
        maxRunning = Math.max(maxRunning, running);
        const g = gate;
        gate = null;
        if (g) await g;
        running--;
        const marker = `ver${Math.round(job.entry.mtimeMs)}`;
        return f.rows.map((r, i) => ({ ...r, text: i === 0 ? marker : r.text }));
      },
    });
    await core.sync([f.entry]);
    await new Promise((r) => setTimeout(r, 20)); // first parse is now blocked
    for (const delta of [10_000, 20_000]) {
      const t = new Date(f.entry.mtimeMs + delta);
      fs.utimesSync(f.entry.path, t, t);
      await core.notifySaved([f.entry.path]);
    }
    release();
    await core.idle();
    expect(maxRunning).toBe(1);
    const newest = Math.round(fs.statSync(f.entry.path).mtimeMs);
    expect((await allHits(core, `ver${newest}`)).total).toBe(1);
  });

  it('re-parses imported files even when the sync follows the import at once', async () => {
    const files = makeCorpus(root, 3, 12);
    load(files);
    const core = makeCore({ flushDelayMs: 1000 });
    await core.ready;
    await core.importEntries(files.map((f) => ({ path: f.entry.path, mtimeMs: f.entry.mtimeMs, rows: f.rows.slice(0, 2) })));
    await core.importDone();
    await core.sync(files.map((f) => f.entry));
    await core.idle();
    expect(new Set(parseLog)).toEqual(new Set(files.map((f) => f.entry.path)));
    expect((await allHits(core, 'the')).total).toBe(expectedTiers(files.flatMap((f) => f.rows), 'the').size);
  });
});

describe('IndexedDB import', () => {
  it('serves imported rows at once, then re-parses them for full coverage', async () => {
    const files = makeCorpus(root, 4, 20);
    load(files);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const core = makeCore({
      parse: async (job) => {
        await gate;
        parseLog.push(job.entry.path);
        return rowsByPath.get(job.entry.path)!;
      },
    });
    await core.ready;
    // Old cache: only the first 5 rows of each file (budgeted).
    const res = await core.importEntries(
      files.map((f) => ({ path: f.entry.path, mtimeMs: f.entry.mtimeMs, rows: f.rows.slice(0, 5) })),
    );
    expect(res.accepted).toBe(4);
    await core.importDone();
    expect(core.status().importedIdb).toBe(true);
    await new Promise((r) => setTimeout(r, 250));
    const partial = expectedTiers(files.flatMap((f) => f.rows.slice(0, 5)), 'the');
    expect((await allHits(core, 'the')).total).toBe(partial.size);
    await core.sync(files.map((f) => f.entry));
    release();
    await core.idle();
    expect(parseLog.length).toBe(4);
    const full = expectedTiers(files.flatMap((f) => f.rows), 'the');
    expect((await allHits(core, 'the')).total).toBe(full.size);
  });

  it('skips imported entries whose version is stale', async () => {
    const files = makeCorpus(root, 2, 5);
    load(files);
    const core = makeCore();
    await core.sync(files.map((f) => f.entry));
    await core.idle();
    const res = await core.importEntries([
      { path: files[0]!.entry.path, mtimeMs: files[0]!.entry.mtimeMs - 1, rows: files[0]!.rows },
      { path: path.join(root, 'gone.cmir'), mtimeMs: 5, rows: files[0]!.rows },
    ]);
    expect(res.accepted).toBe(0);
  });
});

describe('cancellation ordering', () => {
  it('a newer qid cancels older queries on the same session only', async () => {
    const files = makeCorpus(root, 20, 200);
    load(files);
    const core = makeCore();
    await core.sync(files.map((f) => f.entry));
    await core.idle();
    const p1 = core.query('a', { qid: 1, query: 'the', limit: 50 });
    const p2 = core.query('a', { qid: 2, query: 'the c', limit: 50 });
    const p3 = core.query('a', { qid: 3, query: 'the cl', limit: 50 });
    const other = core.query('b', { qid: 1, query: 'the', limit: 50 });
    const [r1, r2, r3, rb] = await Promise.all([p1, p2, p3, other]);
    expect(r1.cancelled).toBe(true);
    expect(r2.cancelled).toBe(true);
    expect(r3.cancelled).toBe(false);
    expect(r3.qid).toBe(3);
    expect(rb.cancelled).toBe(false);
    // A late, older qid is refused outright.
    expect((await core.query('a', { qid: 2, query: 'x', limit: 5 })).cancelled).toBe(true);
    // Paging an older result is refused; the current one pages.
    expect((await core.page('a', { qid: 1, offset: 50, limit: 50 })).cancelled).toBe(true);
    expect((await core.page('a', { qid: 3, offset: 0, limit: 5 })).cancelled).toBe(false);
    // Explicit cancel drops the cached result.
    core.cancel('a', 3);
    expect((await core.page('a', { qid: 3, offset: 0, limit: 5 })).cancelled).toBe(true);
  });
});

describe('cooperative first page (preparePage)', () => {
  it('leaves pageRefs the same answer as a fresh synchronous run, also after being cut short', async () => {
    // Big enough that 'the a' leaves more pending phrase rows than the
    // best-first pass may pop (so the full classification runs too).
    const files = makeCorpus(root, 60, 200, 5, 60);
    load(files);
    const core = makeCore();
    await core.sync(files.map((f) => f.entry));
    await core.idle();
    await core.close();
    const dir = path.join(tmp, 'evidence-index', 'v1');
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as { segments: Array<{ id: number }> };
    const segs = manifest.segments.map((s) => loadSegment(dir, s.id));
    const ctl = { aborted: () => false, yieldNow: async () => {} };
    const k = (r: { seg: { id: number }; row: number; tier: number }): string => `${r.seg.id}:${r.row}@${r.tier}`;
    let sawPending = false;
    for (const q of ['the a', 'a the', 'of the', 'the i', 'war es', 'climate change']) {
      for (const [offset, limit] of [[0, 50], [0, 5000], [50, 50]] as const) {
        const fresh = await runQuery(segs, q, ctl);
        const expected = pageRefs(fresh!, offset, limit).map(k);
        const prepared = await runQuery(segs, q, ctl);
        if (prepared!.pending) sawPending = true;
        expect(await preparePage(prepared!, offset, limit, ctl)).toBe(true);
        expect(prepared!.pending === null || prepared!.pending.done || prepared!.pending.heap !== null).toBe(true);
        expect(pageRefs(prepared!, offset, limit).map(k), `${q} ${offset}+${limit}`).toEqual(expected);
        // Cut short at points spread over the whole run (heap build, best-
        // first pops, the full classification): the result stays usable
        // and right.
        let total = 0;
        await preparePage((await runQuery(segs, q, ctl))!, offset, limit, { aborted: () => (total++, false), yieldNow: async () => {} });
        for (const cutAfter of new Set([1, Math.ceil(total * 0.3), Math.ceil(total * 0.6), Math.max(1, total - 2)])) {
          const cut = await runQuery(segs, q, ctl);
          let checks = 0;
          await preparePage(cut!, offset, limit, { aborted: () => ++checks > cutAfter, yieldNow: async () => {} });
          expect(pageRefs(cut!, offset, limit).map(k), `${q} cut ${cutAfter}`).toEqual(expected);
          expect(pageRefs(cut!, 0, 100_000).map(k)).toEqual(pageRefs((await runQuery(segs, q, ctl))!, 0, 100_000).map(k));
        }
      }
    }
    expect(sawPending).toBe(true);
  });
});

/** A Meaning-search hook whose searches the test resolves by hand. */
function manualSemantic(opts: { wants?: (q: string) => boolean } = {}) {
  const calls: Array<{ query: string; aborted: () => boolean; resolve: (hits: SemHit[] | null) => void }> = [];
  let getSegments: () => readonly Segment[] = () => [];
  const status: SemanticStatus = { state: 'ready', enabled: true, downloadPct: 100, embedded: 1, cards: 1, indexPct: 100, modelMB: 1 };
  const factory = (ctx: { getSegments(): readonly Segment[] }): SemanticHook => {
    getSegments = ctx.getSegments;
    return {
      invalidate() {},
      search: (query, aborted) => new Promise((resolve) => calls.push({ query, aborted, resolve })),
      ...(opts.wants ? { wants: opts.wants } : {}),
      status: () => status,
      configure: async () => status,
      idle: async () => {},
      close: async () => {},
    };
  };
  /** A semantic-only row: the last row of the first segment. */
  /** A row the keywords do not reach (no query word in it), so the fused
   *  hit is 'only'. Segment order follows load order, which varies by OS. */
  const someRow = (query = 'climate change'): SemHit => {
    const words = tokenizeQuery(query);
    for (const seg of getSegments()) {
      for (let row = seg.rowCount - 1; row >= 0; row--) {
        if (!words.some((w) => rowMatchesTokens(seg, row, [w]))) return { seg, row, score: 0.9 };
      }
    }
    const seg = getSegments()[0]!;
    return { seg, row: seg.rowCount - 1, score: 0.9 };
  };
  return { calls, factory, someRow };
}

describe('Meaning search never holds up the keyword page', () => {
  async function setup(sem: ReturnType<typeof manualSemantic>) {
    const files = makeCorpus(root, 10, 60);
    load(files);
    const core = makeCore({ semantic: sem.factory, semanticDebounceMs: 30 });
    await core.sync(files.map((f) => f.entry));
    await core.idle();
    return core;
  }

  it('answers with keywords at once, then fuses the meaning hits on request', async () => {
    const sem = manualSemantic();
    const core = await setup(sem);
    const kw = await core.query('m', { qid: 10, query: 'climate change', limit: 50 });
    expect(kw.cancelled).toBe(false);
    expect(kw.semanticPending).toBe(true);
    expect(kw.hits.every((h) => !h.semantic)).toBe(true);
    // The keyword reply did not wait for the embedder: it has not even
    // been asked yet (debounced).
    expect(sem.calls).toHaveLength(0);
    const fusing = core.fuse('m', { qid: 10, limit: 50 });
    await new Promise((r) => setTimeout(r, 60));
    expect(sem.calls.map((c) => c.query)).toEqual(['climate change']);
    sem.calls[0]!.resolve([sem.someRow()]);
    const fused = await fusing;
    expect(fused.cancelled).toBe(false);
    expect(fused.fused).toBe(true);
    expect(fused.hits.some((h) => h.semantic === 'only')).toBe(true);
    // Strong keyword rows keep their place at the top.
    const strong = kw.hits.filter((h) => h.tier <= 3).map((h) => `${h.filePath}#${h.from}`);
    expect(fused.hits.slice(0, strong.length).map((h) => `${h.filePath}#${h.from}`)).toEqual(strong);
    // Paging continues the fused order.
    const page = await core.page('m', { qid: 10, offset: 0, limit: 50 });
    expect(page.hits.map((h) => `${h.filePath}#${h.from}`)).toEqual(fused.hits.map((h) => `${h.filePath}#${h.from}`));
  });

  it('never embeds a query that a newer keystroke replaced within the debounce', async () => {
    const sem = manualSemantic();
    const core = await setup(sem);
    await core.query('m', { qid: 20, query: 'clim', limit: 10 });
    await core.query('m', { qid: 21, query: 'climat', limit: 10 });
    await core.query('m', { qid: 22, query: 'climate', limit: 10 });
    await new Promise((r) => setTimeout(r, 80));
    expect(sem.calls.map((c) => c.query)).toEqual(['climate']);
    // An older query's refinement is refused.
    expect((await core.fuse('m', { qid: 21, limit: 10 })).cancelled).toBe(true);
    sem.calls[0]!.resolve([]);
    const none = await core.fuse('m', { qid: 22, limit: 10 });
    expect(none.cancelled).toBe(false);
    expect(none.fused).toBe(false);
  });

  it('a newer query cancels a refinement still waiting on the embedder', async () => {
    const sem = manualSemantic();
    const core = await setup(sem);
    await core.query('m', { qid: 30, query: 'climate', limit: 10 });
    const fusing = core.fuse('m', { qid: 30, limit: 10 });
    await new Promise((r) => setTimeout(r, 60));
    expect(sem.calls).toHaveLength(1);
    await core.query('m', { qid: 31, query: 'climate change', limit: 10 });
    expect(sem.calls[0]!.aborted()).toBe(true);
    sem.calls[0]!.resolve([sem.someRow()]);
    expect((await fusing).cancelled).toBe(true);
  });

  it('a fuse landing while a deep page is still classifying never duplicates rows or mixes orders', async () => {
    const files = makeCorpus(root, 60, 200, 5, 60);
    load(files);
    const sem = manualSemantic();
    const core = makeCore({ semantic: sem.factory, semanticDebounceMs: 0 });
    await core.sync(files.map((f) => f.entry));
    await core.idle();
    const kw = await core.query('m', { qid: 50, query: 'the a', limit: 20 });
    expect(kw.semanticPending).toBe(true);
    const fusing = core.fuse('m', { qid: 50, limit: 20 });
    await new Promise((r) => setTimeout(r, 10));
    expect(sem.calls).toHaveLength(1);
    // The meaning hits land, and in the same tick a deep page starts the
    // full classification in yielding slices: fuse resumes at its first yield.
    sem.calls[0]!.resolve([sem.someRow()]);
    const deep = core.page('m', { qid: 50, offset: 0, limit: 1_000_000 });
    const [page, fused] = await Promise.all([deep, fusing]);
    expect(fused.cancelled).toBe(false);
    // The deep page either finished on the keyword result before the fusion
    // swapped it in, or was refused; never keyword rows under a fused list.
    if (!page.cancelled) expect(page.hits.some((h) => h.semantic)).toBe(false);
    const all = await core.page('m', { qid: 50, offset: 0, limit: 1_000_000 });
    expect(all.cancelled).toBe(false);
    const keys = all.hits.map((h) => `${h.filePath}#${h.from}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.length).toBe(all.total);
  });

  it('does not promise a refinement the engine would not run', async () => {
    const sem = manualSemantic({ wants: () => false });
    const core = await setup(sem);
    const kw = await core.query('m', { qid: 40, query: 'climate change', limit: 10 });
    expect(kw.semanticPending).toBeUndefined();
    expect((await core.fuse('m', { qid: 40, limit: 10 })).cancelled).toBe(true);
  });
});

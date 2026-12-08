/**
 * Meaning search inside the evidence index core, end to end with a fake
 * embedder (no model, no network): hybrid ordering (strong keyword hits
 * never pushed down, semantic-only rows badged), keyword-only fallback
 * when the model is missing or fails, vector reuse across restarts and
 * edits, query cancellation, and the pure fusion / paging logic.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  createEvidenceIndexCore,
  type EvidenceIndexCore,
  type EvidenceIndexCoreOptions,
} from '../../apps/desktop/src/evidence-index/core.js';
import { createSemanticEngine, type SemanticHook } from '../../apps/desktop/src/evidence-index/semantic/engine.js';
import { inlineSearcher } from '../../apps/desktop/src/evidence-index/semantic/workers.js';
import { buildHybrid, pageHybrid, SEMANTIC_TIER } from '../../apps/desktop/src/evidence-index/semantic/hybrid.js';
import { SegmentBuilder, fileMeta } from '../../apps/desktop/src/evidence-index/segment.js';
import { runQuery } from '../../apps/desktop/src/evidence-index/query.js';
import { segmentCards } from '../../apps/desktop/src/evidence-index/semantic/cards.js';
import type { EvidenceRowKind, EvidenceSearchRow } from '../../src/editor/file-search.js';
import type { EvidenceCorpusFile, EvidenceHit } from '../../src/editor/evidence-index-protocol.js';
import { DIM, bytes, fakeEmbedder, fakeFetch, fakeSpec, type FakeEmbedder } from './_semantic-fixture.js';

let tmp: string;
let root: string;
let cores: EvidenceIndexCore[];
let rowsByPath: Map<string, EvidenceSearchRow[]>;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-semeng-'));
  root = path.join(tmp, 'root');
  cores = [];
  rowsByPath = new Map();
});

afterEach(async () => {
  for (const c of cores) await c.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

type Spec = Array<[EvidenceRowKind, string]>;

let mtime = 1_700_000_000_000;
function writeFile(rel: string, spec: Spec): EvidenceCorpusFile {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `x${rel}${spec.length}`);
  mtime += 1000;
  const t = new Date(mtime);
  fs.utimesSync(abs, t, t);
  const st = fs.statSync(abs);
  let label = '';
  let pos = 1;
  const rows: EvidenceSearchRow[] = spec.map(([kind, text]) => {
    if (kind === 'tag' || kind === 'analytic' || kind === 'block') label = text;
    const from = pos;
    pos += text.length + 2;
    return {
      kind,
      filePath: abs,
      fileName: path.basename(rel, '.cmir'),
      relPath: rel,
      mtimeMs: st.mtimeMs,
      label: label || text,
      text,
      snippet: '',
      anchor: { quote: text.slice(0, 40), prefix: '', suffix: '', approxPos: from },
      from,
      to: from + text.length,
    };
  });
  rowsByPath.set(abs, rows);
  return { path: abs, relPath: rel, mtimeMs: st.mtimeMs, size: st.size };
}

const MODEL = bytes(4000, 1);
const VOCAB = bytes(300, 2);
const SPEC = fakeSpec(MODEL, VOCAB, DIM);
const FILES = { [SPEC.model.url]: MODEL, [SPEC.vocab.url]: VOCAB };

interface Made {
  core: EvidenceIndexCore;
  hook: SemanticHook;
  emb: FakeEmbedder;
  /** Kill the "worker" after it started (the onDead hook). */
  killWorker(): void;
  settle(): Promise<void>;
}

function makeCore(
  opts: { emb?: FakeEmbedder; fetch?: boolean; failStart?: boolean; minScore?: number } = {},
  over: Partial<EvidenceIndexCoreOptions> = {},
): Made {
  const emb = opts.emb ?? fakeEmbedder(DIM);
  let hook!: SemanticHook;
  let onDead: ((err: Error) => void) | null = null;
  const core = createEvidenceIndexCore({
    dataDir: tmp,
    parse: async (job) => rowsByPath.get(job.entry.path)!.map((r) => ({ ...r, mtimeMs: job.entry.mtimeMs })),
    concurrency: 2,
    flushDelayMs: 0,
    retireDelayMs: 0,
    semanticTimeoutMs: 5000,
    semantic: (ctx) =>
      (hook = createSemanticEngine({
        dataDir: tmp,
        spec: SPEC,
        ...ctx,
        available: true,
        ...(opts.fetch === false ? {} : { fetch: fakeFetch(FILES) }),
        startEmbedder: async (_dir, _spec, dead) => {
          if (opts.failStart) throw new Error('runtime missing');
          onDead = dead;
          return emb;
        },
        startSearcher: () => inlineSearcher(),
        yieldNow: () => new Promise((r) => setImmediate(r)),
        batch: 4,
        restRatio: 0,
        quietAfterQueryMs: 0,
        minScore: opts.minScore ?? 0.2,
      })),
    ...over,
  });
  cores.push(core);
  return {
    core,
    hook,
    emb,
    killWorker: () => onDead?.(new Error('worker exited')),
    settle: async () => {
      await core.idle();
      await hook.idle();
      await core.idle();
    },
  };
}

/** First directory called `name` under `root`. */
function findDir(root: string, name: string): string {
  for (const e of fs.readdirSync(root, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const p = path.join(root, e.name);
    if (e.name === name) return p;
    try {
      return findDir(p, name);
    } catch {
      // not under this one
    }
  }
  throw new Error(`no ${name} dir`);
}

function corpus(): EvidenceCorpusFile[] {
  return [
    writeFile('Aff.cmir', [
      ['block', 'Climate advantage'],
      ['tag', 'Climate change causes extinction'],
      ['cite', 'Smith 2020, professor of earth science'],
      ['body', 'Rising temperatures make the planet uninhabitable within a century.'],
      ['tag', 'Economy recession spirals'],
      ['cite', 'Jones 2019'],
      ['body', 'GDP contraction feeds itself.'],
    ]),
    writeFile('Neg.cmir', [
      ['tag', 'Warming kills everyone'],
      ['cite', 'Lee 2021'],
      ['body', 'Heating means death for every species.'],
      ['tag', 'Atomic conflict escalates quickly'],
      ['cite', 'Kim 2018'],
      ['analytic', 'Their climate impact is overstated and change is slow'],
    ]),
  ];
}

let qid = 0;
/** A query as the palette runs it: the keyword page at once, then the
 *  Meaning-search refinement (`fuse`) when the core says one may follow. */
async function q(core: EvidenceIndexCore, query: string, limit = 1000) {
  const res = await core.query('s', { qid: ++qid, query, limit });
  expect(res.cancelled).toBe(false);
  if (!res.semanticPending) return res;
  const fused = await core.fuse('s', { qid, limit });
  expect(fused.cancelled).toBe(false);
  return fused.fused ? fused : res;
}

const strongPrefix = (hits: EvidenceHit[]): string[] => {
  const out: string[] = [];
  for (const h of hits) {
    if (h.tier > 3) break;
    out.push(`${h.filePath}#${h.from}`);
  }
  return out;
};

describe('Meaning search in the evidence core', () => {
  it('indexes every card, then ranks strong keyword hits first and badges meaning-only rows', async () => {
    const files = corpus();
    const m = makeCore();
    await m.core.sync(files);
    await m.core.configureSemantic({ enabled: true });
    await m.settle();
    const st = m.core.status().semantic!;
    expect(st.state).toBe('ready');
    expect(st.cards).toBe(5); // 4 tags + 1 analytic
    expect(st.embedded).toBe(5);
    expect(st.indexPct).toBe(100);

    const res = await q(m.core, 'climate change');
    expect(res.hits[0]!.text).toBe('Climate change causes extinction');
    expect(res.hits[0]!.tier).toBeLessThanOrEqual(3);
    const meaning = res.hits.filter((h) => h.semantic === 'only');
    expect(meaning.map((h) => h.text)).toContain('Warming kills everyone');
    for (const h of meaning) {
      expect(h.tier).toBe(SEMANTIC_TIER);
      expect(h.kind === 'tag' || h.kind === 'analytic').toBe(true);
    }
    // No strong hit sits after any semantic row.
    const firstSem = res.hits.findIndex((h) => h.semantic);
    const lastStrong = res.hits.map((h) => h.tier <= 3).lastIndexOf(true);
    expect(lastStrong).toBeLessThan(firstSem);
    // Every row listed once.
    const keys = res.hits.map((h) => `${h.filePath}#${h.from}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(res.total).toBe(res.hits.length);
  });

  it('never changes the strong keyword prefix (vs. a keyword-only core)', async () => {
    const files = corpus();
    const m = makeCore();
    await m.core.sync(files);
    await m.core.configureSemantic({ enabled: true });
    await m.settle();
    const plainDir = path.join(tmp, 'plain');
    fs.mkdirSync(plainDir);
    const plain = createEvidenceIndexCore({
      dataDir: plainDir,
      parse: async (job) => rowsByPath.get(job.entry.path)!.map((r) => ({ ...r, mtimeMs: job.entry.mtimeMs })),
      flushDelayMs: 0,
      retireDelayMs: 0,
    });
    cores.push(plain);
    await plain.sync(files);
    await plain.idle();
    for (const query of ['climate change', 'climate', 'warming kills', 'economy', 'smith', 'atomic conflict escalates quickly', 'the']) {
      const a = await q(m.core, query);
      const b = await q(plain, query);
      expect(strongPrefix(a.hits), query).toEqual(strongPrefix(b.hits));
      // Every keyword row is still there.
      const kw = new Set(b.hits.map((h) => `${h.filePath}#${h.from}`));
      const got = new Set(a.hits.map((h) => `${h.filePath}#${h.from}`));
      for (const k of kw) expect(got.has(k), `${query} lost ${k}`).toBe(true);
    }
  });

  it('pages a hybrid result consistently', async () => {
    const files = corpus();
    const m = makeCore();
    await m.core.sync(files);
    await m.core.configureSemantic({ enabled: true });
    await m.settle();
    const whole = await q(m.core, 'climate change', 1000);
    const first = await q(m.core, 'climate change', 2);
    const rest = await m.core.page('s', { qid, offset: 2, limit: 1000 });
    const key = (h: EvidenceHit): string => `${h.filePath}#${h.from}:${h.semantic ?? ''}`;
    expect([...first.hits, ...rest.hits].map(key)).toEqual(whole.hits.map(key));
    expect(first.total).toBe(whole.total);
  });

  it('falls back to keywords when the model cannot be downloaded', async () => {
    const files = corpus();
    const m = makeCore({ fetch: false });
    await m.core.sync(files);
    await m.core.configureSemantic({ enabled: true });
    await m.settle();
    const st = m.core.status().semantic!;
    expect(st.state).toBe('error');
    expect(st.error).toMatch(/not installed/);
    const res = await q(m.core, 'climate change');
    expect(res.hits.some((h) => h.semantic)).toBe(false);
    expect(res.hits[0]!.text).toBe('Climate change causes extinction');
  });

  it('falls back to keywords when the runtime fails to start', async () => {
    const files = corpus();
    const m = makeCore({ failStart: true });
    await m.core.sync(files);
    await m.core.configureSemantic({ enabled: true });
    await m.settle();
    expect(m.core.status().semantic!.state).toBe('error');
    expect((await q(m.core, 'warming')).hits.every((h) => !h.semantic)).toBe(true);
  });

  it('stops indexing on an embedding failure; queries stay keyword-only', async () => {
    const files = corpus();
    const emb = fakeEmbedder(DIM);
    emb.failNext = true;
    const m = makeCore({ emb });
    await m.core.sync(files);
    await m.core.configureSemantic({ enabled: true });
    await m.settle();
    const st = m.core.status().semantic!;
    expect(st.state).toBe('error');
    expect(st.error).toMatch(/model crashed/);
    const res = await q(m.core, 'climate change');
    expect(res.hits.some((h) => h.semantic)).toBe(false);
    // Retry (the setting re-sent) starts it again.
    await m.core.configureSemantic({ enabled: true });
    await m.settle();
    expect(m.core.status().semantic!.state).toBe('ready');
  });

  it('turning it off stops semantic results; turning it on again reuses the vectors', async () => {
    const files = corpus();
    const m = makeCore();
    await m.core.sync(files);
    await m.core.configureSemantic({ enabled: true });
    await m.settle();
    const before = m.emb.calls.filter((c) => c.prio === 0).reduce((a, c) => a + c.texts.length, 0);
    expect(before).toBe(5);
    await m.core.configureSemantic({ enabled: false });
    expect(m.core.status().semantic!.state).toBe('off');
    expect((await q(m.core, 'climate change')).hits.some((h) => h.semantic)).toBe(false);
    await m.core.configureSemantic({ enabled: true });
    await m.settle();
    const after = m.emb.calls.filter((c) => c.prio === 0).reduce((a, c) => a + c.texts.length, 0);
    expect(after).toBe(before); // nothing re-embedded
    expect((await q(m.core, 'climate change')).hits.some((h) => h.semantic === 'only')).toBe(true);
  });

  it('a quick off/on still ends up indexing (no stuck loop)', async () => {
    const files = corpus();
    const m = makeCore();
    await m.core.sync(files);
    void m.core.configureSemantic({ enabled: true });
    void m.core.configureSemantic({ enabled: false });
    await m.core.configureSemantic({ enabled: true });
    await m.settle();
    await new Promise((r) => setTimeout(r, 20));
    await m.settle();
    const st = m.core.status().semantic!;
    expect(st.state).toBe('ready');
    expect(st.embedded).toBe(5);
    // And off/on after it is running.
    await m.core.configureSemantic({ enabled: false });
    await m.core.configureSemantic({ enabled: true });
    await m.settle();
    await new Promise((r) => setTimeout(r, 20));
    await m.settle();
    expect(m.core.status().semantic!.state).toBe('ready');
    expect((await q(m.core, 'climate change')).hits.some((h) => h.semantic === 'only')).toBe(true);
  });

  it('a worker that dies after starting is reported, not shown as ready', async () => {
    const files = corpus();
    const m = makeCore();
    await m.core.sync(files);
    await m.core.configureSemantic({ enabled: true });
    await m.settle();
    m.killWorker();
    await new Promise((r) => setTimeout(r, 10));
    const st = m.core.status().semantic!;
    expect(st.state).toBe('error');
    expect(st.error).toMatch(/worker exited/);
    expect((await q(m.core, 'climate change')).hits.some((h) => h.semantic)).toBe(false);
  });

  it('keeps vectors across a restart and re-embeds only the edited card', async () => {
    const files = corpus();
    const m1 = makeCore();
    await m1.core.sync(files);
    await m1.core.configureSemantic({ enabled: true });
    await m1.settle();
    await m1.core.close();
    cores.splice(cores.indexOf(m1.core), 1);

    const emb = fakeEmbedder(DIM);
    const m2 = makeCore({ emb });
    await m2.core.sync(files);
    await m2.core.configureSemantic({ enabled: true });
    await m2.settle();
    expect(emb.calls.filter((c) => c.prio === 0)).toEqual([]); // all reused
    expect(m2.core.status().semantic!.state).toBe('ready');

    // Edit one card of Neg.cmir: only its text is new.
    const edited = writeFile('Neg.cmir', [
      ['tag', 'Warming kills everyone'],
      ['cite', 'Lee 2021'],
      ['body', 'Heating means death for every species.'],
      ['tag', 'Atomic conflict escalates very quickly'],
      ['cite', 'Kim 2018'],
      ['analytic', 'Their climate impact is overstated and change is slow'],
    ]);
    await m2.core.sync([files[0]!, edited]);
    await m2.settle();
    const bg = emb.calls.filter((c) => c.prio === 0).flatMap((c) => c.texts);
    expect(bg).toHaveLength(1);
    expect(bg[0]).toMatch(/^atomic conflict escalates very quickly/);
    expect(m2.core.status().semantic!.embedded).toBe(5);
  });

  it('a newer query cancels an older one (semantic half included)', async () => {
    const files = corpus();
    const m = makeCore();
    await m.core.sync(files);
    await m.core.configureSemantic({ enabled: true });
    await m.settle();
    const a = m.core.query('s', { qid: ++qid, query: 'climate change', limit: 10 });
    const b = m.core.query('s', { qid: ++qid, query: 'warming kills', limit: 10 });
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra.cancelled).toBe(true);
    expect(rb.cancelled).toBe(false);
    expect(rb.hits[0]!.text).toBe('Warming kills everyone');
    // An aborted semantic search returns nothing.
    expect(await m.hook.search('climate change', () => true)).toBeNull();
  });

  it('embeds short texts on request: null while off, cached on disk by name', async () => {
    const m = makeCore();
    await m.core.sync(corpus());
    expect(await m.core.embed({ texts: ['condo bad'] })).toBeNull();
    await m.core.configureSemantic({ enabled: true });
    await m.settle();
    const one = await m.core.embed({ texts: ['condo bad', 'perm do both'], prio: 1 });
    expect(one!.dim).toBe(DIM);
    expect(one!.model).toBe('fake-model@abc123');
    expect(one!.vectors).toHaveLength(2);
    expect(one!.vectors[0]!.length).toBe(DIM);
    expect(m.emb.calls.at(-1)).toEqual({ texts: ['condo bad', 'perm do both'], prio: 1 });

    const lib = await m.core.embed({ texts: ['a', 'b', 'c'], cache: 'arg-lib-1234' });
    expect(lib!.vectors).toHaveLength(3);
    const calls = m.emb.calls.length;
    // Answered from disk, without the model (even with Meaning search off).
    await m.core.configureSemantic({ enabled: false });
    const again = await m.core.embed({ texts: ['a', 'b', 'c'], cache: 'arg-lib-1234' });
    expect(m.emb.calls.length).toBe(calls);
    expect(Array.from(again!.vectors[2]!)).toEqual(Array.from(lib!.vectors[2]!));
    // A bad cache name is ignored, too many texts refused.
    expect(await m.core.embed({ texts: ['a'], cache: '../x' })).toBeNull();
    expect(await m.core.embed({ texts: new Array(5000).fill('x') })).toBeNull();
    expect(await m.core.embed({ texts: [] })).toBeNull();
  });

  it('a new library hash replaces the old cache file; other families stay', async () => {
    const m = makeCore();
    await m.core.sync(corpus());
    await m.core.configureSemantic({ enabled: true });
    await m.settle();
    await m.core.embed({ texts: ['a', 'b'], cache: 'arg-lib-1111' });
    await m.core.embed({ texts: ['a'], cache: 'other-2222' });
    const dir = findDir(tmp, 'texts');
    expect(fs.readdirSync(dir).sort()).toEqual(['arg-lib-1111-2.f32', 'other-2222-1.f32']);
    await m.core.embed({ texts: ['a', 'b', 'c'], cache: 'arg-lib-3333' });
    expect(fs.readdirSync(dir).sort()).toEqual(['arg-lib-3333-3.f32', 'other-2222-1.f32']);
  });

  it('short or symbol-only queries skip the semantic half', async () => {
    const files = corpus();
    const m = makeCore();
    await m.core.sync(files);
    await m.core.configureSemantic({ enabled: true });
    await m.settle();
    expect(await m.hook.search('cl', () => false)).toBeNull();
    expect(await m.hook.search('2019', () => false)).toBeNull();
    expect(await m.hook.search('warming kills', () => false)).not.toBeNull();
  });
});

describe('hybrid fusion (pure)', () => {
  async function segOf(rows: Spec, dir: string) {
    const builder = new SegmentBuilder();
    const meta = fileMeta({ path: path.join(dir, 'f.cmir'), relPath: 'f.cmir', mtimeMs: 1, size: 1 });
    let pos = 1;
    builder.addFile(
      meta,
      rows.map(([kind, text]) => {
        const from = pos;
        pos += text.length + 2;
        return { kind, label: text, text, anchor: { quote: text, prefix: '', suffix: '', approxPos: from }, from, to: from + text.length };
      }),
    );
    fs.mkdirSync(dir, { recursive: true });
    return builder.write(dir, 1);
  }

  it('fuses weak keyword rows with semantic hits by reciprocal rank; strong rows untouched', async () => {
    const seg = await segOf(
      [
        ['tag', 'alpha beta'], // 0 strong (exact)
        ['tag', 'beta then alpha here'], // 1 weak (scatter)
        ['tag', 'alpha and some beta'], // 2 weak
        ['tag', 'unrelated words only'], // 3 not a keyword match
        ['tag', 'another unrelated card'], // 4 not a keyword match
      ],
      path.join(tmp, 'seg'),
    );
    const kw = (await runQuery([seg], 'alpha beta', { aborted: () => false, yieldNow: async () => {} }))!;
    expect(kw.total).toBe(3);
    const h = buildHybrid(kw, [
      { seg, row: 0, score: 0.9 }, // strong: stays where it is, unflagged
      { seg, row: 2, score: 0.8 }, // weak keyword + semantic -> 'both', moves up
      { seg, row: 3, score: 0.7 }, // semantic only
    ])!;
    const order = pageHybrid(h, 0, 100).map((r) => [r.row, r.semantic ?? '-']);
    expect(order[0]).toEqual([0, '-']);
    expect(order.slice(1)).toEqual([
      [2, 'both'],
      [1, '-'],
      [3, 'only'],
    ]);
    expect(h.total).toBe(4);
    // Paging in small steps gives the same list.
    const stepped = [0, 1, 2, 3].flatMap((o) => pageHybrid(h, o, 1).map((r) => r.row));
    expect(stepped).toEqual([0, 2, 1, 3]);
  });

  it('declines to fuse when there are no hits', async () => {
    const seg = await segOf([['tag', 'alpha beta']], path.join(tmp, 'seg2'));
    const kw = (await runQuery([seg], 'alpha', { aborted: () => false, yieldNow: async () => {} }))!;
    expect(buildHybrid(kw, [])).toBeNull();
  });

  it('builds a card from its tag, cite and the first body words; analytics stand alone', async () => {
    const long = Array.from({ length: 100 }, (_u, i) => `w${i}`).join(' ');
    const seg = await segOf(
      [
        ['tag', 'Tag One'],
        ['cite', 'Cite One'],
        ['body', long],
        ['analytic', 'An analytic claim here'],
        ['tag', 'x'], // too short: no card
      ],
      path.join(tmp, 'seg3'),
    );
    const cards = await segmentCards(seg);
    expect(Array.from(cards.rows)).toEqual([0, 3]);
    const { cardText } = await import('../../apps/desktop/src/evidence-index/semantic/cards.js');
    const text = cardText(seg, 0, seg.rowCount);
    expect(text.startsWith('tag one\ncite one\nw0 w1')).toBe(true);
    expect(text.split('\n')[2]!.split(' ')).toHaveLength(60);
    expect(cardText(seg, 3, seg.rowCount)).toBe('an analytic claim here');
  });
});

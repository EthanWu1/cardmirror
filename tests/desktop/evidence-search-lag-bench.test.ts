/**
 * Search Evidence lag bench: what a person typing actually waits for, on a
 * large synthetic library (5,000 files, ~800k rows, ~200k cards). Opt-in:
 *
 *   CM_BENCH=1 node --max-old-space-size=8192 ../../node_modules/vitest/vitest.mjs run tests/desktop/evidence-search-lag-bench.test.ts
 *
 * Scenarios (service side; the renderer side is in
 * tests/editor/quick-card-search-lag-bench.test.ts):
 *   A. typing WHILE the library indexes: reply latency per keystroke and
 *      the longest event-loop stall of the service thread;
 *   B. typing on the warm index: keystroke -> first page, reply size;
 *   C. Meaning search on (a fake engine with the real worker's shape: one
 *      serialized embedder, then a vector scan): keystroke -> first page.
 * Typing is simulated in real time (a key every KEY_MS, a pause after each
 * phrase); a newer keystroke cancels an older query, as in the app.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createEvidenceIndexCore, type EvidenceIndexCore } from '../../apps/desktop/src/evidence-index/core.js';
import type { SemanticHook } from '../../apps/desktop/src/evidence-index/semantic/engine.js';
import type { SemHit } from '../../apps/desktop/src/evidence-index/semantic/hybrid.js';
import type { EvidenceQueryResult, SemanticStatus } from '../../src/editor/evidence-index-protocol.js';
import { makeCorpus, writeCorpus, type FixtureFile } from './_evidence-fixture.js';

const FILES = Number(process.env['CM_BENCH_FILES'] ?? 5000);
const ROWS_PER_FILE = Number(process.env['CM_BENCH_ROWS'] ?? 160);
const KEY_MS = 90;
/** perKey = the old renderer loop (run it against the old core to get the
 *  "before" numbers); oneInFlight = the current one. */
const MODE = (process.env['CM_BENCH_MODE'] === 'perKey' ? 'perKey' : 'oneInFlight') as ClientMode;
const PHRASES = ['climate change', 'nuclear war escalation', 'hegemony decline', 'econ collapse', 'deterrence fails'];

function pct(xs: number[], p: number): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
}
const r1 = (n: number): number => Math.round(n * 10) / 10;
const summary = (xs: number[]): Record<string, number> => ({
  n: xs.length,
  p50: r1(pct(xs, 50)),
  p95: r1(pct(xs, 95)),
  max: r1(xs.length ? Math.max(...xs) : 0),
});
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Longest gap between 2 ms timer ticks = the longest the thread was busy. */
function stallMonitor(): { stop(): number[] } {
  const gaps: number[] = [];
  let last = performance.now();
  const t = setInterval(() => {
    const now = performance.now();
    gaps.push(now - last - 2);
    last = now;
  }, 2);
  return {
    stop() {
      clearInterval(t);
      return gaps;
    },
  };
}

interface TypingReport {
  /** Per keystroke: key -> the first results on screen for that text or a
   *  later one (what a person sees catch up with their typing). */
  keyToResults: number[];
  /** The last key of each phrase (the person stopped typing): key -> its
   *  keyword results. */
  settled: number[];
  /** Last key -> the Meaning-search refinement on screen (when any). */
  settledFused: number[];
  /** Result refreshes shown while a phrase was being typed. */
  refreshesPerPhrase: number[];
  /** Service time per answered query. */
  queryMs: number[];
  /** Reply size (JSON chars). */
  bytes: number[];
  cancelled: number;
}

/** How the renderer drives the service.
 *  perKey: the old loop — a query per keystroke, each cancelling the last.
 *  oneInFlight: the new loop — one query at a time, the latest text next,
 *  every reply shown, then the Meaning-search refinement (`fuse`). */
type ClientMode = 'perKey' | 'oneInFlight';

/** Type every phrase in real time against `core`. */
async function typePhrases(
  core: EvidenceIndexCore,
  session: string,
  qidStart: number,
  mode: ClientMode,
  stopWhen?: () => boolean,
): Promise<TypingReport> {
  const rep: TypingReport = { keyToResults: [], settled: [], settledFused: [], refreshesPerPhrase: [], queryMs: [], bytes: [], cancelled: 0 };
  let qid = qidStart;
  for (const phrase of PHRASES) {
    if (stopWhen?.()) break;
    const keyAt: number[] = []; // by text length
    let satisfied = 1; // texts up to this length have results on screen
    let refreshes = 0;
    let done!: () => void;
    const finished = new Promise<void>((r) => (done = r));
    const lastLen = phrase.length;
    const shown = (len: number, res: EvidenceQueryResult): void => {
      const now = performance.now();
      refreshes++;
      rep.bytes.push(JSON.stringify(res).length);
      for (let k = satisfied + 1; k <= len; k++) rep.keyToResults.push(now - keyAt[k]!);
      if (len > satisfied) satisfied = len;
      if (len === lastLen) {
        rep.settled.push(now - keyAt[lastLen]!);
        if (res.semanticPending && core.fuse) {
          void core.fuse(session, { qid, limit: 50 }).then((f) => {
            if (!f.cancelled && f.fused) rep.settledFused.push(performance.now() - keyAt[lastLen]!);
            done();
          });
        } else {
          done();
        }
      }
    };
    const send = (len: number): Promise<void> => {
      const id = ++qid;
      const t = performance.now();
      return core.query(session, { qid: id, query: phrase.slice(0, len), limit: 50 }).then((res) => {
        // The old loop showed a reply only for the latest text.
        if (res.cancelled || (mode === 'perKey' && len !== typed)) {
          rep.cancelled++;
          return;
        }
        rep.queryMs.push(performance.now() - t);
        if (performance.now() - t > 400) console.log(`slow query (${len} chars): ${Math.round(performance.now() - t)} ms, service ${Math.round(res.tookMs)} ms`);
        shown(len, res);
      });
    };
    let inFlight = false;
    let typed = 1;
    const pump = (): void => {
      if (inFlight || typed <= satisfied) return;
      inFlight = true;
      const len = typed;
      void send(len).then(() => {
        inFlight = false;
        pump();
      });
    };
    for (let i = 2; i <= phrase.length; i++) {
      keyAt[i] = performance.now();
      typed = i;
      if (mode === 'perKey') void send(i);
      else pump();
      if (i < phrase.length) await sleep(KEY_MS);
    }
    await finished;
    rep.refreshesPerPhrase.push(refreshes);
    await sleep(300);
  }
  return rep;
}

function typingSummary(r: TypingReport): Record<string, unknown> {
  return {
    keyToResults: summary(r.keyToResults),
    settled: summary(r.settled),
    ...(r.settledFused.length ? { settledWithMeaning: summary(r.settledFused) } : {}),
    refreshesPerPhrase: r.refreshesPerPhrase,
    queryMs: summary(r.queryMs),
    replyKB: summary(r.bytes.map((b) => b / 1000)),
    cancelled: r.cancelled,
  };
}

/** A Meaning-search engine with the real one's timing shape: queries go
 *  through ONE embedder (serialized, like the embed worker) and then a
 *  brute-force vector scan; nothing is skipped for a stale query except
 *  what the `aborted` check allows. */
function fakeSemantic(getSegments: () => readonly unknown[], embedMs: number, scanMs: number): SemanticHook {
  let chain: Promise<void> = Promise.resolve();
  const status: SemanticStatus = {
    state: 'ready',
    enabled: true,
    downloadPct: 100,
    embedded: 1,
    cards: 1,
    indexPct: 100,
    modelMB: 23,
  };
  const busy = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  return {
    invalidate() {},
    async search(query, aborted) {
      if (query.trim().length < 4) return null;
      const embedded = chain.then(() => busy(embedMs));
      chain = embedded.catch(() => {});
      await embedded;
      if (aborted()) return null;
      await busy(scanMs);
      if (aborted()) return null;
      const segs = getSegments() as Array<{ rowCount: number }>;
      const seg = segs[0];
      if (!seg) return [];
      const out: SemHit[] = [];
      for (let i = 0; i < 20 && i < seg.rowCount; i++) out.push({ seg: seg as never, row: i * 7, score: 0.5 });
      return out;
    },
    status: () => status,
    configure: async () => status,
    idle: async () => {},
    close: async () => {},
  };
}

/** A COPY of a real userData dir (evidence-index/v1 inside): scenarios B
 *  and C run on it. Only timings are printed, never content. */
const REAL_DIR = process.env['CM_BENCH_DATA_DIR'];

describe.skipIf(!process.env['CM_BENCH'] || !REAL_DIR)('Search Evidence lag bench (real index copy)', () => {
  it('warm typing and Meaning search on a real library', { timeout: 600_000 }, async () => {
    const t0 = performance.now();
    const warm = createEvidenceIndexCore({ dataDir: REAL_DIR!, parse: async () => [] });
    await warm.ready;
    const loadMs = performance.now() - t0;
    const st = warm.status();
    const monB = stallMonitor();
    const first = await typePhrases(warm, 'b', 0, MODE);
    const again = await typePhrases(warm, 'b', 100_000, MODE);
    const gapsB = monB.stop();
    await warm.close();
    let semSegs: () => readonly unknown[] = () => [];
    const sem = createEvidenceIndexCore({
      dataDir: REAL_DIR!,
      parse: async () => [],
      semantic: (ctx) => {
        semSegs = ctx.getSegments;
        return fakeSemantic(() => semSegs(), 60, 40);
      },
    });
    await sem.ready;
    const monC = stallMonitor();
    const semRep = await typePhrases(sem, 'c', 200_000, MODE);
    const gapsC = monC.stop();
    await sem.close();
    console.log(
      'EVIDENCE LAG BENCH (real index)',
      JSON.stringify(
        {
          mode: MODE,
          corpus: { files: st.files, rows: st.rows, segments: st.segments, loadMs: Math.round(loadMs) },
          B_warm_firstPass: typingSummary(first),
          B_warm_secondPass: typingSummary(again),
          B_longestStallMs: r1(Math.max(...gapsB)),
          C_meaningOn: { ...typingSummary(semRep), longestStallMs: r1(Math.max(...gapsC)) },
        },
        null,
        2,
      ),
    );
    expect(st.rows).toBeGreaterThan(0);
  });
});

describe.skipIf(!process.env['CM_BENCH'] || !!REAL_DIR)('Search Evidence lag bench', () => {
  it('large library: typing during indexing, warm, and with Meaning search', { timeout: 1_800_000 }, async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-evlag-'));
    try {
      const files: FixtureFile[] = makeCorpus(path.join(tmp, 'root'), FILES, ROWS_PER_FILE, 13, 70, true);
      writeCorpus(files);
      const rowsByPath = new Map(files.map((f) => [f.entry.path, f.rows]));
      const cards = files.reduce((n, f) => n + f.rows.filter((r) => r.kind === 'tag').length, 0);

      // ── A. typing while the library indexes ───────────────────────────
      const core = createEvidenceIndexCore({
        dataDir: tmp,
        // A worker parse costs the service thread nothing but the reply:
        // model it as a short async wait.
        parse: async (job) => {
          await sleep(2);
          return rowsByPath.get(job.entry.path)!;
        },
        concurrency: 2,
        retireDelayMs: 0,
      });
      await core.ready;
      const monA = stallMonitor();
      const t0 = performance.now();
      await core.sync(files.map((f) => f.entry));
      let indexing = true;
      const idleP = core.idle().then(() => {
        indexing = false;
      });
      await sleep(500);
      const duringIndex: TypingReport = { keyToResults: [], settled: [], settledFused: [], refreshesPerPhrase: [], queryMs: [], bytes: [], cancelled: 0 };
      let qid = 0;
      while (indexing) {
        const rep = await typePhrases(core, 'a', qid, MODE, () => !indexing);
        qid += 1000;
        duringIndex.keyToResults.push(...rep.keyToResults);
        duringIndex.settled.push(...rep.settled);
        duringIndex.refreshesPerPhrase.push(...rep.refreshesPerPhrase);
        duringIndex.queryMs.push(...rep.queryMs);
        duringIndex.bytes.push(...rep.bytes);
        duringIndex.cancelled += rep.cancelled;
      }
      await idleP;
      const buildMs = performance.now() - t0;
      const gapsA = monA.stop();
      const st = core.status();
      await core.close();

      // ── B. warm index (reopened from disk, as at launch) ──────────────
      const warm = createEvidenceIndexCore({ dataDir: tmp, parse: async () => [] });
      await warm.ready;
      const monB = stallMonitor();
      const warmRep = await typePhrases(warm, 'b', 1_000_000, MODE);
      const gapsB = monB.stop();
      await warm.close();

      // ── C. Meaning search on ──────────────────────────────────────────
      let semSegs: () => readonly unknown[] = () => [];
      const sem = createEvidenceIndexCore({
        dataDir: tmp,
        parse: async () => [],
        semantic: (ctx) => {
          semSegs = ctx.getSegments;
          // ~60 ms to embed one query (int8 MiniLM, WASM, one thread on a
          // laptop) + ~40 ms to scan 200k vectors.
          return fakeSemantic(() => semSegs(), 60, 40);
        },
      });
      await sem.ready;
      const monC = stallMonitor();
      const semRep = await typePhrases(sem, 'c', 2_000_000, MODE);
      const gapsC = monC.stop();
      await sem.close();

      const report = {
        mode: MODE,
        corpus: { files: st.files, rows: st.rows, cards, segments: st.segments, buildMs: Math.round(buildMs) },
        A_typingWhileIndexing: {
          ...typingSummary(duringIndex),
          refreshesPerPhrase: undefined,
          longestStallMs: r1(Math.max(...gapsA)),
          stallsOver50ms: gapsA.filter((g) => g > 50).length,
        },
        B_warm: { ...typingSummary(warmRep), longestStallMs: r1(Math.max(...gapsB)) },
        C_meaningOn: { ...typingSummary(semRep), longestStallMs: r1(Math.max(...gapsC)) },
      };
      console.log('EVIDENCE LAG BENCH', JSON.stringify(report, null, 2));
      expect(st.files).toBe(FILES);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

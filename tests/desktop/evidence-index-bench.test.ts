/**
 * Evidence index latency bench: ~200k rows, keystroke-by-keystroke typing,
 * service-side time from query in to first page of materialized hits out
 * (records read from disk, snippets built). Opt-in, it takes a while:
 *
 *   CM_BENCH=1 node ../../node_modules/vitest/vitest.mjs run tests/desktop/evidence-index-bench.test.ts
 *
 * Also times the renderer's old in-memory path (searchEvidenceRows, the
 * synchronous form of what the palette ran per keystroke) on the same rows.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createEvidenceIndexCore } from '../../apps/desktop/src/evidence-index/core.js';
import { searchEvidenceRows, type EvidenceSearchRow } from '../../src/editor/file-search.js';
import { makeCorpus, writeCorpus } from './_evidence-fixture.js';

const PHRASES = [
  'climate change',
  'nuclear war escalation',
  'hegemony decline',
  'econ collapse',
  'the impact outweighs',
  'u.s. china trade',
  'ai alignment risk',
  'warming',
  'biodiversity loss ocean',
  'deterrence fails',
];

function keystrokes(): string[] {
  const out: string[] = [];
  for (const p of PHRASES) for (let i = 2; i <= p.length; i++) out.push(p.slice(0, i));
  return out;
}

function pct(xs: number[], p: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
}

describe.skipIf(!process.env['CM_BENCH'])('evidence index bench', () => {
  it.each([
    ['uniform 60-word vocabulary (worst case: every word in most rows)', false],
    ['Zipf 4k-word vocabulary (closer to real prose)', true],
  ])('keystroke to first page on ~200k rows, %s', { timeout: 600_000 }, async (label, zipf) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-evbench-'));
    try {
      const files = makeCorpus(path.join(tmp, 'root'), 1000, 200, 11, 60, zipf);
      writeCorpus(files);
      const rowsByPath = new Map(files.map((f) => [f.entry.path, f.rows]));
      const core = createEvidenceIndexCore({
        dataDir: tmp,
        parse: async (job) => rowsByPath.get(job.entry.path)!,
        concurrency: 4,
        flushDelayMs: 0,
        retireDelayMs: 0,
      });
      const t0 = performance.now();
      await core.sync(files.map((f) => f.entry));
      await core.idle();
      const buildMs = performance.now() - t0;
      const st = core.status();
      const heap = process.memoryUsage();

      // Reopen from disk (the launch path).
      await core.close();
      const t1 = performance.now();
      const warm = createEvidenceIndexCore({
        dataDir: tmp,
        parse: async () => [],
      });
      await warm.ready;
      const loadMs = performance.now() - t1;

      const times: number[] = [];
      const labelled: Array<[string, number]> = [];
      let qid = 0;
      for (let round = 0; round < 2; round++) {
        for (const q of keystrokes()) {
          const a = performance.now();
          const res = await warm.query('bench', { qid: ++qid, query: q, limit: 50 });
          times.push(performance.now() - a);
          if (round === 1) labelled.push([q, performance.now() - a]);
          expect(res.cancelled).toBe(false);
        }
      }
      const cold = times.slice(0, times.length / 2);
      const hot = times.slice(times.length / 2);

      const allRows: EvidenceSearchRow[] = files.flatMap((f) => f.rows);
      const legacy: number[] = [];
      for (const q of keystrokes().slice(0, 60)) {
        const a = performance.now();
        searchEvidenceRows(allRows, q, 220);
        legacy.push(performance.now() - a);
      }

      const report = {
        corpus: label,
        rows: st.rows,
        files: st.files,
        segments: st.segments,
        buildMs: Math.round(buildMs),
        reopenMs: Math.round(loadMs),
        heapUsedMB: Math.round(heap.heapUsed / 1e6),
        firstPass: { p50: pct(cold, 50), p95: pct(cold, 95), max: Math.max(...cold) },
        secondPass: { p50: pct(hot, 50), p95: pct(hot, 95), max: Math.max(...hot) },
        slowest: labelled.sort((x, y) => y[1] - x[1]).slice(0, 8).map(([q, ms]) => `${q} ${ms.toFixed(1)}`),
        legacyRendererScan: { p50: pct(legacy, 50), p95: pct(legacy, 95), max: Math.max(...legacy) },
      };
      console.log('EVIDENCE BENCH', JSON.stringify(report, (_k, v) => (typeof v === 'number' ? Math.round(v * 10) / 10 : v), 2));
      expect(st.rows).toBeGreaterThan(190_000);
      await warm.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

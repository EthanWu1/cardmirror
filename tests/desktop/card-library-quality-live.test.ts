/**
 * Opt-in live numbers for the card library's result quality on a real
 * OpenEv zip (CM_LIVE_LIBRARY=1). The zip is only read: it is copied into a
 * temp userData folder, as the app does. Needs the worker bundle:
 * `node apps/desktop/scripts/build-file-index-service.cjs`.
 *
 *   CM_LIVE_LIBRARY=1 npx vitest run tests/desktop/card-library-quality-live.test.ts
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createCardLibraryCore } from '../../apps/desktop/src/card-library/core.js';
import { createCardPool } from '../../apps/desktop/src/card-library/pool.js';

const LIVE = process.env['CM_LIVE_LIBRARY'] === '1';
const ZIP = process.env['CM_LIVE_LIBRARY_ZIP'] ?? path.join(os.homedir(), 'OneDrive', 'Desktop', 'verba', 'imports', 'openev-2025.zip');
const WORKER = path.resolve(__dirname, '../../apps/desktop/dist/card-library-worker.cjs');
const QUERIES = ['nuclear war causes extinction', 'nuclear war', 'economic growth', 'climate change', 'deterrence', 'capitalism'];

describe.skipIf(!LIVE)('card library result quality (live, OpenEv)', () => {
  it(
    'prints shown counts, duplicate groups, strict share and samples',
    async () => {
      const before = fs.statSync(ZIP);
      const dataDir = process.env['CM_LIVE_LIBRARY_DATA'] ?? fs.mkdtempSync(path.join(os.tmpdir(), 'cm-cardlib-q-'));
      const size = Math.max(1, Math.min(os.cpus().length - 2, 3));
      const pool = createCardPool(WORKER, size, { timeoutMs: 90_000 });
      const core = createCardLibraryCore({ dataDir, extract: pool.extract, cardJson: pool.card, concurrency: size });
      const lines: string[] = [];
      try {
        await core.ready;
        if (core.status().sources.length === 0) expect((await core.addPaths([ZIP])).errors).toEqual([]);
        const t0 = performance.now();
        await core.idle();
        lines.push(`index/upgrade time: ${((performance.now() - t0) / 1000).toFixed(1)} s`);
        const st = core.status() as unknown as Record<string, unknown>;
        lines.push(`cards read: ${String(st['cards'])}, distinct bodies: ${String(st['unique'])}, groups: ${String(st['groups'] ?? 'n/a')}`);
        let qid = 1;
        let strictSum = 0;
        let allSum = 0;
        for (const q of QUERIES) {
          const strict = await core.query('live', { qid: qid++, query: q, limit: 30 });
          const all = await core.query('live', { qid: qid++, query: q, limit: 30, all: true });
          strictSum += strict.total;
          allSum += all.total;
          lines.push(`"${q}": ${strict.total} shown (strict), ${all.total} with show all, ${strict.tookMs.toFixed(0)} ms`);
        }
        lines.push(`hidden by strict mode over these queries: ${allSum ? (100 * (1 - strictSum / allSum)).toFixed(1) : 0}%`);
        const r = await core.query('live', { qid: qid++, query: 'nuclear war', limit: 60 });
        const seen = new Map<string, number>();
        for (const h of r.hits) {
          const k = `${h.shortCite}|${h.tag.toLowerCase().slice(0, 40)}`;
          seen.set(k, (seen.get(k) ?? 0) + 1);
        }
        lines.push(`"nuclear war" top 60: ${[...seen.values()].filter((n) => n > 1).length} same short cite + tag repeated`);
        const starr = await core.query('live', { qid: qid++, query: 'Starr', limit: 60, all: true });
        for (const h of starr.hits.filter((x) => /extinct|existential/i.test(x.tag)).slice(0, 6)) {
          lines.push(`starr: ${h.tag.slice(0, 70)} | ${h.shortCite} | teams ${h.teams}`);
        }
        const x = await core.query('live', { qid: qid++, query: 'nuclear war causes extinction', limit: 10 });
        for (const h of x.hits.slice(0, 5)) {
          const hh = h as unknown as Record<string, unknown>;
          lines.push(`sample tag: ${h.tag}`);
          lines.push(`  cite: ${h.cite.slice(0, 260)}`);
          if (hh['citeRaw']) lines.push(`  raw:  ${String(hh['citeRaw']).slice(0, 260)}`);
          lines.push(`  quality ${String(hh['quality'] ?? 'n/a')}, teams ${h.teams}`);
        }
        const stance = (core as unknown as { stance?: (s: string, p: unknown) => Promise<{ tookMs?: number; scored?: number }> }).stance;
        if (stance && process.env['CM_LIVE_STANCE_DIR']) {
          const sr = await stance.call(core, 'live', { qid: qid - 1 });
          lines.push(`stance: ${String(sr.scored)} pairs in ${String(sr.tookMs?.toFixed(0))} ms`);
        }
        console.log(lines.join('\n'));
      } finally {
        await core.close();
        await pool.close();
        if (!process.env['CM_LIVE_LIBRARY_DATA']) fs.rmSync(dataDir, { recursive: true, force: true });
      }
      const after = fs.statSync(ZIP);
      expect(after.size).toBe(before.size);
      expect(after.mtimeMs).toBe(before.mtimeMs);
    },
    60 * 60_000,
  );
});

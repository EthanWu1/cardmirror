/**
 * Opt-in live check of the card library on a real OpenEv zip. Runs only
 * with CM_LIVE_LIBRARY=1. The zip is only read (copied into a temp
 * userData folder, as the app does); nothing in its folder is changed.
 * Needs the worker bundle: `node apps/desktop/scripts/build-file-index-service.cjs`.
 *
 *   CM_LIVE_LIBRARY=1 npx vitest run tests/desktop/card-library-live.test.ts
 *   (CM_LIVE_LIBRARY_ZIP=<path> picks another zip)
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

describe.skipIf(!LIVE)('card library live (OpenEv)', () => {
  it(
    'indexes a real OpenEv zip and searches it',
    async () => {
      expect(fs.existsSync(ZIP)).toBe(true);
      expect(fs.existsSync(WORKER)).toBe(true);
      const before = fs.statSync(ZIP);
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-cardlib-live-'));
      const size = Math.max(1, Math.min(os.cpus().length - 2, 3));
      const pool = createCardPool(WORKER, size, { timeoutMs: 90_000 });
      const core = createCardLibraryCore({ dataDir, extract: pool.extract, cardJson: pool.card, concurrency: size });
      try {
        const t0 = performance.now();
        const added = await core.addPaths([ZIP]);
        expect(added.errors).toEqual([]);
        await core.idle();
        const took = performance.now() - t0;
        // Disk usage is measured in the background after the first ask.
        core.status();
        await new Promise((r) => setTimeout(r, 500));
        const st = core.status();
        const src = st.sources[0]!;
        // Warm search: once to load, then timed.
        await core.query('live', { qid: 1, query: 'nuclear deterrence', limit: 30 });
        const t1 = performance.now();
        const res = await core.query('live', { qid: 2, query: 'economic growth', limit: 30 });
        const searchMs = performance.now() - t1;
        const samples = res.hits.slice(0, 3).map((h) => `${h.tag.slice(0, 90)} | ${h.cite.slice(0, 110)} | ${h.teams} teams`);
        const card = res.hits[0] ? await core.card(res.hits[0].id, res.hits[0].tag) : null;
        console.log(
          [
            `zip: ${ZIP} (${(before.size / 1024 ** 2).toFixed(1)} MB)`,
            `files: ${src.files} read, ${src.filesFailed} failed`,
            `cards read: ${st.cards}, distinct: ${st.unique}`,
            `index time: ${(took / 1000).toFixed(1)} s`,
            `disk: ${(st.diskBytes / 1024 ** 2).toFixed(1)} MB`,
            `search "economic growth": ${res.total} visible, ${searchMs.toFixed(1)} ms warm`,
            ...samples.map((s) => `sample: ${s}`),
            `insert read-back: ${card?.json ? 'ok' : card?.error}`,
          ].join('\n'),
        );
        expect(st.unique).toBeGreaterThan(1000);
        expect(searchMs).toBeLessThan(300);
        expect(card?.json).toBeTruthy();
      } finally {
        await core.close();
        await pool.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
      }
      // The source zip is untouched.
      const after = fs.statSync(ZIP);
      expect(after.size).toBe(before.size);
      expect(after.mtimeMs).toBe(before.mtimeMs);
    },
    60 * 60_000,
  );
});

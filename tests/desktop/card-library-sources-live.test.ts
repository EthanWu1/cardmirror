/**
 * Opt-in live check of "Sources teams already cut" on a real OpenEv zip, and
 * of one OpenAlex author lookup and one citing-works lookup. Runs only with
 * CM_LIVE_SOURCES=1. The zip is only read (the core copies it into a temp
 * userData folder); nothing in its folder is changed. OpenAlex is asked
 * with Node's fetch (no key, no email, nothing about the user).
 * Needs the worker bundle: `node apps/desktop/scripts/build-file-index-service.cjs`.
 *
 *   CM_LIVE_SOURCES=1 npx vitest run tests/desktop/card-library-sources-live.test.ts
 *   (CM_LIVE_LIBRARY_ZIP=<path> picks another zip, CM_LIVE_QUERY another query)
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createCardLibraryCore } from '../../apps/desktop/src/card-library/core.js';
import { createCardPool } from '../../apps/desktop/src/card-library/pool.js';
import { RateLimiter, newHandle } from '../../src/editor/research/research-api.js';
import { findAuthor, newestCiting, worksOfAuthor } from '../../src/editor/research/author-works.js';
import type { Fetcher } from '../../src/editor/card-resolve.js';

const LIVE = process.env['CM_LIVE_SOURCES'] === '1';
const ZIP = process.env['CM_LIVE_LIBRARY_ZIP'] ?? path.join(os.homedir(), 'OneDrive', 'Desktop', 'verba', 'imports', 'openev-2025.zip');
const QUERY = process.env['CM_LIVE_QUERY'] ?? 'nuclear war causes extinction';
const WORKER = path.resolve(__dirname, '../../apps/desktop/dist/card-library-worker.cjs');

const nodeFetch: Fetcher = async (url) => {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
    return { ok: r.ok, status: r.status, kind: 'json', text: await r.text() };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
};

describe.skipIf(!LIVE)('card library sources live (OpenEv)', () => {
  it(
    'ranks the sources teams cut for a real query, then asks OpenAlex',
    async () => {
      expect(fs.existsSync(ZIP)).toBe(true);
      expect(fs.existsSync(WORKER)).toBe(true);
      const before = fs.statSync(ZIP);
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-cardlib-sources-live-'));
      const size = Math.max(1, Math.min(os.cpus().length - 2, 3));
      const pool = createCardPool(WORKER, size, { timeoutMs: 90_000 });
      const core = createCardLibraryCore({ dataDir, extract: pool.extract, cardJson: pool.card, concurrency: size });
      const lines: string[] = [];
      try {
        const t0 = performance.now();
        expect((await core.addPaths([ZIP])).errors).toEqual([]);
        await core.idle();
        lines.push(`indexed ${core.status().unique} distinct cards in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
        const q = await core.query('live', { qid: 1, query: QUERY, limit: 30 });
        const t1 = performance.now();
        const src = await core.sources('live', { qid: 1, limit: 10 });
        const ms = performance.now() - t1;
        lines.push(`query "${QUERY}": ${q.total} matching cards; sources: ${src.total} from ${src.scanned} cards${src.capped ? ' (capped)' : ''} in ${ms.toFixed(0)} ms`);
        src.sources.forEach((s, i) =>
          lines.push(`${i + 1}. ${s.teams} teams / ${s.cards} cards | ${s.title || '(no title)'} | ${s.publication} | ${s.author}${s.quals ? ` (${s.quals.slice(0, 60)})` : ''} | ${s.year || ''} | ${s.url.slice(0, 80)}`),
        );
        expect(src.cancelled).toBe(false);
        expect(src.sources.length).toBeGreaterThan(0);
        const shown = await core.sourceCards('live', { qid: 1, key: src.sources[0]!.key, limit: 50 });
        lines.push(`Show its cards (#1): ${shown.total} cards`);
        expect(shown.total).toBe(src.sources[0]!.cards);

        // One real OpenAlex author lookup and one citing-works lookup.
        const deps = { fetch: nodeFetch, limiter: new RateLimiter() };
        const lead = src.sources.find((s) => s.author && /\s/.test(s.author)) ?? src.sources[0]!;
        const ta = performance.now();
        const pick = await findAuthor({ name: lead.author, quals: lead.quals }, deps, newHandle());
        const works = pick.chosen ? await worksOfAuthor(pick.chosen.id, deps, newHandle()) : [];
        lines.push(
          `OpenAlex author "${lead.author}": ${pick.chosen ? `${pick.chosen.name} (${pick.chosen.institutions[0] ?? 'no institution'}), ${pick.sure ? 'sure' : `unsure, offered ${pick.candidates.map((c) => c.institutions[0] ?? '?').join(' / ')}`}` : 'none'}; ${works.length} works, newest ${works[0]?.date?.year ?? '-'}: ${works[0]?.title?.slice(0, 70) ?? '-'}; ${(performance.now() - ta).toFixed(0)} ms`,
        );
        const doi = src.sources.find((s) => s.doi)?.doi || works.find((w) => w.doi && w.citedBy > 0)?.doi || '10.1029/2006JD008235';
        const tc = performance.now();
        const citing = await newestCiting({ doi }, deps, newHandle());
        lines.push(`OpenAlex citing ${doi}: ${citing === null ? 'unknown work' : `${citing.length} works, newest ${citing[0]?.date?.year ?? '-'}: ${citing[0]?.title?.slice(0, 70) ?? '-'}`}; ${(performance.now() - tc).toFixed(0)} ms`);
        console.log(lines.join('\n'));
      } finally {
        await core.close();
        await pool.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
      }
      const after = fs.statSync(ZIP);
      expect(after.size).toBe(before.size);
      expect(after.mtimeMs).toBe(before.mtimeMs);
    },
    60 * 60_000,
  );
});

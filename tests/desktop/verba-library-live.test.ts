/**
 * Opt-in: searches the real Verba library, read-only. Runs only with
 * CM_LIVE_VERBA=1 (and CM_VERBA_DB, or Verba's usual place under the home
 * folder). Never writes: the library is opened with readOnly and
 * PRAGMA query_only, and this test checks the file's size and mtime are
 * unchanged.
 */
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { VerbaLibrary, defaultVerbaPath } from '../../apps/desktop/src/verba-library-core.js';

const live = process.env['CM_LIVE_VERBA'] === '1';
const file = process.env['CM_VERBA_DB'] || defaultVerbaPath(os.homedir());

describe.skipIf(!live)('Verba library (live, read-only)', () => {
  it('answers real searches, cold then warm', () => {
    expect(file, 'no library found; set CM_VERBA_DB').not.toBe('');
    const before = fs.statSync(file);
    const t0 = performance.now();
    const lib = new VerbaLibrary(file);
    const openMs = performance.now() - t0;
    try {
      const times: Record<string, number> = {};
      const counts: Record<string, number> = {};
      // CM_VERBA_QUERIES (comma-separated) tries other topics, e.g. ones not searched yet (cold pages).
      const extra = (process.env['CM_VERBA_QUERIES'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      for (const q of [...extra, 'nuclear deterrence', 'carbon tax', 'space colonization', 'federal jobs guarantee', 'carbon tax']) {
        const t = performance.now();
        const cards = lib.search(q);
        const ms = Math.round(performance.now() - t);
        const key = times[q] === undefined ? q : `${q} (again)`;
        times[key] = ms;
        counts[key] = cards.length;
        expect(cards.length).toBeGreaterThan(0);
        for (const c of cards) {
          expect(c.tag.length + c.bodyMarkdown.length).toBeGreaterThan(0);
        }
      }
      const prefix = performance.now();
      const typed = lib.search('nuclear deter', { prefix: true });
      times['prefix "nuclear deter"'] = Math.round(performance.now() - prefix);
      const loose = performance.now();
      const all = lib.search('carbon tax', { strict: false });
      times['carbon tax (show all)'] = Math.round(performance.now() - loose);
      expect(typed.length).toBeGreaterThan(0);
      expect(all.length).toBeGreaterThan(0);
      // eslint-disable-next-line no-console
      console.log('CM_LIVE_VERBA', JSON.stringify({ file, openMs: Math.round(openMs), times, counts, sample: lib.search('carbon tax').slice(0, 3).map((c) => ({ tag: c.tag, shortCite: c.shortCite, school: c.school, fullCite: c.fullCite, otherSchools: c.otherSchools })) }));
      expect(() => lib.__dbForTests().exec('CREATE TABLE cm_should_fail (x)')).toThrow();
    } finally {
      lib.close();
    }
    const after = fs.statSync(file);
    expect(after.size).toBe(before.size);
    expect(after.mtimeMs).toBe(before.mtimeMs);
  }, 120_000);
});

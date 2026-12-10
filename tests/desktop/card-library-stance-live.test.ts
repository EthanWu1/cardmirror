/**
 * Opt-in: the real "for my argument" model (CM_LIVE_STANCE=1). Downloads
 * the pinned NLI model (~96 MB, sha256-checked) into a temp folder (or
 * CM_LIVE_STANCE_DIR to keep it), runs it through the bundled stance worker
 * and checks three entailing and three contradicting pairs, then times 60
 * pairs. Needs the bundles: `node apps/desktop/scripts/build-file-index-service.cjs`.
 * All sentences are invented.
 *
 *   CM_LIVE_STANCE=1 npx vitest run tests/desktop/card-library-stance-live.test.ts
 */

import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createStanceScorer, stanceOf } from '../../apps/desktop/src/card-library/stance/stance.js';
import type { FetchLike } from '../../apps/desktop/src/evidence-index/semantic/download.js';

const LIVE = process.env['CM_LIVE_STANCE'] === '1';
const SEMANTIC = path.resolve(__dirname, '../../apps/desktop/dist/semantic');

const ENTAIL = [
  { premise: 'A nuclear war between the US and Russia would cause human extinction.', hypothesis: 'nuclear war causes extinction' },
  { premise: 'Tariffs raise consumer prices and slow economic growth.', hypothesis: 'tariffs hurt economic growth' },
  { premise: 'Warming above four degrees will end human civilization.', hypothesis: 'climate change threatens civilization' },
];
const CONTRADICT = [
  { premise: 'Nuclear war would not cause extinction; most of humanity survives.', hypothesis: 'nuclear war causes extinction' },
  { premise: 'Tariffs have no effect on economic growth.', hypothesis: 'tariffs hurt economic growth' },
  { premise: 'Deterrence never fails between nuclear powers.', hypothesis: 'deterrence fails' },
];

describe.skipIf(!LIVE)('stance model (live)', () => {
  it(
    'entails, contradicts, and scores 60 pairs quickly',
    async () => {
      const keep = process.env['CM_LIVE_STANCE_DIR'];
      const dir = keep ?? fs.mkdtempSync(path.join(os.tmpdir(), 'cm-stance-'));
      const scorer = createStanceScorer({
        dataDir: dir,
        workerPath: path.join(SEMANTIC, 'stance-worker.cjs'),
        wasmDir: SEMANTIC,
        fetch: globalThis.fetch as unknown as FetchLike,
        threads: Math.max(1, Math.min(os.cpus().length - 1, 4)),
      });
      try {
        expect(await scorer.score(ENTAIL)).toBeNull();
        await scorer.download();
        const st = await scorer.status();
        expect(st.error).toBeUndefined();
        expect(st.installed).toBe(true);
        const scores = (await scorer.score([...ENTAIL, ...CONTRADICT]))!;
        const lines = scores.map((s, i) => `e ${s.entail.toFixed(2)} c ${s.contradict.toFixed(2)} n ${s.neutral.toFixed(2)} | ${[...ENTAIL, ...CONTRADICT][i]!.premise}`);
        console.log(lines.join('\n'));
        scores.slice(0, 3).forEach((s) => expect(stanceOf(s)).toBe('for'));
        scores.slice(3).forEach((s) => expect(stanceOf(s)).toBe('against'));

        const sixty = Array.from({ length: 60 }, (_, i) => ({ ...[...ENTAIL, ...CONTRADICT][i % 6]!, premise: `${[...ENTAIL, ...CONTRADICT][i % 6]!.premise} (${i})` }));
        const t0 = performance.now();
        const out = await scorer.score(sixty);
        const ms = performance.now() - t0;
        console.log(`60 pairs: ${ms.toFixed(0)} ms`);
        expect(out).toHaveLength(60);
        expect(ms).toBeLessThan(1500);
      } finally {
        await scorer.close();
        if (!keep) fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    15 * 60_000,
  );
});

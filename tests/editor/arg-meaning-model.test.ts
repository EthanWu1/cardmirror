/**
 * Argument recognition with the REAL meaning model (all-MiniLM-L6-v2 int8,
 * the Meaning-search model). Skipped unless the model is in the gitignored
 * dev folder (.semantic-models/<id>@<rev>/) and apps/desktop has
 * onnxruntime-web, like tests/desktop/semantic-model.test.ts. No network.
 *
 * Measured 2026-12-08 at the chip threshold (keywords only -> with meaning):
 *   blind dev      95.7/96.1/2.5/99.6 -> 96.1/96.5/2.5/99.6
 *   blind holdout  95.0/93.5/5.4/97.6 -> 95.0/93.5/5.4/99.2
 *   (precision / recall / false chips / top-3 recall, %)
 *   paraphrase set top-3 recall 25.0 -> 37.5 (meaning-only matches rank
 *   in the answer list but never make a chip).
 */
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { createOrtEmbedder, type Embedder, type OrtLike } from '../../apps/desktop/src/evidence-index/semantic/embedder.js';
import { parseVocab } from '../../apps/desktop/src/evidence-index/semantic/wordpiece.js';
import { DEFAULT_SEMANTIC_MODEL, devModelDir } from '../../apps/desktop/src/evidence-index/semantic/model-spec.js';
import { ARG_LIBRARY } from '../../src/editor/flow/arg-library/index.js';
import { ARG_SHOW_THRESHOLD, buildArgIndex, matchArguments } from '../../src/editor/flow/flow-arg-match.js';
import { argMeaningQuery, argMeaningScores, argMeaningTexts } from '../../src/editor/flow/flow-arg-meaning.js';
import { ARG_EVAL_CASES, type ArgEvalCase } from './fixtures/arg-eval/cases.js';
import { evaluateArgCases } from './fixtures/arg-eval/metrics.js';
import { ARG_PARAPHRASE_CASES } from './fixtures/arg-paraphrase.js';

const REPO = path.resolve(__dirname, '..', '..');
const DESKTOP = path.join(REPO, 'apps', 'desktop');
const SPEC = DEFAULT_SEMANTIC_MODEL;
const MODEL_DIR = devModelDir(REPO, SPEC);

function loadOrt(): OrtLike | null {
  try {
    return createRequire(path.join(DESKTOP, 'package.json'))('onnxruntime-web') as OrtLike;
  } catch {
    return null;
  }
}
const ort = loadOrt();
const haveModel =
  !!ort && fs.existsSync(path.join(MODEL_DIR, SPEC.model.name)) && fs.existsSync(path.join(MODEL_DIR, SPEC.vocab.name));

async function makeEmbedder(): Promise<Embedder> {
  const req = createRequire(path.join(DESKTOP, 'package.json'));
  ort!.env.wasm.numThreads = 1;
  ort!.env.wasm.wasmPaths = `${pathToFileURL(path.dirname(req.resolve('onnxruntime-web/ort-wasm-simd-threaded.wasm'))).href}/`;
  return createOrtEmbedder({
    ort: ort!,
    model: fs.readFileSync(path.join(MODEL_DIR, SPEC.model.name)),
    vocab: parseVocab(fs.readFileSync(path.join(MODEL_DIR, SPEC.vocab.name), 'utf8')),
    dim: SPEC.dim,
    maxTokens: SPEC.maxTokens,
  });
}

describe.skipIf(!haveModel)('argument recognition with the real meaning model', () => {
  it('meaning never costs chip precision and lifts top-3 recall', async () => {
    const emb = await makeEmbedder();
    const index = buildArgIndex(ARG_LIBRARY);
    const { texts, owner } = argMeaningTexts(index);
    const lib = { model: SPEC.id, vectors: await emb.embed(texts), owner };
    const byId = new Map(ARG_LIBRARY.map((p) => [p.id, p]));
    const para: ArgEvalCase[] = ARG_PARAPHRASE_CASES.map(([text, sheetName, side, expect]) => ({ text, sheetName, side, expect }));
    const all = [...ARG_EVAL_CASES, ...para];
    const queries = all.map((c) => argMeaningQuery(c.text));
    const vectors = await emb.embed(queries);
    const meaning = new Map(all.map((c, i) => [c.text, argMeaningScores(index, lib, vectors[i]!)]));
    await emb.close();

    const run = (cases: ArgEvalCase[], withMeaning: boolean) =>
      evaluateArgCases(
        cases,
        (c) =>
          matchArguments(
            index,
            { text: c.text, sheetName: c.sheetName, side: c.side, parents: c.parents },
            { minConfidence: 0, ...(withMeaning ? { meaning: meaning.get(c.text) } : {}) },
          ).map((m) => ({ id: m.pattern.id, confidence: m.confidence })),
        (id) => byId.get(id)?.family,
        ARG_SHOW_THRESHOLD,
      );
    const kw = run(ARG_EVAL_CASES, false);
    const mn = run(ARG_EVAL_CASES, true);
    const fmt = (s: { precision: number; recall: number; falseChipRate: number; top3Recall: number }): string =>
      [s.precision, s.recall, s.falseChipRate, s.top3Recall].map((x) => (x * 100).toFixed(1)).join('/');
    console.log(`[arg meaning] dev ${fmt(kw.dev)} -> ${fmt(mn.dev)}; holdout ${fmt(kw.holdout)} -> ${fmt(mn.holdout)}`);
    for (const split of ['dev', 'holdout'] as const) {
      expect(mn[split].precision).toBeGreaterThanOrEqual(kw[split].precision - 0.01);
      expect(mn[split].falseChipRate).toBeLessThanOrEqual(kw[split].falseChipRate + 0.011);
      expect(mn[split].top3Recall).toBeGreaterThanOrEqual(kw[split].top3Recall);
    }
    // All paraphrase cases are in one split here ("all").
    const pk = run(para, false).all;
    const pm = run(para, true).all;
    console.log(`[arg meaning] paraphrase ${fmt(pk)} -> ${fmt(pm)}`);
    expect(pm.top3Recall).toBeGreaterThan(pk.top3Recall);
    expect(pm.falseChipRate).toBeLessThanOrEqual(pk.falseChipRate);
  }, 300_000);
});

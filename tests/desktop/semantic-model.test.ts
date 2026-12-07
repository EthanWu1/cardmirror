/**
 * Meaning search with the REAL model (all-MiniLM-L6-v2 int8, ONNX via
 * onnxruntime-web). Skipped unless the model files are in the gitignored
 * dev folder (.semantic-models/<id>@<rev>/) and apps/desktop has
 * onnxruntime-web installed — no test here touches the network.
 *
 *   - the threshold separates paraphrases from other topics (fixture);
 *   - int8 recall@10 vs float >= 0.95 on model vectors;
 *   - the bundled embed worker (when built) matches the in-process path;
 *   - throughput / latency figures are logged for the record.
 */

import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { createOrtEmbedder, type Embedder, type OrtLike } from '../../apps/desktop/src/evidence-index/semantic/embedder.js';
import { parseVocab } from '../../apps/desktop/src/evidence-index/semantic/wordpiece.js';
import { DEFAULT_SEMANTIC_MODEL, devModelDir } from '../../apps/desktop/src/evidence-index/semantic/model-spec.js';
import { DEFAULT_MIN_SCORE } from '../../apps/desktop/src/evidence-index/semantic/engine.js';
import { topK, quantizeInto, type VectorArena } from '../../apps/desktop/src/evidence-index/semantic/vector-search.js';
import { startEmbedWorker } from '../../apps/desktop/src/evidence-index/semantic/workers.js';
import { rng, VOCAB } from './_evidence-fixture.js';
import { clusteredVectors } from './_semantic-fixture.js';

const REPO = path.resolve(__dirname, '..', '..');
const SPEC = DEFAULT_SEMANTIC_MODEL;
const MODEL_DIR = devModelDir(REPO, SPEC);
const DESKTOP = path.join(REPO, 'apps', 'desktop');
const WORKER = path.join(DESKTOP, 'dist', 'semantic', 'embed-worker.cjs');

function loadOrt(): OrtLike | null {
  try {
    return createRequire(path.join(DESKTOP, 'package.json'))('onnxruntime-web') as OrtLike;
  } catch {
    return null;
  }
}

const ort = loadOrt();
const haveModel =
  !!ort &&
  fs.existsSync(path.join(MODEL_DIR, SPEC.model.name)) &&
  fs.existsSync(path.join(MODEL_DIR, SPEC.vocab.name));

const dot = (a: Float32Array, b: Float32Array): number => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
};

let embedderP: Promise<Embedder> | null = null;
function embedder(): Promise<Embedder> {
  embedderP ??= (() => {
    const o = ort!;
    o.env.wasm.numThreads = 1;
    const dist = path.dirname(createRequire(path.join(DESKTOP, 'package.json')).resolve('onnxruntime-web/ort-wasm-simd-threaded.wasm'));
    o.env.wasm.wasmPaths = `${pathToFileURL(dist).href}/`;
    return createOrtEmbedder({
      ort: o,
      model: fs.readFileSync(path.join(MODEL_DIR, SPEC.model.name)),
      vocab: parseVocab(fs.readFileSync(path.join(MODEL_DIR, SPEC.vocab.name), 'utf8')),
      dim: SPEC.dim,
      maxTokens: SPEC.maxTokens,
    });
  })();
  return embedderP;
}

/** Card-shaped texts from the debate vocabulary (tag \n cite \n body). */
function cardTexts(n: number, seed: number): string[] {
  const r = rng(seed);
  const words = (k: number): string =>
    Array.from({ length: k }, () => VOCAB[Math.floor(r() * VOCAB.length)]!).join(' ');
  return Array.from({ length: n }, () => `${words(6)}\n${words(5)}\n${words(50)}`);
}

describe.skipIf(!haveModel)('Meaning search with the real model', () => {
  it('the cosine threshold keeps paraphrases and drops other topics', async () => {
    const fx = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'fixtures', 'semantic-threshold.json'), 'utf8'),
    ) as { queries: Array<{ q: string; rel: string[]; irr: string[] }> };
    const e = await embedder();
    for (const { q, rel, irr } of fx.queries) {
      const [qv, ...vs] = await e.embed([q, ...rel, ...irr]);
      rel.forEach((t, i) => expect(dot(qv!, vs[i]!), `${q} ~ ${t}`).toBeGreaterThanOrEqual(DEFAULT_MIN_SCORE));
      irr.forEach((t, i) => expect(dot(qv!, vs[rel.length + i]!), `${q} !~ ${t}`).toBeLessThan(DEFAULT_MIN_SCORE));
    }
  }, 60_000);

  it('int8 recall@10 against float is >= 0.95 on model vectors', async () => {
    const e = await embedder();
    const docs = await e.embed(cardTexts(400, 21));
    const queries = await e.embed(cardTexts(30, 22).map((t) => t.split('\n')[0]!));
    const dim = SPEC.dim;
    const arena: VectorArena = {
      dim,
      used: docs.length,
      vecs: new Int8Array(docs.length * dim),
      scales: new Float32Array(docs.length),
      live: new Uint8Array(docs.length).fill(1),
    };
    docs.forEach((d, i) => (arena.scales[i] = quantizeInto(d, arena.vecs, i * dim)));
    let hit = 0;
    for (const q of queries) {
      const exact = new Set(
        docs
          .map((d, i) => ({ i, s: dot(q, d) }))
          .sort((a, b) => b.s - a.s)
          .slice(0, 10)
          .map((x) => x.i),
      );
      for (const s of topK(arena, q, 10, -1)!.slots) if (exact.has(s)) hit++;
    }
    const recall = hit / (queries.length * 10);
    console.log(`[semantic] int8 recall@10 on model vectors: ${recall.toFixed(3)}`);
    expect(recall).toBeGreaterThanOrEqual(0.95);
  }, 120_000);

  it.skipIf(!fs.existsSync(WORKER))('the bundled embed worker matches the in-process embedder; throughput', async () => {
    const texts = cardTexts(96, 31);
    const inProc = await (await embedder()).embed(texts.slice(0, 8));
    const t0 = performance.now();
    const w = await startEmbedWorker(WORKER, {
      modelPath: path.join(MODEL_DIR, SPEC.model.name),
      vocabPath: path.join(MODEL_DIR, SPEC.vocab.name),
      wasmDir: path.dirname(WORKER),
      threads: 2,
      dim: SPEC.dim,
      maxTokens: SPEC.maxTokens,
    });
    const loadMs = performance.now() - t0;
    try {
      const t1 = performance.now();
      const vecs = await w.embed(texts, 0);
      const bgMs = performance.now() - t1;
      for (let i = 0; i < 8; i++) expect(dot(vecs[i]!, inProc[i]!)).toBeGreaterThan(0.999);
      const t2 = performance.now();
      const bg = w.embed(texts, 0);
      const qv = await w.embed(['does warming cause extinction'], 1);
      const queryMs = performance.now() - t2;
      await bg;
      expect(qv[0]!.length).toBe(SPEC.dim);
      console.log(
        `[semantic] worker load ${loadMs.toFixed(0)} ms; ${texts.length} card texts in ${bgMs.toFixed(0)} ms ` +
          `(${((texts.length * 1000) / bgMs).toFixed(0)} cards/s, 2 threads); query embed while busy ${queryMs.toFixed(0)} ms`,
      );
    } finally {
      await w.close();
    }
  }, 120_000);

  it('logs brute-force top-k latency at 50k and 200k vectors', () => {
    for (const n of [50_000, 200_000]) {
      const dim = SPEC.dim;
      const base = clusteredVectors(1000, 41, 40, dim);
      const arena: VectorArena = {
        dim,
        used: n,
        vecs: new Int8Array(n * dim),
        scales: new Float32Array(n),
        live: new Uint8Array(n).fill(1),
      };
      for (let i = 0; i < n; i++) arena.scales[i] = quantizeInto(base[i % base.length]!, arena.vecs, i * dim);
      const q = clusteredVectors(1, 42, 40, dim)[0]!;
      topK(arena, q, 100, DEFAULT_MIN_SCORE); // warm
      const t0 = performance.now();
      for (let r = 0; r < 5; r++) topK(arena, q, 100, DEFAULT_MIN_SCORE);
      console.log(`[semantic] top-100 over ${n} vectors: ${((performance.now() - t0) / 5).toFixed(1)} ms`);
    }
  }, 120_000);
});

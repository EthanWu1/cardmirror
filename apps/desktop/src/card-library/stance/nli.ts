/**
 * Natural language inference (entailment) with onnxruntime-web: premise
 * and hypothesis -> probabilities of contradiction / entailment / neutral,
 * for the card library's "for my argument" filter. The ort module is
 * injected (the stance worker passes the bundled onnxruntime-web; the
 * opt-in model test imports it directly).
 */

import type { OrtLike } from '../../evidence-index/semantic/embedder.js';
import { encodePair, type UnigramTokenizer } from './unigram.js';
import { NLI_LABELS } from './model.js';

export interface NliScore {
  entail: number;
  contradict: number;
  neutral: number;
}

export interface Nli {
  score(pairs: ReadonlyArray<{ premise: string; hypothesis: string }>): Promise<NliScore[]>;
  close(): Promise<void>;
}

export interface OrtNliOptions {
  ort: OrtLike;
  model: Uint8Array;
  tokenizer: UnigramTokenizer;
  /** Pairs per ONNX run (similar lengths grouped). Default 16. */
  batch?: number;
  maxTokens?: number;
}

function softmax(x: number[]): number[] {
  const m = Math.max(...x);
  const e = x.map((v) => Math.exp(v - m));
  const s = e.reduce((a, b) => a + b, 0);
  return e.map((v) => v / s);
}

/** Label probabilities from one row of logits (label order: model.ts). */
export function scoreFromLogits(logits: number[]): NliScore {
  const p = softmax(logits);
  return { contradict: p[NLI_LABELS.contradiction]!, entail: p[NLI_LABELS.entailment]!, neutral: p[NLI_LABELS.neutral]! };
}

export async function createOrtNli(opts: OrtNliOptions): Promise<Nli> {
  const { ort, tokenizer } = opts;
  const batch = Math.max(1, opts.batch ?? 16);
  const maxTokens = opts.maxTokens ?? 128;
  const session = await ort.InferenceSession.create(opts.model, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
  const wantsTypes = session.inputNames.includes('token_type_ids');

  async function run(rows: number[][]): Promise<NliScore[]> {
    const B = rows.length;
    const T = Math.max(...rows.map((r) => r.length));
    const ids = new BigInt64Array(B * T);
    const mask = new BigInt64Array(B * T);
    const types = new BigInt64Array(B * T);
    for (let b = 0; b < B; b++) {
      const row = rows[b]!;
      const firstSep = row.indexOf(tokenizer.sep);
      for (let t = 0; t < T; t++) {
        ids[b * T + t] = BigInt(t < row.length ? row[t]! : tokenizer.pad);
        mask[b * T + t] = t < row.length ? 1n : 0n;
        types[b * T + t] = t < row.length && t > firstSep ? 1n : 0n;
      }
    }
    const feeds: Record<string, unknown> = {
      input_ids: new ort.Tensor('int64', ids, [B, T]),
      attention_mask: new ort.Tensor('int64', mask, [B, T]),
    };
    if (wantsTypes) feeds['token_type_ids'] = new ort.Tensor('int64', types, [B, T]);
    const out = await session.run(feeds);
    const logits = (out['logits'] ?? Object.values(out)[0])!;
    const data = logits.data as Float32Array;
    const L = logits.dims[1] ?? 3;
    const res: NliScore[] = [];
    for (let b = 0; b < B; b++) res.push(scoreFromLogits(Array.from(data.subarray(b * L, b * L + L))));
    return res;
  }

  return {
    async score(pairs) {
      const rows = pairs.map((p) => encodePair(tokenizer, p.premise, p.hypothesis, maxTokens));
      const order = rows.map((_r, i) => i).sort((a, b) => rows[a]!.length - rows[b]!.length);
      const out = new Array<NliScore>(pairs.length);
      for (let i = 0; i < order.length; i += batch) {
        const group = order.slice(i, i + batch);
        const scores = await run(group.map((g) => rows[g]!));
        group.forEach((g, j) => (out[g] = scores[j]!));
      }
      return out;
    },
    async close() {
      await session.release?.();
    },
  };
}

/**
 * Sentence embeddings with onnxruntime-web (WASM): WordPiece ids -> BERT
 * encoder -> mean pooling over the attention mask -> L2 normalization
 * (the sentence-transformers recipe for all-MiniLM-L6-v2).
 *
 * The ort module is injected (the embed worker passes the bundled
 * onnxruntime-web; model-backed tests import it directly), so this file
 * holds no runtime wiring of its own.
 */

import { encodeForModel, type WordPieceVocab } from './wordpiece.js';
import { l2normalize } from './vector-search.js';

/** The slice of the onnxruntime-web API used here. */
export interface OrtLike {
  env: { wasm: { numThreads?: number; wasmPaths?: unknown; simd?: boolean; proxy?: boolean } };
  Tensor: new (type: 'int64', data: BigInt64Array, dims: readonly number[]) => unknown;
  InferenceSession: {
    create(model: Uint8Array, opts?: Record<string, unknown>): Promise<OrtSession>;
  };
}

export interface OrtSession {
  inputNames: readonly string[];
  run(feeds: Record<string, unknown>): Promise<Record<string, { data: unknown; dims: readonly number[] }>>;
  release?(): Promise<void>;
}

export interface Embedder {
  readonly dim: number;
  /** One normalized vector per text, in order. */
  embed(texts: readonly string[]): Promise<Float32Array[]>;
  close(): Promise<void>;
}

export interface OrtEmbedderOptions {
  ort: OrtLike;
  model: Uint8Array;
  vocab: WordPieceVocab;
  dim: number;
  maxTokens: number;
  /** Texts per ONNX run (inputs of similar length are grouped). Default
   *  1: the int8 model quantizes activations per tensor, so a batched
   *  vector depends slightly on its batch-mates and padding. */
  batch?: number;
}

export async function createOrtEmbedder(opts: OrtEmbedderOptions): Promise<Embedder> {
  const { ort, vocab, dim, maxTokens } = opts;
  const batch = Math.max(1, opts.batch ?? 1);
  const session = await ort.InferenceSession.create(opts.model, {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
  });
  const wantsTypes = session.inputNames.includes('token_type_ids');

  async function runBatch(ids: number[][]): Promise<Float32Array[]> {
    const B = ids.length;
    const T = Math.max(...ids.map((x) => x.length));
    const inputIds = new BigInt64Array(B * T);
    const mask = new BigInt64Array(B * T);
    for (let b = 0; b < B; b++) {
      const row = ids[b]!;
      for (let t = 0; t < row.length; t++) {
        inputIds[b * T + t] = BigInt(row[t]!);
        mask[b * T + t] = 1n;
      }
      for (let t = row.length; t < T; t++) inputIds[b * T + t] = BigInt(vocab.pad);
    }
    const feeds: Record<string, unknown> = {
      input_ids: new ort.Tensor('int64', inputIds, [B, T]),
      attention_mask: new ort.Tensor('int64', mask, [B, T]),
    };
    if (wantsTypes) feeds['token_type_ids'] = new ort.Tensor('int64', new BigInt64Array(B * T), [B, T]);
    const out = await session.run(feeds);
    const hidden = (out['last_hidden_state'] ?? Object.values(out)[0])!;
    const data = hidden.data as Float32Array;
    const H = hidden.dims[2] ?? dim;
    const vecs: Float32Array[] = [];
    for (let b = 0; b < B; b++) {
      const v = new Float32Array(H);
      const n = ids[b]!.length;
      for (let t = 0; t < n; t++) {
        const off = (b * T + t) * H;
        for (let h = 0; h < H; h++) v[h] = v[h]! + data[off + h]!;
      }
      for (let h = 0; h < H; h++) v[h] = v[h]! / Math.max(1, n);
      vecs.push(l2normalize(v));
    }
    return vecs;
  }

  return {
    dim,
    async embed(texts) {
      const ids = texts.map((t) => encodeForModel(t, vocab, maxTokens));
      // Group similar lengths so short texts are not padded to long ones.
      const order = ids.map((_x, i) => i).sort((a, b) => ids[a]!.length - ids[b]!.length);
      const out = new Array<Float32Array>(texts.length);
      for (let i = 0; i < order.length; i += batch) {
        const group = order.slice(i, i + batch);
        const vecs = await runBatch(group.map((g) => ids[g]!));
        group.forEach((g, j) => (out[g] = vecs[j]!));
      }
      return out;
    },
    async close() {
      await session.release?.();
    },
  };
}

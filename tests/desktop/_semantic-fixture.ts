/**
 * Shared fakes for the Meaning search tests (no network, no model):
 * clustered unit vectors, a fake model spec + fetch, and a deterministic
 * "embedder" whose similarity follows shared words (with a synonym table,
 * so a card can match a query that shares no keyword with it).
 */

import { createHash } from 'node:crypto';
import { rng } from './_evidence-fixture.js';
import { l2normalize } from '../../apps/desktop/src/evidence-index/semantic/vector-search.js';
import type { FetchLike } from '../../apps/desktop/src/evidence-index/semantic/download.js';
import type { SemanticModelSpec } from '../../apps/desktop/src/evidence-index/semantic/model-spec.js';
import type { EmbedHandle } from '../../apps/desktop/src/evidence-index/semantic/workers.js';

export const DIM = 384;

/** Clustered unit vectors (topics + noise), like sentence embeddings. */
export function clusteredVectors(n: number, seed: number, topics = 40, dim = DIM): Float32Array[] {
  const r = rng(seed);
  const gauss = (): number => {
    const u = Math.max(1e-9, r());
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r());
  };
  const centers = Array.from({ length: topics }, () => l2normalize(Float32Array.from({ length: dim }, gauss)));
  return Array.from({ length: n }, () => {
    const c = centers[Math.floor(r() * topics)]!;
    const spread = 0.6 + r() * 0.8;
    return l2normalize(Float32Array.from(c, (x) => x + (gauss() * spread) / Math.sqrt(dim)));
  });
}

const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

export function fakeSpec(model: Uint8Array, vocab: Uint8Array, dim = 8): SemanticModelSpec {
  return {
    id: 'fake-model',
    rev: 'abc123',
    dim,
    maxTokens: 16,
    licence: 'test',
    model: { name: 'model.onnx', url: 'https://example.test/model.onnx', sha256: sha(model), bytes: model.byteLength },
    vocab: { name: 'vocab.txt', url: 'https://example.test/vocab.txt', sha256: sha(vocab), bytes: vocab.byteLength },
  };
}

/** Serves `files` by URL; honours Range unless `ignoreRange`; can cut a
 *  response short after `cutAfter` bytes (a dropped connection). */
export function fakeFetch(
  files: Record<string, Uint8Array>,
  opts: { ignoreRange?: boolean; cutAfter?: number; log?: string[] } = {},
): FetchLike {
  return async (url, init) => {
    const body = files[url];
    if (!body) return { status: 404, ok: false, body: null };
    const range = init.headers['Range'];
    opts.log?.push(range ? `${url} ${range}` : url);
    let start = 0;
    let status = 200;
    if (range && !opts.ignoreRange) {
      start = Number(/bytes=(\d+)-/.exec(range)![1]);
      status = 206;
    }
    const cut = opts.cutAfter;
    async function* stream(): AsyncIterable<Uint8Array> {
      let sent = 0;
      for (let i = start; i < body!.byteLength; i += 1000) {
        const chunk = body!.subarray(i, Math.min(i + 1000, body!.byteLength));
        if (cut !== undefined && sent + chunk.byteLength > cut) throw new Error('connection reset');
        sent += chunk.byteLength;
        yield chunk;
      }
    }
    return { status, ok: true, body: stream() };
  };
}

export const bytes = (n: number, seed: number): Uint8Array =>
  Uint8Array.from({ length: n }, (_u, i) => (i * 31 + seed) & 255);

/** Words mapped to one concept, so meaning can match without keywords. */
const SYNONYMS: Record<string, string> = {
  warming: 'climate',
  climate: 'climate',
  heating: 'climate',
  extinction: 'die',
  kills: 'die',
  everyone: 'die',
  death: 'die',
  nuclear: 'nuke',
  atomic: 'nuke',
  war: 'war',
  conflict: 'war',
  economy: 'econ',
  recession: 'econ',
  gdp: 'econ',
};

function wordVec(word: string, dim: number): Float32Array {
  const h = createHash('sha1').update(SYNONYMS[word] ?? word).digest();
  const r = rng(h.readUInt32LE(0));
  return Float32Array.from({ length: dim }, () => r() - 0.5);
}

/** Bag-of-concepts embedding: sum of word vectors, normalized. */
export function fakeEmbed(text: string, dim = DIM): Float32Array {
  const v = new Float32Array(dim);
  for (const w of text.toLowerCase().split(/[^a-z]+/).filter((x) => x.length > 2)) {
    const wv = wordVec(w, dim);
    for (let i = 0; i < dim; i++) v[i] = v[i]! + wv[i]!;
  }
  return l2normalize(v);
}

export interface FakeEmbedder extends EmbedHandle {
  /** Texts embedded so far, in order (background and query). */
  calls: Array<{ texts: string[]; prio: 0 | 1 }>;
  failNext: boolean;
}

export function fakeEmbedder(dim = DIM): FakeEmbedder {
  const h: FakeEmbedder = {
    calls: [],
    failNext: false,
    async embed(texts, prio) {
      h.calls.push({ texts, prio });
      if (h.failNext) {
        h.failNext = false;
        throw new Error('model crashed');
      }
      await new Promise((r) => setImmediate(r));
      return texts.map((t) => fakeEmbed(t, dim));
    },
    async close() {},
  };
  return h;
}

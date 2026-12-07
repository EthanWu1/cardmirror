/**
 * worker_threads entry for Meaning search top-k (bundled to
 * dist/semantic/search-worker.cjs). The vectors live in SharedArrayBuffers
 * owned by the service (vector-store.ts): nothing is copied per query.
 *
 *   { type: 'arena', dim, vecs, scales, live, control }   (re)attach buffers
 *   { type: 'search', id, query, used, k, minScore }
 *     -> { id, ok, slots, scores } | { id, ok: true, cancelled: true }
 *
 * Cancellation: `control` is a shared Int32Array; control[0] holds the id
 * of the one search allowed to run. The scan checks it every few thousand
 * vectors and stops as soon as a newer search (or a cancel) replaced it.
 */

import { parentPort } from 'node:worker_threads';
import { topK, type VectorArena } from './vector-search.js';

interface ArenaMsg {
  type: 'arena';
  dim: number;
  vecs: SharedArrayBuffer;
  scales: SharedArrayBuffer;
  live: SharedArrayBuffer;
  control: SharedArrayBuffer;
}

interface SearchMsg {
  type: 'search';
  id: number;
  query: Float32Array;
  used: number;
  k: number;
  minScore: number;
}

let arena: VectorArena | null = null;
let control: Int32Array | null = null;

parentPort!.on('message', (m: ArenaMsg | SearchMsg) => {
  if (m.type === 'arena') {
    arena = {
      dim: m.dim,
      used: 0,
      vecs: new Int8Array(m.vecs),
      scales: new Float32Array(m.scales),
      live: new Uint8Array(m.live),
    };
    control = new Int32Array(m.control);
    return;
  }
  if (m.type !== 'search') return;
  if (!arena || !control) {
    parentPort!.postMessage({ id: m.id, ok: false, error: 'no arena' });
    return;
  }
  const ctl = control;
  const used = Math.min(m.used, arena.scales.length);
  const res = topK({ ...arena, used }, m.query, m.k, m.minScore, () => Atomics.load(ctl, 0) !== m.id);
  if (!res) parentPort!.postMessage({ id: m.id, ok: true, cancelled: true });
  else parentPort!.postMessage({ id: m.id, ok: true, slots: res.slots, scores: res.scores });
});

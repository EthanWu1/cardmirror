/**
 * Int8 vectors and brute-force top-k — pure functions shared by the search
 * worker (search-worker.ts) and its in-process fallback.
 *
 * Each stored vector is an L2-normalized embedding quantized symmetrically
 * to int8 with its own scale (max |x| / 127), so cosine(query, doc) ≈
 * scale * Σ q_i · d_i with the query kept in float.
 */

/** The shared vector arena (SharedArrayBuffer-backed when shared). */
export interface VectorArena {
  dim: number;
  /** Slots in use: [0, used). */
  used: number;
  vecs: Int8Array;
  scales: Float32Array;
  /** 1 = some live card uses this slot (only these are searched). */
  live: Uint8Array;
}

/** Quantize `v` into `out` at `outOff`; returns the scale. */
export function quantizeInto(v: Float32Array, out: Int8Array, outOff: number): number {
  let max = 0;
  for (let i = 0; i < v.length; i++) {
    const a = Math.abs(v[i]!);
    if (a > max) max = a;
  }
  if (max === 0) {
    out.fill(0, outOff, outOff + v.length);
    return 0;
  }
  const inv = 127 / max;
  for (let i = 0; i < v.length; i++) out[outOff + i] = Math.round(v[i]! * inv);
  return max / 127;
}

export function l2normalize(v: Float32Array): Float32Array {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i]! * v[i]!;
  const n = Math.sqrt(s);
  if (n > 0) for (let i = 0; i < v.length; i++) v[i] = v[i]! / n;
  return v;
}

export interface TopK {
  slots: Int32Array;
  scores: Float32Array;
}

/** The `k` best live slots with cosine >= `minScore`, best first. Calls
 *  `stop()` every `checkEvery` slots and returns null as soon as it says
 *  so (a newer query took over). */
export function topK(
  arena: VectorArena,
  query: Float32Array,
  k: number,
  minScore: number,
  stop: () => boolean = () => false,
  checkEvery = 4096,
): TopK | null {
  const { dim, used, vecs, scales, live } = arena;
  const heapSlots = new Int32Array(Math.max(1, k));
  const heapScores = new Float32Array(Math.max(1, k));
  let size = 0;
  // Min-heap on score: the root is the worst kept entry.
  const siftUp = (at: number): void => {
    while (at > 0) {
      const p = (at - 1) >> 1;
      if (heapScores[p]! <= heapScores[at]!) break;
      swap(at, p);
      at = p;
    }
  };
  const siftDown = (at: number): void => {
    for (;;) {
      const l = at * 2 + 1;
      const r = l + 1;
      let m = at;
      if (l < size && heapScores[l]! < heapScores[m]!) m = l;
      if (r < size && heapScores[r]! < heapScores[m]!) m = r;
      if (m === at) return;
      swap(at, m);
      at = m;
    }
  };
  const swap = (a: number, b: number): void => {
    const s = heapSlots[a]!;
    heapSlots[a] = heapSlots[b]!;
    heapSlots[b] = s;
    const t = heapScores[a]!;
    heapScores[a] = heapScores[b]!;
    heapScores[b] = t;
  };
  for (let slot = 0; slot < used; slot++) {
    if (slot % checkEvery === 0 && slot > 0 && stop()) return null;
    if (!live[slot]) continue;
    const off = slot * dim;
    let dot = 0;
    for (let i = 0; i < dim; i++) dot += query[i]! * vecs[off + i]!;
    const score = dot * scales[slot]!;
    if (score < minScore) continue;
    if (size < k) {
      heapSlots[size] = slot;
      heapScores[size] = score;
      siftUp(size++);
    } else if (score > heapScores[0]!) {
      heapSlots[0] = slot;
      heapScores[0] = score;
      siftDown(0);
    }
  }
  if (stop()) return null;
  const order = Array.from({ length: size }, (_u, i) => i).sort(
    (a, b) => heapScores[b]! - heapScores[a]! || heapSlots[a]! - heapSlots[b]!,
  );
  return {
    slots: Int32Array.from(order.map((i) => heapSlots[i]!)),
    scores: Float32Array.from(order.map((i) => heapScores[i]!)),
  };
}

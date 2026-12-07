/**
 * Meaning search storage and top-k: int8 quantization recall against
 * float, top-k correctness and cancellation, and the content-keyed vector
 * store's persistence (reopen, torn tail, compaction).
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DIM, clusteredVectors } from './_semantic-fixture.js';
import { topK } from '../../apps/desktop/src/evidence-index/semantic/vector-search.js';
import { VectorStore, cardKey } from '../../apps/desktop/src/evidence-index/semantic/vector-store.js';
import { inlineSearcher } from '../../apps/desktop/src/evidence-index/semantic/workers.js';

function floatTop(docs: Float32Array[], q: Float32Array, k: number): number[] {
  return docs
    .map((d, i) => {
      let s = 0;
      for (let j = 0; j < DIM; j++) s += d[j]! * q[j]!;
      return { i, s };
    })
    .sort((a, b) => b.s - a.s)
    .slice(0, k)
    .map((x) => x.i);
}

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-semvec-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function storeWith(docs: Float32Array[]): Promise<VectorStore> {
  const store = await VectorStore.open(tmp, DIM);
  docs.forEach((d, i) => {
    const slot = store.add(`k${i}`.padEnd(16, 'A'), d);
    store.arena.live[slot] = 1;
  });
  return store;
}

describe('int8 vectors', () => {
  it('recall@10 against float search is >= 0.95 on a clustered fixture', async () => {
    const docs = clusteredVectors(5000, 7);
    const queries = clusteredVectors(100, 8);
    const store = await storeWith(docs);
    let hit = 0;
    for (const q of queries) {
      const exact = new Set(floatTop(docs, q, 10));
      const got = topK(store.arena, q, 10, -1)!;
      for (const s of got.slots) if (exact.has(s)) hit++;
    }
    const recall = hit / (queries.length * 10);
    expect(recall).toBeGreaterThanOrEqual(0.95);
  });

  it('top-k honours the threshold and the live mask, best first', async () => {
    const docs = clusteredVectors(500, 3);
    const store = await storeWith(docs);
    const q = docs[42]!;
    const all = topK(store.arena, q, 5, -1)!;
    expect(all.slots[0]).toBe(42);
    for (let i = 1; i < all.scores.length; i++) expect(all.scores[i]!).toBeLessThanOrEqual(all.scores[i - 1]!);
    store.arena.live[42] = 0;
    expect(topK(store.arena, q, 5, -1)!.slots).not.toContain(42);
    const high = topK(store.arena, q, 50, 0.99)!;
    expect(high.slots.length).toBe(0);
  });

  it('a scan stops when told to (cancellation)', async () => {
    const store = await storeWith(clusteredVectors(20_000, 5));
    let checks = 0;
    const res = topK(store.arena, clusteredVectors(1, 6)[0]!, 10, -1, () => ++checks >= 2, 1000);
    expect(res).toBeNull();
    expect(checks).toBe(2); // stopped at the second check, not at the end
  });

  it('the in-process searcher drops a search a newer one replaced', async () => {
    const store = await storeWith(clusteredVectors(2000, 9));
    const s = inlineSearcher();
    s.setArena(store.arena);
    const q = clusteredVectors(2, 10);
    const first = s.search(q[0]!, store.size, 10, -1);
    const second = s.search(q[1]!, store.size, 10, -1);
    expect(await first).toBeNull();
    expect((await second)!.slots.length).toBe(10);
    const third = s.search(q[0]!, store.size, 10, -1);
    s.cancel();
    expect(await third).toBeNull();
  });
});

describe('VectorStore', () => {
  it('persists vectors by content key and reopens them', async () => {
    const docs = clusteredVectors(50, 11);
    const store = await VectorStore.open(tmp, DIM);
    const keys = docs.map((_d, i) => cardKey(`card text ${i}`));
    docs.forEach((d, i) => store.add(keys[i]!, d));
    await store.flush();
    const again = await VectorStore.open(tmp, DIM);
    expect(again.size).toBe(50);
    for (let i = 0; i < 50; i++) {
      const slot = again.get(keys[i]!);
      expect(slot).toBeGreaterThanOrEqual(0);
      again.arena.live[slot] = 1;
    }
    // The reopened vector is the same int8 vector (search finds itself).
    expect(topK(again.arena, docs[7]!, 1, -1)!.slots[0]).toBe(again.get(keys[7]!));
    expect(cardKey('card text 7')).toBe(keys[7]); // stable key
    expect(again.get(cardKey('never stored'))).toBe(-1);
  });

  it('cuts a torn tail record and keeps the rest', async () => {
    const store = await VectorStore.open(tmp, DIM);
    clusteredVectors(3, 12).forEach((d, i) => store.add(cardKey(`t${i}`), d));
    await store.flush();
    fs.appendFileSync(store.file, Buffer.alloc(100, 7)); // half a record
    const again = await VectorStore.open(tmp, DIM);
    expect(again.size).toBe(3);
    expect(fs.statSync(store.file).size).toBe(16 + 3 * store.recordBytes);
    // Appends after the repair line up again.
    again.add(cardKey('t3'), clusteredVectors(1, 13)[0]!);
    await again.flush();
    expect((await VectorStore.open(tmp, DIM)).size).toBe(4);
  });

  it('starts empty on a file of another shape', async () => {
    fs.writeFileSync(path.join(tmp, 'vectors.bin'), 'not a vector file at all');
    const store = await VectorStore.open(tmp, DIM);
    expect(store.size).toBe(0);
  });

  it('compaction keeps only the slots asked for, renumbered, on disk too', async () => {
    const store = await VectorStore.open(tmp, DIM);
    const docs = clusteredVectors(10, 14);
    docs.forEach((d, i) => store.add(cardKey(`c${i}`), d));
    let arenaSwaps = 0;
    store.onArena = () => arenaSwaps++;
    const map = await store.compact((s) => s % 2 === 0);
    expect(arenaSwaps).toBe(1);
    expect(store.size).toBe(5);
    expect(map[4]).toBe(2);
    expect(map[3]).toBe(-1);
    expect(store.get(cardKey('c4'))).toBe(2);
    expect(store.get(cardKey('c3'))).toBe(-1);
    const again = await VectorStore.open(tmp, DIM);
    expect(again.size).toBe(5);
    expect(again.get(cardKey('c8'))).toBe(4);
  });
});

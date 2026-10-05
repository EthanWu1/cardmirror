// @vitest-environment jsdom
/**
 * Seed-cache behaviour.
 *
 * Seeding a session's CRDT from an open document is super-linear (see
 * `collab-seed-core.ts`), so the result is cached by content digest. The two
 * properties that matter are opposites, and both are load-bearing:
 *
 *   HIT  — re-hosting the SAME document must reuse the snapshot, or the
 *          cache is pointless;
 *   MISS — an EDITED document must NOT reuse it, or a session starts from
 *          stale content, which is silent data corruption.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import 'fake-indexeddb/auto';
import { schema } from '../../src/schema/index.js';
import { seedSnapshot } from '../../src/editor/collab/collab-seed.js';
import { seedSnapshotFromDocJSON } from '../../src/editor/collab/collab-seed-core.js';
import { clearSeedCache, loadSeedCache, pruneSeedCache } from '../../src/editor/collab/collab-store.js';
import { LoroDoc, type LoroMovableList } from 'loro-crdt';
import type { Node as PMNode } from 'prosemirror-model';

/** Big enough to clear INLINE_SEED_MAX_NODE_SIZE (40k) so the cache path runs. */
function bigDoc(cards: number, marker = 'baseline'): PMNode {
  const t = (s: string) => schema.text(s);
  const body =
    'The evidence overwhelmingly demonstrates that failure to act produces ' +
    'cascading consequences across every metric of institutional capacity. ';
  const children = [];
  for (let i = 0; i < cards; i++) {
    children.push(
      schema.nodes['card']!.create(null, [
        schema.nodes['tag']!.create(null, [t(`Tag ${i} ${marker}`)]),
        schema.nodes['card_body']!.create(null, [t(body.repeat(2))]),
      ]),
    );
  }
  return schema.nodes['doc']!.create(null, children);
}

/** Render a snapshot back to a PM doc, the way a session's view binds to it. */
function docFromSnapshot(snapshot: Uint8Array) {
  const loro = new LoroDoc();
  loro.import(snapshot);
  return loro.toJSON();
}

describe('seed cache', () => {
  beforeEach(async () => {
    await clearSeedCache();
  });

  it('stores a snapshot for a large document and reuses it on the second host', async () => {
    const doc = bigDoc(300);
    expect(doc.nodeSize).toBeGreaterThan(40_000);

    const first = await seedSnapshot(doc);
    // saveSeedCache is fire-and-forget; give the write a turn to land.
    await new Promise((r) => setTimeout(r, 50));

    const second = await seedSnapshot(doc);
    expect(Array.from(second)).toEqual(Array.from(first));

    // And it really came from storage, not a re-seed.
    const keys = await loadSeedCacheForDoc(doc);
    expect(keys).not.toBeNull();
  });

  it('does NOT reuse a cached seed after the document changes', async () => {
    const original = bigDoc(300, 'baseline');
    const cached = await seedSnapshot(original);
    await new Promise((r) => setTimeout(r, 50));

    const edited = bigDoc(300, 'EDITED');
    const fresh = await seedSnapshot(edited);

    expect(Array.from(fresh)).not.toEqual(Array.from(cached));
    // The fresh snapshot must reflect the EDITED content.
    expect(JSON.stringify(docFromSnapshot(fresh))).toContain('EDITED');
    expect(JSON.stringify(docFromSnapshot(cached))).not.toContain('EDITED');
  });

  it('a cached seed reproduces the same document as seeding from scratch', async () => {
    const doc = bigDoc(300);
    const viaCache = await seedSnapshot(doc);
    const viaSeed = seedSnapshotFromDocJSON(doc.toJSON(), true);
    expect(JSON.stringify(docFromSnapshot(viaCache))).toBe(
      JSON.stringify(docFromSnapshot(viaSeed)),
    );
  });

  it('seeds a MOVABLE room even where the binding global is unset (the worker)', async () => {
    // The binding picks the root children kind from a page global that only
    // collab-session sets on the renderer; the seed worker never loads it,
    // so every big document used to start a legacy list room.
    const saved = globalThis.__CM_MOVABLE_LIST__;
    delete (globalThis as { __CM_MOVABLE_LIST__?: boolean }).__CM_MOVABLE_LIST__;
    try {
      const doc = bigDoc(300);
      for (const snap of [seedSnapshotFromDocJSON(doc.toJSON(), true), await seedSnapshot(doc)]) {
        const loro = new LoroDoc();
        loro.import(snap);
        expect((loro.getMap('doc').get('children') as LoroMovableList).kind()).toBe('MovableList');
      }
      expect(globalThis.__CM_MOVABLE_LIST__, 'the flag is applied only for the seed').toBeUndefined();
      const list = new LoroDoc();
      list.import(seedSnapshotFromDocJSON(doc.toJSON(), false));
      expect((list.getMap('doc').get('children') as LoroMovableList).kind()).toBe('List');
    } finally {
      globalThis.__CM_MOVABLE_LIST__ = saved;
    }
  });

  it('evicts oldest-first by byte cap without loading the snapshots', async () => {
    const rec = (key: string, bytes: number, createdAt: number) => ({
      key,
      snapshot: new Uint8Array(bytes),
      nodeSize: 1,
      createdAt,
    });
    await pruneSeedCache(100, rec('a', 60, 1));
    await pruneSeedCache(100, rec('b', 30, 2));
    expect(await loadSeedCache('a')).not.toBeNull();
    await pruneSeedCache(100, rec('c', 30, 3)); // 120 > 100: the oldest goes
    expect(await loadSeedCache('a')).toBeNull();
    expect(await loadSeedCache('b')).not.toBeNull();
    expect(await loadSeedCache('c')).not.toBeNull();
    // Re-saving a key replaces its entry rather than double-counting it.
    await pruneSeedCache(100, rec('b', 30, 4));
    expect(await loadSeedCache('b')).not.toBeNull();
    expect(await loadSeedCache('c')).not.toBeNull();
  });

  it('small documents bypass the cache entirely', async () => {
    const small = schema.nodes['doc']!.create(null, [
      schema.nodes['card']!.create(null, [
        schema.nodes['tag']!.create(null, [schema.text('tiny')]),
        schema.nodes['card_body']!.create(null, [schema.text('body')]),
      ]),
    ]);
    expect(small.nodeSize).toBeLessThan(40_000);
    const snap = await seedSnapshot(small);
    expect(snap.length).toBeGreaterThan(0);
    // Nothing was written for it.
    expect(await loadSeedCacheForDoc(small)).toBeNull();
  });
});

/** Recompute the cache key the way collab-seed does, and read it back. */
async function loadSeedCacheForDoc(doc: { toJSON(): unknown }) {
  const json = JSON.stringify(doc.toJSON());
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(json));
  const key = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return loadSeedCache(`${key}:movable`);
}

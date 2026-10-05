/**
 * Seed a session's LoroDoc from a ProseMirror document, preferring a worker.
 *
 * See `collab-seed-worker.ts` for why this is worth moving off the main
 * thread. This module owns the policy around it:
 *
 *   - small documents seed inline, because a worker round-trip (spawn +
 *     structured clone of the doc JSON) costs more than the seeding does;
 *   - anything without a usable `Worker` (vitest/jsdom, the Node round-trip
 *     CLI) falls back to the identical synchronous path, so behavior is
 *     never worker-dependent — only the thread it runs on changes;
 *   - a worker that fails for any reason falls back too, rather than
 *     failing the session. Starting co-editing must not become MORE
 *     fragile than it was.
 */

import type { LoroDoc } from 'loro-crdt';
import type { Node as PMNode } from 'prosemirror-model';
import {
  seedSnapshotFromDocJSON,
  type CollabSeedRequest,
  type CollabSeedResponse,
} from './collab-seed-core.js';
import { createCollabSeedWorker } from './collab-seed-worker-loader.js';
import { loadSeedCache, saveSeedCache } from './collab-store.js';
import { appVersion } from '../install-info.js';
import { compareAppVersions, MOVABLE_ROOMS_MIN_VERSION } from '../relay-protocol.js';

/** Children format for NEW rooms: whatever the renderer's binding global
 *  says once collab-session has set it, else the same version rule it uses.
 *  Decided HERE, on the main thread, and handed to the seed explicitly — the
 *  worker never loads collab-session, and the open-time warm may run before
 *  it has. */
function seedMovable(): boolean {
  const flag = globalThis.__CM_MOVABLE_LIST__;
  return typeof flag === 'boolean' ? flag : compareAppVersions(appVersion, MOVABLE_ROOMS_MIN_VERSION) >= 0;
}

/** Documents below this are seeded inline. `nodeSize` tracks the container
 *  count that drives the super-linear cost far better than character count
 *  does; ~40k lands well under 100ms of seeding in the measurements. */
const INLINE_SEED_MAX_NODE_SIZE = 40_000;

/** Hard ceiling on the worker hop. If the worker never answers (blocked
 *  spawn, CSP, a packaging regression) the session still starts — slower,
 *  on the main thread — instead of hanging forever on a promise. */
const SEED_WORKER_TIMEOUT_MS = 120_000;

let jobCounter = 0;

/** Seeds in progress, by cache key. A Start session that lands while the
 *  open-time warm (warmSeedCache) is still seeding the same content joins
 *  that job instead of spawning a second multi-second worker beside it. An
 *  entry stays until its result is also in the cache. */
const inflight = new Map<string, Promise<{ snapshot: Uint8Array; saved: Promise<void> }>>();

function workerAvailable(): boolean {
  return typeof Worker !== 'undefined';
}

/** Content digest of the document, used as the seed-cache key.
 *
 *  PM's `toJSON` is deterministic for a given document, so identical content
 *  yields an identical string. SHA-256 (not a cheap non-crypto hash) because
 *  a collision here would seed the session with the WRONG document — the one
 *  failure mode of caching that silently corrupts a file. Returns null when
 *  WebCrypto is unavailable, which disables caching rather than weakening it. */
async function seedCacheKey(json: string): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  try {
    const digest = await subtle.digest('SHA-256', new TextEncoder().encode(json));
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    return null;
  }
}

/** Produce the seeded snapshot for `doc`, off-thread when that is both
 *  possible and worth it. Never throws for worker- or cache-side reasons. */
export async function seedSnapshot(doc: PMNode): Promise<Uint8Array> {
  const docJSON = doc.toJSON();
  const movable = seedMovable();
  // Size alone decides whether this document is worth caching and hashing;
  // worker availability is a SEPARATE question, decided below. Folding the
  // two together meant a runtime without workers — the main-thread fallback,
  // i.e. the slowest path there is — never got to use the cache at all.
  if (doc.nodeSize <= INLINE_SEED_MAX_NODE_SIZE) {
    return seedSnapshotFromDocJSON(docJSON, movable);
  }

  const json = JSON.stringify(docJSON);
  const digest = await seedCacheKey(json);
  // The format is part of the key: snapshots cached before seeds honored it
  // are legacy LIST rooms and must never be reused for a movable one.
  const key = digest ? `${digest}:${movable ? 'movable' : 'list'}` : null;
  if (!key) return seedUncached(docJSON, json, movable);
  const pending = inflight.get(key);
  if (pending) return (await pending).snapshot.slice();
  const job = cachedOrSeeded(key, doc.nodeSize, docJSON, json, movable);
  inflight.set(key, job);
  void job
    .then((r) => r.saved, () => {})
    .finally(() => {
      if (inflight.get(key) === job) inflight.delete(key);
    });
  return (await job).snapshot;
}

async function cachedOrSeeded(
  key: string,
  nodeSize: number,
  docJSON: unknown,
  json: string,
  movable: boolean,
): Promise<{ snapshot: Uint8Array; saved: Promise<void> }> {
  try {
    const hit = await loadSeedCache(key);
    // nodeSize guards against a digest collision handing back a snapshot
    // for a different document.
    if (hit && hit.nodeSize === nodeSize && hit.snapshot?.length) {
      return { snapshot: hit.snapshot, saved: Promise.resolve() };
    }
  } catch {
    /* cache read failed — seed normally */
  }
  const snapshot = await seedUncached(docJSON, json, movable);
  // Store a COPY: the worker transferred this buffer, and handing the same
  // instance to IndexedDB while the caller imports from it invites aliasing
  // surprises for a few MB of copy on a path that just spent seconds.
  const saved = saveSeedCache({
    key,
    snapshot: snapshot.slice(),
    nodeSize,
    createdAt: Date.now(),
  }).catch(() => {
    /* storage denied or over quota — caching is best-effort */
  });
  return { snapshot, saved };
}

async function seedUncached(docJSON: unknown, json: string, movable: boolean): Promise<Uint8Array> {
  if (!workerAvailable()) return seedSnapshotFromDocJSON(docJSON, movable);
  try {
    return await seedSnapshotInWorker(json, movable);
  } catch (err) {
    console.warn('[collab] seed worker unavailable — seeding on the main thread', err);
    return seedSnapshotFromDocJSON(docJSON, movable);
  }
}

/** `json` is the document JSON already serialized for the cache digest:
 *  posting the string costs a copy, while structured-cloning the object
 *  graph blocked the renderer for hundreds of ms on a big file. */
function seedSnapshotInWorker(json: string, movable: boolean): Promise<Uint8Array> {
  return new Promise<Uint8Array>((resolve, reject) => {
    const worker = createCollabSeedWorker();
    const jobId = ++jobCounter;
    let settled = false;

    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.terminate();
      fn();
    };

    const timer = setTimeout(
      () => finish(() => reject(new Error('seed worker timed out'))),
      SEED_WORKER_TIMEOUT_MS,
    );

    worker.addEventListener('message', (event: MessageEvent<CollabSeedResponse>) => {
      const msg = event.data;
      if (!msg || msg.jobId !== jobId) return;
      if (msg.type === 'collab-seed-done') finish(() => resolve(msg.snapshot));
      else if (msg.type === 'collab-seed-error') finish(() => reject(new Error(msg.message)));
    });
    worker.addEventListener('error', (event) => {
      finish(() => reject(new Error(event.message || 'seed worker failed')));
    });

    const request: CollabSeedRequest = { type: 'collab-seed', jobId, docJSONText: json, movable };
    worker.postMessage(request);
  });
}

/** Seed `loroDoc` in place. The doc must already have its text style
 *  configured (the caller does this) and must be empty. */
export async function seedLoroDoc(loroDoc: LoroDoc, doc: PMNode): Promise<void> {
  loroDoc.import(await seedSnapshot(doc));
  loroDoc.commit();
}

/** Seeding a big document costs SECONDS and that cost lands entirely on
 *  "Start session" — measured on this schema: 500 cards 170ms, 1000 263ms,
 *  2000 764ms, 4000 2953ms. The cost is super-linear (doubling the document
 *  roughly quadruples it), so the biggest files are exactly where the wait
 *  is worst.
 *
 *  `seedSnapshot` already caches by content digest, so the second start is
 *  instant — this just moves that first payment off the click and into idle
 *  time after the document settles. Fire-and-forget: every failure path is
 *  swallowed, because a cold cache only means the old (correct) behaviour.
 *
 *  Small documents are skipped: they seed inline in well under 100ms and
 *  aren't cached at all, so warming them would burn CPU for nothing. */
export function warmSeedCache(doc: PMNode): void {
  if (doc.nodeSize <= INLINE_SEED_MAX_NODE_SIZE) return;
  void seedSnapshot(doc).catch(() => {
    /* warming is best-effort; the real start path reports errors */
  });
}

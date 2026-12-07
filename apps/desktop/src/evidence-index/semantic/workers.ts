/**
 * Service-side handles for the Meaning-search workers:
 *   - the embed worker (embed-worker.ts): onnxruntime-web + the model;
 *   - the search worker (search-worker.ts): brute-force top-k over the
 *     shared vector arena, cancellable mid-scan.
 * Plus an in-process searcher (tests, and the fallback when the search
 * worker cannot start).
 */

import { Worker } from 'node:worker_threads';
import { topK, type TopK, type VectorArena } from './vector-search.js';

export interface EmbedHandle {
  /** prio 1 = a query (jumps background work). */
  embed(texts: string[], prio: 0 | 1): Promise<Float32Array[]>;
  close(): Promise<void>;
}

export interface Searcher {
  setArena(arena: VectorArena): void;
  /** Null when cancelled (by a newer search or `cancel`). */
  search(query: Float32Array, used: number, k: number, minScore: number): Promise<TopK | null>;
  cancel(): void;
  close(): Promise<void>;
}

export interface EmbedWorkerInit {
  modelPath: string;
  vocabPath: string;
  wasmDir: string;
  threads: number;
  dim: number;
  maxTokens: number;
}

const READY_TIMEOUT_MS = 60_000;

/** `onDead` fires if the worker dies AFTER it started (not for a failed
 *  start, which rejects instead). */
export function startEmbedWorker(
  workerPath: string,
  init: EmbedWorkerInit,
  onDead: (err: Error) => void = () => {},
): Promise<EmbedHandle> {
  return new Promise((resolve, reject) => {
    // The ONNX runtime's own heap lives in WASM memory; cap the JS heap.
    const worker = new Worker(workerPath, { workerData: init, resourceLimits: { maxOldGenerationSizeMb: 512 } });
    let nextId = 1;
    let dead: Error | null = null;
    let started = false;
    const pending = new Map<number, { resolve: (v: Float32Array[]) => void; reject: (e: Error) => void; n: number }>();
    const failAll = (err: Error): void => {
      if (started && !dead) onDead(err);
      dead = err;
      for (const p of pending.values()) p.reject(err);
      pending.clear();
    };
    const timer = setTimeout(() => {
      reject(new Error('embedding model did not start'));
      void worker.terminate();
    }, READY_TIMEOUT_MS);
    worker.on('error', (err) => {
      clearTimeout(timer);
      failAll(err);
      reject(err);
    });
    worker.on('exit', () => {
      clearTimeout(timer);
      const err = new Error('embedding worker exited');
      failAll(err);
      reject(err);
    });
    worker.on('message', (m: { type?: string; error?: string; id?: number; ok?: boolean; vecs?: Float32Array }) => {
      if (m.type === 'ready') {
        clearTimeout(timer);
        started = true;
        resolve(handle);
        return;
      }
      if (m.type === 'fatal') {
        clearTimeout(timer);
        reject(new Error(m.error ?? 'embedding model failed to load'));
        void worker.terminate();
        return;
      }
      const p = typeof m.id === 'number' ? pending.get(m.id) : undefined;
      if (!p) return;
      pending.delete(m.id!);
      if (!m.ok || !m.vecs) {
        p.reject(new Error(m.error ?? 'embedding failed'));
        return;
      }
      const out: Float32Array[] = [];
      for (let i = 0; i < p.n; i++) out.push(m.vecs.slice(i * init.dim, (i + 1) * init.dim));
      p.resolve(out);
    });
    const handle: EmbedHandle = {
      embed(texts, prio) {
        if (dead) return Promise.reject(dead);
        return new Promise((res, rej) => {
          const id = nextId++;
          pending.set(id, { resolve: res, reject: rej, n: texts.length });
          worker.postMessage({ id, texts, prio });
        });
      },
      async close() {
        dead ??= new Error('closed');
        await worker.terminate().catch(() => 0);
      },
    };
  });
}

export function startSearchWorker(workerPath: string): Searcher {
  const worker = new Worker(workerPath);
  const control = new Int32Array(new SharedArrayBuffer(4));
  let nextId = 1;
  let dead: Error | null = null;
  const pending = new Map<number, { resolve: (v: TopK | null) => void; reject: (e: Error) => void }>();
  const failAll = (err: Error): void => {
    dead = err;
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  };
  worker.on('error', failAll);
  worker.on('exit', () => failAll(new Error('search worker exited')));
  worker.on(
    'message',
    (m: { id: number; ok: boolean; cancelled?: boolean; slots?: Int32Array; scores?: Float32Array; error?: string }) => {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      if (!m.ok) p.reject(new Error(m.error ?? 'search failed'));
      else if (m.cancelled || !m.slots || !m.scores) p.resolve(null);
      else p.resolve({ slots: m.slots, scores: m.scores });
    },
  );
  worker.unref();
  return {
    setArena(arena) {
      worker.postMessage({
        type: 'arena',
        dim: arena.dim,
        vecs: arena.vecs.buffer,
        scales: arena.scales.buffer,
        live: arena.live.buffer,
        control: control.buffer,
      });
    },
    search(query, used, k, minScore) {
      if (dead) return Promise.reject(dead);
      const id = nextId++;
      Atomics.store(control, 0, id); // any older scan stops at its next check
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        worker.postMessage({ type: 'search', id, query, used, k, minScore });
      });
    },
    cancel() {
      Atomics.store(control, 0, -1);
    },
    async close() {
      dead ??= new Error('closed');
      await worker.terminate().catch(() => 0);
    },
  };
}

/** Same contract on the calling thread (scan in slices with yields). */
export function inlineSearcher(yieldNow: () => Promise<void> = () => new Promise((r) => setImmediate(r))): Searcher {
  let arena: VectorArena | null = null;
  let latest = 0;
  return {
    setArena(a) {
      arena = a;
    },
    async search(query, used, k, minScore) {
      const id = ++latest;
      await yieldNow();
      if (!arena || id !== latest) return null;
      return topK({ ...arena, used: Math.min(used, arena.scales.length) }, query, k, minScore, () => id !== latest);
    },
    cancel() {
      latest++;
    },
    async close() {
      arena = null;
    },
  };
}

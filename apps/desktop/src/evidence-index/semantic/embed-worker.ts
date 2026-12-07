/**
 * worker_threads entry for Meaning search embeddings (bundled to
 * dist/semantic/embed-worker.cjs, asar-unpacked). Runs onnxruntime-web's
 * WASM build; its .wasm and threaded .mjs glue sit next to this file
 * (workerData.wasmDir).
 *
 *   workerData { modelPath, vocabPath, wasmDir, threads, dim, maxTokens }
 *   -> { type: 'ready' } | { type: 'fatal', error }
 *   { id, texts, prio }  -> { id, ok, vecs (Float32Array, texts × dim) | error }
 *
 * Query requests (prio 1) jump the queue: background requests are run in
 * small chunks and a query waits for at most the chunk in flight.
 */

import { parentPort, workerData } from 'node:worker_threads';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as ortModule from 'onnxruntime-web';
import { createOrtEmbedder, type Embedder, type OrtLike } from './embedder.js';
import { parseVocab } from './wordpiece.js';

interface Init {
  modelPath: string;
  vocabPath: string;
  wasmDir: string;
  threads: number;
  dim: number;
  maxTokens: number;
}

interface Request {
  id: number;
  texts: string[];
  prio: number;
}

interface Job {
  req: Request;
  out: Float32Array;
  next: number;
}

// One text per ONNX run. Per-text speed is the same at batch 1..8
// (measured, 128 tokens), a query waits for at most one card (~25 ms), and
// a vector never depends on its batch-mates: the int8 model quantizes
// activations per tensor, so padding and neighbours shift the output
// slightly — which would make content-keyed vectors non-reproducible.
const CHUNK = 1;
const init = workerData as Init;
const jobs: Job[] = [];
let embedder: Embedder | null = null;
let running = false;

function pickJob(): Job | null {
  let best: Job | null = null;
  for (const j of jobs) if (!best || j.req.prio > best.req.prio) best = j;
  return best;
}

async function pump(): Promise<void> {
  if (running || !embedder) return;
  running = true;
  try {
    for (;;) {
      const job = pickJob();
      if (!job) break;
      const { req } = job;
      try {
        // A query is embedded whole; background work one chunk at a time.
        const end = req.prio > 0 ? req.texts.length : Math.min(req.texts.length, job.next + CHUNK);
        const vecs = await embedder.embed(req.texts.slice(job.next, end));
        vecs.forEach((v, i) => job.out.set(v, (job.next + i) * init.dim));
        job.next = end;
        if (job.next >= req.texts.length) {
          jobs.splice(jobs.indexOf(job), 1);
          parentPort!.postMessage({ id: req.id, ok: true, vecs: job.out }, [job.out.buffer as ArrayBuffer]);
        }
      } catch (err) {
        jobs.splice(jobs.indexOf(job), 1);
        parentPort!.postMessage({ id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      // Let queued messages (a query) in before the next chunk.
      await new Promise<void>((r) => setImmediate(r));
    }
  } finally {
    running = false;
  }
}

parentPort!.on('message', (req: Request) => {
  if (!req || typeof req.id !== 'number' || !Array.isArray(req.texts)) return;
  jobs.push({ req, out: new Float32Array(req.texts.length * init.dim), next: 0 });
  void pump();
});

void (async () => {
  try {
    const ort = ortModule as unknown as OrtLike;
    ort.env.wasm.numThreads = Math.max(1, init.threads | 0);
    ort.env.wasm.wasmPaths = `${pathToFileURL(path.resolve(init.wasmDir)).href}/`;
    embedder = await createOrtEmbedder({
      ort,
      model: fs.readFileSync(init.modelPath),
      vocab: parseVocab(fs.readFileSync(init.vocabPath, 'utf8')),
      dim: init.dim,
      maxTokens: init.maxTokens,
      batch: CHUNK,
    });
    parentPort!.postMessage({ type: 'ready' });
    void pump();
  } catch (err) {
    parentPort!.postMessage({ type: 'fatal', error: err instanceof Error ? err.message : String(err) });
  }
})();

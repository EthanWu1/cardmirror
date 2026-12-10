/**
 * worker_threads entry for the card library's NLI model (bundled to
 * dist/semantic/stance-worker.cjs, asar-unpacked beside onnxruntime-web's
 * .wasm and .mjs glue, which Meaning search already ships there).
 *
 *   workerData { modelPath, tokenizerPath, wasmDir, threads }
 *   -> { type: 'ready' } | { type: 'fatal', error }
 *   { id, pairs: [{ premise, hypothesis }] } -> { id, ok, scores | error }
 */

import { parentPort, workerData } from 'node:worker_threads';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as ortModule from 'onnxruntime-web';
import type { OrtLike } from '../../evidence-index/semantic/embedder.js';
import { createOrtNli, type Nli } from './nli.js';
import { parseUnigramTokenizer } from './unigram.js';

interface Init {
  modelPath: string;
  tokenizerPath: string;
  wasmDir: string;
  threads: number;
}

const init = workerData as Init;
let nli: Nli | null = null;
const queue: Array<{ id: number; pairs: Array<{ premise: string; hypothesis: string }> }> = [];
let running = false;

async function pump(): Promise<void> {
  if (running || !nli) return;
  running = true;
  try {
    while (queue.length) {
      const req = queue.shift()!;
      try {
        const scores = await nli.score(req.pairs);
        parentPort!.postMessage({ id: req.id, ok: true, scores });
      } catch (err) {
        parentPort!.postMessage({ id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }
  } finally {
    running = false;
  }
}

parentPort!.on('message', (req: { id: number; pairs: Array<{ premise: string; hypothesis: string }> }) => {
  if (!req || typeof req.id !== 'number' || !Array.isArray(req.pairs)) return;
  queue.push(req);
  void pump();
});

void (async () => {
  try {
    const ort = ortModule as unknown as OrtLike;
    ort.env.wasm.numThreads = Math.max(1, init.threads | 0);
    ort.env.wasm.wasmPaths = `${pathToFileURL(path.resolve(init.wasmDir)).href}/`;
    nli = await createOrtNli({
      ort,
      model: fs.readFileSync(init.modelPath),
      tokenizer: parseUnigramTokenizer(fs.readFileSync(init.tokenizerPath, 'utf8')),
    });
    parentPort!.postMessage({ type: 'ready' });
    void pump();
  } catch (err) {
    parentPort!.postMessage({ type: 'fatal', error: err instanceof Error ? err.message : String(err) });
  }
})();

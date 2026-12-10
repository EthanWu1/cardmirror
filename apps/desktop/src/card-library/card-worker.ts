/**
 * worker_threads entry for the card library (bundled to
 * dist/card-library-worker.cjs, asar-unpacked). One file per message:
 *   { id, op: 'extract', bytes }            -> { id, ok, result: ExtractedCard[] }
 *   { id, op: 'card', bytes, idx, tag }     -> { id, ok, result: card JSON | null }
 * The parsers are the app's own DOM-free Word importer (extract.ts).
 */

import { parentPort } from 'node:worker_threads';
import { cardJsonAt, extractLibraryCards } from './extract.js';

interface Request {
  id: number;
  op: 'extract' | 'card';
  bytes: Uint8Array;
  idx?: number;
  tag?: string;
}

parentPort?.on('message', (req: Request) => {
  void (async () => {
    try {
      const result =
        req.op === 'card'
          ? await cardJsonAt(req.bytes, req.idx ?? 0, req.tag ?? '')
          : await extractLibraryCards(req.bytes);
      parentPort!.postMessage({ id: req.id, ok: true, result });
    } catch (err) {
      parentPort!.postMessage({ id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  })();
});

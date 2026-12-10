/**
 * worker_threads entry for the card library (bundled to
 * dist/card-library-worker.cjs, asar-unpacked). One file per message:
 *   { id, op: 'extract', bytes }            -> { id, ok, result: ExtractedCard[] }
 *   { id, op: 'card', bytes, idx, tag }     -> { id, ok, result: card JSON | null }
 *   { id, op: 'export', bytes, want }       -> { id, ok, result: (ExportedCard | null)[] }
 * The parsers are the app's own DOM-free Word importer (extract.ts).
 */

import { parentPort } from 'node:worker_threads';
import { cardJsonAt, exportCardsAt, extractLibraryCards, type ExportWant } from './extract.js';

interface Request {
  id: number;
  op: 'extract' | 'card' | 'export';
  bytes: Uint8Array;
  idx?: number;
  tag?: string;
  want?: ExportWant[];
}

parentPort?.on('message', (req: Request) => {
  void (async () => {
    try {
      const result =
        req.op === 'card'
          ? await cardJsonAt(req.bytes, req.idx ?? 0, req.tag ?? '')
          : req.op === 'export'
            ? await exportCardsAt(req.bytes, req.want ?? [])
            : await extractLibraryCards(req.bytes);
      parentPort!.postMessage({ id: req.id, ok: true, result });
    } catch (err) {
      parentPort!.postMessage({ id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  })();
});

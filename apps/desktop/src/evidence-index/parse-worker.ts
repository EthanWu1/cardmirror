/**
 * worker_threads entry for the evidence index parse pool (parse-pool.ts).
 * Bundled to dist/evidence-parse-worker.cjs. One file per message:
 *   { id, bytes, format, entry, limits } -> { id, ok, rows | error }
 * The parsers are the renderer's own DOM-free ones (evidence-parse.ts).
 */

import { parentPort } from 'node:worker_threads';
import { extractEvidenceFromBytes } from '../../../../src/editor/evidence-parse.js';
import type {
  EvidenceExtractLimits,
  FileEntry,
  OpenableFileFormat,
} from '../../../../src/editor/file-search.js';

interface Request {
  id: number;
  bytes: Uint8Array;
  format: OpenableFileFormat;
  entry: FileEntry;
  limits: EvidenceExtractLimits;
}

parentPort?.on('message', (req: Request) => {
  void (async () => {
    try {
      const rows = await extractEvidenceFromBytes(req.bytes, req.format, req.entry, req.limits);
      parentPort!.postMessage({ id: req.id, ok: true, rows });
    } catch (err) {
      parentPort!.postMessage({
        id: req.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  })();
});

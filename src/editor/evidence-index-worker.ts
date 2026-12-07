import { extractEvidenceFromBytes } from './evidence-parse.js';
import {
  evidenceSearchText,
  type EvidenceSearchRow,
  type FileEntry,
  type OpenableFileFormat,
  type EvidenceExtractLimits,
} from './file-search.js';

interface EvidenceIndexRequest {
  type: 'index-evidence-file';
  jobId: number;
  entry: FileEntry;
  bytes: Uint8Array;
  format: OpenableFileFormat;
  /** Per-file row allowance, sized by the indexer (see extractEvidenceRows). */
  limits?: EvidenceExtractLimits;
}

interface EvidenceIndexSuccess {
  type: 'evidence-file-indexed';
  jobId: number;
  rows: EvidenceSearchRow[];
}

interface EvidenceIndexFailure {
  type: 'evidence-file-error';
  jobId: number;
  message: string;
}

type EvidenceIndexResponse = EvidenceIndexSuccess | EvidenceIndexFailure;

self.addEventListener('message', (event: MessageEvent<EvidenceIndexRequest>) => {
  const request = event.data;
  if (!request || request.type !== 'index-evidence-file') return;
  void (async () => {
    try {
      const rows = await extractEvidenceFromBytes(
        request.bytes,
        request.format,
        request.entry,
        request.limits ?? {},
      );
      for (const row of rows) row.searchText ??= evidenceSearchText(row);
      const response: EvidenceIndexResponse = {
        type: 'evidence-file-indexed',
        jobId: request.jobId,
        rows,
      };
      self.postMessage(response);
    } catch (err) {
      const response: EvidenceIndexResponse = {
        type: 'evidence-file-error',
        jobId: request.jobId,
        message: err instanceof Error ? err.message : 'Could not index evidence file.',
      };
      self.postMessage(response);
    }
  })();
});

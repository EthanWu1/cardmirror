/**
 * Wire types between the renderer and the desktop evidence index service
 * (apps/desktop/src/evidence-index/). Type-only: both sides import it.
 *
 * Request (renderer -> service): { id, op, args } -> { id, ok, result | error }
 *   sync        EvidenceSyncArgs        the corpus listing (replaces the last)
 *   saved       { paths }               files the app just wrote: index first
 *   query       EvidenceQueryParams     run a query; newer qids cancel older
 *   page        EvidencePageParams      more rows of a query already run
 *   cancel      { qid }                 drop a query (and its cached result)
 *   status      -                       EvidenceIndexStatus
 *   importBatch { entries }             rows from the old IndexedDB cache
 *   importDone  -                       the one-time import finished
 * Push (service -> every port):
 *   { push: 'changed' }                 the index changed: re-run the query
 *   { push: 'status', status }          indexing progress
 */

import type { AnchorDescriptor } from './learn-anchor.js';
import type { EvidenceRowKind, EvidenceSearchRow } from './file-search.js';

export interface EvidenceCorpusFile {
  path: string;
  relPath: string;
  /** 0 = unknown; the service stats the file itself. */
  mtimeMs: number;
  size?: number;
}

export interface EvidenceSyncArgs {
  files: EvidenceCorpusFile[];
}

export interface EvidenceSyncResult {
  /** Files queued to (re)parse. */
  queued: number;
  /** Indexed files no longer in the listing, now removed. */
  removed: number;
}

export interface EvidenceQueryParams {
  /** Client-chosen, increasing per client. A newer qid from the same client
   *  cancels any older query still running there. */
  qid: number;
  query: string;
  /** Rows to return in this reply (the first page). */
  limit: number;
}

export interface EvidencePageParams {
  qid: number;
  offset: number;
  limit: number;
}

/** One ranked result: an EvidenceSearchRow with a computed snippet, the
 *  row's long text trimmed for display, and its match tier. */
export interface EvidenceHit {
  kind: EvidenceRowKind;
  filePath: string;
  fileName: string;
  relPath: string;
  mtimeMs: number;
  label: string;
  text: string;
  snippet: string;
  anchor: AnchorDescriptor;
  from: number;
  to: number;
  /** matchTierLower tier (0 best .. 6). */
  tier: number;
}

export interface EvidenceIndexStatus {
  /** Files with a live index entry. */
  files: number;
  /** Searchable rows across live files. */
  rows: number;
  /** Files waiting to be parsed, plus files being parsed now. */
  pending: number;
  /** Files the corpus listing names (0 before the first sync). */
  corpusFiles: number;
  /** A sync has happened since the service started. */
  synced: boolean;
  /** The one-time IndexedDB import has completed. */
  importedIdb: boolean;
  segments: number;
}

export interface EvidenceQueryResult {
  qid: number;
  /** True when a newer query (or an explicit cancel) superseded this one. */
  cancelled: boolean;
  total: number;
  offset: number;
  hits: EvidenceHit[];
  status: EvidenceIndexStatus;
  /** Service-side time for this request, ms. */
  tookMs: number;
}

/** One entry of the old renderer IndexedDB cache. */
export interface EvidenceImportEntry {
  path: string;
  mtimeMs: number;
  rows: EvidenceSearchRow[];
}

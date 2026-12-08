/**
 * Wire types between the renderer and the desktop evidence index service
 * (apps/desktop/src/evidence-index/). Type-only: both sides import it.
 *
 * Request (renderer -> service): { id, op, args } -> { id, ok, result | error }
 *   sync        EvidenceSyncArgs        the corpus listing (replaces the last)
 *   saved       { paths }               files the app just wrote: index first
 *   query       EvidenceQueryParams     run a query; newer qids cancel older.
 *                                       Answers with keyword hits at once;
 *                                       `semanticPending` = a Meaning-search
 *                                       refinement may follow (ask `fuse`)
 *   fuse        EvidenceFuseParams      wait for that query's Meaning-search
 *                                       half; the fused first page, if any
 *   page        EvidencePageParams      more rows of a query already run
 *   cancel      { qid }                 drop a query (and its cached result)
 *   status      -                       EvidenceIndexStatus
 *   importBatch { entries }             rows from the old IndexedDB cache
 *   importDone  -                       the one-time import finished
 *   semantic    SemanticConfig          turn Meaning search on/off -> SemanticStatus
 *   embed       EvidenceEmbedParams     vectors of short texts with the
 *                                       Meaning model -> EvidenceEmbedResult,
 *                                       or null while it is not ready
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

/** The Meaning-search refinement of query `qid` (see `semanticPending`). */
export interface EvidenceFuseParams {
  qid: number;
  /** Rows of the fused first page. */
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
  /** matchTierLower tier (0 best .. 6); 7 for a Meaning-search-only row. */
  tier: number;
  /** Meaning search placed this row: 'only' = no keyword match (the
   *  palette badges it "meaning match"), 'both' = fused with a weak
   *  keyword match. Absent for plain keyword rows. */
  semantic?: 'only' | 'both';
}

/** Meaning search (on-device embeddings) — see evidence-index/semantic/. */
export interface SemanticStatus {
  /** off: not enabled · unavailable: this build cannot run it ·
   *  downloading / loading / indexing / ready · error: stopped (queries
   *  are keyword-only; `error` says why). */
  state: 'off' | 'unavailable' | 'downloading' | 'loading' | 'indexing' | 'ready' | 'error';
  enabled: boolean;
  /** 0..100 while downloading. */
  downloadPct: number;
  /** Live cards with a vector, and live cards in all. */
  embedded: number;
  cards: number;
  /** 0..100: embedded / cards. */
  indexPct: number;
  /** Download size of the model, MB. */
  modelMB: number;
  error?: string;
}

export interface SemanticConfig {
  enabled: boolean;
}

/** Most texts in one `embed` request, and the longest text (chars). */
export const EMBED_MAX_TEXTS = 4096;
export const EMBED_MAX_CHARS = 400;

export interface EvidenceEmbedParams {
  /** Short texts (a flow entry, a library pattern), each cut to
   *  EMBED_MAX_CHARS. */
  texts: string[];
  /** 1 = someone is waiting (a flow entry): jumps background indexing.
   *  0 = background (default). */
  prio?: 0 | 1;
  /** Keep these vectors on disk under this name ([a-z0-9-], at most 64
   *  chars; put a hash of the texts in it). A later request with the same
   *  name and count is answered from disk without the model. */
  cache?: string;
}

export interface EvidenceEmbedResult {
  /** Model key (`<id>@<rev>`): vectors from different models never mix. */
  model: string;
  dim: number;
  /** One L2-normalised vector per text, in order. */
  vectors: Float32Array[];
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
  /** Meaning search state (absent from services that predate it). */
  semantic?: SemanticStatus;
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
  /** query: Meaning search is still working on this query — `fuse` may
   *  return a re-ranked first page. */
  semanticPending?: boolean;
  /** fuse: the hits are the fused (keyword + meaning) first page; false =
   *  nothing to add, keep the keyword page. */
  fused?: boolean;
}

/** One entry of the old renderer IndexedDB cache. */
export interface EvidenceImportEntry {
  path: string;
  mtimeMs: number;
  rows: EvidenceSearchRow[];
}

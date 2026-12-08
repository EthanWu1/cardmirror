/**
 * Wire types for the evidence index service's `headings` request (see
 * evidence-index-protocol.ts for the rest of the protocol). Type-only.
 *
 *   headings    EvidenceHeadingsParams -> EvidenceHeadingsResult
 *
 * Flow's "From your files" (flow/flow-arg-files.ts) asks for the user's own
 * answer blocks to an argument. Each query is a normal keyword query (every
 * token must occur), but only pocket / hat / block / tag / analytic rows
 * whose own text or label holds the tokens come back: a match through the
 * file name or folder alone does not count. Headings lookups have their own
 * qid line per client, so they never cancel a Search Evidence query.
 */

import type { AnchorDescriptor } from './learn-anchor.js';
import type { EvidenceRowKind } from './file-search.js';

export interface EvidenceHeadingsParams {
  /** Increasing per client; a newer one cancels an older headings lookup. */
  qid: number;
  /** Up to HEADINGS_MAX_QUERIES queries, run in order. */
  queries: string[];
  /** Rows per query (capped at HEADINGS_MAX_PER_QUERY). */
  limit: number;
}

export const HEADINGS_MAX_QUERIES = 8;
export const HEADINGS_MAX_PER_QUERY = 40;

export interface EvidenceHeadingHit {
  kind: EvidenceRowKind;
  filePath: string;
  fileName: string;
  relPath: string;
  label: string;
  text: string;
  anchor: AnchorDescriptor;
  from: number;
  to: number;
  /** Index of the first query that found it. */
  query: number;
  /** Nearest pocket / hat / block heading above a tag or analytic in the
   *  same file, if any. */
  parent?: string;
}

export interface EvidenceHeadingsResult {
  qid: number;
  cancelled: boolean;
  hits: EvidenceHeadingHit[];
  /** Live searchable rows in the index (0 = nothing indexed). */
  rows: number;
  tookMs: number;
}

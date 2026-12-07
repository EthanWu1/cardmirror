/**
 * Bytes -> evidence rows, with no DOM: the one parse path shared by the
 * renderer's Web Worker (evidence-index-worker.ts) and the desktop evidence
 * index service's worker_threads pool (apps/desktop/src/evidence-index/).
 */

import type { Node as PMNode } from 'prosemirror-model';
import { fromDocx } from '../import/index.js';
import { parseNative } from '../native/index.js';
import {
  extractEvidenceRows,
  type EvidenceExtractLimits,
  type EvidenceSearchRow,
  type FileEntry,
  type OpenableFileFormat,
} from './file-search.js';

export async function parseEvidenceDoc(
  bytes: Uint8Array,
  kind: OpenableFileFormat,
): Promise<PMNode> {
  if (kind === 'docx') return fromDocx(bytes);
  if (kind === 'cmflow') throw new Error('Flow files do not have searchable document objects.');
  return parseNative(bytes).doc;
}

/** Parse one file's bytes and extract its evidence rows (no `searchText`). */
export async function extractEvidenceFromBytes(
  bytes: Uint8Array,
  kind: OpenableFileFormat,
  entry: FileEntry,
  limits: EvidenceExtractLimits = {},
): Promise<EvidenceSearchRow[]> {
  const doc = await parseEvidenceDoc(bytes, kind);
  return extractEvidenceRows(doc, entry, limits);
}

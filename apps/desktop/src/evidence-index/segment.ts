/**
 * Evidence index SEGMENTS: immutable, self-contained slices of the
 * persistent inverted index (userData/evidence-index/v1/seg-<id>.*).
 *
 * A segment holds every row of a set of files:
 *   - row metadata in typed arrays (file, kind, doc range, label, length),
 *   - each row's lowercase text, in memory, for exact tiering
 *     (matchTierLower needs the whole string),
 *   - a term dictionary: whitespace-split lowercase words (the same split
 *     the query tokenizer uses) joined into one '\n'-separated string, so a
 *     query token is found by `indexOf` over the dictionary — substring
 *     semantics, identical to the renderer's `searchText.includes(token)` —
 *     with CSR postings (row ids + term frequency) per term,
 *   - a label dictionary with label -> rows postings (the label is a
 *     secondary match field),
 *   - and, ON DISK ONLY, each row's original text, label and anchor
 *     (seg-<id>.rec), read back just for the rows a page displays.
 *
 * Files: seg-<id>.idx (binary: magic, JSON header, aligned sections) and
 * seg-<id>.rec (concatenated JSON records). Both are written to a temp name,
 * fsynced and renamed before the manifest ever names them, so a crash can
 * leave an orphan but never a referenced half-written segment.
 */

import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { evidenceLowerText } from '../../../../src/editor/evidence-tier.js';
import type { EvidenceRowKind } from '../../../../src/editor/file-search.js';
import type { AnchorDescriptor } from '../../../../src/editor/learn-anchor.js';

export const EVIDENCE_KINDS: readonly EvidenceRowKind[] = [
  'pocket',
  'hat',
  'block',
  'tag',
  'cite',
  'analytic',
  'body',
  'undertag',
  'paragraph',
];
const KIND_CODE = new Map<EvidenceRowKind, number>(EVIDENCE_KINDS.map((k, i) => [k, i]));

/** The per-row content a segment is built from. */
export interface IndexRowInput {
  kind: EvidenceRowKind;
  label: string;
  text: string;
  anchor: AnchorDescriptor;
  from: number;
  to: number;
}

export interface SegFileMeta {
  path: string;
  relPath: string;
  /** Display file name (no extension) — also a match field. */
  fileName: string;
  /** Directory of relPath ('' at the root) — also a match field. */
  dir: string;
  mtimeMs: number;
  size: number;
  /** Rows came from the old renderer cache (built under a per-file budget):
   *  searchable now, re-parsed in the background for full coverage. */
  partial: boolean;
}

export interface SegFile extends SegFileMeta {
  rowStart: number;
  rowEnd: number;
  nameLower: string;
  dirLower: string;
}

/** One row's on-disk record. */
export interface RowRecord {
  text: string;
  label: string;
  anchor: AnchorDescriptor;
}

/** Rows (and their text-field term frequency) matching one query token. */
export interface TokenRows {
  rows: Uint32Array;
  /** Occurrences of the token's matching dictionary terms in the row's
   *  TEXT (0 when it matched only the label / file name / folder). */
  tf: Uint16Array;
  /** Per row: bit 0 = the token starts at a word boundary somewhere in the
   *  text (startsAtWordBoundary), bit 1 = the token is in the label. */
  flags: Uint8Array;
  /** Rows whose text contains the token (BM25 document frequency). */
  textDf: number;
}

export const FLAG_WORD_START = 1;
export const FLAG_LABEL = 2;

export interface Segment {
  id: number;
  dir: string;
  files: SegFile[];
  rowCount: number;
  rowFile: Uint32Array;
  rowKind: Uint8Array;
  rowFrom: Uint32Array;
  rowTo: Uint32Array;
  rowLabel: Uint32Array;
  rowLen: Uint32Array;
  lowerBlob: string;
  lowerOff: Uint32Array;
  labelBlob: string;
  labelOff: Uint32Array;
  labelRowOff: Uint32Array;
  labelRows: Uint32Array;
  termBlob: string;
  termOff: Uint32Array;
  postOff: Uint32Array;
  postRows: Uint32Array;
  postTf: Uint16Array;
  recOff: Float64Array;
  /** Tombstones: 1 = the file's rows are dead (deleted or superseded). */
  dead: Uint8Array;
  deadRows: number;
  /** Sum of rowLen (BM25 average length). */
  totalLen: number;
  fd: number | null;
  /** Per-token match cache (small LRU; cleared when tombstones change). */
  tokenCache: Map<string, TokenRows>;
  /** Query scratch (lazily allocated, rowCount long): a stamp per row,
   *  and per-row tf / flags accumulators. */
  scratchMark: Uint32Array | null;
  scratchTf: Uint16Array | null;
  scratchFlags: Uint8Array | null;
  markStamp: number;
}

export const segIdxPath = (dir: string, id: number): string => path.join(dir, `seg-${id}.idx`);
export const segRecPath = (dir: string, id: number): string => path.join(dir, `seg-${id}.rec`);

function dirOf(relPath: string): string {
  const i = Math.max(relPath.lastIndexOf('/'), relPath.lastIndexOf('\\'));
  return i < 0 ? '' : relPath.slice(0, i);
}

export function fileNameOf(relPath: string): string {
  const base = relPath.split(/[\\/]/).pop() ?? relPath;
  return base.replace(/\.(cmir|docx)$/i, '');
}

/** File metadata from a listing entry (fileName/dir derived from relPath). */
export function fileMeta(
  entry: { path: string; relPath: string; mtimeMs: number; size?: number },
  partial = false,
  fileName?: string,
): SegFileMeta {
  return {
    path: entry.path,
    relPath: entry.relPath,
    fileName: fileName ?? fileNameOf(entry.relPath),
    dir: dirOf(entry.relPath),
    mtimeMs: entry.mtimeMs,
    size: entry.size ?? 0,
    partial,
  };
}

// ── growable typed arrays ──────────────────────────────────────────────

class GrowU32 {
  a = new Uint32Array(1024);
  n = 0;
  push(v: number): void {
    if (this.n === this.a.length) {
      const b = new Uint32Array(this.a.length * 2);
      b.set(this.a);
      this.a = b;
    }
    this.a[this.n++] = v;
  }
  done(): Uint32Array {
    return this.a.slice(0, this.n);
  }
}

class GrowU16 {
  a = new Uint16Array(1024);
  n = 0;
  push(v: number): void {
    if (this.n === this.a.length) {
      const b = new Uint16Array(this.a.length * 2);
      b.set(this.a);
      this.a = b;
    }
    this.a[this.n++] = v;
  }
}

// ── builder ────────────────────────────────────────────────────────────

export class SegmentBuilder {
  readonly files: SegFile[] = [];
  rowCount = 0;
  private readonly rowFile = new GrowU32();
  private readonly rowKind: number[] = [];
  private readonly rowFrom = new GrowU32();
  private readonly rowTo = new GrowU32();
  private readonly rowLabel = new GrowU32();
  private readonly rowLen = new GrowU32();
  private readonly lowerParts: string[] = [];
  private readonly lowerOff = new GrowU32();
  private lowerLen = 0;
  private readonly labelIds = new Map<string, number>();
  private readonly labels: string[] = [];
  private readonly termIds = new Map<string, number>();
  private readonly terms: string[] = [];
  private readonly pairTerm = new GrowU32();
  private readonly pairRow = new GrowU32();
  private readonly pairTf = new GrowU16();
  private readonly recs: string[] = [];
  private totalLen = 0;

  addFile(meta: SegFileMeta, rows: readonly IndexRowInput[]): void {
    const fileIdx = this.files.length;
    const rowStart = this.rowCount;
    const tf = new Map<number, number>();
    for (const row of rows) {
      const r = this.rowCount++;
      this.rowFile.push(fileIdx);
      this.rowKind.push(KIND_CODE.get(row.kind) ?? KIND_CODE.get('paragraph')!);
      this.rowFrom.push(Math.max(0, row.from | 0));
      this.rowTo.push(Math.max(0, row.to | 0));
      const labelLower = row.label.toLowerCase().replace(/\n/g, ' ');
      let labelId = this.labelIds.get(labelLower);
      if (labelId === undefined) {
        labelId = this.labels.length;
        this.labels.push(labelLower);
        this.labelIds.set(labelLower, labelId);
      }
      this.rowLabel.push(labelId);
      const lower = evidenceLowerText(row.text);
      this.lowerOff.push(this.lowerLen);
      this.lowerParts.push(lower);
      this.lowerLen += lower.length;
      tf.clear();
      let len = 0;
      for (const term of lower.split(' ')) {
        if (term === '') continue;
        len++;
        let id = this.termIds.get(term);
        if (id === undefined) {
          id = this.terms.length;
          this.terms.push(term);
          this.termIds.set(term, id);
        }
        tf.set(id, (tf.get(id) ?? 0) + 1);
      }
      for (const [id, n] of tf) {
        this.pairTerm.push(id);
        this.pairRow.push(r);
        this.pairTf.push(Math.min(n, 0xffff));
      }
      this.rowLen.push(len);
      this.totalLen += len;
      this.recs.push(JSON.stringify({ t: row.text, l: row.label, a: row.anchor }));
    }
    this.files.push({
      ...meta,
      rowStart,
      rowEnd: this.rowCount,
      nameLower: meta.fileName.toLowerCase(),
      dirLower: meta.dir.toLowerCase(),
    });
  }

  /** Assemble the in-memory segment and write it to `dir` (temp + fsync +
   *  rename). The caller references it from the manifest afterwards. */
  async write(dir: string, id: number): Promise<Segment> {
    const n = this.rowCount;
    // Postings: counting sort of (term,row,tf) pairs by term. Pairs were
    // pushed in row order, so each term's rows come out ascending.
    const termCount = this.terms.length;
    const postOff = new Uint32Array(termCount + 1);
    const pairs = this.pairTerm.n;
    const pt = this.pairTerm.a;
    for (let i = 0; i < pairs; i++) postOff[pt[i]! + 1]!++;
    for (let i = 0; i < termCount; i++) postOff[i + 1]! += postOff[i]!;
    const cursor = postOff.slice(0, termCount);
    const postRows = new Uint32Array(pairs);
    const postTf = new Uint16Array(pairs);
    const pr = this.pairRow.a;
    const pf = this.pairTf.a;
    for (let i = 0; i < pairs; i++) {
      const at = cursor[pt[i]!]!++;
      postRows[at] = pr[i]!;
      postTf[at] = pf[i]!;
    }
    const { blob: termBlob, off: termOff } = joinDict(this.terms);
    const { blob: labelBlob, off: labelOff } = joinDict(this.labels);
    const rowLabel = this.rowLabel.done();
    const labelRowOff = new Uint32Array(this.labels.length + 1);
    for (let r = 0; r < n; r++) labelRowOff[rowLabel[r]! + 1]!++;
    for (let i = 0; i < this.labels.length; i++) labelRowOff[i + 1]! += labelRowOff[i]!;
    const lc = labelRowOff.slice(0, this.labels.length);
    const labelRows = new Uint32Array(n);
    for (let r = 0; r < n; r++) labelRows[lc[rowLabel[r]!]!++] = r;
    const lowerOff = new Uint32Array(n + 1);
    lowerOff.set(this.lowerOff.a.subarray(0, n));
    lowerOff[n] = this.lowerLen;

    // Records: byte offsets into the .rec file.
    const recBufs: Buffer[] = [];
    const recOff = new Float64Array(n + 1);
    let recBytes = 0;
    for (let r = 0; r < n; r++) {
      const b = Buffer.from(this.recs[r]!, 'utf8');
      recOff[r] = recBytes;
      recBytes += b.length;
      recBufs.push(b);
    }
    recOff[n] = recBytes;

    const seg: Segment = {
      id,
      dir,
      files: this.files,
      rowCount: n,
      rowFile: this.rowFile.done(),
      rowKind: Uint8Array.from(this.rowKind),
      rowFrom: this.rowFrom.done(),
      rowTo: this.rowTo.done(),
      rowLabel,
      rowLen: this.rowLen.done(),
      lowerBlob: this.lowerParts.join(''),
      lowerOff,
      labelBlob,
      labelOff,
      labelRowOff,
      labelRows,
      termBlob,
      termOff,
      postOff,
      postRows,
      postTf,
      recOff,
      dead: new Uint8Array(this.files.length),
      deadRows: 0,
      totalLen: this.totalLen,
      fd: null,
      tokenCache: new Map(),
      scratchMark: null,
      scratchTf: null,
      scratchFlags: null,
      markStamp: 0,
    };
    await writeAtomic(segRecPath(dir, id), Buffer.concat(recBufs, recBytes));
    await writeAtomic(segIdxPath(dir, id), serializeIndex(seg));
    return seg;
  }
}

function joinDict(words: readonly string[]): { blob: string; off: Uint32Array } {
  const off = new Uint32Array(words.length + 1);
  let at = 0;
  for (let i = 0; i < words.length; i++) {
    off[i] = at;
    at += words[i]!.length + 1;
  }
  off[words.length] = at;
  return { blob: words.length ? `${words.join('\n')}\n` : '', off };
}

// ── (de)serialization ──────────────────────────────────────────────────

const MAGIC = Buffer.from('CMEVIDX1', 'latin1');

type SectionType = 'u8' | 'u16' | 'u32' | 'f64' | 'str';
interface SectionHeader {
  n: string;
  t: SectionType;
  len: number;
}
interface IndexHeader {
  v: 1;
  id: number;
  rowCount: number;
  totalLen: number;
  files: Array<SegFileMeta & { rowStart: number; rowEnd: number }>;
  sections: SectionHeader[];
}

const SECTION_NAMES = [
  ['rowFile', 'u32'],
  ['rowKind', 'u8'],
  ['rowFrom', 'u32'],
  ['rowTo', 'u32'],
  ['rowLabel', 'u32'],
  ['rowLen', 'u32'],
  ['lowerOff', 'u32'],
  ['labelOff', 'u32'],
  ['labelRowOff', 'u32'],
  ['labelRows', 'u32'],
  ['termOff', 'u32'],
  ['postOff', 'u32'],
  ['postRows', 'u32'],
  ['postTf', 'u16'],
  ['recOff', 'f64'],
  ['lowerBlob', 'str'],
  ['labelBlob', 'str'],
  ['termBlob', 'str'],
] as const satisfies ReadonlyArray<readonly [keyof Segment, SectionType]>;

const pad8 = (n: number): number => (n + 7) & ~7;

function serializeIndex(seg: Segment): Buffer {
  const bodies: Buffer[] = [];
  const sections: SectionHeader[] = [];
  for (const [name, t] of SECTION_NAMES) {
    const v = seg[name] as unknown;
    const b =
      t === 'str'
        ? Buffer.from(v as string, 'utf8')
        : Buffer.from((v as ArrayBufferView).buffer, (v as ArrayBufferView).byteOffset, (v as ArrayBufferView).byteLength);
    sections.push({ n: name, t, len: b.length });
    bodies.push(b);
  }
  const header: IndexHeader = {
    v: 1,
    id: seg.id,
    rowCount: seg.rowCount,
    totalLen: seg.totalLen,
    files: seg.files.map((f) => ({
      path: f.path,
      relPath: f.relPath,
      fileName: f.fileName,
      dir: f.dir,
      mtimeMs: f.mtimeMs,
      size: f.size,
      partial: f.partial,
      rowStart: f.rowStart,
      rowEnd: f.rowEnd,
    })),
    sections,
  };
  const headerBuf = Buffer.from(JSON.stringify(header), 'utf8');
  const parts: Buffer[] = [MAGIC];
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32LE(headerBuf.length, 0);
  parts.push(lenBuf, headerBuf);
  let at = MAGIC.length + 4 + headerBuf.length;
  const padTo = (): void => {
    const p = pad8(at) - at;
    if (p) parts.push(Buffer.alloc(p));
    at += p;
  };
  for (const b of bodies) {
    padTo();
    parts.push(b);
    at += b.length;
  }
  // Trailer: total length, so a truncated file is detected on load.
  const trailer = Buffer.alloc(8);
  trailer.writeDoubleLE(at + 8, 0);
  parts.push(trailer);
  return Buffer.concat(parts);
}

/** Load a segment written by SegmentBuilder.write. Throws on any
 *  truncation or format mismatch (the caller drops the segment and
 *  re-parses its files). */
export function loadSegment(dir: string, id: number): Segment {
  const buf = fs.readFileSync(segIdxPath(dir, id));
  if (buf.length < MAGIC.length + 12 || !buf.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error(`segment ${id}: bad magic`);
  }
  if (buf.readDoubleLE(buf.length - 8) !== buf.length) throw new Error(`segment ${id}: truncated`);
  const headerLen = buf.readUInt32LE(MAGIC.length);
  const header = JSON.parse(
    buf.toString('utf8', MAGIC.length + 4, MAGIC.length + 4 + headerLen),
  ) as IndexHeader;
  if (header.v !== 1 || header.id !== id) throw new Error(`segment ${id}: bad header`);
  let at = MAGIC.length + 4 + headerLen;
  const out: Record<string, unknown> = {};
  for (const s of header.sections) {
    at = pad8(at);
    if (at + s.len > buf.length - 8) throw new Error(`segment ${id}: section overflow`);
    if (s.t === 'str') {
      out[s.n] = buf.toString('utf8', at, at + s.len);
    } else {
      // Copy into a fresh, aligned ArrayBuffer (the read buffer's own
      // offset is not guaranteed to be aligned).
      const copy = new Uint8Array(s.len);
      copy.set(buf.subarray(at, at + s.len));
      out[s.n] =
        s.t === 'u8'
          ? copy
          : s.t === 'u16'
            ? new Uint16Array(copy.buffer)
            : s.t === 'u32'
              ? new Uint32Array(copy.buffer)
              : new Float64Array(copy.buffer);
    }
    at += s.len;
  }
  const recSize = fs.statSync(segRecPath(dir, id)).size;
  const recOff = out['recOff'] as Float64Array;
  if (recOff[header.rowCount] !== recSize) throw new Error(`segment ${id}: record file mismatch`);
  const files: SegFile[] = header.files.map((f) => ({
    ...f,
    nameLower: f.fileName.toLowerCase(),
    dirLower: f.dir.toLowerCase(),
  }));
  return {
    id,
    dir,
    files,
    rowCount: header.rowCount,
    rowFile: out['rowFile'] as Uint32Array,
    rowKind: out['rowKind'] as Uint8Array,
    rowFrom: out['rowFrom'] as Uint32Array,
    rowTo: out['rowTo'] as Uint32Array,
    rowLabel: out['rowLabel'] as Uint32Array,
    rowLen: out['rowLen'] as Uint32Array,
    lowerBlob: out['lowerBlob'] as string,
    lowerOff: out['lowerOff'] as Uint32Array,
    labelBlob: out['labelBlob'] as string,
    labelOff: out['labelOff'] as Uint32Array,
    labelRowOff: out['labelRowOff'] as Uint32Array,
    labelRows: out['labelRows'] as Uint32Array,
    termBlob: out['termBlob'] as string,
    termOff: out['termOff'] as Uint32Array,
    postOff: out['postOff'] as Uint32Array,
    postRows: out['postRows'] as Uint32Array,
    postTf: out['postTf'] as Uint16Array,
    recOff,
    dead: new Uint8Array(files.length),
    deadRows: 0,
    totalLen: header.totalLen,
    fd: null,
    tokenCache: new Map(),
    scratchMark: null,
    scratchTf: null,
    scratchFlags: null,
    markStamp: 0,
  };
}

/** Write `data` to `file` crash-safely: temp file, fsync, rename. */
export async function writeAtomic(file: string, data: Buffer | string): Promise<void> {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const fh = await fsp.open(tmp, 'w');
  try {
    await fh.writeFile(data);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fsp.rename(tmp, file);
}

// ── row access ─────────────────────────────────────────────────────────

export function rowLower(seg: Segment, row: number): string {
  return seg.lowerBlob.slice(seg.lowerOff[row]!, seg.lowerOff[row + 1]!);
}

export function labelLower(seg: Segment, labelId: number): string {
  return seg.labelBlob.slice(seg.labelOff[labelId]!, seg.labelOff[labelId + 1]! - 1);
}

export function rowKindName(seg: Segment, row: number): EvidenceRowKind {
  return EVIDENCE_KINDS[seg.rowKind[row]!] ?? 'paragraph';
}

/** Read one row's original text / label / anchor from disk. */
export function readRecord(seg: Segment, row: number): RowRecord {
  if (seg.fd === RETIRED) throw new Error(`segment ${seg.id}: retired`);
  if (seg.fd === null) seg.fd = fs.openSync(segRecPath(seg.dir, seg.id), 'r');
  const start = seg.recOff[row]!;
  const len = seg.recOff[row + 1]! - start;
  const buf = Buffer.allocUnsafe(len);
  let got = 0;
  while (got < len) {
    const n = fs.readSync(seg.fd, buf, got, len - got, start + got);
    if (n <= 0) throw new Error(`segment ${seg.id}: short record read`);
    got += n;
  }
  const raw = JSON.parse(buf.toString('utf8')) as { t: string; l: string; a: AnchorDescriptor };
  return { text: raw.t, label: raw.l, anchor: raw.a };
}

/** Every record of a segment, for compaction (one sequential read). */
export function readAllRecords(seg: Segment): (row: number) => RowRecord {
  const buf = fs.readFileSync(segRecPath(seg.dir, seg.id));
  return (row) => {
    const raw = JSON.parse(
      buf.toString('utf8', seg.recOff[row]!, seg.recOff[row + 1]!),
    ) as { t: string; l: string; a: AnchorDescriptor };
    return { text: raw.t, label: raw.l, anchor: raw.a };
  };
}

/** fd sentinel: the segment is retired; its records are never reopened. */
const RETIRED = -1;

export function closeSegment(seg: Segment): void {
  if (seg.fd !== null && seg.fd !== RETIRED) {
    try {
      fs.closeSync(seg.fd);
    } catch {
      /* already closed */
    }
  }
  seg.fd = RETIRED;
}

/** Mark a file's rows dead in this segment. */
export function tombstoneFile(seg: Segment, fileIdx: number): void {
  if (seg.dead[fileIdx]) return;
  seg.dead[fileIdx] = 1;
  const f = seg.files[fileIdx]!;
  seg.deadRows += f.rowEnd - f.rowStart;
  seg.tokenCache.clear();
}

export function liveRowCount(seg: Segment): number {
  return seg.rowCount - seg.deadRows;
}

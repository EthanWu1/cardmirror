/**
 * CardMirror native file format (`.cmir`).
 *
 * The "no-roundtrip" save path: serialize the ProseMirror document
 * straight to JSON with a small format envelope, persist it as-is,
 * and parse it back without any conversion loss. Files saved this
 * way preserve everything the schema can express (including things
 * docx round-trip drops or rewrites — structural intent that
 * Word style-guessing can't recover, etc.).
 *
 * Users still get full `.docx` support for sharing with Verbatim
 * teammates; `.cmir` is the long-term canonical form for docs that
 * live entirely inside the CardMirror ecosystem.
 *
 * Format shape (current `formatVersion`):
 *
 *   {
 *     "format": "cardmirror-doc",
 *     "formatVersion": 1,
 *     "createdBy": "CardMirror 0.x",
 *     "createdAt": "2026-…",
 *     "doc": { ...PM-doc JSON },
 *     "threads": [ ...Thread[] ]   // optional
 *   }
 *
 * On disk: minified JSON, gzip-compressed (legacy plaintext files
 * still parse). Future enhancements (binary frame for images, etc.)
 * can ride formatVersion bumps; v1 keeps it simple.
 */

import { Fragment, type Node as PMNode, type NodeType } from 'prosemirror-model';
import { schema } from '../schema/index.js';
import { salvageDoc, type DroppedNode } from '../schema/salvage.js';
import { stampMissingHeadingIds, dedupeHeadingIds, HEADING_TYPE_NAMES } from '../schema/ids.js';
import {
  splitInCardAnalytics,
  flattenNestedZones,
  healAnalyticUnits,
  healCards,
  healTables,
  dropEmptyZones,
  stripImageVisualMarks,
  isHollowTablePart,
  imageHasVisualMarks,
} from '../schema/migrate.js';
import { normalizeReadingMarkers, markerCandidateMark } from '../schema/reading-marker.js';
import type { Thread } from '../editor/comments-plugin.js';
import { gzip, gzipAsync, gunzip, isGzip } from './codec.js';

/** Magic identifier present in every CardMirror native file. Rejects
 *  arbitrary JSON files. */
const FORMAT_ID = 'cardmirror-doc';

/** Current format version. Bump when the envelope or doc-JSON shape
 *  changes in a way that requires migration on parse. */
const FORMAT_VERSION = 1;

/** Canonical file extension (no leading dot). */
export const NATIVE_FILE_EXTENSION = 'cmir';

/** Where a shared `.cmir` lives as a live co-editing document. Travels inside
 *  the file so opening it anywhere can rejoin the room; the share code is the
 *  security boundary (there are no roles or revocation yet). */
export interface SharedDocMetadata {
  docId: string;
  roomId: string;
  shareCode: string;
  createdAt: string;
}

export interface NativeFile {
  format: typeof FORMAT_ID;
  formatVersion: number;
  /** App version that produced the file. Informational. */
  createdBy: string;
  /** ISO 8601 timestamp. */
  createdAt: string;
  /** ProseMirror doc JSON. Round-tripped via `PMNode.toJSON` and
   *  `Schema.nodeFromJSON`. */
  doc: unknown;
  /** Comment threads, if any. Omitted from the file when empty. */
  threads?: Thread[];
  /** Stable per-document UUID linking the local Learn annotation layer
   *  (flashcards / AI threads / schedule) to this doc across renames and
   *  format changes. Minted on first save; absent on older files. */
  docId?: string;
  /** Persistent collaboration pointer. Anyone who can read the file can use
   *  this to rejoin the encrypted shared document. */
  sharedDoc?: SharedDocMetadata;
}

export interface SerializeNativeOptions {
  /** Comment threads to embed alongside the doc. Omit when there
   *  are none. */
  threads?: readonly Thread[];
  /** App version string written into `createdBy`. Defaults to a
   *  generic "CardMirror" if not supplied. */
  appVersion?: string;
  /** Stable per-document UUID (see `NativeFile.docId`). Written only
   *  when provided, so callers that don't track it are unaffected. */
  docId?: string;
  /** Persistent collaboration pointer. Anyone who can read the file can use
   *  this to rejoin the encrypted shared document. */
  sharedDoc?: SharedDocMetadata;
}

/** Diagnostic hook for the save-time structural tripwire below. The
 *  renderer registers a listener (toast + durable log) — this module
 *  must stay UI- and DOM-free (node tooling imports it), so reporting
 *  is injected. Unset → console.error only. */
export interface SaveHealReport {
  /** The original check() failure message. */
  error: string;
  /** True when the heal chain produced a valid doc that was saved in
   *  place of the invalid one; false when even the heals couldn't fix
   *  it and the ORIGINAL bytes were saved (load will refuse them —
   *  same as before the tripwire, but now with a diagnostic trail). */
  healed: boolean;
}
let saveHealListener: ((report: SaveHealReport) => void) | null = null;
export function setSaveHealListener(cb: ((report: SaveHealReport) => void) | null): void {
  saveHealListener = cb;
}

/* ── Incremental save ──────────────────────────────────────────────────
 * ProseMirror nodes are immutable and an edit shares every untouched node
 * with the previous doc, so a save only needs to do real work for the
 * nodes an edit replaced. Two caches, both keyed weakly by node so they
 * die with the docs that hold them:
 *
 *  - `checkedNodes`: nodes that passed `check()`. `check()` reads only the
 *    node itself (content expression, attrs, marks, then its children), so
 *    a node that passed once passes forever. Skipping it loses no
 *    protection; the containers above it (whose content changed) are still
 *    checked in full.
 *  - `unitBytes`: the UTF-8 JSON of each "unit" (a node that can't hold a
 *    card: cards, headings, tables, top-level paragraphs…). Containers that
 *    can hold cards (the doc, zones) are rebuilt every save by joining their
 *    children's bytes, so the cache holds each unit's bytes once and no
 *    container duplicates them. The joined bytes are identical to
 *    `JSON.stringify(node.toJSON())` (same key order as Node.toJSON; tests
 *    compare the two).
 */
const checkedNodes = new WeakSet<PMNode>();
const unitBytes = new WeakMap<PMNode, Uint8Array>();
const holdsUnitsByType = new Map<NodeType, boolean>();
const utf8 = new TextEncoder();
const COMMA = utf8.encode(',');

/** Can this node's type hold a card (the doc, zones)? Such containers are
 *  joined from their children each save; everything else is a cached unit. */
function holdsUnits(node: PMNode): boolean {
  let v = holdsUnitsByType.get(node.type);
  if (v === undefined) {
    const card = schema.nodes['card'];
    v = !!card && !node.isTextblock && node.type.contentMatch.matchType(card) !== null;
    holdsUnitsByType.set(node.type, v);
  }
  return v;
}

function hasOwnKeys(obj: object): boolean {
  // Same test Node.toJSON uses to decide whether to write `attrs`.
  for (const _key in obj) return true;
  return false;
}

/** `node.check()`, skipping subtrees that already passed. Same errors as
 *  `check()`: a container's own content, attrs and marks are checked here,
 *  then each child (in full unless it passed before). */
function checkWithCache(node: PMNode): void {
  if (checkedNodes.has(node)) return;
  if (holdsUnits(node) && node.type.validContent(Fragment.empty)) {
    if (!node.type.validContent(node.content)) {
      throw new RangeError(
        `Invalid content for node ${node.type.name}: ${node.content.toString().slice(0, 50)}`,
      );
    }
    // The node's own attrs and marks, without its children (an empty
    // copy is valid content, checked just above).
    node.copy(Fragment.empty).check();
    node.forEach(checkWithCache);
  } else {
    node.check();
  }
  checkedNodes.add(node);
}

/** Push the UTF-8 JSON of `node` (exactly `JSON.stringify(node.toJSON())`)
 *  onto `out` as chunks, reusing cached unit bytes. */
function collectNodeJson(node: PMNode, out: Uint8Array[]): void {
  if (!holdsUnits(node)) {
    let bytes = unitBytes.get(node);
    if (!bytes) {
      bytes = utf8.encode(JSON.stringify(node.toJSON()));
      unitBytes.set(node, bytes);
    }
    out.push(bytes);
    return;
  }
  // Key order mirrors Node.toJSON: type, attrs, content, marks.
  let head = `{"type":${JSON.stringify(node.type.name)}`;
  if (hasOwnKeys(node.attrs)) head += `,"attrs":${JSON.stringify(node.attrs)}`;
  const tail = node.marks.length
    ? `,"marks":${JSON.stringify(node.marks.map((m) => m.toJSON()))}}`
    : '}';
  if (node.content.size) {
    out.push(utf8.encode(`${head},"content":[`));
    node.forEach((child, _offset, i) => {
      if (i > 0) out.push(COMMA);
      collectNodeJson(child, out);
    });
    out.push(utf8.encode(`]${tail}`));
  } else {
    out.push(utf8.encode(head + tail));
  }
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/** Save-time structural tripwire (structural-integrity audit, tier 1).
 *  No save path validated anything: an invalid live doc reached the
 *  crash journal within seconds and the real file at the next autosave
 *  — which is exactly how both hollow-shell field incidents persisted.
 *  Every save now runs `doc.check()`; an invalid doc is healed with
 *  the same known-shape passes the load path uses and the HEALED doc
 *  is saved, with the failure reported via the listener — catching the
 *  (still unidentified) producer red-handed at its first save. A doc
 *  the heals can't fix saves UNCHANGED: a save must never be refused
 *  (the journal is the crash lifeline), the original bytes preserve
 *  the forensic shape, and load-time treats them exactly as it would
 *  have before. check() is a tree walk on par with the toJSON() walk
 *  below, and gzip dominates both. */
function tripwireForSave(doc: PMNode): PMNode {
  try {
    checkWithCache(doc);
    return doc;
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    const healedDoc = healTables(healCards(healAnalyticUnits(doc)));
    let healed = false;
    let out = doc;
    try {
      healedDoc.check();
      healed = true;
      out = healedDoc;
    } catch {
      /* unhealable — save the original, report below */
    }
    if (saveHealListener) saveHealListener({ error, healed });
    else console.error(`[cardmirror] invalid doc at save (healed=${healed}): ${error}`);
    return out;
  }
}

/** Build the minified-JSON envelope both serialize variants gzip-wrap.
 *  Minified: gzip makes pretty-printing pointless for inspection
 *  (`gunzip file.cmir | jq` restores it on demand). Compression yields
 *  ~10× smaller files; the gzip magic (0x1F 0x8B) lets `parseNative`
 *  tell compressed files from legacy plaintext ones (which begin
 *  with `{`). Exported for tests and benchmarks only. */
export function buildNativeEnvelope(doc: PMNode, opts: SerializeNativeOptions): Uint8Array {
  // Same bytes as JSON.stringify of the whole NativeFile object (keys in
  // this order), but the doc's JSON is assembled from cached pieces — see
  // "Incremental save" above.
  const head: Pick<NativeFile, 'format' | 'formatVersion' | 'createdBy' | 'createdAt'> = {
    format: FORMAT_ID,
    formatVersion: FORMAT_VERSION,
    createdBy: opts.appVersion ?? 'CardMirror',
    createdAt: new Date().toISOString(),
  };
  const saved = tripwireForSave(doc);
  const rest: Pick<NativeFile, 'threads' | 'docId' | 'sharedDoc'> = {};
  if (opts.threads && opts.threads.length > 0) {
    rest.threads = [...opts.threads];
  }
  if (opts.docId) {
    rest.docId = opts.docId;
  }
  if (opts.sharedDoc) {
    rest.sharedDoc = { ...opts.sharedDoc };
  }
  const headJson = JSON.stringify(head);
  const restJson = JSON.stringify(rest);
  const chunks: Uint8Array[] = [utf8.encode(`${headJson.slice(0, -1)},"doc":`)];
  collectNodeJson(saved, chunks);
  chunks.push(utf8.encode(restJson === '{}' ? '}' : `,${restJson.slice(1)}`));
  return concatBytes(chunks);
}

/** Serialize a ProseMirror doc + optional threads to bytes in the
 *  CardMirror native format. */
export function serializeNative(
  doc: PMNode,
  opts: SerializeNativeOptions = {},
): Uint8Array {
  return gzip(buildNativeEnvelope(doc, opts));
}

/** `serializeNative`, but the gzip DEFLATE runs off the main thread
 *  (see `gzipAsync`) — same bytes for the same envelope. For the
 *  editor's debounced journal/autosave paths, where the sync variant's
 *  compression stalls typing on large docs. The JSON envelope build
 *  (which must read the live doc) stays synchronous either way. */
export function serializeNativeAsync(
  doc: PMNode,
  opts: SerializeNativeOptions = {},
): Promise<Uint8Array> {
  const last = lastAsyncSerialize;
  if (last && last.doc === doc && sameSerializeInputs(last.opts, opts)) return last.bytes;
  const bytes = gzipAsync(buildNativeEnvelope(doc, opts));
  lastAsyncSerialize = { doc, opts: { ...opts, threads: opts.threads ? [...opts.threads] : undefined }, bytes };
  // A failed gzip must not be served to the next caller.
  bytes.catch(() => {
    if (lastAsyncSerialize?.bytes === bytes) lastAsyncSerialize = null;
  });
  return bytes;
}

/** The last `serializeNativeAsync` call. After a typing pause the crash
 *  journal (3s) and autosave (5s) each serialize the same doc: a full
 *  `check()` + `toJSON` + stringify + gzip, twice. Docs and comment threads
 *  are immutable (an edit makes new ones), so the same doc with the same
 *  thread objects and id yields the same bytes and the second caller gets
 *  the first one's. Only `createdAt` differs, by the few seconds between. */
let lastAsyncSerialize: {
  doc: PMNode;
  opts: SerializeNativeOptions;
  bytes: Promise<Uint8Array>;
} | null = null;

function sameSerializeInputs(a: SerializeNativeOptions, b: SerializeNativeOptions): boolean {
  if (a.docId !== b.docId || a.appVersion !== b.appVersion) return false;
  // The room pointer is part of the envelope: a journal write without it must
  // not hand its bytes to the autosave that carries it (or the reverse).
  if (!sameSharedDoc(a.sharedDoc ?? null, b.sharedDoc ?? null)) return false;
  const ta = a.threads ?? [];
  const tb = b.threads ?? [];
  return ta.length === tb.length && ta.every((t, i) => t === tb[i]);
}

function sameSharedDoc(a: SharedDocMetadata | null, b: SharedDocMetadata | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.docId === b.docId &&
    a.roomId === b.roomId &&
    a.shareCode === b.shareCode &&
    a.createdAt === b.createdAt
  );
}

export interface ParseNativeResult {
  doc: PMNode;
  /** Empty array when the file had no threads. */
  threads: Thread[];
  /** Stable per-document UUID, or null on files that predate it. */
  docId: string | null;
  /** Persistent collaboration pointer, or null for ordinary/local files. */
  sharedDoc: SharedDocMetadata | null;
  meta: {
    createdBy: string;
    createdAt: string;
    formatVersion: number;
  };
}

/** The "damaged file" refusal — a distinct class so open flows can
 *  tell "this parsed but is structurally invalid" (salvage may apply)
 *  from "these bytes aren't a CardMirror file at all". */
export class NativeDamagedError extends Error {
  override name = 'NativeDamagedError';
}

/** Parse CardMirror native bytes back into a doc + threads. Throws
 *  with a descriptive message when the bytes aren't a valid CardMirror
 *  file — caller can show that to the user. */
/** Validate the embedded pointer. A partial or malformed block is treated as
 *  absent rather than trusted — a bad roomId would send the opener at a room
 *  that does not exist. */
function parseSharedDoc(value: unknown): SharedDocMetadata | null {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Partial<SharedDocMetadata>;
  if (
    typeof raw.docId !== 'string' ||
    !raw.docId ||
    typeof raw.roomId !== 'string' ||
    !raw.roomId ||
    typeof raw.shareCode !== 'string' ||
    !raw.shareCode ||
    typeof raw.createdAt !== 'string' ||
    !raw.createdAt
  ) {
    return null;
  }
  return {
    docId: raw.docId,
    roomId: raw.roomId,
    shareCode: raw.shareCode,
    createdAt: raw.createdAt,
  };
}

/** One read-only walk over a freshly parsed doc that says which of the
 *  deep load passes could change it. Each flag is conservative: false only
 *  when the pass would return its input unchanged. The doc-root passes
 *  that run between them only regroup existing nodes (never add a heading,
 *  table, cell, image mark or font colour), so a flag read on the raw doc
 *  still holds when the pass runs later in the chain. */
function scanLoadRepairs(doc: PMNode): {
  headingIds: boolean;
  tables: boolean;
  imageMarks: boolean;
  readingMarkers: boolean;
} {
  let headingIds = false;
  let tables = false;
  let imageMarks = false;
  let readingMarkers = false;
  const seen = new Set<string>();
  doc.descendants((node) => {
    if (node.isText) {
      if (!readingMarkers && markerCandidateMark(node)) readingMarkers = true;
      return false;
    }
    if (HEADING_TYPE_NAMES.has(node.type.name)) {
      const id = (node.attrs as Record<string, unknown>)['id'];
      // stampMissingHeadingIds: a null id. dedupeHeadingIds: a repeated one.
      if (id == null) headingIds = true;
      else if (typeof id === 'string' && id) {
        if (seen.has(id)) headingIds = true;
        else seen.add(id);
      }
    }
    if (!tables && isHollowTablePart(node)) tables = true;
    if (!imageMarks && imageHasVisualMarks(node)) imageMarks = true;
    return true;
  });
  return { headingIds, tables, imageMarks, readingMarkers };
}

/** The load repair chain: stampMissingHeadingIds → dedupeHeadingIds →
 *  splitInCardAnalytics → flattenNestedZones → healAnalyticUnits →
 *  healCards → healTables → dropEmptyZones → stripImageVisualMarks →
 *  normalizeReadingMarkers. The deep (every-node) passes run only when the
 *  pre-scan saw something they would change; skipped, each would have
 *  returned its input as is. The doc-root passes are cheap and always run.
 *  Exported for tests and benchmarks. */
export function repairLoadedDoc(raw: PMNode): PMNode {
  const need = scanLoadRepairs(raw);
  let doc = need.headingIds ? dedupeHeadingIds(stampMissingHeadingIds(raw)) : raw;
  doc = healCards(healAnalyticUnits(flattenNestedZones(splitInCardAnalytics(doc))));
  if (need.tables) doc = healTables(doc);
  doc = dropEmptyZones(doc);
  if (need.imageMarks) doc = stripImageVisualMarks(doc);
  if (need.readingMarkers) doc = normalizeReadingMarkers(doc);
  return doc;
}

export function parseNative(bytes: Uint8Array): ParseNativeResult {
  return parseNativeImpl(bytes, false);
}

/** Last-resort variant: when the doc fails `check()` even after the
 *  heal chain, run `salvageDoc` (drop the minimal invalid subtrees,
 *  fill required content) and return the valid remainder plus a
 *  report of what was dropped. Still throws when even salvage can't
 *  produce a valid doc. Callers MUST get user consent before opening
 *  the result, must open it WITHOUT the original's file handle (first
 *  save forces Save As, preserving the damaged original for
 *  forensics), and should log the drop report. */
export function parseNativeSalvage(
  bytes: Uint8Array,
): ParseNativeResult & { dropped: DroppedNode[] } {
  const result = parseNativeImpl(bytes, true);
  return { ...result, dropped: result.dropped ?? [] };
}

function parseNativeImpl(
  bytes: Uint8Array,
  salvage: boolean,
): ParseNativeResult & { dropped?: DroppedNode[] } {
  // An empty read is the tell-tale of a cloud "online-only" placeholder
  // (Dropbox / iCloud Drive) that hasn't downloaded: `readFile` hands back 0
  // bytes instead of the real content, which would otherwise die cryptically as
  // "failed to parse JSON (Unexpected end of JSON input)". Say what's actually
  // wrong and how to fix it.
  if (bytes.length === 0) {
    throw new Error(
      'This file is empty or hasn’t finished downloading. If it lives in Dropbox ' +
        'or iCloud Drive, it may be set to “online only” — make it available ' +
        'offline (in Finder, right-click → Make available offline / Download Now), ' +
        'then open it again.',
    );
  }
  let parsed: unknown;
  try {
    // Compressed files (gzip magic) inflate first; legacy plaintext files
    // (begin with `{`) pass straight through.
    const raw = isGzip(bytes) ? gunzip(bytes) : bytes;
    const text = new TextDecoder().decode(raw);
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(
      `Not a CardMirror file: failed to parse JSON (${err instanceof Error ? err.message : err}).`,
    );
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('Not a CardMirror file: expected a JSON object.');
  }
  const file = parsed as Partial<NativeFile>;
  if (file.format !== FORMAT_ID) {
    throw new Error(
      `Not a CardMirror file: missing or unrecognized format identifier (${String(file.format)}).`,
    );
  }
  if (typeof file.formatVersion !== 'number') {
    throw new Error('CardMirror file is missing formatVersion.');
  }
  if (file.formatVersion > FORMAT_VERSION) {
    throw new Error(
      `CardMirror file uses formatVersion ${file.formatVersion}, which is newer than this build supports (max ${FORMAT_VERSION}). Update CardMirror to read this file.`,
    );
  }
  if (file.doc === undefined) {
    throw new Error('CardMirror file is missing its doc field.');
  }
  // Defensive: stamp any heading whose `id` came in null. Old
  // files written before the alpha.6 F2 fix can contain
  // synthesized tag nodes that PM's schema fitter built from the
  // tag attrs' defaults, missing the id-generation step every code
  // path uses (see `stampMissingHeadingIds`'s JSDoc for the
  // mechanism). An id-less heading is invisible to the nav-pane
  // highlight + jump and to the level filter, so this stamps a
  // fresh id at load to repair the doc in place.
  // Then split out any `analytic` that an older file stored INSIDE a card
  // (`analytic` is no longer legal card content — it anchors its own
  // analytic_unit). `nodeFromJSON` builds the now-invalid node without
  // validating; this rewrites it into a trailing analytic_unit before the doc
  // reaches the editor. See `schema/migrate.ts`.
  let doc: PMNode;
  let dropped: DroppedNode[] | undefined;
  try {
    // Last: reading markers get their role exactly where a marker is
    // (legacy red `Marked h:mm` runs gain it; mangled markers lose it) —
    // see schema/reading-marker.ts.
    doc = repairLoadedDoc(schema.nodeFromJSON(file.doc));
    if (doc.type !== schema.nodes['doc']) {
      throw new Error(`top-level node is "${doc.type.name}", not a document`);
    }
    // Reject-invalid, not heal-known-only (PR #25 review): `nodeFromJSON`
    // builds invalid STRUCTURE of known types without complaint (only
    // unknown node/mark types throw), and a `.cmir` reaches this parser
    // with one double-click via the OS file association — so a crafted or
    // corrupted file must fail CLEANLY here, not load broken state that
    // misbehaves later. The heal passes above run first: they exist for
    // specific known-legacy shapes, and a healed doc passes; `check()`
    // walks everything else (content expressions, mark constraints) and
    // throws with a precise location. In salvage mode a check failure
    // falls through to `salvageDoc` — minimal drops, user-consented at
    // the call site — and only an unsalvageable doc still refuses.
    try {
      doc.check();
    } catch (checkErr) {
      if (!salvage) throw checkErr;
      const salvaged = salvageDoc(doc);
      if (!salvaged) throw checkErr;
      doc = salvaged.doc;
      dropped = salvaged.dropped;
    }
  } catch (err) {
    throw new NativeDamagedError(
      `This CardMirror file is damaged and can’t be opened (${
        err instanceof Error ? err.message : String(err)
      }).`,
    );
  }
  return {
    doc,
    threads: Array.isArray(file.threads) ? file.threads : [],
    docId: typeof file.docId === 'string' && file.docId ? file.docId : null,
    sharedDoc: parseSharedDoc(file.sharedDoc),
    meta: {
      createdBy: typeof file.createdBy === 'string' ? file.createdBy : '',
      createdAt: typeof file.createdAt === 'string' ? file.createdAt : '',
      formatVersion: file.formatVersion,
    },
    ...(dropped ? { dropped } : {}),
  };
}

/** Quick non-throwing check for whether bytes start with our format
 *  identifier — useful for ambiguous file picks where the extension
 *  is missing or unreliable. */
export function looksLikeNative(bytes: Uint8Array): boolean {
  // Compressed files: inflate (only happens on an ambiguous single-file
  // pick, never in bulk) and check the inflated head.
  let head: Uint8Array = bytes;
  if (isGzip(bytes)) {
    try {
      head = gunzip(bytes);
    } catch {
      return false;
    }
  }
  // Peek at the first ~256 chars; the `format` key lands in the
  // first few-dozen bytes of any well-formed file we produce.
  return new TextDecoder().decode(head.subarray(0, 256)).includes(`"${FORMAT_ID}"`);
}

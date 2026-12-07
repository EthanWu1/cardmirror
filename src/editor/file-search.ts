/**
 * Command-palette file search (the `f` prefix) — pure logic.
 *
 * Two layers, both on-demand (no persistent index yet; see
 * ARCHITECTURE.md §11 "corpus search"):
 *   1. File layer  — match `.cmir` filenames recursively found under
 *      the configured search root (the palette does the I/O).
 *   2. Object layer — once a file is picked, parse it and surface its
 *      structural objects (blocks / tags / cites / …) so the user can
 *      search WITHIN it and insert one. Each object carries the doc
 *      slice that gets inserted, mirroring quick cards / dropzone.
 *
 * Matching is the same order-independent multi-token substring AND
 * ranking the rest of the palette uses (see quick-cards-match.ts) —
 * "block search style", not edit-distance fuzz.
 */

import type { Node as PMNode } from 'prosemirror-model';
import { collectHeadings, computeHeadingRange } from './headings.js';
import { createDescriptorBuilder, type AnchorDescriptor } from './learn-anchor.js';

/** Structural object kinds that can appear in within-file results. */
export type FileObjectKind = 'pocket' | 'hat' | 'block' | 'tag' | 'cite' | 'analytic';

/** All kinds, in outline order — the order the settings checklist
 *  shows them and the order results group in. */
export const FILE_OBJECT_KINDS: FileObjectKind[] = [
  'pocket',
  'hat',
  'block',
  'tag',
  'cite',
  'analytic',
];

export const FILE_OBJECT_KIND_LABELS: Record<FileObjectKind, string> = {
  pocket: 'Pocket',
  hat: 'Hat',
  block: 'Block',
  tag: 'Tag',
  cite: 'Cite',
  analytic: 'Analytic',
};

/** Short badge text shown on a within-file result row. */
export const FILE_OBJECT_KIND_BADGES: Record<FileObjectKind, string> = {
  pocket: 'POC',
  hat: 'HAT',
  block: 'BLK',
  tag: 'TAG',
  cite: 'CITE',
  analytic: 'ANL',
};

/** A `.cmir` file discovered under the search root. */
export interface FileEntry {
  /** Absolute path (open target). */
  path: string;
  /** Path relative to the search root (for the dir hint). */
  relPath: string;
  /** Bare filename (the match + display target). */
  name: string;
  /** Last-modified time — the version key for the warm cache. */
  mtimeMs: number;
  /** `name` lowercased once at list-build time. Matching runs over the
   *  whole corpus on every keystroke; lowercasing there allocated two
   *  strings per file per keystroke. Build via `makeFileEntry`. */
  nameLower: string;
  /** Lowercased directory portion of `relPath` (the secondary match
   *  field), precomputed for the same reason. */
  dirLower: string;
  /** On-disk bytes, when the lister supplied them. The evidence indexer skips
   *  files past its byte cap without reading them; absent means "unknown, read
   *  it and find out". */
  size?: number;
}

/** Build a FileEntry from a listing row, deriving the display name and
 *  the precomputed lowercase match fields in one place. */
export function makeFileEntry(path: string, relPath: string, mtimeMs: number): FileEntry {
  const name = stripFileExt(baseName(relPath));
  return {
    path,
    relPath,
    name,
    mtimeMs,
    nameLower: name.toLowerCase(),
    dirLower: dirName(relPath).toLowerCase(),
  };
}

/** A structural object inside a parsed file — a search hit (flat). */
export interface FileObject {
  kind: FileObjectKind;
  /** Match + display text (heading text, or the cite string). */
  label: string;
  /** Secondary text — the owning tag for a cite, else ''. */
  detail: string;
  /** For a `tag` object, the cite text of its card (author/date), so a
   *  tag is findable by its citation — mirrors Ctrl-F, which can match
   *  a tag's card via the cite_paragraph. Used for matching AND shown
   *  as the row's secondary text. Undefined when the card has no cite. */
  cite?: string;
  /** Doc range to slice on insert. Sliced lazily from the kept parsed
   *  doc (the palette holds it for the dive), so a dive never eagerly
   *  builds or holds a slice for every object. */
  from: number;
  to: number;
}

/** One row of a file's outline (the nav-pane-style browse) — the full
 *  structural hierarchy, indented by `level`. Cites are not headings, so
 *  they never appear here; they only surface when you type a query. */
export interface OutlineEntry {
  /** 1 Pocket · 2 Hat · 3 Block · 4 Tag/Analytic. */
  level: number;
  kind: FileObjectKind;
  label: string;
  from: number;
  to: number;
}

/** True when `path` IS an excluded entry or lives under an excluded
 *  folder. Separator-aware prefixing: excluding `/a/b` covers
 *  `/a/b/x.cmir` but never `/a/bc/x.cmir` (both `/` and `\`). Exact
 *  string compare — exclusions and listings come from the same native
 *  pickers/scans, so their casing and shape agree. */
export function isPathExcluded(path: string, exclusions: readonly string[]): boolean {
  return exclusions.some((ex) => isAtOrUnder(path, ex));
}

/** Drop excluded entries from a listing. The ONE choke point for the
 *  exclusion setting: it runs where listings become the palette's file
 *  list, so excluded files never reach results, ranking, or the warm
 *  pass (which only warms paths present in the list — an excluded pin
 *  goes dormant rather than being unpinned). */
export function filterExcludedFiles(
  files: readonly FileEntry[],
  exclusions: readonly string[],
): FileEntry[] {
  if (exclusions.length === 0) return [...files];
  return files.filter((f) => !isPathExcluded(f.path, exclusions));
}

/** Folder priority sections for the file search (Settings → File search).
 *  Entries are folders or single files; each covers everything beneath it.
 *    highest   — matches here list above every other match
 *    preferred — matches here win ties: above equally good matches
 *                elsewhere, below better ones */
export interface FolderPriority {
  highest: readonly string[];
  preferred: readonly string[];
}

/** 0 normal · 1 preferred · 2 highest. */
export type PriorityLevel = 0 | 1 | 2;

/** True when `path` is `dir` or lives beneath it (separator-aware, both
 *  `/` and `\`; a trailing separator on `dir` is tolerated). */
function isAtOrUnder(path: string, dir: string): boolean {
  const d = dir.replace(/[\\/]+$/, '');
  if (!d) return false;
  if (path === d) return true;
  return (
    path.length > d.length &&
    path.startsWith(d) &&
    (path[d.length] === '/' || path[d.length] === '\\')
  );
}

/** The priority section `path` falls in. The deepest (longest) matching
 *  entry across both sections wins, so a preferred subfolder inside a
 *  highest-priority folder is just preferred. */
export function folderPriorityFor(path: string, priority: FolderPriority): PriorityLevel {
  let level: PriorityLevel = 0;
  let bestLen = -1;
  const scan = (dirs: readonly string[], lvl: PriorityLevel): void => {
    for (const d of dirs) {
      // Depth is judged on the folder itself: a trailing separator is not
      // one level deeper (`/A/` in one list must not outrank `/A` in the
      // other — the same folder; highest, scanned first, keeps the tie).
      const len = d.replace(/[\\/]+$/, '').length;
      if (len > bestLen && isAtOrUnder(path, d)) {
        level = lvl;
        bestLen = len;
      }
    }
  };
  scan(priority.highest, 2);
  scan(priority.preferred, 1);
  return level;
}

/** Bare filename from a path/relPath (handles `/` and `\`). */
export function baseName(p: string): string {
  const m = p.split(/[\\/]/);
  return m[m.length - 1] ?? p;
}

/** Openable format of a listed file, by extension. The file scan yields
 *  only `.cmir` and `.docx`, so anything not `.docx` is treated as `cmir`. */
/** Formats the app can open. `.cmflow` is openable but has no searchable
 *  document object, so the evidence indexer skips it. */
export type OpenableFileFormat = 'cmir' | 'docx' | 'cmflow';

export function fileFormat(pathOrName: string): OpenableFileFormat {
  if (/\.docx$/i.test(pathOrName)) return 'docx';
  if (/\.cmflow$/i.test(pathOrName)) return 'cmflow';
  return 'cmir';
}

/** Display name for a listed file: the openable extension (.cmir/.docx)
 *  stripped, since the result row badges the format separately. Other dots
 *  in the name are left intact. */
export function stripFileExt(name: string): string {
  return name.replace(/\.(cmir|docx)$/i, '');
}

/** Directory portion of a relPath ('' for a top-level file). */
export function dirName(relPath: string): string {
  const i = Math.max(relPath.lastIndexOf('/'), relPath.lastIndexOf('\\'));
  return i < 0 ? '' : relPath.slice(0, i);
}

/** Does `tok` begin at a word boundary anywhere in `text` (both lowercased)?
 *  "war" is a word-start of "at: warming" but not of "software". */
function startsAtWordBoundary(text: string, tok: string): boolean {
  for (let i = text.indexOf(tok); i >= 0; i = text.indexOf(tok, i + 1)) {
    if (i === 0 || !/[a-z0-9]/.test(text[i - 1]!)) return true;
  }
  return false;
}

/** Lowercased whitespace-split query tokens — the palette's shared
 *  tokenization, exported (with `matchesAllTokens`) for filter-style
 *  surfaces like the live-view picker that share the matching but keep
 *  their own ordering. */
export function tokenizeQuery(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

/** Order-independent multi-token AND-match: every token must land in the
 *  primary field or (when non-empty) the secondary field. Both fields
 *  must already be lowercase. This is the predicate `matchTier` builds
 *  its relevance tiers on. */
export function matchesAllTokens(p: string, s: string, tokens: readonly string[]): boolean {
  for (const tok of tokens) {
    if (!p.includes(tok) && !(s !== '' && s.includes(tok))) return false;
  }
  return true;
}

/** Relevance tier for a candidate, or null when it doesn't match every token.
 *  Lower is better. Tiers key off the PRIMARY field (a heading's label, a
 *  file's name); a match that only lands in the SECONDARY field (a card's cite,
 *  a file's folder) is the weakest tier, so a primary hit always outranks it.
 *    0 exact · 1 prefix · 2 phrase at word-start · 3 phrase · 4 word-start
 *    scatter · 5 substring scatter · 6 secondary-only
 *  `p` and `s` must already be lowercase — this runs per item per
 *  keystroke over the whole corpus, so callers precompute (files) or
 *  lower in their getter (in-file objects). Tokens contain no
 *  whitespace, so per-field `includes` is equivalent to the joined
 *  haystack it replaces (a token can never span the field boundary). */
function matchTier(
  p: string,
  s: string,
  tokens: readonly string[],
  q: string,
  t0: string,
): number | null {
  if (!matchesAllTokens(p, s, tokens)) return null;
  if (p === q) return 0;
  if (p.startsWith(q)) return 1;
  // The query's words appearing TOGETHER, in order, beats the same words
  // scattered across the field — see matchTierLower for the reasoning.
  if (p.includes(q)) return startsAtWordBoundary(p, q) ? 2 : 3;
  if (tokens.every((tok) => p.includes(tok))) return startsAtWordBoundary(p, t0) ? 4 : 5;
  return 6;
}

/** Order-independent multi-token AND-match, ranked by relevance tier
 *  (exact → prefix → word-start → substring → secondary-only), ties broken by
 *  `tiebreak`. A stable no-op tiebreak (`() => 0`) preserves input order. An
 *  empty query returns everything, ordered only by the tiebreak.
 *  `primary`/`secondary` getters must return LOWERCASE text (see
 *  `matchTier`). */
function rank<T>(
  items: readonly T[],
  query: string,
  primary: (t: T) => string,
  secondary: (t: T) => string,
  tiebreak: (a: T, b: T) => number,
): T[] {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return [...items].sort(tiebreak);
  const q = tokens.join(' ');
  const t0 = tokens[0]!;
  const matched: Array<{ item: T; tier: number }> = [];
  for (const item of items) {
    const tier = matchTier(primary(item), secondary(item), tokens, q, t0);
    if (tier !== null) matched.push({ item, tier });
  }
  return matched
    .sort((a, b) => a.tier - b.tier || tiebreak(a.item, b.item))
    .map((r) => r.item);
}

/** Same-tier ordering for the file search (the setting the user picks). */
export type FileTiebreak = 'recency' | 'alphabetical';

export function searchFiles(
  files: readonly FileEntry[],
  query: string,
  tiebreak: FileTiebreak = 'recency',
  priority?: FolderPriority,
): FileEntry[] {
  if (priority && (priority.highest.length > 0 || priority.preferred.length > 0)) {
    return searchFilesByPriority(files, query, tiebreak, priority);
  }
  // Match the bare name first; the folder (from relPath) is the secondary
  // field, so "neg warming" finds Neg/Warming DA — ranked below a name hit.
  const cmp: (a: FileEntry, b: FileEntry) => number =
    tiebreak === 'alphabetical'
      ? (a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase())
      : (a, b) => b.mtimeMs - a.mtimeMs; // recency: most-recently-modified first
  return rank(
    files,
    query,
    (f) => f.nameLower,
    (f) => f.dirLower,
    cmp,
  );
}

/** `searchFiles` with folder priority: highest-priority matches first, then
 *  the rest; within each, by match tier, preferred before normal inside a
 *  tier, then the tiebreak. An empty query lists highest, preferred, normal.
 *  Kept separate so the unprioritized path — the common case, run per
 *  keystroke over the whole corpus — pays nothing for the feature. */
function searchFilesByPriority(
  files: readonly FileEntry[],
  query: string,
  tiebreak: FileTiebreak,
  priority: FolderPriority,
): FileEntry[] {
  const cmp: (a: FileEntry, b: FileEntry) => number =
    tiebreak === 'alphabetical'
      ? (a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase())
      : (a, b) => b.mtimeMs - a.mtimeMs;
  const tokens = tokenizeQuery(query);
  const q = tokens.join(' ');
  const t0 = tokens[0] ?? '';
  const matched: Array<{ item: FileEntry; tier: number; level: PriorityLevel }> = [];
  for (const f of files) {
    const tier = tokens.length === 0 ? 0 : matchTier(f.nameLower, f.dirLower, tokens, q, t0);
    if (tier === null) continue;
    matched.push({ item: f, tier, level: folderPriorityFor(f.path, priority) });
  }
  const top = (l: PriorityLevel): number => (l === 2 ? 0 : 1);
  return matched
    .sort(
      (a, b) =>
        top(a.level) - top(b.level) || a.tier - b.tier || b.level - a.level || cmp(a.item, b.item),
    )
    .map((r) => r.item);
}

export function searchFileObjects(objects: readonly FileObject[], query: string): FileObject[] {
  // Match a tag by its label OR its card's cite text (author/date); the cite is
  // the secondary field, so a label hit outranks a cite-only hit. Same-tier
  // ties stay in document order (stable no-op tiebreak).
  return rank(
    objects,
    query,
    (o) => o.label.toLowerCase(),
    (o) => o.cite?.toLowerCase() ?? '',
    () => 0,
  );
}

/**
 * Walk a parsed `.cmir` doc once and produce both:
 *   - `objects`: the flat, searchable hits of the enabled kinds (+ cites)
 *   - `outline`: the full structural hierarchy for the nav-pane-style
 *     browse, every heading with its level (cites excluded — not headings)
 *
 * Each carries a doc range, not a materialized slice: the caller keeps
 * the parsed doc and slices on insert, so a dive doesn't build a slice
 * for every heading up front. Insertion granularity is whatever
 * `computeHeadingRange` returns:
 *   - tag / cite           → the enclosing card (tag + body)
 *   - block / hat / pocket  → the heading + everything under it
 *   - analytic              → the analytic unit / card
 *
 * Cites aren't a heading type: each tag entry carries the cite text of
 * its card, so a `cite` object piggybacks on the tag entry (same range).
 */
export function extractFile(
  doc: PMNode,
  enabled: ReadonlySet<FileObjectKind>,
): { objects: FileObject[]; outline: OutlineEntry[] } {
  const needCite = enabled.has('cite');
  // Always collect cite text: a tag is searchable by its cite even when
  // the standalone `cite` object kind is off (that only gates the
  // separate CITE rows below).
  const entries = collectHeadings(doc);
  const objects: FileObject[] = [];
  const outline: OutlineEntry[] = [];
  for (const entry of entries) {
    const kind = entry.type as FileObjectKind; // pocket/hat/block/tag/analytic
    const range = computeHeadingRange(doc, entry);
    if (!range) continue;
    const { from, to } = range;
    const label = entry.text.trim();
    // Outline: the full structure, independent of the enabled set.
    outline.push({ level: entry.level, kind, label, from, to });
    // Search hits: enabled kinds (with a label), plus cites.
    if (enabled.has(kind) && label !== '') {
      const obj: FileObject = { kind, label, detail: '', from, to };
      // Carry the card's cite on the tag so it's findable by citation.
      if (kind === 'tag' && entry.cite) obj.cite = entry.cite;
      objects.push(obj);
    }
    if (needCite && entry.type === 'tag' && entry.cite) {
      objects.push({ kind: 'cite', label: entry.cite.trim(), detail: label, from, to });
    }
  }
  return { objects, outline };
}

// ── Evidence rows ────────────────────────────────────────────────────
//
// Searching INSIDE files — tags, cites, card bodies — not just filenames.
// This is what the parallel evidence indexer (evidence-index.ts) feeds, and
// it reuses the ranking helpers above rather than adding a second scorer.

export type EvidenceRowKind =
  | FileObjectKind
  | 'body'
  | 'undertag'
  | 'paragraph';

export interface EvidenceSearchRow {
  kind: EvidenceRowKind;
  /** Absolute path to open. */
  filePath: string;
  /** Display filename without openable extension. */
  fileName: string;
  relPath: string;
  mtimeMs: number;
  /** Nearest structural label for display/ranking. */
  label: string;
  /** The indexed textblock text. */
  text: string;
  /** Short preview centered around the query match. */
  snippet: string;
  /** Text descriptor used after opening to select and scroll to the result. */
  anchor: AnchorDescriptor;
  from: number;
  to: number;
  /** Optional pre-lowercased combined search text for hot search paths. */
  searchText?: string;
}

/** Bare filename from a path/relPath (handles `/` and `\`). */

/** Whitespace other than single spaces. Extraction already collapses it, so
 *  this only trips for rows built elsewhere (tests, older producers). */
const IRREGULAR_WHITESPACE = /\s\s|[^\S ]/;

/** The row's lowercase search haystack: its text (whitespace-normalized),
 *  then label, file name and folder. The text comes FIRST and ends at the
 *  first '\n' — normalized text holds none — so the ranker reads it back as
 *  a prefix instead of keeping a second lowercase copy of every row. */
export function evidenceSearchText(row: EvidenceSearchRow): string {
  // Memoized onto the row: this ran four toLowerCase calls per row per
  // keystroke across the whole corpus before.
  if (row.searchText !== undefined) return row.searchText;
  let text = row.text.toLowerCase();
  if (IRREGULAR_WHITESPACE.test(text)) text = text.replace(/\s+/g, ' ');
  return (row.searchText =
    `${text}\n${row.label.toLowerCase()}\n${row.fileName.toLowerCase()}\n${dirName(row.relPath).toLowerCase()}`);
}

/** Does `tok` begin at a word boundary anywhere in `text` (both lowercased)?
 *  "war" is a word-start of "at: warming" but not of "software". */

/** Rank a row whose `searchText` already contains every token; `p` is its
 *  lowercase, whitespace-normalized text. */
function matchTierLower(p: string, tokens: readonly string[], q: string, t0: string): number {
  if (p === q) return 0;
  if (p.startsWith(q)) return 1;
  // PHRASE tiers: the query's words appear together, in order. Without
  // these, "climate change" in a tag ranked no higher than a 600-word body
  // that happened to contain "climate" near the top and "change" near the
  // bottom — and since bodies are long, scattered matches outnumbered real
  // phrase hits and the results read as random. `p` is whitespace-normalized
  // (see evidenceSearchText), so a line break in the source doesn't hide a
  // phrase from `includes`.
  if (p.includes(q)) return startsAtWordBoundary(p, q) ? 2 : 3;
  if (tokens.every((tok) => p.includes(tok))) return startsAtWordBoundary(p, t0) ? 4 : 5;
  return 6;
}

/** Match tier of one evidence row, or null when some token is missing.
 *  The filter runs on `searchText` alone: it already holds the row's text
 *  plus its label / file / folder fields, and tokens never contain
 *  whitespace, so this is the same test as a joined haystack without
 *  building (and flattening) one per row per keystroke. */
function evidenceRowTier(
  row: EvidenceSearchRow,
  tokens: readonly string[],
  q: string,
  t0: string,
): number | null {
  const s = evidenceSearchText(row);
  if (!tokens.every((tok) => s.includes(tok))) return null;
  // The lowercase text is searchText's first line (a slice shares its
  // buffer, so matched rows allocate nothing durable).
  const end = s.indexOf('\n');
  return matchTierLower(end >= 0 ? s.slice(0, end) : s, tokens, q, t0);
}

function evidenceKindForNode(type: string): EvidenceRowKind | null {
  if (
    type === 'pocket' ||
    type === 'hat' ||
    type === 'block' ||
    type === 'tag' ||
    type === 'analytic'
  ) {
    return type;
  }
  if (type === 'cite_paragraph') return 'cite';
  if (type === 'card_body') return 'body';
  if (type === 'undertag') return 'undertag';
  if (type === 'paragraph') return 'paragraph';
  return null;
}

/** Preview window centered on the match. A row can qualify via a SECONDARY
 *  field (label/filename/folder) that isn't in `text` at all, so not every
 *  token is guaranteed to appear here — but when several ARE, the window
 *  spans from the earliest to the latest hit instead of just the first
 *  query token, so a multi-word match doesn't read as if only one word had
 *  been searched. */
function snippetFor(text: string, query: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  const lower = clean.toLowerCase();
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = tokens
    .map((tok) => ({ tok, at: lower.indexOf(tok) }))
    .filter((h) => h.at >= 0);
  if (hits.length === 0) return clean.length > 150 ? `${clean.slice(0, 147)}...` : clean;
  const firstAt = Math.min(...hits.map((h) => h.at));
  const lastHit = hits.reduce((a, b) => (b.at > a.at ? b : a));
  const lastEnd = lastHit.at + Math.max(lastHit.tok.length, 1);
  const from = Math.max(0, firstAt - 52);
  const to = Math.min(clean.length, Math.max(firstAt + 90, lastEnd + 20));
  const prefix = from > 0 ? '...' : '';
  const suffix = to < clean.length ? '...' : '';
  return `${prefix}${clean.slice(from, to)}${suffix}`;
}

/** Cap on the stored `anchor.quote` for an evidence row. A card body can run
 *  thousands of chars; without a cap the quote silently duplicates the row's
 *  full text a second time (the anchor's prefix/suffix context is already
 *  enough to relocate it uniquely). See `createDescriptorBuilder` in
 *  learn-anchor.ts. */
const EVIDENCE_ANCHOR_MAX_QUOTE = 400;

/** Per-file cap on the memory-heavy full-body rows (`body` / `paragraph`).
 *  EVERY structural row (pocket/hat/block/tag/cite/analytic/undertag) is
 *  always kept — those are short and are what users actually search (tag
 *  text, author/date cites) — but a single huge backfile can hold hundreds
 *  of long card bodies. Without a per-file cap those early giant files fill
 *  the global row budget (EVIDENCE_MAX_TOTAL_ROWS) before the walk ever
 *  reaches later files, so the tail of the library becomes unsearchable —
 *  the "doesn't go through everything" report (field 2026-07-20). Capping
 *  bodies per file keeps every file represented under the same global
 *  budget; only the deep body text of unusually large files is trimmed
 *  (its tags/cites still index in full, and the on-disk cache is unchanged
 *  for the in-file dive). */
export const EVIDENCE_MAX_BODY_ROWS_PER_FILE = 80;

/** Body-like kinds whose per-file count is bounded (the long, heavy rows). */
function isBodyEvidenceKind(kind: EvidenceRowKind): boolean {
  return kind === 'body' || kind === 'paragraph';
}

/** Full-text evidence index for the Search Evidence command.
 *  This walks every searchable textblock, not only headings, so body text,
 *  tags, analytics, and cite paragraphs all surface as openable results.
 *  Each row stores an AnchorDescriptor, allowing the opener to re-locate the
 *  text after a `.docx` import or small edits shift raw positions.
 *
 *  Rows deliberately leave `searchText` unset here: the index worker fills
 *  it off the main thread, and every other row gets it lazily — memoized
 *  the first time a search actually scans it (`evidenceSearchText`), not
 *  recomputed every keystroke. It is the ONLY derived copy a row carries:
 *  the ranker reads the lowercase text back as its prefix. Keeping the row
 *  itself minimal at rest is what lets a fixed row budget cover more of the
 *  corpus (slimmer-rows follow-up to field bug 2026-07-20). */
export interface EvidenceExtractLimits {
  /** Hard ceiling on rows emitted for this file, ALL kinds counted.
   *
   *  Capping only body rows was the real "it only searches ~600 of my 1700
   *  files" bug: tags and cites were unbounded, so one 400-card file emitted
   *  800 structural rows and ate its share of the global budget many times
   *  over. The global cap then halted the walk partway through the corpus,
   *  and every later file was silently unsearchable. */
  maxRows?: number;
  /** Sub-ceiling on long body rows, so bodies cannot crowd out the short,
   *  high-signal tag and cite rows within one file's allowance. */
  maxBodyRows?: number;
}

/** How the per-file allowance is spent when it cannot cover everything.
 *  Tags are what people actually search for, cites next; bodies are long and
 *  numerous, so they fill whatever is left. */
const KIND_PRIORITY: Record<EvidenceRowKind, number> = {
  tag: 0,
  pocket: 1,
  hat: 1,
  block: 1,
  analytic: 1,
  undertag: 1,
  cite: 2,
  body: 3,
  paragraph: 3,
};

export function extractEvidenceRows(
  doc: PMNode,
  file: FileEntry,
  /** A bare number is read as `maxBodyRows` for older callers. */
  limits: number | EvidenceExtractLimits = {},
): EvidenceSearchRow[] {
  const opts: EvidenceExtractLimits =
    typeof limits === 'number' ? { maxBodyRows: limits } : limits;
  const maxRows = opts.maxRows ?? Number.POSITIVE_INFINITY;
  const maxBodyRows = opts.maxBodyRows ?? EVIDENCE_MAX_BODY_ROWS_PER_FILE;
  const rows: EvidenceSearchRow[] = [];
  let currentStructuralLabel = '';
  let bodyRowCount = 0;
  // Flatten ONCE for the whole file. buildDescriptor() flattens internally,
  // so calling it per row was O(rows x docSize) — 102 s and 2.7 GB on a
  // single 0.5 MB debate file, which is what crashed Search Evidence
  // (field bug 2026-07-20).
  // Upstream exposes the flatten-once builder rather than a raw Flat; the
  // cap is the same one (see createDescriptorBuilder in learn-anchor.ts).
  const buildAnchor = createDescriptorBuilder(doc, EVIDENCE_ANCHOR_MAX_QUOTE);
  doc.descendants((node, pos) => {
    const kind = evidenceKindForNode(node.type.name);
    if (!kind || !node.isTextblock) return true;
    const text = node.textContent.replace(/\s+/g, ' ').trim();
    if (text === '') return true;
    if (
      kind === 'pocket' ||
      kind === 'hat' ||
      kind === 'block' ||
      kind === 'tag' ||
      kind === 'analytic'
    ) {
      currentStructuralLabel = text;
    }
    // Bound the long body rows per file so one huge backfile can't crowd
    // later files out of the global row budget (see the constant's note).
    // `descendants` returning true still recurses into the skipped node's
    // children — but a card_body / paragraph textblock has only inline
    // content, so nothing searchable is lost by not emitting a row for it.
    if (isBodyEvidenceKind(kind)) {
      if (bodyRowCount >= maxBodyRows) return true;
      bodyRowCount += 1;
    }
    const from = pos + 1;
    const to = pos + 1 + node.content.size;
    const fileName = stripFileExt(baseName(file.name));
    const label = currentStructuralLabel || text;
    rows.push({
      kind,
      filePath: file.path,
      fileName,
      relPath: file.relPath,
      mtimeMs: file.mtimeMs,
      label,
      text,
      // Always overwritten with a trimmed snippetFor() result before a row
      // reaches the UI (both searchEvidenceRows branches do this) — storing
      // the full text here a second time would be pure waste.
      snippet: '',
      anchor: buildAnchor(from, to),
      from,
      to,
    });
    return true;
  });
  if (rows.length <= maxRows) return rows;
  // Over the file's allowance: keep the highest-signal rows, then restore
  // document order so callers still see the file read top to bottom.
  return rows
    .map((row, i) => ({ row, i }))
    .sort((a, b) => KIND_PRIORITY[a.row.kind] - KIND_PRIORITY[b.row.kind] || a.i - b.i)
    .slice(0, maxRows)
    .sort((a, b) => a.i - b.i)
    .map((e) => e.row);
}

export function searchEvidenceRows(
  rows: readonly EvidenceSearchRow[],
  query: string,
  limit = Number.POSITIVE_INFINITY,
  maxScannedRows = Number.POSITIVE_INFINITY,
): EvidenceSearchRow[] {
  const cmp = (a: EvidenceSearchRow, b: EvidenceSearchRow): number =>
    b.mtimeMs - a.mtimeMs || a.from - b.from;
  const finiteLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : Number.POSITIVE_INFINITY;
  const scanLimit =
    Number.isFinite(maxScannedRows) && maxScannedRows >= 0
      ? Math.min(rows.length, Math.floor(maxScannedRows))
      : rows.length;
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    return rows
      .slice(0, scanLimit)
      .sort(cmp)
      .slice(0, finiteLimit)
      .map((row) => ({ ...row, snippet: snippetFor(row.text, query) }));
  }

  const q = tokens.join(' ');
  const t0 = tokens[0]!;
  const buckets: EvidenceSearchRow[][] = [[], [], [], [], [], [], []];
  const perTierLimit = Number.isFinite(finiteLimit) ? Math.max(finiteLimit * 4, finiteLimit) : Number.POSITIVE_INFINITY;
  for (let index = 0; index < scanLimit; index += 1) {
    const row = rows[index]!;
    const tier = evidenceRowTier(row, tokens, q, t0);
    if (tier === null) continue;
    const bucket = buckets[tier]!;
    if (bucket.length < perTierLimit) bucket.push(row);
  }

  const out: EvidenceSearchRow[] = [];
  for (const bucket of buckets) {
    bucket.sort(cmp);
    for (const row of bucket) {
      out.push({ ...row, snippet: snippetFor(row.text, query) });
      if (out.length >= finiteLimit) return out;
    }
  }
  return out;
}

export interface EvidenceSearchAsyncOptions {
  limit?: number;
  maxScannedRows?: number;
  chunkSize?: number;
  signal?: AbortSignal;
  yieldNow?: () => Promise<void>;
}

function evidenceAbortError(): Error {
  const err = new Error('Evidence search aborted');
  err.name = 'AbortError';
  return err;
}

function throwIfEvidenceSearchAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw evidenceAbortError();
}

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export async function searchEvidenceRowsAsync(
  rows: readonly EvidenceSearchRow[],
  query: string,
  opts: EvidenceSearchAsyncOptions = {},
): Promise<EvidenceSearchRow[]> {
  const cmp = (a: EvidenceSearchRow, b: EvidenceSearchRow): number =>
    b.mtimeMs - a.mtimeMs || a.from - b.from;
  const finiteLimit =
    Number.isFinite(opts.limit) && (opts.limit ?? 0) > 0
      ? Math.floor(opts.limit!)
      : Number.POSITIVE_INFINITY;
  const scanLimit =
    Number.isFinite(opts.maxScannedRows) && (opts.maxScannedRows ?? 0) >= 0
      ? Math.min(rows.length, Math.floor(opts.maxScannedRows!))
      : rows.length;
  const chunkSize =
    Number.isFinite(opts.chunkSize) && (opts.chunkSize ?? 0) > 0
      ? Math.max(1, Math.floor(opts.chunkSize!))
      : 500;
  const yieldNow = opts.yieldNow ?? nextTurn;
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);

  throwIfEvidenceSearchAborted(opts.signal);
  if (tokens.length === 0) {
    const scanned: EvidenceSearchRow[] = [];
    for (let index = 0; index < scanLimit; index += 1) {
      throwIfEvidenceSearchAborted(opts.signal);
      scanned.push(rows[index]!);
      if ((index + 1) % chunkSize === 0) {
        await yieldNow();
        throwIfEvidenceSearchAborted(opts.signal);
      }
    }
    return scanned
      .sort(cmp)
      .slice(0, finiteLimit)
      .map((row) => ({ ...row, snippet: snippetFor(row.text, query) }));
  }

  const q = tokens.join(' ');
  const t0 = tokens[0]!;
  const buckets: EvidenceSearchRow[][] = [[], [], [], [], [], [], []];
  const perTierLimit = Number.isFinite(finiteLimit)
    ? Math.max(finiteLimit * 4, finiteLimit)
    : Number.POSITIVE_INFINITY;
  // Yield once before scoring, so no chunk ever runs inside the caller's
  // task (a keystroke handler or an index-progress tick), and a newer
  // keystroke can abort this scan before it starts.
  await yieldNow();
  throwIfEvidenceSearchAborted(opts.signal);
  for (let index = 0; index < scanLimit; index += 1) {
    throwIfEvidenceSearchAborted(opts.signal);
    const row = rows[index]!;
    const tier = evidenceRowTier(row, tokens, q, t0);
    if (tier !== null) {
      const bucket = buckets[tier]!;
      if (bucket.length < perTierLimit) bucket.push(row);
    }
    if ((index + 1) % chunkSize === 0) {
      await yieldNow();
      throwIfEvidenceSearchAborted(opts.signal);
    }
  }

  const out: EvidenceSearchRow[] = [];
  for (const bucket of buckets) {
    throwIfEvidenceSearchAborted(opts.signal);
    bucket.sort(cmp);
    for (const row of bucket) {
      out.push({ ...row, snippet: snippetFor(row.text, query) });
      if (out.length >= finiteLimit) return out;
    }
    await yieldNow();
    throwIfEvidenceSearchAborted(opts.signal);
  }
  return out;
}

/**
 * Walk a parsed `.cmir` doc once and produce both:
 *   - `objects`: the flat, searchable hits of the enabled kinds (+ cites)
 *   - `outline`: the full structural hierarchy for the nav-pane-style
 *     browse, every heading with its level (cites excluded — not headings)
 *
 * Each carries a doc range, not a materialized slice: the caller keeps
 * the parsed doc and slices on insert, so a dive doesn't build a slice
 * for every heading up front. Insertion granularity is whatever
 * `computeHeadingRange` returns:
 *   - tag / cite           → the enclosing card (tag + body)
 *   - block / hat / pocket  → the heading + everything under it
 *   - analytic              → the analytic unit / card
 *
 * Cites aren't a heading type: each tag entry carries the cite text of
 * its card, so a `cite` object piggybacks on the tag entry (same range).
 */

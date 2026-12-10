/**
 * The Verba card library (the user's own app's SQLite database), searched
 * READ-ONLY for the Research panel's Cards tab.
 *
 * Pure Node (node:sqlite, no `electron`): the utilityProcess entry
 * (verba-library-service.ts) is a thin message shim over this, so a cold
 * query on a 60 GB file never blocks the app, and the tests drive it
 * directly against small fixture databases.
 *
 * Guarantees:
 *   - The database is opened with `readOnly: true` and `PRAGMA query_only`;
 *     nothing here ever writes, and a write attempt fails.
 *   - The user's words never reach SQL or FTS syntax: each word is a
 *     quoted FTS5 string made of letters and digits only (buildFtsQuery),
 *     passed as a bound parameter.
 *
 * Schema used (Verba's): table `cards` (id, tag, cite, shortCite,
 * body_markdown, body_plain, school, division, contentFingerprint,
 * canonicalGroupKey, hasHighlight, highlightWordCount, ...) and the FTS5
 * external-content table `cards_fts(tag, shortCite, cite, body_plain)`.
 *
 * Quality (the library holds many uncut, merged and short-cite cards). By
 * default ("strict"):
 *   - a card with no underline and no highlight is hidden;
 *   - a card whose body is over MAX_BODY_WORDS or whose tag is over
 *     MAX_TAG_WORDS is hidden;
 *   - each duplicate group shows its best variant (bestVariant);
 *   - cards with a full cite rank above short-cite-only ones.
 * `strict: false` ("Show all Verba cards") drops the hiding; duplicates
 * still fold into one row.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { DatabaseSync as DatabaseSyncT, StatementSync } from 'node:sqlite';

// node:sqlite is built into Node 22.5+ (Electron 42 ships Node 24; no
// native module, nothing to package). Loaded with require: Vite (the test
// runner) does not know this prefix-only builtin and cannot resolve an
// `import` of it.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
type DatabaseSync = DatabaseSyncT;

export const MAX_BODY_WORDS = 1500;
export const MAX_TAG_WORDS = 40;
/** Cards returned per search (after folding duplicates). */
export const MAX_RESULTS = 30;
/** FTS hits read before filtering and folding. */
const CANDIDATES = 200;
/** Words of the query used, at most. */
const MAX_TERMS = 16;
/** Body markdown sent per card, at most (a card is a few KB). */
const MAX_MARKDOWN = 200_000;

export interface VerbaCard {
  id: string;
  tag: string;
  cite: string;
  shortCite: string;
  school: string;
  division: string;
  /** The first lines of the body, plain. */
  preview: string;
  /** Verba's body markdown (==highlight==, <u>underline</u>, **bold**, ¶). */
  bodyMarkdown: string;
  /** The cite is a full cite (long enough, with a four-digit year). */
  fullCite: boolean;
  /** Other schools that cut the same card. */
  otherSchools: number;
  /** Copies of this card in the library (this one included). */
  variants: number;
}

export type CheckReason = 'empty' | 'missing' | 'not-file' | 'not-sqlite' | 'no-cards';
export type CheckResult = { ok: true; path: string } | { ok: false; reason: CheckReason; message: string; path: string };

const MESSAGES: Record<CheckReason, string> = {
  empty: 'No card library is set.',
  missing: 'There is no file at that path.',
  'not-file': 'That path is a folder, not a database file.',
  'not-sqlite': 'That file is not a readable SQLite database.',
  'no-cards': 'That database has no Verba card tables (cards and cards_fts).',
};

const fail = (reason: CheckReason, p: string): CheckResult => ({ ok: false, reason, message: MESSAGES[reason], path: p });

/** Where Verba keeps its library, under the user's home folder. */
export function defaultVerbaCandidates(home: string): string[] {
  const tail = ['verba', 'server', 'data', 'library.db'];
  return [path.join(home, 'OneDrive', 'Desktop', ...tail), path.join(home, 'Desktop', ...tail)];
}

/** The first candidate that is a file, or '' when none is. */
export function defaultVerbaPath(home: string, isFile: (p: string) => boolean = fileExists): string {
  return defaultVerbaCandidates(home).find(isFile) ?? '';
}

function fileExists(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * The user's words as an FTS5 query: every run of letters or digits
 * becomes one double-quoted string (so OR, NEAR, column filters, `*`, `^`,
 * parentheses and quotes are never syntax), all ANDed. With `prefix`, the
 * last word (3+ characters) also matches longer words (search as you
 * type). Null when there is no word.
 */
export function buildFtsQuery(text: string, prefix = false): string | null {
  const words = (text.normalize('NFKC').match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, MAX_TERMS);
  if (words.length === 0) return null;
  return words
    .map((w, i) => {
      const quoted = `"${w.replace(/"/g, '""')}"`;
      return prefix && i === words.length - 1 && w.length >= 3 ? `${quoted}*` : quoted;
    })
    .join(' ');
}

const words = (s: string): number => (s.trim() ? s.trim().split(/\s+/).length : 0);

/** A full cite: at least 60 characters with a four-digit year in it. */
export function isFullCite(cite: string): boolean {
  return cite.trim().length >= 60 && /(?<!\d)(?:1[89]|20)\d{2}(?!\d)/.test(cite);
}

/** The year a division (Verba's caselist slug or file name) is from; 0 when unknown. */
export function divisionYear(division: string): number {
  const four = /(?<!\d)((?:19|20)\d{2})(?!\d)/.exec(division);
  if (four) return Number(four[1]);
  const two = /(?<![\d])(\d{2})(?:\.docx)?$/i.exec(division.trim());
  return two ? 2000 + Number(two[1]) : 0;
}

/** One row as read for filtering and variant choice. */
export interface VariantRow {
  rowid: number;
  id: string;
  tag: string;
  cite: string;
  school: string;
  division: string;
  group: string;
  hasHighlight: boolean;
  hasUnderline: boolean;
  highlightWords: number;
  bodyWords: number;
}

/** A real card has more body than a heading line ("Growth Adv. 1AC"). */
export const MIN_BODY_WORDS = 40;

/** Words a cite never starts with: a cite that does ("By '50", "The '22")
 *  was a byline or heading Verba misread as an author. */
const NOT_AN_AUTHOR = new Set(['by', 'the', 'a', 'an', 'in', 'of', 'and', 'from', 'at', 'on', 'for', 'to', 'with', 'contention', 'advantage', 'adv']);

/** The cite starts with a name-like word, not a stray byline or heading word. */
export function citeLooksReal(cite: string): boolean {
  const first = /^\s*([\p{L}][\p{L}.'’-]*)/u.exec(cite)?.[1];
  if (!first || first.length < 2) return false;
  return !NOT_AN_AUTHOR.has(first.toLowerCase().replace(/[.'’]+$/, ''));
}

/** Strict mode keeps a row: it is cut (underline or highlight), has a real
 *  body, is not oversized, and its cite names someone. */
export function passesQuality(r: Pick<VariantRow, 'hasHighlight' | 'hasUnderline' | 'bodyWords' | 'tag' | 'cite'>): boolean {
  return (
    (r.hasHighlight || r.hasUnderline) &&
    r.bodyWords >= MIN_BODY_WORDS &&
    r.bodyWords <= MAX_BODY_WORDS &&
    words(r.tag) <= MAX_TAG_WORDS &&
    citeLooksReal(r.cite)
  );
}

/** The variant to show: a full cite first, then the most highlighted
 *  words, then the newest division. */
export function bestVariant<T extends Pick<VariantRow, 'cite' | 'highlightWords' | 'division'>>(rows: readonly T[]): T | null {
  let best: T | null = null;
  for (const r of rows) {
    if (!best || compareVariants(r, best) < 0) best = r;
  }
  return best;
}

function compareVariants(a: Pick<VariantRow, 'cite' | 'highlightWords' | 'division'>, b: Pick<VariantRow, 'cite' | 'highlightWords' | 'division'>): number {
  const fa = isFullCite(a.cite) ? 1 : 0;
  const fb = isFullCite(b.cite) ? 1 : 0;
  if (fa !== fb) return fb - fa;
  if (a.highlightWords !== b.highlightWords) return b.highlightWords - a.highlightWords;
  return divisionYear(b.division) - divisionYear(a.division);
}

const ROW_COLS = `c.rowid AS rowid, c.id AS id, coalesce(c.tag, '') AS tag, coalesce(c.cite, '') AS cite,
  coalesce(c.school, '') AS school, coalesce(c.division, '') AS division,
  coalesce(nullif(c.canonicalGroupKey, ''), nullif(c.contentFingerprint, ''), c.id) AS grp,
  c.hasHighlight AS hh, instr(coalesce(c.body_markdown, ''), '<u>') > 0 AS hu,
  coalesce(c.highlightWordCount, 0) AS hw,
  length(trim(coalesce(c.body_plain, ''))) - length(replace(trim(coalesce(c.body_plain, '')), ' ', '')) + (length(trim(coalesce(c.body_plain, ''))) > 0) AS bw`;

type Raw = Record<string, unknown>;
const s = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : String(v));
const n = (v: unknown): number => (typeof v === 'number' ? v : typeof v === 'bigint' ? Number(v) : Number(v) || 0);

function toRow(r: Raw): VariantRow {
  return {
    rowid: n(r['rowid']),
    id: s(r['id']),
    tag: s(r['tag']),
    cite: s(r['cite']),
    school: s(r['school']),
    division: s(r['division']),
    group: s(r['grp']),
    hasHighlight: n(r['hh']) > 0,
    hasUnderline: n(r['hu']) > 0,
    highlightWords: n(r['hw']),
    bodyWords: n(r['bw']),
  };
}

export function previewText(body: string, max = 320): string {
  const t = body.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const sp = cut.lastIndexOf(' ');
  return `${(sp > max * 0.6 ? cut.slice(0, sp) : cut).trimEnd()}…`;
}

export interface SearchOptions {
  /** Hide uncut and oversized cards (default true). */
  strict?: boolean;
  /** The last word also matches longer words (search as you type). */
  prefix?: boolean;
  limit?: number;
}

/**
 * One open library: opened once, read-only, kept open. Throws on a file
 * that is not a Verba library (use checkLibrary for a message).
 */
export class VerbaLibrary {
  readonly path: string;
  private readonly db: DatabaseSync;
  private readonly hits: StatementSync;
  private readonly byGroup: StatementSync;
  private readonly byFingerprint: StatementSync;
  private readonly full: StatementSync;

  constructor(file: string) {
    this.path = file;
    this.db = new DatabaseSync(file, { readOnly: true });
    try {
      this.db.exec('PRAGMA query_only = ON');
      const names = new Set(
        (this.db.prepare("SELECT name FROM sqlite_master WHERE name IN ('cards', 'cards_fts')").all() as Raw[]).map((r) => s(r['name'])),
      );
      if (!names.has('cards') || !names.has('cards_fts')) throw new NoCardsError();
      this.hits = this.db.prepare(
        `SELECT ${ROW_COLS}, h.score AS score FROM
           (SELECT rowid, bm25(cards_fts, 10.0, 3.0, 2.0, 1.0) AS score FROM cards_fts WHERE cards_fts MATCH ? ORDER BY score LIMIT ${CANDIDATES}) h
         JOIN cards c ON c.rowid = h.rowid ORDER BY h.score`,
      );
      this.byGroup = this.db.prepare(`SELECT ${ROW_COLS} FROM cards c WHERE c.canonicalGroupKey = ? ORDER BY c.hasHighlight DESC, c.highlightWordCount DESC LIMIT 40`);
      this.byFingerprint = this.db.prepare(`SELECT ${ROW_COLS} FROM cards c WHERE c.contentFingerprint = ? ORDER BY c.hasHighlight DESC, c.highlightWordCount DESC LIMIT 40`);
      this.full = this.db.prepare(
        `SELECT coalesce(shortCite, '') AS shortCite, substr(coalesce(body_markdown, ''), 1, ${MAX_MARKDOWN}) AS md,
                substr(coalesce(body_plain, ''), 1, 1200) AS plain, canonicalGroupKey AS g, contentFingerprint AS f
         FROM cards WHERE rowid = ?`,
      );
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  /** The search: FTS hits by weighted bm25 (tag 10, shortCite 3, cite 2,
   *  body 1), quality-filtered, folded by duplicate group, full cites first. */
  search(text: string, opts: SearchOptions = {}): VerbaCard[] {
    const strict = opts.strict !== false;
    const limit = Math.max(1, Math.min(opts.limit ?? MAX_RESULTS, 100));
    const q = buildFtsQuery(text, opts.prefix === true);
    if (!q) return [];
    const hits = (this.hits.all(q) as Raw[]).map(toRow);
    // Groups in rank order; each group's variants are read once.
    const groups: string[] = [];
    const seen = new Set<string>();
    for (const h of hits) {
      if (seen.has(h.group)) continue;
      if (strict && !passesQuality(h)) continue;
      seen.add(h.group);
      groups.push(h.group);
      if (groups.length >= limit + 5) break;
    }
    const out: Array<{ card: VerbaCard; rank: number }> = [];
    for (const [rank, g] of groups.entries()) {
      // The hit that let the group in (in strict mode, one that passes).
      const hit = hits.find((h) => h.group === g && (!strict || passesQuality(h)))!;
      const variants = this.variantsOf(hit);
      const pool = strict ? variants.filter(passesQuality) : variants;
      const best = bestVariant(pool.length ? pool : [hit]) ?? hit;
      const card = this.cardOf(best, variants);
      if (card) out.push({ card, rank });
      if (out.length >= limit + 5) break;
    }
    // Full cites above short-cite-only cards; rank order within each.
    out.sort((a, b) => Number(b.card.fullCite) - Number(a.card.fullCite) || a.rank - b.rank);
    return out.slice(0, limit).map((x) => x.card);
  }

  private variantsOf(hit: VariantRow): VariantRow[] {
    const meta = this.full.get(hit.rowid) as Raw | undefined;
    const g = s(meta?.['g']);
    const f = s(meta?.['f']);
    const rows = g ? (this.byGroup.all(g) as Raw[]) : f ? (this.byFingerprint.all(f) as Raw[]) : [];
    const list = rows.map(toRow);
    return list.some((r) => r.rowid === hit.rowid) ? list : [hit, ...list];
  }

  private cardOf(r: VariantRow, variants: readonly VariantRow[]): VerbaCard | null {
    const full = this.full.get(r.rowid) as Raw | undefined;
    if (!full) return null;
    const schools = new Set(variants.map((v) => v.school.trim().toLowerCase()).filter(Boolean));
    schools.delete(r.school.trim().toLowerCase());
    return {
      id: r.id,
      tag: r.tag,
      cite: r.cite,
      shortCite: s(full['shortCite']),
      school: r.school,
      division: r.division,
      preview: previewText(s(full['plain'])),
      bodyMarkdown: s(full['md']),
      fullCite: isFullCite(r.cite),
      otherSchools: schools.size,
      variants: Math.max(1, variants.length),
    };
  }

  /** Tests only: the connection, to prove a write fails. */
  __dbForTests(): DatabaseSync {
    return this.db;
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* already closed */
    }
  }
}

class NoCardsError extends Error {
  constructor() {
    super('no-cards');
  }
}

/** Is `p` a readable Verba library? Opens it read-only (and closes it). */
export function checkLibrary(p: string): CheckResult {
  const file = p.trim();
  if (!file) return fail('empty', file);
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return fail('missing', file);
  }
  if (!st.isFile()) return fail('not-file', file);
  try {
    new VerbaLibrary(file).close();
    return { ok: true, path: file };
  } catch (err) {
    return fail(err instanceof NoCardsError ? 'no-cards' : 'not-sqlite', file);
  }
}

/**
 * Keeps one library open (the last path asked for) and answers searches.
 * A different path closes the old one first.
 */
export class VerbaHost {
  private lib: VerbaLibrary | null = null;

  constructor(private readonly home: string) {}

  /** The path to use: the setting, else Verba's usual place when it exists. */
  resolve(p: string | null): string {
    return p == null ? defaultVerbaPath(this.home) : p.trim();
  }

  check(p: string | null): CheckResult {
    const file = this.resolve(p);
    if (this.lib && this.lib.path === file && fileExists(file)) return { ok: true, path: file };
    return checkLibrary(file);
  }

  search(p: string | null, text: string, opts: SearchOptions = {}): { ok: true; path: string; cards: VerbaCard[]; ms: number } | Extract<CheckResult, { ok: false }> {
    const file = this.resolve(p);
    if (!this.lib || this.lib.path !== file) {
      this.close();
      const c = checkLibrary(file);
      if (!c.ok) return c;
      this.lib = new VerbaLibrary(file);
    }
    const t0 = Date.now();
    const cards = this.lib.search(text, opts);
    return { ok: true, path: file, cards, ms: Date.now() - t0 };
  }

  close(): void {
    this.lib?.close();
    this.lib = null;
  }
}

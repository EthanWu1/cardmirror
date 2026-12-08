/**
 * Scout's real cards: the team's open-source documents (the .docx files
 * linked from their rounds) downloaded, read with the app's own Word
 * importer, and each card in them placed under the position it belongs
 * to — tag, cite and body with underline, emphasis and highlight kept.
 *
 * openCaselist rules (see caselist-api.ts): at most 10 downloads a minute
 * per user, no scraping. So downloads here run one at a time, at most
 * PACE_MAX in any minute (shared by every Scout in this window, leaving
 * room under the server's limit for the user's own Ctrl+click opens), at
 * least PACE_GAP_MS apart, and at most DEFAULT_MAX_DOCS per search, the
 * newest rounds first. The same path (or the same file bytes) is fetched
 * and read once.
 *
 * Matching a card to a position uses the document's own headings and the
 * cite entries: a cite entry's "first words AND last words" line against
 * the card body's ends, its tags against the card's tag, its author-year
 * cite line against the card's cite. The same card read in several rounds
 * is kept once ("read in N rounds"). Cards that match nothing go to an
 * "Other cards" section, grouped by the document's headings.
 */

import type { Node as PMNode, Mark } from 'prosemirror-model';
import { unzipSync } from 'fflate';
import { schema } from '../../schema/index.js';
import { newHeadingId } from '../../schema/ids.js';
import { CaselistError, type DownloadedFile } from './caselist-api.js';
import { roundLabel, type CaselistRound, type Side } from './caselist-model.js';
import { cleanTitle, displayName, looksLikeCite, positionKey, readMdLines, type Position } from './prep-out.js';

/** A downloaded document may unzip to at most this many bytes. */
export const MAX_DOCX_UNZIPPED_BYTES = 200 * 1024 * 1024;
/** ...and hold at most this many files. */
export const MAX_DOCX_ENTRIES = 5000;

/** Throws before parsing when a downloaded .docx would unzip too large
 *  (a zip bomb from someone else's upload). Reads only the zip's file
 *  list: the filter declines every entry, so nothing is inflated. */
export function assertSafeDocxSize(bytes: Uint8Array | ArrayBuffer): void {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let total = 0;
  let count = 0;
  unzipSync(u8, {
    filter: (f) => {
      total += f.originalSize;
      count += 1;
      return false;
    },
  });
  if (total > MAX_DOCX_UNZIPPED_BYTES || count > MAX_DOCX_ENTRIES) {
    throw new Error('Document too large to read safely');
  }
}

/** Documents read per search, at most (the newest rounds first). */
export const DEFAULT_MAX_DOCS = 8;
/** Downloads in any 60 seconds, at most (openCaselist allows 10). */
export const PACE_MAX = 8;
export const PACE_WINDOW_MS = 60_000;
/** Shortest gap between two downloads. */
export const PACE_GAP_MS = 1_000;

// ─── Cards in a document ──────────────────────────────────────────────

export interface DocCard {
  /** The card node, as imported (fresh ids are given when it is placed). */
  node: PMNode;
  tag: string;
  cite: string;
  body: string;
  /** The document's headings above the card: Pocket, Hat, Block (those present). */
  headings: string[];
}

/** Every card in an imported document, with the headings it sits under. */
export function extractCards(doc: PMNode): DocCard[] {
  const out: DocCard[] = [];
  let pocket = '';
  let hat = '';
  let block = '';
  doc.forEach((node) => {
    const name = node.type.name;
    const t = node.textContent.replace(/\s+/g, ' ').trim();
    if (name === 'pocket') {
      pocket = t;
      hat = '';
      block = '';
    } else if (name === 'hat') {
      hat = t;
      block = '';
    } else if (name === 'block') {
      block = t;
    } else if (name === 'card') {
      let cite = '';
      const body: string[] = [];
      node.forEach((child) => {
        if (child.type.name === 'cite_paragraph' && !cite) cite = child.textContent.trim();
        else if (child.type.name === 'card_body') body.push(child.textContent);
      });
      out.push({
        node,
        tag: node.firstChild?.textContent.replace(/\s+/g, ' ').trim() ?? '',
        cite,
        body: body.join(' ').replace(/\s+/g, ' ').trim(),
        headings: [pocket, hat, block].filter(Boolean),
      });
    }
  });
  return out;
}

/** A card ready to place: fresh heading ids, no numbering, and no comment
 *  marks (their threads stay in the source file). */
export function placeableCard(card: PMNode): PMNode {
  const strip = (marks: readonly Mark[]): readonly Mark[] => marks.filter((m) => m.type.name !== 'comment_range');
  const clean = (node: PMNode): PMNode => {
    if (node.isText) return node.mark(strip(node.marks));
    const kids: PMNode[] = [];
    node.forEach((k) => kids.push(clean(k)));
    const attrs = 'id' in node.attrs ? { ...node.attrs, id: newHeadingId() } : node.attrs;
    return node.type.create(attrs, kids, strip(node.marks));
  };
  const kids: PMNode[] = [];
  card.forEach((k) => kids.push(clean(k)));
  return schema.nodes['card']!.createChecked(null, kids);
}

// ─── Downloading, paced ───────────────────────────────────────────────

export type Sleep = (ms: number) => Promise<void>;
const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Keeps downloads under openCaselist's per-minute limit. */
export class DownloadPacer {
  private readonly stamps: number[] = [];
  constructor(
    private readonly max = PACE_MAX,
    private readonly windowMs = PACE_WINDOW_MS,
    private readonly gapMs = PACE_GAP_MS,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** How long to wait before the next download may start (0 = now). */
  waitMs(): number {
    const t = this.now();
    while (this.stamps.length > 0 && t - this.stamps[0]! >= this.windowMs) this.stamps.shift();
    const last = this.stamps[this.stamps.length - 1];
    let wait = last == null ? 0 : Math.max(0, last + this.gapMs - t);
    if (this.stamps.length >= this.max) wait = Math.max(wait, this.stamps[0]! + this.windowMs - t);
    return wait;
  }

  /** Record a download starting now. */
  mark(): void {
    this.stamps.push(this.now());
  }
}

/** One pacer per window: every Scout shares the minute's budget. */
let sharedPacer = new DownloadPacer();

/** Tests only: swap the shared pacer (null restores a fresh default). */
export function __setScoutPacerForTests(pacer: DownloadPacer | null): void {
  sharedPacer = pacer ?? new DownloadPacer();
}

/** Count a download made elsewhere (opening one document from the
 *  dialog or a Ctrl+click on a link) against the same minute's budget. */
export function noteDownload(): void {
  sharedPacer.mark();
}

export interface RoundDoc {
  round: CaselistRound;
  /** Short team label in a school doc, '' otherwise. */
  team: string;
  /** 'ok': read; 'failed': `reason` says why; 'skipped': past the cap. */
  status: 'ok' | 'failed' | 'skipped';
  reason?: string;
  cards: DocCard[];
}

export interface OpenSourcePull {
  /** Every round with an open-source path, newest first. */
  docs: RoundDoc[];
  /** The per-search cap that applied. */
  maxDocs: number;
}

export interface PullOptions {
  download: (path: string) => Promise<DownloadedFile>;
  /** Word bytes → document. */
  parse: (bytes: Uint8Array) => Promise<PMNode>;
  maxDocs?: number;
  pacer?: DownloadPacer;
  sleep?: Sleep;
  cancelled?: () => boolean;
  /** Fires before each download (`done` of `total`), and while waiting
   *  for the per-minute limit (`waitingMs` > 0). */
  onProgress?: (done: number, total: number, waitingMs: number) => void;
}

const isZip = (b: Uint8Array): boolean => b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;

/** FNV-1a over the bytes, plus the length: enough to spot the same file
 *  disclosed under two paths. */
function fileKey(b: Uint8Array): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < b.length; i++) {
    h ^= b[i]!;
    h = Math.imul(h, 0x01000193);
  }
  return `${b.length}:${(h >>> 0).toString(16)}`;
}

/** Errors after which no further download can work this time. */
const STOP_KINDS = new Set(['auth', 'offline', 'rate-limit']);

function failReason(err: unknown): string {
  if (err instanceof CaselistError) {
    if (err.kind === 'rate-limit') return 'openCaselist asked us to slow down';
    if (err.kind === 'auth') return 'the openCaselist sign-in expired';
    if (err.kind === 'offline') return 'openCaselist could not be reached';
    if (err.kind === 'not-found') return 'the file is no longer on openCaselist';
    if (err.kind === 'forbidden') return 'openCaselist did not allow the download';
    return 'the download failed';
  }
  return 'the file could not be read';
}

/**
 * Download and read the open-source documents of `rounds` (newest first),
 * paced and capped. Returns null when cancelled. A failed download or a
 * file that is not a Word document is marked 'failed' (the doc falls back
 * to the cite entries for that round); signed out, offline or rate-limited
 * stops further downloads, and the rest are marked failed with that reason.
 */
export async function pullOpenSourceDocs(
  rounds: Array<{ round: CaselistRound; team: string }>,
  opts: PullOptions,
): Promise<OpenSourcePull | null> {
  const maxDocs = Math.max(0, opts.maxDocs ?? DEFAULT_MAX_DOCS);
  const pacer = opts.pacer ?? sharedPacer;
  const sleep = opts.sleep ?? realSleep;
  const withDocs = rounds.filter((x) => x.round.opensource.trim());
  // Distinct paths, newest first; only the first `maxDocs` are fetched.
  const paths: string[] = [];
  for (const x of withDocs) if (!paths.includes(x.round.opensource)) paths.push(x.round.opensource);
  const fetchPaths = paths.slice(0, maxDocs);
  const byPath = new Map<string, { status: 'ok' | 'failed'; reason?: string; cards: DocCard[] }>();
  const byFile = new Map<string, DocCard[]>();
  let stopped: string | null = null;

  for (let i = 0; i < fetchPaths.length; i++) {
    const path = fetchPaths[i]!;
    if (opts.cancelled?.()) return null;
    if (stopped) {
      byPath.set(path, { status: 'failed', reason: stopped, cards: [] });
      continue;
    }
    for (let wait = pacer.waitMs(); wait > 0; wait = pacer.waitMs()) {
      opts.onProgress?.(i, fetchPaths.length, wait);
      await sleep(Math.min(wait, 500));
      if (opts.cancelled?.()) return null;
    }
    opts.onProgress?.(i, fetchPaths.length, 0);
    pacer.mark();
    let file: DownloadedFile;
    try {
      file = await opts.download(path);
    } catch (err) {
      if (err instanceof CaselistError && STOP_KINDS.has(err.kind)) stopped = failReason(err);
      byPath.set(path, { status: 'failed', reason: failReason(err), cards: [] });
      continue;
    }
    if (opts.cancelled?.()) return null;
    if (!isZip(file.bytes)) {
      byPath.set(path, { status: 'failed', reason: 'not a Word (.docx) document', cards: [] });
      continue;
    }
    const key = fileKey(file.bytes);
    const seen = byFile.get(key);
    if (seen) {
      byPath.set(path, { status: 'ok', cards: seen });
      continue;
    }
    try {
      const cards = extractCards(await opts.parse(file.bytes));
      byFile.set(key, cards);
      byPath.set(path, { status: 'ok', cards });
    } catch {
      byPath.set(path, { status: 'failed', reason: 'the file could not be read', cards: [] });
    }
  }
  if (opts.cancelled?.()) return null;
  opts.onProgress?.(fetchPaths.length, fetchPaths.length, 0);

  const docs: RoundDoc[] = withDocs.map(({ round, team }) => {
    const got = byPath.get(round.opensource);
    if (!got) return { round, team, status: 'skipped', cards: [] };
    return { round, team, status: got.status, ...(got.reason ? { reason: got.reason } : {}), cards: got.cards };
  });
  return { docs, maxDocs };
}

// ─── Matching cards to positions ──────────────────────────────────────

const words = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[‘’“”"'`]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/** "Carter 25 (Lena Carter…" → "carter25"; '' when it is not a cite. */
export function authorYear(cite: string): string {
  const m = /^\s*([A-Z][\p{L}'’-]*)[^\d\n]{0,40}?['’]?(\d{4}|\d{2})\b/u.exec(cite);
  if (!m) return '';
  return `${words(m[1]!).replace(/\s+/g, '')}${m[2]!.slice(-2)}`;
}

interface PositionSig {
  position: Position;
  nameKey: string;
  rounds: Set<number>;
  tags: Set<string>;
  cites: Set<string>;
  ands: Array<{ first: string; last: string }>;
}

function positionSig(p: Position): PositionSig {
  const sig: PositionSig = {
    position: p,
    nameKey: positionKey(p.name),
    rounds: new Set(p.readings.map((r) => r.round.id)),
    tags: new Set(),
    cites: new Set(),
    ands: [],
  };
  for (const r of p.readings) {
    for (const line of readMdLines(r.text)) {
      if (line.level >= 4) {
        const t = words(line.text);
        if (t) sig.tags.add(t);
        continue;
      }
      if (line.level !== 0) continue;
      const and = /^(.+?)\s+AND\s+(.+)$/.exec(line.text);
      if (and) {
        const first = words(and[1]!);
        const last = words(and[2]!);
        if (first && last) sig.ands.push({ first, last });
      } else if (looksLikeCite(line.text)) {
        const ay = authorYear(line.text);
        if (ay) sig.cites.add(ay);
      }
    }
  }
  return sig;
}

/** A doc heading as a position key: "1NC – Spending DA" → "spending da". */
const headingKey = (h: string): string => positionKey(displayName(cleanTitle(h) || h));

/** A card, kept once however many rounds read it. */
export interface PlacedCard {
  card: DocCard;
  /** Newest first. */
  readIn: Array<{ round: CaselistRound; team: string }>;
}

export interface CardMatch {
  /** Cards per position, keyed by `Position.key`. */
  byPosition: Map<string, PlacedCard[]>;
  /** Cards that matched no position, in document order. */
  other: PlacedCard[];
}

function scoreCard(ay: string, body: string, tag: string, heads: string[], rounds: number[], sig: PositionSig): number {
  let s = 0;
  if (body && sig.ands.some((a) => body.startsWith(a.first) && body.endsWith(a.last))) s += 4;
  else if (
    body &&
    sig.ands.some((a) => {
      if (a.first.split(' ').length < 3 || a.last.split(' ').length < 3) return false;
      const i = body.indexOf(a.first);
      return i >= 0 && body.indexOf(a.last, i + a.first.length) >= 0;
    })
  )
    s += 3;
  if (tag && sig.tags.has(tag)) s += 3;
  if (ay && sig.cites.has(ay)) s += 2;
  if (heads.some((h) => h && h === sig.nameKey)) s += 2;
  if (rounds.some((id) => sig.rounds.has(id))) s += 1;
  return s;
}

/**
 * Dedupe the cards of every read document (same tag and same body text is
 * the same card) and place each under its best-matching position on the
 * round's side. A card needs a score of 3: a matching "X AND Y" line, a
 * matching tag, or a matching cite / doc heading from a round where the
 * position was read.
 */
export function matchCards(positions: Position[], pull: OpenSourcePull): CardMatch {
  const unique = new Map<string, PlacedCard>();
  for (const d of pull.docs) {
    if (d.status !== 'ok') continue;
    for (const card of d.cards) {
      const key = `${words(card.tag)}\u0000${words(card.body)}`;
      const prev = unique.get(key);
      if (prev) {
        if (!prev.readIn.some((x) => x.round.id === d.round.id)) prev.readIn.push({ round: d.round, team: d.team });
      } else unique.set(key, { card, readIn: [{ round: d.round, team: d.team }] });
    }
  }
  const sigs: Record<Side, PositionSig[]> = { A: [], N: [] };
  for (const p of positions) sigs[p.side].push(positionSig(p));
  const out: CardMatch = { byPosition: new Map(), other: [] };
  for (const placed of unique.values()) {
    const { card } = placed;
    const side = placed.readIn[0]!.round.side;
    const ay = authorYear(card.cite);
    const body = words(card.body);
    const tag = words(card.tag);
    const heads = card.headings.map(headingKey);
    const rounds = placed.readIn.map((x) => x.round.id);
    let best: PositionSig | null = null;
    let bestScore = 2;
    for (const sig of sigs[side]) {
      const s = scoreCard(ay, body, tag, heads, rounds, sig);
      if (s > bestScore) {
        best = sig;
        bestScore = s;
      }
    }
    if (!best) {
      out.other.push(placed);
      continue;
    }
    const key = best.position.key;
    const list = out.byPosition.get(key) ?? [];
    list.push(placed);
    out.byPosition.set(key, list);
  }
  return out;
}

/**
 * Whether a card built from cite-entry text (a tag, a cite line, a "X AND
 * Y" line) is one of the real cards already placed: the same tag, the
 * same author-year cite, or a body whose ends match its "X AND Y".
 */
export function citeCardCovered(placed: PlacedCard[]): (citeCard: PMNode) => boolean {
  const tags = new Set<string>();
  const cites = new Set<string>();
  const bodies: string[] = [];
  for (const p of placed) {
    const tag = words(p.card.tag);
    if (tag) tags.add(tag);
    const ay = authorYear(p.card.cite);
    if (ay) cites.add(ay);
    const body = words(p.card.body);
    if (body) bodies.push(body);
  }
  // A generic tag ("Extinction outweighs") alone is not enough when the
  // entry has a cite line; one author's article often gives several
  // cards, so a cite alone is not enough when there is an "X AND Y" line.
  return (citeCard) => {
    let tagHit = false;
    let hasCite = false;
    let citeHit = false;
    let hasAnd = false;
    let andHit = false;
    citeCard.forEach((child) => {
      const t = child.textContent;
      if (child.type.name === 'tag') tagHit = tags.has(words(t));
      else if (child.type.name === 'cite_paragraph' && !hasCite) {
        hasCite = true;
        citeHit = cites.has(authorYear(t));
      } else if (child.type.name === 'card_body' && !hasAnd) {
        const and = /^(.+?)\s+AND\s+(.+)$/.exec(t.trim());
        if (and) {
          hasAnd = true;
          const first = words(and[1]!);
          const last = words(and[2]!);
          andHit = !!first && !!last && bodies.some((b) => b.startsWith(first) && b.endsWith(last));
        }
      }
    });
    return andHit || (tagHit && (citeHit || !hasCite)) || (citeHit && !hasAnd);
  };
}

/** "Glenbrooks R1" / "AvBe Glenbrooks R1", for source lines. */
export function roundName(round: CaselistRound, team: string): string {
  return [team, roundLabel(round)].filter(Boolean).join(' ');
}

/** The line under a placed card: where it was read. */
export function sourceLine(placed: PlacedCard): string {
  const names = placed.readIn.map((x) => roundName(x.round, x.team));
  if (names.length === 1) return `From ${names[0]}`;
  return `Read in ${names.length} rounds: ${names.join(', ')}`;
}

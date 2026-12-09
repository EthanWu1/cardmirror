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
 * least PACE_GAP_MS apart: every document of a team search, at most
 * SCHOOL_MAX_DOCS for a school, the newest rounds first. The same path
 * (or the same file bytes) is fetched and read once.
 *
 * Matching a card to a position uses the document's own headings and the
 * cite entries: a cite entry's "first words AND last words" line against
 * the card body's ends, its tags against the card's tag, its author-year
 * cite line against the card's cite. The same card read in several rounds
 * is kept once. Cards that match no position are left out of the doc.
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

/** Documents read per school-wide search, at most (the newest rounds
 *  first). A team search reads every document of the chosen rounds. */
export const SCHOOL_MAX_DOCS = 40;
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
  /** Place in the document (0 = first card or analytic). */
  seq: number;
}

/** An analytic in a document (plan text, a short argument, a label). */
export interface DocAnalytic {
  node: PMNode;
  text: string;
  headings: string[];
  seq: number;
}

export interface DocContent {
  cards: DocCard[];
  analytics: DocAnalytic[];
}

/**
 * A line that is only a reading or timing note: "Marked", "Card ends
 * here", "Timer 3:00", "2:30 left". Such lines are dropped from headings,
 * analytics and card text.
 */
export function isNoiseLine(s: string): boolean {
  // Noise notes are short; a long line is never one, and capping the
  // length keeps the trim regex below linear on hostile document text.
  if (s.length > 80) return false;
  const t = s
    .replace(/[\s ]+/g, ' ')
    .replace(/^[\s[(*<-]+|[\s\])*>.!:;-]+$/g, '')
    .trim()
    .toLowerCase();
  if (!t) return true;
  return (
    /^(?:marked|mark(?:ed)? (?:here|at|card|it)|marked here|card ends? here|cards? ends?|end(?: of)? (?:the )?card|ends? here|stopped (?:reading )?here|read to here|cut here|they (?:stopped|marked) here)$/.test(t) ||
    /^(?:timer|prep(?: time)?|speech time|time left)\s*[:=-]?\s*(?:\d{1,2}:\d{2}|\d+\s*(?:s|secs?|seconds?|mins?|minutes?))?(?:\s*(?:left|remaining|used))?$/.test(t) ||
    /^time\s*[:=-]\s*\d/.test(t) ||
    /^\d{1,2}:\d{2}\b(?:\s*(?:left|remaining|min(?:utes?)?|prep))?$/.test(t)
  );
}

/** Every card and analytic in an imported document, in order, with the
 *  headings each sits under. */
export function extractDoc(doc: PMNode): DocContent {
  const cards: DocCard[] = [];
  const analytics: DocAnalytic[] = [];
  let pocket = '';
  let hat = '';
  let block = '';
  let seq = 0;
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
    } else if (name === 'analytic_unit') {
      if (!isNoiseLine(t)) analytics.push({ node, text: t, headings: [pocket, hat, block].filter(Boolean), seq: seq++ });
    } else if (name === 'card') {
      let cite = '';
      const body: string[] = [];
      node.forEach((child) => {
        if (child.type.name === 'cite_paragraph' && !cite) cite = child.textContent.trim();
        else if (child.type.name === 'card_body') body.push(child.textContent);
      });
      cards.push({
        node,
        tag: node.firstChild?.textContent.replace(/\s+/g, ' ').trim() ?? '',
        cite,
        body: body.join(' ').replace(/\s+/g, ' ').trim(),
        headings: [pocket, hat, block].filter(Boolean),
        seq: seq++,
      });
    }
  });
  return { cards, analytics };
}

/** Every card in an imported document, with the headings it sits under. */
export function extractCards(doc: PMNode): DocCard[] {
  return extractDoc(doc).cards;
}

/** A card (or analytic unit) ready to place: fresh heading ids, no
 *  comment marks (their threads stay in the source file), and no lines
 *  that are only reading notes ("Marked", "Card ends here"). */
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
  card.forEach((k, _off, i) => {
    // The first child (tag / analytic) always stays; a later plain line
    // that is only a note goes.
    if (i > 0 && (k.type.name === 'card_body' || k.type.name === 'undertag') && k.textContent.trim() && isNoiseLine(k.textContent)) return;
    kids.push(clean(k));
  });
  return card.type.createChecked(null, kids);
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

  /** About how long until `count` more downloads have all finished, each
   *  taking `eachMs`, under this pacer's limits (nobody else downloading). */
  etaMs(count: number, eachMs: number): number {
    const t0 = this.now();
    const stamps = this.stamps.filter((s) => t0 - s < this.windowMs);
    let t = t0;
    for (let i = 0; i < count; i++) {
      const last = stamps[stamps.length - 1];
      let start = last == null ? t : Math.max(t, last + this.gapMs);
      const inWindow = stamps.filter((s) => start - s < this.windowMs);
      if (inWindow.length >= this.max) start = Math.max(start, inWindow[inWindow.length - this.max]! + this.windowMs);
      stamps.push(start);
      t = start + eachMs;
    }
    return Math.max(0, t - t0);
  }
}

/** "about 2 min left" / "about 40 s left" ('' under 5 s). */
export function timeLeft(ms: number): string {
  if (ms < 5_000) return '';
  if (ms < 60_000) return `about ${Math.ceil(ms / 10_000) * 10} s left`;
  return `about ${Math.max(1, Math.round(ms / 60_000))} min left`;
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
  /** The document's analytics (plan texts, labels), in order. */
  analytics?: DocAnalytic[];
  /** Identifies the file read (the same file disclosed twice shares it). */
  file?: string;
}

export interface OpenSourcePull {
  /** Every round with an open-source path, newest first. */
  docs: RoundDoc[];
  /** The per-search cap that applied (Infinity: none). */
  maxDocs: number;
}

export interface PullOptions {
  download: (path: string) => Promise<DownloadedFile>;
  /** Word bytes → document. */
  parse: (bytes: Uint8Array) => Promise<PMNode>;
  /** Default: no cap (a team search). School searches pass SCHOOL_MAX_DOCS. */
  maxDocs?: number;
  pacer?: DownloadPacer;
  sleep?: Sleep;
  /** Clock for the time-left estimate. */
  now?: () => number;
  cancelled?: () => boolean;
  /** Fires before each download (`done` of `total`), and while waiting
   *  for the per-minute limit (`waitingMs` > 0). `etaMs`: about how long
   *  until every download is done. */
  onProgress?: (done: number, total: number, waitingMs: number, etaMs: number) => void;
}

/** Guess for one download and read before any has been timed. */
const FIRST_GUESS_MS = 2_000;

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
  const maxDocs = Math.max(0, opts.maxDocs ?? Infinity);
  const pacer = opts.pacer ?? sharedPacer;
  const sleep = opts.sleep ?? realSleep;
  const now = opts.now ?? (() => Date.now());
  const withDocs = rounds.filter((x) => x.round.opensource.trim());
  // Distinct paths, newest first; only the first `maxDocs` are fetched.
  const paths: string[] = [];
  for (const x of withDocs) if (!paths.includes(x.round.opensource)) paths.push(x.round.opensource);
  const fetchPaths = paths.slice(0, maxDocs);
  type Got = { status: 'ok' | 'failed'; reason?: string; cards: DocCard[]; analytics?: DocAnalytic[]; file?: string };
  const byPath = new Map<string, Got>();
  const byFile = new Map<string, DocContent>();
  let stopped: string | null = null;
  // Time per download and read, measured, for the estimate.
  let spentMs = 0;
  let timed = 0;
  const eta = (left: number): number => pacer.etaMs(left, timed > 0 ? spentMs / timed : FIRST_GUESS_MS);

  for (let i = 0; i < fetchPaths.length; i++) {
    const path = fetchPaths[i]!;
    if (opts.cancelled?.()) return null;
    if (stopped) {
      byPath.set(path, { status: 'failed', reason: stopped, cards: [] });
      continue;
    }
    for (let wait = pacer.waitMs(); wait > 0; wait = pacer.waitMs()) {
      opts.onProgress?.(i, fetchPaths.length, wait, eta(fetchPaths.length - i));
      await sleep(Math.min(wait, 500));
      if (opts.cancelled?.()) return null;
    }
    opts.onProgress?.(i, fetchPaths.length, 0, eta(fetchPaths.length - i));
    pacer.mark();
    const started = now();
    const timeIt = (): void => {
      spentMs += Math.max(0, now() - started);
      timed += 1;
    };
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
      timeIt();
      byPath.set(path, { status: 'ok', ...seen, file: key });
      continue;
    }
    try {
      const content = extractDoc(await opts.parse(file.bytes));
      byFile.set(key, content);
      byPath.set(path, { status: 'ok', ...content, file: key });
    } catch {
      byPath.set(path, { status: 'failed', reason: 'the file could not be read', cards: [] });
    }
    timeIt();
  }
  if (opts.cancelled?.()) return null;
  opts.onProgress?.(fetchPaths.length, fetchPaths.length, 0, 0);

  const docs: RoundDoc[] = withDocs.map(({ round, team }) => {
    const got = byPath.get(round.opensource);
    if (!got) return { round, team, status: 'skipped', cards: [] };
    return {
      round,
      team,
      status: got.status,
      ...(got.reason ? { reason: got.reason } : {}),
      cards: got.cards,
      ...(got.analytics ? { analytics: got.analytics } : {}),
      ...(got.file ? { file: got.file } : {}),
    };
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

/** "Carter 25 (Lena Carter…" → "carter25"; a standard cite "Lena Carter ’25.
 *  Quals…" (first name first) → "carter25" too; '' when it is not a cite. */
export function authorYear(cite: string): string {
  const m = /^\s*([A-Z][\p{L}'’-]*)([^\d\n]{0,40}?)['’]?(\d{4}|\d{2})\b/u.exec(cite);
  if (!m) return '';
  // "First Last ’25": only capitalised name words between → the last one.
  const more = /^(?:\s+[A-Z][\p{L}.'’-]*){1,3}\s*$/u.test(m[2]!) ? m[2]!.trim().split(/\s+/).pop()! : '';
  return `${words(more || m[1]!).replace(/\s+/g, '')}${m[3]!.slice(-2)}`;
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

/** Same tag and same body text: the same card. */
export const cardKey = (c: Pick<DocCard, 'tag' | 'body'>): string => `${words(c.tag)}\u0000${words(c.body)}`;

/** A doc heading as a position key: "1NC – Spending DA" → "spending da". */
export const headingKey = (h: string, round?: HeadingRound): string => positionKey(displayName(cleanTitleAll(h, round) || h));

/** The round a heading came from, for cleaning it: its tournament and
 *  opponent, plus every tournament of the search (one file is often
 *  disclosed for several rounds, and a heading may name any of them). */
export type HeadingRound = Pick<CaselistRound, 'tournament' | 'opponent'> & { tournaments?: readonly string[] };

/** `cleanTitle` with every known tournament name taken off. */
export function cleanTitleAll(h: string, round?: HeadingRound): string {
  let t = cleanTitle(h, round);
  for (const x of round?.tournaments ?? []) {
    if (t && x && x !== round?.tournament) t = cleanTitle(t, { tournament: x, opponent: '' });
  }
  return t;
}

/** A card, kept once however many rounds read it. */
export interface PlacedCard {
  card: DocCard;
  /** Newest first. */
  readIn: Array<{ round: CaselistRound; team: string }>;
  /** The document the card is taken from (the newest that has it). */
  from: RoundDoc;
  /** That document's place among the documents read, 0 = newest. */
  rank: number;
}

/** A read document's identity: its file when known, else its path. */
export const docFile = (d: RoundDoc): string => d.file ?? d.round.opensource;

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
  const ranks = new Map<string, number>();
  for (const d of pull.docs) {
    if (d.status !== 'ok') continue;
    if (!ranks.has(docFile(d))) ranks.set(docFile(d), ranks.size);
    const rank = ranks.get(docFile(d))!;
    for (const card of d.cards) {
      const key = cardKey(card);
      const prev = unique.get(key);
      if (prev) {
        if (!prev.readIn.some((x) => x.round.id === d.round.id)) prev.readIn.push({ round: d.round, team: d.team });
      } else unique.set(key, { card, readIn: [{ round: d.round, team: d.team }], from: d, rank });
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
    const heads = card.headings.map((h) => headingKey(h, placed.from.round));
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
 * One short sentence for the dialog about documents that gave no cards:
 * which could not be read and how many the cap left out. '' when every
 * document was read. Counted per file.
 */
export function openSourceNote(pull: OpenSourcePull): string {
  const byPath = new Map<string, RoundDoc>();
  for (const d of pull.docs) if (!byPath.has(d.round.opensource)) byPath.set(d.round.opensource, d);
  const files = [...byPath.values()];
  const failed = files.filter((d) => d.status === 'failed');
  const skipped = files.filter((d) => d.status === 'skipped').length;
  const parts: string[] = [];
  if (failed.length > 0) {
    parts.push(
      `${failed.length} open-source document${failed.length === 1 ? '' : 's'} could not be read (${failed
        .map((d) => `${roundName(d.round, d.team)}: ${d.reason ?? 'error'}`)
        .join('; ')}), so ${failed.length === 1 ? 'its round shows' : 'those rounds show'} cite-entry cards`,
    );
  }
  if (skipped > 0) {
    parts.push(`${skipped} older document${skipped === 1 ? ' was' : 's were'} skipped (a school search reads the newest ${pull.maxDocs})`);
  }
  return parts.join('. ');
}

/** "Glenbrooks R1" / "AvBe Glenbrooks R1", for notes. */
export function roundName(round: CaselistRound, team: string): string {
  return [team, roundLabel(round)].filter(Boolean).join(' ');
}

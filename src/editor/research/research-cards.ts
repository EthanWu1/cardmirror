/**
 * "Cards on this": cards other teams already cut on a topic, from
 * openCaselist's open-source documents.
 *
 * How it works, inside Scout's rules (scout-cards.ts, caselist-api.ts):
 *   1. One full-text search (GET /search) for the topic. openCaselist
 *      allows 4 searches a minute per user; a shared pacer here keeps to
 *      SEARCH_PACE_MAX, and a topic searched once this session is not
 *      searched again.
 *   2. The newest matching .docx files are downloaded and read with
 *      Scout's own `pullOpenSourceDocs`: the same per-minute download
 *      pacer every Scout uses, one at a time, the same file read once, at
 *      most DOCS_PER_LOAD documents each time the user asks.
 *   3. The cards in those documents that mention the topic's words are
 *      kept (tag weighs most), the same card from two files once.
 *
 * Nothing runs unless the user asks (a button or opening the Cards tab).
 * The session, sign-in and client are Scout's (caselist-session.ts); no
 * credential is asked for or kept here.
 */

import type { Node as PMNode } from 'prosemirror-model';
import { CaselistError, type DownloadedFile } from '../caselist/caselist-api.js';
import type { CaselistInfo, CaselistRound } from '../caselist/caselist-model.js';
import { pickDefaultCaselist } from '../caselist/scout-search.js';
import { cardKey, DownloadPacer, pullOpenSourceDocs, type DocCard, type Sleep } from '../caselist/scout-cards.js';

/** Documents downloaded each time the user asks (Scout's pacer allows 8 a minute). */
export const DOCS_PER_LOAD = 4;
/** Searches in any 60 seconds, at most. openCaselist allows 4 per user;
 *  this pacer is per window, so two windows together stay at 4. (A third
 *  window could still hit the limit; openCaselist then answers 429 and
 *  the tab says to wait a minute.) */
export const SEARCH_PACE_MAX = 2;
/** Cards shown, at most. */
export const MAX_CARDS = 60;

/** One open-source file the search found. */
export interface CaselistHit {
  downloadPath: string;
  title: string;
  caselist: string;
  school: string;
  team: string;
  year: number | null;
}

/** A card found on the topic, ready to show and insert. */
export interface FoundCard {
  key: string;
  node: PMNode;
  tag: string;
  cite: string;
  /** The first lines of the body text. */
  preview: string;
  /** "Team · School · Caselist". */
  source: string;
  score: number;
}

export interface CardsDeps {
  /** GET /search: `shard` (a caselist slug) is required by the API. */
  search: (q: string, shard: string) => Promise<unknown>;
  /** GET /caselists (to pick the shard). */
  caselists?: () => Promise<unknown>;
  download: (path: string) => Promise<DownloadedFile>;
  /** Word bytes → document (the UI checks the size and reads off-thread). */
  parse: (bytes: Uint8Array) => Promise<PMNode>;
  /** Downloads: default Scout's shared pacer. */
  pacer?: DownloadPacer;
  /** Searches: default this window's search pacer. */
  searchPacer?: DownloadPacer;
  sleep?: Sleep;
  now?: () => number;
}

const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let sharedSearchPacer = new DownloadPacer(SEARCH_PACE_MAX, 60_000, 2_000);
/** Hits per cleaned query, this session. */
const hitsCache = new Map<string, CaselistHit[]>();

/** Tests only: fresh search pacer and cache. */
export function __resetResearchCardsForTests(pacer?: DownloadPacer): void {
  sharedSearchPacer = pacer ?? new DownloadPacer(SEARCH_PACE_MAX, 60_000, 2_000);
  hitsCache.clear();
}

/** The topic as openCaselist accepts it: no | ~ ^ ; ? ! & % $ * + =
 *  (the server answers 400 to them), no Solr syntax (" : ( ) [ ] { } \ /,
 *  and a hyphen or apostrophe only inside a word), no control
 *  characters, single spaces, at most 200 characters. */
export function cleanCaselistQuery(q: string): string {
  return q
    .replace(/[|~^;?!&%$*+=":()[\]{}\\/\u0000-\u001f\u007f]/g, ' ')
    .replace(/(?<![\p{L}\p{N}])['’-]+|['’-]+(?![\p{L}\p{N}])/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200)
    .trim();
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');

/** The open-source Word files in a /search answer, newest year first,
 *  each path once. Team rows and hits without a .docx are dropped. The
 *  live API answers {id, shard, content, path}; the path is
 *  "<caselist>/<school>/<team>/<file>", so school and team come from it
 *  when the row has no names. */
export function readSearchHits(data: unknown): CaselistHit[] {
  if (!Array.isArray(data)) throw new CaselistError('bad-response');
  const out: CaselistHit[] = [];
  const seen = new Set<string>();
  for (const r of data) {
    if (r == null || typeof r !== 'object') continue;
    const row = r as Record<string, unknown>;
    if (str(row['type']) === 'team') continue;
    const downloadPath = str(row['download_path']) || str(row['path']);
    if (!downloadPath || !/\.docx$/i.test(downloadPath) || downloadPath.includes('..') || seen.has(downloadPath)) continue;
    seen.add(downloadPath);
    const parts = downloadPath.split('/').filter(Boolean);
    const shardYear = /(\d{2})$/.exec(str(row['shard']) || parts[0] || '');
    const rawYear = Number(str(row['year']));
    const year = Number.isFinite(rawYear) && rawYear > 0 ? rawYear : shardYear ? 2000 + Number(shardYear[1]) : null;
    out.push({
      downloadPath,
      title: str(row['title']) || (parts[parts.length - 1] ?? '').replace(/\.docx$/i, ''),
      caselist: str(row['caselist_display_name']) || str(row['caselist']) || str(row['shard']),
      school: str(row['school_display_name']) || str(row['school']) || (parts.length >= 4 ? parts[1]! : ''),
      team: str(row['team_display_name']) || str(row['team']) || (parts.length >= 4 ? parts[2]! : ''),
      year,
    });
  }
  // Stable: Solr's relevance order within a year.
  return out
    .map((h, i) => ({ h, i }))
    .sort((a, b) => (b.h.year ?? 0) - (a.h.year ?? 0) || a.i - b.i)
    .map((x) => x.h);
}

const STOP = new Set(
  'the and for are but not you all any can her was one our out has his how its may new now see two who did get him let say she too use with from that this they will what when your than then them into only more most such also some over very just been were have their there these those about which would could should after other'.split(
    ' ',
  ),
);

const plain = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[‘’“”"'`]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/** The topic's words worth matching: three letters or more, no stop words, each once. */
export function queryTerms(q: string): string[] {
  return [...new Set(plain(q).split(' ').filter((w) => w.length >= 3 && !STOP.has(w)))];
}

/** How well a card matches the terms: a term in the tag 3, in the cite
 *  1, in the body 1. A word that starts with the term counts ("tax"
 *  matches "taxes"). 0 when fewer than half the terms appear at all. */
export function scoreCard(card: Pick<DocCard, 'tag' | 'cite' | 'body'>, terms: readonly string[]): number {
  if (terms.length === 0) return 1;
  const tag = ` ${plain(card.tag)}`;
  const cite = ` ${plain(card.cite)}`;
  const body = ` ${plain(card.body)}`;
  let score = 0;
  let hit = 0;
  for (const term of terms) {
    const needle = ` ${term}`;
    const inTag = tag.includes(needle);
    const inCite = cite.includes(needle);
    const inBody = body.includes(needle);
    if (inTag) score += 3;
    if (inCite) score += 1;
    if (inBody) score += 1;
    if (inTag || inCite || inBody) hit += 1;
  }
  return hit * 2 >= terms.length ? score : 0;
}

/** The first `max` characters of the body, cut at a word. */
export function previewText(body: string, max = 280): string {
  const t = body.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const sp = cut.lastIndexOf(' ');
  return `${(sp > max * 0.6 ? cut.slice(0, sp) : cut).trimEnd()}…`;
}

/**
 * The open-source files for `query` (cached for the session). Waits for
 * the search pacer first, calling `onWait` with the time left. Null when
 * cancelled. Throws CaselistError (auth, rate-limit, offline, …).
 */
export async function searchCaselistFiles(
  query: string,
  shard: string,
  deps: CardsDeps,
  cancelled: () => boolean = () => false,
  onWait?: (ms: number) => void,
): Promise<CaselistHit[] | null> {
  const q = cleanCaselistQuery(query);
  if (!q) return [];
  if (!shard.trim()) throw new CaselistError('needs-caselist');
  const key = `${shard.trim().toLowerCase()}\u0000${q.toLowerCase()}`;
  const cached = hitsCache.get(key);
  if (cached) return cached;
  const pacer = deps.searchPacer ?? sharedSearchPacer;
  const sleep = deps.sleep ?? realSleep;
  for (let wait = pacer.waitMs(); wait > 0; wait = pacer.waitMs()) {
    onWait?.(wait);
    await sleep(Math.min(wait, 500));
    if (cancelled()) return null;
  }
  if (cancelled()) return null;
  pacer.mark();
  const hits = readSearchHits(await deps.search(q, shard.trim()));
  hitsCache.set(key, hits);
  return hits;
}

/** Caselists that can be searched (current first, newest first), and the
 *  one to search: Scout's saved caselist, or the newest current one for
 *  its event (pickDefaultCaselist). */
export function caselistChoices(lists: CaselistInfo[], remembered: string): { options: CaselistInfo[]; pick: CaselistInfo | null } {
  const pick = pickDefaultCaselist(lists, remembered);
  const options = lists.filter((c) => !c.archived);
  if (pick && !options.includes(pick)) options.unshift(pick);
  return { options, pick };
}

export interface CardsLoad {
  /** New cards on the topic, best first. */
  cards: FoundCard[];
  /** Documents read / that could not be read this time. */
  read: number;
  failed: number;
  /** Why the first failure happened ('' when none). */
  reason: string;
  /** Each document that could not be read, and why. */
  failures: CardsFailure[];
}

/** Why a document was not read. 'auth', 'offline', 'rate-limit': the
 *  download failed that way; 'not-tried': an earlier one of those stopped
 *  the batch first; 'other': a refused or missing file, not a Word file,
 *  unreadable, or too large to unzip safely. */
export type CardsFailureKind = 'auth' | 'offline' | 'rate-limit' | 'not-tried' | 'other';

export interface CardsFailure {
  path: string;
  kind: CardsFailureKind;
}

/** Only these can go better next time; the rest are never downloaded again. */
export const isRecoverable = (kind: CardsFailureKind): boolean => kind !== 'other';

const hitLabel = (h: CaselistHit): string => [h.team, h.school, h.caselist].filter(Boolean).filter((x, i, a) => a.indexOf(x) === i).join(' · ');

/**
 * Download and read `hits` (at most DOCS_PER_LOAD, through Scout's paced
 * puller) and keep their cards on `query`. `seen` holds card keys already
 * shown; new keys are added. Null when cancelled.
 */
export async function readCardsFrom(
  hits: readonly CaselistHit[],
  query: string,
  deps: CardsDeps,
  seen: Set<string>,
  cancelled: () => boolean = () => false,
  onProgress?: (done: number, total: number, waitingMs: number, etaMs: number) => void,
): Promise<CardsLoad | null> {
  const batch = hits.slice(0, DOCS_PER_LOAD);
  const rounds = batch.map((h, i) => ({ round: fakeRound(i, h.downloadPath), team: hitLabel(h) }));
  // The kind of each download failure (Scout's puller keeps only a reason).
  const tried = new Set<string>();
  const errors = new Map<string, CardsFailureKind>();
  const pull = await pullOpenSourceDocs(rounds, {
    download: async (path) => {
      tried.add(path);
      try {
        return await deps.download(path);
      } catch (err) {
        const k = err instanceof CaselistError ? err.kind : null;
        errors.set(path, k === 'auth' || k === 'offline' || k === 'rate-limit' ? k : 'other');
        throw err;
      }
    },
    parse: deps.parse,
    maxDocs: DOCS_PER_LOAD,
    ...(deps.pacer ? { pacer: deps.pacer } : {}),
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    cancelled,
    ...(onProgress ? { onProgress } : {}),
  });
  if (!pull) return null;
  const terms = queryTerms(query);
  const cards: FoundCard[] = [];
  let read = 0;
  let failed = 0;
  let reason = '';
  const failures: CardsFailure[] = [];
  for (const d of pull.docs) {
    if (d.status === 'failed') {
      failed += 1;
      reason ||= d.reason ?? '';
      const path = d.round.opensource;
      failures.push({ path, kind: errors.get(path) ?? (tried.has(path) ? 'other' : 'not-tried') });
      continue;
    }
    if (d.status !== 'ok') continue;
    read += 1;
    for (const c of d.cards) {
      const key = cardKey(c);
      if (seen.has(key)) continue;
      const score = scoreCard(c, terms);
      if (score <= 0) continue;
      seen.add(key);
      cards.push({ key, node: c.node, tag: c.tag, cite: c.cite, preview: previewText(c.body), source: d.team, score });
    }
  }
  cards.sort((a, b) => b.score - a.score);
  return { cards, read, failed, reason, failures };
}

function fakeRound(id: number, path: string): CaselistRound {
  return { id, side: 'A', tournament: '', round: '', opponent: '', judge: '', report: '', opensource: path, video: '', disclosedAt: null };
}

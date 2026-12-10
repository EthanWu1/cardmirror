/**
 * Card library protocol: the types the desktop card library service
 * (apps/desktop/src/card-library/) and the renderer (card-library-client.ts)
 * share. The library is a separate index from Search Evidence: cards from
 * openCaselist bulk downloads and OpenEv zips, one row per distinct card
 * body, searched by tag first, then cite.
 */

/** The caselists offered for download (the user's choice). */
export const CARD_LIBRARY_CASELISTS = ['hsld24', 'hsld25', 'hspolicy24', 'hspolicy25', 'ndtceda25'] as const;

/** Quality filters (on unless "Show all"): a card needs a cite, a body of
 *  at most this many words and a tag of at most this many words. */
export const CARD_LIBRARY_MAX_BODY_WORDS = 1500;
export const CARD_LIBRARY_MAX_TAG_WORDS = 40;

export type CardLibrarySourceKind = 'caselist' | 'zip' | 'folder';

export type CardLibrarySourceStatus =
  /** Bulk zip being fetched from openCaselist. */
  | 'downloading'
  /** A user-picked zip being copied into the library. */
  | 'copying'
  /** Waiting for its turn to be indexed. */
  | 'queued'
  | 'indexing'
  | 'done'
  /** Failed; `error` says why. */
  | 'error'
  /** The download link expired (openCaselist made a newer zip): Update. */
  | 'needs-update';

export interface CardLibrarySourceInfo {
  id: number;
  kind: CardLibrarySourceKind;
  label: string;
  /** The openCaselist slug, for caselist sources. */
  caselist?: string;
  /** Season start year (2024 for 2024-25), 0 when unknown. */
  season: number;
  status: CardLibrarySourceStatus;
  error?: string;
  /** Word files in the source, and how many are indexed so far. */
  files: number;
  filesDone: number;
  /** Files that could not be read. */
  filesFailed: number;
  /** Cards read from this source (duplicates included). */
  cards: number;
  /** Bytes CardMirror keeps for this source (its zip copy). */
  bytes: number;
  /** While downloading: bytes so far and expected (0 = unknown). */
  download?: { name: string; got: number; total: number; waitingMs?: number };
  /** The bulk file this source was made from. */
  fileName?: string;
  addedAt: number;
}

export interface CardLibraryStatus {
  /** The store has loaded (search works). */
  ready: boolean;
  paused: boolean;
  /** Something is being downloaded, copied or indexed right now. */
  busy: boolean;
  sources: CardLibrarySourceInfo[];
  /** Cards read, duplicates included. */
  cards: number;
  /** Distinct card bodies. */
  unique: number;
  /** Bytes under userData/card-library. */
  diskBytes: number;
}

export interface CardLibraryQueryParams {
  qid: number;
  query: string;
  limit: number;
  /** Show all: no quality filters. */
  all?: boolean;
}

export interface CardLibraryPageParams {
  qid: number;
  offset: number;
  limit: number;
}

export interface CardLibraryHit {
  /** Card id (stable until the library is rebuilt). */
  id: number;
  tag: string;
  /** Full cite as written. */
  cite: string;
  shortCite: string;
  preview: string;
  /** "hspolicy25 · Harvard · BeSm" / "OpenEv 2025 · Camp file". */
  source: string;
  season: number;
  /** Teams (or files) that cut this same card. */
  teams: number;
  words: number;
  /** Match tier (0 best); 6 = matched by cite only. */
  tier: number;
}

export interface CardLibraryQueryResult {
  qid: number;
  cancelled: boolean;
  /** Visible matches (after dedupe and filters). */
  total: number;
  offset: number;
  hits: CardLibraryHit[];
  tookMs: number;
}

export interface CardLibraryCardResult {
  /** The card as ProseMirror JSON (tag, cite, body with marks), or null. */
  json: unknown;
  error?: string;
}

/** The newest "-all-" zip among a caselist's bulk downloads (the answer
 *  of GET /caselists/{c}/downloads), or null. */
export function latestAllZip(list: unknown, caselist: string): { name: string; url: string } | null {
  if (!Array.isArray(list)) return null;
  const all = list
    .filter(
      (d): d is { name: string; url: string } =>
        !!d && typeof (d as { name?: unknown }).name === 'string' && typeof (d as { url?: unknown }).url === 'string',
    )
    .filter((d) => /-all-\d{4}-\d{2}-\d{2}\.zip$/i.test(d.name) && d.name.toLowerCase().startsWith(`${caselist}-`))
    .sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
  return all[0] ?? null;
}

/** The caselist download the renderer resolved with the user's own
 *  openCaselist session (GET /caselists/{c}/downloads): the service only
 *  fetches this public file URL; no token ever reaches it. */
export interface CardLibraryDownloadRequest {
  caselist: string;
  name: string;
  url: string;
}

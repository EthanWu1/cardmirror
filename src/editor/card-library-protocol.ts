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

export type CardLibrarySourceKind = 'caselist' | 'zip' | 'folder' | 'pack';

/** The label of a library pack source. */
export const CARD_LIBRARY_PACK_LABEL = 'Shared library pack';

export type CardLibrarySourceStatus =
  /** Bulk zip (or the shared library pack) being fetched. */
  | 'downloading'
  /** A user-picked zip being copied into the library. */
  | 'copying'
  /** A library pack's manifest and checksum being checked. */
  | 'checking'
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
  /** Library packs: when the pack was made (ISO). */
  created?: string;
  addedAt: number;
}

/** "Export library pack" progress (Settings > Card library). */
export interface CardLibraryExportStatus {
  state: 'running' | 'done' | 'error' | 'cancelled';
  /** Word files (or pack chunks) to read, and read so far. */
  files: number;
  filesDone: number;
  /** Cards written so far, and cards that could not be read again. */
  cards: number;
  skipped: number;
  /** Bytes written so far. */
  bytes: number;
  /** The pack's file name (no folder). */
  fileName: string;
  /** When done: sha256 of the whole file (hex). */
  sha256?: string;
  error?: string;
  tookMs: number;
}

/** The pack link built into this copy of CardMirror (the link itself
 *  stays in the service). */
export interface CardLibraryBuiltInPack {
  sizeBytes: number;
  cards: number;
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
  /** Distinct cards once near copies are grouped. */
  groups?: number;
  /** Cards still being scored after an update (read again from their
   *  sources on disk); 0 when none. */
  upgrading?: number;
  /** Bytes under userData/card-library. */
  diskBytes: number;
  /** Set when this build has a shared library pack link. */
  builtInPack?: CardLibraryBuiltInPack;
  /** The last (or running) library pack export. */
  export?: CardLibraryExportStatus;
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

/** A library cite read into fields (compact, as stored and sent): authors
 *  with qualifications (`q` '' when the source gives none), more authors,
 *  date, title, publication, URL. The renderer writes it in the user's cite
 *  style (cite-format.ts) with the placeholder for missing quals off. */
export interface CardLibraryCiteFields {
  a: Array<{ n: string; q: string }>;
  m?: 1;
  y?: number;
  mo?: number;
  d?: number;
  t?: string;
  p?: string;
  u?: string;
}

/** Strict mode (the default) hides cards scoring below this (0–100).
 *  Tuned on OpenEv 2025 (15k cards): over show-all results for six common
 *  queries the median is 90 and about 6% score below 55 (a cite with no
 *  source or year, little or nothing marked, a short or broken body). */
export const CARD_LIBRARY_MIN_QUALITY = 55;

export interface CardLibraryHit {
  /** Card id (stable until the library is rebuilt). */
  id: number;
  /** The cleaned tag (tag-clean.ts). */
  tag: string;
  /** The tag as written in the source file. */
  tagRaw: string;
  /** The cite in the Default cite style (junk stripped, no placeholder). */
  cite: string;
  /** The Cite mark's span in `cite` ([0, 0] when none). */
  citeMark: [number, number];
  /** The cite read into fields (null when it could not be read). */
  citeFields: CardLibraryCiteFields | null;
  /** The cite as written in the source file. */
  citeRaw: string;
  shortCite: string;
  preview: string;
  /** "hspolicy25 · Harvard · BeSm" / "OpenEv 2025 · Camp file". */
  source: string;
  season: number;
  /** Teams (or files) that cut this card or a near copy of it. */
  teams: number;
  words: number;
  /** Match tier (0 best); 6 = matched by cite only; 7 = some words only. */
  tier: number;
  /** 0–100 (quality.ts); -1 before the card was scored. */
  quality: number;
  /** Some of the body is highlighted (false shows "Not highlighted"). */
  highlighted: boolean;
  /** Set once the "for my argument" filter ran on this hit. */
  stance?: 'for' | 'neutral' | 'against';
}

export interface CardLibraryStanceParams {
  qid: number;
  /** Keep the cards that argue against the query (marked 'against'). */
  against?: boolean;
  limit: number;
}

export interface CardLibraryStanceResult {
  qid: number;
  cancelled: boolean;
  /** 'missing': the model is not downloaded (results stay keyword-only). */
  state: 'ok' | 'missing' | 'error';
  error?: string;
  /** The first page again, cards arguing for the query first. */
  hits: CardLibraryHit[];
  total: number;
  /** Cards scored, and those hidden as arguing against. */
  scored: number;
  hidden: number;
  tookMs: number;
}

export interface CardLibraryStanceStatus {
  installed: boolean;
  downloading: boolean;
  got: number;
  total: number;
  /** Download size in bytes. */
  bytes: number;
  error?: string;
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

/** "Sources teams already cut": group the session's latest result by the
 *  article or book its cards were cut from (the first cards of the result
 *  at most, CARD_LIBRARY_SOURCES_SCAN). */
export interface CardLibrarySourcesParams {
  qid: number;
  limit: number;
}

/** Matched cards read for the Sources view at most. */
export const CARD_LIBRARY_SOURCES_SCAN = 3000;

export interface CardLibrarySource {
  /** Grouping key ("u:nytimes.com/…" or "t:<title>|<surname>"). */
  key: string;
  title: string;
  publication: string;
  /** First author and their qualifications ('' when none). */
  author: string;
  quals: string;
  moreAuthors: boolean;
  /** Publication year (else the newest season); 0 unknown. */
  year: number;
  url: string;
  /** Lower-case DOI when the URL is one; ''. */
  doi: string;
  /** Distinct teams that cut it, and its matching cards. */
  teams: number;
  cards: number;
  /** Mean card quality 0–100; -1 when none is scored. */
  quality: number;
}

export interface CardLibrarySourcesResult {
  qid: number;
  cancelled: boolean;
  sources: CardLibrarySource[];
  /** Sources found in all (before `limit`). */
  total: number;
  /** Cards read, and whether the result had more than were read. */
  scanned: number;
  capped: boolean;
  tookMs: number;
}

export interface CardLibrarySourceCardsParams {
  qid: number;
  key: string;
  limit: number;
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
  const best = all[0];
  return best ? { name: best.name, url: bulkFileUrl(best.url) } : null;
}

/** openCaselist's signed-in file route. */
export const CASELIST_DOWNLOAD_URL = 'https://api.opencaselist.com/v1/download';

/** A bulk list entry's `url` as something to fetch: a full https link
 *  stays as it is; a bare path ("weekly/hsld25/…zip") becomes openCaselist's
 *  signed-in route for that path. The service checks either shape. */
export function bulkFileUrl(url: string): string {
  const u = url.trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(u) || u.startsWith('//')) return u;
  return `${CASELIST_DOWNLOAD_URL}?${new URLSearchParams({ path: u.replace(/^\/+/, '') }).toString()}`;
}

/** Does this download need the user's openCaselist token (it goes to
 *  openCaselist's own signed-in route)? */
export function needsCaselistToken(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname === 'api.opencaselist.com' && u.pathname === '/v1/download';
  } catch {
    return false;
  }
}

/** The caselist download the renderer resolved with the user's own
 *  openCaselist session (GET /caselists/{c}/downloads). `token` is set only
 *  when the file comes through openCaselist's signed-in route; the service
 *  keeps it in memory for that one download and sends it nowhere else. */
export interface CardLibraryDownloadRequest {
  caselist: string;
  name: string;
  url: string;
  token?: string;
}

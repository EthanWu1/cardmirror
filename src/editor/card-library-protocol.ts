/**
 * Card library protocol: the types the desktop card library service
 * (apps/desktop/src/card-library/) and the renderer (card-library-client.ts,
 * card-library-ui.ts) share.
 *
 * The library is a local index of the cards in Word files the user adds
 * (single files, a folder, or a zip of files) or downloads (an openCaselist
 * caselist's weekly bulk zip, with the user's own openCaselist sign-in). It
 * starts empty and keeps one row per distinct card body, searched by tag
 * first, then cite. Insert reads the card again from its source file, so
 * the library itself stores no card bodies.
 */

export type CardLibrarySourceKind = 'files' | 'folder' | 'zip' | 'caselist' | 'pack';

/** The label of a library pack source. */
export const CARD_LIBRARY_PACK_LABEL = 'Library pack';
/** The label of the shared pack this build links to. */
export const CARD_LIBRARY_SHARED_PACK_LABEL = 'Shared card library';

export type CardLibrarySourceStatus =
  /** A caselist's bulk zip (or the shared library pack) being downloaded. */
  | 'downloading'
  /** A picked zip or pack being copied into the library. */
  | 'copying'
  /** A library pack's manifest and checksum being checked. */
  | 'checking'
  /** Waiting for its turn to be read. */
  | 'queued'
  | 'indexing'
  | 'done'
  /** Failed; `error` says why. */
  | 'error'
  /** The download link expired or the sign-in is gone: press Update. */
  | 'needs-update';

export interface CardLibrarySourceInfo {
  id: number;
  kind: CardLibrarySourceKind;
  /** Folder or zip name, "3 Word files", or the caselist slug. */
  label: string;
  /** The openCaselist slug, for caselist sources. */
  caselist?: string;
  /** The bulk file a caselist source was made from. */
  fileName?: string;
  /** While downloading: bytes so far and expected (0 = unknown), and how
   *  long it is waiting out a rate limit or a retry pause. */
  download?: { got: number; total: number; waitingMs?: number };
  status: CardLibrarySourceStatus;
  error?: string;
  /** Word files in the source, and how many are read so far. */
  files: number;
  filesDone: number;
  /** Files that could not be read. */
  filesFailed: number;
  /** Cards read from this source (duplicates included). */
  cards: number;
  /** Bytes the library keeps for this source (a zip's copy; 0 otherwise). */
  bytes: number;
  /** Library packs: when the pack was made (ISO). */
  created?: string;
  /** Library packs: true for the shared pack this build links to. */
  builtIn?: boolean;
  addedAt: number;
}

/** "Export library pack" progress. */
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

/** The shared pack this build links to (the link itself stays in the
 *  service). */
export interface CardLibraryBuiltInPack {
  sizeBytes: number;
  cards: number;
}

export interface CardLibraryStatus {
  /** The store has loaded (search works). */
  ready: boolean;
  paused: boolean;
  /** Something is being copied or read right now. */
  busy: boolean;
  sources: CardLibrarySourceInfo[];
  /** Cards read, duplicates included. */
  cards: number;
  /** Distinct card bodies. */
  unique: number;
  /** Bytes under userData/card-library. */
  diskBytes: number;
  /** Set when this build links to a shared library pack. */
  builtInPack?: CardLibraryBuiltInPack;
  /** The last (or running) library pack export. */
  export?: CardLibraryExportStatus;
}

export interface CardLibraryQueryParams {
  /** Rises with every query from one window; an older one is dropped. */
  qid: number;
  query: string;
  limit: number;
}

export interface CardLibraryPageParams {
  qid: number;
  offset: number;
  limit: number;
}

/**
 * The start of a card body as styled runs, for the preview: [text, flags]
 * pairs. Flags: PREVIEW_UNDERLINE, PREVIEW_HIGHLIGHT, PREVIEW_EMPHASIS. A
 * run with PREVIEW_PARAGRAPH (and no text) starts a new paragraph.
 */
export type CardLibraryPreview = Array<[string, number]>;

export const PREVIEW_UNDERLINE = 1;
export const PREVIEW_HIGHLIGHT = 2;
export const PREVIEW_EMPHASIS = 4;
export const PREVIEW_PARAGRAPH = 8;

export interface CardLibraryHit {
  /** Card id (stable until the library is rebuilt or the source removed). */
  id: number;
  tag: string;
  /** The first cite paragraph, as written. */
  cite: string;
  /** The cite's bold short form ("Smith 24"), '' when none. */
  shortCite: string;
  preview: CardLibraryPreview;
  /** "Camp files · Spending DA" (the source, then the file name). */
  source: string;
  /** Word files (in any source) holding this same card. */
  copies: number;
  /** Body words. */
  words: number;
  /** Match tier (0 best): 0–5 every word in the tag, 6 some only in the cite. */
  tier: number;
  /** Some of the body is highlighted. */
  highlighted: boolean;
}

export interface CardLibraryQueryResult {
  qid: number;
  /** A newer query (or a library change) replaced this one. */
  cancelled: boolean;
  /** Matching distinct cards. */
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

/** What the user picks to add: Word files, a folder, or a zip. */
export type CardLibraryAddKind = 'files' | 'folder' | 'zip' | 'pack';

export interface CardLibraryAddResult {
  added: number;
  errors: string[];
}

// ── openCaselist bulk downloads ────────────────────────────────────────

/** The caselists offered for download. */
export const CARD_LIBRARY_CASELISTS = ['hsld24', 'hsld25', 'hspolicy24', 'hspolicy25', 'ndtceda25'] as const;

/** The newest "-all-" zip among a caselist's bulk downloads (the answer
 *  of GET /caselists/{c}/downloads), or null. Names carry their date
 *  ("hspolicy25-all-2026-11-03.zip"), so the newest sorts last. */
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

export interface CardLibraryDownloadResult {
  started: boolean;
  note?: string;
}

/**
 * Card library protocol: the types the desktop card library service
 * (apps/desktop/src/card-library/) and the renderer (card-library-client.ts,
 * card-library-ui.ts) share.
 *
 * The library is a local index of the cards in Word files the user adds
 * (single files, a folder, or a zip of files). It starts empty, never goes
 * online, and keeps one row per distinct card body, searched by tag first,
 * then cite. Insert reads the card again from its source file, so the
 * library itself stores no card bodies.
 */

export type CardLibrarySourceKind = 'files' | 'folder' | 'zip';

export type CardLibrarySourceStatus =
  /** A picked zip being copied into the library. */
  | 'copying'
  /** Waiting for its turn to be read. */
  | 'queued'
  | 'indexing'
  | 'done'
  /** Failed; `error` says why. */
  | 'error';

export interface CardLibrarySourceInfo {
  id: number;
  kind: CardLibrarySourceKind;
  /** Folder or zip name, or "3 Word files". */
  label: string;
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
  addedAt: number;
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
export type CardLibraryAddKind = 'files' | 'folder' | 'zip';

export interface CardLibraryAddResult {
  added: number;
  errors: string[];
}

/**
 * Library search, renderer side: the desktop's `library*` bridge (see
 * apps/desktop/src/library-service.ts for the rules main enforces), and
 * which databases the user has on.
 */

import { isLiteBuild } from '../lite.js';
import { settings } from '../settings.js';

export type Vendor = 'gale' | 'proquest' | 'newsbank' | 'ebsco';
export type SignedIn = 'yes' | 'no' | 'unknown';

export interface DatabaseInfo {
  id: string;
  label: string;
  vendor: Vendor;
  vendorLabel: string;
  defaultOn: boolean;
  confidence: 'medium' | 'low';
}

export interface LibraryStatus {
  enabled: boolean;
  signedIn: SignedIn;
  cardSaved: boolean;
  encryptionAvailable: boolean;
  stoppedVendors: string[];
  databases: DatabaseInfo[];
}

export type DbStatus = 'ok' | 'signed-out' | 'blocked' | 'stopped' | 'superseded' | 'error';

export interface DbResult {
  dbId: string;
  label: string;
  vendor: Vendor;
  status: DbStatus;
  html?: string;
  finalUrl?: string;
  message?: string;
}

export interface SearchReply {
  status: 'off' | 'bad-query' | 'signed-out' | 'done';
  signedIn: SignedIn;
  results: DbResult[];
}

export interface LibraryApi {
  libraryStatus(): Promise<LibraryStatus>;
  libraryConfigure(enabled: boolean): Promise<LibraryStatus>;
  librarySearch(query: string, dbIds: string[]): Promise<SearchReply>;
  /** Searches still waiting for a vendor slot send nothing (panel closed). */
  libraryCancel?(): Promise<boolean>;
  librarySignIn(): Promise<boolean>;
  librarySignOut(): Promise<LibraryStatus>;
  libraryOpen(url: string): Promise<boolean>;
  libraryCut(url: string | null): Promise<{ ok: true; url: string; html: string } | { ok: false; error: string }>;
  libraryCardSave(card: string, pin: string): Promise<{ ok: true } | { ok: false; error: string }>;
  libraryCardForget(): Promise<{ ok: true }>;
  onLibraryChanged?(cb: () => void): () => void;
}

/** The desktop bridge, or null (web edition, Lite, older shell). */
export function libraryApi(): LibraryApi | null {
  if (isLiteBuild() || typeof window === 'undefined') return null;
  const api = (window as unknown as { electronAPI?: Partial<LibraryApi> }).electronAPI;
  return api && typeof api.librarySearch === 'function' && typeof api.libraryStatus === 'function' ? (api as LibraryApi) : null;
}

/**
 * Library search starts off. The first time the library session is seen
 * signed in, it turns on, unless the user already chose on or off in
 * Settings (librarySearchChosen).
 */
export function noteLibraryStatus(st: Pick<LibraryStatus, 'signedIn'>): void {
  if (st.signedIn === 'yes' && !settings.get('librarySearch') && !settings.get('librarySearchChosen')) {
    settings.set('librarySearch', true);
  }
}

let autoEnableInstalled = false;
/** Watch for the first sign-in (once per window). */
export function installLibraryAutoEnable(api: LibraryApi): void {
  if (autoEnableInstalled || !api.onLibraryChanged) return;
  autoEnableInstalled = true;
  api.onLibraryChanged(() => {
    void api
      .libraryStatus()
      .then(noteLibraryStatus)
      .catch(() => {});
  });
}

/** Test hook. */
export function __resetLibraryAutoEnableForTests(): void {
  autoEnableInstalled = false;
}

/** The library sign-in link is set (Settings > Research). */
export function libraryPrefixSet(): boolean {
  return settings.get('researchLibraryPrefix').trim() !== '';
}

/** Is this database on? The user's choice, else its default. */
export function databaseOn(db: Pick<DatabaseInfo, 'id' | 'defaultOn'>): boolean {
  const choice = settings.get('libraryDatabases')[db.id];
  return typeof choice === 'boolean' ? choice : db.defaultOn;
}

export function setDatabaseOn(id: string, on: boolean): void {
  settings.set('libraryDatabases', { ...settings.get('libraryDatabases'), [id]: on });
}

/**
 * Keeps the desktop evidence index service in step with the search
 * folders (B2). Run by ONE window (the evidence-warmup Web Lock holder)
 * in place of the old in-window warmup, which it disables:
 *
 *   1. once ever: import the renderer's old IndexedDB evidence cache, so a
 *      library indexed by an earlier version is searchable at once (the
 *      service re-parses those files in the background for full depth);
 *   2. send the corpus listing (path, mtime, size — from the file index
 *      service): the service queues new and changed files and drops
 *      deleted ones;
 *   3. re-send it whenever the file index lands a fresh listing or the
 *      folders / exclusions change.
 * Files the app saves reach the service directly (noteEvidenceFileSaved).
 */

import type { getElectronHost } from './host/index.js';
import { collectSearchFiles } from './evidence-corpus.js';
import { getFileIndexClient } from './file-search-client.js';
import { loadEvidenceCacheEntry, loadEvidenceCacheVersions } from './evidence-cache.js';
import { settings } from './settings.js';
import { getEvidenceIndexClient, type EvidenceIndexClient } from './evidence-search-client.js';
import type { EvidenceCorpusFile, EvidenceImportEntry } from './evidence-index-protocol.js';

/** Files per import message: bounds how many rows this window holds at
 *  once while streaming the old cache across. */
const IMPORT_BATCH_FILES = 25;
/** Coalesce bursts of file-index changes into one sync. */
const RESYNC_DELAY_MS = 1500;

type ElectronHost = NonNullable<ReturnType<typeof getElectronHost>>;

export async function syncEvidenceCorpus(electron: ElectronHost, client: EvidenceIndexClient): Promise<number> {
  const files = await collectSearchFiles(electron);
  const listing: EvidenceCorpusFile[] = files.map((f) => ({
    path: f.path,
    relPath: f.relPath,
    mtimeMs: f.mtimeMs,
    ...(typeof f.size === 'number' ? { size: f.size } : {}),
  }));
  await client.sync(listing);
  return listing.length;
}

/** Stream every entry of the old IndexedDB cache to the service, then mark
 *  the import done (the service persists that, so this runs once). */
export async function importLegacyEvidenceCache(client: EvidenceIndexClient): Promise<number> {
  const versions = await loadEvidenceCacheVersions();
  const paths = [...versions.keys()];
  let accepted = 0;
  for (let i = 0; i < paths.length; i += IMPORT_BATCH_FILES) {
    const batch = await Promise.all(paths.slice(i, i + IMPORT_BATCH_FILES).map((p) => loadEvidenceCacheEntry(p)));
    const entries: EvidenceImportEntry[] = [];
    for (const e of batch) {
      if (e && e.mtimeMs > 0 && e.rows.length > 0) entries.push({ path: e.path, mtimeMs: e.mtimeMs, rows: e.rows });
    }
    if (entries.length) accepted += (await client.importBatch(entries)).accepted;
  }
  await client.importDone();
  return accepted;
}

/** Import (once), sync, and keep syncing for this window's lifetime.
 *  Resolves false when there is nothing to index (no search folders). */
export async function runEvidenceServiceSync(
  electron: ElectronHost,
  client: EvidenceIndexClient,
): Promise<boolean> {
  if (settings.get('fileSearchRoots').length === 0) return false;
  try {
    const status = await client.status();
    // Import BEFORE the first sync: imported files arrive as partial
    // entries, so the sync queues them at low priority instead of parsing
    // the whole library again ahead of genuinely new files.
    if (!status.importedIdb) await importLegacyEvidenceCache(client);
  } catch {
    /* the import is an optimization; indexing proceeds without it */
  }
  await syncEvidenceCorpus(electron, client);

  // One set of listeners per window: a second run replaces the first.
  stopKeepingSynced();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const resync = (): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      // Re-acquire: after a service restart the old port is dead, and a
      // fresh service needs the listing most of all.
      void getEvidenceIndexClient()
        .then((current) => (current ? syncEvidenceCorpus(electron, current) : undefined))
        .catch(() => {});
    }, RESYNC_DELAY_MS);
  };
  const fileIndex = await getFileIndexClient().catch(() => null);
  const offIndex = fileIndex?.onChanged(resync);
  let roots = JSON.stringify([settings.get('fileSearchRoots'), settings.get('fileSearchExclusions')]);
  const offSettings = settings.subscribe((st) => {
    const next = JSON.stringify([st.fileSearchRoots, st.fileSearchExclusions]);
    if (next === roots) return;
    roots = next;
    resync();
  });
  stopSync = () => {
    if (timer) clearTimeout(timer);
    offIndex?.();
    offSettings();
  };
  return true;
}

let stopSync: (() => void) | null = null;

/** Remove the keep-synced listeners (tests; a re-run replaces them). */
export function stopKeepingSynced(): void {
  stopSync?.();
  stopSync = null;
}

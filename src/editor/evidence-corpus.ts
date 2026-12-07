/**
 * The evidence corpus: every indexable file under the configured search roots.
 *
 * Upstream moved file indexing into a utilityProcess. Evidence indexing
 * genuinely needs the full list (it parses inside every file), so it asks
 * that service for its whole listing in one round trip — path, mtime (the
 * evidence cache's version key) and size (the indexer's per-file byte cap),
 * with the user's file-search exclusions applied. Only roots the service has
 * not listed yet fall back to the host walk. Shared by the boot warmup and
 * the search palette so the two can never disagree about what the corpus is.
 */

import { getElectronHost } from './host/index.js';
import { settings } from './settings.js';
import { fileFormat, isPathExcluded, makeFileEntry, type FileEntry } from './file-search.js';
import { getFileIndexClient } from './file-search-client.js';

export async function collectSearchFiles(
  electron: NonNullable<ReturnType<typeof getElectronHost>>,
): Promise<FileEntry[]> {
  const roots = settings.get('fileSearchRoots');
  if (!roots.length) return [];
  // The same exclusions file search honors: an excluded folder must not
  // feed Search Evidence, its warmup, or the per-file budget either.
  const exclusions = settings.get('fileSearchExclusions');

  const byPath = new Map<string, FileEntry>();
  let walkRoots: readonly string[] = roots;
  try {
    const client = await getFileIndexClient();
    if (client) {
      const res = await client.corpus({ roots: [...roots], exclusions: [...exclusions] });
      for (const e of res.entries) {
        const format = fileFormat(e.path);
        if (format !== 'cmir' && format !== 'docx') continue;
        if (byPath.has(e.path)) continue;
        byPath.set(e.path, {
          ...makeFileEntry(e.path, e.relPath, e.mtimeMs),
          ...(typeof e.size === 'number' ? { size: e.size } : {}),
        });
      }
      walkRoots = res.pendingRoots;
    }
  } catch {
    /* index service unavailable — walk every root below */
  }
  if (walkRoots.length === 0) return [...byPath.values()];

  // Roots the service hasn't listed (first scan still running, or no
  // service): walk them on the host. These carry mtime 0 — "no version" —
  // which the evidence cache never stores or serves, so they cost a parse
  // rather than ever serving stale rows.
  const perRoot = await Promise.all(
    walkRoots.flatMap((root) =>
      (['cmir', 'docx'] as const).map((ext) =>
        electron.listFilesRecursive(root, ext).catch(() => []),
      ),
    ),
  );
  for (const list of perRoot) {
    for (const entry of list) {
      const format = fileFormat(entry.path);
      if (format !== 'cmir' && format !== 'docx') continue;
      if (byPath.has(entry.path)) continue;
      if (exclusions.length > 0 && isPathExcluded(entry.path, exclusions)) continue;
      byPath.set(entry.path, makeFileEntry(entry.path, entry.relPath, 0));
    }
  }
  return [...byPath.values()];
}

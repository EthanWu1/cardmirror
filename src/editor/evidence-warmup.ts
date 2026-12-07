/**
 * Background evidence-index warmup.
 *
 * The persistent index (evidence-cache.ts) makes the SECOND launch fast,
 * but the palette still had to index everything the first time it opened.
 * This kicks the parallel indexer off in the background shortly after boot
 * (desktop only), so by the time the user opens Search Evidence the corpus
 * is already parsed and cached — results in well under a second.
 *
 * Deliberately gentle: waits for the app to settle, runs in ONE window per
 * session, and does no UI work (onProgress omitted) — it only populates the
 * persistent cache.
 */

import { getElectronHost } from './host/index.js';
import { collectSearchFiles } from './evidence-corpus.js';
import { indexEvidenceFiles } from './evidence-index.js';
import { getEvidenceIndexClient } from './evidence-search-client.js';
import { runEvidenceServiceSync } from './evidence-service-sync.js';
import { settings } from './settings.js';

let warmupStarted = false;

/** Cross-window Web Lock: the first window to take it runs the warmup and
 *  (when it had files to warm) holds it for its lifetime, so every other
 *  window (one per document in windows mode) skips — they all share the
 *  one IndexedDB cache it fills.
 *  When that window closes the lock frees, and only a window opened after
 *  that warms again (cheaply: cached files are skipped by version). */
const WARMUP_LOCK = 'cardmirror-evidence-warmup';

/** Largest corpus we will warm unprompted. This is now a SANITY ceiling
 *  (a pathological tree, not a real evidence library), not a real cap on
 *  useful libraries: the warmup runs in `cacheOnly` mode, so it parses each
 *  uncached file once, streams the rows to the on-disk cache, and never
 *  holds the corpus in memory. A real ~1,600-file debate library
 *  (which the OLD 600 gate silently skipped entirely, so every session paid
 *  a full cold index — field bug 2026-07-20 "search rarely works") now warms
 *  fully. The persistent cache means this is a once-ever cost per file, not
 *  per launch. */
const WARMUP_MAX_FILES = 20_000;

/** Start the background warmup once. Safe to call unconditionally at boot;
 *  it no-ops on the web edition, after the first call, and in every window
 *  but the one holding WARMUP_LOCK. `delayMs` lets the app finish its first
 *  paint before the indexer competes for the CPU.
 *
 *  Deliberately gentle: a small worker pool (so it never saturates the
 *  machine), `cacheOnly` so it only parses files the persistent cache lacks
 *  and never loads the corpus into this window's memory, and skipped only
 *  for a pathologically huge tree.
 *
 *  On a desktop shell with the evidence index service, none of that runs:
 *  the service owns the index, and the lock holder instead keeps it synced
 *  with the search folders (evidence-service-sync.ts). Every window still
 *  connects to the service, so its saves reach the index first. */
export function startEvidenceWarmup(delayMs = 8_000): void {
  if (warmupStarted) return;
  warmupStarted = true;
  const electron = getElectronHost();
  if (!electron) return; // web edition — no local corpus to warm
  /** Resolves true when there was a corpus to warm. */
  const run = async (): Promise<boolean> => {
    try {
      const service = await getEvidenceIndexClient();
      if (service) return await runEvidenceServiceSync(electron, service);
      const files = await collectSearchFiles(electron);
      if (files.length === 0 || files.length > WARMUP_MAX_FILES) return false;
      await indexEvidenceFiles({
        files,
        host: electron,
        // Two workers keeps the whole-corpus warm from dragging on for
        // minutes while staying gentle (each worker holds one parsed doc).
        concurrency: 2,
        // Persist EVERY uncached file without holding any rows — later
        // palette opens become cache hits.
        cacheOnly: true,
      });
      return true;
    } catch {
      /* best-effort — the palette re-indexes on demand if this fails */
      return false;
    }
  };
  setTimeout(() => {
    // Connect every window (the lock holder below does the syncing), so
    // noteEvidenceFileSaved can tell the service about this window's saves.
    if (settings.get('fileSearchRoots').length > 0) void getEvidenceIndexClient();
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
    if (typeof locks?.request !== 'function') {
      void run(); // no Web Locks: every window warms (correct, just redundant)
      return;
    }
    void locks
      .request(WARMUP_LOCK, { ifAvailable: true }, async (lock) => {
        if (!lock) return; // another window owns this session's warmup
        // Nothing warmed (no folders yet, say, on a first launch): free the
        // lock so a window opened after folders are added warms instead.
        if (!(await run())) return;
        // Hold until this window closes, so windows opened later skip too.
        await new Promise<never>(() => {});
      })
      .catch(() => {});
  }, delayMs);
}

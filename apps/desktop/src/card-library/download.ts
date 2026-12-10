/**
 * openCaselist bulk download, resumable.
 *
 * The renderer resolves the file with the user's own openCaselist session:
 * GET https://api.opencaselist.com/v1/caselists/{caselist}/downloads
 * (Bearer token, see caselist-api.ts `bulkDownloads`) answers
 * [{ name, url }], where `url` is the public object-storage link of the
 * weekly zip (https://<bucket>.<endpoint>/weekly/<caselist>/<name>). This
 * module fetches only that URL: no token, no cookies, nothing else.
 *
 *   - one download at a time (the core queues them);
 *   - resume: the partial file is kept and continued with a Range request
 *     (If-Range on the ETag, so a changed file restarts from zero);
 *   - retry with backoff on network errors and 5xx; 429 / 503 wait for
 *     Retry-After (or a growing pause) before trying again;
 *   - cancel through an AbortSignal; the partial file stays for a resume.
 */

import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export type DownloadErrorKind = 'gone' | 'refused' | 'offline' | 'cancelled' | 'bad-url' | 'too-large';

export class DownloadError extends Error {
  constructor(
    readonly kind: DownloadErrorKind,
    message: string,
  ) {
    super(message);
    this.name = 'DownloadError';
  }
}

/** Bulk zips are a few GB; past this something is wrong. */
export const MAX_BULK_BYTES = 80 * 1024 ** 3;

/** Is this a bulk-zip link we are willing to fetch for `caselist`? Public
 *  https only, a real host name (no IP literal, no localhost), and the
 *  path openCaselist's server builds: /weekly/<caselist>/<name>. */
export function checkBulkUrl(url: string, caselist: string, name: string): URL {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new DownloadError('bad-url', 'openCaselist sent a download link that is not valid.');
  }
  // "localhost." (trailing dot) is the same host as "localhost".
  const host = u.hostname.toLowerCase().replace(/\.+$/, '');
  const ipLike = /^[\d.]+$/.test(host) || host.includes(':') || host.startsWith('[');
  if (
    u.protocol !== 'https:' ||
    u.username ||
    u.password ||
    ipLike ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    !host.includes('.') ||
    !/^[a-z0-9]+$/.test(caselist) ||
    !/^[a-z0-9]+-all-\d{4}-\d{2}-\d{2}\.zip$/i.test(name) ||
    !name.toLowerCase().startsWith(`${caselist}-`) ||
    u.pathname !== `/weekly/${caselist}/${name}` ||
    u.search ||
    u.hash
  ) {
    throw new DownloadError('bad-url', 'openCaselist sent a download link CardMirror does not trust.');
  }
  return u;
}

export interface DownloadProgress {
  got: number;
  total: number;
  /** > 0 while waiting out a rate limit or a retry pause. */
  waitingMs: number;
}

export interface DownloadOptions {
  url: string;
  /** The partial file (created or continued). */
  partPath: string;
  fetch?: FetchLike;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onProgress?: (p: DownloadProgress) => void;
  /** Attempts per download before giving up (network errors, 5xx, 429). */
  maxAttempts?: number;
  /** The ETag seen when the partial file was started, if any. */
  etag?: string;
  onEtag?: (etag: string) => void;
}

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(t);
      resolve();
    };
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

function retryAfterMs(res: Response, attempt: number): number {
  const h = res.headers.get('Retry-After');
  if (h) {
    const s = Number(h);
    if (Number.isFinite(s) && s >= 0) return Math.min(15 * 60_000, s * 1000);
    const d = Date.parse(h);
    if (Number.isFinite(d)) return Math.min(15 * 60_000, Math.max(0, d - Date.now()));
  }
  return Math.min(10 * 60_000, 30_000 * 2 ** attempt);
}

const backoffMs = (attempt: number): number => Math.min(60_000, 2_000 * 2 ** attempt);

/** Download `url` into `partPath`, continuing what is there. Resolves the
 *  total size when the file is complete. Throws DownloadError. */
export async function downloadResumable(opts: DownloadOptions): Promise<number> {
  const fetchImpl = opts.fetch ?? ((u, i) => fetch(u, i));
  const sleep = opts.sleep ?? defaultSleep;
  const maxAttempts = opts.maxAttempts ?? 8;
  let etag = opts.etag;
  let attempt = 0;
  for (;;) {
    if (opts.signal?.aborted) throw new DownloadError('cancelled', 'Download cancelled.');
    let got = 0;
    try {
      got = (await fsp.stat(opts.partPath)).size;
    } catch {
      got = 0;
    }
    const headers: Record<string, string> = { Accept: 'application/zip, application/octet-stream' };
    if (got > 0) {
      headers['Range'] = `bytes=${got}-`;
      if (etag) headers['If-Range'] = etag;
    }
    let res: Response;
    try {
      res = await fetchImpl(opts.url, { headers, credentials: 'omit', cache: 'no-store', redirect: 'error', signal: opts.signal } as RequestInit);
    } catch {
      if (opts.signal?.aborted) throw new DownloadError('cancelled', 'Download cancelled.');
      if (++attempt >= maxAttempts) throw new DownloadError('offline', 'Can’t reach the download. Check your connection and try again.');
      const wait = backoffMs(attempt);
      opts.onProgress?.({ got, total: 0, waitingMs: wait });
      await sleep(wait, opts.signal);
      continue;
    }
    if (res.status === 429 || res.status === 503) {
      void res.body?.cancel().catch(() => {});
      if (++attempt >= maxAttempts) throw new DownloadError('refused', 'The server asked us to slow down. Try again later.');
      const wait = retryAfterMs(res, attempt - 1);
      opts.onProgress?.({ got, total: 0, waitingMs: wait });
      await sleep(wait, opts.signal);
      continue;
    }
    if (res.status === 416 && got > 0) {
      // Asked past the end: the part may already be whole. Check the size.
      const m = /\/(\d+)\s*$/.exec(res.headers.get('Content-Range') ?? '');
      void res.body?.cancel().catch(() => {});
      if (m && Number(m[1]) === got) return got;
      await fsp.rm(opts.partPath, { force: true });
      continue;
    }
    if (res.status === 404 || res.status === 403 || res.status === 410) {
      void res.body?.cancel().catch(() => {});
      throw new DownloadError('gone', 'That bulk file is no longer offered (openCaselist makes a new one each week). Press Update to get the newest.');
    }
    if (res.status >= 500) {
      void res.body?.cancel().catch(() => {});
      if (++attempt >= maxAttempts) throw new DownloadError('offline', 'The download server had a problem. Try again later.');
      const wait = backoffMs(attempt);
      opts.onProgress?.({ got, total: 0, waitingMs: wait });
      await sleep(wait, opts.signal);
      continue;
    }
    if (res.status !== 200 && res.status !== 206) {
      void res.body?.cancel().catch(() => {});
      throw new DownloadError('refused', `The download was refused (${res.status}).`);
    }
    const newTag = res.headers.get('ETag');
    if (newTag && newTag !== etag) {
      etag = newTag;
      opts.onEtag?.(newTag);
    }
    let start = 0;
    let total = 0;
    if (res.status === 206) {
      const m = /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(res.headers.get('Content-Range') ?? '');
      if (!m || Number(m[1]) !== got) {
        // Not the range we asked for: start over.
        void res.body?.cancel().catch(() => {});
        await fsp.rm(opts.partPath, { force: true });
        if (++attempt >= maxAttempts) throw new DownloadError('refused', 'The download server answered oddly. Try again later.');
        continue;
      }
      start = got;
      total = m[3] === '*' ? 0 : Number(m[3]);
    } else {
      start = 0;
      const len = Number(res.headers.get('Content-Length') ?? '0');
      total = Number.isFinite(len) ? len : 0;
    }
    if (total > MAX_BULK_BYTES) {
      void res.body?.cancel().catch(() => {});
      throw new DownloadError('too-large', 'That download is far larger than a bulk file should be.');
    }
    const out = fs.createWriteStream(opts.partPath, start > 0 ? { flags: 'a' } : { flags: 'w' });
    // A write error (full disk, file locked) ends the download with a
    // message; it must never go unheard (an unheard stream error crashes
    // the process).
    let writeErr = null as NodeJS.ErrnoException | null;
    const failed = new Promise<never>((_, reject) => {
      out.on('error', (e: NodeJS.ErrnoException) => {
        writeErr = e;
        reject(e);
      });
    });
    failed.catch(() => {});
    let pos = start;
    let lastReport = 0;
    try {
      if (!res.body) throw new Error('no body');
      const reader = res.body.getReader();
      for (;;) {
        const { value, done } = await Promise.race([reader.read(), failed]);
        if (done) break;
        if (!value) continue;
        pos += value.byteLength;
        if (pos > MAX_BULK_BYTES || (total > 0 && pos > total)) throw new DownloadError('too-large', 'The download is larger than announced.');
        if (!out.write(value)) await Promise.race([new Promise<void>((r) => out.once('drain', () => r())), failed]);
        const now = Date.now();
        if (now - lastReport > 250) {
          lastReport = now;
          opts.onProgress?.({ got: pos, total, waitingMs: 0 });
        }
      }
      await Promise.race([new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve()))), failed]);
    } catch (err) {
      if (!out.destroyed) await new Promise<void>((r) => out.end(() => r()));
      void res.body?.cancel().catch(() => {});
      if (err instanceof DownloadError) throw err;
      if (writeErr) {
        const code = (writeErr as NodeJS.ErrnoException).code;
        throw new DownloadError(
          'refused',
          code === 'ENOSPC' ? 'The disk is full. Free some space, then press Update to continue the download.' : `Could not save the download (${code ?? 'write error'}). Press Update to try again.`,
        );
      }
      if (opts.signal?.aborted) throw new DownloadError('cancelled', 'Download cancelled.');
      // Interrupted mid-stream: keep what arrived and continue from there.
      if (++attempt >= maxAttempts) throw new DownloadError('offline', 'The download kept stopping. Try again later; it will continue where it left off.');
      const wait = backoffMs(attempt);
      opts.onProgress?.({ got: pos, total, waitingMs: wait });
      await sleep(wait, opts.signal);
      continue;
    }
    if (total > 0 && pos !== total) {
      if (++attempt >= maxAttempts) throw new DownloadError('offline', 'The download ended early. Try again; it will continue where it left off.');
      continue;
    }
    opts.onProgress?.({ got: pos, total: total || pos, waitingMs: 0 });
    return pos;
  }
}

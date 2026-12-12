/**
 * openCaselist bulk download, resumable.
 *
 * The renderer resolves the file with the user's own openCaselist session:
 * GET https://api.opencaselist.com/v1/caselists/{caselist}/downloads
 * (Bearer token, see caselist-api.ts `bulkDownloads`) answers
 * [{ name, url }]. The shape of `url` is not documented, so two are taken
 * (checkBulkUrl):
 *   - a bare path, which the renderer turns into openCaselist's signed-in
 *     route GET /v1/download?path=<path>: the token goes with that request
 *     only (Bearer, never a cookie), and a redirect it answers with is
 *     followed once without the token;
 *   - a public https link on an openCaselist host, fetched with no token.
 * Nothing else is ever fetched, and the token is never stored.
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
import * as path from 'node:path';

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export type DownloadErrorKind = 'gone' | 'refused' | 'offline' | 'cancelled' | 'bad-url' | 'too-large' | 'auth' | 'disk';

/** openCaselist's signed-in file route: GET /v1/download?path=<path>. */
export const CASELIST_DOWNLOAD_URL = 'https://api.opencaselist.com/v1/download';
const CASELIST_API_HOST = 'api.opencaselist.com';

/** Is `u` openCaselist's signed-in download route (the only URL the
 *  user's token is ever sent to)? */
export function isCaselistDownloadUrl(u: URL): boolean {
  return u.protocol === 'https:' && u.hostname.toLowerCase() === CASELIST_API_HOST && u.pathname === '/v1/download' && !u.username && !u.password && !u.port;
}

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

/** Hosts bulk zips may come from: openCaselist's own domain and its
 *  subdomains. Any other host is refused by name, so a link pointing at
 *  a new file host shows up in the error instead of being fetched. */
const BULK_HOST_SUFFIXES = ['opencaselist.com'];

/** openCaselist's own Backblaze B2 bucket, "caselist-files" (seen live:
 *  caselist-files.s3.us-east-005.backblazeb2.com). B2 bucket names are
 *  global, so this names that one bucket in any region; other buckets on
 *  backblazeb2.com are anyone's and stay refused. */
const CASELIST_BUCKET_HOST = /^caselist-files\.s3\.[a-z0-9-]+\.backblazeb2\.com$/;

export function bulkHostAllowed(host: string): boolean {
  const h = host.toLowerCase().replace(/\.+$/, '');
  return CASELIST_BUCKET_HOST.test(h) || BULK_HOST_SUFFIXES.some((s) => h === s || h.endsWith(`.${s}`));
}

/** A bulk file's path: plain path characters, no "..", ending in the
 *  file's own name (openCaselist's real folder layout is not pinned). */
function bulkPathOk(p: string, name: string): boolean {
  return /^[A-Za-z0-9_./-]+$/.test(p) && !p.split('/').includes('..') && (p === name || p.endsWith(`/${name}`));
}

/** Is this a bulk-zip link we are willing to fetch for `caselist`? Either
 *  - openCaselist's signed-in route for exactly that file:
 *    https://api.opencaselist.com/v1/download?path=weekly/<caselist>/<name>
 *    (the bulk list may give a bare path, which the renderer turns into
 *    this), or
 *  - a public https link on an openCaselist host (no IP literal, no
 *    localhost) with the path openCaselist builds: /weekly/<caselist>/<name>. */
export function checkBulkUrl(url: string, caselist: string, name: string): URL {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new DownloadError('bad-url', 'openCaselist sent a download link that is not valid.');
  }
  if (isCaselistDownloadUrl(u)) {
    const keys = [...u.searchParams.keys()];
    const p = (u.searchParams.get('path') ?? '').replace(/^\/+/, '');
    if (
      keys.length !== 1 ||
      keys[0] !== 'path' ||
      u.hash ||
      !/^[a-z0-9]+$/.test(caselist) ||
      !/^[a-z0-9]+-all-\d{4}-\d{2}-\d{2}\.zip$/i.test(name) ||
      !name.toLowerCase().startsWith(`${caselist}-`) ||
      !bulkPathOk(p, name)
    ) {
      throw new DownloadError('bad-url', 'openCaselist sent a download link CardMirror does not trust.');
    }
    return u;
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
    !bulkPathOk(u.pathname.replace(/^\/+/, ''), name) ||
    u.search ||
    u.hash
  ) {
    throw new DownloadError('bad-url', 'openCaselist sent a download link CardMirror does not trust.');
  }
  if (!bulkHostAllowed(host)) {
    throw new DownloadError('bad-url', `openCaselist's download link points at ${host}, which CardMirror does not download from yet.`);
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
  /** The user's openCaselist session token. Sent (as a Bearer header) only
   *  to openCaselist's own download route, never to a redirect target. */
  bearer?: string;
  /** Free bytes on the disk holding `partPath` (default: fs.statfs). */
  freeBytes?: (dir: string) => Promise<number>;
  /** The largest file accepted (default MAX_BULK_BYTES). */
  maxBytes?: number;
  /** Accept header (default zip). */
  accept?: string;
  /** Where redirects may go (on top of the public-https check). A
   *  redirect elsewhere is refused. */
  allowRedirect?: (u: URL) => boolean;
  /** A 200 answer that is a web page instead of the file: the page's
   *  text (at most 2 MB) -> a URL to fetch instead, or null to give up
   *  with `htmlMessage`. Without it, the page is saved like any file. */
  onHtml?: (html: string) => string | null;
  htmlMessage?: string;
  /** The message for 401/403/404/410 (default: openCaselist's). */
  goneMessage?: string;
}

const MAX_HTML_BYTES = 2 * 1024 * 1024;

async function readSmallText(res: Response, max: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (!value) continue;
    n += value.byteLength;
    if (n > max) {
      void reader.cancel().catch(() => {});
      break;
    }
    parts.push(value);
  }
  return Buffer.concat(parts).toString('utf8');
}

/** Room kept free on the disk after a download. */
const DISK_MARGIN = 2 * 1024 ** 3;

const realFreeBytes = async (dir: string): Promise<number> => {
  const s = await fsp.statfs(dir);
  return Number(s.bavail) * Number(s.bsize);
};

/** Where a redirect off openCaselist's download route may go: public
 *  https, a real host name. The token is never sent there. */
function checkRedirect(location: string, base: string): string {
  let u: URL;
  try {
    u = new URL(location, base);
  } catch {
    throw new DownloadError('refused', 'The download server answered oddly. Try again later.');
  }
  const host = u.hostname.toLowerCase().replace(/\.+$/, '');
  const ipLike = /^[\d.]+$/.test(host) || host.includes(':') || host.startsWith('[');
  if (u.protocol !== 'https:' || u.username || u.password || u.port || ipLike || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || !host.includes('.')) {
    throw new DownloadError('refused', 'The download server sent CardMirror somewhere it does not download from.');
  }
  return u.toString();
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
  const maxBytes = opts.maxBytes ?? MAX_BULK_BYTES;
  let etag = opts.etag;
  let attempt = 0;
  // openCaselist's route may answer with a redirect to the file's storage;
  // that one hop is followed once per request, without the token.
  let origin = opts.url;
  let redirects = 0;
  let target = origin;
  let viaRedirect = false;
  for (;;) {
    // A retry asks openCaselist again (a storage link it handed out may
    // have expired); only the hop just received is followed directly.
    if (!viaRedirect) {
      target = origin;
      redirects = 0;
    }
    // The sign-in token goes only on a request we chose, never on a hop a
    // server redirected us to (even one back to openCaselist's route).
    const redirectedHop = viaRedirect;
    viaRedirect = false;
    if (opts.signal?.aborted) throw new DownloadError('cancelled', 'Download cancelled.');
    let got = 0;
    try {
      got = (await fsp.stat(opts.partPath)).size;
    } catch {
      got = 0;
    }
    const headers: Record<string, string> = { Accept: opts.accept ?? 'application/zip, application/octet-stream' };
    if (got > 0) {
      headers['Range'] = `bytes=${got}-`;
      if (etag) headers['If-Range'] = etag;
    }
    const toApi = !redirectedHop && isCaselistDownloadUrl(new URL(target));
    if (toApi && opts.bearer) headers['Authorization'] = `Bearer ${opts.bearer}`;
    let res: Response;
    try {
      res = await fetchImpl(target, { headers, credentials: 'omit', cache: 'no-store', redirect: 'manual', signal: opts.signal } as RequestInit);
    } catch {
      if (opts.signal?.aborted) throw new DownloadError('cancelled', 'Download cancelled.');
      if (++attempt >= maxAttempts) throw new DownloadError('offline', 'Can’t reach the download. Check your connection and try again.');
      const wait = backoffMs(attempt);
      opts.onProgress?.({ got, total: 0, waitingMs: wait });
      await sleep(wait, opts.signal);
      continue;
    }
    if (res.status >= 300 && res.status < 400) {
      void res.body?.cancel().catch(() => {});
      const loc = res.headers.get('Location');
      if (!loc || ++redirects > 3) throw new DownloadError('refused', 'The download server answered oddly. Try again later.');
      target = checkRedirect(loc, target);
      if (opts.allowRedirect && !opts.allowRedirect(new URL(target))) {
        throw new DownloadError('refused', 'The download server sent CardMirror somewhere it does not download from.');
      }
      viaRedirect = true;
      continue;
    }
    if (res.status === 401 && toApi) {
      void res.body?.cancel().catch(() => {});
      throw new DownloadError('auth', 'Your openCaselist sign-in expired. Sign in again and press Update.');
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
    if (res.status === 404 || res.status === 403 || res.status === 410 || res.status === 401) {
      void res.body?.cancel().catch(() => {});
      throw new DownloadError('gone', opts.goneMessage ?? 'That bulk file is no longer offered (openCaselist makes a new one each week). Press Update to get the newest.');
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
    if (opts.onHtml && /text\/html/i.test(res.headers.get('Content-Type') ?? '')) {
      // A web page where the file should be (Drive's confirm page, or its
      // "too many downloads" page): never saved as the file.
      const html = await readSmallText(res, MAX_HTML_BYTES).catch(() => '');
      const next = opts.onHtml(html);
      if (!next) throw new DownloadError('refused', opts.htmlMessage ?? 'The server sent a web page instead of the file.');
      if (opts.allowRedirect && !opts.allowRedirect(new URL(next))) {
        throw new DownloadError('refused', 'The download server sent CardMirror somewhere it does not download from.');
      }
      origin = next;
      continue;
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
    if (total > maxBytes) {
      void res.body?.cancel().catch(() => {});
      await fsp.rm(opts.partPath, { force: true }).catch(() => {});
      throw new DownloadError('too-large', 'That download is far larger than a bulk file should be.');
    }
    if (total > 0) {
      let free = Infinity;
      try {
        free = await (opts.freeBytes ?? realFreeBytes)(path.dirname(opts.partPath));
      } catch {
        // Unknown free space: go on; a full disk still stops with a message.
      }
      if (free < total - start + DISK_MARGIN) {
        void res.body?.cancel().catch(() => {});
        const gb = (n: number): string => (n / 1024 ** 3).toFixed(1);
        throw new DownloadError('disk', `Not enough disk space: this file needs ${gb(total - start)} GB more and ${gb(Math.max(0, free))} GB is free.`);
      }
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
        if (pos > maxBytes || (total > 0 && pos > total)) throw new DownloadError('too-large', 'The download is larger than announced.');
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
      if (err instanceof DownloadError) {
        // A file past its announced or sane size is not worth resuming.
        if (err.kind === 'too-large') await fsp.rm(opts.partPath, { force: true }).catch(() => {});
        throw err;
      }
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

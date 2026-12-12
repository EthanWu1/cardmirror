/**
 * Card from URL: fetch ONE web page for the renderer's card dialog.
 *
 * Deliberately narrow:
 *   - http/https only; no credentials in the URL;
 *   - every hop (the first request and each redirect) resolves the host
 *     itself, refuses it if ANY address is non-public (loopback, private,
 *     link-local, CGNAT, documentation, multicast, reserved, and the IPv6
 *     forms that embed one of those), then PINS the connection to the
 *     vetted address so a second DNS answer (rebinding) cannot change the
 *     target. The Host header and TLS SNI keep the real name;
 *   - Node's http/https: no cookie jar, nothing sent but the headers below;
 *   - a plain browser User-Agent with nothing about the user or the app;
 *   - redirects followed by hand, at most MAX_REDIRECTS;
 *   - a TIMEOUT_MS budget for the whole exchange and a MAX_BYTES cap on
 *     the (decompressed) body, read as a stream and abandoned past the cap;
 *   - two modes. 'page' (the default) takes HTML / XHTML, or a PDF (bytes,
 *     for the renderer's pdf.js text extraction; its own MAX_PDF_BYTES cap).
 *     'api' takes JSON or XML from the free scholarly metadata services
 *     (Crossref, OpenAlex, arXiv, NCBI, Semantic Scholar) and sends only
 *     APP_USER_AGENT, which names the app and nothing about the user.
 *     Both modes use the same URL checks, DNS vetting and pinning.
 *
 * The DNS lookup and the transport are injectable, so tests drive it with
 * fakes. main.ts registers the `host:fetch-article` handler (not in Lite).
 */

import { promises as dnsPromises } from 'node:dns';
import * as http from 'node:http';
import * as https from 'node:https';
import { isIP } from 'node:net';
import * as zlib from 'node:zlib';
import type { Readable } from 'node:stream';

export const TIMEOUT_MS = 15_000;
/** Once the answer is known to be a PDF, its (larger) body gets this long in all. */
export const PDF_TIMEOUT_MS = 45_000;
export const MAX_BYTES = 5 * 1024 * 1024;
/** PDFs (papers, reports) run larger than pages. */
export const MAX_PDF_BYTES = 25 * 1024 * 1024;
export const MAX_REDIRECTS = 5;
export const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
/** Sent to the metadata APIs (their polite-use rules ask clients to name themselves). */
export const APP_USER_AGENT = 'CardMirror';

export type FetchMode = 'page' | 'api';

export type FetchArticleResult =
  | { ok: true; kind: 'html'; html: string; finalUrl: string }
  | { ok: true; kind: 'pdf'; bytes: Uint8Array; finalUrl: string }
  | { ok: true; kind: 'json' | 'xml'; text: string; finalUrl: string }
  | { ok: false; error: string; status?: number };

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type LookupFn = (host: string) => Promise<ResolvedAddress[]>;

/** One HTTP response, already decompressed. */
export interface RawResponse {
  status: number;
  statusText: string;
  headers: Record<string, string | undefined>;
  body: AsyncIterable<Uint8Array>;
  cancel(): void;
}

/** Make one request to `url`, connecting ONLY to `pinned`. */
export type TransportFn = (
  url: URL,
  pinned: ResolvedAddress,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<RawResponse>;

// ---------------------------------------------------------------- address ranges

/** Dotted IPv4 → 32-bit number, or null. */
function v4ToInt(ip: string): number | null {
  const p = ip.split('.');
  if (p.length !== 4) return null;
  let n = 0;
  for (const part of p) {
    if (!/^\d{1,3}$/.test(part) || +part > 255) return null;
    n = n * 256 + +part;
  }
  return n;
}

const V4_BLOCKED: Array<[string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
  ['255.255.255.255', 32],
];

function v4Public(ip: string): boolean {
  const n = v4ToInt(ip);
  if (n === null) return false;
  for (const [base, bits] of V4_BLOCKED) {
    const b = v4ToInt(base)!;
    const size = 2 ** (32 - bits);
    if (n >= b && n < b + size) return false;
  }
  return true;
}

/** IPv6 text → eight 16-bit groups, or null. Handles "::" and a dotted IPv4 tail. */
function v6Groups(ip: string): number[] | null {
  let s = ip.toLowerCase();
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  const tail = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (tail) {
    const n = v4ToInt(tail[1]!);
    if (n === null) return null;
    s = `${s.slice(0, -tail[1]!.length)}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const parse = (h: string): number[] | null => {
    if (!h) return [];
    const out: number[] = [];
    for (const g of h.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const head = parse(halves[0]!);
  const rest = halves.length === 2 ? parse(halves[1]!) : [];
  if (!head || !rest) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const fill = 8 - head.length - rest.length;
  if (fill < 1) return null;
  return [...head, ...new Array<number>(fill).fill(0), ...rest];
}

const embeddedV4 = (hi: number, lo: number): string => `${hi >>> 8}.${hi & 0xff}.${lo >>> 8}.${lo & 0xff}`;

function v6Public(ip: string): boolean {
  const g = v6Groups(ip);
  if (!g) return false;
  const zeroTo = (k: number): boolean => g.slice(0, k).every((x) => x === 0);
  if (zeroTo(8)) return false; // ::
  if (zeroTo(7) && g[7] === 1) return false; // ::1
  // ::/96 IPv4-compatible and ::ffff:0:0/96 IPv4-mapped: judge the IPv4.
  if (zeroTo(6)) return v4Public(embeddedV4(g[6]!, g[7]!));
  if (zeroTo(5) && g[5] === 0xffff) return v4Public(embeddedV4(g[6]!, g[7]!));
  // 64:ff9b::/96 NAT64.
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return v4Public(embeddedV4(g[6]!, g[7]!));
  // 64:ff9b:1::/48 local-use NAT64 (RFC 8215): translates to private IPv4s.
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) return false;
  // 2002::/16 6to4: the IPv4 sits in groups 1-2.
  if (g[0] === 0x2002) return v4Public(embeddedV4(g[1]!, g[2]!));
  // 2001::/32 Teredo (tunnels to an embedded IPv4), 2001:db8::/32 documentation.
  if (g[0] === 0x2001 && (g[1] === 0 || g[1] === 0x0db8)) return false;
  // Anything outside 2000::/3 global unicast is not public: this covers
  // unique local, link-local, site-local, multicast and every reserved block.
  return (g[0]! & 0xe000) === 0x2000;
}

/** True only for a globally routable unicast address. */
export function isPublicAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return v4Public(ip);
  if (kind === 6) return v6Public(ip);
  return false;
}

/** Lowercase, brackets off, trailing dots off ("LOCALHOST." → "localhost"). */
export function normalizeHost(host: string): string {
  return host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

// ---------------------------------------------------------------- URL checks

/** Null when the URL's form may be fetched, else why not (addresses are vetted per hop). */
export function checkUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return 'That is not a web address.';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'Only http and https addresses can be fetched.';
  if (u.username || u.password) return 'Addresses with a user name or password are not fetched.';
  const host = normalizeHost(u.hostname);
  if (!host) return 'That is not a web address.';
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return 'Local and private network addresses are not fetched.';
  }
  // A literal address (the URL parser already turned "127.1" / "0x7f.1" into dotted form).
  if (isIP(host) && !isPublicAddress(host)) return 'Local and private network addresses are not fetched.';
  return null;
}

const defaultLookup: LookupFn = async (host) => {
  const all = await dnsPromises.lookup(host, { all: true, verbatim: true });
  return all.map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }));
};

/** Resolve and vet a host; one pinned address, or the reason it is refused. */
async function vetHost(host: string, lookup: LookupFn): Promise<ResolvedAddress | string> {
  const h = normalizeHost(host);
  const kind = isIP(h);
  const addrs: ResolvedAddress[] = kind ? [{ address: h, family: kind === 6 ? 6 : 4 }] : await lookup(h);
  if (addrs.length === 0) return 'The site’s address could not be found.';
  if (addrs.some((a) => !isPublicAddress(a.address))) return 'Local and private network addresses are not fetched.';
  return addrs[0]!;
}

// ---------------------------------------------------------------- transport

/** Node http/https with the connection pinned to the vetted address. */
export const nodeTransport: TransportFn = (url, pinned, init) =>
  new Promise((resolve, reject) => {
    const isHttps = url.protocol === 'https:';
    const host = normalizeHost(url.hostname);
    const pinnedLookup = (
      _hostname: string,
      opts: { all?: boolean },
      cb: (err: NodeJS.ErrnoException | null, address: string | Array<{ address: string; family: number }>, family?: number) => void,
    ): void => {
      if (opts && opts.all) cb(null, [{ address: pinned.address, family: pinned.family }]);
      else cb(null, pinned.address, pinned.family);
    };
    const options: https.RequestOptions = {
      protocol: url.protocol,
      hostname: host,
      port: url.port || (isHttps ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers: { ...init.headers, Host: url.host },
      lookup: pinnedLookup as unknown as https.RequestOptions['lookup'],
      signal: init.signal,
      agent: false,
    };
    if (isHttps && !isIP(host)) options.servername = host;
    const req = (isHttps ? https : http).request(options, (res) => {
      const enc = String(res.headers['content-encoding'] ?? '').toLowerCase();
      let body: Readable = res;
      if (enc === 'gzip' || enc === 'x-gzip') body = res.pipe(zlib.createGunzip());
      else if (enc === 'deflate') body = res.pipe(zlib.createInflate());
      else if (enc === 'br') body = res.pipe(zlib.createBrotliDecompress());
      const headers: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(res.headers)) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
      resolve({
        status: res.statusCode ?? 0,
        statusText: res.statusMessage ?? '',
        headers,
        body: body as AsyncIterable<Uint8Array>,
        cancel: () => {
          res.destroy();
          if (body !== res) body.destroy();
        },
      });
    });
    req.on('error', reject);
    req.end();
  });

// ---------------------------------------------------------------- fetch

function isPdf(contentType: string, url: string): boolean {
  return /application\/(?:x-)?pdf/i.test(contentType) || (/\.pdf(?:$|[?#])/i.test(url) && !/html/i.test(contentType));
}

/** Read at most `max` bytes; null when the body is larger. */
async function readCapped(res: RawResponse, max: number): Promise<Uint8Array | null> {
  const len = Number(res.headers['content-length'] ?? '');
  const encoded = !!res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity';
  if (!encoded && Number.isFinite(len) && len > max) {
    res.cancel();
    return null;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.byteLength;
    if (total > max) {
      res.cancel();
      return null;
    }
    chunks.push(chunk);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** The charset from Content-Type, else a <meta charset>, else UTF-8. */
function decode(bytes: Uint8Array, contentType: string): string {
  let charset = /charset=["']?([\w-]+)/i.exec(contentType)?.[1];
  if (!charset) {
    const head = new TextDecoder('latin1').decode(bytes.subarray(0, 2048));
    charset = /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1];
  }
  try {
    return new TextDecoder(charset ?? 'utf-8').decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

export async function fetchArticle(
  url: unknown,
  opts: { transport?: TransportFn; lookup?: LookupFn; timeoutMs?: number; maxBytes?: number; maxPdfBytes?: number; mode?: FetchMode } = {},
): Promise<FetchArticleResult> {
  if (typeof url !== 'string' || url.length > 4096) return { ok: false, error: 'That is not a web address.' };
  const bad = checkUrl(url.trim());
  if (bad) return { ok: false, error: bad };
  const mode: FetchMode = opts.mode === 'api' ? 'api' : 'page';
  const transport = opts.transport ?? nodeTransport;
  const lookup = opts.lookup ?? defaultLookup;
  const maxBytes = opts.maxBytes ?? MAX_BYTES;
  const maxPdfBytes = opts.maxPdfBytes ?? MAX_PDF_BYTES;
  const controller = new AbortController();
  let timedOut = false;
  const onTimeout = (): void => {
    timedOut = true;
    controller.abort();
  };
  let timer = setTimeout(onTimeout, opts.timeoutMs ?? TIMEOUT_MS);
  const headers: Record<string, string> =
    mode === 'api'
      ? {
          'User-Agent': APP_USER_AGENT,
          Accept: 'application/json, application/atom+xml, application/xml;q=0.9, text/xml;q=0.8',
          'Accept-Encoding': 'gzip, deflate, br',
        }
      : {
          'User-Agent': USER_AGENT,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,application/pdf;q=0.8,*/*;q=0.5',
          'Accept-Language': 'en-US,en;q=0.9',
          'Accept-Encoding': 'gzip, deflate, br',
          // The headers every browser sends when a page is opened from the
          // address bar. Without them some news and .gov sites (and
          // Wikipedia, at times) refuse the request as automated. They say
          // nothing about the user.
          'Sec-Fetch-Dest': 'document',
          'Sec-Fetch-Mode': 'navigate',
          'Sec-Fetch-Site': 'none',
          'Sec-Fetch-User': '?1',
          'Upgrade-Insecure-Requests': '1',
        };
  const race = <T>(p: Promise<T>): Promise<T> =>
    Promise.race([
      p,
      new Promise<T>((_r, rej) => {
        if (controller.signal.aborted) rej(new Error('aborted'));
        controller.signal.addEventListener('abort', () => rej(new Error('aborted')), { once: true });
      }),
    ]);
  try {
    let current = new URL(url.trim());
    for (let hop = 0; ; hop++) {
      const pinned = await race(vetHost(current.hostname, lookup));
      if (typeof pinned === 'string') {
        return { ok: false, error: hop === 0 ? pinned : `The page redirected somewhere that cannot be fetched. ${pinned}` };
      }
      const res = await race(
        transport(current, pinned, { signal: controller.signal, headers: { ...headers } }),
      );
      const location = res.headers['location'];
      if (res.status >= 300 && res.status < 400 && location) {
        res.cancel();
        if (hop >= MAX_REDIRECTS) return { ok: false, error: 'The page redirected too many times.' };
        const next = new URL(location, current).href;
        const why = checkUrl(next);
        if (why) return { ok: false, error: `The page redirected somewhere that cannot be fetched. ${why}` };
        current = new URL(next);
        continue;
      }
      if (res.status < 200 || res.status >= 300) {
        res.cancel();
        return {
          ok: false,
          status: res.status,
          error: `The site answered ${res.status}${res.statusText ? ` ${res.statusText}` : ''}. Paste the article text instead.`,
        };
      }
      const type = res.headers['content-type'] ?? '';
      if (mode === 'api') {
        const kind = /json/i.test(type) ? 'json' : /xml/i.test(type) ? 'xml' : null;
        if (!kind) {
          res.cancel();
          return { ok: false, error: 'The lookup service sent something unexpected.' };
        }
        const bytes = await race(readCapped(res, maxBytes));
        if (!bytes) return { ok: false, error: 'The lookup answer is too large.' };
        return { ok: true, kind, text: decode(bytes, type), finalUrl: current.href };
      }
      if (isPdf(type, current.href)) {
        if (!opts.timeoutMs) {
          clearTimeout(timer);
          timer = setTimeout(onTimeout, PDF_TIMEOUT_MS);
        }
        const bytes = await race(readCapped(res, maxPdfBytes));
        if (!bytes) return { ok: false, error: `The PDF is too large to fetch (over ${Math.round(maxPdfBytes / 1048576)} MB). Open it and paste the text instead.` };
        // A real PDF starts with "%PDF-" (allow a little leading junk, as readers do).
        const head = new TextDecoder('latin1').decode(bytes.subarray(0, 1024));
        if (!head.includes('%PDF-')) return { ok: false, error: 'That address did not send a readable PDF. Paste the text instead.' };
        return { ok: true, kind: 'pdf', bytes, finalUrl: current.href };
      }
      if (type && !/text\/html|application\/xhtml\+xml/i.test(type)) {
        res.cancel();
        return { ok: false, error: 'That address is not a web page. Paste the article text instead.' };
      }
      const bytes = await race(readCapped(res, maxBytes));
      if (!bytes) return { ok: false, error: 'The page is too large to fetch (over 5 MB). Paste the article text instead.' };
      return { ok: true, kind: 'html', html: decode(bytes, type), finalUrl: current.href };
    }
  } catch (err) {
    if (timedOut) return { ok: false, error: 'The site took too long to answer. Paste the article text instead.' };
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Could not reach the site (${msg}). Paste the article text instead.` };
  } finally {
    clearTimeout(timer);
  }
}

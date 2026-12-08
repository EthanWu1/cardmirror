/**
 * Card from URL: fetch ONE web page for the renderer's card dialog.
 *
 * Deliberately narrow:
 *   - http/https only; no credentials in the URL; loopback / private
 *     address literals refused (the renderer should never use this to
 *     reach the local network);
 *   - Node's fetch, which has no cookie jar: no cookies are sent or kept;
 *   - a plain browser User-Agent with nothing about the user or the app;
 *   - redirects followed by hand, at most MAX_REDIRECTS, each hop
 *     re-checked against the same rules;
 *   - a TIMEOUT_MS budget for the whole exchange and a MAX_BYTES cap on
 *     the body (read as a stream, abandoned past the cap);
 *   - HTML (and XHTML) only. A PDF gets a clear "paste the text" answer:
 *     there is no PDF text extractor among the dependencies.
 *
 * Pure apart from the injected fetch, so tests drive it with a fake.
 * main.ts registers the `host:fetch-article` handler (not in Lite).
 */

export const TIMEOUT_MS = 15_000;
export const MAX_BYTES = 5 * 1024 * 1024;
export const MAX_REDIRECTS = 5;
export const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export type FetchArticleResult =
  | { ok: true; html: string; finalUrl: string }
  | { ok: false; error: string; pdf?: boolean };

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** Loopback, link-local and private-range address literals (v4 and v6). */
function isPrivateHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h === '0.0.0.0') return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const [a, b] = [+v4[1]!, +v4[2]!];
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (h.includes(':')) return h === '::1' || h === '::' || /^f[cd]/.test(h) || /^fe[89ab]/.test(h) || h.startsWith('::ffff:');
  return false;
}

/** Null when the URL may be fetched, else the reason it may not. */
export function checkUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return 'That is not a web address.';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'Only http and https addresses can be fetched.';
  if (u.username || u.password) return 'Addresses with a user name or password are not fetched.';
  if (isPrivateHost(u.hostname)) return 'Local and private network addresses are not fetched.';
  return null;
}

function isPdf(contentType: string, url: string): boolean {
  return /application\/(?:x-)?pdf/i.test(contentType) || (/\.pdf(?:$|[?#])/i.test(url) && !/html/i.test(contentType));
}

/** Read at most `max` bytes; null when the body is larger. */
async function readCapped(res: Response, max: number): Promise<Uint8Array | null> {
  const len = Number(res.headers.get('content-length') ?? '');
  if (Number.isFinite(len) && len > max) return null;
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    return buf.byteLength > max ? null : buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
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
  opts: { fetchImpl?: FetchLike; timeoutMs?: number; maxBytes?: number } = {},
): Promise<FetchArticleResult> {
  if (typeof url !== 'string' || url.length > 4096) return { ok: false, error: 'That is not a web address.' };
  const bad = checkUrl(url.trim());
  if (bad) return { ok: false, error: bad };
  const doFetch: FetchLike = opts.fetchImpl ?? ((u, init) => fetch(u, init));
  const maxBytes = opts.maxBytes ?? MAX_BYTES;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? TIMEOUT_MS);
  try {
    let current = new URL(url.trim()).href;
    for (let hop = 0; ; hop++) {
      const res = await doFetch(current, {
        method: 'GET',
        redirect: 'manual',
        credentials: 'omit',
        signal: controller.signal,
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
          'Accept-Language': 'en-US,en;q=0.9',
        },
      });
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        if (hop >= MAX_REDIRECTS) return { ok: false, error: 'The page redirected too many times.' };
        const next = new URL(res.headers.get('location')!, current).href;
        const why = checkUrl(next);
        if (why) return { ok: false, error: `The page redirected somewhere that cannot be fetched. ${why}` };
        await res.body?.cancel().catch(() => {});
        current = next;
        continue;
      }
      if (!res.ok) return { ok: false, error: `The site answered ${res.status}${res.statusText ? ` ${res.statusText}` : ''}. Paste the article text instead.` };
      const type = res.headers.get('content-type') ?? '';
      if (isPdf(type, current)) {
        await res.body?.cancel().catch(() => {});
        return { ok: false, pdf: true, error: 'This is a PDF. Open it, copy the text, and paste it here instead.' };
      }
      if (type && !/text\/html|application\/xhtml\+xml/i.test(type)) {
        await res.body?.cancel().catch(() => {});
        return { ok: false, error: 'That address is not a web page. Paste the article text instead.' };
      }
      const bytes = await readCapped(res, maxBytes);
      if (!bytes) return { ok: false, error: 'The page is too large to fetch (over 5 MB). Paste the article text instead.' };
      return { ok: true, html: decode(bytes, type), finalUrl: current };
    }
  } catch (err) {
    if (controller.signal.aborted) return { ok: false, error: 'The site took too long to answer. Paste the article text instead.' };
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Could not reach the site (${msg}). Paste the article text instead.` };
  } finally {
    clearTimeout(timer);
  }
}

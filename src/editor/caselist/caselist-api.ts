/**
 * openCaselist API client (https://api.opencaselist.com/v1, the Caselist
 * API v1 — source: github.com/ashtarcommunications/caselist, server/v1).
 *
 * What the real API does (read from its OpenAPI doc at /v1/docs and its
 * controllers, 2026-12):
 *   - POST /login {username, password, remember} forwards the Tabroom
 *     email + password to Tabroom, then answers 201 with
 *     {message, token, expires, trusted, userId, admin} and also sets a
 *     `caselist_token` cookie. Every other route accepts the token either
 *     as that cookie or as `Authorization: Bearer <token>`. We use the
 *     header and never send cookies (`credentials: 'omit'`), so nothing
 *     depends on third-party cookie rules and the token lives only where
 *     we put it. Sessions last two weeks server-side.
 *   - CORS echoes the request Origin and allows the Authorization header,
 *     so the same client works in the browser edition and in Electron.
 *   - Rate limits (express-rate-limit, per user): 20 logins/min, 10
 *     downloads/min, 2000 requests per 15 min (slowed after 1500). A hit
 *     limit answers 429 with a message. We stay far below: a prep pull is
 *     four requests, and requests here run one at a time.
 *   - GET /caselists[?archived=true] → rows with `name` (the slug, e.g.
 *     hspolicy25), `display_name`, `year`, `event`, `level`, `archived`.
 *   - GET /caselists/{c}/schools → `name`, `display_name`, `state`.
 *   - GET /caselists/{c}/schools/{s}/teams → `name`, `display_name`,
 *     `debaterN_first/last`.
 *   - GET .../teams/{t}/rounds → `round_id`, `side` (A|N), `tournament`,
 *     `round`, `opponent`, `judge`, `report`, `opensource` (a download
 *     path), `video`, `created_at`, `updated_at`.
 *   - GET .../teams/{t}/cites → `cite_id`, `round_id`, `title`, `cites`
 *     (markdown text) plus the round's side/tournament/round/opponent/judge.
 *   - GET /download?path=<opensource path> → the file (Content-Disposition
 *     is exposed to scripts).
 *   - GET /search?q=<text>[&shard=<caselist>] → full-text (Solr) search of
 *     open-source files; 4 searches a minute per user.
 * Terms of Service: no downloading past the rate limits, no scraping. This
 * client only fetches what the user asks for, one request at a time.
 *
 * Credentials: `login` sends the email and password to openCaselist and
 * nowhere else, and keeps neither. Nothing here logs a request body, a
 * token or a password.
 */

export const CASELIST_API_BASE = 'https://api.opencaselist.com/v1';

export type CaselistErrorKind =
  | 'offline'
  | 'bad-login'
  | 'auth'
  | 'forbidden'
  | 'rate-limit'
  | 'not-found'
  | 'server'
  | 'needs-caselist'
  | 'bad-response';

export class CaselistError extends Error {
  readonly kind: CaselistErrorKind;
  readonly status: number | null;
  constructor(kind: CaselistErrorKind, status: number | null = null) {
    super(caselistMessage(kind));
    this.name = 'CaselistError';
    this.kind = kind;
    this.status = status;
  }
}

/** One calm sentence per failure — what happened and what to do. */
export function caselistMessage(kind: CaselistErrorKind): string {
  switch (kind) {
    case 'offline':
      return 'Can’t reach openCaselist. Check your connection and try again.';
    case 'bad-login':
      return 'That Tabroom email or password didn’t work. Check them and try again.';
    case 'auth':
      return 'Your openCaselist sign-in has expired. Sign in again to continue.';
    case 'forbidden':
      return 'openCaselist didn’t allow that. Your account may not have access to it.';
    case 'rate-limit':
      return 'openCaselist asked us to slow down. Wait a minute, then try again.';
    case 'not-found':
      return 'That isn’t on openCaselist anymore. It may have been renamed or removed.';
    case 'server':
      return 'openCaselist had a problem answering. Try again in a moment.';
    case 'needs-caselist':
      return 'openCaselist needs a caselist to search: pick one.';
    case 'bad-response':
      return 'openCaselist sent something unexpected. Try again in a moment.';
  }
}

/** Map any thrown value to a CaselistError (network failures included). */
export function toCaselistError(err: unknown): CaselistError {
  if (err instanceof CaselistError) return err;
  return new CaselistError('offline');
}

function kindForStatus(status: number): CaselistErrorKind {
  if (status === 401) return 'auth';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not-found';
  if (status === 429) return 'rate-limit';
  return 'server';
}

export interface CaselistLogin {
  token: string;
  /** ms since epoch, or null when the server did not say. */
  expiresAt: number | null;
}

export interface DownloadedFile {
  filename: string;
  bytes: Uint8Array;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface CaselistClientOptions {
  fetch?: FetchLike;
  baseUrl?: string;
  /** The session token, read fresh for every request. */
  token?: () => string | null;
  /** Called when a signed-in request comes back 401 (token expired or
   *  revoked), so the session can forget it. */
  onAuthLost?: () => void;
}

/** A path segment: encoded, and never "." or ".." (which a URL parser
 *  would resolve into another endpoint). */
const enc = (segment: string): string => {
  if (segment === '.' || segment === '..' || /[\u0000-\u001f]/.test(segment)) throw new CaselistError('bad-response');
  return encodeURIComponent(segment);
};

const REQUEST_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
/** Open-source docs are Word files; anything past this is not one. */
const MAX_DOWNLOAD_BYTES = 60 * 1024 * 1024;

/** Last path segment of an openCaselist file path, for a filename. */
export function basenameOfPath(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? 'caselist-file';
}

/** A downloaded file's display name made safe: last path segment only,
 *  no control or reserved characters, no leading dots, at most 120
 *  characters, and an extension that matches the bytes (.docx for a zip,
 *  .cmir otherwise) — the name decides how the app opens the file. */
export function safeDownloadName(name: string, bytes: Uint8Array): string {
  const base = basenameOfPath(name)
    .replace(/[\u0000-\u001f<>:"|?*\\/]+/g, ' ')
    .replace(/^[.\s]+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  const stem = (base.replace(/\.[A-Za-z0-9-]{1,12}$/, '') || 'caselist-file').slice(0, 110).trim();
  const isZip = bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b;
  return `${stem}.${isZip ? 'docx' : 'cmir'}`;
}

/** The filename from a Content-Disposition header, or null. */
export function filenameFromDisposition(header: string | null): string | null {
  if (!header) return null;
  const star = /filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i.exec(header);
  if (star?.[1]) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ''));
    } catch {
      /* fall through to the plain form */
    }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(header);
  return plain?.[1]?.trim() || null;
}

export class CaselistClient {
  private readonly fetchImpl: FetchLike;
  private readonly baseUrl: string;
  private readonly token: () => string | null;
  private readonly onAuthLost: () => void;
  /** Requests run one after another — openCaselist is a volunteer-run
   *  service with per-user limits, and a prep pull needs only a few. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(opts: CaselistClientOptions = {}) {
    this.fetchImpl = opts.fetch ?? ((input, init) => fetch(input, init));
    this.baseUrl = (opts.baseUrl ?? CASELIST_API_BASE).replace(/\/+$/, '');
    this.token = opts.token ?? (() => null);
    this.onAuthLost = opts.onAuthLost ?? (() => {});
  }

  /** The URL a document link points at for an open-source file. */
  downloadUrl(path: string): string {
    return `${this.baseUrl}/download?path=${enc(path)}`;
  }

  private serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async send(path: string, init: RequestInit = {}, signedIn = true, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Response> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (signedIn) {
      const token = this.token();
      if (!token) throw new CaselistError('auth');
      headers['Authorization'] = `Bearer ${token}`;
    }
    if (init.body != null) headers['Content-Type'] = 'application/json';
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        ...init,
        headers,
        credentials: 'omit',
        cache: 'no-store',
        // A hung request would hold the one-at-a-time queue forever.
        ...(typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal
          ? { signal: AbortSignal.timeout(timeoutMs) }
          : {}),
      });
    } catch {
      throw new CaselistError('offline');
    }
    if (!res.ok) {
      const kind = kindForStatus(res.status);
      if (kind === 'auth' && signedIn) this.onAuthLost();
      throw new CaselistError(kind, res.status);
    }
    return res;
  }

  private async json(path: string): Promise<unknown> {
    return this.serial(async () => {
      const res = await this.send(path);
      try {
        return (await res.json()) as unknown;
      } catch {
        throw new CaselistError('bad-response', res.status);
      }
    });
  }

  /** Exchange a Tabroom email + password for a session token. Neither
   *  credential is kept. */
  async login(username: string, password: string): Promise<CaselistLogin> {
    return this.serial(async () => {
      let res: Response;
      try {
        res = await this.send(
          '/login',
          { method: 'POST', body: JSON.stringify({ username: username.trim(), password, remember: true }) },
          false,
        );
      } catch (err) {
        if (err instanceof CaselistError && err.kind === 'auth') throw new CaselistError('bad-login', 401);
        throw err;
      }
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        throw new CaselistError('bad-response', res.status);
      }
      const rec = (body ?? {}) as Record<string, unknown>;
      const token = typeof rec['token'] === 'string' ? rec['token'] : '';
      if (!token) throw new CaselistError('bad-response', res.status);
      const exp = typeof rec['expires'] === 'string' ? Date.parse(rec['expires']) : NaN;
      return { token, expiresAt: Number.isFinite(exp) ? exp : null };
    });
  }

  caselists(): Promise<unknown> {
    return this.json('/caselists?archived=true');
  }

  schools(caselist: string): Promise<unknown> {
    return this.json(`/caselists/${enc(caselist)}/schools`);
  }

  teams(caselist: string, school: string): Promise<unknown> {
    return this.json(`/caselists/${enc(caselist)}/schools/${enc(school)}/teams`);
  }

  rounds(caselist: string, school: string, team: string): Promise<unknown> {
    return this.json(`/caselists/${enc(caselist)}/schools/${enc(school)}/teams/${enc(team)}/rounds`);
  }

  cites(caselist: string, school: string, team: string): Promise<unknown> {
    return this.json(`/caselists/${enc(caselist)}/schools/${enc(school)}/teams/${enc(team)}/cites`);
  }

  /** Full-text search over open-source files (GET /search?q=&shard=).
   *  The live API (OpenAPI at /v1/docs) requires BOTH `q` and `shard` (a
   *  caselist slug such as "hsld25"); without a shard it answers 400 to
   *  every search. It allows 4 searches a minute per user and also answers
   *  400 when `q` holds any of | ~ ^ ; ? ! & % $ * + = (callers strip
   *  them). Rows: {id, shard, content, path} (older answers also carried
   *  `download_path`, `title` and school/team names). A 400 comes back as
   *  'needs-caselist', never the generic server message. */
  async search(q: string, shard: string): Promise<unknown> {
    const slug = shard.trim();
    if (!slug) throw new CaselistError('needs-caselist');
    const params = new URLSearchParams({ q, shard: slug });
    try {
      return await this.json(`/search?${params.toString()}`);
    } catch (err) {
      if (err instanceof CaselistError && err.status === 400) throw new CaselistError('needs-caselist', 400);
      throw err;
    }
  }

  /** A caselist's bulk downloads (GET /caselists/{c}/downloads, signed
   *  in): [{ name, url }], e.g. "hspolicy25-all-2026-11-03.zip" and its
   *  public object-storage link. The card library fetches the newest
   *  "-all-" zip from that link (no token goes with it). */
  bulkDownloads(caselist: string): Promise<unknown> {
    return this.json(`/caselists/${enc(caselist)}/downloads`);
  }

  /** Download one open-source file by its openCaselist path. */
  async download(path: string): Promise<DownloadedFile> {
    return this.serial(async () => {
      const res = await this.send(`/download?path=${enc(path)}`, {}, true, DOWNLOAD_TIMEOUT_MS);
      const declared = Number(res.headers.get('Content-Length') ?? '0');
      if (declared > MAX_DOWNLOAD_BYTES) throw new CaselistError('bad-response', res.status);
      let buf: ArrayBuffer;
      try {
        buf = await res.arrayBuffer();
      } catch {
        throw new CaselistError('offline');
      }
      if (buf.byteLength > MAX_DOWNLOAD_BYTES) throw new CaselistError('bad-response', res.status);
      const bytes = new Uint8Array(buf);
      const named = filenameFromDisposition(res.headers.get('Content-Disposition')) ?? basenameOfPath(path);
      return { filename: safeDownloadName(named, bytes), bytes };
    });
  }
}

/** The open-source path inside a download link this client made, or
 *  null for any other URL. */
export function downloadPathFromHref(href: string, baseUrl: string = CASELIST_API_BASE): string | null {
  let url: URL;
  let base: URL;
  try {
    url = new URL(href);
    base = new URL(baseUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.host !== base.host) return null;
  if (url.pathname.replace(/\/+$/, '') !== `${base.pathname.replace(/\/+$/, '')}/download`) return null;
  const path = url.searchParams.get('path');
  return path && !path.includes('..') ? path : null;
}

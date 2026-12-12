/**
 * openCaselist API client (https://api.opencaselist.com/v1, the Caselist
 * API v1 — source: github.com/ashtarcommunications/caselist, server/v1),
 * cut down to what the card library's bulk download needs: sign in, and
 * list a caselist's bulk downloads.
 *
 * What the real API does:
 *   - POST /login {username, password, remember} forwards the Tabroom
 *     email + password to Tabroom, then answers 201 with
 *     {message, token, expires, ...}. Every other route accepts the token
 *     as `Authorization: Bearer <token>`. We use the header and never send
 *     cookies (`credentials: 'omit'`). Sessions last two weeks server-side.
 *   - GET /caselists/{c}/downloads (signed in) → [{ name, url }], the
 *     caselist's weekly bulk files ("hspolicy25-all-2026-11-03.zip").
 *   - Rate limits (per user): 20 logins/min, 10 downloads/min. A hit limit
 *     answers 429. Requests here run one at a time.
 *
 * Credentials: `login` sends the email and password to openCaselist and
 * nowhere else, and keeps neither. Nothing here logs a request body, a
 * token or a password.
 */

export const CASELIST_API_BASE = 'https://api.opencaselist.com/v1';

export type CaselistErrorKind = 'offline' | 'bad-login' | 'auth' | 'forbidden' | 'rate-limit' | 'not-found' | 'server' | 'bad-response';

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

/** One calm sentence per failure: what happened and what to do. */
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

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface CaselistClientOptions {
  fetch?: FetchLike;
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

export class CaselistClient {
  private readonly fetchImpl: FetchLike;
  private readonly token: () => string | null;
  private readonly onAuthLost: () => void;
  /** Requests run one after another: openCaselist is a volunteer-run
   *  service with per-user limits. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(opts: CaselistClientOptions = {}) {
    this.fetchImpl = opts.fetch ?? ((input, init) => fetch(input, init));
    this.token = opts.token ?? (() => null);
    this.onAuthLost = opts.onAuthLost ?? (() => {});
  }

  private serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** Every request goes to CASELIST_API_BASE (a fixed https origin), so the
   *  token is never sent anywhere else. */
  private async send(path: string, init: RequestInit = {}, signedIn = true): Promise<Response> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (signedIn) {
      const token = this.token();
      if (!token) throw new CaselistError('auth');
      headers['Authorization'] = `Bearer ${token}`;
    }
    if (init.body != null) headers['Content-Type'] = 'application/json';
    let res: Response;
    try {
      res = await this.fetchImpl(`${CASELIST_API_BASE}${path}`, {
        ...init,
        headers,
        credentials: 'omit',
        cache: 'no-store',
        // A hung request would hold the one-at-a-time queue forever.
        ...(typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) } : {}),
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
        res = await this.send('/login', { method: 'POST', body: JSON.stringify({ username: username.trim(), password, remember: true }) }, false);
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

  /** A caselist's bulk downloads (GET /caselists/{c}/downloads, signed
   *  in): [{ name, url }]. */
  bulkDownloads(caselist: string): Promise<unknown> {
    return this.json(`/caselists/${enc(caselist)}/downloads`);
  }
}

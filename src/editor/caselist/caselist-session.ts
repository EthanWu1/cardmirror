/**
 * The openCaselist session for this window.
 *
 * Only the session token is kept, and only in memory: CardMirror has no
 * secure-storage (OS keychain / safeStorage) path yet, and a bearer token
 * in localStorage or a settings file would be readable by anything that
 * reads the profile. So a sign-in lasts until this window closes (or the
 * server expires it, two weeks). The email and password are handed to
 * `CaselistClient.login` and dropped; they are never stored or logged.
 */

import { CaselistClient, CaselistError, type CaselistClientOptions } from './caselist-api.js';

interface SessionState {
  token: string;
  expiresAt: number | null;
}

let state: SessionState | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      /* a listener's failure is its own */
    }
  }
}

function liveToken(): string | null {
  if (!state) return null;
  if (state.expiresAt != null && Date.now() >= state.expiresAt) {
    state = null;
    notify();
    return null;
  }
  return state.token;
}

/** The live session token, or null when signed out or expired. Only for
 *  the card library's download through openCaselist's signed-in route. */
export function caselistToken(): string | null {
  return liveToken();
}

let client: CaselistClient | null = null;
let clientOverride: CaselistClientOptions | null = null;

/** The shared client, reading the token from this session. */
export function caselistClient(): CaselistClient {
  if (!client) {
    client = new CaselistClient({
      ...(clientOverride ?? {}),
      token: liveToken,
      onAuthLost: () => {
        if (!state) return;
        state = null;
        notify();
      },
    });
  }
  return client;
}

export function isCaselistSignedIn(): boolean {
  return liveToken() != null;
}

/** Sign in with a Tabroom email + password. Throws CaselistError. */
export async function caselistSignIn(email: string, password: string): Promise<void> {
  if (!email.trim() || !password) throw new CaselistError('bad-login');
  const login = await caselistClient().login(email, password);
  state = { token: login.token, expiresAt: login.expiresAt };
  notify();
}

export function caselistSignOut(): void {
  if (!state) return;
  state = null;
  notify();
}

export function onCaselistSessionChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Tests only: swap the transport (fetch) and reset the session. */
export function __setCaselistClientForTests(opts: CaselistClientOptions | null): void {
  clientOverride = opts;
  client = null;
  state = null;
  notify();
}

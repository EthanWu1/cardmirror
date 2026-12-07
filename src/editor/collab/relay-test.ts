/**
 * Settings → Collaboration "Test connection": checks the relay the app would
 * actually use (custom URL/token, else the built-in one) in two steps, with
 * no side effects on the relay:
 *
 *   1. GET {base}/health (no auth) — is a CardMirror relay answering here?
 *   2. GET {base}/rooms/<random id>/updates with the token — a valid token
 *      gets 404 (no such room); a bad one gets 401/403.
 *
 * Every outcome maps to one plain sentence the settings row shows.
 */

import { ensureBakedRelay, relayBaseUrl, relayCredentialForTest } from './collab-relay.js';
import { RELAY_CLIENT_ROUTING_HEADER } from '../relay-protocol.js';

export type RelayTestResult =
  | { ok: true; ms: number; message: string }
  | { ok: false; message: string };

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const TIMEOUT_MS = 8000;

async function timedFetch(fetchImpl: Fetch, url: string, init?: RequestInit): Promise<Response> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    return await fetchImpl(url, { ...init, signal: ctl.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function testRelayConnection(fetchImpl: Fetch = (u, i) => fetch(u, i)): Promise<RelayTestResult> {
  await ensureBakedRelay();
  const base = relayBaseUrl();
  if (!base) {
    return { ok: false, message: 'No relay set. Enter a relay URL above, or use a build with one built in.' };
  }
  if (!/^https?:\/\//i.test(base)) {
    return { ok: false, message: 'The relay URL must start with https:// (or http:// on a local network).' };
  }
  const started = Date.now();
  let health: Response;
  try {
    health = await timedFetch(fetchImpl, `${base}/health`);
  } catch (err) {
    const timedOut = (err as Error)?.name === 'AbortError';
    return {
      ok: false,
      message: timedOut
        ? 'No answer within 8 seconds. Check the URL, and that the server is running.'
        : "Couldn't reach the relay. Check the URL and your internet connection.",
    };
  }
  const ms = Date.now() - started;
  if (!health.ok) {
    return {
      ok: false,
      message:
        health.status === 404
          ? 'Something answered, but not a CardMirror relay. The URL usually ends in /relay.'
          : `The relay answered with an error (${health.status}). Check the server's logs.`,
    };
  }

  const { token, routingCode } = relayCredentialForTest();
  if (!token) {
    return {
      ok: false,
      message: 'The relay is reachable, but no relay token is set. Enter the RELAY_TOKEN above, or link your account.',
    };
  }
  let auth: Response;
  try {
    const probeRoom = crypto.randomUUID();
    auth = await timedFetch(fetchImpl, `${base}/rooms/${probeRoom}/updates`, {
      headers: {
        Authorization: `Bearer ${token}`,
        ...(routingCode ? { [RELAY_CLIENT_ROUTING_HEADER]: routingCode } : {}),
      },
    });
  } catch {
    return { ok: false, message: 'The relay is reachable, but the token check failed to get through. Try again.' };
  }
  if (auth.status === 401 || auth.status === 403) {
    return { ok: false, message: 'The relay is reachable, but it refused the token. Check it matches RELAY_TOKEN on the server.' };
  }
  if (auth.status === 404 || auth.ok) {
    return { ok: true, ms, message: `Connected. The relay answered in ${ms} ms and accepted the token.` };
  }
  return { ok: false, message: `The relay is reachable, but the token check returned an error (${auth.status}).` };
}

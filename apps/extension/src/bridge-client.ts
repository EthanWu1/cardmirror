/// <reference path="./chrome.d.ts" />
/**
 * Talking to the CardMirror app on this computer (apps/desktop ext-bridge.ts).
 * Only http://127.0.0.1 on the bridge's ports.
 *
 * Pairing: the app shows a code like "123-456-2"; the last digit names the
 * app's port (its place in BRIDGE_PORTS), so the code goes to that port
 * only, never to whatever else answers on another port. Pairing returns a
 * signing key, kept in extension storage. There is no bearer token:
 *
 *   - before sending anything, the extension asks the port to prove it is
 *     the paired app: POST /hello with a random nonce (no credentials); the
 *     app answers HMAC-SHA256(key, "<nonce>:<port>"), checked with
 *     crypto.subtle.verify;
 *   - every request after that carries a timestamp, a fresh nonce and
 *     HMAC-SHA256(key, method, path, port, timestamp, nonce, SHA-256 of the
 *     body). A copy is refused (replay), as is a changed body or an old one.
 */

import type { Collected, CollectedSelection } from './collect.js';

export const BRIDGE_PORTS = [47821, 47822, 47823, 47824, 47825];
/** The most cards the app accepts in one request (ext-bridge.ts). */
export const CARDS_PER_REQUEST = 50;

export interface Stored {
  proofKey?: string;
  port?: number;
  target?: 'inbox' | 'document';
}

export type BridgeState =
  | { kind: 'paired'; port: number; version: string; libraryPrefix?: string }
  | { kind: 'unpaired'; port: number }
  | { kind: 'offline' };

const base = (port: number): string => `http://127.0.0.1:${port}`;
const enc = new TextEncoder();

function b64urlToBytes(s: string): Uint8Array<ArrayBuffer> {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64url(b: Uint8Array): string {
  let bin = '';
  for (const x of b) bin += String.fromCharCode(x);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const toHex = (b: ArrayBuffer): string => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join('');

function hexToBytes(h: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[0-9a-f]{64}$/.test(h)) return null;
  const out = new Uint8Array(new ArrayBuffer(32));
  for (let i = 0; i < 32; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

const newNonce = (): string => bytesToB64url(crypto.getRandomValues(new Uint8Array(32)));

function hmacKey(proofKey: string, use: 'sign' | 'verify'): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', b64urlToBytes(proofKey), { name: 'HMAC', hash: 'SHA-256' }, false, [use]);
}

/** Whether `proofHex` is HMAC-SHA256(key, "<nonce>:<port>").
 *  crypto.subtle.verify compares in constant time. */
export async function verifyProof(proofKey: string, nonce: string, port: number, proofHex: unknown): Promise<boolean> {
  if (typeof proofHex !== 'string') return false;
  const sig = hexToBytes(proofHex);
  if (!sig) return false;
  try {
    return await crypto.subtle.verify('HMAC', await hmacKey(proofKey, 'verify'), sig, enc.encode(`${nonce}:${port}`));
  } catch {
    return false;
  }
}

/** The signature headers for one request (mirrors ext-bridge.ts signingString). */
export async function signRequest(proofKey: string, method: string, path: string, port: number, body: string, now = Date.now(), nonce = newNonce()): Promise<Record<string, string>> {
  const ts = String(now);
  const bodyHash = toHex(await crypto.subtle.digest('SHA-256', enc.encode(body)));
  const msg = [method.toUpperCase(), path, String(port), ts, nonce, bodyHash].join('\n');
  const sig = toHex(await crypto.subtle.sign('HMAC', await hmacKey(proofKey, 'sign'), enc.encode(msg)));
  return { 'X-CM-Ts': ts, 'X-CM-Nonce': nonce, 'X-CM-Sig': sig };
}

async function call(port: number, path: string, init: { method?: string; key?: string; body?: unknown } = {}): Promise<{ status: number; body: any }> {
  const method = init.method ?? 'GET';
  const bodyText = init.body !== undefined ? JSON.stringify(init.body) : '';
  const headers: Record<string, string> = init.key ? await signRequest(init.key, method, path, port, bodyText) : {};
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 4000);
  try {
    const r = await fetch(`${base(port)}${path}`, {
      method,
      headers,
      body: init.body !== undefined ? bodyText : undefined,
      signal: ctl.signal,
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
    });
    let body: any = null;
    try {
      body = await r.json();
    } catch {
      body = null;
    }
    return { status: r.status, body };
  } finally {
    clearTimeout(timer);
  }
}

export async function loadStored(): Promise<Stored> {
  return (await chrome.storage.local.get(['proofKey', 'port', 'target'])) as Stored;
}

/** Ask a port to prove it is the paired app. Sends only a fresh nonce. */
async function challenge(port: number, proofKey: string | undefined): Promise<'proved' | 'app' | 'none'> {
  const nonce = newNonce();
  const r = await call(port, '/hello', { method: 'POST', body: { nonce } });
  if (r.status !== 200 || r.body?.app !== 'CardMirror') return 'none';
  if (proofKey && (await verifyProof(proofKey, nonce, port, r.body.proof))) return 'proved';
  return 'app';
}

/**
 * Find the paired app: the port that proved itself last, then the others.
 * Only a port that proves itself is sent anything signed; card content
 * never goes to a port that did not.
 */
export async function findBridge(stored: Stored, ports: readonly number[] = BRIDGE_PORTS): Promise<BridgeState> {
  const order = stored.port ? [stored.port, ...ports.filter((p) => p !== stored.port)] : [...ports];
  let firstApp: number | null = null;
  for (const port of order) {
    let res: 'proved' | 'app' | 'none';
    try {
      res = await challenge(port, stored.proofKey);
    } catch {
      continue; // nothing on this port
    }
    if (res === 'none') continue;
    if (res === 'app') {
      if (firstApp === null) firstApp = port;
      continue;
    }
    if (port !== stored.port) await chrome.storage.local.set({ port });
    try {
      // POST, not GET: Chrome leaves the Origin header off an extension's
      // GET requests, and the app refuses any request without one, which
      // showed "not paired" right after a good pairing.
      const r = await call(port, '/status', { method: 'POST', key: stored.proofKey, body: {} });
      if (r.status === 200) {
        const lib = typeof r.body?.libraryPrefix === 'string' && r.body.libraryPrefix ? { libraryPrefix: r.body.libraryPrefix as string } : {};
        return { kind: 'paired', port, version: String(r.body?.version ?? ''), ...lib };
      }
    } catch {
      /* fall through */
    }
    return { kind: 'unpaired', port };
  }
  return firstApp !== null ? { kind: 'unpaired', port: firstApp } : { kind: 'offline' };
}

/** "123-456-2" → the six digits and the port the code names, or null. */
export function parsePairingCode(input: string, ports: readonly number[] = BRIDGE_PORTS): { code: string; port: number } | null {
  const digits = input.replace(/[\s-]+/g, '');
  if (!/^\d{7}$/.test(digits)) return null;
  const port = ports[Number(digits[6])];
  return port ? { code: digits.slice(0, 6), port } : null;
}

export type PairResult = 'ok' | 'bad-code' | 'bad-format' | 'wrong-port' | 'error';

export const PAIR_MESSAGES: Record<PairResult, string> = {
  ok: 'Paired.',
  'bad-code': 'That code is wrong or expired. Get a new one in CardMirror.',
  'bad-format': 'Type the whole code shown in CardMirror, like 123-456-2.',
  'wrong-port': 'CardMirror isn’t on the port in this code; open Settings > Browser extension and use the new code.',
  error: 'Pairing failed.',
};

/** Pair with the app on the code's own port, and nowhere else. */
export async function pair(input: string, ports: readonly number[] = BRIDGE_PORTS): Promise<PairResult> {
  const parsed = parsePairingCode(input, ports);
  if (!parsed) return 'bad-format';
  try {
    const hello = await call(parsed.port, '/hello', { method: 'POST', body: { nonce: newNonce() } });
    if (hello.status !== 200 || hello.body?.app !== 'CardMirror') return 'wrong-port';
  } catch {
    return 'wrong-port';
  }
  try {
    const r = await call(parsed.port, '/pair', { method: 'POST', body: { code: parsed.code } });
    if (r.status === 200 && typeof r.body?.proofKey === 'string' && /^[A-Za-z0-9_-]{43}$/.test(r.body.proofKey)) {
      await chrome.storage.local.set({ proofKey: r.body.proofKey, port: parsed.port });
      return 'ok';
    }
    return r.status === 403 ? 'bad-code' : 'error';
  } catch {
    return 'error';
  }
}

export async function sendCards(
  collected: Collected,
  selections: CollectedSelection[],
  opts: { target: 'inbox' | 'document'; pageNumber: string },
): Promise<{ ok: boolean; message: string }> {
  const stored = await loadStored();
  const st = await findBridge(stored);
  if (st.kind === 'offline') return { ok: false, message: 'CardMirror is not running, or Settings > Browser extension is off.' };
  if (st.kind === 'unpaired') return { ok: false, message: 'Not paired. Open the extension and type the code from CardMirror.' };
  const page = { ...collected.page, pageNumber: (opts.pageNumber || collected.page.pageNumber).slice(0, 20) };
  // The app takes at most CARDS_PER_REQUEST per request: send in pieces, in order.
  let sent = 0;
  let r: { status: number; body: any } = { status: 0, body: null };
  while (sent < selections.length) {
    const piece = selections.slice(sent, sent + CARDS_PER_REQUEST);
    r = await call(st.port, '/cards', { method: 'POST', key: stored.proofKey, body: { target: opts.target, page, cards: piece } });
    if (r.status !== 200) break;
    sent += piece.length;
  }
  if (sent > 0 && sent < selections.length) return { ok: false, message: `Sent ${sent} of ${selections.length} cards; the rest were refused (${r.body?.error ?? r.status}).` };
  if (r.status === 200) return { ok: true, message: `${selections.length === 1 ? 'Card' : `${selections.length} cards`} sent to CardMirror.` };
  if (r.status === 401) return { ok: false, message: r.body?.error === 'stale' ? 'This computer’s clock is off by more than a minute.' : 'Not paired any more. Pair again with a new code.' };
  if (r.status === 413) return { ok: false, message: 'That selection is too large to send.' };
  return { ok: false, message: `CardMirror refused it (${r.body?.detail ?? r.body?.error ?? r.status}).` };
}

export async function duplicateCheck(url: string): Promise<'inbox' | 'document' | ''> {
  const stored = await loadStored();
  const st = await findBridge(stored);
  if (st.kind !== 'paired') return '';
  try {
    const r = await call(st.port, '/duplicate-check', { method: 'POST', key: stored.proofKey, body: { url, doi: '' } });
    return r.status === 200 && r.body?.duplicate ? (r.body.where === 'document' ? 'document' : 'inbox') : '';
  } catch {
    return '';
  }
}

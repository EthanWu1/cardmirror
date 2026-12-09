/// <reference path="./chrome.d.ts" />
/**
 * Talking to the CardMirror app on this computer (apps/desktop ext-bridge.ts).
 * Only http://127.0.0.1 on the bridge's ports.
 *
 * Pairing gives two secrets, kept in extension storage: the bearer token,
 * and a separate proof key. Before the token goes anywhere, the app must
 * prove it is the paired one: the extension sends a random nonce to
 * POST /hello (no credentials), the app answers HMAC-SHA256(proofKey,
 * "<nonce>:<port>"), and the extension checks it with crypto.subtle.verify.
 * Only a port that passed gets the token, and that port is remembered. Any
 * other local program listening on a bridge port sees a nonce and nothing
 * else.
 */

import type { Collected, CollectedSelection } from './collect.js';

export const BRIDGE_PORTS = [47821, 47822, 47823, 47824, 47825];

export interface Stored {
  token?: string;
  proofKey?: string;
  port?: number;
  target?: 'inbox' | 'document';
}

export type BridgeState =
  | { kind: 'paired'; port: number; version: string }
  | { kind: 'unpaired'; port: number }
  | { kind: 'offline' };

const base = (port: number): string => `http://127.0.0.1:${port}`;

async function call(port: number, path: string, init: { method?: string; token?: string; body?: unknown } = {}): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = {};
  if (init.token) headers['Authorization'] = `Bearer ${init.token}`;
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 4000);
  try {
    const r = await fetch(`${base(port)}${path}`, {
      method: init.method ?? 'GET',
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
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
  return (await chrome.storage.local.get(['token', 'proofKey', 'port', 'target'])) as Stored;
}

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

function hexToBytes(h: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[0-9a-f]{64}$/.test(h)) return null;
  const out = new Uint8Array(new ArrayBuffer(32));
  for (let i = 0; i < 32; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Whether `proofHex` is HMAC-SHA256(proofKey, "<nonce>:<port>").
 *  crypto.subtle.verify compares in constant time. */
export async function verifyProof(proofKey: string, nonce: string, port: number, proofHex: unknown): Promise<boolean> {
  if (typeof proofHex !== 'string') return false;
  const sig = hexToBytes(proofHex);
  if (!sig) return false;
  try {
    const key = await crypto.subtle.importKey('raw', b64urlToBytes(proofKey), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    return await crypto.subtle.verify('HMAC', key, sig, new TextEncoder().encode(`${nonce}:${port}`));
  } catch {
    return false;
  }
}

/** Ask a port to prove it is the paired app. Sends only a fresh nonce. */
async function challenge(port: number, proofKey: string | undefined): Promise<'proved' | 'app' | 'none'> {
  const nonce = bytesToB64url(crypto.getRandomValues(new Uint8Array(32)));
  const r = await call(port, '/hello', { method: 'POST', body: { nonce } });
  if (r.status !== 200 || r.body?.app !== 'CardMirror') return 'none';
  if (proofKey && (await verifyProof(proofKey, nonce, port, r.body.proof))) return 'proved';
  return 'app';
}

/**
 * Find the app: the port that proved itself last, then the others. A port
 * gets the token only after it proves itself; one that does not is treated
 * as an unpaired CardMirror at most (pairing then sends only the code).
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
    if (!stored.token) return { kind: 'unpaired', port };
    try {
      const r = await call(port, '/status', { token: stored.token });
      if (r.status === 200) return { kind: 'paired', port, version: String(r.body?.version ?? '') };
    } catch {
      /* fall through */
    }
    return { kind: 'unpaired', port };
  }
  return firstApp !== null ? { kind: 'unpaired', port: firstApp } : { kind: 'offline' };
}

export async function pair(port: number, code: string): Promise<'ok' | 'bad-code' | 'error'> {
  try {
    const r = await call(port, '/pair', { method: 'POST', body: { code } });
    if (r.status === 200 && typeof r.body?.token === 'string' && typeof r.body?.proofKey === 'string') {
      await chrome.storage.local.set({ token: r.body.token, proofKey: r.body.proofKey, port });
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
  const r = await call(st.port, '/cards', {
    method: 'POST',
    token: stored.token,
    body: { target: opts.target, page, cards: selections.slice(0, 50) },
  });
  if (r.status === 200) return { ok: true, message: `${selections.length === 1 ? 'Card' : `${selections.length} cards`} sent to CardMirror.` };
  if (r.status === 401) return { ok: false, message: 'Not paired any more. Pair again with a new code.' };
  if (r.status === 413) return { ok: false, message: 'That selection is too large to send.' };
  return { ok: false, message: `CardMirror refused it (${r.body?.detail ?? r.body?.error ?? r.status}).` };
}

export async function duplicateCheck(url: string): Promise<'inbox' | 'document' | ''> {
  const stored = await loadStored();
  const st = await findBridge(stored);
  if (st.kind !== 'paired') return '';
  try {
    const r = await call(st.port, '/duplicate-check', { method: 'POST', token: stored.token, body: { url, doi: '' } });
    return r.status === 200 && r.body?.duplicate ? (r.body.where === 'document' ? 'document' : 'inbox') : '';
  } catch {
    return '';
  }
}

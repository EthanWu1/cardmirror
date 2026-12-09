/**
 * Talking to the CardMirror app on this computer (apps/desktop ext-bridge.ts).
 * Only http://127.0.0.1 on the bridge's ports; the token from pairing is
 * kept in extension storage and sent as a Bearer token.
 */

import type { Collected, CollectedSelection } from './collect.js';

export const BRIDGE_PORTS = [47821, 47822, 47823, 47824, 47825];

export interface Stored {
  token?: string;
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
  return (await chrome.storage.local.get(['token', 'port', 'target'])) as Stored;
}

/** Find the app: the port that worked last, then the others. */
export async function findBridge(stored: Stored): Promise<BridgeState> {
  const order = stored.port ? [stored.port, ...BRIDGE_PORTS.filter((p) => p !== stored.port)] : BRIDGE_PORTS;
  for (const port of order) {
    try {
      const r = await call(port, '/status', { token: stored.token });
      if (r.body?.app !== 'CardMirror') continue;
      if (port !== stored.port) await chrome.storage.local.set({ port });
      if (r.status === 200) return { kind: 'paired', port, version: String(r.body.version ?? '') };
      return { kind: 'unpaired', port };
    } catch {
      /* nothing on this port */
    }
  }
  return { kind: 'offline' };
}

export async function pair(port: number, code: string): Promise<'ok' | 'bad-code' | 'error'> {
  try {
    const r = await call(port, '/pair', { method: 'POST', body: { code } });
    if (r.status === 200 && typeof r.body?.token === 'string') {
      await chrome.storage.local.set({ token: r.body.token, port });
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

/** Cut to CardMirror extension: the token goes only to a port that proves
 *  it is the paired app (HMAC challenge), never to whatever answers first. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as http from 'node:http';
import { ExtBridge, helloProof, type StoredPairing } from '../../apps/desktop/src/ext-bridge';
import { findBridge, pair, verifyProof, type Stored } from '../../apps/extension/src/bridge-client';

const EXT = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';

// The extension's storage, in memory.
const mem: Record<string, unknown> = {};
(globalThis as any).chrome = {
  storage: {
    local: {
      get: async (keys: string[]) => Object.fromEntries(keys.filter((k) => k in mem).map((k) => [k, mem[k]])),
      set: async (o: Record<string, unknown>) => void Object.assign(mem, o),
      remove: async () => {},
    },
  },
};

// A browser sends the extension's Origin; Node's fetch does not, so add it.
const realFetch = globalThis.fetch;
globalThis.fetch = ((url: string, init: RequestInit = {}) =>
  realFetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), Origin: EXT } })) as typeof fetch;

/** A local impostor that claims to be CardMirror and records every Authorization header it sees. */
function impostor(seen: string[]): http.Server {
  return http.createServer((req, res) => {
    if (req.headers.authorization) seen.push(String(req.headers.authorization));
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ app: 'CardMirror', proof: 'a'.repeat(64), paired: true, version: 'fake' }));
    });
  });
}

const listen = (s: http.Server): Promise<number> =>
  new Promise((r) => s.listen(0, '127.0.0.1', () => r((s.address() as { port: number }).port)));

let stored: StoredPairing | null = null;
const bridge = new ExtBridge({
  version: '9.9.9',
  loadPairing: () => stored,
  savePairing: (p) => {
    stored = p;
  },
  deliver: () => {},
  duplicateCheck: async () => ({ duplicate: false, where: '' }),
  randomCode: () => '654321',
});
const seen: string[] = [];
const fake = impostor(seen);
let realPort = 0;
let fakePort = 0;

beforeAll(async () => {
  fakePort = await listen(fake);
  realPort = (await bridge.start([0]))!;
});
afterAll(async () => {
  await bridge.stop();
  await new Promise<void>((r) => fake.close(() => r()));
  globalThis.fetch = realFetch;
});

describe('challenge before the token', () => {
  it('the proof is an HMAC the extension can verify; a wrong one fails', async () => {
    const key = Buffer.alloc(32, 7).toString('base64url');
    const nonce = 'n'.repeat(43);
    expect(await verifyProof(key, nonce, 47821, helloProof(key, nonce, 47821))).toBe(true);
    expect(await verifyProof(key, nonce, 47822, helloProof(key, nonce, 47821))).toBe(false);
    expect(await verifyProof(key, nonce, 47821, 'a'.repeat(64))).toBe(false);
    expect(await verifyProof(key, nonce, 47821, undefined)).toBe(false);
  });

  it('pairs, then finds the real app past an impostor on an earlier port, and the impostor never sees the token', async () => {
    bridge.newCode();
    expect(await pair(realPort, '654321')).toBe('ok');
    expect(typeof mem['token']).toBe('string');
    expect(typeof mem['proofKey']).toBe('string');
    expect(mem['proofKey']).not.toBe(mem['token']);
    delete mem['port'];

    const st = await findBridge(mem as Stored, [fakePort, realPort]);
    expect(st).toEqual({ kind: 'paired', port: realPort, version: '9.9.9' });
    expect(seen).toEqual([]);
    expect(mem['port']).toBe(realPort);

    // Even with the impostor's port remembered as the last good one.
    mem['port'] = fakePort;
    const again = await findBridge(mem as Stored, [fakePort, realPort]);
    expect(again.kind).toBe('paired');
    expect(seen).toEqual([]);
  });

  it('with only the impostor around, nothing is sent and the extension is not "paired"', async () => {
    mem['port'] = fakePort;
    const st = await findBridge(mem as Stored, [fakePort]);
    expect(st.kind).toBe('unpaired');
    expect(seen).toEqual([]);
  });

  it('the app answers no proof to another extension, or once unpaired', async () => {
    const res = await realFetch(`http://127.0.0.1:${realPort}/hello`, {
      method: 'POST',
      headers: { Origin: 'chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba', 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce: 'n'.repeat(43) }),
    });
    expect((await res.json()).proof).toBe('');
    bridge.revoke();
    const st = await findBridge(mem as Stored, [realPort]);
    expect(st.kind).toBe('unpaired');
  });
});

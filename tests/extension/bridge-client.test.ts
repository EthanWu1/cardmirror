/** Cut to CardMirror extension: pairing goes only to the port the code
 *  names, and nothing signed goes to a port that has not proved it is the
 *  paired app. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as http from 'node:http';
import { ExtBridge, helloProof, requestSignature, type StoredPairing } from '../../apps/desktop/src/ext-bridge';
import { findBridge, pair, parsePairingCode, previewCard, sendCards, signRequest, verifyProof, type Stored } from '../../apps/extension/src/bridge-client';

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

/** A local impostor that claims to be CardMirror and records every request it sees. */
function impostor(seen: { path: string; headers: http.IncomingHttpHeaders; body: string }[]): http.Server {
  return http.createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString('utf8')));
    req.on('end', () => {
      seen.push({ path: req.url ?? '', headers: req.headers, body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ app: 'CardMirror', proof: 'a'.repeat(64), paired: true, version: 'fake', proofKey: 'A'.repeat(43) }));
    });
  });
}

const listen = (s: http.Server): Promise<number> =>
  new Promise((r) => s.listen(0, '127.0.0.1', () => r((s.address() as { port: number }).port)));

let stored: StoredPairing | null = null;
const delivered: unknown[] = [];
const bridge = new ExtBridge({
  version: '9.9.9',
  loadPairing: () => stored,
  savePairing: (p) => {
    stored = p;
  },
  deliver: (p) => delivered.push(p),
  duplicateCheck: async () => ({ duplicate: false, where: '' }),
  preview: async (q) => ({ cite: { text: `Writer 26 [${q.page.title}]`, markFrom: 0, markTo: 9 }, paragraphs: q.text.split('\n'), site: 'News' }),
  randomCode: () => '654321',
});
const seen: { path: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
const fake = impostor(seen);
let realPort = 0;
let fakePort = 0;
let ports: number[] = [];

beforeAll(async () => {
  fakePort = await listen(fake);
  realPort = (await bridge.start([0]))!;
  ports = [fakePort, realPort];
});
afterAll(async () => {
  await bridge.stop();
  await new Promise<void>((r) => fake.close(() => r()));
  globalThis.fetch = realFetch;
});

const signedHeaders = (h: http.IncomingHttpHeaders): boolean => !!(h['x-cm-sig'] || h['authorization']);

describe('crypto agrees on both sides', () => {
  it('the /hello proof verifies; a wrong one or another port fails', async () => {
    const key = Buffer.alloc(32, 7).toString('base64url');
    const nonce = 'n'.repeat(43);
    expect(await verifyProof(key, nonce, 47821, helloProof(key, nonce, 47821))).toBe(true);
    expect(await verifyProof(key, nonce, 47822, helloProof(key, nonce, 47821))).toBe(false);
    expect(await verifyProof(key, nonce, 47821, 'a'.repeat(64))).toBe(false);
    expect(await verifyProof(key, nonce, 47821, undefined)).toBe(false);
  });
  it('the extension signs a request exactly as the app checks it', async () => {
    const key = Buffer.alloc(32, 9).toString('base64url');
    const h = await signRequest(key, 'POST', '/cards', 47821, '{"a":1}', 1_800_000_000_000, 'n'.repeat(43));
    expect(h['X-CM-Sig']).toBe(requestSignature(key, 'POST', '/cards', 47821, '1800000000000', 'n'.repeat(43), '{"a":1}'));
  });
  it('the code names its port', () => {
    expect(parsePairingCode('654-321-1', [10, 20])).toEqual({ code: '654321', port: 20 });
    expect(parsePairingCode('654 321 1', [10, 20])).toEqual({ code: '654321', port: 20 });
    expect(parsePairingCode('654321', [10, 20])).toBeNull();
    expect(parsePairingCode('654-321-7', [10, 20])).toBeNull();
  });
});

describe('pairing and sending', () => {
  it('a code for a port with nothing CardMirror on it says so', async () => {
    const closed = http.createServer();
    const p = await listen(closed);
    await new Promise<void>((r) => closed.close(() => r()));
    expect(await pair('654-321-0', [p])).toBe('wrong-port');
  });

  it('pairs with the real app on its port; the impostor sees nothing; signed sends work', async () => {
    bridge.newCode();
    expect(await pair('654-321-1', ports)).toBe('ok');
    expect(typeof mem['proofKey']).toBe('string');
    expect(mem['port']).toBe(realPort);
    expect(seen).toEqual([]);

    delete mem['port'];
    bridge.setLibraryPrefix('https://login.library.example/login?url=');
    const st = await findBridge(mem as Stored, ports);
    expect(st).toEqual({ kind: 'paired', port: realPort, version: '9.9.9', libraryPrefix: 'https://login.library.example/login?url=' });
    // The impostor got only an unsigned /hello with a nonce.
    expect(seen.every((s) => s.path === '/hello' && !signedHeaders(s.headers))).toBe(true);
    expect(seen.some((s) => s.body.includes(String(mem['proofKey'])))).toBe(false);

    // Even with the impostor's port remembered as the last good one.
    mem['port'] = fakePort;
    expect((await findBridge(mem as Stored, ports)).kind).toBe('paired');
    expect(seen.every((s) => s.path === '/hello' && !signedHeaders(s.headers))).toBe(true);
  });

  it('with only the impostor around, nothing signed is sent', async () => {
    mem['port'] = fakePort;
    expect((await findBridge(mem as Stored, [fakePort])).kind).toBe('unpaired');
    expect(seen.every((s) => s.path === '/hello' && !signedHeaders(s.headers))).toBe(true);
  });

  it('more than 50 selections go in pieces of 50, all of them, in order', async () => {
    delivered.length = 0;
    mem['port'] = realPort; // sendCards tries the remembered port first
    const page = { url: 'https://news.example/a', canonicalUrl: '', title: 'A', meta: [] as [string, string][], jsonLd: [], pageNumber: '', isPdf: false, bylines: ['By A. Writer'], authorBio: [] };
    const sels = Array.from({ length: 120 }, (_, i) => ({ text: `Selection ${i}.`, before: [], after: [] }));
    const r = await sendCards([{ page, cards: sels }], { target: 'inbox' });
    expect(r).toEqual({ ok: true, message: '120 cards sent to CardMirror.', sent: 120 });
    const got = (delivered as { cards: { text: string }[] }[]).flatMap((p) => p.cards.map((c) => c.text));
    expect(delivered.map((p) => (p as { cards: unknown[] }).cards.length)).toEqual([50, 50, 20]);
    expect(got).toEqual(sels.map((s) => s.text));
  });

  it('the preview is a signed POST answered by the paired app only', async () => {
    mem['port'] = realPort;
    const before = seen.length;
    const page = { url: 'https://news.example/a', canonicalUrl: '', title: 'A Story', meta: [] as [string, string][], jsonLd: [], pageNumber: '', isPdf: false, bylines: [], authorBio: [] };
    const r = await previewCard(page, 'One.\nTwo.');
    expect(r).toEqual({ ok: true, cite: { text: 'Writer 26 [A Story]', markFrom: 0, markTo: 9 }, paragraphs: ['One.', 'Two.'], site: 'News' });
    expect(seen.slice(before).every((s) => s.path === '/hello' && !s.body.includes('One.'))).toBe(true);
  });

  it('once the app forgets the pairing, the extension is unpaired', async () => {
    bridge.revoke();
    expect((await findBridge(mem as Stored, [realPort])).kind).toBe('unpaired');
  });
});

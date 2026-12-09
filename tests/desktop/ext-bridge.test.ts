import { describe, expect, it } from 'vitest';
import * as http from 'node:http';
import {
  ExtBridge,
  MAX_BODY_BYTES,
  RateLimiter,
  isExtensionOrigin,
  isLoopbackHost,
  sha256,
  tokenMatches,
  validateCardsPayload,
  validateDuplicateBody,
  validatePairBody,
  type BridgeRequest,
  type CardsPayload,
  type StoredPairing,
} from '../../apps/desktop/src/ext-bridge';

const EXT = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const OTHER_EXT = 'chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba';

function payload(): CardsPayload {
  return {
    target: 'inbox',
    page: {
      url: 'https://news.example/story?utm_source=x',
      canonicalUrl: 'https://news.example/story',
      title: 'Invented Story',
      meta: [['citation_title', 'Invented Story']],
      jsonLd: [],
      pageNumber: '',
      isPdf: false,
    },
    cards: [{ text: 'First paragraph.\nSecond paragraph.', before: ['Before.'], after: [] }],
  };
}

function setup(opts: { stored?: StoredPairing | null; now?: () => number } = {}) {
  let stored = opts.stored ?? null;
  const delivered: CardsPayload[] = [];
  const bridge = new ExtBridge({
    version: '9.9.9',
    loadPairing: () => stored,
    savePairing: (p) => {
      stored = p;
    },
    deliver: (p) => delivered.push(p),
    duplicateCheck: async (q) => ({ duplicate: q.url.includes('seen'), where: q.url.includes('seen') ? 'inbox' : '' }),
    randomCode: () => '123456',
    ...(opts.now ? { now: opts.now } : {}),
  });
  return { bridge, delivered, stored: () => stored };
}

const req = (over: Partial<BridgeRequest> & { json?: unknown } = {}): BridgeRequest => ({
  method: over.method ?? 'POST',
  path: over.path ?? '/pair',
  headers: { origin: EXT, 'content-type': 'application/json', ...(over.headers ?? {}) },
  body: over.body !== undefined ? over.body : JSON.stringify(over.json ?? {}),
});

async function pairOk(bridge: ExtBridge): Promise<string> {
  bridge.newCode();
  const r = await bridge.handle(req({ json: { code: '123456' } }));
  expect(r.status).toBe(200);
  return String(r.body['token']);
}

describe('payload schema', () => {
  it('accepts a well-formed payload', () => {
    const v = validateCardsPayload(payload());
    expect(v.ok).toBe(true);
  });
  it('rejects extra fields at every level', () => {
    expect(validateCardsPayload({ ...payload(), extra: 1 }).ok).toBe(false);
    const p = payload();
    expect(validateCardsPayload({ ...p, page: { ...p.page, cookie: 'x' } }).ok).toBe(false);
    expect(validateCardsPayload({ ...p, cards: [{ ...p.cards[0]!, html: '<b>' }] }).ok).toBe(false);
  });
  it('rejects missing fields, wrong types and bad targets', () => {
    const p = payload();
    const { title: _t, ...noTitle } = p.page;
    expect(validateCardsPayload({ ...p, page: noTitle }).ok).toBe(false);
    expect(validateCardsPayload({ ...p, target: 'disk' }).ok).toBe(false);
    expect(validateCardsPayload({ ...p, page: { ...p.page, isPdf: 'no' } }).ok).toBe(false);
    expect(validateCardsPayload([]).ok).toBe(false);
    expect(validateCardsPayload(null).ok).toBe(false);
  });
  it('rejects non-web URLs', () => {
    const p = payload();
    expect(validateCardsPayload({ ...p, page: { ...p.page, url: 'file:///C:/secret.txt' } }).ok).toBe(false);
    expect(validateCardsPayload({ ...p, page: { ...p.page, url: 'javascript:alert(1)' } }).ok).toBe(false);
    expect(validateCardsPayload({ ...p, page: { ...p.page, canonicalUrl: 'ftp://x.example/' } }).ok).toBe(false);
  });
  it('rejects oversized and empty pieces', () => {
    const p = payload();
    expect(validateCardsPayload({ ...p, cards: [{ text: 'x'.repeat(100_001), before: [], after: [] }] }).ok).toBe(false);
    expect(validateCardsPayload({ ...p, cards: [{ text: '   ', before: [], after: [] }] }).ok).toBe(false);
    expect(validateCardsPayload({ ...p, cards: [] }).ok).toBe(false);
    expect(validateCardsPayload({ ...p, cards: Array.from({ length: 51 }, () => p.cards[0]) }).ok).toBe(false);
    expect(validateCardsPayload({ ...p, cards: [{ text: 'a', before: ['1', '2', '3', '4', '5', '6'], after: [] }] }).ok).toBe(false);
    expect(validateCardsPayload({ ...p, page: { ...p.page, pageNumber: '<script>' } }).ok).toBe(false);
  });
  it('pair and duplicate bodies are strict too', () => {
    expect(validatePairBody({ code: '123456' }).ok).toBe(true);
    expect(validatePairBody({ code: '12345' }).ok).toBe(false);
    expect(validatePairBody({ code: '123456', token: 'x' }).ok).toBe(false);
    expect(validateDuplicateBody({ url: 'https://a.example/', doi: '' }).ok).toBe(true);
    expect(validateDuplicateBody({ url: 'https://a.example/' }).ok).toBe(false);
  });
});

describe('origin, host and token checks', () => {
  it('only extension origins pass', () => {
    expect(isExtensionOrigin(EXT)).toBe(true);
    expect(isExtensionOrigin('extension://abc123')).toBe(true);
    expect(isExtensionOrigin('https://evil.example')).toBe(false);
    expect(isExtensionOrigin('null')).toBe(false);
    expect(isExtensionOrigin(undefined)).toBe(false);
    expect(isExtensionOrigin(`${EXT}.evil.example`)).toBe(false);
  });
  it('host must be loopback on our port', () => {
    expect(isLoopbackHost('127.0.0.1:47821', 47821)).toBe(true);
    expect(isLoopbackHost('localhost:47821', 47821)).toBe(true);
    expect(isLoopbackHost('evil.example:47821', 47821)).toBe(false);
    expect(isLoopbackHost('127.0.0.1:47822', 47821)).toBe(false);
  });
  it('token compare uses the stored hash', () => {
    const hash = sha256('tok').toString('hex');
    expect(tokenMatches('tok', hash)).toBe(true);
    expect(tokenMatches('tok2', hash)).toBe(false);
    expect(tokenMatches('tok', 'not-hex')).toBe(false);
  });
  it('refuses a web page origin before anything else', async () => {
    const { bridge } = setup();
    const r = await bridge.handle(req({ headers: { origin: 'https://evil.example' } }));
    expect(r.status).toBe(403);
  });
});

describe('pairing flow', () => {
  it('pairs once with the code, then the token works', async () => {
    const { bridge, delivered, stored } = setup();
    const token = await pairOk(bridge);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(stored()?.tokenHash).toBe(sha256(token).toString('hex'));
    expect(JSON.stringify(stored())).not.toContain(token);
    // The code is single use.
    const again = await bridge.handle(req({ json: { code: '123456' } }));
    expect(again.status).toBe(403);
    const auth = { authorization: `Bearer ${token}` };
    const st = await bridge.handle(req({ method: 'GET', path: '/status', headers: auth, body: '' }));
    expect(st.status).toBe(200);
    expect(st.body['version']).toBe('9.9.9');
    const cards = await bridge.handle(req({ path: '/cards', headers: auth, json: payload() }));
    expect(cards.status).toBe(200);
    expect(delivered).toHaveLength(1);
  });
  it('without a code, or with a wrong one, pairing fails; five wrong tries burn the code', async () => {
    const { bridge } = setup();
    expect((await bridge.handle(req({ json: { code: '123456' } }))).status).toBe(403);
    bridge.newCode();
    for (let i = 0; i < 5; i++) expect((await bridge.handle(req({ json: { code: '000000' } }))).status).toBe(403);
    expect((await bridge.handle(req({ json: { code: '123456' } }))).body['error']).toBe('no-code');
  });
  it('codes expire', async () => {
    let t = 1_000_000;
    const { bridge } = setup({ now: () => t });
    bridge.newCode();
    t += 11 * 60 * 1000;
    expect((await bridge.handle(req({ json: { code: '123456' } }))).body['error']).toBe('no-code');
  });
  it('a missing or wrong token, or another extension, gets 401', async () => {
    const { bridge, delivered } = setup();
    const token = await pairOk(bridge);
    expect((await bridge.handle(req({ path: '/cards', json: payload() }))).status).toBe(401);
    expect((await bridge.handle(req({ path: '/cards', headers: { authorization: `Bearer ${'A'.repeat(43)}` }, json: payload() }))).status).toBe(401);
    expect((await bridge.handle(req({ path: '/cards', headers: { origin: OTHER_EXT, authorization: `Bearer ${token}` }, json: payload() }))).status).toBe(401);
    expect(delivered).toHaveLength(0);
  });
  it('revoke stops the token at once', async () => {
    const { bridge } = setup();
    const token = await pairOk(bridge);
    bridge.revoke();
    const r = await bridge.handle(req({ method: 'GET', path: '/status', headers: { authorization: `Bearer ${token}` }, body: '' }));
    expect(r.status).toBe(401);
  });
});

describe('request shape', () => {
  it('JSON only, size capped, unknown routes 404', async () => {
    const { bridge } = setup();
    const token = await pairOk(bridge);
    const auth = { authorization: `Bearer ${token}` };
    expect((await bridge.handle(req({ path: '/cards', headers: { ...auth, 'content-type': 'text/plain' }, json: payload() }))).status).toBe(415);
    expect((await bridge.handle(req({ path: '/cards', headers: auth, body: '{not json' }))).status).toBe(400);
    expect((await bridge.handle(req({ path: '/cards', headers: auth, body: null }))).status).toBe(413);
    expect((await bridge.handle(req({ method: 'GET', path: '/files', headers: auth, body: '' }))).status).toBe(404);
    const bad = await bridge.handle(req({ path: '/cards', headers: auth, json: { ...payload(), extra: true } }));
    expect(bad.status).toBe(400);
  });
  it('duplicate check answers from the app', async () => {
    const { bridge } = setup();
    const token = await pairOk(bridge);
    const auth = { authorization: `Bearer ${token}` };
    const yes = await bridge.handle(req({ path: '/duplicate-check', headers: auth, json: { url: 'https://seen.example/a', doi: '' } }));
    expect(yes.body).toEqual({ duplicate: true, where: 'inbox' });
    const no = await bridge.handle(req({ path: '/duplicate-check', headers: auth, json: { url: 'https://new.example/a', doi: '' } }));
    expect(no.body['duplicate']).toBe(false);
  });
});

describe('rate limit', () => {
  it('the window refuses past the limit and refills after a minute', () => {
    let t = 0;
    const rl = new RateLimiter(3, () => t);
    expect([rl.take(), rl.take(), rl.take(), rl.take()]).toEqual([true, true, true, false]);
    t = 60_001;
    expect(rl.take()).toBe(true);
  });
  it('the bridge limits /pair attempts', async () => {
    const { bridge } = setup();
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) {
      bridge.newCode();
      codes.push((await bridge.handle(req({ json: { code: '000000' } }))).status);
    }
    expect(codes.slice(0, 10).every((s) => s === 403)).toBe(true);
    expect(codes.slice(10)).toEqual([429, 429]);
  });
});

describe('the server', () => {
  function call(port: number, opts: { method?: string; path?: string; headers?: Record<string, string>; body?: string }): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
    return new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, method: opts.method ?? 'GET', path: opts.path ?? '/status', headers: opts.headers ?? {} }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers }));
      });
      r.on('error', reject);
      if (opts.body) r.write(opts.body);
      r.end();
    });
  }

  it('listens on loopback, checks Host, echoes only the extension origin, caps bodies', async () => {
    const { bridge } = setup();
    const port = await bridge.start([0]);
    expect(port).toBeGreaterThan(0);
    try {
      const host = `127.0.0.1:${port}`;
      const unpaired = await call(port!, { headers: { origin: EXT, host } });
      expect(unpaired.status).toBe(401);
      expect(unpaired.headers['access-control-allow-origin']).toBe(EXT);
      const web = await call(port!, { headers: { origin: 'https://evil.example', host } });
      expect(web.status).toBe(403);
      expect(web.headers['access-control-allow-origin']).toBeUndefined();
      const rebind = await call(port!, { headers: { origin: EXT, host: 'evil.example' } });
      expect(rebind.status).toBe(403);
      const big = await call(port!, {
        method: 'POST',
        path: '/cards',
        headers: { origin: EXT, host, 'content-type': 'application/json' },
        body: 'x'.repeat(MAX_BODY_BYTES + 10),
      }).catch(() => ({ status: 413, body: '', headers: {} }));
      expect(big.status).toBe(413);
      expect(bridge.status().running).toBe(true);
    } finally {
      await bridge.stop();
    }
    expect(bridge.status().running).toBe(false);
  });
  it('falls back to the next port when the first is taken', async () => {
    const blocker = http.createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', () => r()));
    const taken = (blocker.address() as { port: number }).port;
    const { bridge } = setup();
    try {
      const port = await bridge.start([taken, 0]);
      expect(port).not.toBe(taken);
      expect(port).toBeGreaterThan(0);
    } finally {
      await bridge.stop();
      await new Promise<void>((r) => blocker.close(() => r()));
    }
  });
});

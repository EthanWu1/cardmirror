import { describe, expect, it } from 'vitest';
import * as http from 'node:http';
import {
  ExtBridge,
  MAX_BODY_BYTES,
  RateLimiter,
  hexEqual,
  isExtensionOrigin,
  isLoopbackHost,
  pairingCodeDisplay,
  queueWithCaps,
  requestSignature,
  validateCardsPayload,
  validateDuplicateBody,
  validatePairBody,
  validatePreviewBody,
  RAW_META_CAPS,
  type BridgeDeps,
  type BridgeRequest,
  type CardsPayload,
  type StoredPairing,
} from '../../apps/desktop/src/ext-bridge';

const EXT = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const OTHER_EXT = 'chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba';
const T0 = 1_800_000_000_000;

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

function setup(opts: { stored?: StoredPairing | null; now?: () => number; preview?: BridgeDeps['preview'] } = {}) {
  let stored = opts.stored ?? null;
  const delivered: CardsPayload[] = [];
  const bridge = new ExtBridge({
    ...(opts.preview ? { preview: opts.preview } : {}),
    version: '9.9.9',
    loadPairing: () => stored,
    savePairing: (p) => {
      stored = p;
    },
    deliver: (p) => delivered.push(p),
    duplicateCheck: async (q) => ({ duplicate: q.url.includes('seen'), where: q.url.includes('seen') ? 'inbox' : '' }),
    randomCode: () => '123456',
    now: opts.now ?? (() => T0),
  });
  return { bridge, delivered, stored: () => stored };
}

const req = (over: Partial<BridgeRequest> & { json?: unknown } = {}): BridgeRequest => ({
  method: over.method ?? 'POST',
  path: over.path ?? '/pair',
  headers: { origin: EXT, 'content-type': 'application/json', ...(over.headers ?? {}) },
  body: over.body !== undefined ? over.body : JSON.stringify(over.json ?? {}),
});

let nonceN = 0;
/** A request signed the way the extension signs it (port 0: not listening). */
function signed(key: string, method: string, path: string, json?: unknown, o: { ts?: number; nonce?: string; origin?: string; body?: string } = {}): BridgeRequest {
  const body = o.body ?? (json === undefined ? '' : JSON.stringify(json));
  const ts = String(o.ts ?? T0);
  const nonce = o.nonce ?? `nonce-${String(++nonceN).padStart(20, '0')}`;
  return {
    method,
    path,
    headers: {
      origin: o.origin ?? EXT,
      'content-type': 'application/json',
      'x-cm-ts': ts,
      'x-cm-nonce': nonce,
      'x-cm-sig': requestSignature(key, method, path, 0, ts, nonce, json === undefined ? '' : JSON.stringify(json)),
    },
    body,
  };
}

async function pairOk(bridge: ExtBridge): Promise<string> {
  bridge.newCode();
  const r = await bridge.handle(req({ json: { code: '123456' } }));
  expect(r.status).toBe(200);
  expect(r.body['token']).toBeUndefined();
  return String(r.body['proofKey']);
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

describe('origin and host checks', () => {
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
  it('hex digests compare only when both are well formed', () => {
    expect(hexEqual('a'.repeat(64), 'a'.repeat(64))).toBe(true);
    expect(hexEqual('a'.repeat(64), 'b'.repeat(64))).toBe(false);
    expect(hexEqual('a'.repeat(63), 'a'.repeat(63))).toBe(false);
  });
  it('refuses a web page origin before anything else', async () => {
    const { bridge } = setup();
    const r = await bridge.handle(req({ headers: { origin: 'https://evil.example' } }));
    expect(r.status).toBe(403);
  });
  it('the pairing code names the port', () => {
    expect(pairingCodeDisplay('123456', 2)).toBe('123-456-2');
  });
});

describe('pairing and signed requests', () => {
  it('pairs once with the code; signed requests then work', async () => {
    const { bridge, delivered, stored } = setup();
    const key = await pairOk(bridge);
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(stored()?.proofKey).toBe(key);
    // The code is single use.
    expect((await bridge.handle(req({ json: { code: '123456' } }))).status).toBe(403);
    const st = await bridge.handle(signed(key, 'POST', '/status', {}));
    expect(st.status).toBe(200);
    expect(st.body['version']).toBe('9.9.9');
    const cards = await bridge.handle(signed(key, 'POST', '/cards', payload()));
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
    let t = T0;
    const { bridge } = setup({ now: () => t });
    bridge.newCode();
    t += 11 * 60 * 1000;
    expect((await bridge.handle(req({ json: { code: '123456' } }))).body['error']).toBe('no-code');
  });
  it('a replayed request is rejected', async () => {
    const { bridge, delivered } = setup();
    const key = await pairOk(bridge);
    const r = signed(key, 'POST', '/cards', payload());
    expect((await bridge.handle(r)).status).toBe(200);
    const again = await bridge.handle(r);
    expect(again.status).toBe(401);
    expect(again.body['error']).toBe('replayed');
    expect(delivered).toHaveLength(1);
  });
  it('a tampered body is rejected', async () => {
    const { bridge, delivered } = setup();
    const key = await pairOk(bridge);
    const evil = { ...payload(), target: 'document' as const };
    const r = signed(key, 'POST', '/cards', payload(), { body: JSON.stringify(evil) });
    const res = await bridge.handle(r);
    expect(res.status).toBe(401);
    expect(res.body['error']).toBe('bad-signature');
    expect(delivered).toHaveLength(0);
  });
  it('a stale or future timestamp is rejected', async () => {
    const { bridge } = setup();
    const key = await pairOk(bridge);
    expect((await bridge.handle(signed(key, 'POST', '/status', {}, { ts: T0 - 61_000 }))).body['error']).toBe('stale');
    expect((await bridge.handle(signed(key, 'POST', '/status', {}, { ts: T0 + 61_000 }))).body['error']).toBe('stale');
    expect((await bridge.handle(signed(key, 'POST', '/status', {}, { ts: T0 - 59_000 }))).status).toBe(200);
  });
  it('another path, a wrong key, no signature, or another extension: 401', async () => {
    const { bridge, delivered } = setup();
    const key = await pairOk(bridge);
    const forStatus = signed(key, 'POST', '/status', {});
    expect((await bridge.handle({ ...forStatus, method: 'POST', path: '/duplicate-check', body: '{}' })).status).toBe(401);
    expect((await bridge.handle(signed(Buffer.alloc(32, 1).toString('base64url'), 'POST', '/cards', payload()))).status).toBe(401);
    expect((await bridge.handle(req({ path: '/cards', json: payload() }))).body['error']).toBe('unsigned');
    expect((await bridge.handle(signed(key, 'POST', '/cards', payload(), { origin: OTHER_EXT }))).status).toBe(401);
    expect(delivered).toHaveLength(0);
  });
  it('revoke stops the key at once', async () => {
    const { bridge } = setup();
    const key = await pairOk(bridge);
    bridge.revoke();
    expect((await bridge.handle(signed(key, 'POST', '/status', {}))).status).toBe(401);
  });
});

describe('request shape', () => {
  it('JSON only, size capped, unknown routes 404', async () => {
    const { bridge } = setup();
    const key = await pairOk(bridge);
    const s = signed(key, 'POST', '/cards', payload());
    expect((await bridge.handle({ ...s, headers: { ...s.headers, 'content-type': 'text/plain' } })).status).toBe(415);
    expect((await bridge.handle({ ...s, body: '{not json' })).status).toBe(400);
    expect((await bridge.handle({ ...s, body: null })).status).toBe(413);
    expect((await bridge.handle(signed(key, 'GET', '/files'))).status).toBe(404);
    expect((await bridge.handle(signed(key, 'POST', '/cards', { ...payload(), extra: true }))).status).toBe(400);
  });
  it('duplicate check answers from the app', async () => {
    const { bridge } = setup();
    const key = await pairOk(bridge);
    const yes = await bridge.handle(signed(key, 'POST', '/duplicate-check', { url: 'https://seen.example/a', doi: '' }));
    expect(yes.body).toEqual({ duplicate: true, where: 'inbox' });
    const no = await bridge.handle(signed(key, 'POST', '/duplicate-check', { url: 'https://new.example/a', doi: '' }));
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
    const { bridge } = setup({ now: Date.now });
    const port = await bridge.start([0]);
    expect(port).toBeGreaterThan(0);
    try {
      const host = `127.0.0.1:${port}`;
      const unpaired = await call(port!, { method: 'POST', headers: { origin: EXT, host, 'content-type': 'application/json' }, body: '{}' });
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
  it('status is POST only: Chrome drops Origin from an extension GET, so GET would always read as unpaired', async () => {
    const { bridge } = setup({ now: Date.now });
    const port = (await bridge.start([0]))!;
    try {
      const host = `127.0.0.1:${port}`;
      expect((await call(port, { headers: { origin: EXT, host } })).status).toBe(404);
      const post = await call(port, { method: 'POST', headers: { origin: EXT, host, 'content-type': 'application/json' }, body: '{}' });
      expect(post.status).toBe(401);
      expect(JSON.parse(post.body).app).toBe('CardMirror');
    } finally {
      await bridge.stop();
    }
  });
  it('a streamed body past 2 MB is answered 413 and cut off without waiting for the end', async () => {
    const { bridge } = setup({ now: Date.now });
    const port = (await bridge.start([0]))!;
    try {
      const status = await new Promise<number>((resolve, reject) => {
        const r = http.request(
          { host: '127.0.0.1', port, method: 'POST', path: '/cards', headers: { origin: EXT, host: `127.0.0.1:${port}`, 'content-type': 'application/json' } },
          (res) => resolve(res.statusCode ?? 0),
        );
        r.on('error', () => resolve(-1));
        const chunk = 'x'.repeat(256 * 1024);
        for (let i = 0; i < 9; i++) r.write(chunk); // 2.25 MB, and never end()
        setTimeout(() => reject(new Error('the server waited for the end of the body')), 3000);
      });
      expect([413, -1]).toContain(status);
    } finally {
      await bridge.stop();
    }
  });

  it('two starts at once bind one port; start then stop ends stopped', async () => {
    const { bridge } = setup();
    const [a, b] = await Promise.all([bridge.start([0]), bridge.start([0])]);
    expect(a).toBe(b);
    expect(bridge.status().running).toBe(true);
    const p1 = bridge.start([0]);
    const p2 = bridge.stop();
    await Promise.all([p1, p2]);
    expect(bridge.status().running).toBe(false);
    // And the port is really free again.
    const probe = http.createServer();
    await new Promise<void>((r, j) => {
      probe.once('error', j);
      probe.listen(a!, '127.0.0.1', () => r());
    });
    await new Promise<void>((r) => probe.close(() => r()));
  });

  it('the waiting queue keeps within a count and a byte cap, newest kept', () => {
    const q: CardsPayload[] = [];
    const big = (n: number): CardsPayload => ({ ...payload(), cards: [{ text: 'x'.repeat(n), before: [], after: [] }] });
    for (let i = 0; i < 5; i++) queueWithCaps(q, payload(), 3, 1_000_000);
    expect(q).toHaveLength(3);
    queueWithCaps(q, big(5000), 10, 5_500);
    expect(q).toHaveLength(1);
    expect(q[0]!.cards[0]!.text).toHaveLength(5000);
  });

  it('falls back to the next port when the first is taken, and the code names it', async () => {
    const blocker = http.createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', () => r()));
    const taken = (blocker.address() as { port: number }).port;
    const { bridge } = setup();
    try {
      const port = await bridge.start([taken, 0]);
      expect(port).not.toBe(taken);
      expect(port).toBeGreaterThan(0);
      bridge.newCode();
      expect(bridge.status().codeDisplay).toBe('123-456-1');
    } finally {
      await bridge.stop();
      await new Promise<void>((r) => blocker.close(() => r()));
    }
  });
});

describe('v2 payload: raw metadata, tag, edited cite, heading', () => {
  const full = (): CardsPayload => {
    const p = payload();
    p.page.meta.push(
      ['citation_author_institution', 'Lantern Institute'],
      ['citation_author', 'Quill, Mara'],
      ['twitter:label1', 'Written by'],
      ['cm:byline', 'By Mara Quill'],
      ['cm:bio', 'Mara Quill is a fellow at the Lantern Institute.'],
    );
    p.cards[0]!.tag = 'Storage fails';
    p.cards[0]!.cite = { text: 'Quill 25 [cite]', markFrom: 0, markTo: 8 };
    p.heading = 'Storage answers';
    return p;
  };
  it('accepts the new fields and keeps repeated meta in order, bylines and bios as cm: pairs', () => {
    const v = validateCardsPayload(full());
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(v.value.page.meta.map(([n]) => n)).toEqual(['citation_title', 'citation_author_institution', 'citation_author', 'twitter:label1', 'cm:byline', 'cm:bio']);
    expect(v.value.cards[0]!.cite).toEqual({ text: 'Quill 25 [cite]', markFrom: 0, markTo: 8 });
    expect(v.value.heading).toBe('Storage answers');
  });
  it('the new fields stay optional (an older extension still works)', () => {
    expect(validateCardsPayload(payload()).ok).toBe(true);
  });
  it('rejects over-cap and malformed raw metadata', () => {
    const many = full();
    for (let i = 0; i < RAW_META_CAPS.bylines; i++) many.page.meta.push(['cm:byline', `By ${i}`]);
    expect(validateCardsPayload(many)).toMatchObject({ ok: false, error: 'page.meta: too many cm:byline' });
    const longByline = full();
    longByline.page.meta.push(['cm:byline', 'x'.repeat(RAW_META_CAPS.bylineLen + 1)]);
    expect(validateCardsPayload(longByline).ok).toBe(false);
    const upper = full();
    upper.page.meta.push([' CM:Byline', 'x'.repeat(RAW_META_CAPS.bylineLen + 1)]);
    expect(validateCardsPayload(upper).ok).toBe(false);
    const long = full();
    long.page.meta.push(['cm:bio', 'x'.repeat(RAW_META_CAPS.authorBioLen + 1)]);
    expect(validateCardsPayload(long).ok).toBe(false);
    const wrong = full() as unknown as { page: { meta: unknown[] } };
    wrong.page.meta.push(['cm:byline', 42]);
    expect(validateCardsPayload(wrong).ok).toBe(false);
    const field = full() as unknown as { page: Record<string, unknown> };
    field.page['bylines'] = ['By Mara Quill'];
    expect(validateCardsPayload(field).ok).toBe(false);
    const extra = full() as unknown as { page: Record<string, unknown> };
    extra.page['cookies'] = 'x';
    expect(validateCardsPayload(extra).ok).toBe(false);
  });
  it('rejects a bad cite mark, a long tag, a multi-line heading, unknown card fields', () => {
    const badMark = full();
    badMark.cards[0]!.cite = { text: 'Quill', markFrom: 2, markTo: 9 };
    expect(validateCardsPayload(badMark).ok).toBe(false);
    const neg = full();
    neg.cards[0]!.cite = { text: 'Quill', markFrom: -1, markTo: 2 };
    expect(validateCardsPayload(neg).ok).toBe(false);
    const frac = full();
    frac.cards[0]!.cite = { text: 'Quill', markFrom: 0.5, markTo: 2 };
    expect(validateCardsPayload(frac).ok).toBe(false);
    const tag = full();
    tag.cards[0]!.tag = 'x'.repeat(2001);
    expect(validateCardsPayload(tag).ok).toBe(false);
    const head = full();
    head.heading = 'Two\nlines';
    expect(validateCardsPayload(head).ok).toBe(false);
    const extra = full() as unknown as { cards: Array<Record<string, unknown>> };
    extra.cards[0]!['html'] = '<b>';
    expect(validateCardsPayload(extra).ok).toBe(false);
  });
});

describe('POST /preview', () => {
  const answer = { cite: { text: 'Quill 25 [Mara Quill, The Lantern]', markFrom: 0, markTo: 8 }, paragraphs: ['First.', 'Second.'], site: 'The Lantern' };
  it('signed: answers the app’s cite and paragraphs, files nothing', async () => {
    const seen: unknown[] = [];
    const { bridge, delivered } = setup({
      preview: async (q) => {
        seen.push(q);
        return answer;
      },
    });
    const key = await pairOk(bridge);
    const r = await bridge.handle(signed(key, 'POST', '/preview', { page: payload().page, text: 'First.\nSecond.' }));
    expect(r.status).toBe(200);
    expect(r.body).toEqual(answer);
    expect(seen).toHaveLength(1);
    expect(delivered).toHaveLength(0);
  });
  it('unsigned, GET, wrong schema, no window, or a bad answer are refused', async () => {
    const { bridge } = setup({ preview: async () => null });
    const key = await pairOk(bridge);
    expect((await bridge.handle(req({ path: '/preview', json: { page: payload().page, text: 'x' } }))).status).toBe(401);
    expect((await bridge.handle(signed(key, 'GET', '/preview'))).status).toBe(404);
    expect((await bridge.handle(signed(key, 'POST', '/preview', { page: payload().page, text: 'x', extra: 1 }))).status).toBe(400);
    expect((await bridge.handle(signed(key, 'POST', '/preview', { page: payload().page, text: '   ' }))).status).toBe(400);
    expect((await bridge.handle(signed(key, 'POST', '/preview', { page: payload().page, text: 'x' }))).status).toBe(503);
    const bad = setup({ preview: async () => ({ ...answer, cite: { text: 'a', markFrom: 0, markTo: 9 } }) });
    const key2 = await pairOk(bad.bridge);
    expect((await bad.bridge.handle(signed(key2, 'POST', '/preview', { page: payload().page, text: 'x' }))).status).toBe(500);
    expect(validatePreviewBody({ page: { ...payload().page, url: 'file:///c:/x' }, text: 'x' }).ok).toBe(false);
  });
});

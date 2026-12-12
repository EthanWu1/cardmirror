// @vitest-environment node
/** Card from URL: the main-process page fetch (article-fetch.ts), driven
 *  by a fake DNS lookup and a fake transport. No live network. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  checkUrl,
  fetchArticle,
  isPublicAddress,
  normalizeHost,
  MAX_REDIRECTS,
  USER_AGENT,
  APP_USER_AGENT,
  MAX_PDF_BYTES,
  type LookupFn,
  type RawResponse,
  type ResolvedAddress,
  type TransportFn,
} from '../../apps/desktop/src/article-fetch.js';

const newsHtml = readFileSync(resolve(__dirname, '../editor/fixtures/articles/news-jsonld.html'), 'utf8');

function raw(body: string | Uint8Array, init: { status?: number; headers?: Record<string, string> } = {}): RawResponse {
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
  let cancelled = false;
  return {
    status: init.status ?? 200,
    statusText: '',
    headers: init.headers ?? { 'content-type': 'text/html; charset=utf-8' },
    body: (async function* () {
      for (let i = 0; i < bytes.length && !cancelled; i += 500) yield bytes.subarray(i, i + 500);
    })(),
    cancel: () => {
      cancelled = true;
    },
  };
}

/** Every name resolves to one public address unless listed. */
const lookupOf = (table: Record<string, string[]> = {}): LookupFn => async (host) =>
  (table[host] ?? ['93.184.216.34']).map((address) => ({ address, family: address.includes(':') ? 6 : 4 }) as ResolvedAddress);

describe('fetchArticle', () => {
  it('returns the page HTML and final URL after a redirect; pinned to the vetted address, plain UA, no cookies', async () => {
    const calls: Array<{ url: string; pinned: ResolvedAddress; headers: Record<string, string> }> = [];
    const transport: TransportFn = async (url, pinned, init) => {
      calls.push({ url: url.href, pinned, headers: init.headers });
      if (url.href === 'https://short.example/a') return raw('', { status: 301, headers: { location: 'https://www.dailyledger.example/story' } });
      return raw(newsHtml);
    };
    const lookup = lookupOf({ 'short.example': ['203.0.114.9'], 'www.dailyledger.example': ['151.101.1.1'] });
    const r = await fetchArticle('https://short.example/a', { transport, lookup });
    expect(r).toEqual({ ok: true, kind: 'html', html: newsHtml, finalUrl: 'https://www.dailyledger.example/story' });
    expect(calls.map((c) => c.pinned.address)).toEqual(['203.0.114.9', '151.101.1.1']);
    for (const c of calls) {
      expect(c.headers['User-Agent']).toBe(USER_AGENT);
      expect(Object.keys(c.headers).map((k) => k.toLowerCase())).not.toContain('cookie');
      // A browser's navigation headers: some sites refuse a request without them.
      expect(c.headers['Sec-Fetch-Mode']).toBe('navigate');
      expect(c.headers['Sec-Fetch-Dest']).toBe('document');
    }
    expect(USER_AGENT).not.toMatch(/cardmirror|electron/i);
  });

  it('rejects a public name that resolves to a private address, without connecting', async () => {
    const transport = vi.fn();
    for (const addrs of [['127.0.0.1'], ['10.1.2.3'], ['169.254.169.254'], ['93.184.216.34', '192.168.0.10'], ['::ffff:127.0.0.1']]) {
      const r = await fetchArticle('https://evil.example/', { transport, lookup: lookupOf({ 'evil.example': addrs }) });
      expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/private network/) });
    }
    expect(transport).not.toHaveBeenCalled();
  });

  it('rejects a redirect to a private host, literal or by DNS', async () => {
    const lit: TransportFn = async () => raw('', { status: 302, headers: { location: 'http://127.0.0.1:8080/admin' } });
    expect(await fetchArticle('https://ok.example/', { transport: lit, lookup: lookupOf() })).toMatchObject({ ok: false, error: expect.stringMatching(/redirected somewhere that cannot be fetched/) });
    const seen: string[] = [];
    const byDns: TransportFn = async (url) => {
      seen.push(url.hostname);
      return raw('', { status: 302, headers: { location: 'https://internal.example/' } });
    };
    const r = await fetchArticle('https://ok.example/', { transport: byDns, lookup: lookupOf({ 'internal.example': ['10.0.0.5'] }) });
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/redirected somewhere that cannot be fetched/) });
    expect(seen).toEqual(['ok.example']);
  });

  it('caps redirects', async () => {
    let n = 0;
    const transport: TransportFn = async () => raw('', { status: 302, headers: { location: `https://loop.example/${++n}` } });
    const r = await fetchArticle('https://loop.example/0', { transport, lookup: lookupOf() });
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/redirected too many times/) });
    expect(n).toBe(MAX_REDIRECTS + 1);
  });

  it('returns a PDF as bytes, with its own 25 MB cap, and refuses a "PDF" that is not one', async () => {
    const body = new TextEncoder().encode('%PDF-1.7\n' + 'x'.repeat(6 * 1024 * 1024));
    const transport: TransportFn = async () => raw(body, { headers: { 'content-type': 'application/pdf' } });
    const r = await fetchArticle('https://papers.example/x', { transport, lookup: lookupOf() });
    expect(r).toMatchObject({ ok: true, kind: 'pdf', finalUrl: 'https://papers.example/x' });
    expect(r.ok && r.kind === 'pdf' && r.bytes.byteLength).toBe(body.byteLength);
    expect(MAX_PDF_BYTES).toBe(25 * 1024 * 1024);
    const huge: TransportFn = async () => raw('%PDF-', { headers: { 'content-type': 'application/pdf', 'content-length': String(30 * 1024 * 1024) } });
    expect(await fetchArticle('https://papers.example/big.pdf', { transport: huge, lookup: lookupOf() })).toMatchObject({ ok: false, error: expect.stringMatching(/too large.*25 MB/) });
    const fake: TransportFn = async () => raw('<html>login</html>', { headers: { 'content-type': 'application/pdf' } });
    expect(await fetchArticle('https://papers.example/x.pdf', { transport: fake, lookup: lookupOf() })).toMatchObject({ ok: false, error: expect.stringMatching(/readable PDF/) });
  });

  it('api mode: names the app only, takes JSON / XML, reports the status of a miss', async () => {
    const seen: Array<Record<string, string>> = [];
    const json: TransportFn = async (_u, _p, init) => {
      seen.push(init.headers);
      return raw('{"status":"ok"}', { headers: { 'content-type': 'application/json; charset=utf-8' } });
    };
    expect(await fetchArticle('https://api.crossref.org/works/10.1/x', { transport: json, lookup: lookupOf(), mode: 'api' })).toEqual({
      ok: true,
      kind: 'json',
      text: '{"status":"ok"}',
      finalUrl: 'https://api.crossref.org/works/10.1/x',
    });
    expect(seen[0]!['User-Agent']).toBe(APP_USER_AGENT);
    expect(APP_USER_AGENT).toBe('CardMirror');
    expect(Object.keys(seen[0]!).map((k) => k.toLowerCase()).sort()).toEqual(['accept', 'accept-encoding', 'user-agent']);
    const xml: TransportFn = async () => raw('<feed/>', { headers: { 'content-type': 'application/atom+xml' } });
    expect(await fetchArticle('https://export.arxiv.org/api/query?id_list=1', { transport: xml, lookup: lookupOf(), mode: 'api' })).toMatchObject({ ok: true, kind: 'xml', text: '<feed/>' });
    const html: TransportFn = async () => raw('<html></html>');
    expect(await fetchArticle('https://api.example/x', { transport: html, lookup: lookupOf(), mode: 'api' })).toMatchObject({ ok: false });
    const miss: TransportFn = async () => raw('', { status: 404, headers: { 'content-type': 'application/json' } });
    expect(await fetchArticle('https://api.crossref.org/works/10.1/none', { transport: miss, lookup: lookupOf(), mode: 'api' })).toMatchObject({ ok: false, status: 404 });
  });

  it('api and PDF fetches get the same SSRF checks: private DNS answers, private redirects, refused URLs', async () => {
    const transport = vi.fn();
    expect(await fetchArticle('https://api.openalex.org/works/x', { transport, lookup: lookupOf({ 'api.openalex.org': ['10.0.0.9'] }), mode: 'api' })).toMatchObject({ ok: false, error: expect.stringMatching(/private network/) });
    expect(await fetchArticle('http://169.254.169.254/latest/meta-data', { transport, lookup: lookupOf(), mode: 'api' })).toMatchObject({ ok: false });
    expect(transport).not.toHaveBeenCalled();
    const toMetadata: TransportFn = async () => raw('', { status: 302, headers: { location: 'http://169.254.169.254/x.pdf' } });
    expect(await fetchArticle('https://oa.example/paper.pdf', { transport: toMetadata, lookup: lookupOf() })).toMatchObject({ ok: false, error: expect.stringMatching(/redirected somewhere that cannot be fetched/) });
    const toInternal: TransportFn = async () => raw('', { status: 301, headers: { location: 'https://intranet.example/api' } });
    expect(await fetchArticle('https://api.crossref.org/works/x', { transport: toInternal, lookup: lookupOf({ 'intranet.example': ['192.168.1.4'] }), mode: 'api' })).toMatchObject({ ok: false, error: expect.stringMatching(/redirected somewhere that cannot be fetched/) });
  });

  it('rejects other non-HTML content', async () => {
    const transport: TransportFn = async () => raw('{}', { headers: { 'content-type': 'application/json' } });
    expect(await fetchArticle('https://api.example/x', { transport, lookup: lookupOf() })).toMatchObject({ ok: false, error: expect.stringMatching(/not a web page/) });
  });

  it('enforces the size cap, by header and by streamed bytes', async () => {
    const big: TransportFn = async () => raw('x', { headers: { 'content-type': 'text/html', 'content-length': String(10 * 1024 * 1024) } });
    expect(await fetchArticle('https://big.example/', { transport: big, lookup: lookupOf() })).toMatchObject({ ok: false, error: expect.stringMatching(/too large/) });
    const streamed: TransportFn = async () => raw('y'.repeat(2000), { headers: { 'content-type': 'text/html' } });
    expect(await fetchArticle('https://big.example/', { transport: streamed, lookup: lookupOf(), maxBytes: 1000 })).toMatchObject({ ok: false, error: expect.stringMatching(/too large/) });
  });

  it('times out, including a hung DNS lookup', async () => {
    const hang: TransportFn = () => new Promise(() => {});
    expect(await fetchArticle('https://slow.example/', { transport: hang, lookup: lookupOf(), timeoutMs: 20 })).toMatchObject({ ok: false, error: expect.stringMatching(/too long/) });
    const slowDns: LookupFn = () => new Promise(() => {});
    expect(await fetchArticle('https://slow.example/', { transport: hang, lookup: slowDns, timeoutMs: 20 })).toMatchObject({ ok: false, error: expect.stringMatching(/too long/) });
  });

  it('reports HTTP errors and network failures', async () => {
    expect(await fetchArticle('https://x.example/', { transport: async () => raw('', { status: 403 }), lookup: lookupOf() })).toMatchObject({ ok: false, error: expect.stringMatching(/403/) });
    expect(await fetchArticle('https://x.example/', { transport: async () => { throw new Error('ECONNRESET'); }, lookup: lookupOf() })).toMatchObject({ ok: false, error: expect.stringMatching(/ECONNRESET/) });
    expect(await fetchArticle('https://x.example/', { transport: vi.fn(), lookup: async () => { throw new Error('ENOTFOUND'); } })).toMatchObject({ ok: false, error: expect.stringMatching(/ENOTFOUND/) });
  });

  it('decodes a declared charset', async () => {
    const latin1 = Uint8Array.from([0x3c, 0x70, 0x3e, 0x63, 0x61, 0x66, 0xe9, 0x3c, 0x2f, 0x70, 0x3e]); // <p>café</p>
    const transport: TransportFn = async () => raw(latin1, { headers: { 'content-type': 'text/html; charset=iso-8859-1' } });
    expect(await fetchArticle('https://x.example/', { transport, lookup: lookupOf() })).toMatchObject({ ok: true, html: '<p>café</p>' });
  });

  it('never looks up or connects for a refused URL', async () => {
    const transport = vi.fn();
    const lookup = vi.fn();
    for (const u of ['file:///etc/passwd', 'javascript:alert(1)', 'http://localhost:3000/', 'http://localhost./', 'http://127.1/', 'http://0x7f.1/', 'http://[::ffff:127.0.0.1]/', 'http://192.168.1.1/', 'http://[::1]/', 'https://user:pw@site.example/', 'not a url', 42]) {
      expect((await fetchArticle(u, { transport, lookup })).ok, String(u)).toBe(false);
    }
    expect(transport).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  });
});

describe('address classification', () => {
  const blockedV4 = [
    '0.0.0.0', '0.255.1.1', '10.0.0.1', '10.255.255.255', '100.64.0.1', '100.127.255.254', '127.0.0.1', '127.9.9.9',
    '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.0.0.8', '192.0.2.1', '192.88.99.1', '192.168.1.1',
    '198.18.0.1', '198.19.255.255', '198.51.100.7', '203.0.113.9', '224.0.0.1', '239.255.255.255', '240.0.0.1', '255.255.255.255',
  ];
  const publicV4 = ['8.8.8.8', '93.184.216.34', '100.63.255.255', '100.128.0.0', '172.15.255.255', '172.32.0.0', '192.0.1.1', '198.17.255.255', '198.20.0.0', '223.255.255.255'];
  const blockedV6 = [
    '::', '::1', 'fc00::1', 'fdff::1', 'fe80::1', 'febf::1', 'fec0::1', 'feff::1', 'ff02::1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '::127.0.0.1', '::a00:1', '64:ff9b::a9fe:a9fe', '64:ff9b::192.168.0.1', '2002:7f00:1::', '2002:c0a8:101::1',
    // Local-use NAT64, Teredo, documentation, and reserved space outside 2000::/3.
    '64:ff9b:1::a00:1', '2001::1', '2001:0:4136:e378::1', '2001:db8::1', '100::1', '4000::1', 'e000::1',
  ];
  const publicV6 = ['2606:4700::1111', '2001:4860:4860::8888', '::ffff:8.8.8.8', '64:ff9b::808:808', '2002:808:808::1'];

  it.each(blockedV4)('blocks %s', (ip) => expect(isPublicAddress(ip)).toBe(false));
  it.each(publicV4)('allows %s', (ip) => expect(isPublicAddress(ip)).toBe(true));
  it.each(blockedV6)('blocks %s', (ip) => expect(isPublicAddress(ip)).toBe(false));
  it.each(publicV6)('allows %s', (ip) => expect(isPublicAddress(ip)).toBe(true));

  it('rejects anything that is not an IP', () => {
    expect(isPublicAddress('example.com')).toBe(false);
    expect(isPublicAddress('')).toBe(false);
  });

  it('normalizes hosts and refuses local names and odd IPv4 forms', () => {
    expect(normalizeHost('[::1]')).toBe('::1');
    expect(normalizeHost('LocalHost.')).toBe('localhost');
    for (const u of ['http://localhost./', 'http://127.1/', 'http://0x7f.1/', 'http://[::ffff:127.0.0.1]/', 'http://2130706433/', 'http://0177.0.0.1/', 'http://printer.local/', 'http://[fe80::1]/']) {
      expect(checkUrl(u), u).not.toBeNull();
    }
    expect(checkUrl('https://www.nytimes.com/2024/01/01/x.html')).toBeNull();
  });
});

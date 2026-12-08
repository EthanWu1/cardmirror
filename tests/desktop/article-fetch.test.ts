// @vitest-environment node
/** Card from URL: the main-process page fetch (article-fetch.ts), driven
 *  by a fake fetch. No live network. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { checkUrl, fetchArticle, MAX_REDIRECTS, USER_AGENT } from '../../apps/desktop/src/article-fetch.js';

const newsHtml = readFileSync(resolve(__dirname, '../editor/fixtures/articles/news-jsonld.html'), 'utf8');

function respond(body: string | Uint8Array, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(body, { status: init.status ?? 200, headers: init.headers ?? { 'content-type': 'text/html; charset=utf-8' } });
}

describe('fetchArticle', () => {
  it('returns the page HTML and the final URL after redirects; no cookies, plain UA', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fake = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (url === 'https://short.example/a') return respond('', { status: 301, headers: { location: 'https://www.dailyledger.example/story' } });
      return respond(newsHtml);
    });
    const r = await fetchArticle('https://short.example/a', { fetchImpl: fake });
    expect(r).toEqual({ ok: true, html: newsHtml, finalUrl: 'https://www.dailyledger.example/story' });
    expect(calls).toHaveLength(2);
    for (const c of calls) {
      expect(c.init.redirect).toBe('manual');
      expect(c.init.credentials).toBe('omit');
      const h = c.init.headers as Record<string, string>;
      expect(h['User-Agent']).toBe(USER_AGENT);
      expect(Object.keys(h).map((k) => k.toLowerCase())).not.toContain('cookie');
    }
    expect(USER_AGENT).not.toMatch(/cardmirror|electron/i);
  });

  it('caps redirects', async () => {
    let n = 0;
    const fake = async (): Promise<Response> => respond('', { status: 302, headers: { location: `https://loop.example/${++n}` } });
    const r = await fetchArticle('https://loop.example/0', { fetchImpl: fake });
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/redirected too many times/) });
    expect(n).toBe(MAX_REDIRECTS + 1);
  });

  it('refuses a redirect to a private address', async () => {
    const fake = async (): Promise<Response> => respond('', { status: 302, headers: { location: 'http://127.0.0.1:8080/admin' } });
    const r = await fetchArticle('https://ok.example/', { fetchImpl: fake });
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/cannot be fetched/) });
  });

  it('gives PDFs a clear paste-the-text answer', async () => {
    const fake = async (): Promise<Response> => respond('%PDF-1.7', { headers: { 'content-type': 'application/pdf' } });
    const r = await fetchArticle('https://papers.example/x.pdf', { fetchImpl: fake });
    expect(r).toEqual({ ok: false, pdf: true, error: expect.stringMatching(/PDF.*paste/i) });
  });

  it('rejects other non-HTML content', async () => {
    const fake = async (): Promise<Response> => respond('{}', { headers: { 'content-type': 'application/json' } });
    expect(await fetchArticle('https://api.example/x', { fetchImpl: fake })).toMatchObject({ ok: false, error: expect.stringMatching(/not a web page/) });
  });

  it('enforces the size cap, by header and by streamed bytes', async () => {
    const big = async (): Promise<Response> => respond('x', { headers: { 'content-type': 'text/html', 'content-length': String(10 * 1024 * 1024) } });
    expect(await fetchArticle('https://big.example/', { fetchImpl: big })).toMatchObject({ ok: false, error: expect.stringMatching(/too large/) });
    const streamed = async (): Promise<Response> => respond('y'.repeat(2000), { headers: { 'content-type': 'text/html' } });
    expect(await fetchArticle('https://big.example/', { fetchImpl: streamed, maxBytes: 1000 })).toMatchObject({ ok: false, error: expect.stringMatching(/too large/) });
  });

  it('times out', async () => {
    const hang = (_u: string, init: RequestInit): Promise<Response> =>
      new Promise((_res, rej) => init.signal?.addEventListener('abort', () => rej(new Error('aborted'))));
    const r = await fetchArticle('https://slow.example/', { fetchImpl: hang, timeoutMs: 20 });
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/too long/) });
  });

  it('reports HTTP errors and network failures', async () => {
    expect(await fetchArticle('https://x.example/', { fetchImpl: async () => respond('', { status: 403 }) })).toMatchObject({ ok: false, error: expect.stringMatching(/403/) });
    expect(await fetchArticle('https://x.example/', { fetchImpl: async () => { throw new Error('ENOTFOUND'); } })).toMatchObject({ ok: false, error: expect.stringMatching(/ENOTFOUND/) });
  });

  it('decodes a declared charset', async () => {
    const latin1 = Uint8Array.from([0x3c, 0x70, 0x3e, 0x63, 0x61, 0x66, 0xe9, 0x3c, 0x2f, 0x70, 0x3e]); // <p>café</p>
    const r = await fetchArticle('https://x.example/', { fetchImpl: async () => respond(latin1, { headers: { 'content-type': 'text/html; charset=iso-8859-1' } }) });
    expect(r).toMatchObject({ ok: true, html: '<p>café</p>' });
  });

  it('never calls fetch for a refused URL', async () => {
    const fake = vi.fn();
    for (const u of ['file:///etc/passwd', 'javascript:alert(1)', 'http://localhost:3000/', 'http://192.168.1.1/', 'http://[::1]/', 'https://user:pw@site.example/', 'not a url', 42]) {
      expect((await fetchArticle(u, { fetchImpl: fake })).ok).toBe(false);
    }
    expect(fake).not.toHaveBeenCalled();
  });
});

describe('checkUrl', () => {
  it('allows public http(s) addresses only', () => {
    expect(checkUrl('https://www.nytimes.com/2024/01/01/x.html')).toBeNull();
    expect(checkUrl('http://example.org')).toBeNull();
    expect(checkUrl('http://10.0.0.5/')).not.toBeNull();
    expect(checkUrl('http://172.20.1.1/')).not.toBeNull();
    expect(checkUrl('http://printer.local/')).not.toBeNull();
  });
});

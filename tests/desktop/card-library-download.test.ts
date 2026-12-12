/**
 * Card library: openCaselist bulk downloads (apps/desktop/src/card-library/
 * download.ts and core.ts download/cancelDownload). Fetch is always a fake;
 * every zip, file name and token here is invented, and nothing goes online.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { zipSync } from 'fflate';
import { schema, newHeadingId } from '../../src/schema/index.js';
import { toDocx } from '../../src/export/index.js';
import { checkBulkUrl, downloadResumable, DownloadError, isCaselistDownloadUrl } from '../../apps/desktop/src/card-library/download.js';
import { createCardLibraryCore, type CardLibraryCore } from '../../apps/desktop/src/card-library/core.js';
import { bulkFileUrl, latestAllZip, needsCaselistToken } from '../../src/editor/card-library-protocol.js';

const FAKE_TOKEN = 'fake-test-token-not-real';
const NAME = 'hsld25-all-2026-11-03.zip';
const API_URL = bulkFileUrl(`weekly/hsld25/${NAME}`);
const PUBLIC_URL = `https://caselist-files.s3.us-east-005.backblazeb2.com/weekly/hsld25/${NAME}`;

async function docx(tag: string, body: string): Promise<Uint8Array> {
  const card = schema.nodes['card']!.createChecked(null, [
    schema.nodes['tag']!.create({ id: newHeadingId() }, schema.text(tag)),
    schema.nodes['cite_paragraph']!.create(null, [
      schema.text('Lee 24', [schema.marks['cite_mark']!.create()]),
      schema.text(', Ann Lee, professor at Example University, "Ferries", Example Review, 2024'),
    ]),
    schema.nodes['card_body']!.create(null, schema.text(body, [schema.marks['underline_mark']!.create()])),
  ]);
  return toDocx(schema.node('doc', null, [card]));
}

async function bulkZip(): Promise<Uint8Array> {
  return zipSync({
    'hsld25/Example High/Example AB/Ferries Aff.docx': await docx('Ferries cut harbour costs', 'Harbour towns agreed to share the winter ferry and costs fell for every family on the route'),
    'hsld25/Other School/Other CD/Rail Neg.docx': await docx('Rail lines raise land values', 'New rail lines raise nearby land values within five years of opening according to every study'),
  });
}

interface Call {
  url: string;
  headers: Record<string, string>;
}

/** A fake fetch: `routes` answers per URL, calls are recorded. */
function fakeFetch(routes: (url: string, call: Call, n: number) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fn = async (url: string, init?: RequestInit): Promise<Response> => {
    const call = { url, headers: { ...((init?.headers ?? {}) as Record<string, string>) } };
    calls.push(call);
    const signal = init?.signal;
    if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
    return routes(url, call, calls.length);
  };
  return { fn, calls };
}

const zipResponse = (bytes: Uint8Array, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(body(bytes), { status, headers: { 'Content-Length': String(bytes.byteLength), ...headers } });

const auth0 = (c: Call): string | undefined => c.headers['Authorization'];

/** A copy on its own ArrayBuffer (what BodyInit's types want). */
const body = (bytes: Uint8Array): ArrayBuffer => bytes.slice().buffer as ArrayBuffer;

let tmp: string;
let core: CardLibraryCore | null = null;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-card-library-dl-'));
});

afterEach(async () => {
  await core?.close();
  core = null;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const noSleep = async (): Promise<void> => {};
const plenty = async (): Promise<number> => 1e15;

function newCore(fetchFn: (url: string, init?: RequestInit) => Promise<Response>): CardLibraryCore {
  core = createCardLibraryCore({ dataDir: path.join(tmp, 'userData'), checkpointFiles: 1, fetch: fetchFn, sleep: noSleep, freeBytes: plenty });
  return core;
}

// ── picking the file ────────────────────────────────────────────────────

describe('latestAllZip', () => {
  it('picks the newest "-all-" zip of that caselist', () => {
    const list = [
      { name: 'hsld25-all-2026-10-27.zip', url: 'weekly/hsld25/hsld25-all-2026-10-27.zip' },
      { name: 'hsld25-all-2026-11-03.zip', url: 'weekly/hsld25/hsld25-all-2026-11-03.zip' },
      { name: 'hsld25-aff-2026-11-10.zip', url: 'weekly/hsld25/hsld25-aff-2026-11-10.zip' },
      { name: 'hsld24-all-2027-01-01.zip', url: 'weekly/hsld24/hsld24-all-2027-01-01.zip' },
      { name: 'hsld25-all-2026-09-01.zip', url: 'weekly/hsld25/hsld25-all-2026-09-01.zip' },
      { name: 42, url: 'x' },
      null,
    ];
    expect(latestAllZip(list, 'hsld25')).toEqual({ name: 'hsld25-all-2026-11-03.zip', url: bulkFileUrl('weekly/hsld25/hsld25-all-2026-11-03.zip') });
    expect(latestAllZip(list, 'hspolicy25')).toBeNull();
    expect(latestAllZip({ not: 'a list' }, 'hsld25')).toBeNull();
  });

  it('turns a bare path into the signed-in route and keeps a full link', () => {
    expect(API_URL).toBe('https://api.opencaselist.com/v1/download?path=weekly%2Fhsld25%2Fhsld25-all-2026-11-03.zip');
    expect(needsCaselistToken(API_URL)).toBe(true);
    expect(bulkFileUrl(PUBLIC_URL)).toBe(PUBLIC_URL);
    expect(needsCaselistToken(PUBLIC_URL)).toBe(false);
    expect(needsCaselistToken('https://api.opencaselist.com.evil.example/v1/download?path=x')).toBe(false);
  });
});

describe('checkBulkUrl', () => {
  it('takes openCaselist links for exactly that file', () => {
    expect(isCaselistDownloadUrl(checkBulkUrl(API_URL, 'hsld25', NAME))).toBe(true);
    expect(checkBulkUrl(PUBLIC_URL, 'hsld25', NAME).hostname).toBe('caselist-files.s3.us-east-005.backblazeb2.com');
    expect(checkBulkUrl(`https://files.opencaselist.com/weekly/hsld25/${NAME}`, 'hsld25', NAME).protocol).toBe('https:');
  });

  it('refuses other hosts, other files and odd links', () => {
    const bad = [
      [`https://evil.example/weekly/hsld25/${NAME}`, NAME],
      [`https://other-bucket.s3.us-east-005.backblazeb2.com/weekly/hsld25/${NAME}`, NAME],
      [`http://files.opencaselist.com/weekly/hsld25/${NAME}`, NAME],
      [`https://127.0.0.1/weekly/hsld25/${NAME}`, NAME],
      [`https://files.opencaselist.com/weekly/hsld25/${NAME}?x=1`, NAME],
      [bulkFileUrl('weekly/hsld25/../secret.zip'), NAME],
      [bulkFileUrl('weekly/hsld24/hsld24-all-2026-11-03.zip'), 'hsld24-all-2026-11-03.zip'],
      [API_URL, 'hsld25-aff-2026-11-03.zip'],
      ['not a url', NAME],
    ] as const;
    for (const [url, name] of bad) expect(() => checkBulkUrl(url, 'hsld25', name), url).toThrow(DownloadError);
  });
});

// ── the download itself ─────────────────────────────────────────────────

describe('downloadResumable', () => {
  it('sends the token only to api.opencaselist.com, never to the redirect target', async () => {
    const bytes = await bulkZip();
    const f = fakeFetch((url) => {
      if (url.startsWith('https://api.opencaselist.com/')) return new Response(null, { status: 302, headers: { Location: PUBLIC_URL } });
      return zipResponse(bytes);
    });
    const part = path.join(tmp, 'a.part');
    const n = await downloadResumable({ url: API_URL, partPath: part, bearer: FAKE_TOKEN, fetch: f.fn, sleep: noSleep, freeBytes: plenty });
    expect(n).toBe(bytes.byteLength);
    expect(f.calls.map((c) => new URL(c.url).hostname)).toEqual(['api.opencaselist.com', 'caselist-files.s3.us-east-005.backblazeb2.com']);
    expect(f.calls[0]!.headers['Authorization']).toBe(`Bearer ${FAKE_TOKEN}`);
    expect(f.calls[1]!.headers['Authorization']).toBeUndefined();
    expect(JSON.stringify(f.calls[1])).not.toContain(FAKE_TOKEN);
  });

  it('refuses a redirect to a host that is not openCaselist or its bucket, or one with a port', async () => {
    const bytes = await bulkZip();
    for (const loc of [
      `https://evil.example/weekly/hsld25/${NAME}`,
      `https://caselist-files.s3.us-east-005.backblazeb2.com:8443/weekly/hsld25/${NAME}`,
      `https://127.0.0.1/${NAME}`,
      `https://localhost/${NAME}`,
      `https://intranet/${NAME}`,
      `http://files.opencaselist.com/${NAME}`,
    ]) {
      const f = fakeFetch((url) => (url.startsWith('https://api.opencaselist.com/') ? new Response(null, { status: 302, headers: { Location: loc } }) : zipResponse(bytes)));
      await expect(
        downloadResumable({ url: API_URL, partPath: path.join(tmp, 'r.part'), bearer: FAKE_TOKEN, fetch: f.fn, sleep: noSleep, freeBytes: plenty }),
        loc,
      ).rejects.toMatchObject({ kind: 'refused' });
      expect(f.calls).toHaveLength(1);
    }
  });

  it('follows a redirect only from the signed-in route, and never sends the token after one', async () => {
    const bytes = await bulkZip();
    // A public link that redirects is refused (only the API route may).
    const f1 = fakeFetch((url) =>
      url === PUBLIC_URL ? new Response(null, { status: 302, headers: { Location: PUBLIC_URL.replace(NAME, `x/${NAME}`) } }) : zipResponse(bytes),
    );
    await expect(downloadResumable({ url: PUBLIC_URL, partPath: path.join(tmp, 's.part'), fetch: f1.fn, sleep: noSleep, freeBytes: plenty })).rejects.toMatchObject({ kind: 'refused' });
    // API -> API again (a second hop to the same route) gets no token.
    let n = 0;
    const f2 = fakeFetch((url) => {
      n++;
      if (n === 1) return new Response(null, { status: 302, headers: { Location: `https://files.opencaselist.com/weekly/hsld25/${NAME}` } });
      expect(url).toBe(`https://files.opencaselist.com/weekly/hsld25/${NAME}`);
      return zipResponse(bytes);
    });
    await downloadResumable({ url: API_URL, partPath: path.join(tmp, 't.part'), bearer: FAKE_TOKEN, fetch: f2.fn, sleep: noSleep, freeBytes: plenty });
    expect(auth0(f2.calls[0]!)).toBe(`Bearer ${FAKE_TOKEN}`);
    for (const c of f2.calls.slice(1)) expect(JSON.stringify(c)).not.toContain(FAKE_TOKEN);
  });

  it('a public link gets no token even when one is passed', async () => {
    const bytes = await bulkZip();
    const f = fakeFetch(() => zipResponse(bytes));
    await downloadResumable({ url: PUBLIC_URL, partPath: path.join(tmp, 'b.part'), bearer: FAKE_TOKEN, fetch: f.fn, sleep: noSleep, freeBytes: plenty });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.headers['Authorization']).toBeUndefined();
  });

  it('waits out a 429 (Retry-After) and tries again', async () => {
    const bytes = await bulkZip();
    const waits: number[] = [];
    const progress: number[] = [];
    const f = fakeFetch((_url, _call, n) => (n === 1 ? new Response('slow down', { status: 429, headers: { 'Retry-After': '7' } }) : zipResponse(bytes)));
    const n = await downloadResumable({
      url: PUBLIC_URL,
      partPath: path.join(tmp, 'c.part'),
      fetch: f.fn,
      sleep: async (ms) => {
        waits.push(ms);
      },
      onProgress: (p) => progress.push(p.waitingMs),
      freeBytes: plenty,
    });
    expect(n).toBe(bytes.byteLength);
    expect(f.calls).toHaveLength(2);
    expect(waits).toEqual([7000]);
    expect(progress[0]).toBe(7000);
  });

  it('gives up after too many 429s', async () => {
    const f = fakeFetch(() => new Response('', { status: 429 }));
    await expect(downloadResumable({ url: PUBLIC_URL, partPath: path.join(tmp, 'd.part'), fetch: f.fn, sleep: noSleep, maxAttempts: 3, freeBytes: plenty })).rejects.toMatchObject({ kind: 'refused' });
    expect(f.calls).toHaveLength(3);
  });

  it('continues a partial file with a Range request', async () => {
    const bytes = await bulkZip();
    const part = path.join(tmp, 'e.part');
    fs.writeFileSync(part, bytes.subarray(0, 100));
    const f = fakeFetch((_url, call) => {
      expect(call.headers['Range']).toBe('bytes=100-');
      return new Response(body(bytes.subarray(100)), { status: 206, headers: { 'Content-Range': `bytes 100-${bytes.byteLength - 1}/${bytes.byteLength}` } });
    });
    await downloadResumable({ url: PUBLIC_URL, partPath: part, fetch: f.fn, sleep: noSleep, freeBytes: plenty });
    expect(Buffer.compare(fs.readFileSync(part), Buffer.from(bytes))).toBe(0);
  });

  it('stops when cancelled', async () => {
    const ctl = new AbortController();
    const f = fakeFetch(() => {
      ctl.abort();
      return new Response('', { status: 503 });
    });
    await expect(downloadResumable({ url: PUBLIC_URL, partPath: path.join(tmp, 'f.part'), fetch: f.fn, signal: ctl.signal, sleep: noSleep, freeBytes: plenty })).rejects.toMatchObject({ kind: 'cancelled' });
  });

  it('an expired sign-in on the API route asks for Update', async () => {
    const f = fakeFetch(() => new Response('', { status: 401 }));
    await expect(downloadResumable({ url: API_URL, partPath: path.join(tmp, 'g.part'), bearer: FAKE_TOKEN, fetch: f.fn, sleep: noSleep, freeBytes: plenty })).rejects.toMatchObject({ kind: 'auth' });
  });
});

// ── through the library ─────────────────────────────────────────────────

describe('core: caselist downloads', () => {
  it('downloads, indexes and searches a bulk zip; the token is never written down', async () => {
    const bytes = await bulkZip();
    const f = fakeFetch((url) => (url.startsWith('https://api.opencaselist.com/') ? zipResponse(bytes) : new Response('', { status: 404 })));
    const c = newCore(f.fn);
    const r = await c.download({ caselist: 'hsld25', name: NAME, url: API_URL, token: FAKE_TOKEN });
    expect(r).toEqual({ started: true });
    await c.idle();
    const st = c.status();
    expect(st.sources).toHaveLength(1);
    expect(st.sources[0]).toMatchObject({ kind: 'caselist', caselist: 'hsld25', fileName: NAME, status: 'done', files: 2, cards: 2 });
    expect(st.sources[0]!.bytes).toBe(bytes.byteLength);
    const q = await c.query('s', { qid: 1, query: 'harbour', limit: 10 });
    expect(q.hits.map((h) => h.tag)).toEqual(['Ferries cut harbour costs']);
    expect(q.hits[0]!.source).toBe('hsld25 · Ferries Aff');
    expect(f.calls[0]!.headers['Authorization']).toBe(`Bearer ${FAKE_TOKEN}`);
    // Nothing on disk holds the token.
    const root = path.join(tmp, 'userData', 'card-library');
    const texts: string[] = [];
    const walk = (d: string): void => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.json$/.test(e.name)) texts.push(fs.readFileSync(p, 'utf8'));
      }
    };
    walk(root);
    expect(texts.length).toBeGreaterThan(0);
    for (const t of texts) expect(t).not.toContain(FAKE_TOKEN);
    // The same file again is not fetched twice.
    expect(await c.download({ caselist: 'hsld25', name: NAME, url: API_URL, token: FAKE_TOKEN })).toMatchObject({ started: false });
  });

  it('refuses a link that is not openCaselist', async () => {
    const f = fakeFetch(() => new Response('', { status: 500 }));
    const c = newCore(f.fn);
    const r = await c.download({ caselist: 'hsld25', name: NAME, url: `https://evil.example/weekly/hsld25/${NAME}`, token: FAKE_TOKEN });
    expect(r.started).toBe(false);
    expect(r.note).toMatch(/does not download from/);
    expect(f.calls).toHaveLength(0);
    expect(c.status().sources).toHaveLength(0);
  });

  it('cancel stops the download and drops the source', async () => {
    const bytes = await bulkZip();
    let release: (() => void) | null = null;
    const f = fakeFetch(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(ctrl) {
              ctrl.enqueue(bytes.subarray(0, 50));
              release = () => ctrl.error(new Error('stopped'));
            },
          }),
          { status: 200, headers: { 'Content-Length': String(bytes.byteLength) } },
        ),
    );
    const c = newCore(f.fn);
    await c.download({ caselist: 'hsld25', name: NAME, url: PUBLIC_URL });
    for (let i = 0; i < 50 && !release; i++) await new Promise((r) => setTimeout(r, 5));
    expect(c.status().sources[0]!.status).toBe('downloading');
    const id = c.status().sources[0]!.id;
    const cancelled = c.cancelDownload(id);
    // The abort ends the read; the stream is closed for good measure.
    (release as (() => void) | null)?.();
    await cancelled;
    await c.idle();
    expect(c.status().sources).toHaveLength(0);
    expect(fs.existsSync(path.join(tmp, 'userData', 'card-library', 'sources', String(id)))).toBe(false);
  });

  it('a file openCaselist no longer offers asks for Update, and Update replaces the old copy', async () => {
    const bytes = await bulkZip();
    const NEWER = 'hsld25-all-2026-11-10.zip';
    let gone = false;
    const f = fakeFetch((url) => (gone && url.includes(NAME) ? new Response('', { status: 404 }) : zipResponse(bytes)));
    const c = newCore(f.fn);
    await c.download({ caselist: 'hsld25', name: NAME, url: PUBLIC_URL });
    await c.idle();
    const first = c.status().sources[0]!;
    expect(first.status).toBe('done');
    // A newer week: Update downloads it, and the old copy goes once read.
    await c.download({ caselist: 'hsld25', name: NEWER, url: PUBLIC_URL.replace(NAME, NEWER) });
    await c.idle();
    let st = c.status();
    expect(st.sources.map((s) => [s.fileName, s.status])).toEqual([[NEWER, 'done']]);
    expect(st.unique).toBe(2);
    // An old link that is gone: needs-update, with a message.
    gone = true;
    await c.remove(st.sources[0]!.id);
    await c.download({ caselist: 'hsld25', name: NAME, url: PUBLIC_URL });
    await c.idle();
    st = c.status();
    expect(st.sources[0]!.status).toBe('needs-update');
    expect(st.sources[0]!.error).toMatch(/Update/);
  });

  it('after a restart, a download that needs the sign-in waits for Update', async () => {
    const bytes = await bulkZip();
    let hold: (() => void) | null = null;
    const f = fakeFetch(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(ctrl) {
              ctrl.enqueue(bytes.subarray(0, 50));
              hold = () => ctrl.error(new Error('quit'));
            },
          }),
          { status: 200, headers: { 'Content-Length': String(bytes.byteLength) } },
        ),
    );
    const c = newCore(f.fn);
    await c.download({ caselist: 'hsld25', name: NAME, url: API_URL, token: FAKE_TOKEN });
    for (let i = 0; i < 50 && !hold; i++) await new Promise((r) => setTimeout(r, 5));
    const closing = c.close();
    (hold as (() => void) | null)?.();
    await closing;
    core = null;
    const f2 = fakeFetch(() => zipResponse(bytes));
    const c2 = newCore(f2.fn);
    await c2.ready;
    await c2.idle();
    expect(f2.calls).toHaveLength(0);
    expect(c2.status().sources[0]).toMatchObject({ status: 'needs-update', caselist: 'hsld25' });
  });
});

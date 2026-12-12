// @vitest-environment jsdom
/** openCaselist bulk download, renderer side: the client (sign-in, bulk
 *  list, token only to api.opencaselist.com), resolveBulkDownload (newest
 *  "-all-" zip, token only for the signed-in route, 429 retry, cancel) and
 *  the Sources tab rows. Fetch is a fake; tokens and files are invented. */
import { afterEach, describe, expect, it } from 'vitest';
import { CaselistClient, CaselistError } from '../../src/editor/caselist/caselist-api.js';
import { __setCaselistClientForTests, caselistSignIn, caselistToken, isCaselistSignedIn } from '../../src/editor/caselist/caselist-session.js';
import { resolveBulkDownload } from '../../src/editor/card-library-download.js';
import { mountCardLibrarySources } from '../../src/editor/card-library-ui.js';
import type { CardLibraryClient } from '../../src/editor/card-library-client.js';
import type { CardLibraryStatus } from '../../src/editor/card-library-protocol.js';

const FAKE_TOKEN = 'fake-session-token';
const LIST = [
  { name: 'hsld25-all-2026-10-27.zip', url: 'weekly/hsld25/hsld25-all-2026-10-27.zip' },
  { name: 'hsld25-all-2026-11-03.zip', url: 'weekly/hsld25/hsld25-all-2026-11-03.zip' },
  { name: 'hsld25-neg-2026-11-03.zip', url: 'weekly/hsld25/hsld25-neg-2026-11-03.zip' },
];

interface Call {
  url: string;
  init: RequestInit;
}

function fakeFetch(answer: (url: string, n: number) => Response) {
  const calls: Call[] = [];
  const fn = async (url: string, init: RequestInit = {}): Promise<Response> => {
    calls.push({ url, init });
    return answer(url, calls.length);
  };
  return { fn, calls };
}

const json = (v: unknown, status = 200): Response => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
const auth = (c: Call): string | undefined => (c.init.headers as Record<string, string> | undefined)?.['Authorization'];

afterEach(() => {
  __setCaselistClientForTests(null);
  document.body.replaceChildren();
});

describe('CaselistClient', () => {
  it('signs in without a token, then lists bulk files with it, only at api.opencaselist.com', async () => {
    const f = fakeFetch((url) => (url.endsWith('/login') ? json({ token: FAKE_TOKEN, expires: '2099-01-01T00:00:00Z' }, 201) : json(LIST)));
    __setCaselistClientForTests({ fetch: f.fn });
    await caselistSignIn('debater@example.com', 'not-a-real-password');
    expect(isCaselistSignedIn()).toBe(true);
    expect(caselistToken()).toBe(FAKE_TOKEN);
    const r = await resolveBulkDownload('hsld25');
    expect(r.ok).toBe(true);
    expect(f.calls.map((c) => c.url)).toEqual(['https://api.opencaselist.com/v1/login', 'https://api.opencaselist.com/v1/caselists/hsld25/downloads']);
    expect(auth(f.calls[0]!)).toBeUndefined();
    expect(auth(f.calls[1]!)).toBe(`Bearer ${FAKE_TOKEN}`);
    for (const c of f.calls) {
      expect(new URL(c.url).hostname).toBe('api.opencaselist.com');
      expect(c.init.credentials).toBe('omit');
    }
  });

  it('a 401 on sign-in is a bad login; a 401 later forgets the session', async () => {
    const f = fakeFetch((url) => (url.endsWith('/login') ? json({}, 401) : json({}, 401)));
    __setCaselistClientForTests({ fetch: f.fn });
    await expect(caselistSignIn('a@example.com', 'x')).rejects.toMatchObject({ kind: 'bad-login' });
    let lost = false;
    const client = new CaselistClient({ fetch: f.fn, token: () => FAKE_TOKEN, onAuthLost: () => (lost = true) });
    await expect(client.bulkDownloads('hsld25')).rejects.toMatchObject({ kind: 'auth' });
    expect(lost).toBe(true);
  });

  it('refuses a caselist name that would change the path', async () => {
    const client = new CaselistClient({ fetch: fakeFetch(() => json([])).fn, token: () => FAKE_TOKEN });
    expect(() => client.bulkDownloads('..')).toThrow(CaselistError);
  });
});

describe('resolveBulkDownload', () => {
  it('picks the newest -all- zip and adds the token for the signed-in route only', async () => {
    const r = await resolveBulkDownload('hsld25', { list: async () => LIST, token: () => FAKE_TOKEN });
    expect(r).toEqual({
      ok: true,
      request: {
        caselist: 'hsld25',
        name: 'hsld25-all-2026-11-03.zip',
        url: 'https://api.opencaselist.com/v1/download?path=weekly%2Fhsld25%2Fhsld25-all-2026-11-03.zip',
        token: FAKE_TOKEN,
      },
    });
    const pub = await resolveBulkDownload('hsld25', {
      list: async () => [{ name: 'hsld25-all-2026-11-03.zip', url: 'https://caselist-files.s3.us-east-005.backblazeb2.com/weekly/hsld25/hsld25-all-2026-11-03.zip' }],
      token: () => FAKE_TOKEN,
    });
    expect(pub.ok && pub.request.token).toBe(undefined);
  });

  it('says so when there is no file or no sign-in', async () => {
    expect(await resolveBulkDownload('hsld25', { list: async () => [] })).toMatchObject({ ok: false, kind: 'none' });
    expect(await resolveBulkDownload('hsld25', { list: async () => LIST, token: () => null })).toMatchObject({ ok: false, kind: 'auth' });
  });

  it('waits out a 429 and asks again', async () => {
    let n = 0;
    const waits: number[] = [];
    const r = await resolveBulkDownload('hsld25', {
      list: async () => {
        if (++n < 3) throw new CaselistError('rate-limit', 429);
        return LIST;
      },
      token: () => FAKE_TOKEN,
      sleep: async (ms) => {
        waits.push(ms);
      },
      onWait: () => {},
    });
    expect(r.ok).toBe(true);
    expect(waits).toEqual([30_000, 60_000]);
  });

  it('gives up after the last 429, and stops when cancelled', async () => {
    const limited = async (): Promise<unknown> => {
      throw new CaselistError('rate-limit', 429);
    };
    expect(await resolveBulkDownload('hsld25', { list: limited, sleep: async () => {}, maxTries: 2 })).toMatchObject({ ok: false, kind: 'rate-limit' });
    let cancel = false;
    const r = await resolveBulkDownload('hsld25', {
      list: limited,
      sleep: async () => {
        cancel = true;
      },
      cancelled: () => cancel,
    });
    expect(r).toMatchObject({ ok: false, kind: 'cancelled' });
  });
});

// ── the Sources tab ─────────────────────────────────────────────────────

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};

function statusWith(sources: CardLibraryStatus['sources']): CardLibraryStatus {
  return { ready: true, paused: false, busy: false, sources, cards: 0, unique: 0, diskBytes: 0 };
}

function fakeLibrary(st: CardLibraryStatus) {
  const calls: string[] = [];
  const client = {
    status: async () => st,
    download: async (req: { caselist: string; name: string; token?: string }) => {
      calls.push(`download ${req.caselist} ${req.name} ${req.token ?? ''}`);
      return { started: true };
    },
    cancelDownload: async (id: number) => {
      calls.push(`cancel ${id}`);
    },
    onStatus: () => () => {},
    onChanged: () => () => {},
  } as unknown as CardLibraryClient;
  return { client, calls };
}

describe('Sources tab: openCaselist rows', () => {
  it('signs in first, then downloads the newest file for that caselist', async () => {
    const { client, calls } = fakeLibrary(statusWith([]));
    let signedIn = false;
    const sources = mountCardLibrarySources({
      client: async () => client,
      caselist: {
        signedIn: () => signedIn,
        signIn: async () => (signedIn = true),
        resolve: (c) => resolveBulkDownload(c, { list: async () => LIST, token: () => FAKE_TOKEN }),
      },
    });
    document.body.append(sources.el);
    await flush();
    const row = document.querySelector<HTMLElement>('[data-caselist="hsld25"]')!;
    expect(row.querySelector('.pmd-card-library-source-status')!.textContent).toBe('Not downloaded');
    expect(document.querySelector('.pmd-card-library-caselist-signin')).not.toBeNull();
    row.querySelector<HTMLButtonElement>('.pmd-card-library-caselist-download')!.click();
    await flush();
    expect(signedIn).toBe(true);
    expect(calls).toEqual([`download hsld25 hsld25-all-2026-11-03.zip ${FAKE_TOKEN}`]);
    expect(document.querySelector('.pmd-card-library-caselist-message')!.textContent).toBe('Downloading hsld25-all-2026-11-03.zip.');
    sources.destroy();
  });

  it('shows progress with Cancel, and Update once downloaded', async () => {
    const base = { kind: 'caselist' as const, files: 0, filesDone: 0, filesFailed: 0, cards: 0, bytes: 0, addedAt: 1 };
    const { client, calls } = fakeLibrary(
      statusWith([
        { ...base, id: 4, label: 'hsld25', caselist: 'hsld25', fileName: 'hsld25-all-2026-11-03.zip', status: 'downloading', download: { got: 50_000_000, total: 200_000_000 } },
        { ...base, id: 5, label: 'hspolicy25', caselist: 'hspolicy25', fileName: 'hspolicy25-all-2026-11-03.zip', status: 'done', files: 10, filesDone: 10, cards: 99 },
      ]),
    );
    const sources = mountCardLibrarySources({ client: async () => client, caselist: { signedIn: () => true } });
    document.body.append(sources.el);
    await flush();
    const ld = document.querySelector<HTMLElement>('[data-caselist="hsld25"]')!;
    expect(ld.querySelector('.pmd-card-library-source-status')!.textContent).toBe('Downloading 25% (50 MB of 200 MB)');
    ld.querySelector<HTMLButtonElement>('.pmd-card-library-caselist-cancel')!.click();
    await flush();
    expect(calls).toEqual(['cancel 4']);
    const pol = document.querySelector<HTMLElement>('[data-caselist="hspolicy25"]')!;
    expect(pol.querySelector('.pmd-card-library-caselist-download')!.textContent).toBe('Update');
    expect(pol.querySelector('.pmd-card-library-source-status')!.textContent).toContain('hspolicy25-all-2026-11-03.zip');
    expect(document.querySelector('.pmd-card-library-caselist-signout')).not.toBeNull();
    sources.destroy();
  });
});

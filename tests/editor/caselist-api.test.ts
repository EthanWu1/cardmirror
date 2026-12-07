/**
 * openCaselist client against recorded-shape fixture JSON (built from
 * the API's OpenAPI doc and controllers; no real account involved).
 */
import { describe, expect, it, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  CaselistClient,
  CaselistError,
  caselistMessage,
  downloadPathFromHref,
  filenameFromDisposition,
  safeDownloadName,
  type FetchLike,
} from '../../src/editor/caselist/caselist-api.js';
import { readCaselists, readCites, readRounds, readSchools, readTeams } from '../../src/editor/caselist/caselist-model.js';
import {
  __setCaselistClientForTests,
  caselistClient,
  caselistSignIn,
  caselistSignOut,
  isCaselistSignedIn,
  onCaselistSessionChange,
} from '../../src/editor/caselist/caselist-session.js';

const FIX = resolve(process.cwd(), 'tests/editor/fixtures/caselist');
const fixture = (name: string): unknown => JSON.parse(readFileSync(resolve(FIX, `${name}.json`), 'utf8'));

interface Call {
  url: string;
  init: RequestInit | undefined;
}

function fakeFetch(routes: Record<string, () => Response>, calls: Call[] = []): FetchLike {
  return async (url, init) => {
    calls.push({ url, init });
    const path = url.replace('https://api.opencaselist.com/v1', '');
    const hit = Object.keys(routes).find((k) => path === k || path.startsWith(`${k}?`));
    if (!hit) return new Response(JSON.stringify({ message: 'Not found' }), { status: 404 });
    return routes[hit]!();
  };
}
const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

afterEach(() => __setCaselistClientForTests(null));

describe('CaselistClient', () => {
  it('logs in with the Tabroom email and password and returns only the token', async () => {
    const calls: Call[] = [];
    const client = new CaselistClient({ fetch: fakeFetch({ '/login': () => json(fixture('login'), 201) }, calls) });
    const login = await client.login(' debater@example.com ', 'pw');
    expect(login.token).toBe('0f3c1e2d4b5a69788796a5b4c3d2e1f0');
    expect(login.expiresAt).toBe(Date.parse('2026-12-21T18:00:00.000Z'));
    const body = JSON.parse(String(calls[0]!.init!.body));
    expect(body).toEqual({ username: 'debater@example.com', password: 'pw', remember: true });
    expect(calls[0]!.init!.credentials).toBe('omit');
    expect(calls[0]!.init!.method).toBe('POST');
  });

  it('a 401 at login is a wrong password, not an expired session', async () => {
    const client = new CaselistClient({ fetch: fakeFetch({ '/login': () => json({ message: 'Invalid' }, 401) }) });
    await expect(client.login('a@b.c', 'x')).rejects.toMatchObject({ kind: 'bad-login' });
  });

  it('sends the token as a Bearer header and reads every list', async () => {
    const calls: Call[] = [];
    const client = new CaselistClient({
      token: () => 'tok',
      fetch: fakeFetch(
        {
          '/caselists': () => json(fixture('caselists')),
          '/caselists/hspolicy25/schools': () => json(fixture('schools')),
          '/caselists/hspolicy25/schools/Harborview/teams': () => json(fixture('teams')),
          '/caselists/hspolicy25/schools/Harborview/teams/AvBe/rounds': () => json(fixture('rounds')),
          '/caselists/hspolicy25/schools/Harborview/teams/AvBe/cites': () => json(fixture('cites')),
        },
        calls,
      ),
    });
    const lists = readCaselists(await client.caselists());
    expect(lists.map((c) => c.slug)).toEqual(['hsld25', 'hspolicy25', 'hspolicy24']);
    expect(lists[1]).toMatchObject({ name: 'High School Policy 2025-26', archived: false, year: 2026 });
    expect(readSchools(await client.schools('hspolicy25')).map((s) => s.displayName)).toContain('Harborview Academy');
    const teams = readTeams(await client.teams('hspolicy25', 'Harborview'));
    expect(teams[0]).toEqual({ name: 'AvBe', displayName: 'Harborview AvBe', debaters: ['Ava Avery', 'Ben Becker'] });
    const rounds = readRounds(await client.rounds('hspolicy25', 'Harborview', 'AvBe'));
    expect(rounds).toHaveLength(4); // the side "X" row is dropped
    expect(rounds[0]).toMatchObject({ id: 5001, side: 'A', tournament: 'Glenbrooks', judge: 'Morgan Reyes' });
    const cites = readCites(await client.cites('hspolicy25', 'Harborview', 'AvBe'));
    expect(cites).toHaveLength(6);
    expect(calls[0]!.url).toContain('/caselists?archived=true');
    for (const c of calls) {
      expect((c.init!.headers as Record<string, string>)['Authorization']).toBe('Bearer tok');
      expect(c.init!.credentials).toBe('omit');
    }
  });

  it('encodes path segments', async () => {
    const calls: Call[] = [];
    const client = new CaselistClient({ token: () => 't', fetch: fakeFetch({}, calls) });
    await client.teams('hspolicy25', 'St. Mark/s').catch(() => {});
    expect(calls[0]!.url).toContain('/schools/St.%20Mark%2Fs/teams');
  });

  it('maps statuses to one calm error each', async () => {
    const cases: Array<[number, string]> = [
      [401, 'auth'],
      [403, 'forbidden'],
      [404, 'not-found'],
      [429, 'rate-limit'],
      [500, 'server'],
      [502, 'server'],
    ];
    for (const [status, kind] of cases) {
      let lost = 0;
      const client = new CaselistClient({
        token: () => 't',
        onAuthLost: () => lost++,
        fetch: fakeFetch({ '/caselists': () => json({ message: 'x' }, status) }),
      });
      const err = await client.caselists().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CaselistError);
      expect((err as CaselistError).kind).toBe(kind);
      expect((err as CaselistError).message).toBe(caselistMessage(kind as CaselistError['kind']));
      expect(lost).toBe(status === 401 ? 1 : 0);
    }
  });

  it('a network failure is "offline"; a non-JSON body is "bad-response"', async () => {
    const offline = new CaselistClient({
      token: () => 't',
      fetch: async () => {
        throw new TypeError('Failed to fetch');
      },
    });
    await expect(offline.caselists()).rejects.toMatchObject({ kind: 'offline' });
    const garbled = new CaselistClient({ token: () => 't', fetch: async () => new Response('<html>', { status: 200 }) });
    await expect(garbled.caselists()).rejects.toMatchObject({ kind: 'bad-response' });
    await expect(garbled.schools('x').then(readSchools)).rejects.toMatchObject({ kind: 'bad-response' });
  });

  it('without a token, asks for sign-in before touching the network', async () => {
    const calls: Call[] = [];
    const client = new CaselistClient({ fetch: fakeFetch({}, calls) });
    await expect(client.caselists()).rejects.toMatchObject({ kind: 'auth' });
    expect(calls).toHaveLength(0);
  });

  it('downloads a file and names it from Content-Disposition or the path', async () => {
    const bytes = new Uint8Array([0x50, 0x4b, 3, 4]);
    const client = new CaselistClient({
      token: () => 't',
      fetch: async (url) =>
        new Response(bytes, {
          status: 200,
          headers: url.includes('named') ? { 'Content-Disposition': 'attachment; filename="Neg Round 2.docx"' } : {},
        }),
    });
    const a = await client.download('hspolicy25/Harborview/AvBe/named.docx');
    expect(a.filename).toBe('Neg Round 2.docx');
    expect(Array.from(a.bytes)).toEqual([0x50, 0x4b, 3, 4]);
    const b = await client.download('hspolicy25/Harborview/AvBe/plain-file.docx');
    expect(b.filename).toBe('plain-file.docx');
  });

  it('runs requests one at a time', async () => {
    let active = 0;
    let peak = 0;
    const client = new CaselistClient({
      token: () => 't',
      fetch: async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 5));
        active--;
        return json([]);
      },
    });
    await Promise.all([client.caselists(), client.schools('a'), client.schools('b')]);
    expect(peak).toBe(1);
  });
});

describe('download links', () => {
  it('round-trips a path through the link the prep doc writes', () => {
    const client = new CaselistClient();
    const path = 'hspolicy25/Harborview/AvBe/hspolicy25-Harborview-AvBe-Aff-Glenbrooks-Round1.docx';
    expect(downloadPathFromHref(client.downloadUrl(path))).toBe(path);
  });

  it('ignores other hosts, paths and traversal', () => {
    expect(downloadPathFromHref('https://evil.example/v1/download?path=a.docx')).toBeNull();
    expect(downloadPathFromHref('http://api.opencaselist.com/v1/download?path=a.docx')).toBeNull();
    expect(downloadPathFromHref('https://api.opencaselist.com/v1/caselists')).toBeNull();
    expect(downloadPathFromHref('https://api.opencaselist.com/v1/download?path=../etc/passwd')).toBeNull();
    expect(downloadPathFromHref('not a url')).toBeNull();
  });

  it('makes a downloaded name safe and matches its extension to the bytes', () => {
    const zip = new Uint8Array([0x50, 0x4b, 3, 4]);
    const other = new Uint8Array([1, 2, 3]);
    expect(safeDownloadName('../../evil\\x.cmir-journal', zip)).toBe('x.docx');
    expect(safeDownloadName('Aff R1.docx', zip)).toBe('Aff R1.docx');
    expect(safeDownloadName('...hidden.flow', other)).toBe('hidden.cmir');
    expect(safeDownloadName('a\u0000b<c>.docx', zip)).toBe('a b c.docx');
    expect(safeDownloadName('x'.repeat(300) + '.docx', zip).length).toBeLessThanOrEqual(115);
    expect(safeDownloadName('', zip)).toBe('caselist-file.docx');
  });

  it('refuses "." and ".." as a path segment', async () => {
    const calls: Call[] = [];
    const client = new CaselistClient({ token: () => 't', fetch: fakeFetch({}, calls) });
    await expect(Promise.resolve().then(() => client.teams('hspolicy25', '..'))).rejects.toMatchObject({ kind: 'bad-response' });
    expect(calls).toHaveLength(0);
  });

  it('parses Content-Disposition forms', () => {
    expect(filenameFromDisposition("attachment; filename*=UTF-8''Aff%20R1.docx")).toBe('Aff R1.docx');
    expect(filenameFromDisposition('attachment; filename=plain.docx')).toBe('plain.docx');
    expect(filenameFromDisposition(null)).toBeNull();
  });
});

describe('session', () => {
  it('keeps only the token, in memory, and forgets it on sign-out or a 401', async () => {
    let status = 200;
    __setCaselistClientForTests({
      fetch: fakeFetch({
        '/login': () => json(fixture('login'), 201),
        '/caselists': () => json(status === 200 ? fixture('caselists') : { message: 'Not Authorized' }, status),
      }),
    });
    let changes = 0;
    const off = onCaselistSessionChange(() => changes++);
    expect(isCaselistSignedIn()).toBe(false);
    await caselistSignIn('debater@example.com', 'pw');
    expect(isCaselistSignedIn()).toBe(true);
    await caselistClient().caselists();
    status = 401;
    await expect(caselistClient().caselists()).rejects.toMatchObject({ kind: 'auth' });
    expect(isCaselistSignedIn()).toBe(false);
    await caselistSignIn('debater@example.com', 'pw');
    caselistSignOut();
    expect(isCaselistSignedIn()).toBe(false);
    expect(changes).toBe(4);
    off();
  });

  it('refuses an empty email or password without a request', async () => {
    const calls: Call[] = [];
    __setCaselistClientForTests({ fetch: fakeFetch({}, calls) });
    await expect(caselistSignIn('  ', 'pw')).rejects.toMatchObject({ kind: 'bad-login' });
    await expect(caselistSignIn('a@b.c', '')).rejects.toMatchObject({ kind: 'bad-login' });
    expect(calls).toHaveLength(0);
  });

  it('treats an expired token as signed out', async () => {
    __setCaselistClientForTests({
      fetch: fakeFetch({ '/login': () => json({ token: 'abc', expires: '2000-01-01T00:00:00.000Z' }, 201) }),
    });
    await caselistSignIn('a@b.c', 'pw');
    expect(isCaselistSignedIn()).toBe(false);
  });
});

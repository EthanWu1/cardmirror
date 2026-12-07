// @vitest-environment jsdom
/**
 * Prep Out / Import from Caselist dialogs against fixture JSON: the
 * type-ahead flow, building the doc, importing a file, and the calm
 * error paths (offline, 403, 429, sign-in expiring mid-dialog).
 */
import { describe, expect, it, afterEach, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { __setCaselistClientForTests, caselistSignIn, isCaselistSignedIn } from '../../src/editor/caselist/caselist-session.js';
import { openCaselistDialog, openCaselistLink, type CaselistAppDeps } from '../../src/editor/caselist/caselist-ui.js';
import { caselistMessage, type FetchLike } from '../../src/editor/caselist/caselist-api.js';
import { parseNative } from '../../src/index.js';
import { isRibbonCommandAvailable } from '../../src/editor/ribbon-availability.js';
import { __setLiteForTests } from '../../src/editor/lite.js';
import { settings } from '../../src/editor/settings.js';

const FIX = resolve(process.cwd(), 'tests/editor/fixtures/caselist');
const fixture = (name: string): unknown => JSON.parse(readFileSync(resolve(FIX, `${name}.json`), 'utf8'));
const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const BASE = '/caselists/hspolicy25/schools/Harborview/teams/AvBe';
let overrides: Record<string, () => Response> = {};
let calls: string[] = [];

const routes = (): Record<string, () => Response> => ({
  '/login': () => json(fixture('login'), 201),
  '/caselists': () => json(fixture('caselists')),
  '/caselists/hspolicy25/schools': () => json(fixture('schools')),
  '/caselists/hspolicy25/schools/Harborview/teams': () => json(fixture('teams')),
  [`${BASE}/rounds`]: () => json(fixture('rounds')),
  [`${BASE}/cites`]: () => json(fixture('cites')),
  '/download': () =>
    new Response(new Uint8Array([0x50, 0x4b, 3]), {
      status: 200,
      headers: { 'Content-Disposition': 'attachment; filename="Aff Blake R4.docx"' },
    }),
  ...overrides,
});

const fakeFetch: FetchLike = async (url) => {
  const path = url.replace('https://api.opencaselist.com/v1', '');
  calls.push(path);
  const table = routes();
  const hit = Object.keys(table).find((k) => path === k || path.startsWith(`${k}?`));
  return hit ? table[hit]!() : json({ message: 'Not found' }, 404);
};

const flush = async (n = 6): Promise<void> => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

interface Opened {
  filename: string;
  bytes: Uint8Array;
  dirty?: boolean;
}
function makeDeps(): { deps: CaselistAppDeps; opened: Opened[]; inserted: Opened[] } {
  const opened: Opened[] = [];
  const inserted: Opened[] = [];
  return {
    opened,
    inserted,
    deps: {
      openDocument: async (filename, bytes, opts) => {
        opened.push({ filename, bytes, dirty: opts?.dirty });
      },
      insertDocument: async (filename, bytes) => {
        inserted.push({ filename, bytes });
        return true;
      },
      hasActiveDocument: () => true,
    },
  };
}

const q = <T extends Element>(sel: string): T => document.querySelector<T>(sel)!;
const status = (): string => q('.pmd-caselist-main .pmd-caselist-status').textContent ?? '';
function type(input: HTMLInputElement, value: string): void {
  input.focus();
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}
function key(target: Element, k: string): void {
  target.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
}
const options = (): string[] =>
  [...document.querySelectorAll('.pmd-caselist-option .pmd-caselist-option-label')].map((e) => e.textContent ?? '');

async function pickTeam(): Promise<HTMLInputElement> {
  await flush();
  const input = q<HTMLInputElement>('input[role="combobox"]');
  type(input, 'harb');
  await flush();
  // The lone school's teams load, then show.
  expect(options()).toEqual(['Harborview Academy']);
  key(input, 'Enter'); // pick the school
  await flush();
  expect(options()).toEqual(['Harborview AvBe', 'Harborview CoDa']);
  key(input, 'Enter'); // pick AvBe
  await flush();
  return input;
}

beforeEach(async () => {
  overrides = {};
  calls = [];
  settings.set('caselistDefault', 'hspolicy25');
  __setCaselistClientForTests({ fetch: fakeFetch });
  await caselistSignIn('debater@example.com', 'pw');
});
afterEach(() => {
  key(document.body, 'Escape');
  document.body.innerHTML = '';
  __setCaselistClientForTests(null);
});

describe('Prep Out dialog', () => {
  it('types an opponent, previews their rounds, and opens a dirty prep doc', async () => {
    const { deps, opened } = makeDeps();
    openCaselistDialog('prep', deps);
    expect(q('.pmd-prepout-dialog')).toBeTruthy();
    await pickTeam();
    expect(status()).toBe('4 rounds disclosed (2 Aff, 2 Neg). Latest: Blake Quarters, Dec 6, 2025.');
    const build = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Build prep doc')!;
    expect(build.disabled).toBe(false);
    build.click();
    await flush();
    expect(opened).toHaveLength(1);
    expect(opened[0]!.filename).toBe('Prep - Harborview AvBe.cmir');
    expect(opened[0]!.dirty).toBe(true);
    const doc = parseNative(opened[0]!.bytes).doc;
    expect(doc.firstChild!.textContent).toBe('Prep Out: Harborview AvBe');
    expect(document.querySelector('.pmd-caselist-dialog')).toBeNull();
  });

  it('shows the sign-in form when signed out, then continues', async () => {
    __setCaselistClientForTests({ fetch: fakeFetch });
    expect(isCaselistSignedIn()).toBe(false);
    const { deps } = makeDeps();
    openCaselistDialog('prep', deps);
    const form = q<HTMLFormElement>('.pmd-caselist-signin');
    expect(q<HTMLElement>('.pmd-caselist-main').hidden).toBe(true);
    const [email, pass] = [...form.querySelectorAll('input')] as HTMLInputElement[];
    email!.value = 'debater@example.com';
    pass!.value = 'pw';
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    expect(pass!.value).toBe(''); // never left in the DOM
    await flush();
    expect(isCaselistSignedIn()).toBe(true);
    expect(q<HTMLElement>('.pmd-caselist-main').hidden).toBe(false);
  });

  it('a wrong password is one calm line', async () => {
    __setCaselistClientForTests({ fetch: fakeFetch });
    overrides['/login'] = () => json({ message: 'Invalid' }, 401);
    openCaselistDialog('prep', makeDeps().deps);
    const form = q<HTMLFormElement>('.pmd-caselist-signin');
    const [email, pass] = [...form.querySelectorAll('input')] as HTMLInputElement[];
    email!.value = 'a@b.c';
    pass!.value = 'nope';
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    await flush();
    expect(form.querySelector('.pmd-caselist-status')!.textContent).toBe(caselistMessage('bad-login'));
  });

  it('offline: says so and keeps the dialog open', async () => {
    const { deps, opened } = makeDeps();
    openCaselistDialog('prep', deps);
    await pickTeam();
    overrides[`${BASE}/cites`] = () => {
      throw new TypeError('Failed to fetch');
    };
    [...document.querySelectorAll('button')].find((b) => b.textContent === 'Build prep doc')!.click();
    await flush();
    expect(status()).toBe(caselistMessage('offline'));
    expect(q('.pmd-caselist-status-error')).toBeTruthy();
    expect(opened).toHaveLength(0);
    expect(document.querySelector('.pmd-caselist-dialog')).toBeTruthy();
  });

  it('403 and 429 each show their one line', async () => {
    overrides['/caselists/hspolicy25/schools'] = () => json({ message: 'Forbidden' }, 403);
    openCaselistDialog('prep', makeDeps().deps);
    await flush();
    expect(status()).toBe(caselistMessage('forbidden'));
    key(document.body, 'Escape');
    overrides['/caselists/hspolicy25/schools'] = () => json({ message: 'slow down' }, 429);
    openCaselistDialog('prep', makeDeps().deps);
    await flush();
    expect(status()).toBe(caselistMessage('rate-limit'));
  });

  it('an expired sign-in swaps to the sign-in form with a reason', async () => {
    openCaselistDialog('prep', makeDeps().deps);
    await pickTeam();
    overrides[`${BASE}/cites`] = () => json({ message: 'Not Authorized' }, 401);
    [...document.querySelectorAll('button')].find((b) => b.textContent === 'Build prep doc')!.click();
    await flush();
    expect(isCaselistSignedIn()).toBe(false);
    expect(q<HTMLElement>('.pmd-caselist-main').hidden).toBe(true);
    expect(q('.pmd-caselist-signin-host').textContent).toContain(caselistMessage('auth'));
  });

  it('editing the opponent after a pick clears it', async () => {
    openCaselistDialog('prep', makeDeps().deps);
    const input = await pickTeam();
    type(input, 'Harborview Av');
    const build = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Build prep doc')!;
    expect(build.disabled).toBe(true);
  });
});

describe('Import from Caselist dialog', () => {
  it('lists open-source docs newest first and opens or inserts one', async () => {
    const a = makeDeps();
    openCaselistDialog('import', a.deps);
    await pickTeam();
    const rows = [...document.querySelectorAll('.pmd-caselist-doc-row .pmd-checklist-label')].map((e) => e.textContent);
    expect(rows).toEqual(['Blake R4, Aff vs Lakemont SW', 'Glenbrooks R2, Neg vs Lakeside MR', 'Glenbrooks R1, Aff vs Brookfield KL']);
    [...document.querySelectorAll('button')].find((b) => b.textContent === 'Open as new doc')!.click();
    await flush();
    expect(a.opened).toEqual([{ filename: 'Aff Blake R4.docx', bytes: new Uint8Array([0x50, 0x4b, 3]), dirty: undefined }]);
    expect(calls.some((c) => c.startsWith('/download?path=hspolicy25%2FHarborview%2FAvBe%2Fhspolicy25-Harborview-AvBe-Aff-Blake-Round4.docx'))).toBe(true);

    const b = makeDeps();
    openCaselistDialog('import', b.deps);
    await pickTeam();
    [...document.querySelectorAll('button')].find((x) => x.textContent === 'Insert into this doc')!.click();
    await flush();
    expect(b.inserted.map((x) => x.filename)).toEqual(['Aff Blake R4.docx']);
  });

  it('a download over the rate limit says to wait', async () => {
    overrides['/download'] = () => json({ message: 'You can only download 10 files per minute.' }, 429);
    const { deps, opened } = makeDeps();
    openCaselistDialog('import', deps);
    await pickTeam();
    [...document.querySelectorAll('button')].find((b) => b.textContent === 'Open as new doc')!.click();
    await flush();
    expect(status()).toBe(caselistMessage('rate-limit'));
    expect(opened).toHaveLength(0);
  });
});

describe('prep doc links', () => {
  it('downloads and opens the linked file with the session', async () => {
    const { deps, opened } = makeDeps();
    await openCaselistLink('https://api.opencaselist.com/v1/download?path=hspolicy25%2Fx.docx', deps);
    expect(opened.map((o) => o.filename)).toEqual(['Aff Blake R4.docx']);
    await openCaselistLink('https://example.org/elsewhere', deps);
    expect(opened).toHaveLength(1);
  });
});

describe('availability', () => {
  it('hides the caselist commands in Lite', () => {
    expect(isRibbonCommandAvailable('prepOut')).toBe(true);
    expect(isRibbonCommandAvailable('importFromCaselist')).toBe(true);
    __setLiteForTests(true);
    try {
      expect(isRibbonCommandAvailable('prepOut')).toBe(false);
      expect(isRibbonCommandAvailable('importFromCaselist')).toBe(false);
    } finally {
      __setLiteForTests(null);
    }
  });
});

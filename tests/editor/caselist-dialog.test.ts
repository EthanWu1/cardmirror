// @vitest-environment jsdom
/**
 * Scout / Import from Caselist dialogs against fixture JSON: the
 * type-ahead flow, building the Scout doc for a team or a school,
 * stopping a school pull, importing a file, and the calm error paths
 * (offline, 403, 429, sign-in expiring mid-dialog). Fake fetch only.
 */
import { describe, expect, it, afterEach, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { __setCaselistClientForTests, caselistSignIn, isCaselistSignedIn } from '../../src/editor/caselist/caselist-session.js';
import { openCaselistDialog, openCaselistLink, type CaselistAppDeps } from '../../src/editor/caselist/caselist-ui.js';
import { openScoutDialog } from '../../src/editor/caselist/scout-ui.js';
import { caselistMessage, type FetchLike } from '../../src/editor/caselist/caselist-api.js';
import { parseNative } from '../../src/index.js';
import { isRibbonCommandAvailable } from '../../src/editor/ribbon-availability.js';
import { __setLiteForTests } from '../../src/editor/lite.js';
import { settings } from '../../src/editor/settings.js';
import { DownloadPacer, __setScoutPacerForTests } from '../../src/editor/caselist/scout-cards.js';

const FIX = resolve(process.cwd(), 'tests/editor/fixtures/caselist');
const fixture = (name: string): unknown => JSON.parse(readFileSync(resolve(FIX, `${name}.json`), 'utf8'));
const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const BASE = '/caselists/hspolicy25/schools/Harborview/teams/AvBe';
const CODA = '/caselists/hspolicy25/schools/Harborview/teams/CoDa';
const EMFO = '/caselists/hspolicy25/schools/Harborview/teams/EmFo';
let overrides: Record<string, () => Response> = {};
/** A request held until its promise resolves (to test Stop mid-pull). */
let gates: Record<string, Promise<void>> = {};
let calls: string[] = [];

const routes = (): Record<string, () => Response> => ({
  '/login': () => json(fixture('login'), 201),
  '/caselists': () => json(fixture('caselists')),
  '/caselists/hspolicy25/schools': () => json(fixture('schools')),
  '/caselists/hspolicy25/schools/Harborview/teams': () => json(fixture('teams')),
  [`${BASE}/rounds`]: () => json(fixture('rounds')),
  [`${BASE}/cites`]: () => json(fixture('cites')),
  [`${CODA}/rounds`]: () => json(fixture('rounds-coda')),
  [`${CODA}/cites`]: () => json(fixture('cites-coda')),
  [`${EMFO}/rounds`]: () => json([]),
  [`${EMFO}/cites`]: () => json([]),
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
  const gate = gates[path];
  if (gate) await gate;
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
  expect(options()).toEqual(['Harborview AvBe', 'Harborview CoDa', 'Harborview EmFo']);
  key(input, 'Enter'); // pick AvBe
  await flush();
  return input;
}

beforeEach(async () => {
  overrides = {};
  gates = {};
  calls = [];
  settings.set('caselistDefault', 'hspolicy25');
  __setCaselistClientForTests({ fetch: fakeFetch });
  // Scout's open-source downloads: no waiting between them under test.
  __setScoutPacerForTests(new DownloadPacer(100, 60_000, 0));
  await caselistSignIn('debater@example.com', 'pw');
});
afterEach(() => {
  key(document.body, 'Escape');
  document.body.innerHTML = '';
  __setCaselistClientForTests(null);
  __setScoutPacerForTests(null);
});

const button = (label: string): HTMLButtonElement =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === label)!;
const hints = (): string[] =>
  [...document.querySelectorAll('.pmd-caselist-option .pmd-caselist-option-hint')].map((e) => e.textContent ?? '');

async function search(text: string): Promise<HTMLInputElement> {
  await flush();
  const input = q<HTMLInputElement>('input[role="combobox"]');
  type(input, text);
  await flush();
  return input;
}

describe('Scout dialog', () => {
  it('finds a team by school + initials and opens one dirty doc for the side picked', async () => {
    const { deps, opened } = makeDeps();
    openScoutDialog(deps);
    expect(q('.pmd-scout-dialog')).toBeTruthy();
    const input = await search('harborview ab');
    // The school's teams load on their own, then rank.
    expect(options()[0]).toBe('Harborview AvBe');
    key(input, 'Enter');
    await flush();
    expect(status()).toBe('4 rounds disclosed (2 Aff, 2 Neg). Latest: Blake Quarters, Dec 6, 2025.');
    button('Neg').click();
    expect(button('Neg').getAttribute('aria-pressed')).toBe('true');
    button('Scout').click();
    await flush();
    expect(opened).toHaveLength(1);
    expect(opened[0]!.filename).toBe('Scout - Harborview AvBe - Neg.cmir');
    expect(opened[0]!.dirty).toBe(true);
    const doc = parseNative(opened[0]!.bytes).doc;
    expect(doc.firstChild!.type.name).toBe('table'); // the table straight away, no title lines
    expect(doc.textContent).not.toContain('Scout:');
    expect(doc.textContent).not.toContain('Heg is declining');
    expect(document.querySelector('.pmd-caselist-dialog')).toBeNull();
    // The topic used is remembered for next time.
    expect(settings.get('caselistDefault')).toBe('hspolicy25');
  });

  it('shows schools and teams together, labelled', async () => {
    openScoutDialog(makeDeps().deps);
    await search('Harborview');
    expect(options()).toEqual(['Harborview Academy', 'Harborview AvBe', 'Harborview CoDa', 'Harborview EmFo']);
    expect(hints()).toEqual(['School', 'Team', 'Team', 'Team']);
  });

  it('scouts a whole school one team at a time into one doc', async () => {
    const { deps, opened } = makeDeps();
    openScoutDialog(deps);
    const input = await search('Harborview');
    key(input, 'Enter'); // the school row is first
    await flush();
    expect(status()).toBe('Harborview Academy: 3 teams. Scout pulls them one at a time.');
    // The side picked last time (Neg, above) is kept for the session.
    expect(button('Neg').getAttribute('aria-pressed')).toBe('true');
    button('Both').click();
    calls = [];
    button('Scout').click();
    await flush(20);
    // One request at a time; a team with no rounds costs no cites request.
    // Then the open-source documents, newest first, one at a time.
    const dl = (team: string, rest: string): string =>
      `/download?path=${encodeURIComponent(`hspolicy25/Harborview/${team}/hspolicy25-Harborview-${team}-${rest}.docx`)}`;
    expect(calls).toEqual([
      `${BASE}/rounds`,
      `${BASE}/cites`,
      `${CODA}/rounds`,
      `${CODA}/cites`,
      `${EMFO}/rounds`,
      dl('AvBe', 'Aff-Blake-Round4'),
      dl('CoDa', 'Neg-Glenbrooks-Round3'),
      dl('AvBe', 'Neg-Glenbrooks-Round2'),
      dl('AvBe', 'Aff-Glenbrooks-Round1'),
    ]);
    expect(opened).toHaveLength(1);
    expect(opened[0]!.filename).toBe('Scout - Harborview Academy - Both sides.cmir');
    const doc = parseNative(opened[0]!.bytes).doc;
    expect(doc.firstChild!.type.name).toBe('table');
    expect(doc.textContent).not.toContain('Teams:');
    // The fake files are not Word documents: every round keeps its cite-entry
    // cards, and the note goes to a toast, not the document.
    expect(doc.textContent).not.toContain('Open-source');
    expect(document.querySelector('.pmd-toast')?.textContent).toMatch(/^Scout: 4 open-source documents could not be read \(/);
  });

  it('Stop ends a school pull without opening anything', async () => {
    let release = (): void => {};
    gates[`${CODA}/rounds`] = new Promise<void>((r) => (release = r));
    const { deps, opened } = makeDeps();
    openScoutDialog(deps);
    const input = await search('Harborview');
    key(input, 'Enter');
    await flush();
    button('Scout').click();
    await flush(10);
    expect(status()).toBe('Loading CoDa: 2 of 3 teams…');
    button('Stop').click();
    expect(status()).toBe('Stopped. Nothing was opened.');
    release();
    await flush(10);
    expect(opened).toHaveLength(0);
    expect(button('Cancel')).toBeTruthy();
    expect(button('Scout').disabled).toBe(false);
  });

  it('typing during a pull ends it and frees the buttons', async () => {
    let release = (): void => {};
    gates[`${CODA}/rounds`] = new Promise<void>((r) => (release = r));
    const { deps, opened } = makeDeps();
    openScoutDialog(deps);
    const input = await search('Harborview');
    key(input, 'Enter');
    await flush();
    button('Scout').click();
    await flush(10);
    expect(button('Stop')).toBeTruthy();
    type(input, 'Lake');
    expect(button('Cancel')).toBeTruthy();
    release();
    await flush(10);
    expect(opened).toHaveLength(0);
  });

  it('shows the sign-in form when signed out, then continues', async () => {
    __setCaselistClientForTests({ fetch: fakeFetch });
    expect(isCaselistSignedIn()).toBe(false);
    openScoutDialog(makeDeps().deps);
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
    openScoutDialog(makeDeps().deps);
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
    openScoutDialog(deps);
    key(await search('harborview avbe'), 'Enter');
    await flush();
    overrides[`${BASE}/cites`] = () => {
      throw new TypeError('Failed to fetch');
    };
    button('Scout').click();
    await flush();
    expect(status()).toBe(caselistMessage('offline'));
    expect(q('.pmd-caselist-status-error')).toBeTruthy();
    expect(opened).toHaveLength(0);
    expect(document.querySelector('.pmd-caselist-dialog')).toBeTruthy();
  });

  it('403 and 429 each show their one line', async () => {
    overrides['/caselists/hspolicy25/schools'] = () => json({ message: 'Forbidden' }, 403);
    openScoutDialog(makeDeps().deps);
    await flush();
    expect(status()).toBe(caselistMessage('forbidden'));
    key(document.body, 'Escape');
    overrides['/caselists/hspolicy25/schools'] = () => json({ message: 'slow down' }, 429);
    openScoutDialog(makeDeps().deps);
    await flush();
    expect(status()).toBe(caselistMessage('rate-limit'));
  });

  it('an expired sign-in swaps to the sign-in form with a reason', async () => {
    openScoutDialog(makeDeps().deps);
    key(await search('harborview avbe'), 'Enter');
    await flush();
    overrides[`${BASE}/cites`] = () => json({ message: 'Not Authorized' }, 401);
    button('Scout').click();
    await flush();
    expect(isCaselistSignedIn()).toBe(false);
    expect(q<HTMLElement>('.pmd-caselist-main').hidden).toBe(true);
    expect(q('.pmd-caselist-signin-host').textContent).toContain(caselistMessage('auth'));
  });

  it('editing the search after a pick clears it', async () => {
    openScoutDialog(makeDeps().deps);
    const input = await search('harborview avbe');
    key(input, 'Enter');
    await flush();
    expect(button('Scout').disabled).toBe(false);
    type(input, 'Harborview Av');
    expect(button('Scout').disabled).toBe(true);
  });

  it('policy has one topic a year: no Topic choice, and the season picker says Season', async () => {
    openScoutDialog(makeDeps().deps);
    const input = await search('harborview avbe');
    key(input, 'Enter');
    await flush(10);
    const labels = [...document.querySelectorAll('.pmd-scout-dialog .pmd-caselist-label')].map((l) => l.textContent);
    expect(labels).toContain('Season');
    expect(q<HTMLElement>('.pmd-scout-period').hidden).toBe(true);
  });

  it('LD: offers the topic periods, keeps a name, and scouts only the chosen period', async () => {
    const LD = '/caselists/hsld25/schools/Westfield/teams/JoLe';
    overrides['/caselists/hsld25/schools'] = () => json(fixture('ld-schools'));
    overrides['/caselists/hsld25/schools/Westfield/teams'] = () => json(fixture('ld-teams'));
    overrides[`${LD}/rounds`] = () => json(fixture('ld-rounds'));
    overrides[`${LD}/cites`] = () => json(fixture('ld-cites'));
    settings.set('caselistDefault', 'hsld25');
    settings.set('scoutTopicNames', {});
    const { deps, opened } = makeDeps();
    openScoutDialog(deps);
    const input = await search('westfield jole');
    key(input, 'Enter');
    await flush(12);
    const group = q<HTMLElement>('.pmd-scout-period');
    expect(group.hidden).toBe(false);
    const select = q<HTMLSelectElement>('.pmd-scout-period select');
    const opts = (): string[] => [...select.options].map((o) => o.textContent ?? '');
    expect(opts()).toEqual(['Jan–Feb · Space Col · Harvard, Emory', 'Sep–Oct · De-Ext · Grapevine, Valley', 'All topics']);
    expect(select.value).toBe('2025-3'); // newest by default

    // Rename the older period; the name is kept per caselist + period.
    select.value = '2025-1';
    select.dispatchEvent(new Event('change'));
    button('Rename').click();
    const name = q<HTMLInputElement>('.pmd-scout-period input');
    expect(name.hidden).toBe(false);
    name.value = 'De-ext';
    key(name, 'Enter');
    expect(name.hidden).toBe(true);
    expect(settings.get('scoutTopicNames')).toEqual({ 'hsld25:2025-1': 'De-ext' });
    expect(opts()[1]).toBe('De-ext (Sep–Oct) · Grapevine, Valley');
    expect(opened).toHaveLength(0); // Enter in the name box does not scout

    // Scout the newest period: only its rounds' positions.
    select.value = '2025-3';
    select.dispatchEvent(new Event('change'));
    calls = [];
    button('Scout').click();
    await flush(12);
    expect(calls).toEqual([]); // already gathered for the topic choice
    expect(opened).toHaveLength(1);
    const doc = parseNative(opened[0]!.bytes).doc;
    const blocks: string[] = [];
    doc.forEach((n) => {
      if (n.type.name === 'block') blocks.push(n.textContent);
    });
    expect(blocks).toEqual(['Space Col', 'Set Col K']);
    expect(doc.textContent).not.toContain('De-extinction');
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

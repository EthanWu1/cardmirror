/**
 * Scout's real cards: open-source documents downloaded (paced, capped,
 * deduped), read with the app's Word importer, and their cards placed
 * under the positions the cite entries name — formatting kept.
 *
 * Every .docx here is synthetic, built in the test from schema nodes and
 * exported with the app's own exporter. The client's fetch is mocked; no
 * request leaves the test and no real credentials or files are used.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Node as PMNode, Mark } from 'prosemirror-model';
import { schema } from '../../src/schema/index.js';
import { newHeadingId } from '../../src/schema/ids.js';
import { toDocx } from '../../src/export/index.js';
import { fromDocx } from '../../src/import/index.js';
import { parseNative, serializeNative } from '../../src/index.js';
import { readCites, readRounds, type CaselistRound } from '../../src/editor/caselist/caselist-model.js';
import { CaselistClient, CaselistError, type DownloadedFile } from '../../src/editor/caselist/caselist-api.js';
import { buildScoutDoc, gatherSchool, gatherTeam, type ScoutLoaders, type ScoutSide } from '../../src/editor/caselist/scout-doc.js';
import {
  authorYear,
  DownloadPacer,
  extractCards,
  pullOpenSourceDocs,
  type OpenSourcePull,
} from '../../src/editor/caselist/scout-cards.js';
import { newestFirst } from '../../src/editor/caselist/prep-out.js';

const FIX = resolve(process.cwd(), 'tests/editor/fixtures/caselist');
const fixture = (name: string): unknown => JSON.parse(readFileSync(resolve(FIX, `${name}.json`), 'utf8'));
const loaders: ScoutLoaders = {
  rounds: async () => readRounds(fixture('rounds')),
  cites: async () => readCites(fixture('cites')),
};
const NOW = new Date('2026-12-08T12:00:00Z');
const P1 = 'hspolicy25/Harborview/AvBe/hspolicy25-Harborview-AvBe-Aff-Glenbrooks-Round1.docx';
const P2 = 'hspolicy25/Harborview/AvBe/hspolicy25-Harborview-AvBe-Neg-Glenbrooks-Round2.docx';
const P4 = 'hspolicy25/Harborview/AvBe/hspolicy25-Harborview-AvBe-Aff-Blake-Round4.docx';

// ─── Synthetic Word files ─────────────────────────────────────────────

const N = schema.nodes;
const mk = (name: string, attrs?: Record<string, unknown>): Mark => schema.marks[name]!.create(attrs);
const t = (s: string, ...marks: Mark[]): PMNode => schema.text(s, marks);
const head = (type: 'pocket' | 'hat' | 'block', s: string): PMNode => N[type]!.create({ id: newHeadingId() }, [t(s)]);
function card(tag: string, author: string, rest: string, body: PMNode[]): PMNode {
  return N['card']!.create(null, [
    N['tag']!.create({ id: newHeadingId() }, [t(tag)]),
    N['cite_paragraph']!.create(null, [t(author, mk('cite_mark')), t(rest)]),
    N['card_body']!.create(null, body),
  ]);
}
const U = (): Mark => mk('underline_mark');
const H = (): Mark => mk('highlight', { color: 'cyan' });
const E = (): Mark => mk('emphasis_mark');

const carter = (): PMNode =>
  card('Hegemony is declining now', 'Carter 25', ' (Lena Carter, Professor of Security Studies, 3-4-2025)', [
    t('First words of the card '),
    t('show that primacy is', U()),
    t(' fading ', U(), H()),
    t('fast', E(), H()),
    t(' — read to the last words of the card'),
  ]);

async function affDoc(extra: PMNode[] = []): Promise<Uint8Array> {
  const doc = N['doc']!.create(null, [
    head('pocket', '1AC'),
    head('hat', 'Advantage 1 - Heg'),
    carter(),
    card('US alliances hold the line', 'Okafor 24', ' (Daniel Okafor, Senior Fellow, 6-1-2024)', [
      t('Alliance credibility is the key '),
      t('variable and it', U()),
      t(' restores deterrence'),
    ]),
    head('hat', 'Extensions'),
    card('Diplomacy fills the gap', 'Diaz 21', ' (Ana Diaz, 2021)', [t('Unrelated text '), t('about diplomacy', U(), H())]),
    ...extra,
  ]);
  return toDocx(doc);
}

async function negDoc(): Promise<Uint8Array> {
  const doc = N['doc']!.create(null, [
    head('pocket', '1NC'),
    head('hat', 'Spending DA'),
    card('Budget fights block new programs', 'Zed 19', ' (Pat Zed, 2019)', [t('Congress '), t('will not pay', U(), H())]),
  ]);
  return toDocx(doc);
}

/** A fetch that serves `files` by download path, records each request,
 *  and fails anything else. Never touches the network. */
function mockFetch(files: Record<string, Uint8Array | 'boom' | 'rate'>): { fetch: typeof fetch; paths: string[] } {
  const paths: string[] = [];
  const fn = async (input: string | URL | Request): Promise<Response> => {
    const url = new URL(String(input));
    expect(url.pathname).toBe('/v1/download');
    const path = url.searchParams.get('path')!;
    paths.push(path);
    const f = files[path];
    if (f === undefined || f === 'boom') return new Response('nope', { status: 500 });
    if (f === 'rate') return new Response('slow down', { status: 429 });
    return new Response(f.slice().buffer as ArrayBuffer, { status: 200, headers: { 'Content-Disposition': `attachment; filename="${path.split('/').pop()}"` } });
  };
  return { fetch: fn as typeof fetch, paths };
}

const noWait = (): DownloadPacer => new DownloadPacer(100, 60_000, 0);
const parse = (b: Uint8Array): Promise<PMNode> => fromDocx(b);

async function scout(side: ScoutSide, files: Record<string, Uint8Array | 'boom' | 'rate'>, maxDocs?: number) {
  const team = await gatherTeam({ name: 'AvBe', label: 'Harborview AvBe' }, side, loaders);
  const rounds = [...team.rounds].sort(newestFirst).map((round) => ({ round, team: '' }));
  const mock = mockFetch(files);
  const client = new CaselistClient({ fetch: mock.fetch, token: () => 'test-token' });
  const pull = (await pullOpenSourceDocs(rounds, {
    download: (p) => client.download(p),
    parse,
    pacer: noWait(),
    ...(maxDocs != null ? { maxDocs } : {}),
  }))!;
  const doc = buildScoutDoc({
    kind: 'team',
    subject: 'Harborview AvBe',
    side,
    caselistName: 'HS Policy',
    teams: [team],
    downloadUrl: (p) => client.downloadUrl(p),
    now: NOW,
    openSource: pull,
  });
  return { doc, pull, fetched: mock.paths };
}

/** One line per node; cards and analytics one line per child. */
function dump(doc: PMNode): string[] {
  const out: string[] = [];
  doc.forEach((node) => {
    const name = node.type.name;
    if (name === 'card' || name === 'analytic_unit') {
      node.forEach((c) => out.push(`  ${c.type.name}: ${c.textContent}`));
      return;
    }
    if (name === 'table') {
      node.forEach((row) => {
        const cells: string[] = [];
        row.forEach((c) => cells.push(c.textContent));
        out.push(`| ${cells.join(' | ')} |`);
      });
      return;
    }
    out.push(`${name}: ${node.textContent}`);
  });
  return out;
}

/** Lines from the Block named `name` up to the next heading of any kind. */
function section(doc: PMNode, name: string): string[] {
  const lines = dump(doc);
  const i = lines.indexOf(`block: ${name}`);
  if (i < 0) return [];
  const rest = lines.slice(i + 1);
  const end = rest.findIndex((l) => /^(pocket|hat|block):/.test(l));
  return end < 0 ? rest : rest.slice(0, end);
}

function marksOn(doc: PMNode, phrase: string): string[] {
  let found: string[] | null = null;
  doc.descendants((node) => {
    if (found) return false;
    if (node.isText && node.text!.includes(phrase)) found = node.marks.map((m) => m.type.name).sort();
    return true;
  });
  return found ?? [];
}

afterEach(() => {
  vi.useRealTimers();
});

// ─── Tests ────────────────────────────────────────────────────────────

describe('reading a document', () => {
  it('extracts cards with their headings, tag, cite and body', async () => {
    const cards = extractCards(await fromDocx(await affDoc()));
    expect(cards.map((c) => [c.headings.join(' › '), c.tag, c.cite.split(" (")[0]])).toEqual([
      ['1AC › Advantage 1 - Heg', 'Hegemony is declining now', 'Carter 25'],
      ['1AC › Advantage 1 - Heg', 'US alliances hold the line', 'Okafor 24'],
      ['1AC › Extensions', 'Diplomacy fills the gap', 'Diaz 21'],
    ]);
    expect(cards[0]!.body).toBe('First words of the card show that primacy is fading fast — read to the last words of the card');
  });

  it('reads author-year cites', () => {
    expect(authorYear('Carter 25 (Lena Carter…')).toBe('carter25');
    expect(authorYear("O'Neil et al. '19 (x)")).toBe('oneil19');
    expect(authorYear('Smith 2024')).toBe('smith24');
    expect(authorYear('All means all AND no subsets')).toBe('');
  });
});

describe('cards in the Scout doc', () => {
  it('puts real cards under their position with underline, emphasis and highlight kept', async () => {
    const aff = await affDoc();
    const { doc, fetched } = await scout('A', { [P1]: aff, [P4]: aff });
    // Formatting survives download → import → Scout doc → .cmir and back.
    const back = parseNative(serializeNative(doc)).doc;
    for (const d of [doc, back]) {
      expect(marksOn(d, 'show that primacy is')).toEqual(['underline_mark']);
      expect(marksOn(d, ' fading ')).toEqual(['highlight', 'underline_mark']);
      expect(marksOn(d, 'fast')).toEqual(['emphasis_mark', 'highlight']);
      expect(marksOn(d, 'Carter 25')).toContain('cite_mark');
    }
    // Same bytes under two paths: both fetched (distinct paths), read once.
    expect(fetched).toEqual([P4, P1]);

    const heg = section(doc, 'Heg');
    expect(heg).toContain('paragraph: From their open-source documents (2 cards)');
    expect(heg).toContain('  tag: Hegemony is declining now');
    expect(heg).toContain('  cite_paragraph: Carter 25 (Lena Carter, Professor of Security Studies, 3-4-2025)');
    // Matched on "Alliance credibility AND restores deterrence" despite a different tag.
    expect(heg).toContain('  tag: US alliances hold the line');
    // Each card once, read in both rounds.
    expect(heg.filter((l) => l === '  tag: Hegemony is declining now')).toHaveLength(1);
    expect(heg).toContain('paragraph: Read in 2 rounds: Blake R4, Glenbrooks R1');
    // Cite-entry cards the documents already show are not repeated; the
    // add-on card was not in the documents, so it stays as cite text.
    const cite = heg.indexOf('paragraph: From the cite entries (cards not in their documents)');
    expect(cite).toBeGreaterThan(heg.indexOf('  tag: US alliances hold the line'));
    expect(heg.slice(cite)).toEqual([
      'paragraph: From the cite entries (cards not in their documents)',
      'paragraph: Advantage 1 - Heg',
      '  tag: Add-on: Space',
      '  cite_paragraph: Nguyen 25 (Mai Nguyen, Analyst, "Orbital Deterrence," 9-9-2025)',
      '  card_body: Space assets AND war',
    ]);
    // The unmatched card goes to Other cards, under its doc headings.
    const lines = dump(doc);
    const other = lines.indexOf('pocket: Other cards from their documents');
    expect(other).toBeGreaterThan(lines.indexOf('pocket: Open-source documents'));
    expect(lines.slice(other)).toContain('hat: 1AC › Extensions');
    expect(lines.slice(other)).toContain('  tag: Diplomacy fills the gap');
    expect(lines[2]).toBe(
      'paragraph: Open-source documents: read 2 of 2 documents · 2 cards placed under their positions, 1 more under Other cards',
    );
    // Summary table and round reports are still there.
    expect(lines.some((l) => l.startsWith('| Position | Type | Times read | Last seen |'))).toBe(true);
    expect(lines).toContain('hat: Round reports');
  });

  it('matches by the document heading when tag and cite differ', async () => {
    const { doc } = await scout('N', { [P2]: await negDoc() });
    const da = section(doc, 'Spending DA');
    expect(da).toContain('  tag: Budget fights block new programs');
    expect(da).toContain('paragraph: From Glenbrooks R2');
    // Blake Quarters read it with no document: its cite entry stays.
    expect(da).toContain('paragraph: From the cite entries (cards not in their documents)');
    expect(da).toContain('  cite_paragraph: Baker 25 (Ruth Baker, Budget Analyst, 10-2-2025)');
    expect(marksOn(doc, 'will not pay')).toEqual(['highlight', 'underline_mark']);
  });

  it('falls back to the cite entries when a file is not a Word document', async () => {
    const { doc, pull } = await scout('N', { [P2]: new TextEncoder().encode('%PDF-1.4 not a docx') });
    expect(pull.docs[0]).toMatchObject({ status: 'failed', reason: 'not a Word (.docx) document' });
    const lines = dump(doc);
    expect(lines[2]).toBe(
      'paragraph: Open-source documents: read 0 of 1 document · not read: Glenbrooks R2 (not a Word (.docx) document), so those rounds show their cite entries',
    );
    const capk = section(doc, 'Cap K');
    expect(capk).toContain(
      'paragraph: Cite entry only for Glenbrooks R2: its open-source document was not read (not a Word (.docx) document).',
    );
    expect(capk).toContain('  tag: Capitalism is the root cause');
    expect(lines.some((l) => l.endsWith('Round2.docx (not read: not a Word (.docx) document)'))).toBe(true);
    expect(lines).not.toContain('pocket: Other cards from their documents');
  });

  it('a broken zip and a server error fall back too', async () => {
    const zipJunk = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4, 5]);
    const { pull } = await scout('A', { [P4]: zipJunk, [P1]: 'boom' });
    expect(pull.docs.map((d) => [d.status, d.reason])).toEqual([
      ['failed', 'the file could not be read'],
      ['failed', 'the download failed'],
    ]);
  });

  it('notes documents past the cap and keeps their cite text', async () => {
    const carterOnly = await toDocx(N['doc']!.create(null, [head('pocket', '1AC'), carter()]));
    const { doc, fetched, pull } = await scout('A', { [P1]: await affDoc(), [P4]: carterOnly }, 1);
    expect(fetched).toEqual([P4]);
    expect(pull.docs.map((d) => d.status)).toEqual(['ok', 'skipped']);
    const lines = dump(doc);
    expect(lines[2]).toContain('1 not downloaded (Scout reads at most 1 per search, newest first; all are linked at the end)');
    expect(lines.some((l) => l.endsWith('Round1.docx (not downloaded)'))).toBe(true);
    // Glenbrooks R1 was not downloaded: its "Plan solves" card stays as
    // cite text; its Carter card is the real one already shown.
    const heg = section(doc, 'Heg');
    expect(heg).toContain('paragraph: From the cite entries (cards not in their documents)');
    expect(heg).toContain('  tag: Plan solves');
    expect(heg.filter((l) => l.startsWith('  tag: Hegemony is declining now'))).toHaveLength(1);
  });

  it('without open-source documents the doc is as before', async () => {
    const team = await gatherTeam({ name: 'AvBe', label: 'Harborview AvBe' }, 'A', loaders);
    const base = { kind: 'team' as const, subject: 'X', side: 'A' as const, caselistName: 'HS Policy', teams: [team], downloadUrl: (p: string) => p, now: NOW };
    const plain = dump(buildScoutDoc(base));
    expect(dump(buildScoutDoc({ ...base, openSource: { docs: [], maxDocs: 8 } }))).toEqual(plain);
    expect(dump(buildScoutDoc({ ...base, openSource: null }))).toEqual(plain);
  });
});

describe('a school-wide scout', () => {
  const P3 = 'hspolicy25/Harborview/CoDa/hspolicy25-Harborview-CoDa-Neg-Glenbrooks-Round3.docx';
  const schoolLoaders: ScoutLoaders = {
    rounds: async (name) => readRounds(fixture(name === 'AvBe' ? 'rounds' : 'rounds-coda')),
    cites: async (name) => readCites(fixture(name === 'AvBe' ? 'cites' : 'cites-coda')),
  };
  const baker = async (): Promise<Uint8Array> =>
    toDocx(
      N['doc']!.create(null, [
        head('hat', '2NR'),
        card('Spending is on track now', 'Baker 25', ' (Ruth Baker, Budget Analyst, 10-2-2025)', [
          t('Deficit numbers are '),
          t('shrinking', U(), H()),
        ]),
      ]),
    );

  async function schoolScout(maxDocs?: number) {
    const teams = (await gatherSchool(
      [
        { name: 'AvBe', label: 'AvBe' },
        { name: 'CoDa', label: 'CoDa' },
      ],
      'N',
      schoolLoaders,
    ))!;
    const rounds = teams
      .flatMap((tm) => tm.rounds.map((round) => ({ round, team: tm.label })))
      .sort((a, b) => newestFirst(a.round, b.round));
    const mock = mockFetch({ [P2]: await baker(), [P3]: await baker() });
    const client = new CaselistClient({ fetch: mock.fetch, token: () => 'test-token' });
    const pull = (await pullOpenSourceDocs(rounds, {
      download: (p) => client.download(p),
      parse,
      pacer: noWait(),
      ...(maxDocs != null ? { maxDocs } : {}),
    }))!;
    const doc = buildScoutDoc({ kind: 'school', subject: 'Harborview Academy', side: 'N', caselistName: 'HS Policy', teams, downloadUrl: (p) => p, now: NOW, openSource: pull });
    return { doc, fetched: mock.paths };
  }

  it('merges the same card read by two teams and labels the teams', async () => {
    const { doc, fetched } = await schoolScout();
    expect(fetched).toEqual([P3, P2]);
    const da = section(doc, 'Spending DA');
    expect(da.filter((l) => l === '  tag: Spending is on track now')).toHaveLength(1);
    expect(da).toContain('paragraph: Read in 2 rounds: CoDa Glenbrooks R3, AvBe Glenbrooks R2');
    expect(marksOn(doc, 'shrinking')).toEqual(['highlight', 'underline_mark']);
  });

  it('applies the download cap across the whole school', async () => {
    const { doc, fetched } = await schoolScout(1);
    expect(fetched).toEqual([P3]);
    expect(dump(doc)[3]).toContain('1 not downloaded (Scout reads at most 1 per search');
  });
});

// ─── Downloading ──────────────────────────────────────────────────────

const round = (id: number, path: string): { round: CaselistRound; team: string } => ({
  round: { id, side: 'A', tournament: 'T', round: String(id), opponent: '', judge: '', report: '', opensource: path, video: '', disclosedAt: 1000 - id },
  team: '',
});
const okFile = (name: string): DownloadedFile => ({ filename: name, bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04, name.charCodeAt(0)]) });
const fakeParse = async (): Promise<PMNode> => N['doc']!.create(null, [N['paragraph']!.create()]);

describe('downloading open-source documents', () => {
  it('dedupes identical paths and identical files', async () => {
    const download = vi.fn(async (p: string) => (p === 'c' ? okFile('a') : okFile(p)));
    const parseSpy = vi.fn(fakeParse);
    const pull = (await pullOpenSourceDocs([round(1, 'a'), round(2, 'a'), round(3, 'b'), round(4, 'c'), round(5, '')], {
      download,
      parse: parseSpy,
      pacer: noWait(),
    }))!;
    expect(download.mock.calls.map((c) => c[0])).toEqual(['a', 'b', 'c']);
    expect(parseSpy).toHaveBeenCalledTimes(2); // 'c' has the same bytes as 'a'
    expect(pull.docs.map((d) => d.status)).toEqual(['ok', 'ok', 'ok', 'ok']);
  });

  it('paces downloads under the per-minute limit and caps them per search', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const at: number[] = [];
    const progress: string[] = [];
    const rounds = Array.from({ length: 12 }, (_, i) => round(i + 1, `p${i + 1}`));
    const run = pullOpenSourceDocs(rounds, {
      download: async (p) => {
        at.push(Date.now());
        return okFile(p);
      },
      parse: fakeParse,
      maxDocs: 10,
      pacer: new DownloadPacer(8, 60_000, 1_000),
      onProgress: (done, total, wait) => progress.push(wait > 0 ? `wait ${done + 1}/${total}` : `${done}/${total}`),
    });
    await vi.advanceTimersByTimeAsync(130_000);
    const pull = (await run)!;
    expect(at).toEqual([0, 1000, 2000, 3000, 4000, 5000, 6000, 7000, 60_000, 61_000]);
    for (let i = 8; i < at.length; i++) expect(at[i]! - at[i - 8]!).toBeGreaterThanOrEqual(60_000);
    expect(pull.docs.filter((d) => d.status === 'skipped')).toHaveLength(2);
    expect(progress).toContain('0/10');
    expect(progress).toContain('wait 9/10');
    expect(progress[progress.length - 1]).toBe('10/10');
  });

  it('can be cancelled between downloads, including while waiting', async () => {
    let stop = false;
    const download = vi.fn(async (p: string) => {
      stop = true;
      return okFile(p);
    });
    const res = await pullOpenSourceDocs([round(1, 'a'), round(2, 'b')], { download, parse: fakeParse, pacer: noWait(), cancelled: () => stop });
    expect(res).toBeNull();
    expect(download).toHaveBeenCalledTimes(1);

    vi.useFakeTimers();
    vi.setSystemTime(0);
    let cancelled = false;
    const dl = vi.fn(async (p: string) => okFile(p));
    const run = pullOpenSourceDocs([round(1, 'a'), round(2, 'b')], {
      download: dl,
      parse: fakeParse,
      pacer: new DownloadPacer(1, 60_000, 0),
      cancelled: () => cancelled,
    });
    await vi.advanceTimersByTimeAsync(2_000);
    cancelled = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await run).toBeNull();
    expect(dl).toHaveBeenCalledTimes(1);
  });

  it('stops downloading after openCaselist asks to slow down', async () => {
    const download = vi.fn(async (p: string) => {
      if (p === 'b') throw new CaselistError('rate-limit', 429);
      return okFile(p);
    });
    const pull = (await pullOpenSourceDocs([round(1, 'a'), round(2, 'b'), round(3, 'c')], {
      download,
      parse: fakeParse,
      pacer: noWait(),
    })) as OpenSourcePull;
    expect(download.mock.calls.map((c) => c[0])).toEqual(['a', 'b']);
    expect(pull.docs.map((d) => [d.status, d.reason ?? ''])).toEqual([
      ['ok', ''],
      ['failed', 'openCaselist asked us to slow down'],
      ['failed', 'openCaselist asked us to slow down'],
    ]);
  });
});

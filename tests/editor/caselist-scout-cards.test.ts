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
  openSourceNote,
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
  const doc = buildScoutDoc({ kind: 'team', side, teams: [team], openSource: pull });
  return { doc, pull, fetched: mock.paths };
}

/** One line per node; cards and analytics one line per child. */
function dump(doc: PMNode): string[] {
  const out: string[] = [];
  doc.forEach((node) => {
    const name = node.type.name;
    if (name === 'card' || name === 'analytic_unit') {
      node.forEach((c) => out.push(`  ${c.attrs['section'] ? 'section' : c.type.name}: ${c.textContent}`));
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

/** Lines from the Block named `name` up to the next heading (or the end). */
function section(doc: PMNode, name: string): string[] {
  const lines = dump(doc);
  const i = lines.indexOf(`block: ${name}`);
  if (i < 0) return [];
  const rest = lines.slice(i + 1);
  const end = rest.findIndex((l) => /^(pocket|hat|block):|^paragraph: $/.test(l));
  // Section labels are checked in caselist-scout-structure.test.ts.
  return (end < 0 ? rest : rest.slice(0, end)).filter((l) => !l.startsWith('  section: '));
}

/** Only the table, headings, cards and the trailing empty paragraph. */
function expectClean(doc: PMNode): void {
  expect(doc.firstChild!.type.name).toBe('table');
  doc.forEach((node, _o, i) => {
    if (i === 0) return;
    if (i === doc.childCount - 1) expect(node.type.name).toBe('paragraph');
    else if (node.type.name === 'analytic_unit') expect(node.firstChild!.attrs['section']).toBe(true);
    else expect(['pocket', 'hat', 'block', 'card']).toContain(node.type.name);
  });
  const text = dump(doc).join('\n');
  for (const s of ['Read in', 'From ', 'Other cards', 'Open-source', 'Round reports', 'Cite entry', 'judge', '.docx']) expect(text).not.toContain(s);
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
    expect(cards.map((c) => [c.headings.join(' › '), c.tag, c.cite.split(' (')[0]])).toEqual([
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
  it('puts only the real cards under their position, formatting kept', async () => {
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
    // Each card once (read in both rounds); "Plan solves" matched on its
    // "Alliance credibility AND restores deterrence" despite another tag.
    // No cite-entry cards beside real ones, no labels, no source lines.
    expect(section(doc, 'Hegemony')).toEqual([
      '  tag: Hegemony is declining now',
      '  cite_paragraph: Carter 25 (Lena Carter, Professor of Security Studies, 3-4-2025)',
      '  card_body: First words of the card show that primacy is fading fast — read to the last words of the card',
      '  tag: US alliances hold the line',
      '  cite_paragraph: Okafor 24 (Daniel Okafor, Senior Fellow, 6-1-2024)',
      '  card_body: Alliance credibility is the key variable and it restores deterrence',
    ]);
    expect(dump(doc)).toEqual(expect.arrayContaining(['pocket: AFF', 'hat: 1AC', 'block: Hegemony']));
    // The unmatched card is left out entirely.
    expect(dump(doc).join('\n')).not.toContain('Diplomacy fills the gap');
    expectClean(doc);
  });

  it('matches by the document heading when tag and cite differ', async () => {
    const { doc } = await scout('N', { [P2]: await negDoc() });
    expect(section(doc, 'Spending DA')).toEqual([
      '  tag: Budget fights block new programs',
      '  cite_paragraph: Zed 19 (Pat Zed, 2019)',
      '  card_body: Congress will not pay',
    ]);
    expect(marksOn(doc, 'will not pay')).toEqual(['highlight', 'underline_mark']);
    expectClean(doc);
  });

  it('uses the cite-entry cards when a file is not a Word document, and says so only in the note', async () => {
    const { doc, pull } = await scout('N', { [P2]: new TextEncoder().encode('%PDF-1.4 not a docx') });
    expect(pull.docs[0]).toMatchObject({ status: 'failed', reason: 'not a Word (.docx) document' });
    expect(section(doc, 'Cap K')).toEqual([
      '  tag: Capitalism is the root cause',
      '  cite_paragraph: Hollis 23 (Kai Hollis, Theorist, 2023)',
      '  card_body: Accumulation AND violence',
    ]);
    expectClean(doc);
    expect(openSourceNote(pull)).toBe(
      '1 open-source document could not be read (Glenbrooks R2: not a Word (.docx) document), so its round shows cite-entry cards',
    );
  });

  it('a broken zip and a server error fall back too', async () => {
    const zipJunk = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4, 5]);
    const { pull } = await scout('A', { [P4]: zipJunk, [P1]: 'boom' });
    expect(pull.docs.map((d) => [d.status, d.reason])).toEqual([
      ['failed', 'the file could not be read'],
      ['failed', 'the download failed'],
    ]);
  });

  it('caps downloads per search and notes the rest in the dialog note', async () => {
    const carterOnly = await toDocx(N['doc']!.create(null, [head('pocket', '1AC'), carter()]));
    const { doc, fetched, pull } = await scout('A', { [P1]: await affDoc(), [P4]: carterOnly }, 1);
    expect(fetched).toEqual([P4]);
    expect(pull.docs.map((d) => d.status)).toEqual(['ok', 'skipped']);
    expect(openSourceNote(pull)).toBe('1 older document was skipped (a school search reads the newest 1)');
    expect(section(doc, 'Hegemony').filter((l) => l.startsWith('  tag:'))).toEqual(['  tag: Hegemony is declining now']);
    expectClean(doc);
  });

  it('without open-source documents the doc is the cite-entry cards', async () => {
    const team = await gatherTeam({ name: 'AvBe', label: 'Harborview AvBe' }, 'A', loaders);
    const base = { kind: 'team' as const, side: 'A' as const, teams: [team] };
    const plain = dump(buildScoutDoc(base));
    expect(dump(buildScoutDoc({ ...base, openSource: { docs: [], maxDocs: 8 } }))).toEqual(plain);
    expect(dump(buildScoutDoc({ ...base, openSource: null }))).toEqual(plain);
    expect(openSourceNote({ docs: [], maxDocs: 8 })).toBe('');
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
    const doc = buildScoutDoc({ kind: 'school', side: 'N', teams, openSource: pull });
    return { doc, pull, fetched: mock.paths };
  }

  it('merges the same card read by two teams into one', async () => {
    const { doc, fetched } = await schoolScout();
    expect(fetched).toEqual([P3, P2]);
    expect(section(doc, 'Spending DA')).toEqual([
      '  tag: Spending is on track now',
      '  cite_paragraph: Baker 25 (Ruth Baker, Budget Analyst, 10-2-2025)',
      '  card_body: Deficit numbers are shrinking',
    ]);
    expect(marksOn(doc, 'shrinking')).toEqual(['highlight', 'underline_mark']);
    expect(dump(doc).filter((l) => l.startsWith('pocket'))).toEqual(['pocket: NEG']);
    expectClean(doc);
  });

  it('applies the download cap across the whole school', async () => {
    const { fetched, pull } = await schoolScout(1);
    expect(fetched).toEqual([P3]);
    expect(openSourceNote(pull)).toBe('1 older document was skipped (a school search reads the newest 1)');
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

  it('reads every document when no cap is given (a team search), with a time-left estimate', async () => {
    const download = vi.fn(async (p: string) => okFile(p));
    const etas: number[] = [];
    const rounds = Array.from({ length: 12 }, (_, i) => round(i + 1, `q${i + 1}`));
    const pull = (await pullOpenSourceDocs(rounds, {
      download,
      parse: fakeParse,
      pacer: noWait(),
      onProgress: (_d, _t, _w, eta) => etas.push(eta),
    }))!;
    expect(download).toHaveBeenCalledTimes(12);
    expect(pull.docs.every((d) => d.status === 'ok')).toBe(true);
    expect(pull.maxDocs).toBe(Infinity);
    expect(etas[0]).toBeGreaterThan(0);
    expect(etas[etas.length - 1]).toBe(0);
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

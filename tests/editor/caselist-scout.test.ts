/**
 * Scout: the one search box (schools and teams ranked together), the
 * default topic, side filtering, merging a school's teams, and the
 * document's shape — all from fixture JSON in the live API's row shapes.
 * No network: loaders are fixture-backed functions.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Node as PMNode } from 'prosemirror-model';
import {
  readCaselists,
  readCites,
  readRounds,
  readSchools,
  readTeams,
  type CaselistTeam,
} from '../../src/editor/caselist/caselist-model.js';
import { CaselistError } from '../../src/editor/caselist/caselist-api.js';
import {
  pickDefaultCaselist,
  scoutSearch,
  shortTeamLabel,
  teamInitials,
} from '../../src/editor/caselist/scout-search.js';
import {
  blockName,
  buildScoutDoc,
  gatherSchool,
  gatherTeam,
  scoutDocFilename,
  type ScoutLoaders,
  type ScoutSide,
  type ScoutTeamResult,
} from '../../src/editor/caselist/scout-doc.js';
import { parseNative, serializeNative } from '../../src/index.js';

const FIX = resolve(process.cwd(), 'tests/editor/fixtures/caselist');
const fixture = (name: string): unknown => JSON.parse(readFileSync(resolve(FIX, `${name}.json`), 'utf8'));

const schools = readSchools(fixture('schools'));
const teams = readTeams(fixture('teams'));
const harbor = schools.find((s) => s.name === 'Harborview')!;
const byTeam: Record<string, { rounds: unknown; cites: unknown }> = {
  AvBe: { rounds: fixture('rounds'), cites: fixture('cites') },
  CoDa: { rounds: fixture('rounds-coda'), cites: fixture('cites-coda') },
  EmFo: { rounds: [], cites: [] },
};
const calls: string[] = [];
const loaders: ScoutLoaders = {
  rounds: async (name) => {
    calls.push(`rounds:${name}`);
    return readRounds(byTeam[name]!.rounds);
  },
  cites: async (name) => {
    calls.push(`cites:${name}`);
    return readCites(byTeam[name]!.cites);
  },
};

const labels = (q: string, loaded: (s: { name: string }) => CaselistTeam[] | undefined): string[] =>
  scoutSearch(q, schools, loaded).suggestions.map((s) => `${s.kind}:${s.label}`);
const loadedHarbor = (s: { name: string }): CaselistTeam[] | undefined => (s.name === 'Harborview' ? teams : undefined);
const none = (): undefined => undefined;

describe('search', () => {
  it('ranks a typed school first, then its teams', () => {
    expect(labels('Harborview', loadedHarbor)).toEqual([
      'school:Harborview Academy',
      'team:Harborview AvBe',
      'team:Harborview CoDa',
      'team:Harborview EmFo',
    ]);
    expect(labels('harborview academy', loadedHarbor)[0]).toBe('school:Harborview Academy');
  });

  it('finds a team by school + initials, the way debaters say it', () => {
    expect(teamInitials(teams[0]!)).toBe('ab');
    expect(labels('Harborview AB', loadedHarbor)[0]).toBe('team:Harborview AvBe');
    expect(labels('harborview cd', loadedHarbor)[0]).toBe('team:Harborview CoDa');
    expect(labels('harborview coda', loadedHarbor)[0]).toBe('team:Harborview CoDa');
  });

  it('finds a team by a debater’s last name once its school is loaded', () => {
    expect(labels('becker', loadedHarbor)).toEqual(['team:Harborview AvBe']);
    expect(labels('becker', none)).toEqual([]);
  });

  it('asks for the teams of the school being typed', () => {
    expect(scoutSearch('harb', schools, none).wantTeamsOf).toBe(harbor);
    expect(scoutSearch('harborview ab', schools, none).wantTeamsOf).toBe(harbor);
    expect(scoutSearch('harborview ab', schools, loadedHarbor).wantTeamsOf).toBeNull();
    // Too short, or too many schools: no request.
    expect(scoutSearch('ha', schools, none).wantTeamsOf).toBeNull();
    // "lake" matches two schools: load the best one not loaded yet.
    expect(scoutSearch('lake', schools, none).wantTeamsOf?.name).toBe('Lakemont');
  });

  it('labels each row and handles empty or unmatched queries', () => {
    const m = scoutSearch('Harborview', schools, loadedHarbor);
    expect(m.suggestions[0]).toMatchObject({ kind: 'school', detail: 'CA · 3 teams' });
    expect(m.suggestions[1]).toMatchObject({ kind: 'team', detail: 'Ava Avery & Ben Becker' });
    expect(scoutSearch('', schools, loadedHarbor).suggestions).toEqual([]);
    expect(scoutSearch('zzz', schools, loadedHarbor).suggestions).toEqual([]);
  });

  it('shortens a team label to its code', () => {
    expect(shortTeamLabel(harbor, teams[0]!)).toBe('AvBe');
    expect(shortTeamLabel(harbor, { name: 'XyZz', displayName: 'Other School XyZz', debaters: [] })).toBe('XyZz');
  });
});

describe('default topic', () => {
  const lists = readCaselists(fixture('caselists'));
  it('keeps a remembered current caselist', () => {
    expect(pickDefaultCaselist(lists, 'hsld25')?.slug).toBe('hsld25');
  });
  it('moves an archived remembered caselist on to the current one for the same event', () => {
    expect(pickDefaultCaselist(lists, 'hspolicy24')?.slug).toBe('hspolicy25');
  });
  it('falls back to the newest current caselist', () => {
    expect(pickDefaultCaselist(lists, '')?.archived).toBe(false);
    expect(pickDefaultCaselist(lists, 'gone')?.slug).toBe(pickDefaultCaselist(lists, '')?.slug);
    expect(pickDefaultCaselist([], '')).toBeNull();
  });
});

async function team(side: ScoutSide): Promise<ScoutTeamResult> {
  return gatherTeam({ name: 'AvBe', label: 'Harborview AvBe' }, side, loaders);
}

async function school(side: ScoutSide): Promise<ScoutTeamResult[]> {
  const list = teams.map((t) => ({ name: t.name, label: shortTeamLabel(harbor, t) }));
  return (await gatherSchool(list, side, loaders))!;
}

/** The document as one line per node: "pocket: AFF", "hat: K", "tag: …". */
export function dump(doc: PMNode): string[] {
  const out: string[] = [];
  doc.forEach((node) => {
    const t = node.type.name;
    if (t === 'card' || t === 'analytic_unit') {
      node.forEach((child) => out.push(`  ${child.attrs['section'] ? 'section' : child.type.name}: ${child.textContent}`));
      return;
    }
    if (t === 'table') {
      node.forEach((row) => {
        const cells: string[] = [];
        row.forEach((c) => cells.push(c.textContent));
        out.push(`| ${cells.join(' | ')} |`);
      });
      return;
    }
    out.push(`${t}: ${node.textContent}`);
  });
  return out;
}
const headings = (doc: PMNode): string[] => dump(doc).filter((l) => /^(pocket|hat|block):/.test(l));

/** Text the clean layout must never put in the document. */
const NOISE = [
  /^paragraph: Scout:/,
  /Pulled .* from openCaselist/,
  /^paragraph: Teams:/,
  /Read \d+×/,
  /last seen/,
  /judge /,
  /Read in \d+ rounds/,
  /From their open-source documents/,
  /From the cite entries/,
  /Cite entry only/,
  /Version \d+ of/,
  /Round reports/,
  /Open-source documents/,
  /Other cards/,
  /\.docx/,
];
function expectClean(doc: PMNode): void {
  const lines = dump(doc).filter((l) => !l.startsWith('|'));
  for (const re of NOISE) expect(lines.filter((l) => re.test(l))).toEqual([]);
  // Under the headings, only cards (and the trailing empty paragraph).
  doc.forEach((node, _off, i) => {
    if (i === 0 || i === doc.childCount - 1) return;
    // Section labels (analytics marked as sections) group the cards.
    if (node.type.name === 'analytic_unit') expect(node.firstChild!.attrs['section']).toBe(true);
    else expect(['pocket', 'hat', 'block', 'card']).toContain(node.type.name);
  });
}

describe('side filter', () => {
  it('Aff keeps only aff rounds and positions, under one 1AC hat', async () => {
    const t = await team('A');
    expect(t.rounds.every((r) => r.side === 'A')).toBe(true);
    expect(t.cites.map((c) => c.id).sort()).toEqual([6001, 6002]);
    const doc = buildScoutDoc({ kind: 'team', side: 'A', teams: [t] });
    expect(headings(doc)).toEqual(['pocket: AFF', 'hat: 1AC', 'block: Hegemony']);
    expectClean(doc);
  });

  it('Neg has the neg types in order, blocks named "Name Type"', async () => {
    const t = await team('N');
    const doc = buildScoutDoc({ kind: 'team', side: 'N', teams: [t] });
    expect(headings(doc)).toEqual([
      'pocket: NEG',
      'hat: T',
      'block: Subsets T',
      'hat: K',
      'block: Cap K',
      'hat: CP',
      'block: States CP',
      'hat: DA',
      'block: Spending DA',
      'hat: Case',
      'block: Case',
    ]);
    expectClean(doc);
  });

  it('a team with no rounds on the side asked for costs one request', async () => {
    calls.length = 0;
    const t = await gatherTeam({ name: 'EmFo', label: 'EmFo' }, 'both', loaders);
    expect(t.status).toBe('none');
    expect(calls).toEqual(['rounds:EmFo']);
  });
});

describe('block names', () => {
  const name = (n: string, kind: Parameters<typeof blockName>[0]['kind'], side: 'A' | 'N' = 'N'): string => blockName({ name: n, kind, side });
  it('moves the type to the end and never doubles it', () => {
    expect(name('T - Subsets', 'T')).toBe('Subsets T');
    expect(name('Topicality: Substantial', 'T')).toBe('Substantial T');
    expect(name('Cap K', 'K')).toBe('Cap K');
    expect(name('Capitalism Kritik', 'K')).toBe('Capitalism K');
    expect(name('Set Col', 'K')).toBe('Set Col K');
    expect(name('States Counterplan', 'CP')).toBe('States CP');
    expect(name('Spending DA', 'DA')).toBe('Spending DA');
    expect(name('Elections Disad', 'DA')).toBe('Elections DA');
    expect(name('Condo Bad', 'Theory')).toBe('Condo Bad');
    expect(name('Case', 'Case')).toBe('Case');
    expect(name('Heg', 'Aff', 'A')).toBe('Heg');
  });
});

describe('team doc', () => {
  it('starts with the table and holds only cards under its blocks', async () => {
    const doc = buildScoutDoc({ kind: 'team', side: 'both', teams: [await team('both')] });
    expect(() => doc.check()).not.toThrow();
    const lines = dump(doc);
    expect(doc.firstChild!.type.name).toBe('table');
    expect(lines.slice(0, 2)).toEqual([
      '| Side | Position | Type | Times read | Last seen |',
      '| Aff | Hegemony | 1AC | 2 | Blake R4, Dec 5, 2025 |',
    ]);
    // Table names are the block names.
    expect(lines).toContain('| Neg | Subsets T | T | 1 | Glenbrooks R2, Nov 22, 2025 |');
    expect(lines).toContain('| Neg | States CP | CP | 1 | Blake Quarters, Dec 6, 2025 |');
    expect(lines).toContain('| Neg | Spending DA | DA | 2 | Blake Quarters, Dec 6, 2025 |');
    // Cards: tag, cite, text; a card in two versions appears once.
    const i = lines.indexOf('  tag: Spending is on track now');
    expect(lines.slice(i - 2, i + 3)).toEqual([
      'block: Spending DA',
      '  section: Uniqueness',
      '  tag: Spending is on track now',
      '  cite_paragraph: Baker 25 (Ruth Baker, Budget Analyst, 10-2-2025)',
      '  card_body: Deficit AND shrinking',
    ]);
    expect(lines.filter((l) => l === '  tag: Hegemony is declining now')).toHaveLength(1);
    expect(section(lines, 'Hegemony')).toEqual([
      '  tag: Hegemony is declining now',
      '  cite_paragraph: Carter 25 (Lena Carter, Professor of Security Studies, "The End of Primacy," Foreign Policy Review, 3-4-2025)',
      '  card_body: First words of the card AND last words of the card',
      '  tag: Add-on: Space',
      '  cite_paragraph: Nguyen 25 (Mai Nguyen, Analyst, "Orbital Deterrence," 9-9-2025)',
      '  card_body: Space assets AND war',
      '  tag: Plan solves',
      '  cite_paragraph: Okafor 24 (Daniel Okafor, Senior Fellow, "Alliances Reconsidered," 6-1-2024)',
      '  card_body: Alliance credibility AND restores deterrence',
    ]);
    expectClean(doc);
    expect(lines[lines.length - 1]).toBe('paragraph: ');
  });

  it('has no links (the open-source documents list is gone)', async () => {
    const doc = buildScoutDoc({ kind: 'team', side: 'both', teams: [await team('both')] });
    let links = 0;
    doc.descendants((node) => {
      for (const m of node.marks) if (m.type.name === 'link') links++;
      return true;
    });
    expect(links).toBe(0);
  });

  it('leaves out a position with no cards at all', async () => {
    const t = await team('N');
    const bare = { ...t, cites: [...t.cites, { id: 7001, roundId: 5003, title: 'Elections DA', cites: '' }] };
    const lines = dump(buildScoutDoc({ kind: 'team', side: 'N', teams: [bare] }));
    expect(lines.some((l) => l.includes('Elections'))).toBe(false);
  });

  it('survives a .cmir save and reopen', async () => {
    const doc = buildScoutDoc({ kind: 'team', side: 'both', teams: [await team('both')] });
    expect(parseNative(serializeNative(doc)).doc.textContent).toBe(doc.textContent);
  });

  it('says so when nothing is disclosed', () => {
    const doc = buildScoutDoc({ kind: 'team', side: 'N', teams: [{ label: 'Harborview EmFo', status: 'none', rounds: [], cites: [] }] });
    expect(() => doc.check()).not.toThrow();
    expect(dump(doc)).toEqual(['paragraph: Nothing disclosed on the Neg yet.', 'paragraph: ']);
  });

  it('makes a safe filename', () => {
    expect(scoutDocFilename('Harborview AvBe', 'N')).toBe('Scout - Harborview AvBe - Neg.cmir');
    expect(scoutDocFilename('A/B: "C"?', 'both')).toBe('Scout - A B C - Both sides.cmir');
    expect(scoutDocFilename('  ', 'A')).toBe('Scout - Opponent - Aff.cmir');
  });
});

/** Lines under the Block named `name`, up to the next heading. */
function section(lines: string[], name: string): string[] {
  const i = lines.indexOf(`block: ${name}`);
  if (i < 0) return [];
  const rest = lines.slice(i + 1);
  const end = rest.findIndex((l) => /^(pocket|hat|block):|^paragraph: $/.test(l));
  // Section labels are checked in caselist-scout-structure.test.ts.
  return (end < 0 ? rest : rest.slice(0, end)).filter((l) => !l.startsWith('  section: '));
}

describe('school doc', () => {
  it('fetches teams one at a time with progress, and lists a silent team', async () => {
    calls.length = 0;
    const progress: string[] = [];
    const list = teams.map((t) => ({ name: t.name, label: shortTeamLabel(harbor, t) }));
    const res = await gatherSchool(list, 'both', loaders, { onProgress: (d, n, l) => progress.push(`${d}/${n} ${l}`) });
    expect(progress).toEqual(['0/3 AvBe', '1/3 CoDa', '2/3 EmFo', '3/3 ']);
    expect(calls).toEqual(['rounds:AvBe', 'cites:AvBe', 'rounds:CoDa', 'cites:CoDa', 'rounds:EmFo']);
    expect(res!.map((t) => `${t.label}:${t.status}`)).toEqual(['AvBe:ok', 'CoDa:ok', 'EmFo:none']);
  });

  it('stops when cancelled', async () => {
    let n = 0;
    const list = teams.map((t) => ({ name: t.name, label: t.name }));
    const res = await gatherSchool(list, 'both', loaders, { onProgress: () => n++, cancelled: () => n >= 2 });
    expect(res).toBeNull();
  });

  it('lists a team that fails on its own, and stops on rate limits', async () => {
    const list = teams.map((t) => ({ name: t.name, label: t.name }));
    const flaky: ScoutLoaders = {
      ...loaders,
      rounds: async (name) => {
        if (name === 'CoDa') throw new CaselistError('not-found', 404);
        return loaders.rounds(name);
      },
    };
    const res = (await gatherSchool(list, 'both', flaky))!;
    expect(res.find((t) => t.label === 'CoDa')).toMatchObject({ status: 'error' });
    const limited: ScoutLoaders = {
      ...loaders,
      cites: async () => {
        throw new CaselistError('rate-limit', 429);
      },
    };
    await expect(gatherSchool(list, 'both', limited)).rejects.toMatchObject({ kind: 'rate-limit' });
  });

  it('merges a position read by several teams into one block', async () => {
    const doc = buildScoutDoc({ kind: 'school', side: 'both', teams: await school('both') });
    expect(() => doc.check()).not.toThrow();
    const lines = dump(doc);
    expect(lines[0]).toBe('| Side | Position | Type | Teams | Times read | Last seen |');
    expect(lines).toContain('| Neg | Spending DA | DA | AvBe, CoDa | 3 | Blake Quarters, Dec 6, 2025 |');
    expect(lines.filter((l) => l === 'block: Spending DA')).toHaveLength(1);
    // A title that was all round noise becomes that team's 1AC.
    expect(headings(doc)).toEqual([
      'pocket: AFF',
      'hat: 1AC',
      'block: Hegemony',
      'block: 1AC (CoDa)',
      'pocket: NEG',
      'hat: T',
      'block: Subsets T',
      'hat: Theory',
      'block: Conditionality Bad',
      'hat: K',
      'block: Capitalism K',
      'hat: CP',
      'block: States CP',
      'hat: DA',
      'block: Spending DA',
      'hat: Case',
      'block: Case',
    ]);
    // "Cap K" (AvBe) and "Capitalism Kritik" (CoDa) are one K with both
    // cards, named the one Scout way.
    expect(lines).toContain('| Neg | Capitalism K | K | CoDa, AvBe | 2 | Blake R2, Dec 4, 2025 |');
    expect(section(lines, 'Capitalism K').filter((l) => l.startsWith('  tag:'))).toEqual([
      "  tag: Cap causes the aff's harms",
      '  tag: Capitalism is the root cause',
    ]);
    expectClean(doc);
  });

  it('an Aff-only school search has only the AFF pocket', async () => {
    const doc = buildScoutDoc({ kind: 'school', side: 'A', teams: await school('A') });
    expect(headings(doc).filter((h) => h.startsWith('pocket'))).toEqual(['pocket: AFF']);
    expectClean(doc);
  });
});

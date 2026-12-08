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
import { CaselistClient, CaselistError } from '../../src/editor/caselist/caselist-api.js';
import {
  pickDefaultCaselist,
  scoutSearch,
  shortTeamLabel,
  teamInitials,
} from '../../src/editor/caselist/scout-search.js';
import {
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
const downloadUrl = (p: string): string => new CaselistClient().downloadUrl(p);
const NOW = new Date('2026-12-08T12:00:00Z');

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
      node.forEach((child) => out.push(`  ${child.type.name}: ${child.textContent}`));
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

describe('side filter', () => {
  it('Aff keeps only aff rounds and positions, and skips nothing it needs', async () => {
    const t = await team('A');
    expect(t.rounds.every((r) => r.side === 'A')).toBe(true);
    expect(t.cites.map((c) => c.id).sort()).toEqual([6001, 6002]);
    const doc = buildScoutDoc({ kind: 'team', subject: 'Harborview AvBe', side: 'A', caselistName: 'HS Policy', teams: [t], downloadUrl, now: NOW });
    expect(headings(doc)).toEqual(['pocket: AFF', 'hat: Affs', 'block: Heg', 'hat: Round reports', 'pocket: Open-source documents']);
  });

  it('Neg has the neg types in order: T, theory, K, CP, DA, case', async () => {
    const t = await team('N');
    const doc = buildScoutDoc({ kind: 'team', subject: 'Harborview AvBe', side: 'N', caselistName: 'HS Policy', teams: [t], downloadUrl, now: NOW });
    expect(headings(doc)).toEqual([
      'pocket: NEG',
      'hat: T',
      'block: T - Subsets',
      'hat: K',
      'block: Cap K',
      'hat: CP',
      'block: States Counterplan',
      'hat: DA',
      'block: Spending DA',
      'hat: Case',
      'block: Case',
      'hat: Round reports',
      'pocket: Open-source documents',
    ]);
  });

  it('a team with no rounds on the side asked for costs one request', async () => {
    calls.length = 0;
    const t = await gatherTeam({ name: 'EmFo', label: 'EmFo' }, 'both', loaders);
    expect(t.status).toBe('none');
    expect(calls).toEqual(['rounds:EmFo']);
  });
});

describe('team doc', () => {
  it('reads cleanly from top to bottom', async () => {
    const doc = buildScoutDoc({
      kind: 'team',
      subject: 'Harborview AvBe',
      side: 'both',
      caselistName: 'High School Policy 2025-26',
      teams: [await team('both')],
      downloadUrl,
      now: NOW,
    });
    expect(() => doc.check()).not.toThrow();
    const lines = dump(doc);
    expect(lines.slice(0, 4)).toEqual([
      'paragraph: Scout: Harborview AvBe – Both sides – High School Policy 2025-26',
      'paragraph: Pulled Dec 8, 2026 from openCaselist · 4 rounds (2 Aff, 2 Neg)',
      '| Side | Position | Type | Times read | Last seen |',
      '| Aff | Heg | Aff | 2 | Blake R4, Dec 5, 2025 |',
    ]);
    expect(lines).toContain('| Neg | Spending DA | DA | 2 | Blake Quarters, Dec 6, 2025 |');
    // A changed 1AC is two labelled versions; identical DA text is one.
    expect(lines.filter((l) => l.includes('Version'))).toEqual([
      'paragraph: Version 1 of 2: Blake R4',
      'paragraph: Version 2 of 2: Glenbrooks R1',
    ]);
    // Cards: tag, cite, text.
    const i = lines.indexOf('  tag: Spending is on track now');
    expect(lines.slice(i, i + 3)).toEqual([
      '  tag: Spending is on track now',
      '  cite_paragraph: Baker 25 (Ruth Baker, Budget Analyst, 10-2-2025)',
      '  card_body: Deficit AND shrinking',
    ]);
    // Who read it where.
    expect(lines).toContain('  analytic: Read 2× · last seen Blake Quarters, Dec 6, 2025');
    expect(lines).toContain('  card_body: Blake Quarters · vs Lakemont SW · judge Sam Ortiz');
    // Open-source links last, before the trailing empty paragraph.
    expect(lines[lines.length - 2]).toMatch(/^paragraph: Glenbrooks R1 \(Aff vs Brookfield KL\): hspolicy25-/);
    expect(lines[lines.length - 1]).toBe('paragraph: ');
  });

  it('links each open-source document to its download URL', async () => {
    const doc = buildScoutDoc({ kind: 'team', subject: 'X', side: 'both', caselistName: 'C', teams: [await team('both')], downloadUrl, now: NOW });
    const hrefs: string[] = [];
    doc.descendants((node) => {
      for (const m of node.marks) if (m.type.name === 'link') hrefs.push(String(m.attrs['href']));
      return true;
    });
    expect(hrefs).toHaveLength(3);
    for (const h of hrefs) expect(h.startsWith('https://api.opencaselist.com/v1/download?path=hspolicy25%2FHarborview')).toBe(true);
  });

  it('survives a .cmir save and reopen', async () => {
    const doc = buildScoutDoc({ kind: 'team', subject: 'X', side: 'both', caselistName: 'C', teams: [await team('both')], downloadUrl, now: NOW });
    expect(parseNative(serializeNative(doc)).doc.textContent).toBe(doc.textContent);
  });

  it('says so when nothing is disclosed', () => {
    const doc = buildScoutDoc({
      kind: 'team',
      subject: 'Harborview EmFo',
      side: 'N',
      caselistName: 'C',
      teams: [{ label: 'Harborview EmFo', status: 'none', rounds: [], cites: [] }],
      downloadUrl,
      now: NOW,
    });
    expect(() => doc.check()).not.toThrow();
    expect(dump(doc)).toEqual([
      'paragraph: Scout: Harborview EmFo – Neg – C',
      'paragraph: Pulled Dec 8, 2026 from openCaselist · 0 Neg rounds',
      'paragraph: Nothing disclosed on the Neg yet.',
      'paragraph: ',
    ]);
  });

  it('makes a safe filename', () => {
    expect(scoutDocFilename('Harborview AvBe', 'N')).toBe('Scout - Harborview AvBe - Neg.cmir');
    expect(scoutDocFilename('A/B: "C"?', 'both')).toBe('Scout - A B C - Both sides.cmir');
    expect(scoutDocFilename('  ', 'A')).toBe('Scout - Opponent - Aff.cmir');
  });
});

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

  it('merges a position read by several teams and says who read it', async () => {
    const doc = buildScoutDoc({
      kind: 'school',
      subject: 'Harborview Academy',
      side: 'both',
      caselistName: 'High School Policy 2025-26',
      teams: await school('both'),
      downloadUrl,
      now: NOW,
    });
    expect(() => doc.check()).not.toThrow();
    const lines = dump(doc);
    expect(lines[0]).toBe('paragraph: Scout: Harborview Academy – Both sides – High School Policy 2025-26');
    expect(lines[2]).toBe('paragraph: Teams: AvBe (4 rounds) · CoDa (3 rounds) · EmFo (no disclosure)');
    expect(lines[3]).toBe('| Side | Position | Type | Teams | Times read | Last seen |');
    expect(lines).toContain('| Neg | Spending DA | DA | AvBe, CoDa | 3 | Blake Quarters, Dec 6, 2025 |');
    // One block for the DA, not one per team.
    expect(lines.filter((l) => l === 'block: Spending DA')).toHaveLength(1);
    expect(lines).toContain('  analytic: Read 3× · last seen Blake Quarters, Dec 6, 2025 · by AvBe, CoDa');
    expect(lines).toContain('  card_body: CoDa · Glenbrooks R3 · vs Brookfield KL · judge Morgan Reyes');
    // A title that was all round noise becomes that team's 1AC.
    expect(lines).toContain('block: 1AC (CoDa)');
    expect(headings(doc)).toEqual([
      'pocket: AFF',
      'hat: Affs',
      'block: Heg',
      'block: 1AC (CoDa)',
      'hat: Round reports',
      'pocket: NEG',
      'hat: T',
      'block: T - Subsets',
      'hat: Theory',
      'block: Condo Bad',
      'hat: K',
      'block: Capitalism Kritik',
      'hat: CP',
      'block: States Counterplan',
      'hat: DA',
      'block: Spending DA',
      'hat: Case',
      'block: Case',
      'hat: Round reports',
      'pocket: Open-source documents',
    ]);
    // "Cap K" (AvBe) and "Capitalism Kritik" (CoDa) are one K, two versions.
    expect(lines).toContain('| Neg | Capitalism Kritik | K | CoDa, AvBe | 2 | Blake R2, Dec 4, 2025 |');
    expect(lines.filter((l) => l.includes('Version'))).toEqual([
      'paragraph: Version 1 of 2: Blake R4',
      'paragraph: Version 2 of 2: Glenbrooks R1',
      'paragraph: Version 1 of 2: CoDa, Blake R2',
      'paragraph: Version 2 of 2: AvBe, Glenbrooks R2',
    ]);
  });

  it('notes a team with no disclosure on the side asked for', async () => {
    const doc = buildScoutDoc({
      kind: 'school',
      subject: 'Harborview Academy',
      side: 'A',
      caselistName: 'C',
      teams: await school('A'),
      downloadUrl,
      now: NOW,
    });
    expect(dump(doc)[2]).toBe('paragraph: Teams: AvBe (2 rounds) · CoDa (1 round) · EmFo (no Aff disclosure)');
    expect(headings(doc).filter((h) => h.startsWith('pocket'))).toEqual(['pocket: AFF', 'pocket: Open-source documents']);
  });
});

/**
 * Prep Out: grouping arguments across rounds and building the prep doc,
 * from fixture JSON in the live API's row shapes.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Node as PMNode } from 'prosemirror-model';
import { readCites, readRounds, readSchools, readTeams } from '../../src/editor/caselist/caselist-model.js';
import {
  buildPrepDoc,
  citeNodes,
  classifyPosition,
  cleanTitle,
  displayName,
  groupPositions,
  looksLikeCite,
  positionKey,
  prepDocFilename,
} from '../../src/editor/caselist/prep-out.js';
import { matchOpponents, schoolPrefix } from '../../src/editor/caselist/opponent-match.js';
import { CaselistClient } from '../../src/editor/caselist/caselist-api.js';
import { serializeNative, parseNative } from '../../src/index.js';

const FIX = resolve(process.cwd(), 'tests/editor/fixtures/caselist');
const fixture = (name: string): unknown => JSON.parse(readFileSync(resolve(FIX, `${name}.json`), 'utf8'));
const rounds = readRounds(fixture('rounds'));
const cites = readCites(fixture('cites'));

describe('titles', () => {
  it('strips round noise and speech prefixes', () => {
    const blake = { tournament: 'Blake', opponent: 'Lakemont SW' };
    expect(cleanTitle('1AC - Heg Blake R4', blake)).toBe('1AC - Heg');
    expect(cleanTitle('Spending DA - Blake Quarters', blake)).toBe('Spending DA');
    expect(cleanTitle('Cap K vs Lakemont SW', blake)).toBe('Cap K');
    expect(cleanTitle('T - Subsets Round 3', blake)).toBe('T - Subsets');
    expect(displayName('1NC - Cap K')).toBe('Cap K');
    expect(displayName('1AC')).toBe('1AC');
    expect(positionKey('Spending Disadvantage')).toBe(positionKey('Spending DA'));
    expect(positionKey('States Counterplan')).toBe(positionKey('states CP'));
  });

  it('classifies positions', () => {
    expect(classifyPosition('1AC - Heg', 'A')).toBe('1AC');
    expect(classifyPosition('T - Subsets', 'N')).toBe('T');
    expect(classifyPosition('Condo Bad', 'N')).toBe('Theory');
    expect(classifyPosition('Cap K', 'N')).toBe('K');
    expect(classifyPosition('States Counterplan', 'N')).toBe('CP');
    expect(classifyPosition('Spending DA', 'N')).toBe('DA');
    expect(classifyPosition('Case', 'N')).toBe('Case');
    expect(classifyPosition('Framework', 'N')).toBe('Other');
  });

  it('recognises cite lines', () => {
    expect(looksLikeCite('Carter 25 (Lena Carter, Professor)')).toBe(true);
    expect(looksLikeCite('Smith et al. 2019, Journal')).toBe(true);
    expect(looksLikeCite("Okafor '24 – Senior Fellow")).toBe(true);
    expect(looksLikeCite('Hegemony is declining now')).toBe(false);
    expect(looksLikeCite('50 states uniformly should do the plan')).toBe(false);
  });
});

describe('grouping across rounds', () => {
  const groups = groupPositions(rounds, cites);

  it('groups the same 1AC across tournaments as versions of one position', () => {
    expect(groups.A.map((p) => p.name)).toEqual(['Heg']);
    const heg = groups.A[0]!;
    expect(heg.kind).toBe('1AC');
    expect(heg.readings.map((r) => r.round.tournament)).toEqual(['Blake', 'Glenbrooks']); // newest first
    expect(heg.versions).toHaveLength(2); // the add-on changed the text
    expect(heg.last.id).toBe(5004);
  });

  it('splits a bare "1NC" entry at its headings and merges repeats', () => {
    const byName = new Map(groups.N.map((p) => [p.name, p]));
    expect([...byName.keys()].sort()).toEqual(['Cap K', 'Case', 'Spending DA', 'States Counterplan', 'T - Subsets'].sort());
    const da = byName.get('Spending DA')!;
    expect(da.readings).toHaveLength(2);
    expect(da.versions).toHaveLength(1); // identical text read twice
    expect(da.last.tournament).toBe('Blake');
    expect(byName.get('Cap K')!.readings).toHaveLength(1);
  });

  it('orders neg positions T, theory, K, CP, DA, case', () => {
    expect(groups.N.map((p) => p.kind)).toEqual(['T', 'K', 'CP', 'DA', 'Case']);
  });

  it('ignores cites whose round is missing', () => {
    const all = [...groups.A, ...groups.N].flatMap((p) => p.readings.map((r) => r.round.id));
    expect(all).not.toContain(9999);
  });
});

describe('cite text to nodes', () => {
  it('turns #### tags into cards with cite lines and text', () => {
    const nodes = citeNodes('## Advantage 1\n#### Tag one\nCarter 25 (Prof)\nFirst AND last\n#### Tag two\nOkafor 24 (Fellow)');
    expect(nodes.map((n) => n.type.name)).toEqual(['block', 'card', 'card']);
    const card = nodes[1]!;
    expect(card.child(0).type.name).toBe('tag');
    expect(card.child(0).textContent).toBe('Tag one');
    expect(card.child(1).type.name).toBe('cite_paragraph');
    expect(card.child(2).type.name).toBe('card_body');
  });

  it('pairs a plain line with the cite under it when there are no tags', () => {
    const nodes = citeNodes('50 states should do the plan\nPerez 24 (Ana Perez)\nStates AND solve\n\nA stray note');
    expect(nodes.map((n) => n.type.name)).toEqual(['card', 'paragraph']);
    expect(nodes[0]!.childCount).toBe(3);
  });

  it('strips markdown emphasis and HTML', () => {
    const nodes = citeNodes('#### **Bold** tag <b>x</b>\nSmith 20 &amp; co');
    expect(nodes[0]!.child(0).textContent).toBe('Bold tag x');
    expect(nodes[0]!.child(1).textContent).toBe('Smith 20 & co');
  });

  it('handles empty text', () => {
    expect(citeNodes('')).toEqual([]);
    expect(citeNodes('\n\n  \n')).toEqual([]);
  });
});

function outline(doc: PMNode): string[] {
  const out: string[] = [];
  doc.forEach((node) => {
    if (['pocket', 'hat'].includes(node.type.name)) out.push(`${node.type.name}:${node.textContent}`);
  });
  return out;
}

describe('buildPrepDoc', () => {
  const client = new CaselistClient();
  const doc = buildPrepDoc({
    teamLabel: 'Harborview AvBe',
    caselistName: 'High School Policy 2025-26',
    rounds,
    cites,
    downloadUrl: (p) => client.downloadUrl(p),
    now: new Date('2026-12-07T12:00:00Z'),
  });

  it('is a valid document', () => {
    expect(() => doc.check()).not.toThrow();
  });

  it('has a Pocket per side, a Hat per position and round reports', () => {
    expect(outline(doc)).toEqual([
      'pocket:AFF',
      'hat:Heg',
      'hat:Round reports',
      'pocket:NEG',
      'hat:T - Subsets',
      'hat:Cap K',
      'hat:States Counterplan',
      'hat:Spending DA',
      'hat:Case',
      'hat:Round reports',
    ]);
  });

  it('starts with a title, a stats line and the summary table', () => {
    expect(doc.child(0).textContent).toBe('Prep Out: Harborview AvBe');
    expect(doc.child(1).textContent).toBe(
      'High School Policy 2025-26 on openCaselist · pulled Dec 7, 2026 · 4 rounds (2 Aff, 2 Neg)',
    );
    const table = doc.child(2);
    expect(table.type.name).toBe('table');
    const rows: string[][] = [];
    table.forEach((row) => {
      const cells: string[] = [];
      row.forEach((c) => cells.push(c.textContent));
      rows.push(cells);
    });
    expect(rows[0]).toEqual(['Side', 'Position', 'Type', 'Read', 'Last seen']);
    expect(rows).toContainEqual(['Neg', 'Spending DA', 'DA', '2×', 'Blake Quarters, Dec 6, 2025']);
    expect(rows).toContainEqual(['Aff', 'Heg', '1AC', '2×', 'Blake R4, Dec 5, 2025']);
  });

  it('links each open-source document to its download URL', () => {
    const hrefs: string[] = [];
    doc.descendants((node) => {
      for (const m of node.marks) if (m.type.name === 'link') hrefs.push(String(m.attrs['href']));
      return true;
    });
    const top = hrefs.filter((h, i) => hrefs.indexOf(h) === i);
    expect(top).toHaveLength(3);
    for (const h of top) expect(h.startsWith('https://api.opencaselist.com/v1/download?path=hspolicy25%2FHarborview')).toBe(true);
  });

  it('writes round reports as analytics, newest first', () => {
    const reports: string[] = [];
    doc.forEach((node) => {
      if (node.type.name === 'analytic_unit' && node.firstChild!.textContent.includes('judge')) {
        reports.push(node.firstChild!.textContent);
      }
    });
    expect(reports.some((r) => r.startsWith('Blake Quarters · vs Lakemont SW · judge Sam Ortiz'))).toBe(true);
    expect(reports.some((r) => r.startsWith('Glenbrooks R1 · vs Brookfield KL · judge Morgan Reyes'))).toBe(true);
  });

  it('labels versions when a position changed', () => {
    const blocks: string[] = [];
    doc.forEach((node) => {
      if (node.type.name === 'block' && node.textContent.startsWith('Version')) blocks.push(node.textContent);
    });
    expect(blocks).toEqual(['Version 1: Blake R4', 'Version 2: Glenbrooks R1']);
  });

  it('survives a .cmir save and reopen', () => {
    const back = parseNative(serializeNative(doc)).doc;
    expect(back.textContent).toBe(doc.textContent);
  });

  it('says so when a side has no rounds', () => {
    const affOnly = buildPrepDoc({
      teamLabel: 'X',
      caselistName: 'C',
      rounds: rounds.filter((r) => r.side === 'A'),
      cites: [],
      downloadUrl: () => 'https://api.opencaselist.com/v1/download?path=x',
      now: new Date(0),
    });
    expect(affOnly.textContent).toContain('No Neg rounds disclosed.');
    expect(affOnly.textContent).toContain('No cites disclosed yet.');
    expect(() => affOnly.check()).not.toThrow();
  });

  it('makes a safe filename', () => {
    expect(prepDocFilename('Harborview AvBe')).toBe('Prep - Harborview AvBe.cmir');
    expect(prepDocFilename('A/B: "C"?')).toBe('Prep - A B C.cmir');
    expect(prepDocFilename('   ')).toBe('Prep - Opponent.cmir');
  });
});

describe('opponent type-ahead', () => {
  const schools = readSchools(fixture('schools'));
  const teams = readTeams(fixture('teams'));
  const harbor = schools.find((s) => s.name === 'Harborview')!;
  const loaded = (s: { name: string }) => (s.name === 'Harborview' ? teams : undefined);
  const none = () => undefined;

  it('matches schools by word prefix, best first', () => {
    const m = matchOpponents('lake', schools, none);
    expect(m.suggestions.map((s) => s.label)).toEqual(['Lakemont North', 'Lakeside Prep']);
    expect(m.wantTeamsOf).toBeNull();
    expect(matchOpponents('', schools, none).suggestions).toEqual([]);
    expect(matchOpponents('zzz', schools, none).suggestions).toEqual([]);
  });

  it('asks for a lone match’s teams', () => {
    const m = matchOpponents('harb', schools, none);
    expect(m.suggestions.map((s) => s.label)).toEqual(['Harborview Academy']);
    expect(m.wantTeamsOf).toBe(harbor);
  });

  it('lists a school’s teams once its name is typed', () => {
    expect(schoolPrefix('Harborview Academy co', schools)).toEqual({ school: harbor, rest: 'co' });
    expect(matchOpponents('harborview ', schools, none).wantTeamsOf).toBe(harbor);
    const all = matchOpponents('Harborview', schools, loaded);
    expect(all.suggestions.map((s) => s.label)).toEqual(['Harborview AvBe', 'Harborview CoDa']);
    const one = matchOpponents('harborview dana', schools, loaded);
    expect(one.suggestions.map((s) => s.label)).toEqual(['Harborview CoDa']);
    expect(one.suggestions[0]).toMatchObject({ kind: 'team', detail: 'Cole Cohen & Dana Davis' });
  });
});

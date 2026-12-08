/**
 * Grouping arguments across rounds (prep-out.ts) and the opponent
 * type-ahead used by Import from Caselist, from fixture JSON in the live
 * API's row shapes. The Scout document is tested in caselist-scout.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { readCites, readRounds, readSchools, readTeams } from '../../src/editor/caselist/caselist-model.js';
import {
  citeNodes,
  classifyPosition,
  cleanTitle,
  displayName,
  groupPositions,
  looksLikeCite,
  positionKey,
} from '../../src/editor/caselist/prep-out.js';
import { matchOpponents, schoolPrefix } from '../../src/editor/caselist/opponent-match.js';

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

  it('strips speech words, side words and answer prefixes from names', () => {
    const glen = { tournament: 'Glenbrooks', opponent: 'Brookfield KL' };
    expect(cleanTitle('2NR - Spending DA (vs Brookfield KL)', glen)).toBe('2NR - Spending DA');
    expect(cleanTitle('Glenbrooks Round 1', glen)).toBe('');
    expect(cleanTitle('Cap K - Glenbrooks Doubles -', glen)).toBe('Cap K');
    expect(displayName('2NR - Spending DA')).toBe('Spending DA');
    expect(displayName('1NC Cap K')).toBe('Cap K');
    expect(displayName('Cap K (2NR)')).toBe('Cap K');
    expect(displayName('Neg - 1NC - Cap K')).toBe('Cap K');
    expect(displayName('AT: Cap K')).toBe('Cap K');
    expect(displayName('A2 Condo')).toBe('Condo');
    expect(displayName('2ac')).toBe('2AC');
    expect(displayName('neg')).toBe('Neg');
    // Words that only look like speech names stay.
    expect(displayName('Turnc Aff')).toBe('Turnc Aff');
    expect(displayName('Space Mining Aff')).toBe('Space Mining Aff');
    expect(positionKey('Heg Advantage')).toBe(positionKey('Heg Adv'));
  });

  it('keeps real words that look like noise', () => {
    expect(displayName('Neg flex')).toBe('Neg flex');
    expect(displayName('Aff - Heg')).toBe('Heg');
    expect(cleanTitle('Plessy v. Ferguson K')).toBe('Plessy v. Ferguson K');
    expect(cleanTitle('Ukraine DA UK R2', { tournament: 'UK', opponent: '' })).toBe('Ukraine DA');
  });

  it('files aff answers under the type they answer', () => {
    const round = { ...rounds.find((r) => r.side === 'A')! };
    const g = groupPositions([round], [{ id: 1, roundId: round.id, title: '2AC - T - Subsets', cites: '#### We meet\nSmith 20 (x)\nText' }]);
    expect(g.A.map((p) => `${p.kind}:${p.name}`)).toEqual(['T:T - Subsets']);
  });

  it('does not cut long card lines', () => {
    const long = `${'word '.repeat(4000)}end **bold** *it*`;
    const nodes = citeNodes(`#### Tag\nSmith 20 (x)\n${long}`);
    const body = nodes[0]!.child(2).textContent;
    expect(body.endsWith('end bold it')).toBe(true);
    expect(body.length).toBeGreaterThan(19000);
  });

  it('classifies aff-side positions', () => {
    expect(classifyPosition('Heg', 'A')).toBe('Aff');
    expect(classifyPosition('Space Mining Aff', 'A')).toBe('Aff');
    expect(classifyPosition('Add-on: Space', 'A')).toBe('Add-on');
    expect(classifyPosition('Cap K', 'A')).toBe('K');
    expect(classifyPosition('Condo', 'A')).toBe('Theory');
    expect(classifyPosition('2AC', 'A')).toBe('Other');
  });

  it('classifies positions', () => {
    expect(classifyPosition('1AC - Heg', 'A')).toBe('Aff');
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
    expect(heg.kind).toBe('Aff');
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
    expect(all.suggestions.map((s) => s.label)).toEqual(['Harborview AvBe', 'Harborview CoDa', 'Harborview EmFo']);
    const one = matchOpponents('harborview dana', schools, loaded);
    expect(one.suggestions.map((s) => s.label)).toEqual(['Harborview CoDa']);
    expect(one.suggestions[0]).toMatchObject({ kind: 'team', detail: 'Cole Cohen & Dana Davis' });
  });
});

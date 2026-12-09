/**
 * Scout's one heading vocabulary: three teams write their documents three
 * different ways ("Links", "L - spending", "Link Ext"; "Adv 1 -
 * Hegemony", "Advantage One: Extinction", "Warming Adv"), and every block
 * of a type still reads the same sections in the same fixed order, with
 * leftovers in "Other", no empty or repeated sections, and no raw odd
 * heading. Also: merging across two documents, noise dropped, the
 * Answers hat, the table named like the blocks.
 *
 * Every .docx is synthetic (schema nodes exported with the app's own
 * exporter, read back with its importer); no network, no real files.
 */
import { describe, expect, it } from 'vitest';
import type { Node as PMNode, Mark } from 'prosemirror-model';
import { schema } from '../../src/schema/index.js';
import { newHeadingId } from '../../src/schema/ids.js';
import { toDocx } from '../../src/export/index.js';
import { fromDocx } from '../../src/import/index.js';
import { parseNative, serializeNative } from '../../src/index.js';
import { readCites, readRounds } from '../../src/editor/caselist/caselist-model.js';
import { buildScoutDoc, type ScoutSide, type ScoutTeamResult } from '../../src/editor/caselist/scout-doc.js';
import { DownloadPacer, isNoiseLine, pullOpenSourceDocs, timeLeft } from '../../src/editor/caselist/scout-cards.js';
import { answeredBy, cleanHeading, placeIn } from '../../src/editor/caselist/scout-structure.js';
import { atName, classifyAll, displayArg, parseAdvantage, sectionOfHeading } from '../../src/editor/caselist/scout-sections.js';
import { collectHeadings } from '../../src/editor/headings.js';
import { newestFirst } from '../../src/editor/caselist/prep-out.js';

// ─── Synthetic Word files ─────────────────────────────────────────────

const N = schema.nodes;
const mk = (name: string, attrs?: Record<string, unknown>): Mark => schema.marks[name]!.create(attrs);
const t = (s: string, ...marks: Mark[]): PMNode => schema.text(s, marks);
const U = (): Mark => mk('underline_mark');
const H = (): Mark => mk('highlight', { color: 'yellow' });
const head = (type: 'pocket' | 'hat' | 'block', s: string): PMNode => N[type]!.create({ id: newHeadingId() }, s ? [t(s)] : []);
const an = (s: string): PMNode => N['analytic_unit']!.create(null, [N['analytic']!.create({ id: newHeadingId() }, [t(s)])]);
function card(tag: string, author = 'Smith 24', extra: string[] = []): PMNode {
  return N['card']!.create(null, [
    N['tag']!.create({ id: newHeadingId() }, [t(tag)]),
    N['cite_paragraph']!.create(null, [t(author, mk('cite_mark')), t(' (Synthetic Author, 2024)')]),
    N['card_body']!.create(null, [t(`${tag} because `), t('the evidence says so', U(), H())]),
    ...extra.map((s) => N['card_body']!.create(null, [t(s)])),
  ]);
}
const docx = (nodes: PMNode[]): Promise<Uint8Array> => toDocx(N['doc']!.create(null, nodes));

// Team AA: tidy-ish headings, a 2NC with an overview and odd extras.
const aaAff = (): Promise<Uint8Array> =>
  docx([
    head('pocket', '1AC — Lexington R1'),
    head('hat', 'Heg'),
    head('block', 'Plan Text'),
    an('Plan: The United States federal government should increase NATO cooperation.'),
    head('block', 'Adv 1 - Hegemony'),
    card('Heg is declining now'),
    an('Marked'),
    card('Heg decline causes war', 'Jones 23', ['Card ends here']),
    head('block', 'Inherency'),
    card('No cooperation now'),
    head('block', 'Solvency'),
    card('Cooperation boosts credibility'),
    head('block', 'framing'),
    card('Extinction outweighs'),
    head('pocket', '2AC'),
    head('hat', 'AT: Spending DA'),
    head('block', 'Non-unique'),
    card('Spending already high'),
    head('block', 'Link Turn'),
    card('Plan saves money'),
    head('block', 'Random stuff'),
    card('Deficits do not matter'),
  ]);
const aaNeg = (): Promise<Uint8Array> =>
  docx([
    head('pocket', '1NC'),
    head('hat', 'Spending DA'),
    card('Spending is on track now'),
    card('The plan costs billions'),
    card('Overspending collapses the economy'),
    head('hat', 'Cap K'),
    card('Cap causes extinction'),
    card('The aff props up markets'),
    an('The alternative is to reject capitalism.'),
    head('pocket', '2NC'),
    head('hat', 'Spending DA'),
    head('block', '2NC Overview'),
    card('DA outweighs the case'),
    head('block', 'Links'),
    card('Plan requires new funds'),
    head('block', '2NC Impact Ext'),
    card('Recession causes war'),
    head('block', 'AT: Link turn'),
    card('No savings from plan'),
    head('block', 'Misc thoughts'),
    card('Congress is fickle'),
    head('hat', 'Cap K'),
    head('block', 'FW'),
    card('Judge should weigh ideology'),
    head('block', 'AT Perm do both'),
    card('Perm severs'),
  ]);
// An older AA neg doc: one more link, a timer note.
const aaNegOld = (): Promise<Uint8Array> =>
  docx([
    head('pocket', '2NC'),
    head('hat', 'Spending DA'),
    head('block', 'Link'),
    card('Plan requires new funds'),
    card('Older link: entitlements', 'Ober 19'),
    an('Timer 3:00'),
  ]);

// Team BB: shorthand headings, an aff with written-out numbers.
const bbAff = (): Promise<Uint8Array> =>
  docx([
    head('hat', 'Space Col'),
    head('block', 'Advantage One: Extinction'),
    card('Asteroids will hit'),
    head('block', 'PLAN'),
    an('Plan: The United States federal government should fund space colonies.'),
    head('block', 'Contention 2 – Warming'),
    card('Warming makes earth unlivable'),
    head('block', 'solvency —'),
    card('Private launch works'),
    head('block', 'Add-on – Disease'),
    card('Colonies stop pandemics'),
  ]);
const bbNeg = (): Promise<Uint8Array> =>
  docx([
    head('pocket', '1NC'),
    head('hat', 'Elections DA'),
    head('block', 'U'),
    card('Dems lead in polls'),
    head('block', 'L - spending'),
    card('Spending angers voters'),
    head('block', 'I/L'),
    card('GOP win ends climate policy'),
    head('block', 'Impacts!'),
    card('Climate policy loss is extinction'),
    head('hat', 'States CP'),
    an('Text: The fifty states should fund space colonies.'),
    card('States solve faster'),
    head('block', 'Net Benefit'),
    card('Avoids federal spending'),
    head('pocket', '2NC'),
    head('hat', 'Elections DA'),
    head('block', 'A2 No Link'),
    card('Voters notice spending'),
    head('hat', 'States CP'),
    head('block', 'A2: Permutation'),
    card('Perm links to the net benefit'),
    head('block', 'Theory'),
    card('Condo is good'),
  ]);

// Team CC: walls, "Ext" and "Terminal", an overview at the end, T.
const ccAff = (): Promise<Uint8Array> =>
  docx([
    head('hat', 'Climate'),
    head('block', 'Warming Adv'),
    card('Emissions cause collapse'),
    head('block', 'The Plan'),
    an('Plan: The United States federal government should tax carbon.'),
    head('block', 'SOLV'),
    card('Carbon tax works'),
    head('block', 'Underview'),
    card('Util is the standard'),
  ]);
const ccNeg = (): Promise<Uint8Array> =>
  docx([
    head('hat', 'Politics DA'),
    head('block', 'UQ Wall'),
    card('Bill will pass now'),
    head('block', 'Link Ext'),
    card('Plan drains capital'),
    head('block', 'Terminal Impact'),
    card('Bill prevents war'),
    head('block', 'Overview'),
    card('Politics outweighs'),
    head('hat', 'T - Substantial'),
    card('Substantial means 50 percent'),
    an('Violation: the aff is far less than 50 percent.'),
    head('block', 'Standards: Limits'),
    card('Limits are key'),
    head('block', 'Voters'),
    card('Fairness is a voter'),
    head('block', 'AT: Reasonability'),
    card('Competing interps is better'),
  ]);

// ─── Three teams of one school ────────────────────────────────────────

const roundRow = (id: number, team: number, side: 'A' | 'N', tournament: string, path: string, at: string) => ({
  round_id: id, team_id: team, side, tournament, round: String(id % 10), opponent: 'Opp XY', judge: 'J', report: '',
  opensource: path, video: null, tourn_id: 1, external_id: null, created_at: at, updated_at: null,
});
const citeRow = (id: number, round: number, title: string, side: 'A' | 'N', tag: string) => ({
  cite_id: id, round_id: round, title, side, tournament: '', round: '',
  cites: `#### ${tag}\nSmith 24 (Synthetic Author, 2024)\n${tag} AND says so`,
});
function teamResult(label: string, rounds: unknown[], cites: unknown[]): ScoutTeamResult {
  return { label, status: 'ok', rounds: readRounds(rounds), cites: readCites(cites) };
}
const AA = teamResult(
  'AA',
  [
    roundRow(11, 1, 'A', 'Lexington', 'aa-aff', '2025-12-01T15:00:00.000Z'),
    roundRow(12, 1, 'N', 'Lexington', 'aa-neg', '2025-12-01T19:00:00.000Z'),
    roundRow(13, 1, 'N', 'Grapevine', 'aa-neg-old', '2025-10-01T19:00:00.000Z'),
  ],
  [
    citeRow(1, 11, '1AC - Heg', 'A', 'Heg is declining now'),
    citeRow(2, 12, '1NC - Spending DA', 'N', 'Spending is on track now'),
    citeRow(3, 12, '1NC - Cap K', 'N', 'Cap causes extinction'),
    citeRow(4, 13, '1NC - Spending DA', 'N', 'Spending is on track now'),
  ],
);
const BB = teamResult(
  'BB',
  [roundRow(21, 2, 'A', 'Blake', 'bb-aff', '2025-11-20T15:00:00.000Z'), roundRow(22, 2, 'N', 'Blake', 'bb-neg', '2025-11-20T19:00:00.000Z')],
  [
    citeRow(5, 21, '1AC - Space Col', 'A', 'Asteroids will hit'),
    citeRow(6, 22, '1NC - Elections DA', 'N', 'Dems lead in polls'),
    citeRow(7, 22, '1NC - States CP', 'N', 'States solve faster'),
  ],
);
const CC = teamResult(
  'CC',
  [roundRow(31, 3, 'A', 'Emory', 'cc-aff', '2025-11-10T15:00:00.000Z'), roundRow(32, 3, 'N', 'Emory', 'cc-neg', '2025-11-10T19:00:00.000Z')],
  [
    citeRow(8, 31, '1AC - Climate', 'A', 'Emissions cause collapse'),
    citeRow(9, 32, 'NC - Politics DA', 'N', 'Bill will pass now'),
    citeRow(10, 32, 'NC - T - Substantial', 'N', 'Substantial means 50 percent'),
  ],
);

async function files(): Promise<Record<string, Uint8Array>> {
  return {
    'aa-aff': await aaAff(),
    'aa-neg': await aaNeg(),
    'aa-neg-old': await aaNegOld(),
    'bb-aff': await bbAff(),
    'bb-neg': await bbNeg(),
    'cc-aff': await ccAff(),
    'cc-neg': await ccNeg(),
  };
}

async function scout(side: ScoutSide): Promise<PMNode> {
  const f = await files();
  const wanted = side === 'both' ? ['A', 'N'] : [side];
  const teams = [AA, BB, CC];
  const list = teams
    .flatMap((tm) => tm.rounds.filter((r) => wanted.includes(r.side)).map((round) => ({ round, team: tm.label })))
    .sort((a, b) => newestFirst(a.round, b.round));
  const pull = (await pullOpenSourceDocs(list, {
    download: async (p) => ({ filename: p, bytes: f[p]! }),
    parse: (b) => fromDocx(b),
    pacer: new DownloadPacer(100, 60_000, 0),
    maxDocs: 40,
  }))!;
  return buildScoutDoc({ kind: 'school', side, teams, openSource: pull });
}

/** One line per node; section labels as "  # Label", cards by tag. */
function outline(doc: PMNode): string[] {
  const out: string[] = [];
  doc.forEach((node) => {
    const name = node.type.name;
    if (name === 'table') out.push('table');
    else if (name === 'card') out.push(`    ${node.firstChild!.textContent}`);
    else if (name === 'analytic_unit') out.push(node.firstChild!.attrs['section'] ? `  # ${node.textContent}` : `    > ${node.textContent}`);
    else out.push(`${name}: ${node.textContent}`);
  });
  return out;
}
function block(doc: PMNode, name: string): string[] {
  const lines = outline(doc);
  const i = lines.indexOf(`block: ${name}`);
  expect(i, name).toBeGreaterThanOrEqual(0);
  const rest = lines.slice(i + 1);
  const end = rest.findIndex((l) => /^(pocket|hat|block|paragraph):/.test(l));
  return end < 0 ? rest : rest.slice(0, end);
}
const sections = (lines: string[]): string[] => lines.filter((l) => l.startsWith('  # ')).map((l) => l.slice(4));

describe('one heading vocabulary across three teams', () => {
  it('adds no section labels to any block', async () => {
    const doc = await scout('both');
    expect(() => doc.check()).not.toThrow();
    for (const l of outline(doc).filter((x) => x.startsWith('block: '))) {
      expect(sections(block(doc, l.slice(7))), l).toEqual([]);
    }
    const text = doc.textBetween(doc.firstChild!.nodeSize, doc.content.size, '\n');
    for (const s of ['Other', 'Uniqueness', 'Solvency', 'Framing', 'Inherency', 'Net Benefit', 'Interpretation']) {
      expect(text.split('\n'), s).not.toContain(s);
    }
  });

  it('keeps the team’s own order, merges an older document, drops noise; the whole doc read once', async () => {
    const doc = await scout('both');
    expect(outline(doc)).toEqual([
      'table',
      'pocket: AFF',
      'hat: 1AC',
      'block: Climate',
      '    Emissions cause collapse',
      '    > Plan: The United States federal government should tax carbon.',
      '    Carbon tax works',
      '    Util is the standard',
      'block: Hegemony',
      '    > Plan: The United States federal government should increase NATO cooperation.',
      '    Heg is declining now',
      '    Heg decline causes war',
      '    No cooperation now',
      '    Cooperation boosts credibility',
      '    Extinction outweighs',
      'block: Space Col',
      '    Asteroids will hit',
      '    > Plan: The United States federal government should fund space colonies.',
      '    Warming makes earth unlivable',
      '    Private launch works',
      '    Colonies stop pandemics',
      'hat: Answers',
      'block: AT: Spending DA',
      '    Spending already high',
      '    Plan saves money',
      '    Deficits do not matter',
      'pocket: NEG',
      'hat: T',
      'block: Substantial T',
      '    Substantial means 50 percent',
      '    > Violation: the aff is far less than 50 percent.',
      '    Limits are key',
      '    Fairness is a voter',
      '    Competing interps is better',
      'hat: K',
      'block: Cap K',
      '    Cap causes extinction',
      '    The aff props up markets',
      '    > The alternative is to reject capitalism.',
      '    Judge should weigh ideology',
      '    Perm severs',
      'hat: CP',
      'block: States CP',
      '    > Text: The fifty states should fund space colonies.',
      '    States solve faster',
      '    Avoids federal spending',
      '    Perm links to the net benefit',
      '    Condo is good',
      'hat: DA',
      'block: Spending DA',
      '    Spending is on track now',
      '    The plan costs billions',
      '    Overspending collapses the economy',
      '    DA outweighs the case',
      '    Plan requires new funds',
      '    Recession causes war',
      '    No savings from plan',
      '    Congress is fickle',
      '    Older link: entitlements',
      'block: Elections DA',
      '    Dems lead in polls',
      '    Spending angers voters',
      '    GOP win ends climate policy',
      '    Climate policy loss is extinction',
      '    Voters notice spending',
      'block: Politics DA',
      '    Bill will pass now',
      '    Plan drains capital',
      '    Bill prevents war',
      '    Politics outweighs',
      'paragraph: ',
    ]);
    // No raw team headings, no noise, nothing empty or repeated.
    const text = doc.textBetween(doc.firstChild!.nodeSize, doc.content.size, '\n');
    for (const s of ['Marked', 'Card ends here', 'Timer', 'Lexington', 'Misc thoughts', 'Random stuff', 'UQ Wall', '2NC Impact Ext', 'I/L', 'SOLV', 'Underview', 'Links']) {
      expect(text, s).not.toContain(s);
    }
  });

  it('the table names positions exactly like their blocks', async () => {
    const doc = await scout('both');
    const names: string[] = [];
    doc.firstChild!.forEach((row, _o, i) => {
      if (i > 0) names.push(row.child(1).textContent);
    });
    const blocks = outline(doc).filter((l) => l.startsWith('block: ')).map((l) => l.slice(7));
    for (const n of names) expect(blocks, n).toContain(n);
  });

  it('writes no section-label analytics into the outline', async () => {
    const doc = await scout('N');
    const back = parseNative(serializeNative(doc)).doc;
    const entries = collectHeadings(back, { skipCite: true });
    expect(entries.filter((e) => e.section)).toEqual([]);
  });
});

describe('heading helpers', () => {
  it('maps team headings into the vocabulary', () => {
    expect(parseAdvantage('Adv 1 - Heg')).toEqual({ num: 1, name: 'Hegemony' });
    expect(parseAdvantage('Advantage One: Hegemony')).toEqual({ num: 1, name: 'Hegemony' });
    expect(parseAdvantage('Heg Adv')).toEqual({ num: null, name: 'Hegemony' });
    expect(parseAdvantage('Contention 2 – Warming')).toEqual({ num: 2, name: 'Warming' });
    expect(parseAdvantage('Add-on – Disease')).toBeNull();
    expect(sectionOfHeading('L - econ', 'DA')?.name).toBe('Link');
    expect(sectionOfHeading('2NC Link Ext', 'DA')?.name).toBe('Link');
    expect(sectionOfHeading('A. Interpretation', 'T')?.name).toBe('Interpretation');
    expect(sectionOfHeading('Perm do both', 'answers')?.name).toBe('Perm');
    expect(sectionOfHeading('Severance bad', 'answers')).toBeNull();
    expect(atName('perm do both')).toBe('Perm');
    expect(atName('link turns')).toBe('Link Turn');
    expect(displayArg('capitalism')).toBe('Capitalism');
    expect(displayArg('climate change')).toBe('Climate Change');
    expect(displayArg('NATO cooperation')).toBe('NATO Cooperation');
  });

  it('a bare "Perm" heading is the perm answer in a CP, a K and the Answers', () => {
    for (const h of ['Perm', 'Permutations', 'perm do both']) {
      expect(sectionOfHeading(h, 'CP')?.name, h).toBe('AT: Perm');
      expect(sectionOfHeading(h, 'K')?.name, h).toBe('AT: Perm');
      expect(sectionOfHeading(h, 'answers')?.name, h).toBe('Perm');
    }
  });

  it('"Contention 1: Inherency" is Inherency; "Advantage 1" joins "Advantage 1 - Heg"', () => {
    expect(sectionOfHeading('Contention 1: Inherency', 'aff')?.name).toBe('Inherency');
    expect(sectionOfHeading('Contention 3 - Solvency', 'aff')?.name).toBe('Solvency');
    expect(sectionOfHeading('Contention One: Framing', 'aff')?.name).toBe('Framing');
    expect(sectionOfHeading('Contention 1: Heg', 'aff')?.key).toBe('adv:hegemony');
    const items = [
      { heads: ['Advantage 1'], text: 'Heg is declining', shell: false },
      { heads: ['Advantage 1 - Heg'], text: 'Decline causes war', shell: false },
      { heads: ['Advantage 2'], text: 'Warming is real', shell: false },
    ];
    const refs = classifyAll(items, 'aff', () => false);
    expect(refs[0]!.key).toBe('adv:hegemony');
    expect(refs[1]!.key).toBe('adv:hegemony');
    expect(refs[2]!.key).toBe('adv#2');
  });

  it('long headings and dash runs are cheap', () => {
    const dashes = 'Link' + ' -'.repeat(50_000) + 'x';
    const t0 = Date.now();
    sectionOfHeading(dashes, 'DA');
    sectionOfHeading('AT: ' + '-'.repeat(100_000) + ' y', 'DA');
    sectionOfHeading('Adv 1 ' + '—'.repeat(100_000) + ' z', 'aff');
    displayArg('Heg' + '-'.repeat(100_000) + ' q');
    parseAdvantage('Advantage ' + ':'.repeat(100_000) + ' r');
    atName('x' + ' -'.repeat(50_000) + 'p');
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it('cleans their headings', () => {
    const r = { tournament: 'Blake', opponent: 'Opp XY' };
    expect(cleanHeading('Cap K — Blake R5', r)).toBe('Cap K');
    expect(cleanHeading('2NC — Link', r)).toBe('Link');
    expect(cleanHeading('Marked', r)).toBe('');
    expect(cleanHeading('Blake R4', r)).toBe('');
  });

  it('reads answer headings', () => {
    expect(answeredBy('AT: Cap K')).toBe('Cap K');
    expect(answeredBy('2AC — A2 States CP')).toBe('States CP');
    expect(answeredBy('Attack on heg')).toBeNull();
    expect(answeredBy('At home')).toBeNull();
    expect(answeredBy('At: Cap K')).toBe('Cap K');
  });

  it('drops only lines that are notes, never real text', () => {
    for (const s of ['Marked', 'MARKED HERE', 'Card ends here', 'Timer 3:00', 'Prep time: 2 min', '2:30 left']) expect(isNoiseLine(s), s).toBe(true);
    for (const s of ['Prep time is key to disaster response', 'Time left to solve warming is short', 'Marked decline in heg']) expect(isNoiseLine(s), s).toBe(false);
  });

  it('a position named "Block ..." keeps its 1NC shell', () => {
    const r = { tournament: 'Blake', opponent: '' };
    expect(placeIn(['1NC', 'Block Grants CP'], 1, r, true).stage).toBe('shell');
    expect(placeIn(['2NC', 'Block Grants CP', 'Solvency'], 1, r, true)).toMatchObject({ stage: 'ext', sub: ['Solvency'] });
  });

  it('says about how long is left', () => {
    expect(timeLeft(3_000)).toBe('');
    expect(timeLeft(33_000)).toBe('about 40 s left');
    expect(timeLeft(125_000)).toBe('about 2 min left');
    expect(new DownloadPacer(8, 60_000, 1_000, () => 0).etaMs(18, 1_000)).toBeGreaterThan(120_000);
  });
});

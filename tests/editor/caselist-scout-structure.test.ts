/**
 * Scout keeps each team's own document structure inside each position:
 * 1AC cards in speech order under their sub-headings, an off-case's 1NC
 * shell first and then its extensions under their headings, aff answers
 * ("AT: Cap K") in their own blocks under an Answers hat, the same
 * position merged across documents, and noise dropped.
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
import { newestFirst } from '../../src/editor/caselist/prep-out.js';

// ─── A team: two aff rounds, two neg rounds ───────────────────────────

const A_OLD = 'p/aff-glenbrooks-r1.docx';
const A_NEW = 'p/aff-blake-r4.docx';
const N_OLD = 'p/neg-glenbrooks-r2.docx';
const N_NEW = 'p/neg-blake-r5.docx';

const roundRow = (id: number, side: 'A' | 'N', tournament: string, round: string, path: string, at: string) => ({
  round_id: id, team_id: 1, side, tournament, round, opponent: 'Opp XY', judge: 'J', report: '', opensource: path,
  video: null, tourn_id: 1, external_id: null, created_at: at, updated_at: null,
});
const rounds = readRounds([
  roundRow(101, 'A', 'Glenbrooks', '1', A_OLD, '2025-11-01T15:00:00.000Z'),
  roundRow(201, 'N', 'Glenbrooks', '2', N_OLD, '2025-11-01T19:00:00.000Z'),
  roundRow(102, 'A', 'Blake', '4', A_NEW, '2025-12-06T15:00:00.000Z'),
  roundRow(202, 'N', 'Blake', '5', N_NEW, '2025-12-06T19:00:00.000Z'),
]);
const citeRow = (id: number, round: number, title: string, side: 'A' | 'N', cites: string) => ({
  cite_id: id, round_id: round, title, side, tournament: '', round: '', cites,
});
const SPACE = '#### Colonies prevent extinction\nOrtiz 25 (Rae Ortiz, Astrophysicist, 2025)\nOne planet AND risk';
const CAP = '#### Capitalism causes extinction\nHollis 23 (Kai Hollis, Theorist, 2023)\nAccumulation AND violence';
const cites = readCites([
  citeRow(1, 101, '1AC - Space Col', 'A', SPACE),
  citeRow(2, 102, '1AC - Space Col', 'A', SPACE),
  citeRow(3, 201, '1NC - Cap K', 'N', CAP),
  citeRow(4, 202, '1NC - Cap K', 'N', CAP),
  citeRow(5, 102, '2AC - AT Cap K', 'A', '#### Perm do both shields the alt\nRao 24 (Mia Rao, 2024)\nPerm AND alt'),
]);
const team: ScoutTeamResult = { label: 'Westfield AbCd', status: 'ok', rounds, cites };

// ─── Synthetic Word files ─────────────────────────────────────────────

const N = schema.nodes;
const mk = (name: string, attrs?: Record<string, unknown>): Mark => schema.marks[name]!.create(attrs);
const t = (s: string, ...marks: Mark[]): PMNode => schema.text(s, marks);
const U = (): Mark => mk('underline_mark');
const H = (): Mark => mk('highlight', { color: 'yellow' });
const head = (type: 'pocket' | 'hat' | 'block', s: string): PMNode => N[type]!.create({ id: newHeadingId() }, s ? [t(s)] : []);
const analytic = (s: string): PMNode => N['analytic_unit']!.create(null, [N['analytic']!.create({ id: newHeadingId() }, [t(s)])]);
/** A card whose body starts with its tag's first word, so each is distinct. */
function card(tag: string, author: string, extra: string[] = []): PMNode {
  return N['card']!.create(null, [
    N['tag']!.create({ id: newHeadingId() }, [t(tag)]),
    N['cite_paragraph']!.create(null, [t(author, mk('cite_mark')), t(' (Someone, 2024)')]),
    N['card_body']!.create(null, [t(`${tag} because `), t('the evidence says so', U(), H())]),
    ...extra.map((s) => N['card_body']!.create(null, [t(s)])),
  ]);
}
const ortiz = (): PMNode =>
  N['card']!.create(null, [
    N['tag']!.create({ id: newHeadingId() }, [t('Colonies prevent extinction')]),
    N['cite_paragraph']!.create(null, [t('Ortiz 25', mk('cite_mark')), t(' (Rae Ortiz, Astrophysicist, 2025)')]),
    N['card_body']!.create(null, [t('One planet is a single point of '), t('failure and that is the risk', U(), H())]),
  ]);
const k1 = (): PMNode =>
  N['card']!.create(null, [
    N['tag']!.create({ id: newHeadingId() }, [t('Capitalism causes extinction')]),
    N['cite_paragraph']!.create(null, [t('Hollis 23', mk('cite_mark')), t(' (Kai Hollis, Theorist, 2023)')]),
    N['card_body']!.create(null, [t('Accumulation without end '), t('produces violence', U(), H())]),
  ]);
const docx = (nodes: PMNode[]): Promise<Uint8Array> => toDocx(N['doc']!.create(null, nodes));

/** Newest aff doc: a full 1AC and a 2AC answer to the K, with noise. */
const affNew = (): Promise<Uint8Array> =>
  docx([
    head('pocket', '1AC — Blake R4'),
    head('hat', 'Space Col'),
    head('block', 'Plan'),
    analytic('Plan: The United States should colonize space.'),
    head('block', 'Advantage 1 — Extinction'),
    ortiz(),
    card('Asteroids are inevitable', 'Bell 24'),
    analytic('Marked'),
    head('block', 'Advantage 2 — Heg'),
    card('Space dominance sustains heg', 'Cho 23', ['Card ends here']),
    head('block', ''),
    head('block', 'Solvency'),
    card('Private launch makes it feasible', 'Diaz 25'),
    head('pocket', '2AC'),
    head('hat', 'AT: Cap K — Blake R4'),
    head('block', 'Perm'),
    card('Perm do both shields the alt', 'Rao 24'),
    head('block', 'Alt fails'),
    analytic('Timer 3:00'),
    card('The alt cannot end capitalism', 'Fox 22'),
  ]);

/** Older aff doc: the same 1AC with one more card and one more advantage. */
const affOld = (): Promise<Uint8Array> =>
  docx([
    head('pocket', '1AC'),
    head('hat', 'Space Col 1AC'),
    head('block', 'Advantage 1 — Extinction'),
    ortiz(),
    card('Older extinction card', 'Gray 20'),
    head('block', 'Advantage 3 — Disease'),
    card('Colonies diversify against pandemics', 'Hale 21'),
    head('pocket', '2AC'),
    // Disclosed for Glenbrooks, but the heading names another tournament.
    head('hat', 'A2 Cap K - Blake'),
    head('block', 'Alt fails'),
    card('The alt cannot end capitalism', 'Fox 22'),
    card('Older alt fails card', 'Ives 19'),
  ]);

/** Newest neg doc: the 1NC K shell and the 2NC on it. */
const negNew = (): Promise<Uint8Array> =>
  docx([
    head('pocket', '1NC'),
    head('hat', 'Cap K — Blake R5'),
    k1(),
    card('Capitalism is unsustainable', 'Jung 24'),
    analytic('The alternative is to reject capitalism.'),
    head('pocket', '2NC'),
    head('hat', 'Cap K'),
    head('block', '2NC Overview'),
    card('The K turns the case', 'Kerr 23'),
    head('block', 'Link'),
    card('Space colonization is capitalist', 'Lowe 24'),
    head('block', 'Link'),
    head('block', 'Impact'),
    card('Capitalism causes war', 'Mays 22'),
    head('block', 'AT: Perm'),
    card('Perm fails, mutually exclusive', 'Nash 21', ['MARKED HERE']),
  ]);

/** Older neg doc: the same shell card, one more link, an Alt block. */
const negOld = (): Promise<Uint8Array> =>
  docx([
    head('pocket', '1NC'),
    head('hat', 'Cap K'),
    k1(),
    head('pocket', '2NC'),
    head('hat', 'Cap K'),
    head('block', 'Links'),
    card('Older link card', 'Orr 18'),
    head('block', 'Alt'),
    card('The alt solves', 'Park 20'),
  ]);

async function scout(side: ScoutSide, files: Record<string, Uint8Array>): Promise<PMNode> {
  const wanted = side === 'both' ? ['A', 'N'] : [side];
  const list = team.rounds
    .filter((r) => wanted.includes(r.side))
    .sort(newestFirst)
    .map((round) => ({ round, team: '' }));
  const pull = (await pullOpenSourceDocs(list, {
    download: async (p) => {
      const bytes = files[p];
      if (!bytes) throw new Error(`unexpected download ${p}`);
      return { filename: p, bytes };
    },
    parse: (b) => fromDocx(b),
    pacer: new DownloadPacer(100, 60_000, 0),
  }))!;
  return buildScoutDoc({ kind: 'team', side, teams: [team], openSource: pull });
}

/** One line per node; analytics and cards by their first line. */
function outline(doc: PMNode): string[] {
  const out: string[] = [];
  doc.forEach((node) => {
    const name = node.type.name;
    if (name === 'table') out.push('table');
    else if (name === 'card') out.push(`  card: ${node.firstChild!.textContent}`);
    else if (name === 'analytic_unit') out.push(`  - ${node.textContent}`);
    else out.push(`${name}: ${node.textContent}`);
  });
  return out;
}

function blockLines(doc: PMNode, name: string): string[] {
  const lines = outline(doc);
  const i = lines.indexOf(`block: ${name}`);
  expect(i).toBeGreaterThanOrEqual(0);
  const rest = lines.slice(i + 1);
  const end = rest.findIndex((l) => /^(pocket|hat|block|paragraph):/.test(l));
  return end < 0 ? rest : rest.slice(0, end);
}

const NOISE = ['Marked', 'MARKED', 'Card ends here', 'Timer', 'Blake', 'Glenbrooks', 'R4', 'R5'];

describe('Scout keeps the team’s document structure', () => {
  it('lays out the whole doc: table, 1AC in speech order, Answers, the K shell then its extensions', async () => {
    const doc = await scout('both', {
      [A_NEW]: await affNew(),
      [A_OLD]: await affOld(),
      [N_NEW]: await negNew(),
      [N_OLD]: await negOld(),
    });
    // The whole document, read once.
    expect(outline(doc)).toEqual([
      'table',
      'pocket: AFF',
      'hat: 1AC',
      'block: Space Col',
      '  - Plan',
      '  - Plan: The United States should colonize space.',
      '  - Advantage 1 — Extinction',
      '  card: Colonies prevent extinction',
      '  card: Asteroids are inevitable',
      '  card: Older extinction card',
      '  - Advantage 2 — Heg',
      '  card: Space dominance sustains heg',
      '  - Solvency',
      '  card: Private launch makes it feasible',
      '  - Advantage 3 — Disease',
      '  card: Colonies diversify against pandemics',
      'hat: Answers',
      'block: AT: Cap K',
      '  - Perm',
      '  card: Perm do both shields the alt',
      '  - Alt fails',
      '  card: The alt cannot end capitalism',
      '  card: Older alt fails card',
      'pocket: NEG',
      'hat: K',
      'block: Cap K',
      '  - 1NC',
      '  card: Capitalism causes extinction',
      '  card: Capitalism is unsustainable',
      '  - The alternative is to reject capitalism.',
      '  - 2NC Overview',
      '  card: The K turns the case',
      '  - Link',
      '  card: Space colonization is capitalist',
      '  card: Older link card',
      '  - Impact',
      '  card: Capitalism causes war',
      '  - AT: Perm',
      '  card: Perm fails, mutually exclusive',
      '  - Alt',
      '  card: The alt solves',
      'paragraph: ',
    ]);
    // The table is unchanged: one row per cite-entry position shown.
    const table: string[] = [];
    doc.firstChild!.forEach((row) => {
      const cells: string[] = [];
      row.forEach((c) => cells.push(c.textContent));
      table.push(cells.join(' | '));
    });
    expect(table).toEqual([
      'Side | Position | Type | Times read | Last seen',
      'Aff | Space Col | 1AC | 2 | Blake R4, Dec 6, 2025',
      'Aff | AT Cap K | K | 1 | Blake R4, Dec 6, 2025',
      'Neg | Cap K | K | 2 | Blake R5, Dec 6, 2025',
    ]);
    // Noise is gone everywhere below the table (whose Last seen column
    // names the round, as before), card text included.
    const all = doc.textBetween(doc.firstChild!.nodeSize, doc.content.size, '\n');
    for (const s of NOISE) expect(all).not.toContain(s);
    // Formatting survives, and the doc round-trips through .cmir.
    const back = parseNative(serializeNative(doc)).doc;
    expect(outline(back)).toEqual(outline(doc));
    let marks: string[] = [];
    back.descendants((node) => {
      if (node.isText && node.text === 'failure and that is the risk') marks = node.marks.map((m) => m.type.name).sort();
      return true;
    });
    expect(marks).toEqual(['highlight', 'underline_mark']);
  });

  it('the Neg side alone shows only the NEG pocket, the shell first', async () => {
    const doc = await scout('N', { [N_NEW]: await negNew(), [N_OLD]: await negOld() });
    expect(outline(doc).filter((l) => /^(pocket|hat|block):/.test(l))).toEqual(['pocket: NEG', 'hat: K', 'block: Cap K']);
    expect(blockLines(doc, 'Cap K').slice(0, 4)).toEqual([
      '  - 1NC',
      '  card: Capitalism causes extinction',
      '  card: Capitalism is unsustainable',
      '  - The alternative is to reject capitalism.',
    ]);
  });

  it('one document: no merge, its own order and headings only', async () => {
    const doc = await scout('N', { [N_NEW]: await negNew(), [N_OLD]: new Uint8Array([1, 2, 3]) });
    expect(blockLines(doc, 'Cap K')).toEqual([
      '  - 1NC',
      '  card: Capitalism causes extinction',
      '  card: Capitalism is unsustainable',
      '  - The alternative is to reject capitalism.',
      '  - 2NC Overview',
      '  card: The K turns the case',
      '  - Link',
      '  card: Space colonization is capitalist',
      '  - Impact',
      '  card: Capitalism causes war',
      '  - AT: Perm',
      '  card: Perm fails, mutually exclusive',
    ]);
  });

  it('a shell with no extensions gets no "1NC" label', async () => {
    const shellOnly = await docx([head('pocket', '1NC'), head('hat', 'Cap K'), k1()]);
    const doc = await scout('N', { [N_NEW]: shellOnly, [N_OLD]: shellOnly });
    expect(blockLines(doc, 'Cap K')).toEqual(['  card: Capitalism causes extinction']);
  });

  it('the Aff side alone: 1AC then Answers', async () => {
    const doc = await scout('A', { [A_NEW]: await affNew(), [A_OLD]: await affOld() });
    expect(outline(doc).filter((l) => /^(pocket|hat|block):/.test(l))).toEqual([
      'pocket: AFF',
      'hat: 1AC',
      'block: Space Col',
      'hat: Answers',
      'block: AT: Cap K',
    ]);
  });
});

describe('heading helpers', () => {
  it('cleans their headings', () => {
    const r = { tournament: 'Blake', opponent: 'Opp XY' };
    expect(cleanHeading('Cap K — Blake R5', r)).toBe('Cap K');
    expect(cleanHeading('2NC — Link', r)).toBe('Link');
    expect(cleanHeading('2NC Overview', r)).toBe('2NC Overview');
    expect(cleanHeading('Marked', r)).toBe('');
    expect(cleanHeading('Card ends here', r)).toBe('');
    expect(cleanHeading('Blake R4', r)).toBe('');
  });

  it('reads answer headings', () => {
    expect(answeredBy('AT: Cap K')).toBe('Cap K');
    expect(answeredBy('2AC — A2 States CP')).toBe('States CP');
    expect(answeredBy('Answers to T - Subsets')).toBe('T - Subsets');
    expect(answeredBy('Attack on heg')).toBeNull();
    expect(answeredBy('At home')).toBeNull();
    expect(answeredBy('At: Cap K')).toBe('Cap K');
    expect(answeredBy('a2 Cap K')).toBe('Cap K');
  });

  it('drops only lines that are notes, never real text', () => {
    for (const s of ['Marked', 'MARKED HERE', 'Card ends here', 'Timer 3:00', 'Prep time: 2 min', '2:30 left', '[marked]']) {
      expect(isNoiseLine(s), s).toBe(true);
    }
    for (const s of ['Prep time is key to disaster response', 'Time left to solve warming is short', 'Timer-based triggers fail', 'Marked decline in heg']) {
      expect(isNoiseLine(s), s).toBe(false);
    }
  });

  it('a position named "Block ..." keeps its 1NC shell', () => {
    const r = { tournament: 'Blake', opponent: '' };
    expect(placeIn(['1NC', 'Block Grants CP'], 1, r, true).stage).toBe('shell');
    expect(placeIn(['2NC', 'Block Grants CP', 'Solvency'], 1, r, true)).toMatchObject({ stage: 'ext', sub: ['Solvency'], speech: '2NC' });
    expect(placeIn(['Block', 'Cap K', 'Link'], 1, r, true)).toMatchObject({ stage: 'ext', speech: 'Block' });
  });

  it('says about how long is left', () => {
    expect(timeLeft(3_000)).toBe('');
    expect(timeLeft(33_000)).toBe('about 40 s left');
    expect(timeLeft(125_000)).toBe('about 2 min left');
    // 18 documents at 8 a minute: past two minutes.
    expect(new DownloadPacer(8, 60_000, 1_000, () => 0).etaMs(18, 1_000)).toBeGreaterThan(120_000);
    expect(new DownloadPacer(8, 60_000, 1_000, () => 0).etaMs(3, 1_000)).toBe(3_000);
  });
});

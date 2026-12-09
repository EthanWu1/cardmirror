/**
 * Scout: one team's — or a whole school's — openCaselist disclosure as
 * one CardMirror document. Pure (no network, no DOM); the fetching is in
 * `gatherSchool`, which takes its loaders as arguments so tests feed it
 * fixture JSON.
 *
 * Document shape (the outline / navigation pane reads the headings) —
 * nothing but the table and the cards:
 *   Summary table: side, position, type, teams, times read, last seen
 *   Pocket  AFF / NEG                (only the sides asked for)
 *     Hat   AFF: 1AC (then any answers by type); NEG: T, Theory, K, CP, DA, Case, Other
 *       Block  "Heg" on the Aff; "Subsets T", "States CP" on the Neg
 *         the cards: real ones from the open-source documents, else the
 *         cite entries' cards (tag + cite + text)
 */

import type { Node as PMNode, Mark } from 'prosemirror-model';
import { schema } from '../../schema/index.js';
import { newHeadingId } from '../../schema/ids.js';
import { CaselistError } from './caselist-api.js';
import { roundLabel, type CaselistCite, type CaselistRound, type Side } from './caselist-model.js';
import { citeNodes, groupTeamPositions, KIND_LABEL, positionKey, shortDate, type Position, type PositionKind } from './prep-out.js';
import { cardKey, matchCards, type CardMatch, type OpenSourcePull } from './scout-cards.js';
import { displayArg, type BlockKind } from './scout-sections.js';
import { answerBlocks, answeredBy, cleanHeading, isAnswerCard, layoutBlock, nameKeys, positionItems, rankedDocs, type BlockItem } from './scout-structure.js';

export type ScoutSide = Side | 'both';

export interface ScoutTeamResult {
  /** "AvBe" in a school doc, the full team name in a team doc. */
  label: string;
  /** 'none': nothing disclosed (on the sides asked for); 'error': the
   *  team could not be loaded (`error` says why). */
  status: 'ok' | 'none' | 'error';
  error?: string;
  rounds: CaselistRound[];
  cites: CaselistCite[];
}

export interface ScoutDocInput {
  kind: 'team' | 'school';
  side: ScoutSide;
  teams: ScoutTeamResult[];
  /** The open-source documents read for this search (scout-cards.ts);
   *  absent when none were downloaded. */
  openSource?: OpenSourcePull | null;
}

export const sideLabel = (side: ScoutSide): string => (side === 'A' ? 'Aff' : side === 'N' ? 'Neg' : 'Both sides');
const sideWord = (side: Side): string => (side === 'A' ? 'Aff' : 'Neg');
export const sidesOf = (side: ScoutSide): Side[] => (side === 'both' ? ['A', 'N'] : [side]);

// ─── Fetching a school, one team at a time ─────────────────────────────

export interface ScoutLoaders {
  rounds: (teamName: string) => Promise<CaselistRound[]>;
  cites: (teamName: string) => Promise<CaselistCite[]>;
}

/** Errors that end the whole pull: retrying the next team would fail the
 *  same way (signed out, offline, asked to slow down). */
const FATAL = new Set(['auth', 'offline', 'rate-limit']);

/** Load one team: its rounds, and its cites only when it disclosed a
 *  round on a side asked for (saves a request per silent team). */
export async function gatherTeam(
  team: { name: string; label: string },
  side: ScoutSide,
  load: ScoutLoaders,
): Promise<ScoutTeamResult> {
  const rounds = (await load.rounds(team.name)).filter((r) => sidesOf(side).includes(r.side));
  if (rounds.length === 0) return { label: team.label, status: 'none', rounds: [], cites: [] };
  const ids = new Set(rounds.map((r) => r.id));
  const cites = (await load.cites(team.name)).filter((c) => ids.has(c.roundId));
  return { label: team.label, status: 'ok', rounds, cites };
}

/**
 * Load every team of a school, one after another (the client also runs
 * its requests one at a time). `onProgress(done, total, label)` fires
 * before each team; `cancelled()` is checked between requests, and a
 * cancelled pull returns null. A team that fails for its own reasons
 * (not found, forbidden, a server error) is listed as not loaded; signed
 * out, offline or rate-limited ends the pull by throwing.
 */
export async function gatherSchool(
  teams: Array<{ name: string; label: string }>,
  side: ScoutSide,
  load: ScoutLoaders,
  opts: { onProgress?: (done: number, total: number, label: string) => void; cancelled?: () => boolean } = {},
): Promise<ScoutTeamResult[] | null> {
  const out: ScoutTeamResult[] = [];
  for (let i = 0; i < teams.length; i++) {
    const team = teams[i]!;
    if (opts.cancelled?.()) return null;
    opts.onProgress?.(i, teams.length, team.label);
    try {
      out.push(await gatherTeam(team, side, load));
    } catch (err) {
      if (!(err instanceof CaselistError) || FATAL.has(err.kind)) throw err;
      out.push({ label: team.label, status: 'error', error: err.message, rounds: [], cites: [] });
    }
  }
  if (opts.cancelled?.()) return null;
  opts.onProgress?.(teams.length, teams.length, '');
  return out;
}

// ─── Document ──────────────────────────────────────────────────────────

const n = schema.nodes;
const bold = (): Mark => schema.marks['bold']!.create();
const text = (s: string, marks: Mark[] = []): PMNode[] => (s ? [schema.text(s, marks)] : []);
const para = (s: string, marks: Mark[] = []): PMNode => n['paragraph']!.create(null, text(s, marks));
const heading = (type: 'pocket' | 'hat' | 'block', s: string): PMNode => n[type]!.create({ id: newHeadingId() }, text(s));

function cell(type: 'table_cell' | 'table_header', s: string): PMNode {
  return n[type]!.create(null, [para(s, type === 'table_header' ? [bold()] : [])]);
}

function whereRead(r: CaselistRound): string {
  return [roundLabel(r), shortDate(r.disclosedAt)].filter(Boolean).join(', ');
}

/** Words that name each argument type, for "Name Type" block names. */
const TYPE_WORDS: Partial<Record<PositionKind, string>> = {
  T: '(?:t|topicality)',
  Theory: '(?:theory)',
  K: '(?:k|kritik|critique)',
  CP: '(?:cps?|counter ?plans?)',
  DA: '(?:das?|disads?|disadvantages?)',
};

/**
 * A position's Block (and table) name. Aff positions keep their name
 * ("Heg"). Neg off-case reads "Name Type" ("Subsets T", "States CP",
 * "Capitalism K"), the type moved to the end and never doubled ("Cap K").
 * Case and Other keep their name; so does theory already ending in
 * "bad" / "good" ("Condo Bad").
 */
export function blockName(p: Pick<Position, 'name' | 'side' | 'kind'>): string {
  if (p.side === 'A') return p.name;
  const words = TYPE_WORDS[p.kind];
  if (!words) return p.name;
  const base = p.name
    .replace(new RegExp(`^${words}\\b\\s*[-–—:|/]+\\s*`, 'i'), '')
    .replace(new RegExp(`\\s*[-–—:|/]*\\s*\\b${words}$`, 'i'), '')
    .trim();
  if (!base) return p.name;
  if (p.kind === 'Theory' && /\b(?:bad|good)$/i.test(base)) return base;
  return `${base} ${p.kind}`;
}

/** A position's type in the summary table: on the Aff, 1ACs (and
 *  add-ons) are "1AC". */
function typeOf(p: Position): string {
  if (p.side === 'A' && (p.kind === 'Aff' || p.kind === 'Add-on')) return '1AC';
  return KIND_LABEL[p.kind];
}

/** An Aff position that answers a neg argument ("2AC – AT Cap K"). */
const isAnswerPosition = (p: Position): boolean =>
  p.side === 'A' &&
  p.kind !== 'Aff' &&
  p.kind !== 'Add-on' &&
  p.kind !== 'Other' &&
  // An aff theory shell ("Condo Bad") is the aff's own argument.
  (p.kind !== 'Theory' || answeredBy(p.name) != null);

/** The argument an Aff answer position answers: "AT Cap K" → "Cap K". */
const answerName = (p: Position): string => answeredBy(p.name) ?? p.name;

/** The block kind a position's sections follow (scout-sections.ts). */
function kindOf(p: Position): BlockKind {
  if (isAnswerPosition(p)) return 'answers';
  if (p.side === 'A') return p.kind === 'Aff' || p.kind === 'Add-on' ? 'aff' : 'Other';
  return p.kind === 'Aff' || p.kind === 'Add-on' ? 'Other' : p.kind;
}

/** A block's name, written the one Scout way ("Cap K", "Heg"). */
const displayBlockName = (p: Position): string => displayArg(blockName(p));

/** The cite entries' cards as block items: sorted into sections by their
 *  tags, a Neg position's read as its 1NC shell. */
function citeItems(p: Position): BlockItem[] {
  const out: BlockItem[] = [];
  const seen = new Set<string>();
  for (const v of p.versions) {
    // The entry's own "## Advantage 1 - Heg" lines head the cards after them.
    let head = '';
    for (const node of citeNodes(v.text, { innerHeadings: 'bold' })) {
      if (node.type.name !== 'card') {
        const t = node.textContent.replace(/\s+/g, ' ').trim();
        if (t) head = t;
        continue;
      }
      const key = node.textContent.replace(/\s+/g, ' ').trim().toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const sub = head ? [cleanHeading(head)].filter((h) => h && !nameKeys([p.name, blockName(p)]).has(positionKey(h))) : [];
      out.push({
        node,
        key: `c\u0000${key}`,
        rank: 0,
        seq: out.length,
        sub,
        stage: p.side === 'N' ? 'shell' : '',
        speech: '',
        anchorHead: '',
        text: node.firstChild?.textContent ?? '',
      });
    }
  }
  return out;
}

function summaryTable(rows: Array<{ p: Position; name: string }>, showSide: boolean, showTeams: boolean): PMNode {
  const head = [
    ...(showSide ? ['Side'] : []),
    'Position',
    'Type',
    ...(showTeams ? ['Teams'] : []),
    'Times read',
    'Last seen',
  ];
  const out: PMNode[] = [n['table_row']!.create(null, head.map((h) => cell('table_header', h)))];
  for (const { p, name } of rows) {
    out.push(
      n['table_row']!.create(null, [
        ...(showSide ? [cell('table_cell', sideWord(p.side))] : []),
        cell('table_cell', name),
        cell('table_cell', typeOf(p)),
        ...(showTeams ? [cell('table_cell', p.teams.join(', '))] : []),
        cell('table_cell', String(p.readings.length)),
        cell('table_cell', whereRead(p.last)),
      ]),
    );
  }
  return n['table']!.createChecked(null, out);
}

/**
 * Build the Scout document. Throws only on a schema bug. It starts with
 * the summary table; then a Pocket per side asked for, Hats by type and
 * a Block per position holding only its cards. A position with no cards
 * at all is left out (of the table too). Download notes go to the dialog,
 * not the document (see `openSourceNote`).
 */
export function buildScoutDoc(input: ScoutDocInput): PMNode {
  const sides = sidesOf(input.side);
  const school = input.kind === 'school';
  const teams = input.teams.map((t) => ({ ...t, rounds: t.rounds.filter((r) => sides.includes(r.side)) }));
  const grouped = groupTeamPositions(
    teams.filter((t) => t.status === 'ok').map((t) => ({ team: school ? t.label : '', rounds: t.rounds, cites: t.cites })),
  );
  const showTeams = school && teams.filter((t) => t.status === 'ok' && t.cites.length > 0).length > 1;
  const all = sides.flatMap((s) => grouped[s]);
  const pull = input.openSource ?? null;
  // Each document's round also carries every tournament of the search,
  // so a heading naming any of them is cleaned (one file is often
  // disclosed for several rounds).
  const onSides = pull ? pull.docs.filter((d) => sides.includes(d.round.side)) : [];
  const tournaments = [...new Set(onSides.map((d) => d.round.tournament).filter(Boolean))];
  const pulledDocs = onSides.map((d) => ({ ...d, round: Object.assign({}, d.round, { tournaments }) }));
  const ranked = rankedDocs(pulledDocs);
  // Which block each card went to, so analytics follow their cards.
  const owner = new Map<string, string>();
  // Answers in aff documents ("AT: Cap K") are their own blocks; the
  // rest of each document is matched to positions.
  const answers = answerBlocks(
    ranked.filter((x) => x.doc.round.side === 'A'),
    owner,
  );
  const forMatch = pulledDocs.map((d) =>
    d.round.side === 'A' && d.status === 'ok' ? { ...d, cards: d.cards.filter((c) => !isAnswerCard(c, d.round)) } : d,
  );
  const match: CardMatch | null = pull && pulledDocs.length > 0 ? matchCards(all, { ...pull, docs: forMatch }) : null;
  // A card the answers already hold is not placed again under a position.
  for (const [key, list] of match?.byPosition ?? []) {
    const kept = list.filter((x) => !owner.get(cardKey(x.card))?.startsWith('answers:'));
    match!.byPosition.set(key, kept);
    for (const x of kept) if (!owner.has(cardKey(x.card))) owner.set(cardKey(x.card), key);
  }

  const itemsOf = (p: Position): BlockItem[] =>
    positionItems({
      cards: (match?.byPosition.get(p.key) ?? []).map((x) => ({ card: x.card, from: x.from, rank: x.rank })),
      names: [p.name, blockName(p)],
      offCase: p.side === 'N',
      docs: ranked.filter((x) => x.doc.round.side === p.side),
      owner,
      id: p.key,
      skipAnswers: p.side === 'A',
    });
  /** A position's block body: its cards in their documents' structure,
   *  else the cite entries' cards. */
  const bodyOf = (p: Position): PMNode[] => {
    const real = (match?.byPosition.get(p.key)?.length ?? 0) > 0;
    return layoutBlock(real ? itemsOf(p) : citeItems(p), kindOf(p));
  };

  // Every position but the Aff's answers, each with its body.
  const rows = all
    .filter((p) => !isAnswerPosition(p))
    .map((p) => ({ p, name: displayBlockName(p), hat: p.side === 'A' && typeOf(p) === '1AC' ? '1AC' : KIND_LABEL[p.kind], body: bodyOf(p) }));
  // The Aff's answers: one block per argument answered, merging what the
  // documents hold under "AT: X" with any answer the cite entries list.
  const answerRows: Array<{ name: string; body: PMNode[]; p?: Position }> = [];
  if (sides.includes('A')) {
    const answerPositions = all.filter(isAnswerPosition);
    const used = new Set<Position>();
    for (const b of answers) {
      const keys = nameKeys([b.target]);
      const p = answerPositions.find((x) => !used.has(x) && [...nameKeys([answerName(x)])].some((k) => keys.has(k)));
      if (p) used.add(p);
      const items = [...b.items, ...(p && (match?.byPosition.get(p.key)?.length ?? 0) > 0 ? itemsOf(p) : [])];
      answerRows.push({ name: `AT: ${displayArg(p ? answerName(p) : b.target)}`, body: layoutBlock(items, 'answers'), ...(p ? { p } : {}) });
    }
    for (const p of answerPositions) {
      if (!used.has(p)) answerRows.push({ name: `AT: ${displayArg(answerName(p))}`, body: bodyOf(p), p });
    }
  }

  const withCards = rows.filter((x) => x.body.length > 0);
  const answersWithCards = answerRows.filter((x) => x.body.length > 0);
  if (withCards.length === 0 && answersWithCards.length === 0) {
    return n['doc']!.createChecked(null, [
      para(`Nothing disclosed${input.side === 'both' ? '' : ` on the ${sideLabel(input.side)}`} yet.`),
      n['paragraph']!.create(),
    ]);
  }

  // The table lists the cite-entry positions shown, named as their blocks.
  const tableRows = all
    .map((p) => withCards.find((x) => x.p === p) ?? answersWithCards.find((x) => x.p === p))
    .filter((x): x is { p: Position; name: string; body: PMNode[] } => !!x && !!x.p)
    .map((x) => ({ p: x.p, name: x.name }));
  const blocks: PMNode[] = tableRows.length > 0 ? [summaryTable(tableRows, sides.length > 1, showTeams)] : [];
  for (const side of sides) {
    const onSide = withCards.filter((x) => x.p.side === side);
    const sideAnswers = side === 'A' ? answersWithCards : [];
    if (onSide.length === 0 && sideAnswers.length === 0) continue;
    blocks.push(heading('pocket', side === 'A' ? 'AFF' : 'NEG'));
    const hats: string[] = [];
    for (const x of onSide) if (!hats.includes(x.hat)) hats.push(x.hat);
    // On the Aff: the 1ACs, then the answers, then anything else.
    if (sideAnswers.length > 0) hats.splice(hats.includes('1AC') ? hats.indexOf('1AC') + 1 : 0, 0, 'Answers');
    for (const hat of hats) {
      blocks.push(heading('hat', hat));
      if (hat === 'Answers' && side === 'A') {
        for (const x of sideAnswers) blocks.push(heading('block', x.name), ...x.body);
        continue;
      }
      for (const x of onSide.filter((y) => y.hat === hat)) blocks.push(heading('block', x.name), ...x.body);
    }
  }
  blocks.push(n['paragraph']!.create());
  return n['doc']!.createChecked(null, blocks);
}

/** "Scout - Harborview AvBe - Neg.cmir", safe on every file system. */
export function scoutDocFilename(subject: string, side: ScoutSide): string {
  const safe = subject.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  return `Scout - ${safe || 'Opponent'} - ${sideLabel(side)}.cmir`;
}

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
import { citeNodes, groupTeamPositions, KIND_LABEL, shortDate, type Position, type PositionKind } from './prep-out.js';
import { matchCards, placeableCard, type CardMatch, type OpenSourcePull } from './scout-cards.js';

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

/** Hat a position goes under: on the Aff, 1ACs (and add-ons) under "1AC". */
function hatOf(p: Position): string {
  if (p.side === 'A' && (p.kind === 'Aff' || p.kind === 'Add-on')) return '1AC';
  return KIND_LABEL[p.kind];
}

/**
 * A position's cards: the real ones from the open-source documents when
 * there are any; otherwise the cite entries' cards (tag, cite, text),
 * each once. Nothing else — no labels, headings or notes.
 */
function positionCards(p: Position, match: CardMatch | null): PMNode[] {
  const real = match?.byPosition.get(p.key) ?? [];
  if (real.length > 0) return real.map((x) => placeableCard(x.card.node));
  const out: PMNode[] = [];
  const seen = new Set<string>();
  for (const v of p.versions) {
    for (const node of citeNodes(v.text, { innerHeadings: 'bold' })) {
      if (node.type.name !== 'card') continue;
      const key = node.textContent.replace(/\s+/g, ' ').trim().toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(node);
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
        cell('table_cell', hatOf(p)),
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
  const pulledDocs = pull ? pull.docs.filter((d) => sides.includes(d.round.side)) : [];
  const match = pull && pulledDocs.length > 0 ? matchCards(all, { ...pull, docs: pulledDocs }) : null;

  const withCards = all
    .map((p) => ({ p, name: blockName(p), cards: positionCards(p, match) }))
    .filter((x) => x.cards.length > 0);
  if (withCards.length === 0) {
    return n['doc']!.createChecked(null, [
      para(`Nothing disclosed${input.side === 'both' ? '' : ` on the ${sideLabel(input.side)}`} yet.`),
      n['paragraph']!.create(),
    ]);
  }

  const blocks: PMNode[] = [summaryTable(withCards, sides.length > 1, showTeams)];
  for (const side of sides) {
    const onSide = withCards.filter((x) => x.p.side === side);
    if (onSide.length === 0) continue;
    blocks.push(heading('pocket', side === 'A' ? 'AFF' : 'NEG'));
    const hats: string[] = [];
    for (const x of onSide) if (!hats.includes(hatOf(x.p))) hats.push(hatOf(x.p));
    for (const hat of hats) {
      blocks.push(heading('hat', hat));
      for (const x of onSide.filter((y) => hatOf(y.p) === hat)) blocks.push(heading('block', x.name), ...x.cards);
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

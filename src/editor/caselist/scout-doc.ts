/**
 * Scout: one team's — or a whole school's — openCaselist disclosure as
 * one CardMirror document. Pure (no network, no DOM); the fetching is in
 * `gatherSchool`, which takes its loaders as arguments so tests feed it
 * fixture JSON.
 *
 * Document shape (the outline / navigation pane reads the headings):
 *   Scout: <team or school> – <side> – <topic>        (bold title line)
 *   Pulled <date> from openCaselist · <rounds>        (and, for a school,
 *   Teams: AvBe (4 rounds) · CoDa (no disclosure)      who disclosed what)
 *   Summary table: side, position, type, teams, times read, last seen
 *   Pocket  AFF / NEG                (only the sides asked for)
 *     Hat   Affs, Add-ons, T, Theory, K, CP, DA, Case, Other
 *       Block  the position's name
 *         who read it where (an analytic), then its cards: tag + cite +
 *         text, newest version first, each version labelled when it changed
 *     Hat   Round reports           (rounds with a report only)
 *   Pocket  Open-source documents    (download links)
 */

import type { Node as PMNode, Mark } from 'prosemirror-model';
import { schema } from '../../schema/index.js';
import { newHeadingId } from '../../schema/ids.js';
import { CaselistError } from './caselist-api.js';
import { roundLabel, type CaselistCite, type CaselistRound, type Side } from './caselist-model.js';
import {
  citeNodes,
  groupTeamPositions,
  KIND_LABEL,
  KIND_ORDER,
  newestFirst,
  positionKey,
  readMdLines,
  shortDate,
  type Position,
} from './prep-out.js';
import {
  citeCardCovered,
  matchCards,
  placeableCard,
  roundName,
  sourceLine,
  type CardMatch,
  type OpenSourcePull,
  type PlacedCard,
  type RoundDoc,
} from './scout-cards.js';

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
  /** "Harborview AvBe" or "Harborview Academy". */
  subject: string;
  side: ScoutSide;
  caselistName: string;
  teams: ScoutTeamResult[];
  /** Link target for an open-source path. */
  downloadUrl: (path: string) => string;
  now: Date;
  /** The open-source documents read for this search (scout-cards.ts);
   *  absent when none were downloaded. */
  openSource?: OpenSourcePull | null;
}

export const sideLabel = (side: ScoutSide): string => (side === 'A' ? 'Aff' : side === 'N' ? 'Neg' : 'Both sides');
const sideWord = (side: Side): string => (side === 'A' ? 'Aff' : 'Neg');
export const sidesOf = (side: ScoutSide): Side[] => (side === 'both' ? ['A', 'N'] : [side]);
const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`;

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
const linkMark = (href: string): Mark => schema.marks['link']!.create({ href });

function cell(type: 'table_cell' | 'table_header', s: string): PMNode {
  return n[type]!.create(null, [para(s, type === 'table_header' ? [bold()] : [])]);
}

function whereRead(r: CaselistRound): string {
  return [roundLabel(r), shortDate(r.disclosedAt)].filter(Boolean).join(', ');
}

function readingLine(r: CaselistRound, team: string): string {
  const parts = [team, roundLabel(r)].filter(Boolean);
  if (r.opponent) parts.push(`vs ${r.opponent}`);
  if (r.judge) parts.push(`judge ${r.judge}`);
  return parts.join(' · ');
}

function basename(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function summaryTable(positions: Position[], showSide: boolean, showTeams: boolean): PMNode | null {
  if (positions.length === 0) return null;
  const head = [
    ...(showSide ? ['Side'] : []),
    'Position',
    'Type',
    ...(showTeams ? ['Teams'] : []),
    'Times read',
    'Last seen',
  ];
  const rows: PMNode[] = [n['table_row']!.create(null, head.map((h) => cell('table_header', h)))];
  for (const p of positions) {
    rows.push(
      n['table_row']!.create(null, [
        ...(showSide ? [cell('table_cell', sideWord(p.side))] : []),
        cell('table_cell', p.name),
        cell('table_cell', p.kind),
        ...(showTeams ? [cell('table_cell', p.teams.join(', '))] : []),
        cell('table_cell', String(p.readings.length)),
        cell('table_cell', whereRead(p.last)),
      ]),
    );
  }
  return n['table']!.createChecked(null, rows);
}

const italic = (): Mark => schema.marks['italic']!.create();

/** What the open-source documents gave this search, for the doc builder. */
interface CardContext {
  match: CardMatch;
  /** Round id → its document's outcome. */
  docOf: Map<number, RoundDoc>;
}

function placedCards(cards: PlacedCard[]): PMNode[] {
  const out: PMNode[] = [];
  for (const placed of cards) {
    out.push(placeableCard(placed.card.node));
    out.push(para(sourceLine(placed), [italic()]));
  }
  return out;
}

function positionBlock(p: Position, showTeams: boolean, ctx: CardContext | null): PMNode[] {
  const out: PMNode[] = [heading('block', p.name)];
  const by = showTeams && p.teams.length > 0 ? ` · by ${p.teams.join(', ')}` : '';
  out.push(
    n['analytic_unit']!.createChecked(null, [
      n['analytic']!.create({ id: newHeadingId() }, text(`Read ${p.readings.length}× · last seen ${whereRead(p.last)}${by}`)),
      ...p.readings.map((r) => n['card_body']!.create(null, text(readingLine(r.round, showTeams ? r.team : '')))),
    ]),
  );
  const key = positionKey(p.name);
  const dropHeading = (h: string): boolean => positionKey(h) === key;
  // Real cards first; then, from the cite entries, only the cards no real
  // card already shows (a round with no document, a document that could
  // not be read, or a card the documents did not have).
  const cards = ctx?.match.byPosition.get(p.key) ?? [];
  if (cards.length > 0) {
    out.push(para(`From their open-source documents (${plural(cards.length, 'card')})`, [bold()]));
    out.push(...placedCards(cards));
  }
  const covered = cards.length > 0 ? citeCardCovered(cards) : null;
  const versions: Array<{ v: Position['versions'][number]; body: PMNode[]; failed: RoundDoc[] }> = [];
  for (const v of p.versions) {
    const failed = new Map<number, RoundDoc>();
    for (const r of v.readings) {
      const d = ctx?.docOf.get(r.round.id);
      if (d?.status === 'failed') failed.set(d.round.id, d);
    }
    const body = remainingCiteNodes(citeNodes(v.text, { innerHeadings: 'bold', dropHeading }), covered, v.text);
    // Fully shown above, and no round's document failed: nothing to add.
    if (body === null && failed.size === 0) continue;
    versions.push({ v, body: body ?? [para('Every card in this cite entry is shown above.')], failed: [...failed.values()] });
  }
  if (cards.length > 0 && versions.length > 0) out.push(para('From the cite entries (cards not in their documents)', [bold()]));
  const multi = versions.length > 1;
  versions.forEach(({ v, body, failed }, i) => {
    if (multi) {
      const first = v.readings[0]!;
      const who = showTeams && p.teams.length > 1 && first.team ? `${first.team}, ` : '';
      const more = v.readings.length > 1 ? ` (+${v.readings.length - 1} more)` : '';
      out.push(para(`Version ${i + 1} of ${versions.length}: ${who}${roundLabel(first.round)}${more}`, [bold()]));
    }
    for (const d of failed) {
      out.push(para(`Cite entry only for ${roundName(d.round, d.team)}: its open-source document was not read (${d.reason ?? 'error'}).`, [italic()]));
    }
    out.push(...(body.length > 0 ? body : [para('No cites disclosed.')]));
  });
  return out;
}

/** A version's cite nodes without the cards a real card already shows,
 *  and without its heading lines (`#`–`###` in `md`) left with no card
 *  under them. Null when it had cards, every one is shown, and nothing
 *  but headings is left. */
function remainingCiteNodes(nodes: PMNode[], covered: ((card: PMNode) => boolean) | null, md: string): PMNode[] | null {
  if (!covered) return nodes;
  const headings = new Set(readMdLines(md).filter((l) => l.level >= 1 && l.level <= 3).map((l) => l.text));
  const isHead = (x: PMNode | undefined): boolean => !!x && x.type.name === 'paragraph' && headings.has(x.textContent);
  const hadCards = nodes.some((x) => x.type.name === 'card');
  const kept = nodes.filter((x) => x.type.name !== 'card' || !covered(x));
  const pruned = kept.filter((x, i) => !isHead(x) || (kept[i + 1] != null && !isHead(kept[i + 1])));
  if (hadCards && pruned.every((x) => isHead(x))) return null;
  return pruned;
}

function reportsHat(rounds: Array<{ round: CaselistRound; team: string }>): PMNode[] {
  const withReports = rounds.filter((x) => x.round.report.trim());
  if (withReports.length === 0) return [];
  const out: PMNode[] = [heading('hat', 'Round reports')];
  for (const { round, team } of withReports) {
    const lines = round.report.split('\n').map((l) => l.trim()).filter(Boolean);
    const date = shortDate(round.disclosedAt);
    out.push(
      n['analytic_unit']!.createChecked(null, [
        n['analytic']!.create({ id: newHeadingId() }, text(`${readingLine(round, team)}${date ? ` · ${date}` : ''}`)),
        ...lines.map((l) => n['card_body']!.create(null, text(l))),
      ]),
    );
  }
  return out;
}

function roundCount(rounds: CaselistRound[], side: ScoutSide): string {
  const aff = rounds.filter((r) => r.side === 'A').length;
  const neg = rounds.length - aff;
  if (side === 'A') return plural(aff, 'Aff round');
  if (side === 'N') return plural(neg, 'Neg round');
  return `${plural(rounds.length, 'round')} (${aff} Aff, ${neg} Neg)`;
}

function teamStatus(t: ScoutTeamResult, side: ScoutSide): string {
  if (t.status === 'error') return `${t.label} (not loaded: ${t.error ?? 'error'})`;
  if (t.status === 'none') return `${t.label} (no ${side === 'both' ? '' : `${sideLabel(side)} `}disclosure)`;
  return `${t.label} (${plural(t.rounds.length, 'round')})`;
}

/** One line on what the open-source documents gave: how many were read,
 *  which could not be, how many the per-search cap left out, and where
 *  the cards went. Counted per file (one file can serve several rounds). */
function openSourceSummary(docs: RoundDoc[], maxDocs: number, match: CardMatch): string {
  const byPath = new Map<string, RoundDoc>();
  for (const d of docs) if (!byPath.has(d.round.opensource)) byPath.set(d.round.opensource, d);
  const files = [...byPath.values()];
  const ok = files.filter((d) => d.status === 'ok').length;
  const failed = files.filter((d) => d.status === 'failed');
  const skipped = files.filter((d) => d.status === 'skipped').length;
  const parts = [`Open-source documents: read ${ok} of ${plural(files.length, 'document')}`];
  if (failed.length > 0) {
    parts.push(
      `not read: ${failed.map((d) => `${roundName(d.round, d.team)} (${d.reason ?? 'error'})`).join(', ')}, so those rounds show their cite entries`,
    );
  }
  if (skipped > 0) parts.push(`${skipped} not downloaded (Scout reads at most ${maxDocs} per search, newest first; all are linked at the end)`);
  let placed = 0;
  for (const list of match.byPosition.values()) placed += list.length;
  if (ok > 0) {
    parts.push(
      `${plural(placed, 'card')} placed under their positions${match.other.length > 0 ? `, ${match.other.length} more under Other cards` : ''}`,
    );
  }
  return parts.join(' · ');
}

/** Build the Scout document. Throws only on a schema bug. */
export function buildScoutDoc(input: ScoutDocInput): PMNode {
  const sides = sidesOf(input.side);
  const school = input.kind === 'school';
  const teams = input.teams.map((t) => ({ ...t, rounds: t.rounds.filter((r) => sides.includes(r.side)) }));
  const tagged = teams.flatMap((t) => t.rounds.map((round) => ({ round, team: school ? t.label : '' })));
  tagged.sort((a, b) => newestFirst(a.round, b.round));
  const rounds = tagged.map((x) => x.round);
  const grouped = groupTeamPositions(
    teams.filter((t) => t.status === 'ok').map((t) => ({ team: school ? t.label : '', rounds: t.rounds, cites: t.cites })),
  );
  const showTeams = school && teams.filter((t) => t.status === 'ok' && t.cites.length > 0).length > 1;
  const blocks: PMNode[] = [];

  blocks.push(para(`Scout: ${input.subject} – ${sideLabel(input.side)} – ${input.caselistName}`, [bold()]));
  blocks.push(para(`Pulled ${shortDate(input.now.getTime())} from openCaselist · ${roundCount(rounds, input.side)}`));
  if (school) {
    blocks.push(
      para(
        teams.length > 0
          ? `Teams: ${teams.map((t) => teamStatus(t, input.side)).join(' · ')}`
          : 'No teams listed for this school on this caselist.',
      ),
    );
  }

  const all = sides.flatMap((s) => grouped[s]);
  const pull = input.openSource ?? null;
  const pulledDocs = pull ? pull.docs.filter((d) => sides.includes(d.round.side)) : [];
  const ctx: CardContext | null =
    pull && pulledDocs.length > 0
      ? {
          match: matchCards(all, { ...pull, docs: pulledDocs }),
          docOf: new Map(pulledDocs.map((d) => [d.round.id, d])),
        }
      : null;
  if (pull && ctx) blocks.push(para(openSourceSummary(pulledDocs, pull.maxDocs, ctx.match)));

  const table = summaryTable(all, sides.length > 1, showTeams);
  if (table) blocks.push(table);
  else if (rounds.length > 0) blocks.push(para('Rounds are disclosed, but no cites yet.'));
  else blocks.push(para(`Nothing disclosed${input.side === 'both' ? '' : ` on the ${sideLabel(input.side)}`} yet.`));

  for (const side of sides) {
    const positions = grouped[side];
    const sideRounds = tagged.filter((x) => x.round.side === side);
    const reports = reportsHat(sideRounds);
    if (positions.length === 0 && reports.length === 0) {
      if (sides.length > 1 && rounds.length > 0) blocks.push(para(`No ${sideWord(side)} positions disclosed.`));
      continue;
    }
    blocks.push(heading('pocket', side === 'A' ? 'AFF' : 'NEG'));
    for (const kind of KIND_ORDER) {
      const ofKind = positions.filter((p) => p.kind === kind);
      if (ofKind.length === 0) continue;
      blocks.push(heading('hat', KIND_LABEL[kind]));
      for (const p of ofKind) blocks.push(...positionBlock(p, showTeams, ctx));
    }
    blocks.push(...reports);
  }

  const docs = tagged.filter((x) => x.round.opensource);
  if (docs.length > 0) {
    blocks.push(heading('pocket', 'Open-source documents'));
    blocks.push(para('Ctrl+click (Cmd+click on Mac) a document to download and open it.'));
    for (const { round, team } of docs) {
      const label = `${[team, roundLabel(round)].filter(Boolean).join(' ')} (${sideWord(round.side)}${round.opponent ? ` vs ${round.opponent}` : ''}): `;
      const d = ctx?.docOf.get(round.id);
      const note = d?.status === 'failed' ? ` (not read: ${d.reason ?? 'error'})` : d?.status === 'skipped' ? ' (not downloaded)' : '';
      blocks.push(
        n['paragraph']!.create(null, [
          ...text(label),
          ...text(basename(round.opensource), [linkMark(input.downloadUrl(round.opensource))]),
          ...text(note),
        ]),
      );
    }
  }

  if (ctx && ctx.match.other.length > 0) {
    blocks.push(heading('pocket', 'Other cards from their documents'));
    blocks.push(para('Cards from their open-source documents that match no disclosed position, under the headings they had in the document.'));
    const groups = new Map<string, PlacedCard[]>();
    for (const placed of ctx.match.other) {
      const first = placed.readIn[0]!;
      const where = placed.card.headings.join(' › ') || 'No heading';
      const label = `${sides.length > 1 ? `${sideWord(first.round.side)}: ` : ''}${where}`;
      const list = groups.get(label) ?? [];
      list.push(placed);
      groups.set(label, list);
    }
    for (const [label, cards] of groups) {
      blocks.push(heading('hat', label));
      blocks.push(...placedCards(cards));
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

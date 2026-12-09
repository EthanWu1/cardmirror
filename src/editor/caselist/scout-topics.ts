/**
 * Scout's topic choice. In LD and PF one caselist season covers several
 * resolutions, each debated in its own window of the year; openCaselist
 * rounds carry a date and a tournament but no topic. So rounds are put
 * into topic periods by date, from the event's usual calendar:
 *
 *   LD: Sep–Oct, Nov–Dec, Jan–Feb, Mar–Apr (August joins Sep–Oct; May to
 *       July, TOC and late season, joins Mar–Apr)
 *   PF: Sep, Oct, Nov–Dec, Jan, Feb, Mar, Apr on (August joins Sep)
 *   Policy and anything else: one topic for the year (no choice shown)
 *
 * A period is described by what was read in it (the most read 1ACs and
 * the tournaments) rather than by a guessed resolution name, and the user
 * can name it ("Space col"); names are kept per caselist and period.
 * Pure: no network, no DOM.
 */

import type { CaselistCite, CaselistInfo, CaselistRound } from './caselist-model.js';
import { groupTeamPositions } from './prep-out.js';

export type TopicCalendar = 'ld' | 'pf';

/** The caselist's topic calendar, or null when it has one topic a year. */
export function topicCalendar(c: Pick<CaselistInfo, 'event'> | null | undefined): TopicCalendar | null {
  const e = (c?.event ?? '').toLowerCase().trim();
  if (e === 'ld' || e === 'lincoln-douglas' || e === 'lincoln douglas') return 'ld';
  if (e === 'pf' || e === 'pofo' || e === 'public forum' || e === 'public-forum') return 'pf';
  return null;
}


/** Periods of a season in order, as [label, months (0 = Jan)]. */
const PERIODS: Record<TopicCalendar, Array<[string, number[]]>> = {
  ld: [
    ['Sep–Oct', [7, 8, 9]],
    ['Nov–Dec', [10, 11]],
    ['Jan–Feb', [0, 1]],
    ['Mar–Apr', [2, 3, 4, 5, 6]],
  ],
  pf: [
    ['Sep', [7, 8]],
    ['Oct', [9]],
    ['Nov–Dec', [10, 11]],
    ['Jan', [0]],
    ['Feb', [1]],
    ['Mar', [2]],
    ['Apr on', [3, 4, 5, 6]],
  ],
};

export interface PeriodRef {
  /** "2025-2": season start year and period number; "undated". */
  id: string;
  /** "Jan–Feb". */
  window: string;
  /** Sort key: larger is newer. */
  order: number;
}

/** The period a round disclosed at `ms` falls in (UTC months). */
export function periodOf(ms: number | null, cal: TopicCalendar): PeriodRef {
  if (ms == null || !Number.isFinite(ms)) return { id: 'undated', window: 'Undated', order: -1 };
  const d = new Date(ms);
  const month = d.getUTCMonth();
  const season = month >= 7 ? d.getUTCFullYear() : d.getUTCFullYear() - 1;
  const index = PERIODS[cal].findIndex(([, months]) => months.includes(month));
  return { id: `${season}-${index + 1}`, window: PERIODS[cal][index]![0], order: season * 100 + index };
}

export interface TopicPeriod extends PeriodRef {
  /** Rounds in this period, across teams. */
  rounds: number;
  /** The most read 1ACs (at most two), most read first. */
  affs: string[];
  /** The tournaments (at most two), most rounds first. */
  tournaments: string[];
}

export interface TopicTeam {
  /** Short team label in a school search, '' otherwise. */
  label: string;
  rounds: CaselistRound[];
  cites: CaselistCite[];
}

const GENERIC = /^(?:1ac|2ac|1ar|2ar|aff|affirmative)(?:\s*\(.*\))?$/i;

function topCounts(items: string[], limit: number): string[] {
  const counts = new Map<string, number>();
  for (const s of items) if (s) counts.set(s, (counts.get(s) ?? 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([s]) => s);
}

/** Keep only the rounds (and their cites) that fall in `periodId`. */
export function teamsInPeriod<T extends TopicTeam>(teams: T[], cal: TopicCalendar, periodId: string): T[] {
  return teams.map((t) => {
    const rounds = t.rounds.filter((r) => periodOf(r.disclosedAt, cal).id === periodId);
    const ids = new Set(rounds.map((r) => r.id));
    return { ...t, rounds, cites: t.cites.filter((c) => ids.has(c.roundId)) };
  });
}

/** The periods that have rounds, newest first, each with its hint. */
export function topicPeriods(teams: TopicTeam[], cal: TopicCalendar): TopicPeriod[] {
  const refs = new Map<string, PeriodRef>();
  for (const t of teams) for (const r of t.rounds) {
    const p = periodOf(r.disclosedAt, cal);
    if (!refs.has(p.id)) refs.set(p.id, p);
  }
  const out: TopicPeriod[] = [];
  for (const ref of refs.values()) {
    const inPeriod = teamsInPeriod(teams, cal, ref.id);
    const rounds = inPeriod.flatMap((t) => t.rounds);
    const positions = groupTeamPositions(inPeriod.map((t) => ({ team: t.label, rounds: t.rounds, cites: t.cites })));
    const affs = positions.A.filter((p) => p.kind === 'Aff' && !GENERIC.test(p.name))
      .sort((a, b) => b.readings.length - a.readings.length || a.name.localeCompare(b.name))
      .slice(0, 2)
      .map((p) => p.name);
    out.push({ ...ref, rounds: rounds.length, affs, tournaments: topCounts(rounds.map((r) => r.tournament.trim()), 2) });
  }
  return out.sort((a, b) => b.order - a.order);
}

/** "Jan–Feb · Space Col · Harvard, Emory", or with the user's name first:
 *  "Space col (Jan–Feb) · Harvard, Emory". */
export function topicLabel(p: TopicPeriod, name?: string): string {
  const head = name ? `${name} (${p.window})` : p.window;
  const what = name ? [] : p.affs.length > 0 ? [p.affs.join(', ')] : [];
  const where = p.tournaments.length > 0 ? [p.tournaments.join(', ')] : [];
  return [head, ...what, ...where].join(' · ');
}

/** Settings key for a period's name. */
export const topicNameKey = (caselist: string, periodId: string): string => `${caselist}:${periodId}`;


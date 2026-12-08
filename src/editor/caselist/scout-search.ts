/**
 * Scout's one search box: schools and teams together, ranked by how well
 * they match. Pure — the dialog supplies the schools (one request per
 * caselist, cached) and whichever schools' teams it has loaded so far.
 *
 * openCaselist lists teams per school, so a team can only be found once
 * its school's teams are loaded. The matcher says which school to load
 * next (`wantTeamsOf`): the school the query starts with ("westminster
 * ap"), or the best of at most three schools the query's first words
 * match. Debater names and team codes search every school loaded so far.
 *
 * Also here: which caselist the dialog opens on.
 */

import type { CaselistInfo, CaselistSchool, CaselistTeam } from './caselist-model.js';
import { norm, schoolPrefix, score } from './opponent-match.js';

export type ScoutSuggestion =
  | { kind: 'school'; school: CaselistSchool; label: string; detail: string; score: number }
  | { kind: 'team'; school: CaselistSchool; team: CaselistTeam; label: string; detail: string; score: number };

export interface ScoutMatch {
  suggestions: ScoutSuggestion[];
  /** A school whose teams are needed (and not loaded yet), or null. */
  wantTeamsOf: CaselistSchool | null;
}

/** "AvBe" → "ab": the capitals of a team code, which is how debaters say
 *  it ("Westminster AP"). Falls back to the debaters' last-name initials. */
export function teamInitials(team: CaselistTeam): string {
  const caps = team.name.replace(/[^A-Z]/g, '');
  if (caps.length >= 2 && caps.length <= 4) return caps.toLowerCase();
  const lasts = team.debaters.map((d) => d.split(/\s+/).pop() ?? '').filter(Boolean);
  return lasts.map((l) => l[0]!.toLowerCase()).join('');
}

/** A team's label without its school's name in front: "Harborview AvBe"
 *  → "AvBe". */
export function shortTeamLabel(school: CaselistSchool, team: CaselistTeam): string {
  const label = team.displayName.trim();
  for (const prefix of [school.displayName, school.name]) {
    const p = prefix.trim();
    if (p && label.toLowerCase().startsWith(`${p.toLowerCase()} `)) {
      const rest = label.slice(p.length).trim();
      if (rest) return rest;
    }
  }
  return team.name || label;
}

function teamFields(school: CaselistSchool, team: CaselistTeam): string[] {
  const initials = teamInitials(team);
  const short = shortTeamLabel(school, team);
  return [
    team.displayName,
    team.name,
    ...team.debaters,
    `${school.displayName} ${team.name}`,
    `${school.name} ${team.name}`,
    `${school.displayName} ${initials}`,
    `${school.name} ${initials}`,
    `${short} ${initials}`,
  ];
}

const tokens = (q: string): string[] => norm(q).split(' ').filter(Boolean);

function schoolDetail(school: CaselistSchool, teams: CaselistTeam[] | undefined): string {
  const parts = [school.state];
  if (teams) parts.push(`${teams.length} team${teams.length === 1 ? '' : 's'}`);
  return parts.filter(Boolean).join(' · ');
}

/**
 * Rank schools and teams for `query`. `teamsOf` answers for schools whose
 * teams are loaded (undefined otherwise); `loaded` lists those schools.
 */
export function scoutSearch(
  query: string,
  schools: CaselistSchool[],
  teamsOf: (school: CaselistSchool) => CaselistTeam[] | undefined,
  limit = 10,
): ScoutMatch {
  const q = norm(query);
  if (!q) return { suggestions: [], wantTeamsOf: null };
  const bySchool = new Map<string, ScoutSuggestion>();
  const byTeam = new Map<string, ScoutSuggestion>();
  const addSchool = (school: CaselistSchool, s: number): void => {
    const prev = bySchool.get(school.name);
    if (prev && prev.score >= s) return;
    bySchool.set(school.name, {
      kind: 'school',
      school,
      label: school.displayName,
      detail: schoolDetail(school, teamsOf(school)),
      score: s,
    });
  };
  const addTeam = (school: CaselistSchool, team: CaselistTeam, s: number): void => {
    const id = `${school.name}\u0000${team.name}`;
    const prev = byTeam.get(id);
    if (prev && prev.score >= s) return;
    byTeam.set(id, { kind: 'team', school, team, label: team.displayName, detail: team.debaters.join(' & '), score: s });
  };

  // Schools by name; an exact name ranks first.
  for (const school of schools) {
    const s = score(query, school.displayName, school.name);
    if (s <= 0) continue;
    const exact = norm(school.displayName) === q || norm(school.name) === q;
    addSchool(school, s + (exact ? 20 : 0));
  }

  // "Westminster ap": the school, then its teams matching the rest.
  const prefix = schoolPrefix(query, schools);
  if (prefix) {
    const teams = teamsOf(prefix.school);
    addSchool(prefix.school, prefix.rest ? 5 : 100);
    for (const team of teams ?? []) {
      if (!prefix.rest) addTeam(prefix.school, team, 50);
      else {
        const s = score(prefix.rest, team.name, teamInitials(team), shortTeamLabel(prefix.school, team), ...team.debaters);
        if (s > 0) addTeam(prefix.school, team, 60 + s);
      }
    }
  }

  // Teams at every loaded school: code, initials, debater names.
  for (const school of schools) {
    const teams = teamsOf(school);
    if (!teams) continue;
    for (const team of teams) {
      const s = score(query, ...teamFields(school, team));
      if (s > 0) addTeam(school, team, s);
    }
  }

  const ranked = [...bySchool.values(), ...byTeam.values()]
    .sort(
      (a, b) =>
        b.score - a.score ||
        (a.kind === b.kind ? 0 : a.kind === 'school' ? -1 : 1) ||
        a.label.localeCompare(b.label),
    )
    .slice(0, limit);

  return { suggestions: ranked, wantTeamsOf: nextSchoolToLoad(query, schools, teamsOf, prefix?.school ?? null) };
}

/** The school whose teams to fetch next, or null: the prefix school, else
 *  the best unloaded one of at most three schools the query's leading
 *  words (three letters or more) match. */
function nextSchoolToLoad(
  query: string,
  schools: CaselistSchool[],
  teamsOf: (school: CaselistSchool) => CaselistTeam[] | undefined,
  prefixSchool: CaselistSchool | null,
): CaselistSchool | null {
  if (prefixSchool) return teamsOf(prefixSchool) ? null : prefixSchool;
  const words = tokens(query);
  for (let k = words.length; k >= 1; k--) {
    const lead = words.slice(0, k).join(' ');
    if (lead.length < 3) break;
    const hits = schools
      .map((school) => ({ school, s: score(lead, school.displayName, school.name) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s);
    if (hits.length === 0) continue;
    if (hits.length > 3) return null;
    return hits.find((x) => !teamsOf(x.school))?.school ?? null;
  }
  return null;
}

/**
 * The caselist Scout opens on. The remembered one if it is still current;
 * if it has been archived (a new season started), the newest current
 * caselist for the same event and level; with nothing remembered, the
 * newest current one. (The event is learned from the user's own pick:
 * no other setting says it reliably.) `lists` is sorted current-first,
 * newest-first (readCaselists).
 */
export function pickDefaultCaselist(lists: CaselistInfo[], remembered: string): CaselistInfo | null {
  const current = lists.filter((c) => !c.archived);
  const newest = (event: string, level?: string): CaselistInfo | undefined =>
    current.find((c) => c.event.toLowerCase() === event.toLowerCase() && (level == null || !level || c.level === level));
  const rem = lists.find((c) => c.slug === remembered.trim());
  if (rem && !rem.archived) return rem;
  if (rem?.event) {
    const next = newest(rem.event, rem.level) ?? newest(rem.event);
    if (next) return next;
  }
  return current[0] ?? rem ?? lists[0] ?? null;
}

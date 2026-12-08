/**
 * Type-ahead over a caselist's schools and teams for the Prep Out and
 * Import from Caselist dialogs. Schools come in one request; a school's
 * teams come in another, so the matcher also says which school's teams
 * the caller should fetch next (`wantTeamsOf`).
 *
 * "harb" → schools matching "harb". "harborview av" (or picking the
 * Harborview row) → Harborview's teams matching "av", by team code,
 * display name or debater name.
 */

import type { CaselistSchool, CaselistTeam } from './caselist-model.js';

export type OpponentSuggestion =
  | { kind: 'school'; school: CaselistSchool; label: string; detail: string }
  | { kind: 'team'; school: CaselistSchool; team: CaselistTeam; label: string; detail: string };

export interface OpponentMatch {
  suggestions: OpponentSuggestion[];
  /** A school whose teams are needed (and not loaded yet), or null. */
  wantTeamsOf: CaselistSchool | null;
}

export const norm = (s: string): string =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

/** 0 = no match, higher = better. Every query token must match. */
export function score(query: string, ...fields: string[]): number {
  const tokens = norm(query).split(' ').filter(Boolean);
  if (tokens.length === 0) return 1;
  let best = 0;
  for (const field of fields) {
    const f = norm(field);
    if (!f) continue;
    const words = f.split(' ');
    let s = 0;
    let ok = true;
    for (const t of tokens) {
      if (words.some((w) => w === t)) s += 4;
      else if (words.some((w) => w.startsWith(t))) s += 3;
      else if (f.includes(t)) s += 1;
      else {
        ok = false;
        break;
      }
    }
    if (ok) {
      if (f.startsWith(norm(query))) s += 2;
      best = Math.max(best, s);
    }
  }
  return best;
}

function schoolSuggestion(school: CaselistSchool): OpponentSuggestion {
  return { kind: 'school', school, label: school.displayName, detail: school.state };
}

function teamSuggestion(school: CaselistSchool, team: CaselistTeam): OpponentSuggestion {
  return { kind: 'team', school, team, label: team.displayName, detail: team.debaters.join(' & ') };
}

/** The school the query starts with (longest name wins), and the rest. */
export function schoolPrefix(query: string, schools: CaselistSchool[]): { school: CaselistSchool; rest: string } | null {
  const q = norm(query);
  let found: { school: CaselistSchool; rest: string; len: number } | null = null;
  for (const school of schools) {
    for (const name of [school.displayName, school.name]) {
      const n = norm(name);
      if (!n) continue;
      if (q === n || q.startsWith(`${n} `)) {
        if (!found || n.length > found.len) found = { school, rest: q.slice(n.length).trim(), len: n.length };
      }
    }
  }
  return found ? { school: found.school, rest: found.rest } : null;
}

export function matchOpponents(
  query: string,
  schools: CaselistSchool[],
  teamsOf: (school: CaselistSchool) => CaselistTeam[] | undefined,
  limit = 8,
): OpponentMatch {
  if (!norm(query)) return { suggestions: [], wantTeamsOf: null };
  const prefix = schoolPrefix(query, schools);
  if (prefix) {
    const teams = teamsOf(prefix.school);
    if (!teams) return { suggestions: [schoolSuggestion(prefix.school)], wantTeamsOf: prefix.school };
    const ranked = teams
      .map((team) => ({ team, s: prefix.rest ? score(prefix.rest, team.name, team.displayName, ...team.debaters) : 1 }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s || a.team.displayName.localeCompare(b.team.displayName))
      .slice(0, limit)
      .map((x) => teamSuggestion(prefix.school, x.team));
    return { suggestions: ranked, wantTeamsOf: null };
  }
  const ranked = schools
    .map((school) => ({ school, s: score(query, school.displayName, school.name) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || a.school.displayName.localeCompare(b.school.displayName))
    .slice(0, limit);
  // One school left: fetch its teams so they can show next.
  const only = ranked.length === 1 ? ranked[0]!.school : null;
  return {
    suggestions: ranked.map((x) => schoolSuggestion(x.school)),
    wantTeamsOf: only && !teamsOf(only) ? only : null,
  };
}

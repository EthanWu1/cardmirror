/**
 * Typed, defensive readers for openCaselist API rows (see caselist-api.ts
 * for the shapes). Anything malformed is dropped rather than trusted, and
 * every string is trimmed — the rows are user-typed on the caselist.
 */

import { CaselistError } from './caselist-api.js';

export interface CaselistInfo {
  /** URL slug, e.g. "hspolicy25". */
  slug: string;
  /** Display name, e.g. "High School Policy 2025-26". */
  name: string;
  year: number | null;
  event: string;
  /** "hs", "college", … ('' when not given). */
  level: string;
  archived: boolean;
}

export interface CaselistSchool {
  /** URL name used in API paths. */
  name: string;
  displayName: string;
  state: string;
}

export interface CaselistTeam {
  /** URL name used in API paths, e.g. "JoLe". */
  name: string;
  /** e.g. "Greenhill JoLe". */
  displayName: string;
  debaters: string[];
}

export type Side = 'A' | 'N';

export interface CaselistRound {
  id: number;
  side: Side;
  tournament: string;
  round: string;
  opponent: string;
  judge: string;
  report: string;
  /** openCaselist download path of the open-source doc, or ''. */
  opensource: string;
  video: string;
  /** ms since epoch of when it was disclosed (created_at), or null. */
  disclosedAt: number | null;
}

export interface CaselistCite {
  id: number;
  roundId: number;
  title: string;
  /** Markdown-ish text as uploaded (Verbatim's caselist export). */
  cites: string;
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');
const num = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) return Number(v.trim());
  return null;
};
const time = (v: unknown): number | null => {
  if (typeof v !== 'string' || !v) return null;
  // MySQL DATETIME comes as "2025-10-04T18:22:00.000Z" or "2025-10-04 18:22:00".
  const t = Date.parse(v.includes('T') ? v : v.replace(' ', 'T') + 'Z');
  return Number.isFinite(t) ? t : null;
};

/** A school / team URL name usable as one path segment. */
const okName = (name: string): boolean => !!name && name !== '.' && name !== '..' && !/[\u0000-\u001f]/.test(name);

function rows(data: unknown): Record<string, unknown>[] {
  if (!Array.isArray(data)) throw new CaselistError('bad-response');
  return data.filter((r): r is Record<string, unknown> => r != null && typeof r === 'object');
}

export function readCaselists(data: unknown): CaselistInfo[] {
  const out: CaselistInfo[] = [];
  for (const r of rows(data)) {
    // The live API returns DB rows (`name` = slug, `display_name`); the
    // OpenAPI schema says `slug` / `name`. Accept both.
    const slug = str(r['slug']) || str(r['name']);
    if (!slug || !/^[A-Za-z0-9_-]+$/.test(slug)) continue;
    const name = str(r['display_name']) || (str(r['slug']) ? str(r['name']) : '') || slug;
    out.push({
      slug,
      name,
      year: num(r['year']),
      event: str(r['event']),
      level: str(r['level']),
      archived: r['archived'] === true || r['archived'] === 1,
    });
  }
  // Current seasons first, then newest year first, then name.
  return out.sort(
    (a, b) =>
      Number(a.archived) - Number(b.archived) ||
      (b.year ?? 0) - (a.year ?? 0) ||
      a.name.localeCompare(b.name),
  );
}

export function readSchools(data: unknown): CaselistSchool[] {
  const out: CaselistSchool[] = [];
  for (const r of rows(data)) {
    const name = str(r['name']);
    if (!okName(name)) continue;
    out.push({ name, displayName: str(r['display_name']) || str(r['displayName']) || name, state: str(r['state']) });
  }
  return out.sort((a, b) => a.displayName.localeCompare(b.displayName));
}

export function readTeams(data: unknown): CaselistTeam[] {
  const out: CaselistTeam[] = [];
  for (const r of rows(data)) {
    const name = str(r['name']);
    if (!okName(name)) continue;
    const debaters: string[] = [];
    for (let i = 1; i <= 4; i++) {
      const full = `${str(r[`debater${i}_first`])} ${str(r[`debater${i}_last`])}`.trim();
      if (full) debaters.push(full);
    }
    out.push({ name, displayName: str(r['display_name']) || name, debaters });
  }
  return out.sort((a, b) => a.displayName.localeCompare(b.displayName));
}

export function readRounds(data: unknown): CaselistRound[] {
  const out: CaselistRound[] = [];
  for (const r of rows(data)) {
    const id = num(r['round_id']);
    const sideRaw = str(r['side']).toUpperCase();
    if (id == null || (sideRaw !== 'A' && sideRaw !== 'N')) continue;
    out.push({
      id,
      side: sideRaw,
      tournament: str(r['tournament']),
      round: str(r['round']),
      opponent: str(r['opponent']),
      judge: str(r['judge']),
      report: typeof r['report'] === 'string' ? r['report'].replace(/\r\n?/g, '\n').trim() : '',
      opensource: str(r['opensource']),
      video: str(r['video']),
      disclosedAt: time(r['created_at']) ?? time(r['updated_at']),
    });
  }
  return out;
}

export function readCites(data: unknown): CaselistCite[] {
  const out: CaselistCite[] = [];
  for (const r of rows(data)) {
    const id = num(r['cite_id']);
    const roundId = num(r['round_id']);
    if (id == null || roundId == null) continue;
    const cites = typeof r['cites'] === 'string' ? r['cites'].replace(/\r\n?/g, '\n') : '';
    out.push({ id, roundId, title: str(r['title']), cites });
  }
  return out;
}

/** "Greenhill JoLe" style label for a round's place in the season. */
export function roundLabel(r: Pick<CaselistRound, 'tournament' | 'round'>): string {
  const round = r.round && /^\d+$/.test(r.round) ? `R${r.round}` : r.round;
  return [r.tournament, round].filter(Boolean).join(' ') || 'Round';
}

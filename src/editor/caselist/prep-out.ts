/**
 * Grouping a team's (or a school's) openCaselist disclosure into
 * positions, and turning cite text into document nodes. Pure — no
 * network, no DOM — so it is tested directly against fixture JSON. The
 * Scout document itself is built in scout-doc.ts.
 *
 * Grouping. A cite entry is titled by whoever disclosed it ("1AC - Heg",
 * "Spending DA", "1NC", "T - Subsets R4 vs Westminster"). Entries titled
 * with a bare speech name ("1NC", "2AC", or nothing left once the round
 * noise is gone) usually hold several positions, one per top-level
 * markdown heading, so they are split at those headings. Each piece is
 * keyed by its title with the noise removed (speech prefix or suffix,
 * round, tournament, "vs ..."), so the same DA read at four tournaments —
 * or by three teams from one school — lands in one position. Identical
 * text read again counts as another reading of the same version; changed
 * text becomes a new version.
 */

import type { Node as PMNode, Mark } from 'prosemirror-model';
import { schema } from '../../schema/index.js';
import { newHeadingId } from '../../schema/ids.js';
import type { CaselistCite, CaselistRound, Side } from './caselist-model.js';

export type PositionKind = 'Aff' | 'Add-on' | 'T' | 'Theory' | 'K' | 'CP' | 'DA' | 'Case' | 'Other';

/** Hat order inside a side's Pocket. */
export const KIND_ORDER: readonly PositionKind[] = ['Aff', 'Add-on', 'T', 'Theory', 'K', 'CP', 'DA', 'Case', 'Other'];

/** Hat titles. */
export const KIND_LABEL: Record<PositionKind, string> = {
  Aff: 'Affs',
  'Add-on': 'Add-ons',
  T: 'T',
  Theory: 'Theory',
  K: 'K',
  CP: 'CP',
  DA: 'DA',
  Case: 'Case',
  Other: 'Other',
};

export interface PositionReading {
  round: CaselistRound;
  /** Who read it ('' when only one team is in play). */
  team: string;
  /** The section's text (markdown-ish), heading line removed. */
  text: string;
}

export interface PositionVersion {
  text: string;
  /** Newest first. */
  readings: PositionReading[];
}

export interface Position {
  key: string;
  name: string;
  side: Side;
  kind: PositionKind;
  /** Teams that read it, most recent reader first ('' entries dropped). */
  teams: string[];
  /** Newest first. */
  readings: PositionReading[];
  /** Newest first (by each version's newest reading). */
  versions: PositionVersion[];
  /** The newest reading's round. */
  last: CaselistRound;
}

const SPEECH = '(?:[12]\\s*)?(?:ac|nc|ar|nr)';
const GENERIC_SPEECH = new RegExp(`^${SPEECH}$`, 'i');
const SIDE_WORD = /^(?:aff|neg|affirmative|negative)$/i;
// A speech name may be followed by just a space ("1NC Cap K"); "Aff" /
// "Neg" only with a separator, so "Neg flex" keeps its first word.
const LEAD_NOISE = new RegExp(`^(?:${SPEECH}\\b\\s*[-–—:|/]*|(?:aff|neg)\\s*[-–—:|/]+)\\s*`, 'i');
const ANSWER_PREFIX = /^(?:a2|a\/t)\b\s*[-–—:|/]*\s*|^at\s*[-–—:|/]+\s*/i;
const TRAIL_NOISE = new RegExp(`\\s*[-–—:|/(]*\\s*\\b${SPEECH}\\)?$`, 'i');
const ELIMS =
  /\b(?:doubles|octas|octos|octafinals|quarters|quarterfinals|semis|semifinals|finals|dubs|trips|triples|elims|partials)\b/gi;

/** Newest first: disclosure time, then round id. */
export function newestFirst(a: CaselistRound, b: CaselistRound): number {
  return (b.disclosedAt ?? 0) - (a.disclosedAt ?? 0) || b.id - a.id;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A cite title with the per-round noise taken off: tournament name,
 *  round number, elim names, "vs Opponent", stray separators. Keeps a
 *  speech prefix. '' when nothing is left (a title like "Glenbrooks R1"). */
export function cleanTitle(title: string, round?: Pick<CaselistRound, 'tournament' | 'opponent'>): string {
  // Capped first: the trailing-separator trims below are quadratic on
  // long dash runs, and a title can come from document text.
  let t = title.slice(0, 300).replace(/[*_`#]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (round?.tournament) {
    t = t.replace(new RegExp(`(?<![A-Za-z0-9])${escapeRe(round.tournament)}(?![A-Za-z0-9])`, 'ig'), ' ');
  }
  t = t
    .replace(/\(\s*(?:vs\.?|versus)\s[^)]*\)/gi, ' ')
    .replace(/\b(?:vs\.?|versus)\s+.*$/i, ' ')
    .replace(/\b(?:round|rd|r)\s*\.?\s*\d+\b/gi, ' ')
    .replace(ELIMS, ' ')
    .replace(/\(\s*\)|\[\s*\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // Separators left dangling at either end, possibly several.
  for (let i = 0; i < 3; i++) {
    const next = t.replace(/\s*[-–—:|/,]+\s*$/g, '').replace(/^\s*[-–—:|/,]+\s*/g, '').trim();
    if (next === t) break;
    t = next;
  }
  return t;
}

/** Display name: the clean title without speech or side words at either
 *  end ("1NC - Cap K" → "Cap K", "Cap K (2NR)" → "Cap K", "AT: Cap K" →
 *  "Cap K"). A bare speech name stays ("1AC"). */
export function displayName(clean: string): string {
  let s = clean.trim();
  for (let i = 0; i < 3; i++) {
    const next = s.replace(LEAD_NOISE, '').replace(ANSWER_PREFIX, '').trim();
    if (next === s) break;
    s = next;
  }
  s = s.replace(TRAIL_NOISE, '').replace(/\s*[-–—:|/,]+\s*$/, '').trim();
  if (s && !SIDE_WORD.test(s)) return s;
  const bare = clean.trim();
  if (GENERIC_SPEECH.test(bare)) return bare.replace(/\s+/g, '').toUpperCase();
  if (SIDE_WORD.test(bare)) return bare[0]!.toUpperCase() + bare.slice(1).toLowerCase();
  return bare;
}

/** Grouping key: lowercased display name, punctuation and synonyms folded. */
export function positionKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/[‘’'"“”.,;!?()[\]{}]/g, '')
    .replace(/[-–—:|/&+]+/g, ' ')
    .replace(/\bdisad(?:vantage)?s?\b/g, 'da')
    .replace(/\bcounter ?plans?\b/g, 'cp')
    .replace(/\bkritik\b|\bcritique\b/g, 'k')
    .replace(/\btopicality\b/g, 't')
    .replace(/\badvantage\b/g, 'adv')
    // The usual short forms, so "Capitalism Kritik" meets "Cap K".
    .replace(/\bcapitalism\b/g, 'cap')
    .replace(/\bhegemony\b/g, 'heg')
    .replace(/\beconomy\b/g, 'econ')
    .replace(/\bconditionality\b/g, 'condo')
    .replace(/\s+/g, ' ')
    .trim();
}

function negKind(n: string): PositionKind | null {
  if (/^t\b|\btopicality\b/.test(n)) return 'T';
  if (/\btheory\b|\bcondo\b|\bconditionality\b|\bpics? bad\b|\bvagueness\b|\bspec\b/.test(n)) return 'Theory';
  if (/\bk\b|\bkritik\b|\bcritique\b/.test(n)) return 'K';
  if (/\bcps?\b|\bcounter ?plans?\b|\bpic\b/.test(n)) return 'CP';
  if (/\bdas?\b|\bdisad/.test(n)) return 'DA';
  if (/\bcase\b|\bsolvency\b|\badv(?:antage)?s?\b|\binherency\b/.test(n)) return 'Case';
  return null;
}

/** The Hat a position goes under. On the Aff, the aff itself is "Aff"
 *  (anything not obviously an answer to a neg position); add-ons are
 *  their own; answers to T / K / CP / DA keep that type. */
export function classifyPosition(name: string, side: Side): PositionKind {
  const n = name.toLowerCase().trim();
  if (side === 'A') {
    if (/\badd[- ]?ons?\b/.test(n)) return 'Add-on';
    if (/^(?:2\s*ac|[12]\s*ar)$/.test(n)) return 'Other';
    if (/\b1ac\b|\baff(?:irmative)?\b|\bplan\b|\badv(?:antage)?s?\b/.test(n)) return 'Aff';
    const k = negKind(n);
    return k && k !== 'Case' ? k : 'Aff';
  }
  return negKind(n) ?? 'Other';
}

interface MdLine {
  level: number; // 0 = text, -1 = blank line
  text: string;
}

/** Split markdown-ish cite text into lines with heading levels, markdown
 *  emphasis and HTML tags stripped. Runs of blank lines become one level -1 marker. */
export function readMdLines(text: string): MdLine[] {
  const out: MdLine[] = [];
  for (const raw of text.split('\n')) {
    const m = /^\s*(#{1,6})\s*(.*)$/.exec(raw);
    const level = m ? m[1]!.length : 0;
    // Emphasis patterns use negated classes, so a long card line (often
    // 10k+ characters) is neither cut nor slow.
    const body = (m ? m[2]! : raw)
      .replace(/<[^>]{1,200}>/g, '')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/(^|\s)\*([^*\s][^*]*)\*(?=\s|$)/g, '$1$2')
      .replace(/(^|\s)_([^_\s][^_]*)_(?=\s|$)/g, '$1$2')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/\s+/g, ' ')
      .trim();
    if (!body) {
      if (out.length > 0 && out[out.length - 1]!.level !== -1) out.push({ level: -1, text: '' });
      continue;
    }
    out.push({ level, text: body });
  }
  return out;
}

/** The sections of one cite entry: a bare-speech title (or one with
 *  nothing left but round noise) with top-level headings splits at them;
 *  anything else is one section. A 1AC never splits — its headings are
 *  advantages, not separate positions. */
export function splitCite(cite: CaselistCite, round: CaselistRound): Array<{ title: string; text: string }> {
  const clean = cleanTitle(cite.title, round);
  const fallback = clean || (round.side === 'A' ? '1AC' : '1NC');
  const splittable = !clean
    ? round.side === 'N'
    : GENERIC_SPEECH.test(clean)
      ? !/^1\s*ac$/i.test(clean)
      : round.side === 'N' && SIDE_WORD.test(clean);
  if (splittable) {
    const lines = cite.cites.split('\n');
    const levels = lines.map((l) => /^\s*(#{1,6})\s*\S/.exec(l)?.[1]!.length ?? 0).filter((n) => n > 0 && n <= 3);
    if (levels.length > 0) {
      const top = Math.min(...levels);
      const sections: Array<{ title: string; lines: string[] }> = [];
      let current: { title: string; lines: string[] } | null = null;
      const lead: string[] = [];
      for (const line of lines) {
        const m = /^\s*(#{1,6})\s*(.*\S)\s*$/.exec(line);
        if (m && m[1]!.length === top) {
          current = { title: m[2]!.replace(/[*_`]+/g, '').trim(), lines: [] };
          sections.push(current);
        } else if (current) current.lines.push(line);
        else lead.push(line);
      }
      const out: Array<{ title: string; text: string }> = [];
      if (lead.join('').trim()) out.push({ title: fallback, text: lead.join('\n') });
      for (const s of sections) out.push({ title: s.title || fallback, text: s.lines.join('\n') });
      if (out.length > 0) return out;
    }
  }
  return [{ title: fallback, text: cite.cites }];
}

const normText = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase();

/** The Hat for a group: the display name says it best ("T - Subsets"
 *  out of "2AC - T - Subsets"); the clean title may still carry "1AC".
 *  The Aff default only applies when neither names a type. */
function kindOfGroup(name: string, clean: string, side: Side): PositionKind {
  const n = name.toLowerCase().trim();
  const c = clean.toLowerCase().trim();
  if (side === 'N') return negKind(n) ?? negKind(c) ?? 'Other';
  const byName = classifyPosition(name, side);
  if (byName !== 'Aff') return byName;
  const k = negKind(n) ?? negKind(c);
  return k && k !== 'Case' && !/\b1ac\b|\baff(?:irmative)?\b|\bplan\b|\badv(?:antage)?s?\b/.test(n) ? k : classifyPosition(clean, side);
}

/** One team's disclosure, as fed to the grouping. */
export interface TeamDisclosure {
  /** Short label shown in the doc ('' for a single-team scout). */
  team: string;
  rounds: CaselistRound[];
  cites: CaselistCite[];
}

/** Group every cite section across rounds — and across teams, for a
 *  school — into positions, per side. A bare speech name ("1AC", "1NC")
 *  says nothing about what was read, so with several teams it stays
 *  per team instead of merging different teams' speeches. */
export function groupTeamPositions(teams: TeamDisclosure[]): Record<Side, Position[]> {
  const multi = teams.filter((t) => t.cites.length > 0).length > 1;
  const groups = new Map<string, { side: Side; names: string[]; cleans: string[]; readings: PositionReading[] }>();
  for (const t of teams) {
    const byId = new Map(t.rounds.map((r) => [r.id, r]));
    for (const cite of t.cites) {
      const round = byId.get(cite.roundId);
      if (!round) continue;
      for (const section of splitCite(cite, round)) {
        const clean = cleanTitle(section.title, round) || section.title;
        const base = displayName(clean);
        const generic = GENERIC_SPEECH.test(base) || SIDE_WORD.test(base);
        const name = generic && multi && t.team ? `${base} (${t.team})` : base;
        const key = `${round.side}:${positionKey(name)}`;
        let g = groups.get(key);
        if (!g) {
          g = { side: round.side, names: [], cleans: [], readings: [] };
          groups.set(key, g);
        }
        g.names.push(name);
        g.cleans.push(clean);
        g.readings.push({ round, team: t.team, text: section.text });
      }
    }
  }
  const out: Record<Side, Position[]> = { A: [], N: [] };
  for (const [key, g] of groups) {
    const readings = [...g.readings].sort((a, b) => newestFirst(a.round, b.round));
    // Name as most recently written.
    const newest = g.readings.indexOf(readings[0]!);
    const name = g.names[newest] ?? g.names[0]!;
    const clean = g.cleans[newest] ?? name;
    const versions: PositionVersion[] = [];
    for (const reading of readings) {
      const n = normText(reading.text);
      const v = versions.find((x) => normText(x.text) === n);
      if (v) v.readings.push(reading);
      else versions.push({ text: reading.text, readings: [reading] });
    }
    const teamsRead: string[] = [];
    for (const r of readings) if (r.team && !teamsRead.includes(r.team)) teamsRead.push(r.team);
    out[g.side].push({
      key,
      name,
      side: g.side,
      kind: kindOfGroup(name, clean, g.side),
      teams: teamsRead,
      readings,
      versions,
      last: readings[0]!.round,
    });
  }
  for (const side of ['A', 'N'] as const) {
    out[side].sort(
      (a, b) =>
        KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) ||
        b.readings.length - a.readings.length ||
        a.name.localeCompare(b.name),
    );
  }
  return out;
}

/** One team's positions per side. */
export function groupPositions(rounds: CaselistRound[], cites: CaselistCite[]): Record<Side, Position[]> {
  return groupTeamPositions([{ team: '', rounds, cites }]);
}

// ─── Cite text → nodes ────────────────────────────────────────────────

const n = schema.nodes;
const bold = (): Mark => schema.marks['bold']!.create();
const text = (s: string, marks: Mark[] = []): PMNode[] => (s ? [schema.text(s, marks)] : []);
const para = (s: string, marks: Mark[] = []): PMNode => n['paragraph']!.create(null, text(s, marks));

/** "Oct 4, 2025" in UTC (stable across machines). */
export function shortDate(ms: number | null): string {
  if (ms == null) return '';
  return new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

/** A line that reads like a cite: "Smith 20", "Smith et al. '19", "NYT 2024". */
export function looksLikeCite(line: string): boolean {
  return (
    /^[A-Z][\w.&'’-]*(?:\s+(?:and|&)\s+[A-Z][\w'’-]*)?(?:\s+et\s+al\.?)?\s*,?\s*['’]?(?:\d{2}|\d{4})\b/.test(line) ||
    // standard (team formatting guide): "Lena Carter ’25. Quals…", "Lena Carter ’5-9. …".
    /^\p{Lu}[\p{L}.'’-]*(?:\s+[\p{L}.'’-]+){0,3}\s+’(?:\d{2}|\d{1,2}-\d{1,2})\.(?:\s|$)/u.test(line)
  );
}

export interface CiteNodeOptions {
  /** What a `#`–`###` heading inside the text becomes: a Block (default)
   *  or, under a position that is already a Block, a bold line. */
  innerHeadings?: 'block' | 'bold';
  /** Drop headings that just repeat the position's name. */
  dropHeading?: (text: string) => boolean;
}

/** Cite text → document nodes. `####`+ headings (Verbatim tags) start a
 *  card; shallower headings become Blocks (or bold lines); text inside a
 *  card is a cite line when it reads like one, card text otherwise.
 *  Without tag headings, a line followed by a cite-like line is taken as
 *  its tag. */
export function citeNodes(md: string, opts: CiteNodeOptions = {}): PMNode[] {
  const lines = readMdLines(md);
  const out: PMNode[] = [];
  const hasTags = lines.some((l) => l.level >= 4);
  let card: PMNode[] | null = null;
  const flush = (): void => {
    if (card) out.push(n['card']!.createChecked(null, card));
    card = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.level === -1) {
      // Without tag headings, a blank line is the only card boundary.
      if (!hasTags) flush();
      continue;
    }
    if (line.level > 0 && line.level <= 3) {
      flush();
      if (opts.dropHeading?.(line.text)) continue;
      out.push(
        opts.innerHeadings === 'bold'
          ? para(line.text, [bold()])
          : n['block']!.create({ id: newHeadingId() }, text(line.text)),
      );
      continue;
    }
    if (line.level >= 4) {
      flush();
      card = [n['tag']!.create({ id: newHeadingId() }, text(line.text))];
      continue;
    }
    if (card) {
      card.push((looksLikeCite(line.text) ? n['cite_paragraph']! : n['card_body']!).create(null, text(line.text)));
      continue;
    }
    const next = lines[i + 1];
    if (!hasTags && !looksLikeCite(line.text) && next && next.level === 0 && looksLikeCite(next.text)) {
      card = [n['tag']!.create({ id: newHeadingId() }, text(line.text))];
      continue;
    }
    out.push(looksLikeCite(line.text) ? n['cite_paragraph']!.create(null, text(line.text)) : para(line.text));
  }
  flush();
  return out;
}

/**
 * Prep Out: turn one team's openCaselist disclosure (rounds + cites) into
 * a CardMirror prep document. Pure — no network, no DOM — so the grouping
 * and the document shape are tested directly against fixture JSON.
 *
 * Grouping. A cite entry is titled by whoever disclosed it ("1AC - Heg",
 * "Spending DA", "1NC", "T - Subsets R4 vs Westminster"). Entries titled
 * with a bare speech name ("1NC", "2NR") usually hold several positions,
 * one per top-level markdown heading, so they are split at those headings.
 * Each piece is keyed by its title with the noise removed (speech prefix,
 * round, tournament, "vs ..."), so the same DA read at four tournaments
 * lands in one Hat. Identical text read again counts as another reading
 * of the same version; changed text becomes a new version.
 *
 * Document. A title and a summary table (position, type, times read, last
 * seen), the open-source documents as links, then a Pocket per side, a Hat
 * per position (newest version first), and a "Round reports" Hat of
 * analytics. Cites become tag + cite paragraphs.
 */

import type { Node as PMNode, Mark } from 'prosemirror-model';
import { schema } from '../../schema/index.js';
import { newHeadingId } from '../../schema/ids.js';
import { roundLabel, type CaselistCite, type CaselistRound, type Side } from './caselist-model.js';

export type PositionKind = '1AC' | 'Aff' | 'T' | 'Theory' | 'K' | 'CP' | 'DA' | 'Case' | 'Other';

export interface PositionReading {
  round: CaselistRound;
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
  /** Newest first. */
  readings: PositionReading[];
  /** Newest first (by each version's newest reading). */
  versions: PositionVersion[];
  /** The newest reading's round. */
  last: CaselistRound;
}

const SPEECH = '(?:[12]\\s*)?(?:ac|nc|ar|nr)';
const GENERIC_SPEECH = new RegExp(`^${SPEECH}$`, 'i');
const SPEECH_PREFIX = new RegExp(`^${SPEECH}\\s*[-–—:|/]+\\s*`, 'i');

/** Newest first: disclosure time, then round id. */
export function newestFirst(a: CaselistRound, b: CaselistRound): number {
  return (b.disclosedAt ?? 0) - (a.disclosedAt ?? 0) || b.id - a.id;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A cite title with the per-round noise taken off: tournament name,
 *  round number, "vs Opponent", stray separators. Keeps a speech prefix. */
export function cleanTitle(title: string, round?: Pick<CaselistRound, 'tournament' | 'opponent'>): string {
  let t = title.replace(/[*_`#]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (round?.tournament) t = t.replace(new RegExp(escapeRe(round.tournament), 'ig'), ' ');
  t = t
    .replace(/\b(?:vs?\.?|versus)\s+.*$/i, ' ')
    .replace(/\b(?:round|rd|r)\s*\.?\s*\d+\b/gi, ' ')
    .replace(/\b(?:doubles|octas|octos|octafinals|quarters|quarterfinals|semis|semifinals|finals|dubs|trips|triples)\b/gi, ' ')
    .replace(/\s*[-–—:|/]+\s*$/g, '')
    .replace(/^\s*[-–—:|/]+\s*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  t = t.replace(/\s*[-–—:|/]+\s*$/g, '').trim();
  return t || title.trim();
}

/** Display name: the clean title without a speech prefix ("1NC - Cap K"
 *  → "Cap K"); a bare speech name stays ("1AC"). */
export function displayName(clean: string): string {
  const stripped = clean.replace(SPEECH_PREFIX, '').trim();
  return stripped || clean.toUpperCase();
}

/** Grouping key: lowercased display name, punctuation folded. */
export function positionKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/[‘’'"“”.,;!?()[\]{}]/g, '')
    .replace(/[-–—:|/&+]+/g, ' ')
    .replace(/\bdisad(?:vantage)?\b/g, 'da')
    .replace(/\bcounter ?plan\b/g, 'cp')
    .replace(/\bkritik\b|\bcritique\b/g, 'k')
    .replace(/\btopicality\b/g, 't')
    .replace(/\s+/g, ' ')
    .trim();
}

export function classifyPosition(name: string, side: Side): PositionKind {
  const n = name.toLowerCase();
  if (side === 'A') {
    if (/\b1ac\b|^aff\b|\baffirmative\b|\bplan\b|\badvantage\b|\badv\b/.test(n) || GENERIC_SPEECH.test(n)) return '1AC';
    return 'Aff';
  }
  if (/^t\b|\btopicality\b|^t[-–—: ]/.test(n)) return 'T';
  if (/\btheory\b|\bcondo\b|\bconditionality\b|\bpics? bad\b|\bvagueness\b|\bspec\b/.test(n)) return 'Theory';
  if (/\bk\b|\bkritik\b|\bcritique\b/.test(n)) return 'K';
  if (/\bcp\b|\bcounter ?plan\b|\bpic\b/.test(n)) return 'CP';
  if (/\bda\b|\bdisad/.test(n)) return 'DA';
  if (/\bcase\b|\bsolvency\b|\badv(?:antage)?\b|\binherency\b/.test(n)) return 'Case';
  return 'Other';
}

const KIND_ORDER: PositionKind[] = ['1AC', 'Aff', 'T', 'Theory', 'K', 'CP', 'DA', 'Case', 'Other'];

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
    // Capped first: the emphasis pattern below is not linear on a huge line.
    const body = (m ? m[2]! : raw)
      .slice(0, 5000)
      .replace(/<[^>]{1,200}>/g, '')
      .replace(/(\*\*|__)(.+?)\1/g, '$2')
      .replace(/(^|\s)[*_](\S.*?\S|\S)[*_](?=\s|$)/g, '$1$2')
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

/** The sections of one cite entry: a bare-speech title with top-level
 *  headings splits at them; anything else is one section. */
export function splitCite(cite: CaselistCite, round: CaselistRound): Array<{ title: string; text: string }> {
  const clean = cleanTitle(cite.title, round);
  const generic = GENERIC_SPEECH.test(clean) && !/^1\s*ac$/i.test(clean);
  if (generic) {
    const lines = cite.cites.split('\n');
    const levels = lines.map((l) => /^\s*(#{1,6})\s*\S/.exec(l)?.[1]!.length ?? 0).filter((n) => n > 0);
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
      if (lead.join('').trim()) out.push({ title: clean, text: lead.join('\n') });
      for (const s of sections) out.push({ title: s.title || clean, text: s.lines.join('\n') });
      if (out.length > 0) return out;
    }
  }
  return [{ title: clean, text: cite.cites }];
}

const normText = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase();

/** Group every cite section across rounds into positions, per side. */
export function groupPositions(rounds: CaselistRound[], cites: CaselistCite[]): Record<Side, Position[]> {
  const byId = new Map(rounds.map((r) => [r.id, r]));
  const groups = new Map<string, { side: Side; names: string[]; cleans: string[]; readings: PositionReading[] }>();
  for (const cite of cites) {
    const round = byId.get(cite.roundId);
    if (!round) continue;
    for (const section of splitCite(cite, round)) {
      const clean = cleanTitle(section.title, round);
      const name = displayName(clean);
      const key = `${round.side}:${positionKey(name)}`;
      let g = groups.get(key);
      if (!g) {
        g = { side: round.side, names: [], cleans: [], readings: [] };
        groups.set(key, g);
      }
      g.names.push(name);
      g.cleans.push(clean);
      g.readings.push({ round, text: section.text });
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
    out[g.side].push({
      key,
      name,
      side: g.side,
      kind: classifyPosition(clean, g.side),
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

// ─── Document ──────────────────────────────────────────────────────────

export interface PrepDocInput {
  teamLabel: string;
  caselistName: string;
  rounds: CaselistRound[];
  cites: CaselistCite[];
  /** Link target for an open-source path. */
  downloadUrl: (path: string) => string;
  now: Date;
}

const n = schema.nodes;
const bold = (): Mark => schema.marks['bold']!.create();
const text = (s: string, marks: Mark[] = []): PMNode[] => (s ? [schema.text(s, marks)] : []);
const para = (s: string, marks: Mark[] = []): PMNode => n['paragraph']!.create(null, text(s, marks));
const heading = (type: 'pocket' | 'hat' | 'block', s: string): PMNode =>
  n[type]!.create({ id: newHeadingId() }, text(s));

/** "Oct 4, 2025" in UTC (stable across machines). */
export function shortDate(ms: number | null): string {
  if (ms == null) return '';
  return new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

function roundLine(r: CaselistRound): string {
  const parts = [roundLabel(r)];
  if (r.opponent) parts.push(`vs ${r.opponent}`);
  if (r.judge) parts.push(`judge ${r.judge}`);
  return parts.join(' · ');
}

function sideWord(side: Side): string {
  return side === 'A' ? 'Aff' : 'Neg';
}

/** A line that reads like a cite: "Smith 20", "Smith et al. '19", "NYT 2024". */
export function looksLikeCite(line: string): boolean {
  return /^[A-Z][\w.&'’-]*(?:\s+(?:and|&)\s+[A-Z][\w'’-]*)?(?:\s+et\s+al\.?)?\s*,?\s*['’]?(?:\d{2}|\d{4})\b/.test(line);
}

/** Cite text → document nodes. `####`+ headings (Verbatim tags) start a
 *  card; shallower headings become Blocks; text inside a card is a cite
 *  line when it reads like one, card text otherwise. Without tag
 *  headings, a line followed by a cite-like line is taken as its tag. */
export function citeNodes(md: string): PMNode[] {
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
      out.push(heading('block', line.text));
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

function analyticUnit(head: string, bodies: PMNode[][]): PMNode {
  return n['analytic_unit']!.createChecked(null, [
    n['analytic']!.create({ id: newHeadingId() }, text(head)),
    ...bodies.map((content) => n['card_body']!.create(null, content)),
  ]);
}

function cell(type: 'table_cell' | 'table_header', s: string): PMNode {
  return n[type]!.create(null, [para(s, type === 'table_header' ? [bold()] : [])]);
}

function summaryTable(positions: Record<Side, Position[]>): PMNode | null {
  const rows: PMNode[] = [
    n['table_row']!.create(null, ['Side', 'Position', 'Type', 'Read', 'Last seen'].map((h) => cell('table_header', h))),
  ];
  for (const side of ['A', 'N'] as const) {
    for (const p of positions[side]) {
      rows.push(
        n['table_row']!.create(null, [
          cell('table_cell', sideWord(side)),
          cell('table_cell', p.name),
          cell('table_cell', p.kind),
          cell('table_cell', `${p.readings.length}×`),
          cell('table_cell', [roundLabel(p.last), shortDate(p.last.disclosedAt)].filter(Boolean).join(', ')),
        ]),
      );
    }
  }
  return rows.length > 1 ? n['table']!.createChecked(null, rows) : null;
}

function openSourceLabel(r: CaselistRound): string {
  return `${roundLabel(r)} (${sideWord(r.side)}${r.opponent ? ` vs ${r.opponent}` : ''})`;
}

function linkMark(href: string): Mark {
  return schema.marks['link']!.create({ href });
}

function positionHat(p: Position): PMNode[] {
  const out: PMNode[] = [heading('hat', p.name)];
  const when = [roundLabel(p.last), shortDate(p.last.disclosedAt)].filter(Boolean).join(', ');
  out.push(
    analyticUnit(
      `Read ${p.readings.length}× · last seen ${when}`,
      p.readings.map((r) => text(roundLine(r.round))),
    ),
  );
  const multi = p.versions.length > 1;
  p.versions.forEach((v, i) => {
    if (multi) {
      const more = v.readings.length > 1 ? ` (+${v.readings.length - 1} more)` : '';
      out.push(heading('block', `Version ${i + 1}: ${roundLabel(v.readings[0]!.round)}${more}`));
    }
    const body = citeNodes(v.text);
    out.push(...(body.length > 0 ? body : [para('No cites disclosed.')]));
  });
  return out;
}

function reportsHat(rounds: CaselistRound[], downloadUrl: (path: string) => string): PMNode[] {
  const out: PMNode[] = [heading('hat', 'Round reports')];
  for (const r of rounds) {
    const bodies: PMNode[][] = [];
    const report = r.report.split('\n').map((l) => l.trim()).filter(Boolean);
    if (report.length === 0) bodies.push(text('No round report.'));
    else for (const l of report) bodies.push(text(l));
    if (r.opensource) {
      bodies.push([...text('Open source: '), ...text(basename(r.opensource), [linkMark(downloadUrl(r.opensource))])]);
    }
    const date = shortDate(r.disclosedAt);
    out.push(analyticUnit(`${roundLine(r)}${date ? ` · ${date}` : ''}`, bodies));
  }
  return out;
}

function basename(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** Build the prep document. Throws only on a schema bug. */
export function buildPrepDoc(input: PrepDocInput): PMNode {
  const rounds = [...input.rounds].sort(newestFirst);
  const positions = groupPositions(rounds, input.cites);
  const aff = rounds.filter((r) => r.side === 'A');
  const neg = rounds.filter((r) => r.side === 'N');
  const blocks: PMNode[] = [];

  blocks.push(para(`Prep Out: ${input.teamLabel}`, [bold()]));
  const pulled = shortDate(input.now.getTime());
  blocks.push(
    para(
      `${input.caselistName} on openCaselist · pulled ${pulled} · ${rounds.length} round${rounds.length === 1 ? '' : 's'} (${aff.length} Aff, ${neg.length} Neg)`,
    ),
  );
  const table = summaryTable(positions);
  if (table) blocks.push(table);
  else blocks.push(para('No cites disclosed yet.'));

  const docs = rounds.filter((r) => r.opensource);
  if (docs.length > 0) {
    blocks.push(para('Open-source documents', [bold()]));
    blocks.push(para('Ctrl+click (Cmd+click on Mac) a document to download and open it.'));
    for (const r of docs) {
      blocks.push(
        n['paragraph']!.create(null, [
          ...text(`${openSourceLabel(r)}: `),
          ...text(basename(r.opensource), [linkMark(input.downloadUrl(r.opensource))]),
        ]),
      );
    }
  }

  for (const side of ['A', 'N'] as const) {
    const sideRounds = side === 'A' ? aff : neg;
    blocks.push(heading('pocket', side === 'A' ? 'AFF' : 'NEG'));
    if (sideRounds.length === 0) {
      blocks.push(para(`No ${sideWord(side)} rounds disclosed.`));
      continue;
    }
    for (const p of positions[side]) blocks.push(...positionHat(p));
    blocks.push(...reportsHat(sideRounds, input.downloadUrl));
  }
  blocks.push(n['paragraph']!.create());
  return n['doc']!.createChecked(null, blocks);
}

/** "Prep - Greenhill JoLe.cmir", safe on every file system. */
export function prepDocFilename(teamLabel: string): string {
  const safe = teamLabel.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  return `Prep - ${safe || 'Opponent'}.cmir`;
}

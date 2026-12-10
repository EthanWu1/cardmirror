/**
 * "More from this author" and "Newer work citing this", from OpenAlex.
 *
 *   /authors?search=<name>                 candidates for a name
 *   /works?filter=author.id:A…&sort=publication_date:desc   their works
 *   /works?filter=cites:W…&sort=publication_date:desc       works citing one
 *
 * The author is picked by name (surname must match; a first name or initial
 * must not conflict) and then by an institution that matches the card's
 * qualifications or the paper's affiliation. When no institution settles
 * it, the two likeliest are offered and the user picks.
 *
 * Only the author's name and the work's DOI or OpenAlex id are sent, through
 * the same vetted fetcher, rate limit and 8-second budget as the Research
 * search (research-api.ts openAlexGet). Nothing about the user is sent.
 */

import {
  OA_SELECT,
  normalizeTitle,
  openAlexByDoiUrl,
  openAlexGet,
  parseOpenAlexList,
  type ResearchWork,
  type SearchDeps,
  type SearchHandle,
} from './research-api.js';

export interface AuthorCandidate {
  /** OpenAlex author id ("A123"). */
  id: string;
  name: string;
  /** Latest institution first, then earlier ones (at most 5). */
  institutions: string[];
  worksCount: number;
  citedBy: number;
}

/** What is known about the author on a card, source or paper. */
export interface AuthorHint {
  name: string;
  /** The cite's qualifications ("professor of physics at MIT"). */
  quals?: string;
  /** A paper author's institution. */
  institution?: string;
  /** Known OpenAlex id: no name search. */
  openalexId?: string;
}

export interface AuthorPick {
  /** The author whose works are shown (null: nobody matched the name). */
  chosen: AuthorCandidate | null;
  /** When unsure: the two likeliest, best first (else just `chosen`). */
  candidates: AuthorCandidate[];
  sure: boolean;
}

export const AUTHOR_WORKS = 15;

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 300) : '');
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
const oaKey = (v: unknown): string => /([WA]\d{2,12})$/i.exec(str(v))?.[1]?.toUpperCase() ?? '';

export function openAlexAuthorSearchUrl(name: string): string {
  const p = new URLSearchParams({
    search: name.replace(/\s+/g, ' ').trim().slice(0, 120),
    'per-page': '10',
    select: 'id,display_name,works_count,cited_by_count,last_known_institutions,affiliations',
  });
  return `https://api.openalex.org/authors?${p.toString()}`;
}

export function openAlexAuthorWorksUrl(authorId: string): string {
  const p = new URLSearchParams({ filter: `author.id:${authorId}`, sort: 'publication_date:desc', 'per-page': String(AUTHOR_WORKS), select: OA_SELECT });
  return `https://api.openalex.org/works?${p.toString()}`;
}

export function openAlexCitingNewestUrl(workId: string): string {
  const p = new URLSearchParams({ filter: `cites:${workId}`, sort: 'publication_date:desc', 'per-page': String(AUTHOR_WORKS), select: OA_SELECT });
  return `https://api.openalex.org/works?${p.toString()}`;
}

/** /authors?search= answer -> candidates (unreadable: none). */
export function parseAuthorCandidates(text: string): AuthorCandidate[] {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return [];
  }
  if (!isObj(j)) return [];
  const out: AuthorCandidate[] = [];
  for (const a of arr(j['results']).slice(0, 25)) {
    if (!isObj(a)) continue;
    const id = oaKey(a['id']);
    const name = str(a['display_name']);
    if (!id || !name) continue;
    const insts: string[] = [];
    const addInst = (v: unknown): void => {
      const n = isObj(v) ? str(v['display_name']) : '';
      if (n && !insts.includes(n) && insts.length < 5) insts.push(n);
    };
    for (const i of arr(a['last_known_institutions'])) addInst(i);
    for (const af of arr(a['affiliations'])) if (isObj(af)) addInst(af['institution']);
    out.push({ id, name, institutions: insts, worksCount: num(a['works_count']), citedBy: num(a['cited_by_count']) });
  }
  return out;
}

const NAME_SKIP = new Set(['jr', 'sr', 'ii', 'iii', 'iv', 'phd', 'md', 'dr', 'prof']);
const nameWords = (n: string): string[] => normalizeTitle(n).split(' ').filter((w) => w && !NAME_SKIP.has(w));

/** 2: same first name; 1: an initial agrees or the hint has none; -1: no match. */
export function nameMatch(hint: string, cand: string): number {
  const h = nameWords(hint);
  const c = nameWords(cand);
  if (h.length === 0 || c.length === 0) return -1;
  if (h[h.length - 1] !== c[c.length - 1]) return -1;
  if (h.length === 1) return 1;
  const hf = h[0]!;
  const cf = c[0]!;
  if (hf === cf) return 2;
  if ((hf.length === 1 && cf.startsWith(hf)) || (cf.length === 1 && hf.startsWith(cf))) return 1;
  return -1;
}

/** Words too common in institution names to say anything. */
const INST_SKIP = new Set(
  'the of and for at in on a an university universitat universidad college institute institution school department dept center centre faculty state national research foundation professor associate assistant senior fellow director lecturer program studies science sciences policy international global public new'.split(
    ' ',
  ),
);

function instWords(s: string): Set<string> {
  return new Set(normalizeTitle(s).split(' ').filter((w) => w.length >= 3 && !INST_SKIP.has(w)));
}

/** "Massachusetts Institute of Technology" -> "MIT". */
function acronym(s: string): string {
  const words = s.split(/[\s,-]+/).filter((w) => /^\p{Lu}/u.test(w) && !/^(?:of|the|and|for|at)$/i.test(w));
  return words.length >= 2 ? words.map((w) => w[0]).join('') : '';
}

/** How well a candidate's institutions match the hint's quals or affiliation (0: not at all). */
export function affiliationMatch(hint: AuthorHint, cand: AuthorCandidate): number {
  const text = [hint.quals ?? '', hint.institution ?? ''].join(' ').trim();
  if (!text) return 0;
  const want = instWords(text);
  const caps = new Set(text.match(/\b\p{Lu}{2,6}\b/gu) ?? []);
  let best = 0;
  for (const inst of cand.institutions) {
    let n = 0;
    for (const w of instWords(inst)) if (want.has(w)) n++;
    const ac = acronym(inst);
    if (ac.length >= 2 && caps.has(ac)) n += 2;
    best = Math.max(best, n);
  }
  return best;
}

/**
 * Pick the author: the name must fit; then an institution matching the
 * quals or affiliation; then the closer first name; then the bigger body of
 * work. Unsure (two offered) when no institution decided it and the runner-up
 * is not much smaller.
 */
export function pickAuthor(cands: readonly AuthorCandidate[], hint: AuthorHint): AuthorPick {
  const scored = cands
    .map((c) => ({ c, name: nameMatch(hint.name, c.name), aff: affiliationMatch(hint, c) }))
    .filter((x) => x.name >= 0)
    .sort((a, b) => b.aff - a.aff || b.name - a.name || b.c.worksCount - a.c.worksCount);
  const top = scored[0];
  if (!top) return { chosen: null, candidates: [], sure: false };
  const second = scored[1];
  const sure =
    !second ||
    (top.aff > 0 && top.aff > second.aff) ||
    (top.aff === second.aff && top.name > second.name && top.c.worksCount >= second.c.worksCount) ||
    (top.aff === second.aff && top.c.worksCount >= 5 * Math.max(1, second.c.worksCount));
  return { chosen: top.c, candidates: sure ? [top.c] : [top.c, second!.c], sure };
}

const dateKey = (w: ResearchWork): number => (w.date ? w.date.year * 10000 + (w.date.month ?? 0) * 100 + (w.date.day ?? 0) : 0);

/** A /works list, newest first (unreadable: none). */
export function parseNewestWorks(text: string): ResearchWork[] {
  let list: ResearchWork[];
  try {
    list = parseOpenAlexList(text);
  } catch {
    return [];
  }
  return list.map((w, i) => ({ w, i })).sort((a, b) => dateKey(b.w) - dateKey(a.w) || a.i - b.i).map((x) => x.w);
}

export class LookupError extends Error {}

const unreachable = (status?: number): LookupError =>
  new LookupError(status === 429 ? 'OpenAlex is busy. Try again in a moment.' : 'OpenAlex didn’t answer. Try again in a moment.');

/** Look the author up (unless the id is known). */
export async function findAuthor(hint: AuthorHint, deps: SearchDeps, h: SearchHandle): Promise<AuthorPick> {
  if (hint.openalexId) {
    const c: AuthorCandidate = { id: hint.openalexId, name: hint.name, institutions: hint.institution ? [hint.institution] : [], worksCount: 0, citedBy: 0 };
    return { chosen: c, candidates: [c], sure: true };
  }
  if (nameWords(hint.name).length === 0) return { chosen: null, candidates: [], sure: false };
  const r = await openAlexGet(deps, h, openAlexAuthorSearchUrl(hint.name));
  if (!r.ok || typeof r.text !== 'string') throw unreachable(r.status);
  return pickAuthor(parseAuthorCandidates(r.text), hint);
}

/** An author's works, newest first. */
export async function worksOfAuthor(authorId: string, deps: SearchDeps, h: SearchHandle): Promise<ResearchWork[]> {
  const r = await openAlexGet(deps, h, openAlexAuthorWorksUrl(authorId));
  if (!r.ok || typeof r.text !== 'string') throw unreachable(r.status);
  return parseNewestWorks(r.text);
}

/** Works citing a work (by OpenAlex id, or found by DOI), newest first.
 *  null: OpenAlex does not know the work. */
export async function newestCiting(target: { openalexId?: string; doi?: string }, deps: SearchDeps, h: SearchHandle): Promise<ResearchWork[] | null> {
  let id = target.openalexId ?? '';
  if (!id && target.doi) {
    const r = await openAlexGet(deps, h, openAlexByDoiUrl(target.doi));
    if (r.status === 404) return null;
    if (!r.ok || typeof r.text !== 'string') throw unreachable(r.status);
    try {
      id = oaKey((JSON.parse(r.text) as Json)['id']);
    } catch {
      id = '';
    }
  }
  if (!id) return null;
  const r = await openAlexGet(deps, h, openAlexCitingNewestUrl(id));
  if (!r.ok || typeof r.text !== 'string') throw unreachable(r.status);
  return parseNewestWorks(r.text);
}

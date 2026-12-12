/**
 * Research panel: search the free scholarly indexes, merge what they say
 * about each paper, rank the papers in a way the user can read, and find a
 * free, legal copy of each one.
 *
 *   OpenAlex          api.openalex.org/works?search=        (primary)
 *   Semantic Scholar  api.semanticscholar.org/graph/v1/paper/search (no key)
 *   Crossref          api.crossref.org/works?query=
 *   arXiv             export.arxiv.org/api/query?search_query=
 *
 * and the free policy sources in policy-sources.ts (think tanks and
 * government: RAND, Chatham House, Atlantic Council, Niskanen Center,
 * the Federal Register, OSTI), each with an 8-second budget.
 *
 * Legal sources only: OpenAlex's open-access locations, arXiv, PubMed
 * Central and Semantic Scholar's open-access PDF. No shadow library or
 * mirror is ever asked, and nothing here gets around a paywall: the only
 * paywall help is the user's own library sign-in link (an EZproxy-style
 * prefix they set), opened in their browser.
 *
 * No model is involved: ranking is a weighted sum of plain signals, and
 * every result carries the reasons in words.
 *
 * Network goes through the injected `Fetcher` (the desktop's vetted
 * main-process fetch, card-resolve.ts). Nothing about the user is sent:
 * no email (OpenAlex's `mailto` polite-pool parameter is never set), no
 * name, no key.
 */

import type { ArticleAuthor, ArticleDate } from '../article-extract.js';
import { cleanName, parseLooseDate } from '../article-extract.js';
import { abstractParagraphs, invertedAbstract } from '../scholarly-meta.js';
import { findDoi, parseArxivId } from '../source-id.js';
import { journalPublication } from '../cite-format.js';
import type { CiteFields } from '../card-from-url.js';
import type { Fetcher, FetchResult } from '../card-resolve.js';
// Used only inside functions: policy-sources imports this module back.
import { POLICY_SOURCES, POLICY_TIMEOUT_MS, parsePolicy, policyUrl, type PolicySource, type SourceGroup } from './policy-sources.js';

// ---------------------------------------------------------------- model

export type PaperSource = 'openalex' | 'semanticscholar' | 'crossref' | 'arxiv';
export type SourceName = PaperSource | PolicySource;
export const PAPER_SOURCES: readonly PaperSource[] = ['openalex', 'semanticscholar', 'crossref', 'arxiv'];
export const SOURCE_LABELS: Record<SourceName, string> = {
  openalex: 'OpenAlex',
  semanticscholar: 'Semantic Scholar',
  crossref: 'Crossref',
  arxiv: 'arXiv',
  rand: 'RAND',
  chathamhouse: 'Chatham House',
  atlanticcouncil: 'Atlantic Council',
  niskanen: 'Niskanen Center',
  fedregister: 'Federal Register',
  osti: 'OSTI',
};

/** Which group of the panel's chips each service belongs to. (Written out, not
 *  spread from policy-sources: that module imports this one, so nothing of
 *  it may be read while this module loads.) */
export const SOURCE_GROUP: Record<SourceName, SourceGroup> = {
  openalex: 'papers',
  semanticscholar: 'papers',
  crossref: 'papers',
  arxiv: 'papers',
  rand: 'thinktanks',
  chathamhouse: 'thinktanks',
  atlanticcouncil: 'thinktanks',
  niskanen: 'thinktanks',
  fedregister: 'government',
  osti: 'government',
};

export type WorkType = 'article' | 'preprint' | 'report' | 'chapter' | 'other';
/** 'policy': a think tank's or a government body's own publication. */
export type VenueKind = 'journal' | 'conference' | 'book' | 'preprint' | 'policy' | 'other';

/** Where a free copy came from; the order of this list is the order they are tried.
 *  'source-site': the think tank's or agency's own page or PDF. */
export const FREE_ORDER = ['openalex-best', 'openalex-oa-url', 'openalex-location', 'arxiv', 'pmc', 'semanticscholar', 'source-site'] as const;
export type FreeKind = (typeof FREE_ORDER)[number];

export interface FreeCandidate {
  url: string;
  kind: FreeKind;
  /** Who serves it ("arXiv", "PubMed Central", a repository name). */
  via: string;
  pdf: boolean;
}

export interface ResearchAuthor {
  name: string;
  institution: string;
  /** OpenAlex author id ("A123"), when known. */
  openalexId: string;
}

export interface AuthorStats {
  hIndex: number | null;
  worksCount: number | null;
}

export interface ResearchWork {
  title: string;
  authors: ResearchAuthor[];
  date: ArticleDate | null;
  type: WorkType;
  venue: string;
  venueKind: VenueKind;
  inDoaj: boolean;
  publisher: string;
  volume: string;
  issue: string;
  pages: string;
  doi: string;
  arxivId: string;
  pmcid: string;
  /** OpenAlex work id ("W123"), when known. */
  openalexId: string;
  landingUrl: string;
  citedBy: number;
  abstract: string;
  free: FreeCandidate[];
  /** Which services returned it, and at what position (0 = first). */
  ranks: Partial<Record<SourceName, number>>;
  /** Filled in after the search for the first author, when OpenAlex knows them. */
  firstAuthorStats?: AuthorStats;
  /** Papers, a think tank's work, or a government document (the panel's chips). */
  group: SourceGroup;
  /** What it is, shown on the result ("RAND report", "Federal Register rule"); '' for papers. */
  kindLabel: string;
}

export const emptyWork = (): ResearchWork => ({
  title: '',
  authors: [],
  date: null,
  type: 'other',
  venue: '',
  venueKind: 'other',
  inDoaj: false,
  publisher: '',
  volume: '',
  issue: '',
  pages: '',
  doi: '',
  arxivId: '',
  pmcid: '',
  openalexId: '',
  landingUrl: '',
  citedBy: 0,
  abstract: '',
  free: [],
  ranks: {},
  group: 'papers',
  kindLabel: '',
});

export type DatePreset = '6m' | '1y' | '3y' | 'any';
export type TypeFilter = 'any' | 'article' | 'preprint' | 'report' | 'chapter';

export interface SearchFilters {
  date: DatePreset;
  type: TypeFilter;
  freeOnly: boolean;
}

export const DEFAULT_FILTERS: SearchFilters = { date: 'any', type: 'any', freeOnly: false };

// ---------------------------------------------------------------- small helpers

type Json = Record<string, unknown>;
const MAX_FIELD = 600;
const ws = (s: unknown): string => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, MAX_FIELD) : '');
const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const obj = (v: unknown): Json => (isObj(v) ? v : {});
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
const firstStr = (v: unknown): string => (typeof v === 'string' ? ws(v) : ws(arr(v).find((x) => typeof x === 'string')));

/** An http(s) address with nothing odd in it, or ''. */
export function httpUrl(s: unknown): string {
  const t = typeof s === 'string' ? s.trim() : '';
  if (!/^https?:\/\/[^\s<>"]+$/i.test(t) || t.length > 2048) return '';
  try {
    const u = new URL(t);
    return u.username || u.password ? '' : t;
  } catch {
    return '';
  }
}

function parseJson(text: string): Json | null {
  try {
    const v: unknown = JSON.parse(text);
    return isObj(v) ? v : null;
  } catch {
    return null;
  }
}

/** A title as plain text: HTML / JATS tags ("<i>Bt</i>", "<jats:sub>2</jats:sub>")
 *  dropped and entities decoded, as abstractParagraphs does for abstracts. */
export function plainTitle(s: unknown): string {
  if (typeof s !== 'string') return '';
  const decoded = s
    .slice(0, 5000)
    .replace(/<[^>]*>/g, '')
    .replace(/&#x([0-9a-f]{1,6});/gi, (m, h: string) => {
      const n = parseInt(h, 16);
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    })
    .replace(/&#(\d{1,7});/g, (m, d: string) => {
      const n = parseInt(d, 10);
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
  return ws(decoded);
}

/** "W123" from "https://openalex.org/W123". */
const openAlexKey = (s: unknown): string => /([WA]\d{2,12})$/i.exec(ws(s))?.[1]?.toUpperCase() ?? '';

const doiOf = (s: unknown): string => (findDoi(ws(s)) ?? '').toLowerCase();

/** Lowercase letters and digits only: how titles are compared. */
export function normalizeTitle(t: string): string {
  return t
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/<[^>]*>/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const arxivPdf = (id: string): string => `https://arxiv.org/pdf/${id}`;
const pmcUrl = (pmcid: string): string => `https://pmc.ncbi.nlm.nih.gov/articles/${pmcid}/`;
const isPdfUrl = (u: string): boolean => /\.pdf(?:$|[?#])/i.test(u) || /arxiv\.org\/pdf\//i.test(u);

function addFree(w: ResearchWork, url: string, kind: FreeKind, via: string, pdf?: boolean): void {
  const u = httpUrl(url);
  if (!u || w.free.some((f) => f.url === u)) return;
  w.free.push({ url: u, kind, via, pdf: pdf ?? isPdfUrl(u) });
}

// ---------------------------------------------------------------- OpenAlex

function openAlexType(t: string, sourceType: string): WorkType {
  if (t === 'preprint' || (t === 'article' && sourceType === 'repository')) return 'preprint';
  if (t === 'article' || t === 'review' || t === 'letter' || t === 'editorial') return 'article';
  if (t === 'report') return 'report';
  if (t === 'book-chapter') return 'chapter';
  return 'other';
}

function openAlexVenueKind(sourceType: string, type: WorkType): VenueKind {
  if (sourceType === 'journal') return 'journal';
  if (sourceType === 'conference') return 'conference';
  if (sourceType === 'ebook platform' || sourceType === 'book series') return 'book';
  if (sourceType === 'repository' || type === 'preprint') return 'preprint';
  return 'other';
}

/** One OpenAlex work object (from /works list results or /works/{id}). */
export function openAlexWork(w: Json): ResearchWork | null {
  const r = emptyWork();
  r.title = plainTitle(w['title']) || plainTitle(w['display_name']);
  if (!r.title) return null;
  r.openalexId = openAlexKey(w['id']);
  r.doi = doiOf(w['doi']);
  for (const a of arr(w['authorships']).slice(0, 50)) {
    if (!isObj(a)) continue;
    const au = obj(a['author']);
    const name = cleanName(ws(au['display_name']) || ws(a['raw_author_name']));
    if (!name) continue;
    const inst = arr(a['institutions']).map((x) => (isObj(x) ? ws(x['display_name']) : '')).find(Boolean) ?? '';
    r.authors.push({ name, institution: inst, openalexId: openAlexKey(au['id']) });
  }
  r.date = parseLooseDate(ws(w['publication_date'])) ?? (num(w['publication_year']) > 1500 ? { year: num(w['publication_year']), month: null, day: null } : null);
  const primary = obj(w['primary_location']);
  const psrc = obj(primary['source']);
  const sourceType = ws(psrc['type']);
  r.type = openAlexType(ws(w['type']), sourceType);
  r.venue = ws(psrc['display_name']);
  r.venueKind = openAlexVenueKind(sourceType, r.type);
  r.inDoaj = psrc['is_in_doaj'] === true;
  r.publisher = ws(psrc['host_organization_name']);
  const bib = obj(w['biblio']);
  const fp = ws(bib['first_page']);
  const lp = ws(bib['last_page']);
  r.volume = ws(bib['volume']);
  r.issue = ws(bib['issue']);
  r.pages = fp && lp && lp !== fp ? `${fp}-${lp}` : fp;
  r.landingUrl = httpUrl(primary['landing_page_url']) || (r.doi ? `https://doi.org/${r.doi}` : '');
  r.citedBy = num(w['cited_by_count']);
  r.abstract = abstractParagraphs(invertedAbstract(w['abstract_inverted_index'])).join(' ').slice(0, 4000);
  const ids = obj(w['ids']);
  r.pmcid = /(PMC\d{3,9})/i.exec(ws(ids['pmcid']))?.[1]?.toUpperCase() ?? '';
  // Free copies, best first: the best OA location, the oa_url, then the rest.
  const via = (loc: Json, fallback: string): string => ws(obj(loc['source'])['display_name']) || fallback;
  const best = obj(w['best_oa_location']);
  if (best['is_oa'] !== false) {
    addFree(r, ws(best['pdf_url']), 'openalex-best', via(best, 'an open-access copy'), true);
    addFree(r, ws(best['landing_page_url']), 'openalex-best', via(best, 'an open-access copy'));
  }
  const oaInfo = obj(w['open_access']);
  if (oaInfo['is_oa'] === true) addFree(r, ws(oaInfo['oa_url']), 'openalex-oa-url', 'an open-access copy');
  const locs = arr(w['locations']).filter(isObj).slice(0, 40);
  for (const loc of locs) {
    if (loc['is_oa'] !== true) continue;
    addFree(r, ws(loc['pdf_url']), 'openalex-location', via(loc, 'an open-access repository'), true);
    addFree(r, ws(loc['landing_page_url']), 'openalex-location', via(loc, 'an open-access repository'));
  }
  for (const loc of locs) {
    const m = /arxiv\.org\/(?:abs|pdf)\/([^\s?#]+?)(?:v\d+)?(?:\.pdf)?$/i.exec(ws(loc['landing_page_url']) || ws(loc['pdf_url']));
    if (m && !r.arxivId) r.arxivId = parseArxivId(m[1]!) ?? '';
  }
  return r;
}

/** /works?search= or /works?filter= list answer. */
export function parseOpenAlexList(text: string): ResearchWork[] {
  const j = parseJson(text);
  if (!j) return [];
  return arr(j['results'])
    .filter(isObj)
    .slice(0, 200)
    .map(openAlexWork)
    .filter((w): w is ResearchWork => !!w);
}

/** /authors?filter=openalex:A1|A2 answer → id → stats. */
export function parseOpenAlexAuthors(text: string): Map<string, AuthorStats> {
  const out = new Map<string, AuthorStats>();
  const j = parseJson(text);
  for (const a of arr(j?.['results'])) {
    if (!isObj(a)) continue;
    const id = openAlexKey(a['id']);
    if (!id) continue;
    const s = obj(a['summary_stats']);
    const h = typeof s['h_index'] === 'number' ? num(s['h_index']) : null;
    const wc = typeof a['works_count'] === 'number' ? num(a['works_count']) : null;
    out.set(id, { hIndex: h, worksCount: wc });
  }
  return out;
}

/** /works/{id}?select=id,referenced_works → the referenced work ids. */
export function parseReferencedIds(text: string): string[] {
  const j = parseJson(text);
  return arr(j?.['referenced_works']).map(openAlexKey).filter(Boolean).slice(0, 200);
}

// ---------------------------------------------------------------- Semantic Scholar

export function semanticScholarWork(p: Json): ResearchWork | null {
  const r = emptyWork();
  r.title = plainTitle(p['title']);
  if (!r.title) return null;
  for (const a of arr(p['authors']).slice(0, 50)) {
    if (!isObj(a)) continue;
    const name = cleanName(ws(a['name']));
    // Search answers carry no affiliations unless asked; a non-empty list is used.
    const inst = arr(a['affiliations']).map(ws).find(Boolean) ?? '';
    if (name) r.authors.push({ name, institution: inst, openalexId: '' });
  }
  r.date = parseLooseDate(ws(p['publicationDate'])) ?? (num(p['year']) > 1500 ? { year: num(p['year']), month: null, day: null } : null);
  const ext = obj(p['externalIds']);
  r.doi = doiOf(ext['DOI']);
  r.arxivId = parseArxivId(ws(ext['ArXiv'])) ?? '';
  const pmc = ws(ext['PubMedCentral']);
  r.pmcid = /^\d{3,9}$/.test(pmc) ? `PMC${pmc}` : /^PMC\d{3,9}$/i.test(pmc) ? pmc.toUpperCase() : '';
  const journal = obj(p['journal']);
  r.venue = ws(journal['name']) || ws(p['venue']);
  r.volume = ws(journal['volume']);
  r.pages = ws(journal['pages']);
  const types = arr(p['publicationTypes']).map(ws);
  if (types.includes('JournalArticle') || types.includes('Review')) r.type = 'article';
  else if (types.includes('BookSection')) r.type = 'chapter';
  else if (r.arxivId && !r.doi) r.type = 'preprint';
  r.venueKind = r.type === 'article' && r.venue ? 'journal' : r.type === 'preprint' ? 'preprint' : types.includes('Conference') ? 'conference' : 'other';
  r.citedBy = num(p['citationCount']);
  r.abstract = ws(typeof p['abstract'] === 'string' ? String(p['abstract']).slice(0, 4000) : '');
  r.landingUrl = r.doi ? `https://doi.org/${r.doi}` : httpUrl(p['url']);
  const oa = obj(p['openAccessPdf']);
  addFree(r, ws(oa['url']), 'semanticscholar', 'Semantic Scholar', true);
  return r;
}

export function parseSemanticScholarList(text: string): ResearchWork[] {
  const j = parseJson(text);
  if (!j) return [];
  return arr(j['data'])
    .filter(isObj)
    .slice(0, 200)
    .map(semanticScholarWork)
    .filter((w): w is ResearchWork => !!w);
}

// ---------------------------------------------------------------- Crossref

function crossrefDate(v: unknown): ArticleDate | null {
  const parts = arr(arr(obj(v)['date-parts'])[0]);
  const [y, m, d] = parts.map((x) => (typeof x === 'number' ? x : typeof x === 'string' ? parseInt(x, 10) : NaN));
  if (!y || !Number.isFinite(y) || y < 1500 || y > 2200) return null;
  const month = m && m >= 1 && m <= 12 ? m : null;
  return { year: y, month, day: month && d && d >= 1 && d <= 31 ? d : null };
}

function crossrefType(t: string): WorkType {
  if (t === 'journal-article') return 'article';
  if (t === 'posted-content') return 'preprint';
  if (t === 'report' || t === 'report-component') return 'report';
  if (t === 'book-chapter' || t === 'book-section' || t === 'book-part') return 'chapter';
  return 'other';
}

export function crossrefWork(m: Json): ResearchWork | null {
  const r = emptyWork();
  const title = plainTitle(firstStr(m['title']));
  const sub = plainTitle(firstStr(m['subtitle']));
  r.title = sub && !title.toLowerCase().includes(sub.toLowerCase()) ? `${title}: ${sub}` : title;
  if (!r.title) return null;
  r.doi = doiOf(m['DOI']);
  for (const a of arr(m['author']).slice(0, 50)) {
    if (!isObj(a)) continue;
    const name = cleanName(ws(a['name']) || [ws(a['given']), ws(a['family'])].filter(Boolean).join(' '));
    const inst = arr(a['affiliation']).map((x) => (isObj(x) ? ws(x['name']) : '')).find(Boolean) ?? '';
    if (name) r.authors.push({ name, institution: inst, openalexId: '' });
  }
  r.date = crossrefDate(m['issued']) ?? crossrefDate(m['published']) ?? crossrefDate(m['published-print']) ?? crossrefDate(m['published-online']);
  r.type = crossrefType(ws(m['type']));
  r.venue = firstStr(m['container-title']);
  r.venueKind = r.type === 'article' ? 'journal' : r.type === 'preprint' ? 'preprint' : r.type === 'chapter' ? 'book' : 'other';
  r.publisher = ws(m['publisher']);
  r.volume = ws(m['volume']);
  r.issue = ws(m['issue']);
  r.pages = ws(m['page']);
  r.citedBy = num(m['is-referenced-by-count']);
  r.abstract = abstractParagraphs(typeof m['abstract'] === 'string' ? m['abstract'].slice(0, 20_000) : '').join(' ').slice(0, 4000);
  r.landingUrl = r.doi ? `https://doi.org/${r.doi}` : httpUrl(m['URL']);
  return r;
}

export function parseCrossrefList(text: string): ResearchWork[] {
  const j = parseJson(text);
  return arr(obj(j?.['message'])['items'])
    .filter(isObj)
    .slice(0, 200)
    .map(crossrefWork)
    .filter((w): w is ResearchWork => !!w);
}

// ---------------------------------------------------------------- arXiv (Atom)

function parseXml(text: string): Document | null {
  if (!text || text.length > 10 * 1024 * 1024) return null;
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  return doc.getElementsByTagName('parsererror').length > 0 ? null : doc;
}
const byLocal = (el: Element | Document, name: string): Element[] => Array.from(el.getElementsByTagName('*')).filter((e) => e.localName === name);
const kids = (el: Element, name: string): Element[] => Array.from(el.children).filter((e) => e.localName === name);
const txt = (el: Element | null | undefined): string => ws(el?.textContent ?? '');

export function parseArxivList(text: string): ResearchWork[] {
  const doc = parseXml(text);
  if (!doc) return [];
  const out: ResearchWork[] = [];
  for (const entry of byLocal(doc, 'entry').slice(0, 100)) {
    const id = parseArxivId(/arxiv\.org\/abs\/(.+)$/.exec(txt(kids(entry, 'id')[0]))?.[1] ?? '');
    const title = plainTitle(txt(kids(entry, 'title')[0]));
    if (!id || !title || /^error$/i.test(title)) continue;
    const r = emptyWork();
    r.arxivId = id.replace(/v\d+$/, '');
    r.title = title;
    for (const a of kids(entry, 'author').slice(0, 50)) {
      const name = cleanName(txt(kids(a, 'name')[0]));
      const inst = txt(kids(a, 'affiliation')[0]);
      if (name) r.authors.push({ name, institution: inst, openalexId: '' });
    }
    r.date = parseLooseDate(txt(kids(entry, 'published')[0]));
    r.type = 'preprint';
    r.venue = 'arXiv';
    r.venueKind = 'preprint';
    r.doi = doiOf(txt(kids(entry, 'doi')[0]));
    r.abstract = txt(kids(entry, 'summary')[0]).slice(0, 4000);
    r.landingUrl = `https://arxiv.org/abs/${r.arxivId}`;
    out.push(r);
  }
  return out;
}

// ---------------------------------------------------------------- merge

const TYPE_STRENGTH: Record<WorkType, number> = { article: 4, chapter: 3, report: 2, preprint: 1, other: 0 };
const VENUE_STRENGTH: Record<VenueKind, number> = { journal: 4, conference: 3, book: 2, policy: 2, preprint: 1, other: 0 };

/** Fold `b` into `a` (a keeps its fields where it has them; the stronger venue wins). */
function mergeInto(a: ResearchWork, b: ResearchWork): void {
  const take = <K extends keyof ResearchWork>(k: K): void => {
    if (!a[k] && b[k]) a[k] = b[k];
  };
  take('doi');
  take('arxivId');
  take('pmcid');
  take('openalexId');
  take('abstract');
  take('publisher');
  take('landingUrl');
  if (!a.date || (b.date && !a.date.month && b.date.month && b.date.year === a.date.year)) a.date = b.date ?? a.date;
  // The published version beats the preprint for venue and type.
  if (VENUE_STRENGTH[b.venueKind] > VENUE_STRENGTH[a.venueKind] && b.venue) {
    a.venue = b.venue;
    a.venueKind = b.venueKind;
    a.volume = b.volume || a.volume;
    a.issue = b.issue || a.issue;
    a.pages = b.pages || a.pages;
  } else if (!a.venue && b.venue) a.venue = b.venue;
  if (TYPE_STRENGTH[b.type] > TYPE_STRENGTH[a.type]) a.type = b.type;
  a.inDoaj = a.inDoaj || b.inDoaj;
  a.citedBy = Math.max(a.citedBy, b.citedBy);
  // A think tank's or agency's own copy of something an index also lists: it is theirs.
  if (a.group === 'papers' && b.group !== 'papers') {
    a.group = b.group;
    a.kindLabel = b.kindLabel;
  }
  // Authors: keep the list with institutions; fill missing institutions by name.
  if (a.authors.length === 0) a.authors = b.authors.map((x) => ({ ...x }));
  else {
    for (const au of a.authors) {
      const match = b.authors.find((x) => normalizeTitle(x.name) === normalizeTitle(au.name));
      if (match && !au.institution) au.institution = match.institution;
      if (match && !au.openalexId) au.openalexId = match.openalexId;
    }
  }
  for (const f of b.free) if (!a.free.some((x) => x.url === f.url)) a.free.push({ ...f });
  for (const [s, rank] of Object.entries(b.ranks) as Array<[SourceName, number]>) {
    a.ranks[s] = Math.min(a.ranks[s] ?? rank, rank);
  }
}

/**
 * Merge the services' lists into one, deduped by DOI, arXiv id or
 * normalized title. Each list must already carry its `ranks`.
 */
export function mergeWorks(lists: ReadonlyArray<readonly ResearchWork[]>): ResearchWork[] {
  const out: ResearchWork[] = [];
  const byDoi = new Map<string, ResearchWork>();
  const byArxiv = new Map<string, ResearchWork>();
  const byTitle = new Map<string, ResearchWork>();
  const index = (w: ResearchWork): void => {
    if (w.doi) byDoi.set(w.doi, w);
    if (w.arxivId) byArxiv.set(w.arxivId, w);
    const t = normalizeTitle(w.title);
    if (t.length >= 12) byTitle.set(t, w);
  };
  for (const list of lists) {
    for (const src of list) {
      const w: ResearchWork = { ...src, authors: src.authors.map((a) => ({ ...a })), free: src.free.map((f) => ({ ...f })), ranks: { ...src.ranks } };
      const t = normalizeTitle(w.title);
      const hit = (w.doi && byDoi.get(w.doi)) || (w.arxivId && byArxiv.get(w.arxivId)) || (t.length >= 12 ? byTitle.get(t) : undefined);
      if (hit) {
        // Two different DOIs with the same title are kept apart unless one is a preprint.
        if (hit.doi && w.doi && hit.doi !== w.doi && hit.type !== 'preprint' && w.type !== 'preprint' && !/^10\.48550\//.test(hit.doi + w.doi)) {
          out.push(w);
          index(w);
          continue;
        }
        mergeInto(hit, w);
        index(hit);
      } else {
        out.push(w);
        index(w);
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- free copy

/** The free full-text copies in the order they are tried: OpenAlex's best
 *  OA location, its oa_url, its other open locations, arXiv, PubMed
 *  Central, Semantic Scholar. Derived arXiv / PMC links are added here. */
export function freeCopies(w: ResearchWork): FreeCandidate[] {
  const all = [...w.free];
  const add = (url: string, kind: FreeKind, via: string, pdf: boolean): void => {
    if (!all.some((f) => f.url === url)) all.push({ url, kind, via, pdf });
  };
  if (w.arxivId) add(arxivPdf(w.arxivId), 'arxiv', 'arXiv', true);
  if (w.pmcid) add(pmcUrl(w.pmcid), 'pmc', 'PubMed Central', false);
  const order = (k: FreeKind): number => FREE_ORDER.indexOf(k);
  return all
    .map((f, i) => ({ f, i }))
    .sort((x, y) => order(x.f.kind) - order(y.f.kind) || Number(y.f.pdf) - Number(x.f.pdf) || x.i - y.i)
    .map((x) => x.f);
}

export const bestFreeCopy = (w: ResearchWork): FreeCandidate | null => freeCopies(w)[0] ?? null;

/** The page to cite and open: DOI first, then the landing page. */
export function citeUrl(w: ResearchWork): string {
  return w.doi ? `https://doi.org/${w.doi}` : w.landingUrl || (w.arxivId ? `https://arxiv.org/abs/${w.arxivId}` : '');
}

// ---------------------------------------------------------------- ranking

export interface RankWeights {
  free: number;
  /** Share of `free` for a work free only on its own source site (0..1). */
  sourceSiteFree: number;
  venue: Record<VenueKind, number>;
  doaj: number;
  citations: number;
  recency: number;
  affiliation: number;
  hIndex: number;
  relevance: number;
}

export const WEIGHTS: RankWeights = {
  free: 3,
  sourceSiteFree: 0.4,
  venue: { journal: 2, conference: 1.4, book: 1.1, policy: 1, preprint: 0.7, other: 0.2 },
  doaj: 0.2,
  citations: 0.8,
  recency: 2,
  affiliation: 0.4,
  hIndex: 0.6,
  relevance: 3,
};

/** Recency half-life in years for each date filter: a tight window ranks newest first harder. */
const HALF_LIFE: Record<DatePreset, number> = { '6m': 0.25, '1y': 0.5, '3y': 1.5, any: 4 };
/** How much recency counts for each date filter ('any' means the user did not ask for new). */
const RECENCY_SCALE: Record<DatePreset, number> = { '6m': 1, '1y': 1, '3y': 0.8, any: 0.6 };

export interface RankParts {
  relevance: number;
  free: number;
  venue: number;
  citations: number;
  recency: number;
  author: number;
}

export interface RankedWork {
  work: ResearchWork;
  score: number;
  parts: RankParts;
  /** "2025 · Journal of X · 41 citations · free PDF · author at Univ. Y" */
  why: string;
}

function ageYears(d: ArticleDate | null, now: Date): number | null {
  if (!d) return null;
  const t = Date.UTC(d.year, (d.month ?? 7) - 1, d.day ?? 1);
  return Math.max(0, (now.getTime() - t) / (365.25 * 24 * 3600 * 1000));
}

/** Position in each service's own relevance order, best one counted; 0..1. */
function relevanceOf(w: ResearchWork): number {
  const ranks = Object.values(w.ranks).filter((x): x is number => typeof x === 'number');
  if (ranks.length === 0) return 0;
  const best = Math.min(...ranks);
  // Found by several services: a small agreement bonus.
  return Math.min(1, 1 / (1 + best / 8) + 0.05 * (ranks.length - 1));
}

/**
 * The free-text part of the score. A think tank's or agency's own page is
 * free by nature, so being free says little about it: a work whose only
 * free copy is its source site gets `sourceSiteFree` of the bonus, and
 * ranking stays driven by relevance (a weak policy hit must not outrank a
 * strong, well-cited paper just for being free).
 */
function freeBonus(w: ResearchWork, weights: RankWeights): number {
  const copies = freeCopies(w);
  if (copies.length === 0) return 0;
  return copies.every((f) => f.kind === 'source-site') ? weights.free * weights.sourceSiteFree : weights.free;
}

export function scoreWork(w: ResearchWork, filters: SearchFilters, now: Date, weights: RankWeights = WEIGHTS): { score: number; parts: RankParts } {
  const age = ageYears(w.date, now);
  const parts: RankParts = {
    relevance: weights.relevance * relevanceOf(w),
    free: freeBonus(w, weights),
    venue: weights.venue[w.venueKind] + (w.inDoaj ? weights.doaj : 0),
    citations: weights.citations * Math.log10(1 + w.citedBy),
    recency: age === null ? 0 : weights.recency * RECENCY_SCALE[filters.date] * Math.pow(0.5, age / HALF_LIFE[filters.date]),
    author: 0,
  };
  const first = w.authors[0];
  if (w.authors.some((a) => a.institution)) parts.author += weights.affiliation;
  const h = w.firstAuthorStats?.hIndex;
  if (first && typeof h === 'number' && h > 0) parts.author += Math.min(1, Math.log10(1 + h) / 2) * weights.hIndex;
  const score = Object.values(parts).reduce((s, x) => s + x, 0);
  return { score, parts };
}

const VENUE_WORD: Record<VenueKind, string> = { journal: 'journal', conference: 'conference', book: 'book', policy: '', preprint: 'preprint', other: '' };

/** The short reasons line shown under each result. */
export function whyLine(w: ResearchWork): string {
  // (A think tank's or agency's kind, "RAND report", is the result's label, not repeated here.)
  const bits: string[] = [];
  if (w.date) bits.push(String(w.date.year));
  if (w.venue) bits.push(w.venue);
  else if (VENUE_WORD[w.venueKind]) bits.push(VENUE_WORD[w.venueKind]);
  if (w.venueKind === 'preprint' && w.venue && !/arxiv|preprint|rxiv/i.test(w.venue)) bits.push('preprint');
  // Policy pages are not cited by papers the way papers are: no count unless there is one.
  if (w.group === 'papers' || w.citedBy > 0) bits.push(`${w.citedBy.toLocaleString('en-US')} citation${w.citedBy === 1 ? '' : 's'}`);
  const best = bestFreeCopy(w);
  if (best) bits.push(best.pdf ? 'free PDF' : 'free full text');
  const inst = w.authors.find((a) => a.institution);
  const h = w.firstAuthorStats?.hIndex;
  if (inst) bits.push(`author at ${inst.institution.length > 60 ? `${inst.institution.slice(0, 57)}…` : inst.institution}`);
  if (typeof h === 'number' && h > 0) bits.push(`lead author h-index ${h}`);
  return bits.join(' · ');
}

/** Each part in words, for the result's tooltip. */
export function scoreBreakdown(parts: RankParts): string {
  const f = (x: number): string => x.toFixed(1);
  return `Match ${f(parts.relevance)} + free text ${f(parts.free)} + venue ${f(parts.venue)} + citations ${f(parts.citations)} + recency ${f(parts.recency)} + author ${f(parts.author)}`;
}

export function rankWorks(works: readonly ResearchWork[], filters: SearchFilters, now: Date): RankedWork[] {
  return works
    .map((work) => ({ work, ...scoreWork(work, filters, now), why: whyLine(work) }))
    .sort((a, b) => b.score - a.score);
}

// ---------------------------------------------------------------- filters

export function dateFloor(preset: DatePreset, now: Date): Date | null {
  if (preset === 'any') return null;
  const d = new Date(now.getTime());
  if (preset === '6m') d.setUTCMonth(d.getUTCMonth() - 6);
  else d.setUTCFullYear(d.getUTCFullYear() - (preset === '1y' ? 1 : 3));
  return d;
}

const isoDay = (d: Date): string => d.toISOString().slice(0, 10);

/** The filters, applied after the merge (every service is checked again here). */
export function applyFilters(works: readonly ResearchWork[], filters: SearchFilters, now: Date): ResearchWork[] {
  const floor = dateFloor(filters.date, now);
  return works.filter((w) => {
    if (floor) {
      if (!w.date) return false;
      const t = Date.UTC(w.date.year, (w.date.month ?? 12) - 1, w.date.day ?? 28);
      if (t < floor.getTime()) return false;
    }
    if (filters.type !== 'any' && w.type !== filters.type) return false;
    if (filters.freeOnly && freeCopies(w).length === 0) return false;
    return true;
  });
}

// ---------------------------------------------------------------- query URLs

export const PER_SOURCE = 25;

export const OA_SELECT =
  'id,doi,title,display_name,publication_date,publication_year,type,cited_by_count,authorships,primary_location,best_oa_location,locations,open_access,ids,biblio,abstract_inverted_index';

const OA_TYPES: Record<Exclude<TypeFilter, 'any'>, string> = { article: 'article|review', preprint: 'preprint', report: 'report', chapter: 'book-chapter' };

export function openAlexSearchUrl(q: string, f: SearchFilters, now: Date): string {
  const filter: string[] = [];
  const floor = dateFloor(f.date, now);
  if (floor) filter.push(`from_publication_date:${isoDay(floor)}`);
  if (f.type !== 'any') filter.push(`type:${OA_TYPES[f.type]}`);
  if (f.freeOnly) filter.push('is_oa:true');
  const p = new URLSearchParams({ search: q, 'per-page': String(PER_SOURCE), select: OA_SELECT });
  if (filter.length) p.set('filter', filter.join(','));
  return `https://api.openalex.org/works?${p.toString()}`;
}

/** Only what the parser reads (no `journal` or `url`: `venue` and the DOI
 *  cover them). A lighter answer fails less often on the keyless pool. */
const S2_FIELDS = 'title,authors,year,venue,publicationDate,externalIds,openAccessPdf,citationCount,publicationTypes,abstract';
/** Semantic Scholar rows per search: fewer than the other sources, for the same reason. */
export const S2_LIMIT = 15;
const S2_TYPES: Partial<Record<TypeFilter, string>> = { article: 'JournalArticle,Review', chapter: 'BookSection' };

/** null when the type filter is one Semantic Scholar cannot express. */
export function semanticScholarSearchUrl(q: string, f: SearchFilters, now: Date): string | null {
  if (f.type === 'report' || f.type === 'preprint') return null;
  const p = new URLSearchParams({ query: q, limit: String(S2_LIMIT), fields: S2_FIELDS });
  const floor = dateFloor(f.date, now);
  if (floor) p.set('publicationDateOrYear', `${isoDay(floor)}:`);
  const t = S2_TYPES[f.type];
  if (t) p.set('publicationTypes', t);
  if (f.freeOnly) p.set('openAccessPdf', '');
  return `https://api.semanticscholar.org/graph/v1/paper/search?${p.toString()}`;
}

const CR_TYPES: Record<Exclude<TypeFilter, 'any'>, string> = { article: 'journal-article', preprint: 'posted-content', report: 'report', chapter: 'book-chapter' };
export const CR_SELECT ='DOI,title,subtitle,author,issued,published,container-title,publisher,type,is-referenced-by-count,URL,volume,issue,page,abstract';

/** null when only free full text is wanted: Crossref cannot say what is free. */
export function crossrefSearchUrl(q: string, f: SearchFilters, now: Date): string | null {
  if (f.freeOnly) return null;
  const filter: string[] = [];
  const floor = dateFloor(f.date, now);
  if (floor) filter.push(`from-pub-date:${isoDay(floor)}`);
  if (f.type !== 'any') filter.push(`type:${CR_TYPES[f.type]}`);
  const p = new URLSearchParams({ 'query.bibliographic': q, rows: String(PER_SOURCE), select: CR_SELECT });
  if (filter.length) p.set('filter', filter.join(','));
  return `https://api.crossref.org/works?${p.toString()}`;
}

/** arXiv rows per search (a smaller Atom answer comes back sooner). */
export const ARXIV_LIMIT = 10;

/** null unless preprints are wanted (arXiv holds only preprints). */
export function arxivSearchUrl(q: string, f: SearchFilters): string | null {
  if (f.type !== 'any' && f.type !== 'preprint') return null;
  const words = q
    .replace(/["():]/g, ' ')
    .split(/\s+/)
    .filter((x) => x && !/^(AND|OR|ANDNOT)$/.test(x))
    .slice(0, 12);
  if (words.length === 0) return null;
  const sq = words.map((x) => `all:${x}`).join(' AND ');
  const p = new URLSearchParams({ search_query: sq, start: '0', max_results: String(ARXIV_LIMIT), sortBy: 'relevance' });
  return `https://export.arxiv.org/api/query?${p.toString()}`;
}

export function openAlexAuthorsUrl(ids: readonly string[]): string {
  const p = new URLSearchParams({ filter: `openalex:${ids.join('|')}`, select: 'id,works_count,summary_stats', 'per-page': '50' });
  return `https://api.openalex.org/authors?${p.toString()}`;
}

export function openAlexReferencesUrl(workId: string): string {
  return `https://api.openalex.org/works/${encodeURIComponent(workId)}?select=id,referenced_works`;
}

export function openAlexByIdsUrl(ids: readonly string[]): string {
  const p = new URLSearchParams({ filter: `openalex:${ids.join('|')}`, 'per-page': '50', select: OA_SELECT });
  return `https://api.openalex.org/works?${p.toString()}`;
}

export function openAlexCitedByUrl(workId: string): string {
  const p = new URLSearchParams({ filter: `cites:${workId}`, sort: 'cited_by_count:desc', 'per-page': String(PER_SOURCE), select: OA_SELECT });
  return `https://api.openalex.org/works?${p.toString()}`;
}

export function openAlexByDoiUrl(doi: string): string {
  return `https://api.openalex.org/works/doi:${doi.replace(/[?#%\s]/g, (c) => encodeURIComponent(c))}?select=id`;
}

// ---------------------------------------------------------------- rate limits

/** Minimum gap between two requests to each service. OpenAlex asks for at
 *  most 10 a second, Semantic Scholar (no key) about 1 a second, arXiv one
 *  every 3 seconds; Crossref's public pool is kept well under its limit. */
export const MIN_GAP_MS: Record<SourceName, number> = {
  openalex: 110,
  semanticscholar: 1100,
  crossref: 250,
  arxiv: 3100,
  // The policy sources get one request per search; these gaps only matter
  // when searches follow each other quickly. Niskanen's robots.txt asks for
  // ten seconds between requests.
  rand: 250,
  chathamhouse: 250,
  atlanticcouncil: 1000,
  niskanen: 10_000,
  fedregister: 500,
  osti: 500,
};

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

/** Spaces requests to each service; shared by every search in the window. */
export class RateLimiter {
  private next: Partial<Record<SourceName, number>> = {};
  private restUntil: Partial<Record<SourceName, number>> = {};
  constructor(
    private readonly clock: Clock = realClock,
    private readonly gaps: Record<SourceName, number> = MIN_GAP_MS,
  ) {}

  /** Leave `source` alone for `ms` (it said it was busy). */
  rest(source: SourceName, ms: number): void {
    this.restUntil[source] = this.clock.now() + ms;
  }

  /** True while `source` is being left alone after a busy answer. */
  resting(source: SourceName): boolean {
    return this.clock.now() < (this.restUntil[source] ?? 0);
  }

  /** Wait for this service's turn; false when `cancelled` turns true while
   *  waiting. A slot is booked only at the moment a request really goes out,
   *  so a cancelled search never pushes later searches back. */
  async turn(source: SourceName, cancelled: () => boolean): Promise<boolean> {
    for (;;) {
      if (cancelled()) return false;
      const t = this.clock.now();
      const at = this.next[source] ?? 0;
      if (t >= at) {
        this.next[source] = t + this.gaps[source];
        return true;
      }
      await this.clock.sleep(at - t);
    }
  }
}

// ---------------------------------------------------------------- search

export interface SearchDeps {
  fetch: Fetcher;
  limiter: RateLimiter;
  now?: Date;
  /** Source groups turned off in Settings are not asked (default: all on). */
  groups?: GroupSwitches;
}

/** One search; `cancel()` drops it (queued requests never go out; answers are ignored). */
export interface SearchHandle {
  cancel(): void;
  readonly cancelled: boolean;
}

export function newHandle(): SearchHandle {
  let c = false;
  return {
    cancel: () => {
      c = true;
    },
    get cancelled() {
      return c;
    },
  };
}

export type SourceStatus = 'ok' | 'busy' | 'failed' | 'skipped';

export interface SearchOutcome {
  results: RankedWork[];
  status: Partial<Record<SourceName, SourceStatus>>;
  /** Empty while any source answers. A source that is busy or slow is
   *  dropped quietly; only when every source asked failed is there one
   *  line, ALL_SOURCES_DOWN. */
  notes: string[];
}

/** The one note, when no source asked answered at all. */
export const ALL_SOURCES_DOWN = 'Search sources didn’t answer. Try again.';
/** How long Semantic Scholar is left alone after a 429 / busy answer. */
export const S2_REST_MS = 2 * 60_000;
/** arXiv is often slow; it gets longer than the browser-facing default
 *  but never holds the core answer (it settles after it, like a slow
 *  policy source). */
export const ARXIV_TIMEOUT_MS = 12_000;

export class Cancelled extends Error {
  constructor() {
    super('cancelled');
  }
}

const TIMED_OUT = 'The source took too long to answer.';

/** How long a policy source may wait for its turn (the request before it
 *  in its pool, its rate-limit gap) before it is given up for this search. */
export const POLICY_WAIT_MS = 20_000;
/** The paper Crossref search shares Crossref's one-at-a-time pool with
 *  RAND and Chatham House, so it gets its own limit and never holds them. */
export const CROSSREF_TIMEOUT_MS = 10_000;

/** `p`, or `fallback` once `ms` have passed (the timer is always cleared). */
async function within<T>(p: Promise<T>, ms: number | undefined, fallback: T, onLate: () => void): Promise<T> {
  if (!ms) return p;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => {
          onLate();
          resolve(fallback);
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One request to `source`: first its turn (`after`, the request before it
 * in its pool, then the rate-limit gap), then the request itself. With
 * `timeoutMs` the request gets that long once it is out, and the wait for
 * the turn gets POLICY_WAIT_MS; past either, a failure comes back and the
 * other sources go on. `done` runs when the request has really settled
 * (not when it was given up on), so a pool never has two out at once.
 */
async function call(
  deps: SearchDeps,
  h: SearchHandle,
  source: SourceName,
  url: string,
  opts: { timeoutMs?: number; after?: Promise<void>; done?: () => void } = {},
): Promise<FetchResult> {
  let gaveUp = false;
  const giveUp = (): void => {
    gaveUp = true;
  };
  // The pool slot goes to the next request once this one settles or is
  // given up on, whichever comes first (a slow source never holds it).
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    opts.done?.();
  };
  const late: FetchResult = { ok: false, error: TIMED_OUT };
  let sent: Promise<FetchResult> | null = null;
  const turn = (async (): Promise<boolean> => {
    if (opts.after) await opts.after;
    return deps.limiter.turn(source, () => h.cancelled || gaveUp);
  })();
  let r: FetchResult;
  try {
    const go = await within(turn, opts.timeoutMs ? POLICY_WAIT_MS : undefined, false, giveUp);
    if (!go || gaveUp) {
      // Never asked: it was the one ahead of it (or the rate-limit gap) that was slow.
      r = { ok: false, error: NOT_ASKED };
    } else {
      sent = (async (): Promise<FetchResult> => {
        try {
          return await deps.fetch(url, 'api');
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      })();
      void sent.finally(release);
      r = await within(sent, opts.timeoutMs, late, giveUp);
    }
  } finally {
    release();
  }
  if (h.cancelled) throw new Cancelled();
  return r;
}

/** One OpenAlex request outside a search (author and citing-work lookups):
 *  the shared rate limit, and the policy sources' 8-second budget. */
export function openAlexGet(deps: SearchDeps, h: SearchHandle, url: string): Promise<FetchResult> {
  return call(deps, h, 'openalex', url, { timeoutMs: POLICY_TIMEOUT_MS });
}

/** A request given up before it went out: no note blames this source. */
const NOT_ASKED = 'Not asked in time.';

const failStatus = (r: FetchResult): SourceStatus => (r.status === 429 || r.status === 503 ? 'busy' : 'failed');

/** Sources the core answer does not wait for past CORE_GRACE_MS: the
 *  policy sources and arXiv (slow, and only preprints). */
const isSlowSource = (s: SourceName): boolean => s === 'arxiv' || !isPaperSource(s);

const PARSERS: Record<PaperSource, (text: string) => ResearchWork[]> = {
  openalex: parseOpenAlexList,
  semanticscholar: parseSemanticScholarList,
  crossref: parseCrossrefList,
  arxiv: parseArxivList,
};

const isPaperSource = (s: SourceName): s is PaperSource => (PAPER_SOURCES as readonly string[]).includes(s);

/** Sources served by one service that allows one request at a time:
 *  Crossref's public pool answers 429 to a second concurrent request
 *  (x-concurrency-limit: 1), so its searches go out one after another. */
const POOL: Partial<Record<SourceName, string>> = { crossref: 'crossref', rand: 'crossref', chathamhouse: 'crossref' };

/** How long past the paper sources the core answer waits for policy sources. */
export const CORE_GRACE_MS = 2000;

/** Which source groups to ask; every group is on unless set to false. */
export type GroupSwitches = Partial<Record<SourceGroup, boolean>>;

/**
 * Ask every service that can answer these filters, merge, filter and rank.
 * `onPartial` gets the ranked list each time another service answers, so
 * the panel fills in as answers arrive. `onCore` fires once, when the paper
 * sources and the quick policy sources are in (a slow policy source is not
 * waited for past CORE_GRACE_MS): the panel settles its status and ranking
 * then, and later answers only append. The returned promise has every
 * source. Throws `Cancelled` when cancelled.
 */
export async function searchAll(
  query: string,
  filters: SearchFilters,
  deps: SearchDeps,
  handle: SearchHandle,
  onPartial?: (o: SearchOutcome) => void,
  onCore?: (o: SearchOutcome) => void,
): Promise<SearchOutcome> {
  const now = deps.now ?? new Date();
  const q = query.replace(/\s+/g, ' ').trim().slice(0, 300);
  const on = (s: SourceName): boolean => deps.groups?.[SOURCE_GROUP[s]] !== false;
  const urlOf = (s: SourceName): string | null => {
    if (!on(s)) return null;
    // Busy lately (429 / 503): left alone for a while, without a word.
    if (deps.limiter.resting(s)) return null;
    switch (s) {
      case 'openalex':
        return openAlexSearchUrl(q, filters, now);
      case 'semanticscholar':
        return semanticScholarSearchUrl(q, filters, now);
      case 'crossref':
        return crossrefSearchUrl(q, filters, now);
      case 'arxiv':
        return arxivSearchUrl(q, filters);
      default:
        return policyUrl(s, q, filters, now);
    }
  };
  const parse = (s: SourceName, text: string): ResearchWork[] => {
    try {
      return isPaperSource(s) ? PARSERS[s](text) : parsePolicy(s, text);
    } catch {
      // A source's answer can never break the search: unreadable means empty.
      return [];
    }
  };
  const lists: Partial<Record<SourceName, ResearchWork[]>> = {};
  const status: Partial<Record<SourceName, SourceStatus>> = {};
  const order: SourceName[] = [...PAPER_SOURCES, ...POLICY_SOURCES];
  const poolTail = new Map<string, Promise<void>>();
  const outcome = (): SearchOutcome => {
    const merged = mergeWorks(order.map((s) => lists[s] ?? []));
    // One line only when every source asked has settled and none answered.
    const allDown = asked.length > 0 && asked.every((s) => settled.has(s)) && !asked.some((s) => status[s] === 'ok');
    return { results: rankWorks(applyFilters(merged, filters, now), filters, now), status: { ...status }, notes: allDown ? [ALL_SOURCES_DOWN] : [] };
  };
  // The core answer: the quick paper sources plus the slow ones (arXiv,
  // policy) that are in by CORE_GRACE_MS after them. The rest come after it.
  const settled = new Set<SourceName>();
  const asked = order.filter((s) => !!urlOf(s));
  let coreFired = false;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  const fireCore = (): void => {
    if (coreFired || handle.cancelled) return;
    coreFired = true;
    clearTimeout(graceTimer);
    onCore?.(outcome());
  };
  const checkCore = (): void => {
    if (coreFired) return;
    if (asked.every((s) => settled.has(s))) return fireCore();
    const quickIn = asked.filter((s) => !isSlowSource(s)).every((s) => settled.has(s));
    if (quickIn && graceTimer === undefined) graceTimer = setTimeout(fireCore, CORE_GRACE_MS);
  };
  checkCore();
  await Promise.all(
    order.map(async (source) => {
      const url = asked.includes(source) ? urlOf(source) : null;
      if (!url) {
        status[source] = 'skipped';
        return;
      }
      const policy = !isPaperSource(source);
      // One at a time per pool: wait for the one before; the next goes once
      // this request has settled (call runs `done` then, even after a timeout).
      const pool = POOL[source];
      let done: (() => void) | undefined;
      let after: Promise<void> | undefined;
      if (pool) {
        after = poolTail.get(pool);
        const mine = new Promise<void>((r) => (done = r));
        poolTail.set(pool, (after ?? Promise.resolve()).then(() => mine));
      }
      const timeoutMs = policy ? POLICY_TIMEOUT_MS : source === 'crossref' ? CROSSREF_TIMEOUT_MS : source === 'arxiv' ? ARXIV_TIMEOUT_MS : undefined;
      const r = await call(deps, handle, source, url, { timeoutMs, after, done });
      if (r.ok && typeof r.text === 'string') {
        lists[source] = parse(source, r.text).map((w, i) => ({ ...w, ranks: { [source]: i } }));
        status[source] = 'ok';
      } else if (r.error === NOT_ASKED) {
        // The request ahead of it in its pool was the slow one.
        status[source] = 'skipped';
      } else {
        status[source] = failStatus(r);
        // Semantic Scholar's keyless pool says 429 when it is crowded:
        // leave it alone for a while instead of asking again at once.
        if (source === 'semanticscholar' && status[source] === 'busy') deps.limiter.rest(source, S2_REST_MS);
      }
      settled.add(source);
      if (!handle.cancelled) onPartial?.(outcome());
      checkCore();
    }),
  );
  if (handle.cancelled) throw new Cancelled();
  fireCore();
  return outcome();
}

/** Look up the lead authors' h-index on OpenAlex (one request) and re-rank. */
export async function addAuthorStats(results: RankedWork[], filters: SearchFilters, deps: SearchDeps, handle: SearchHandle): Promise<RankedWork[]> {
  const ids = [...new Set(results.slice(0, 40).map((r) => r.work.authors[0]?.openalexId ?? '').filter(Boolean))].slice(0, 50);
  if (ids.length === 0) return results;
  const r = await call(deps, handle, 'openalex', openAlexAuthorsUrl(ids));
  if (!r.ok || typeof r.text !== 'string') return results;
  const stats = parseOpenAlexAuthors(r.text);
  const works = results.map((x) => {
    const id = x.work.authors[0]?.openalexId ?? '';
    const s = id ? stats.get(id) : undefined;
    return s ? { ...x.work, firstAuthorStats: s } : x.work;
  });
  return rankWorks(works, filters, deps.now ?? new Date());
}

/** The OpenAlex id of a work, looking it up by DOI when the work came from elsewhere. */
async function workIdFor(w: ResearchWork, deps: SearchDeps, h: SearchHandle): Promise<string> {
  if (w.openalexId) return w.openalexId;
  if (!w.doi) return '';
  const r = await call(deps, h, 'openalex', openAlexByDoiUrl(w.doi));
  if (!r.ok || typeof r.text !== 'string') return '';
  return openAlexKey(parseJson(r.text)?.['id']);
}

export type FollowKind = 'references' | 'citedBy';

/** "References" or "Cited by" for one work, ranked like a search (filters do not apply). */
export async function follow(w: ResearchWork, kind: FollowKind, deps: SearchDeps, handle: SearchHandle): Promise<RankedWork[]> {
  const now = deps.now ?? new Date();
  const id = await workIdFor(w, deps, handle);
  if (!id) throw new Error('OpenAlex does not know this paper, so its references cannot be listed.');
  let url: string;
  if (kind === 'citedBy') url = openAlexCitedByUrl(id);
  else {
    const r = await call(deps, handle, 'openalex', openAlexReferencesUrl(id));
    if (!r.ok || typeof r.text !== 'string') throw new Error('OpenAlex could not be reached. Try again in a moment.');
    const ids = parseReferencedIds(r.text).slice(0, 50);
    if (ids.length === 0) return [];
    url = openAlexByIdsUrl(ids);
  }
  const r = await call(deps, handle, 'openalex', url);
  if (!r.ok || typeof r.text !== 'string') throw new Error(r.status === 429 ? 'OpenAlex is busy. Try again in a moment.' : 'OpenAlex could not be reached. Try again in a moment.');
  const list = parseOpenAlexList(r.text).map((x, i) => ({ ...x, ranks: { openalex: i } }));
  return rankWorks(list, DEFAULT_FILTERS, now);
}

// ---------------------------------------------------------------- actions

/** The user's library sign-in link with the paper's address on the end, or
 *  null when either is not a plain http(s) address. */
export function libraryUrl(prefix: string, target: string): string | null {
  const p = prefix.trim();
  if (!p || /\s/.test(p) || p.length > 500) return null;
  let pu: URL;
  try {
    pu = new URL(p);
  } catch {
    return null;
  }
  if (pu.protocol !== 'https:' && pu.protocol !== 'http:') return null;
  if (pu.username || pu.password) return null;
  const t = httpUrl(target);
  if (!t) return null;
  return p + encodeURIComponent(t);
}

/** Check a library sign-in link as typed in Settings: '' when unusable. */
export function sanitizeLibraryPrefix(v: unknown): string {
  if (typeof v !== 'string') return '';
  const t = v.trim();
  return libraryUrl(t, 'https://doi.org/10.1000/1') ? t : '';
}

/** A mailto: draft asking the author for a copy. The To line is left empty:
 *  no address is ever guessed. */
export function askAuthorMailto(w: ResearchWork): string {
  const first = w.authors[0]?.name ?? '';
  const last = first.split(/\s+/).pop() ?? '';
  const greeting = last ? `Dear Dr. ${last},` : 'Dear author,';
  const where = [w.venue, w.date ? String(w.date.year) : ''].filter(Boolean).join(', ');
  const ref = `“${w.title}”${where ? ` (${where})` : ''}${w.doi ? `, https://doi.org/${w.doi}` : ''}`;
  const body = [
    greeting,
    '',
    `I am researching this topic and came across your paper ${ref}. I do not have access to the full text.`,
    '',
    'Would you be willing to send me a copy? I would use it for my own research and would be very grateful.',
    '',
    'Thank you for your time.',
    '',
    'Best regards,',
  ].join('\n');
  const subject = `Request for a copy of “${w.title.length > 150 ? `${w.title.slice(0, 147)}…` : w.title}”`;
  return `mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

/** Cite fields for cite-format (via card-from-url's buildCite). */
export function citeFieldsOf(w: ResearchWork): CiteFields {
  const authors: ArticleAuthor[] = w.authors.slice(0, 12).map((a) => ({ name: a.name, qual: a.institution }));
  const publication = w.venueKind === 'journal' ? journalPublication(w.venue, w.volume, w.issue, w.pages) : w.venue || w.publisher;
  return { authors, date: w.date, title: w.title, publication, url: citeUrl(w) };
}

/**
 * What "Cut a card" puts into the Card from URL box. An arXiv or PubMed
 * Central copy goes in by its address (that flow reads both and fills the
 * cite from them). Otherwise a DOI goes in when there is one: Card from URL
 * then fills the full cite from Crossref / OpenAlex and walks the same
 * legal chain to the same free copy. With no DOI, the free copy's address,
 * else the landing page.
 */
export function cardSource(w: ResearchWork): string {
  // A think tank's or agency's own page carries the byline, date and full
  // text; its PDF does not carry the cite as well.
  if (w.group !== 'papers' && !w.doi && w.landingUrl) return w.landingUrl;
  const best = bestFreeCopy(w);
  if (best && (best.kind === 'arxiv' || best.kind === 'pmc')) return best.url;
  if (w.doi) return `https://doi.org/${w.doi}`;
  return best?.url || citeUrl(w);
}

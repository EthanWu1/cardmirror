/**
 * The Sources tab's one list: the articles and books teams already cut
 * (from the card library) first, then the papers, think-tank and government
 * reports and news articles of the search, as before.
 *
 * A library source that is the same work as a paper or article (same DOI,
 * same normalized URL, or the same normalized title) becomes one row: the
 * paper's (or article's) row, with Show its cards. The library's team and
 * card counts order the sources but are not shown.
 *
 * Filters: a library source needs a year inside the date filter (or a
 * merged paper, which already passed it); with a type filter it shows only
 * when merged with a paper of that type; with "Free full text only" it needs
 * an open URL (not a DOI, not a known paywalled site) or a merged paper with
 * a free copy, or a merged article.
 */

import type { CardLibrarySource } from '../card-library-protocol.js';
import { normalizeSourceTitle, normalizeSourceUrl } from '../source-url-key.js';
import { mixResults, type MixedRow, type RankedArticle } from './news-api.js';
import { bestFreeCopy, citeUrl, dateFloor, type RankedWork, type SearchFilters } from './research-api.js';

/** Library sources placed above the papers at most; the rest go after them. */
export const LIBRARY_TOP = 15;

export interface LibraryRow {
  kind: 'library';
  source: CardLibrarySource;
  /** The same work found by the search, when there is one. */
  paper?: RankedWork;
  article?: RankedArticle;
}

export type SourcesRow = LibraryRow | MixedRow<RankedWork, RankedArticle>;

/** Sites whose pages are paywalled for most readers. */
const PAYWALLED = /(?:^|\.)(?:jstor\.org|tandfonline\.com|sciencedirect\.com|springer\.com|wiley\.com|oup\.com|cambridge\.org|sagepub\.com|muse\.jhu\.edu|nytimes\.com|wsj\.com|ft\.com|bloomberg\.com|economist\.com|washingtonpost\.com|foreignaffairs\.com|theatlantic\.com|newyorker\.com|thetimes\.co\.uk|telegraph\.co\.uk)$/i;

/** An http(s) page that is not a DOI and not on a paywalled site. */
export function isOpenUrl(url: string): boolean {
  const key = normalizeSourceUrl(url);
  if (!key || key.startsWith('doi.org/') || !/^https?:\/\//i.test(url.trim())) return false;
  const host = key.split(/[/?]/)[0]!;
  return !PAYWALLED.test(host);
}

/** The address Cut a card starts from: the DOI's page, else the URL ('' none). */
export function sourceCutUrl(s: Pick<CardLibrarySource, 'url' | 'doi'>): string {
  if (s.doi) return `https://doi.org/${s.doi}`;
  return /^https?:\/\//i.test(s.url) ? s.url : /^www\./i.test(s.url) ? `https://${s.url}` : '';
}

/** The address Open goes to ('' none). */
export function sourceOpenUrl(s: Pick<CardLibrarySource, 'url' | 'doi'>): string {
  if (/^https?:\/\//i.test(s.url)) return s.url;
  return s.doi ? `https://doi.org/${s.doi}` : '';
}

const titleKey = (t: string): string => {
  const n = normalizeSourceTitle(t);
  return n.length >= 12 ? n : '';
};

function urlKeys(urls: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const u of urls) {
    const k = normalizeSourceUrl(u);
    if (k) out.add(k);
  }
  return out;
}

const paperUrls = (r: RankedWork): string[] => [citeUrl(r.work), r.work.landingUrl, ...r.work.free.map((f) => f.url)].filter(Boolean);

/** Does the library source pass the search's filters (with what it merged with)? */
export function libraryPasses(row: LibraryRow, filters: SearchFilters, now: Date): boolean {
  const s = row.source;
  if (filters.type !== 'any' && !row.paper) return false;
  if (!row.paper && !row.article) {
    const floor = dateFloor(filters.date, now);
    if (floor && (!s.year || s.year < floor.getUTCFullYear())) return false;
  }
  if (filters.freeOnly) {
    const free = (row.paper && !!bestFreeCopy(row.paper.work)) || !!row.article || isOpenUrl(s.url);
    if (!free) return false;
  }
  return true;
}

/**
 * The Sources tab's rows: library sources (ranked by the library, merged
 * with the same paper or article) first, at most LIBRARY_TOP of them; then
 * the search's papers and articles mixed as before (articles about a third
 * of the page); then the remaining library sources; `limit` rows in all.
 */
export function mergeSources(
  library: readonly CardLibrarySource[],
  papers: readonly RankedWork[],
  articles: readonly RankedArticle[],
  filters: SearchFilters,
  now: Date,
  limit = 60,
): SourcesRow[] {
  const byDoi = new Map<string, RankedWork>();
  const paperByUrl = new Map<string, RankedWork>();
  const paperByTitle = new Map<string, RankedWork>();
  for (const p of papers) {
    const doi = p.work.doi.toLowerCase();
    if (doi && !byDoi.has(doi)) byDoi.set(doi, p);
    for (const k of urlKeys(paperUrls(p))) if (!paperByUrl.has(k)) paperByUrl.set(k, p);
    const t = titleKey(p.work.title);
    if (t && !paperByTitle.has(t)) paperByTitle.set(t, p);
  }
  const articleByUrl = new Map<string, RankedArticle>();
  const articleByTitle = new Map<string, RankedArticle>();
  for (const a of articles) {
    const k = normalizeSourceUrl(a.article.url);
    if (k && !articleByUrl.has(k)) articleByUrl.set(k, a);
    const t = titleKey(a.article.title);
    if (t && !articleByTitle.has(t)) articleByTitle.set(t, a);
  }
  const usedPapers = new Set<RankedWork>();
  const usedArticles = new Set<RankedArticle>();
  const rows: LibraryRow[] = [];
  for (const s of library) {
    const uk = normalizeSourceUrl(s.url);
    const tk = titleKey(s.title);
    const free = <T>(x: T | undefined, used: Set<T>): T | undefined => (x && !used.has(x) ? x : undefined);
    const paper =
      free(s.doi ? byDoi.get(s.doi.toLowerCase()) : undefined, usedPapers) ??
      free(uk ? paperByUrl.get(uk) : undefined, usedPapers) ??
      free(tk ? paperByTitle.get(tk) : undefined, usedPapers);
    const article = paper ? undefined : (free(uk ? articleByUrl.get(uk) : undefined, usedArticles) ?? free(tk ? articleByTitle.get(tk) : undefined, usedArticles));
    const row: LibraryRow = { kind: 'library', source: s, ...(paper ? { paper } : {}), ...(article ? { article } : {}) };
    if (!libraryPasses(row, filters, now)) continue;
    if (paper) usedPapers.add(paper);
    if (article) usedArticles.add(article);
    rows.push(row);
  }
  const top = rows.slice(0, Math.min(LIBRARY_TOP, limit));
  const left = Math.max(0, limit - top.length);
  // The other library sources keep up to a third of what is left, so
  // articles filling in for missing papers do not push them all out.
  const rest = rows.slice(top.length, top.length + Math.floor(left / 3));
  const mixed = mixResults(
    papers.filter((p) => !usedPapers.has(p)),
    articles.filter((a) => !usedArticles.has(a)),
    left - rest.length,
  );
  return [...top, ...mixed, ...rest].slice(0, limit);
}

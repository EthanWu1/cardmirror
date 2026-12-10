/**
 * Research panel: free, full-text policy sources debaters cut from, next
 * to the scholarly indexes. Each one is a public endpoint that needs no
 * key and answers JSON:
 *
 *   RAND             api.crossref.org/prefixes/10.7249/works   (RAND's DOIs)
 *   Chatham House    api.crossref.org/prefixes/10.55317/works  (its DOIs)
 *   Atlantic Council www.atlanticcouncil.org/wp-json/wp/v2/posts?search=
 *   Niskanen Center  www.niskanencenter.org/wp-json/wp/v2/posts?search=
 *   Federal Register www.federalregister.gov/api/v1/documents.json
 *   OSTI (DOE)       www.osti.gov/api/v1/records  (technical reports)
 *
 * Other think tanks and CRS / GAO / CBO were checked and left out: their
 * search is behind bot checks, is turned off in their WordPress API,
 * needs a key, or is disallowed in robots.txt (see the project notes).
 *
 * Every answer is untrusted: lists are cut short, fields are cut to a
 * length, titles lose their tags, and only http(s) links are kept. The
 * panel renders all of it as text.
 */

import { cleanName, parseLooseDate } from '../article-extract.js';
import { findDoi } from '../source-id.js';
import type { ResearchWork, SearchFilters } from './research-api.js';
import { CR_SELECT, crossrefWork, dateFloor, emptyWork, httpUrl, plainTitle } from './research-api.js';

export type SourceGroup = 'papers' | 'thinktanks' | 'government';
export const SOURCE_GROUPS: readonly SourceGroup[] = ['papers', 'thinktanks', 'government'];
export const GROUP_LABELS: Record<SourceGroup, string> = { papers: 'Papers', thinktanks: 'Think tanks', government: 'Government' };

export type PolicySource = 'rand' | 'chathamhouse' | 'atlanticcouncil' | 'niskanen' | 'fedregister' | 'osti';
export const POLICY_SOURCES: readonly PolicySource[] = ['rand', 'chathamhouse', 'atlanticcouncil', 'niskanen', 'fedregister', 'osti'];

export const POLICY_GROUP: Record<PolicySource, SourceGroup> = {
  rand: 'thinktanks',
  chathamhouse: 'thinktanks',
  atlanticcouncil: 'thinktanks',
  niskanen: 'thinktanks',
  fedregister: 'government',
  osti: 'government',
};

/** Results asked of each policy source per search. */
export const POLICY_ROWS = 15;
/** Each policy source gets this long; a slow one is dropped, the rest still show. */
export const POLICY_TIMEOUT_MS = 8000;
/** An answer longer than this is not read at all (the main process caps at 5 MB). */
const MAX_TEXT = 3_000_000;
const MAX_ITEMS = 50;

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const obj = (v: unknown): Json => (isObj(v) ? v : {});
const ws = (s: unknown, max = 600): string => (typeof s === 'string' ? s.slice(0, max * 4).replace(/\s+/g, ' ').trim().slice(0, max) : '');

function parseAny(text: string): unknown {
  if (typeof text !== 'string' || text.length > MAX_TEXT) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** Page text (an excerpt or abstract with tags) as one plain paragraph. */
function plainText(s: unknown, max = 1500): string {
  if (typeof s !== 'string') return '';
  return plainTitle(s.slice(0, 20_000).replace(/<\/p>\s*<p[^>]*>/gi, ' ')).replace(/\s*\[(?:&hellip;|…|\.\.\.)\]\s*$/, '…').slice(0, max);
}

/** Mark a work as one of ours: group, label, venue and its free page. */
function stamp(w: ResearchWork, group: SourceGroup, kindLabel: string, venue: string, freeUrl: string, via: string, pdf = false): ResearchWork {
  w.group = group;
  w.kindLabel = kindLabel;
  w.type = 'report';
  w.venue = venue;
  w.venueKind = 'policy';
  if (!w.publisher) w.publisher = venue;
  const u = httpUrl(freeUrl);
  if (u && !w.free.some((f) => f.url === u)) w.free.push({ url: u, kind: 'source-site', via, pdf });
  return w;
}

// ---------------------------------------------------------------- Crossref prefixes (RAND, Chatham House)

interface PrefixSource {
  prefix: string;
  venue: string;
  kindLabel: string;
  via: string;
}

const PREFIXES: Record<'rand' | 'chathamhouse', PrefixSource> = {
  rand: { prefix: '10.7249', venue: 'RAND Corporation', kindLabel: 'RAND report', via: 'RAND' },
  chathamhouse: { prefix: '10.55317', venue: 'Chatham House', kindLabel: 'Chatham House paper', via: 'Chatham House' },
};

const BOOK_PRESS = /university press|\b(?:oxford|cambridge|routledge|springer|palgrave|wiley|elsevier|bloomsbury|columbia|brill)\b/i;

export function crossrefPrefixUrl(source: 'rand' | 'chathamhouse', q: string, f: SearchFilters, now: Date): string {
  const p = new URLSearchParams({ 'query.bibliographic': q, rows: String(POLICY_ROWS), select: CR_SELECT });
  const floor = dateFloor(f.date, now);
  if (floor) p.set('filter', `from-pub-date:${floor.toISOString().slice(0, 10)}`);
  return `https://api.crossref.org/prefixes/${PREFIXES[source].prefix}/works?${p.toString()}`;
}

/** A Crossref /prefixes/{p}/works answer: only DOIs under that prefix are kept. */
export function parseCrossrefPrefix(source: 'rand' | 'chathamhouse', text: string): ResearchWork[] {
  const ps = PREFIXES[source];
  const items = arr(obj(obj(parseAny(text))['message'])['items']).filter(isObj).slice(0, MAX_ITEMS);
  const out: ResearchWork[] = [];
  for (const m of items) {
    const w = crossrefWork(m);
    if (!w || !w.doi.startsWith(`${ps.prefix}/`)) continue;
    const publisher = w.publisher;
    stamp(w, 'thinktanks', ps.kindLabel, ps.venue, `https://doi.org/${w.doi}`, ps.via);
    // A book a commercial or university press put out under the think
    // tank's DOI keeps its own publisher, and is not marked free.
    if (BOOK_PRESS.test(publisher)) {
      w.venue = publisher;
      w.kindLabel = `Book with a ${ps.via} DOI`;
      w.free = [];
    }
    out.push(w);
  }
  return out;
}

// ---------------------------------------------------------------- WordPress sites

interface WpSite {
  base: string;
  name: string;
  kindLabel: string;
}

const WP_SITES: Record<'atlanticcouncil' | 'niskanen', WpSite> = {
  atlanticcouncil: { base: 'https://www.atlanticcouncil.org', name: 'Atlantic Council', kindLabel: 'Atlantic Council analysis' },
  niskanen: { base: 'https://www.niskanencenter.org', name: 'Niskanen Center', kindLabel: 'Niskanen Center analysis' },
};

/** WordPress's own search over posts, best match first. */
export function wordpressUrl(source: 'atlanticcouncil' | 'niskanen', q: string, f: SearchFilters, now: Date): string {
  const p = new URLSearchParams({ search: q, orderby: 'relevance', per_page: String(POLICY_ROWS), _fields: 'date,link,title,excerpt' });
  const floor = dateFloor(f.date, now);
  if (floor) p.set('after', floor.toISOString().slice(0, 19));
  return `${WP_SITES[source].base}/wp-json/wp/v2/posts?${p.toString()}`;
}

/** Notes about staff appearances and press releases are not sources. */
const WP_SKIP = /\/(?:insight-impact\/in-the-news|news\/press-releases|event|events|podcast|podcasts)\//i;

export function parseWordpress(source: 'atlanticcouncil' | 'niskanen', text: string): ResearchWork[] {
  const site = WP_SITES[source];
  const host = new URL(site.base).hostname;
  const out: ResearchWork[] = [];
  for (const p of arr(parseAny(text)).filter(isObj).slice(0, MAX_ITEMS)) {
    const link = httpUrl(p['link']);
    // Only the site's own pages: a link elsewhere is dropped.
    let linkHost = '';
    try {
      linkHost = link ? new URL(link).hostname : '';
    } catch {
      linkHost = '';
    }
    if (!link || linkHost !== host || WP_SKIP.test(link)) continue;
    const w = emptyWork();
    w.title = plainTitle(obj(p['title'])['rendered']) || plainTitle(p['title']);
    if (!w.title) continue;
    w.date = parseLooseDate(ws(p['date']));
    w.abstract = plainText(obj(p['excerpt'])['rendered']);
    w.landingUrl = link;
    out.push(stamp(w, 'thinktanks', site.kindLabel, site.name, link, site.name));
  }
  return out;
}

// ---------------------------------------------------------------- Federal Register

const FR_FIELDS = ['title', 'abstract', 'agencies', 'publication_date', 'html_url', 'pdf_url', 'type', 'document_number'];

export function fedRegisterUrl(q: string, f: SearchFilters, now: Date): string {
  const p = new URLSearchParams({ 'conditions[term]': q, per_page: String(POLICY_ROWS), order: 'relevance' });
  for (const x of FR_FIELDS) p.append('fields[]', x);
  const floor = dateFloor(f.date, now);
  if (floor) p.set('conditions[publication_date][gte]', floor.toISOString().slice(0, 10));
  return `https://www.federalregister.gov/api/v1/documents.json?${p.toString()}`;
}

const FR_KIND: Record<string, string> = {
  rule: 'Federal Register rule',
  'proposed rule': 'Federal Register proposed rule',
  notice: 'Federal Register notice',
  'presidential document': 'Presidential document',
};

export function parseFedRegister(text: string): ResearchWork[] {
  const out: ResearchWork[] = [];
  for (const d of arr(obj(parseAny(text))['results']).filter(isObj).slice(0, MAX_ITEMS)) {
    const w = emptyWork();
    w.title = plainTitle(d['title']);
    const html = httpUrl(d['html_url']);
    if (!w.title || !html || !/^https:\/\/(?:www\.)?federalregister\.gov\//i.test(html)) continue;
    w.date = parseLooseDate(ws(d['publication_date']));
    w.abstract = plainText(d['abstract']);
    // The agency is the author in a debate cite ("Nuclear Regulatory Commission 25").
    for (const a of arr(d['agencies']).filter(isObj).slice(0, 4)) {
      const name = ws(a['name'], 120) || ws(a['raw_name'], 120);
      if (name && !w.authors.some((x) => x.name === name)) w.authors.push({ name, institution: '', openalexId: '' });
    }
    w.landingUrl = html;
    const kind = FR_KIND[ws(d['type']).toLowerCase()] ?? 'Federal Register document';
    stamp(w, 'government', kind, 'Federal Register', html, 'Federal Register');
    const pdf = httpUrl(d['pdf_url']);
    if (pdf && /^https:\/\/(?:www\.)?govinfo\.gov\//i.test(pdf)) w.free.push({ url: pdf, kind: 'source-site', via: 'GovInfo', pdf: true });
    out.push(w);
  }
  return out;
}

// ---------------------------------------------------------------- OSTI (Department of Energy)

export function ostiUrl(q: string, f: SearchFilters, now: Date): string {
  const p = new URLSearchParams({ q, product_type: 'Technical Report', rows: String(POLICY_ROWS) });
  const floor = dateFloor(f.date, now);
  if (floor) {
    const mm = String(floor.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(floor.getUTCDate()).padStart(2, '0');
    p.set('publication_date_start', `${mm}/${dd}/${floor.getUTCFullYear()}`);
  }
  return `https://www.osti.gov/api/v1/records?${p.toString()}`;
}

/** "Sandia National Laboratories (SNL-NM), Albuquerque, NM (United States)" → "Sandia National Laboratories". */
export function shortOrg(s: string): string {
  return ws(s, 300)
    .replace(/\s*\([^)]*\)/g, '')
    .split(/\s*[,;]\s*/)[0]!
    .trim()
    .slice(0, 120);
}

/** "Evans, Alan Scott [Sandia National Laboratories (SNL-NM), …] (ORCID:…)" → name + institution. */
function ostiAuthor(raw: string): { name: string; institution: string } {
  const s = ws(raw, 400);
  const inst = /\[([^\]]*)\]/.exec(s)?.[1] ?? '';
  const name = cleanName(s.replace(/\[[^\]]*\]/g, ' ').replace(/\(ORCID:[^)]*\)/gi, ' ').trim());
  return { name, institution: shortOrg(inst) };
}

export function parseOsti(text: string): ResearchWork[] {
  const out: ResearchWork[] = [];
  for (const r of arr(parseAny(text)).filter(isObj).slice(0, MAX_ITEMS)) {
    const w = emptyWork();
    w.title = plainTitle(r['title']);
    if (!w.title) continue;
    for (const a of arr(r['authors']).slice(0, 30)) {
      const { name, institution } = ostiAuthor(typeof a === 'string' ? a : '');
      if (name) w.authors.push({ name, institution, openalexId: '' });
    }
    w.date = parseLooseDate(ws(r['publication_date']));
    w.abstract = plainText(r['description'], 4000);
    w.doi = (findDoi(ws(r['doi'])) ?? '').toLowerCase();
    const links = arr(r['links']).filter(isObj);
    const linkOf = (rel: string): string => {
      const u = httpUrl(links.find((l) => l['rel'] === rel)?.['href']);
      return /^https:\/\/(?:www\.)?osti\.gov\//i.test(u) ? u : '';
    };
    const page = linkOf('citation');
    const full = linkOf('fulltext');
    w.landingUrl = page || (w.doi ? `https://doi.org/${w.doi}` : '');
    if (!w.landingUrl) continue;
    const lab = shortOrg(ws(arr(r['research_orgs'])[0], 300));
    stamp(w, 'government', 'DOE technical report', lab || 'Office of Scientific and Technical Information', '', 'OSTI');
    if (full) w.free.push({ url: full, kind: 'source-site', via: 'OSTI', pdf: true });
    else if (page) w.free.push({ url: page, kind: 'source-site', via: 'OSTI', pdf: false });
    w.publisher = 'Office of Scientific and Technical Information';
    out.push(w);
  }
  return out;
}

// ---------------------------------------------------------------- dispatch

/** The search address for a policy source; null when the filters rule it out. */
export function policyUrl(source: PolicySource, q: string, f: SearchFilters, now: Date): string | null {
  // These are reports and analysis: only "any type" and "Report" ask them.
  if (f.type !== 'any' && f.type !== 'report') return null;
  switch (source) {
    case 'rand':
    case 'chathamhouse':
      return crossrefPrefixUrl(source, q, f, now);
    case 'atlanticcouncil':
    case 'niskanen':
      return wordpressUrl(source, q, f, now);
    case 'fedregister':
      return fedRegisterUrl(q, f, now);
    case 'osti':
      return ostiUrl(q, f, now);
  }
}

export function parsePolicy(source: PolicySource, text: string): ResearchWork[] {
  switch (source) {
    case 'rand':
    case 'chathamhouse':
      return parseCrossrefPrefix(source, text);
    case 'atlanticcouncil':
    case 'niskanen':
      return parseWordpress(source, text);
    case 'fedregister':
      return parseFedRegister(text);
    case 'osti':
      return parseOsti(text);
  }
}

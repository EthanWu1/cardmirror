/**
 * Library search: reading vendor pages. Pure DOM work on a DOMParser
 * document (no script runs, nothing loads), and only text comes out:
 * callers put every field into textContent, never innerHTML.
 *
 *  - parseResults: a results page -> up to MAX_HITS hits (title, authors,
 *    date, publication, snippet, document link). Each vendor's known
 *    markup is tried first; when it finds nothing, any link shaped like
 *    that vendor's document links is taken with its surrounding block.
 *  - parseDocMeta: a document page -> the cite (the ORIGINAL publication,
 *    author and date the vendor page records, not the vendor's name).
 *  - docParagraphs: the document's text through the shared clean-up
 *    (src/shared/card-clean.ts), as the browser extension cleans a selection.
 *
 * The vendor markup here comes from invented fixtures shaped after public
 * descriptions of these sites; real pages must be checked while signed in.
 */

import { parseLooseDate, type ArticleAuthor, type ArticleDate, type ArticleMeta } from '../article-extract.js';
import { cleanRange, renderClean } from '../../shared/card-clean.js';
import type { Vendor } from './library-api.js';

export const MAX_HITS = 20;
const PROXY_HOST = 'hcpl.idm.oclc.org';

export interface LibraryHit {
  dbId: string;
  /** The database's name ("Gale Academic OneFile"). */
  source: string;
  /** Every database that returned this item (after merging duplicates). */
  sources: Array<{ dbId: string; label: string; url: string }>;
  vendor: Vendor;
  /** A DOI printed in the item, lower-cased, or ''. */
  doi: string;
  title: string;
  authors: string[];
  date: string;
  publication: string;
  snippet: string;
  /** The document page, on the proxy. */
  url: string;
}

const ws = (s: string | null | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim();
const cap = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

export function parseHtml(html: string): Document {
  return new DOMParser().parseFromString(html, 'text/html');
}

// ---------------------------------------------------------------- proxy hosts

/** The vendor host behind an EZproxy host (hyphens doubled, dots to hyphens). */
export function unproxyHost(host: string): string | null {
  const h = host.toLowerCase();
  const suffix = `.${PROXY_HOST}`;
  if (!h.endsWith(suffix)) return null;
  const inner = h.slice(0, -suffix.length);
  if (!inner || inner.includes('.')) return null;
  return inner.replace(/--/g, '\u0000').replace(/-/g, '.').replace(/\u0000/g, '-');
}

/** A link on the proxy (https, the proxy or a rewritten vendor host), else null. */
export function proxiedLink(href: string | null, base: string): string | null {
  if (!href) return null;
  let u: URL;
  try {
    u = new URL(href, base);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  const h = u.hostname.toLowerCase();
  if (h !== PROXY_HOST && unproxyHost(h) === null) return null;
  u.hash = '';
  return u.toString();
}

/** The address to cite: the vendor's own host instead of the proxy's. */
export function citeAddress(proxied: string): string {
  try {
    const u = new URL(proxied);
    const real = unproxyHost(u.hostname);
    if (!real) return proxied;
    u.hostname = real;
    return u.toString();
  } catch {
    return proxied;
  }
}

// ---------------------------------------------------------------- results

interface VendorShape {
  items: string;
  title: string;
  authors: string;
  date: string;
  publication: string;
  snippet: string;
  /** Free text holding publication / date when there are no separate fields. */
  info?: string;
  docLink: RegExp;
}

const SHAPES: Record<Vendor, VendorShape> = {
  gale: {
    items: 'li.document-list-item, .documentList li, .search-results li.result, article.result, div.result-item, li[class*="document"]',
    title: 'a.documentLink, .title a, h2 a, h3 a, a[data-gale-doc]',
    authors: '.author, [class*="author"]',
    date: '.date, .pubDate, [class*="date"], time',
    publication: '.publication, .pubTitle, .source, [class*="publication"], [class*="source"]',
    snippet: '.snippet, .summary, .abstract, [class*="snippet"], [class*="abstract"]',
    docLink: /\/ps\/(?:retrieve|i)\.do|\/apps\/doc\//i,
  },
  newsbank: {
    items: 'article.search-hits__hit, li.search-hits__hit, .search-hits__hit',
    title: '.search-hits__hit__title a, h3 a, h2 a',
    authors: '.search-hits__hit__meta__item--author, [class*="author"], [class*="byline"]',
    date: '.search-hits__hit__meta__item--display-date, [class*="date"], time',
    publication: '.search-hits__hit__meta__item--source, [class*="source"]',
    snippet: '.search-hits__hit__prime-text, .preview, [class*="snippet"], [class*="prime-text"]',
    docLink: /\/apps\/news\/(?:document-view|openurl)/i,
  },
  ebsco: {
    items: 'li.result-list-li, .result-list-record, [class*="result-list-item"]',
    title: 'a.title-link, h3 a, h2 a',
    authors: '.authors, [class*="author"]',
    date: '[class*="date"]',
    publication: '[class*="source"], [class*="publication"]',
    snippet: '.abstract, [class*="abstract"], [class*="snippet"]',
    info: '.display-info',
    docLink: /\/(?:ehost\/detail|c\/[a-z0-9]+\/details|eds\/detail)/i,
  },
  proquest: {
    items: 'li.resultItem, .resultItem, li[class*="resultItem"]',
    title: '.truncatedResultsTitle a, a[id^="citationDocTitleLink"], h3 a, .resultTitle a',
    authors: '.titleAuthorETC .author, [class*="author"]',
    date: '[class*="date"]',
    publication: '[class*="pubtitle"], [class*="publication"]',
    snippet: '.abstract, [class*="abstract"], [class*="snippet"]',
    info: '.titleAuthorETC, .results-titleAuthorETC',
    docLink: /\/docview\//i,
  },
};

function firstText(root: Element, sel: string, not?: Element | null): string {
  for (const e of Array.from(root.querySelectorAll(sel))) {
    if (not && (e === not || e.contains(not) || not.contains(e))) continue;
    const t = ws(e.textContent);
    if (t) return t;
  }
  return '';
}

/** "By: A; B. Time. 3/12/1999, Vol. 153 Issue 10, p40" style lines. */
function fromInfo(info: string): { publication: string; date: string; authors: string[] } {
  let rest = info.replace(/^\s*by:?\s*/i, '');
  const authors: string[] = [];
  const by = /^by:?\s*([^.]+?)\.\s+/i.exec(info);
  if (by) {
    authors.push(...by[1]!.split(/;|\band\b/).map(ws).filter(Boolean));
    rest = info.slice(by[0].length);
  }
  const date =
    /\b(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2},?\s+\d{4}|\d{1,2}\/\d{1,2}\/\d{4}|\d{4}-\d{2}-\d{2})/i.exec(rest)?.[0] ?? '';
  const pub = ws(rest.split(/[;.(]|\bVol\b/)[0]);
  return { publication: pub, date, authors };
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

// ---------------------------------------------------------------- duplicates

/** Title for matching: lower case, no accents or punctuation, no leading article. */
export function normTitle(t: string): string {
  return t
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/^(?:the|a|an) /, '');
}

export function yearOf(s: string): number | null {
  const m = /\b(1[89]\d{2}|20\d{2})\b/.exec(s);
  return m ? +m[1]! : null;
}

/** Keys an item can be matched on: its DOI, and its title with the year. */
export function matchKeys(doi: string, title: string, year: number | null): string[] {
  const keys: string[] = [];
  if (doi) keys.push(`doi:${doi.toLowerCase()}`);
  const t = normTitle(title);
  if (t.length >= 8) keys.push(`t:${t}|${year ?? ''}`);
  return keys;
}

/** One entry per item across databases: the same story in two databases
 *  shows once, listing both sources. Order: first appearance. */
export function mergeHits(hits: readonly LibraryHit[]): LibraryHit[] {
  const out: LibraryHit[] = [];
  const byKey = new Map<string, LibraryHit>();
  for (const h of hits) {
    const keys = matchKeys(h.doi, h.title, yearOf(h.date));
    const prev = keys.map((k) => byKey.get(k)).find(Boolean);
    if (prev) {
      for (const s of h.sources) if (!prev.sources.some((p) => p.dbId === s.dbId)) prev.sources.push(s);
      if (!prev.doi && h.doi) prev.doi = h.doi;
      if (!prev.snippet && h.snippet) prev.snippet = h.snippet;
      if (prev.authors.length === 0) prev.authors = h.authors;
      for (const k of matchKeys(prev.doi, prev.title, yearOf(prev.date))) byKey.set(k, prev);
      continue;
    }
    const copy: LibraryHit = { ...h, sources: [...h.sources], authors: [...h.authors] };
    out.push(copy);
    for (const k of keys) byKey.set(k, copy);
  }
  return out;
}

function splitAuthors(s: string): string[] {
  return s
    .replace(/^\s*(?:by|author\(s\)|authors?)\s*:?\s*/i, '')
    .split(/;|\s+and\s+|\s*\|\s*/)
    .map(ws)
    .filter((n) => n.length > 1 && n.length <= 80);
}

/** Up to MAX_HITS results from one vendor results page. */
export function parseResults(html: string, baseUrl: string, vendor: Vendor, dbId: string, source: string): LibraryHit[] {
  const doc = parseHtml(html);
  const shape = SHAPES[vendor];
  const hits: LibraryHit[] = [];
  const seen = new Set<string>();

  const take = (item: Element, anchor: Element | null): void => {
    if (hits.length >= MAX_HITS || !anchor) return;
    const url = proxiedLink(anchor.getAttribute('href'), baseUrl);
    if (!url || seen.has(url)) return;
    const title = cap(ws(anchor.textContent), 300);
    if (!title) return;
    let authors = splitAuthors(firstText(item, shape.authors, anchor));
    let date = firstText(item, shape.date, anchor);
    let publication = firstText(item, shape.publication, anchor);
    if (shape.info) {
      const info = firstText(item, shape.info);
      if (info) {
        const f = fromInfo(info.replace(title, ''));
        if (!publication) publication = f.publication;
        if (!date) date = f.date;
        if (authors.length === 0) authors = f.authors;
      }
    }
    const snippet = firstText(item, shape.snippet, anchor);
    seen.add(url);
    const doi = /\b10\.\d{4,9}\/[^\s"'<>]+/.exec(`${item.textContent ?? ''} ${Array.from(item.querySelectorAll('a[href]')).map((x) => safeDecode(x.getAttribute('href') ?? '')).join(' ')}`)?.[0];
    hits.push({
      dbId,
      source,
      sources: [{ dbId, label: source, url }],
      vendor,
      doi: doi ? doi.replace(/[.,;)]+$/, '').toLowerCase() : '',
      title,
      authors: authors
        .filter((a) => !isVendorOrOrg(a))
        .slice(0, 12)
        .map((a) => cap(a, 80)),
      date: cap(date, 60),
      publication: cap(publication, 160),
      snippet: cap(snippet, 600),
      url,
    });
  };

  for (const item of Array.from(doc.querySelectorAll(shape.items))) {
    if (hits.length >= MAX_HITS) break;
    // Nested matches (an li inside a matched li): the innermost wins via `seen`.
    const a = item.querySelector(shape.title) ?? Array.from(item.querySelectorAll('a[href]')).find((x) => shape.docLink.test(x.getAttribute('href') ?? '')) ?? null;
    take(item, a);
  }
  if (hits.length === 0) {
    // Unknown markup: any document-shaped link, with its nearest block.
    for (const a of Array.from(doc.querySelectorAll('a[href]'))) {
      if (hits.length >= MAX_HITS) break;
      if (!shape.docLink.test(a.getAttribute('href') ?? '')) continue;
      const item = a.closest('li, article, tr, [class*="result"], [class*="record"], [class*="hit"], [class*="document"]') ?? a.parentElement ?? a;
      take(item, a);
    }
  }
  return hits;
}

// ---------------------------------------------------------------- document page

const VENDOR_NAMES =
  /^(?:gale(?:\s.*)?|.*\bonefile\b.*|.*\bin context\b.*|proquest(?:\s.*)?|ebsco(?:host)?(?:\s.*)?|newsbank(?:\s.*)?|academic search.*|masterfile.*)$/i;

/** A vendor or an organization, never a cite author ("Gale, a Cengage
 *  Company", "EBSCO Industries", "ProQuest LLC"). */
const ORG_AUTHOR =
  /\b(?:gale|cengage|ebsco(?:host)?|proquest|newsbank|clarivate|readex|infotrac|onefile|industries|company|inc|llc|ltd|limited|corp|corporation|publishing|publishers|group|database|staff)\b/i;

export function isVendorOrOrg(name: string): boolean {
  const n = ws(name).replace(/[.,]$/, '');
  return !n || VENDOR_NAMES.test(n) || ORG_AUTHOR.test(n);
}

function metaContent(doc: Document, names: readonly string[]): string[] {
  const out: string[] = [];
  for (const n of names) {
    for (const m of Array.from(doc.querySelectorAll(`meta[name="${n}" i], meta[property="${n}" i]`))) {
      const v = ws(m.getAttribute('content'));
      if (v) out.push(v);
    }
  }
  return out;
}

/** Label -> value pairs from dt/dd, th/td, "Label: value" lines and label spans. */
function labelled(root: ParentNode): Map<string, string> {
  const out = new Map<string, string>();
  const put = (label: string, value: string): void => {
    const k = ws(label).replace(/:$/, '').toLowerCase();
    const v = ws(value);
    if (k && v && k.length <= 40 && !out.has(k)) out.set(k, v);
  };
  for (const dt of Array.from(root.querySelectorAll('dt'))) {
    const dd = dt.nextElementSibling;
    if (dd && dd.tagName === 'DD') put(dt.textContent ?? '', dd.textContent ?? '');
  }
  for (const th of Array.from(root.querySelectorAll('th'))) {
    const td = th.nextElementSibling;
    if (td && td.tagName === 'TD') put(th.textContent ?? '', td.textContent ?? '');
  }
  for (const e of Array.from(root.querySelectorAll('p, li, div, span, strong, b, label'))) {
    if (e.children.length > 3) continue;
    const t = ws(e.textContent);
    const m = /^([A-Za-z][A-Za-z ]{1,30}):\s*(.+)$/.exec(t);
    if (m && t.length <= 400) put(m[1]!, m[2]!);
    else if (/:\s*$/.test(t) && t.length <= 40 && e.nextElementSibling) put(t, e.nextElementSibling.textContent ?? '');
  }
  return out;
}

const pick = (m: Map<string, string>, keys: readonly string[]): string => {
  for (const k of keys) {
    const v = m.get(k);
    if (v) return v;
  }
  return '';
};

/** "Smith, John" -> "John Smith"; anything else unchanged. */
export function personName(raw: string): string {
  const s = ws(raw).replace(/\.$/, '');
  const m = /^([\p{Lu}][\p{L}'’-]+(?:\s[\p{Lu}][\p{L}'’-]+)?),\s*([\p{Lu}][\p{L}.'’ -]*)$/u.exec(s);
  return m ? `${ws(m[2])} ${m[1]}` : s;
}

/** The first part of a source line: "Time; 3/12/1999, Vol. 153" -> "Time". */
function publicationOf(raw: string): string {
  const s = ws(raw.split(/;|\(Vol|,\s*Vol\b|\bVol\.|\bvol\./)[0]).replace(/[.,]$/, '');
  return VENDOR_NAMES.test(s) ? '' : s;
}

export interface DocMeta {
  title: string;
  authors: string[];
  publication: string;
  date: ArticleDate | null;
}

/** The cite as the vendor page records it (original publication and author). */
export function parseDocMeta(doc: Document, now = new Date()): DocMeta {
  const fields = labelled(doc);
  const title =
    metaContent(doc, ['citation_title', 'dc.title', 'og:title'])[0] ??
    (pick(fields, ['title', 'document title', 'article title']) ||
      firstText(doc.documentElement, '.document-view__title, .documentTitle, h1.title, #documentTitle, h1, h2'));
  const metaAuthors = metaContent(doc, ['citation_author', 'dc.creator', 'author']);
  const authorField = pick(fields, ['author', 'authors', 'byline', 'by', 'author(s)']) || firstText(doc.documentElement, '.document-view__byline, .byline');
  const fromMeta = metaAuthors.filter((a) => !isVendorOrOrg(a));
  const authors = (fromMeta.length ? fromMeta : splitAuthors(authorField))
    .filter((a) => !isVendorOrOrg(a))
    .map(personName)
    .filter((a) => !isVendorOrOrg(a));
  const pubRaw =
    metaContent(doc, ['citation_journal_title', 'citation_publisher', 'dc.source'])[0] ??
    (pick(fields, ['publication title', 'publication', 'source', 'from', 'journal', 'newspaper', 'magazine', 'source title']) ||
      firstText(doc.documentElement, '.document-view__source, .publication-title'));
  const dateRaw =
    metaContent(doc, ['citation_publication_date', 'citation_date', 'dc.date'])[0] ??
    (pick(fields, ['publication date', 'date', 'published', 'date published', 'issue date']) ||
      firstText(doc.documentElement, '.document-view__date, time'));
  let date = dateRaw ? parseLooseDate(dateRaw, now.getFullYear()) : null;
  if (!date && pubRaw) {
    const d = fromInfo(pubRaw).date;
    if (d) date = parseLooseDate(d, now.getFullYear());
  }
  return { title: cap(ws(title), 400), authors: authors.slice(0, 12), publication: cap(publicationOf(pubRaw), 200), date };
}

// ---------------------------------------------------------------- document text

const BODY_SELECTORS = [
  '#documentText',
  '.document-text',
  '#docText',
  '[class*="documentText"]',
  '.document-view__body',
  '#fullTextZone',
  '#readableContent',
  '.fullText',
  '#TextToSpeech',
  'section#FullText',
  '.full-text',
  'article',
  'main',
];

function bodyElement(doc: Document): Element | null {
  for (const s of BODY_SELECTORS) {
    const e = doc.querySelector(s);
    if (e && ws(e.textContent).length > 200) return e;
  }
  // The block with the most paragraph text.
  let best: Element | null = null;
  let bestLen = 0;
  for (const e of Array.from(doc.querySelectorAll('div, section'))) {
    const len = Array.from(e.children)
      .filter((c) => c.tagName === 'P')
      .reduce((n, p) => n + ws(p.textContent).length, 0);
    if (len > bestLen) {
      best = e;
      bestLen = len;
    }
  }
  return best ?? doc.body;
}

/** The document's paragraphs, cleaned like the browser extension's cut. */
export function docParagraphs(doc: Document): string[] {
  const body = bodyElement(doc);
  if (!body) return [];
  const range = doc.createRange();
  range.selectNodeContents(body);
  const text = renderClean(cleanRange(range));
  return text
    .split(/\n+/)
    .map(ws)
    .filter((p) => p.length > 0);
}

export interface LibraryArticle {
  meta: ArticleMeta;
  paragraphs: string[];
}

/** Everything "Cut a card" needs from a document page. */
export function readLibraryDocument(html: string, pageUrl: string, now = new Date()): LibraryArticle {
  const doc = parseHtml(html);
  const m = parseDocMeta(doc, now);
  const authors: ArticleAuthor[] = m.authors.map((name) => ({ name, qual: '' }));
  return {
    meta: { authors, date: m.date, title: m.title, publication: m.publication, url: citeAddress(pageUrl) },
    paragraphs: docParagraphs(doc),
  };
}

/**
 * Card from URL / text: read a web page's citation metadata and its main
 * article text. Deterministic and offline: DOMParser plus rules, no model.
 *
 * Metadata sources, strongest first per field:
 *   citation_* (Google Scholar tags), JSON-LD (NewsArticle, ScholarlyArticle,
 *   Report, BlogPosting …), Dublin Core, og:* / article:*, twitter:*,
 *   meta author / parsely / sailthru, <time datetime>, rel=author and
 *   byline text ("By X and Y"), author bio boxes, then <title> minus the
 *   site suffix and the site name.
 *
 * The body is a small readability-style pass: junk containers (nav, ads,
 * share bars, related links, newsletter boxes, comments, footers, cookie
 * banners, captions) are dropped, the element holding the most paragraph
 * text wins, and its paragraphs come back cleaned (article-text.ts).
 */

import { findDates, readDateToken, titleCaseName, authorLastNames } from './cite-parse.js';
import { outletFromUrl } from './cite-fix.js';
import { cleanParagraph } from './article-text.js';

export interface ArticleAuthor {
  name: string;
  /** Qualifications ("Professor of Law at Yale"), '' when the page gives none. */
  qual: string;
}

export interface ArticleDate {
  year: number;
  month: number | null;
  day: number | null;
}

export interface ArticleMeta {
  authors: ArticleAuthor[];
  date: ArticleDate | null;
  title: string;
  publication: string;
  url: string;
}

export interface ExtractedArticle {
  meta: ArticleMeta;
  paragraphs: string[];
}

// ---------------------------------------------------------------- helpers

const ws = (s: string | null | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim();

function metaContent(doc: Document, ...keys: string[]): string[] {
  const out: string[] = [];
  const want = new Set(keys.map((k) => k.toLowerCase()));
  for (const m of Array.from(doc.querySelectorAll('meta'))) {
    const k = (m.getAttribute('name') ?? m.getAttribute('property') ?? m.getAttribute('itemprop') ?? '').toLowerCase();
    if (!want.has(k)) continue;
    const v = ws(m.getAttribute('content'));
    if (v) out.push(v);
  }
  return out;
}

const first = (xs: readonly string[]): string => xs.find((x) => x.trim()) ?? '';

function isUrlish(s: string): boolean {
  return /^(?:https?:)?\/\//i.test(s) || /^www\./i.test(s);
}

/** "2024-03-05T10:00:00Z", "2024/03/05", "March 5, 2024", "2024" → date. */
export function parseLooseDate(s: string, nowYear = new Date().getFullYear()): ArticleDate | null {
  const t = ws(s);
  if (!t) return null;
  const iso = /^(\d{4})(?:[-/](\d{1,2})(?:[-/](\d{1,2}))?)?(?:[T\s]|$)/.exec(t);
  if (iso) {
    const year = +iso[1]!;
    const month = iso[2] ? +iso[2] : null;
    const day = iso[3] ? +iso[3] : null;
    if (year >= 1500 && year <= nowYear + 1 && (month === null || (month >= 1 && month <= 12)) && (day === null || (day >= 1 && day <= 31))) {
      return { year, month, day };
    }
  }
  const hit = findDates(t, [], nowYear).find((h) => h.year !== null);
  if (hit && hit.year !== null) return { year: hit.year, month: hit.month, day: hit.day };
  const tok = readDateToken(t, nowYear);
  return tok.year !== null ? { year: tok.year, month: tok.month, day: tok.day } : null;
}

// ---------------------------------------------------------------- names

const NAME_NOISE = /\b(?:staff writer|staff reporter|contributing writer|correspondent|reporter|columnist|contributor|editor|opinion writer|special to [^,]+|for [A-Z][\w ]+? News)\b/gi;

/** "SMITH, JOHN" → "John Smith"; "Smith, John A." → "John A. Smith". */
function flipCommaName(s: string): string {
  const m = /^([^,]+),\s*([^,]+)$/.exec(s);
  if (!m) return s;
  const [last, firsts] = [m[1]!.trim(), m[2]!.trim()];
  if (/^(?:jr|sr|ii|iii|iv|phd|md)\.?$/i.test(firsts)) return s;
  // "Smith, John" — the part before the comma is one word (a surname).
  if (/\s/.test(last) && !/^(?:van|von|de|del|der|di|da|le|la)\s/i.test(last)) return s;
  return `${firsts} ${last}`;
}

/** A person's name tidied: no "By", no roles, title case when ALL CAPS. */
export function cleanName(raw: string): string {
  let s = ws(raw)
    .replace(/^(?:written\s+)?by[:\s]+/i, '')
    .replace(/^authors?:\s*/i, '')
    .replace(/^(?:dr|prof|professor|mr|mrs|ms|mx|sir|dame|rev|hon)\.?\s+(?=\p{Lu})/iu, '')
    .replace(/,?\s+(?:ph\.?\s?d|m\.?d|j\.?d|esq)\.?$/i, '')
    .replace(/\s*[|•·]\s.*$/, '')
    .replace(NAME_NOISE, '')
    .replace(/^@/, '')
    .replace(/[\s,;:–—-]+$/, '')
    .replace(/^[\s,;:–—-]+/, '');
  s = flipCommaName(s);
  if (s === s.toUpperCase() && /\p{Lu}{2}/u.test(s)) s = titleCaseName(s);
  return ws(s);
}

function looksLikePersonName(s: string): boolean {
  if (!s || s.length > 60 || isUrlish(s) || /\d/.test(s)) return false;
  const words = s.split(/\s+/);
  if (words.length > 6) return false;
  if (!/^\p{Lu}/u.test(s)) return false;
  return authorLastNames(s).length > 0;
}

/** "Ann Smith and Bo Jones", "Ann Smith, Bo Jones & Cy Lee" → three names. */
export function splitNames(raw: string): string[] {
  const s = ws(raw).replace(/^(?:written\s+)?by[:\s]+/i, '');
  if (!s) return [];
  // "Smith, John" (one comma, no spaces before it) is one flipped name.
  if (/^[^,\s]+,\s*[^,]+$/.test(s) && !/\s(?:and|&)\s/i.test(s) && s.split(/\s+/).length <= 4) {
    const one = cleanName(s);
    return one ? [one] : [];
  }
  return s
    .split(/\s*(?:,\s*and\s+|,\s*&\s*|\s+and\s+|\s*&\s*|\s*;\s*|,\s*)\s*/i)
    .map(cleanName)
    .filter((n) => looksLikePersonName(n) || (n.length > 1 && n.length <= 60 && !isUrlish(n) && /^\p{Lu}/u.test(n) && /\s/.test(n)));
}

function addAuthors(into: ArticleAuthor[], names: readonly string[], qual = ''): void {
  for (const raw of names) {
    const name = cleanName(raw);
    if (!name || isUrlish(name)) continue;
    const key = name.toLowerCase();
    const existing = into.find((a) => a.name.toLowerCase() === key);
    if (existing) {
      if (!existing.qual && qual) existing.qual = qual;
      continue;
    }
    into.push({ name, qual: ws(qual) });
  }
}

// ---------------------------------------------------------------- JSON-LD

type Json = Record<string, unknown>;

const ARTICLE_TYPES = /^(?:Article|NewsArticle|ScholarlyArticle|Report|BlogPosting|AnalysisNewsArticle|OpinionNewsArticle|ReportageNewsArticle|BackgroundNewsArticle|TechArticle|SocialMediaPosting|LiveBlogPosting|MedicalScholarlyArticle|Review|Chapter|Book)$/;

function jsonLdObjects(doc: Document): Json[] {
  const out: Json[] = [];
  const visit = (v: unknown, depth: number): void => {
    if (depth > 4 || !v) return;
    if (Array.isArray(v)) {
      for (const x of v) visit(x, depth + 1);
      return;
    }
    if (typeof v !== 'object') return;
    const o = v as Json;
    out.push(o);
    if (o['@graph']) visit(o['@graph'], depth + 1);
  };
  for (const s of Array.from(doc.querySelectorAll('script[type="application/ld+json"]'))) {
    try {
      visit(JSON.parse(s.textContent ?? ''), 0);
    } catch {
      /* malformed JSON-LD is common; skip it */
    }
  }
  return out;
}

function typesOf(o: Json): string[] {
  const t = o['@type'];
  return (Array.isArray(t) ? t : [t]).filter((x): x is string => typeof x === 'string');
}

function str(v: unknown): string {
  if (typeof v === 'string') return ws(v);
  if (Array.isArray(v)) return str(v[0]);
  if (v && typeof v === 'object' && typeof (v as Json)['name'] === 'string') return ws((v as Json)['name'] as string);
  return '';
}

interface LdArticle {
  title: string;
  date: string;
  publication: string;
  url: string;
  authors: ArticleAuthor[];
}

function readJsonLd(doc: Document): LdArticle | null {
  const objs = jsonLdObjects(doc);
  const art = objs.find((o) => typesOf(o).some((t) => ARTICLE_TYPES.test(t)));
  if (!art) return null;
  const byId = new Map<string, Json>();
  for (const o of objs) if (typeof o['@id'] === 'string') byId.set(o['@id'] as string, o);
  const deref = (v: unknown): unknown => (v && typeof v === 'object' && !Array.isArray(v) && typeof (v as Json)['@id'] === 'string' && Object.keys(v as Json).length === 1 ? byId.get((v as Json)['@id'] as string) ?? v : v);
  const authors: ArticleAuthor[] = [];
  const rawAuthors = art['author'] ?? art['creator'];
  for (const a0 of Array.isArray(rawAuthors) ? rawAuthors : rawAuthors ? [rawAuthors] : []) {
    const a = deref(a0);
    if (typeof a === 'string') {
      addAuthors(authors, splitNames(a));
      continue;
    }
    if (!a || typeof a !== 'object') continue;
    const o = a as Json;
    // Organisation authors are publishers, not people — kept only when
    // there is no person at all (handled by the caller's fallback).
    if (typesOf(o).includes('Organization')) continue;
    const name = str(o['name']);
    const job = str(o['jobTitle']);
    const aff = str(deref(o['affiliation']) ?? deref(o['worksFor']));
    const qual = job && aff && !job.toLowerCase().includes(aff.toLowerCase()) ? `${job} at ${aff}` : job || aff;
    if (name) addAuthors(authors, splitNames(name).length > 1 ? splitNames(name) : [name], qual);
  }
  const pub = deref(art['publisher']) ?? deref(art['isPartOf']);
  const mainEntity = deref(art['mainEntityOfPage']);
  return {
    title: str(art['headline']) || str(art['name']),
    date: str(art['datePublished']) || str(art['dateCreated']) || str(art['dateModified']),
    publication: str(pub),
    url: str(art['url']) || (typeof mainEntity === 'string' ? mainEntity : str((mainEntity as Json | undefined)?.['@id'])),
    authors,
  };
}

// ---------------------------------------------------------------- bylines and bios

const BYLINE_SELECTORS = [
  '[rel="author"]',
  '[itemprop="author"] [itemprop="name"]',
  '[itemprop="author"]',
  '.byline__name', '.byline-name', '.author-name', '.author__name', '.c-byline__author', '.article-author',
  '.byline', '.byline a', '[class*="byline"]', '.author', '[class*="author-name"]',
];

function bylineAuthors(doc: Document): { names: string[]; qual: string } {
  for (const sel of BYLINE_SELECTORS) {
    let els: Element[];
    try {
      els = Array.from(doc.querySelectorAll(sel));
    } catch {
      continue;
    }
    const names: string[] = [];
    let qual = '';
    for (const el of els) {
      if (el.closest('footer, nav, .comments, #comments, [class*="related"], [class*="comment"]')) continue;
      const text = ws(el.textContent);
      if (!text || text.length > 160) continue;
      const parsed = parseBylineText(text);
      names.push(...parsed.names);
      if (!qual && parsed.qual) qual = parsed.qual;
    }
    const unique = [...new Set(names)];
    if (unique.length > 0) return { names: unique, qual };
  }
  // A bare text line "By Ann Smith and Bo Jones" anywhere near the top.
  for (const el of Array.from(doc.querySelectorAll('p, div, span, address')).slice(0, 400)) {
    if (el.children.length > 3) continue;
    const text = ws(el.textContent);
    if (!/^by\s+\p{Lu}/iu.test(text) || text.length > 160) continue;
    const parsed = parseBylineText(text);
    if (parsed.names.length > 0) return parsed;
  }
  return { names: [], qual: '' };
}

/** "By Ann Smith, Professor of Law at Yale" → names + qual; "By A and B | May 3" → names. */
export function parseBylineText(text: string): { names: string[]; qual: string } {
  let s = ws(text).replace(/^(?:written\s+)?by[:\s]+/i, '');
  s = s.replace(/\s*(?:[|•·]|\s[–—]\s).*$/, '');
  // Drop a trailing date ("…, March 3, 2024" / "… Updated 3/4/24").
  const d = findDates(s).find((h) => h.year !== null);
  if (d) s = s.slice(0, d.from).replace(/[\s,;–—-]*(?:published|updated|posted|on)?[\s,;–—-]*$/i, '');
  // "Ann Smith, Professor of Law at Yale" — the comma segment after a
  // single name that reads as a role (lower-case word or a role word).
  const m = /^([^,]+?),\s*((?:an?\s+|the\s+)?(?:\p{Ll}|(?:Professor|Senior|Fellow|Director|Associate|Assistant|Distinguished|Chair|President|Lecturer|Research|Visiting|Former|Chief|Dean|Editor|Analyst|Executive|Founder|Partner|Adjunct)\b).*)$/u.exec(s);
  if (m && splitNames(m[1]!).length === 1) {
    return { names: splitNames(m[1]!), qual: cleanQual(m[2]!) };
  }
  return { names: splitNames(s).filter(looksLikePersonName), qual: '' };
}

function cleanQual(s: string): string {
  const q = ws(s).replace(/^(?:is\s+)?(?:an?|the)\s+/i, '').replace(/[.;,\s]+$/, '');
  return q ? q.charAt(0).toUpperCase() + q.slice(1) : '';
}

const BIO_SELECTORS = [
  '[class*="author-bio"]', '[class*="authorBio"]', '[class*="about-author"]', '[class*="about-the-author"]',
  '[class*="author-info"]', '[class*="contributor-bio"]', '[class*="bio"]', '[itemprop="author"] [itemprop="description"]',
  '[itemprop="author"] [itemprop="jobTitle"]',
];

/** "Ann Smith is a senior fellow at Brookings. She …" → "Senior fellow at Brookings". */
export function qualFromBio(bio: string, name: string): string {
  const text = ws(bio);
  if (!text) return '';
  const last = authorLastNames(name)[0] ?? name;
  const esc = (x: string): string => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:${esc(name)}|${esc(last)})\\s*(?:,[^,]{0,40},)?\\s+(?:is|was|serves as|works as)\\s+(.+?)(?:\\.(?:\\s|$)|;|$)`, 'i');
  const m = re.exec(text);
  if (m) return cleanQual(m[1]!).slice(0, 200);
  return '';
}

function bioQuals(doc: Document, authors: ArticleAuthor[]): void {
  for (const sel of BIO_SELECTORS) {
    let els: Element[];
    try {
      els = Array.from(doc.querySelectorAll(sel));
    } catch {
      continue;
    }
    for (const el of els) {
      const text = ws(el.textContent);
      if (!text || text.length > 1500) continue;
      for (const a of authors) {
        if (a.qual) continue;
        if (el.matches('[itemprop="jobTitle"]')) {
          if (authors.length === 1) a.qual = cleanQual(text);
          continue;
        }
        const q = qualFromBio(text, a.name);
        if (q) a.qual = q;
      }
    }
  }
}

// ---------------------------------------------------------------- title / publication

/** "Headline | The Site" / "Headline - Site Name" → "Headline". */
export function stripSiteSuffix(title: string, site: string): string {
  return splitSiteSuffix(title, site).title;
}

/** The title and the site suffix it carried ('' when none). */
export function splitSiteSuffix(title: string, site: string): { title: string; suffix: string } {
  let t = ws(title);
  let suffix = '';
  const siteKey = site.toLowerCase();
  // Two passes at most: "Headline - Journal Name - Volume 47, Issue 3".
  for (let pass = 0; pass < 2; pass++) {
    // Separators need spaces round them, so hyphenated words never split.
    const m = /^(.*\S)\s+([|–—\-•·])\s+([^|–—•·]+)$/.exec(t);
    if (!m) break;
    const [head, sep, last] = [m[1]!, m[2]!, ws(m[3])];
    if (pass === 1 && !/\d/.test(suffix)) break;
    const lp = last.toLowerCase();
    const namesSite = !!siteKey && (lp.includes(siteKey) || siteKey.includes(lp));
    // A short head is kept unless the suffix is plainly the site's.
    if (head.length < (namesSite || sep === '|' ? 3 : 12)) break;
    const words = last.split(/\s+/);
    const titleCased = words.length <= 6 && words.every((w) => /^[\p{Lu}\d&]/u.test(w) || /^(?:of|the|and|for|in|on|at|a|an|de|la)$/.test(w));
    if (!namesSite && sep !== '|' && !titleCased) break;
    if (!suffix || /\d/.test(suffix)) suffix = last;
    t = head;
  }
  return { title: t, suffix };
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** The publication name for a URL: the known-outlet table, else the domain. */
function outletName(url: string): string {
  if (!url) return '';
  return outletFromUrl(url) ?? hostOf(url);
}

// ---------------------------------------------------------------- metadata

export function extractMeta(doc: Document, pageUrl: string, now: Date = new Date()): ArticleMeta {
  const nowYear = now.getFullYear();
  const ld = readJsonLd(doc);

  // URL: canonical, og:url, citation_*_url, JSON-LD, then the page URL.
  const canonical = ws(doc.querySelector('link[rel="canonical"]')?.getAttribute('href'));
  let url = first([
    canonical,
    ...metaContent(doc, 'og:url'),
    ...metaContent(doc, 'citation_public_url', 'citation_abstract_html_url', 'citation_fulltext_html_url'),
    ld?.url ?? '',
    pageUrl,
  ].filter((u) => /^https?:\/\//i.test(u)));
  if (!url) url = pageUrl;
  if (url && pageUrl && /^https?:/i.test(pageUrl)) {
    try {
      url = new URL(url, pageUrl).href;
    } catch {
      /* keep as is */
    }
  }

  // Authors.
  const authors: ArticleAuthor[] = [];
  const citationAuthors = Array.from(doc.querySelectorAll('meta[name="citation_author"], meta[name="citation_author_institution"]'));
  let lastCitation: ArticleAuthor | null = null;
  for (const m of citationAuthors) {
    const v = ws(m.getAttribute('content'));
    if (!v) continue;
    if (m.getAttribute('name') === 'citation_author') {
      addAuthors(authors, [v]);
      lastCitation = authors[authors.length - 1] ?? null;
    } else if (lastCitation && !lastCitation.qual) {
      lastCitation.qual = v;
    }
  }
  if (authors.length === 0 && ld) for (const a of ld.authors) addAuthors(authors, [a.name], a.qual);
  if (authors.length === 0) addAuthors(authors, metaContent(doc, 'dc.creator', 'dcterms.creator').flatMap(splitNames));
  if (authors.length === 0) {
    const named = [...metaContent(doc, 'author', 'parsely-author', 'sailthru.author', 'byl', 'article:author', 'twitter:data1')]
      .filter((v) => !isUrlish(v))
      .flatMap(splitNames)
      .filter(looksLikePersonName);
    addAuthors(authors, named);
  }
  const byline = bylineAuthors(doc);
  if (authors.length === 0) addAuthors(authors, byline.names, byline.qual);
  else if (byline.qual && authors.length === 1 && byline.names.some((n) => n.toLowerCase() === authors[0]!.name.toLowerCase()) && !authors[0]!.qual) {
    authors[0]!.qual = byline.qual;
  }
  bioQuals(doc, authors);

  // Date.
  const dateCandidates = [
    ...metaContent(doc, 'citation_publication_date', 'citation_date', 'citation_online_date', 'citation_cover_date'),
    ld?.date ?? '',
    ...metaContent(doc, 'article:published_time', 'og:article:published_time', 'datepublished', 'dc.date', 'dc.date.issued', 'dcterms.date', 'dcterms.issued', 'date', 'pubdate', 'publish-date', 'parsely-pub-date', 'sailthru.date'),
    ...Array.from(doc.querySelectorAll('time[datetime]')).map((t) => t.getAttribute('datetime') ?? ''),
    ...Array.from(doc.querySelectorAll('time')).map((t) => ws(t.textContent)),
    // Visible date lines ("Published March 4, 2025") and bylines with a date.
    ...Array.from(doc.querySelectorAll('[itemprop="datePublished"], [class*="date"], [class*="publish"], [class*="timestamp"], [class*="byline"], [class*="meta"]'))
      .map((el) => ws(el.textContent))
      .filter((t) => t.length > 0 && t.length <= 120),
  ];
  let date: ArticleDate | null = null;
  for (const c of dateCandidates) {
    date = parseLooseDate(c, nowYear);
    if (date) break;
  }

  // Publication.
  const siteName = first(metaContent(doc, 'og:site_name', 'application-name', 'twitter:site').filter((s) => !s.startsWith('@')));
  const htmlTitle = ws(doc.querySelector('title')?.textContent);
  const knownOutlet = url || pageUrl ? outletFromUrl(url || pageUrl) : null;
  const named = first([
    ...metaContent(doc, 'citation_journal_title', 'citation_conference_title', 'citation_book_title'),
    ld?.publication ?? '',
    siteName,
    ...metaContent(doc, 'citation_publisher', 'dc.publisher', 'dcterms.publisher'),
  ]);
  // "Headline — Center for Policy Futures": the <title> suffix names the
  // site when nothing else does; a bare domain is the last resort.
  const publication = named || (knownOutlet && knownOutlet !== hostOf(url || pageUrl) ? knownOutlet : '') || splitSiteSuffix(htmlTitle, '').suffix || outletName(url || pageUrl);

  // Title.
  const rawTitle = first([
    ...metaContent(doc, 'citation_title'),
    ld?.title ?? '',
    ...metaContent(doc, 'og:title', 'twitter:title', 'dc.title', 'dcterms.title'),
    htmlTitle,
    ws(doc.querySelector('h1')?.textContent),
  ]);
  const title = stripSiteSuffix(rawTitle, publication || siteName);

  return { authors, date, title, publication, url };
}

// ---------------------------------------------------------------- body

const JUNK_TAGS = 'script, style, noscript, template, iframe, svg, canvas, form, button, input, select, textarea, nav, footer, aside, figure, figcaption, picture, video, audio, dialog, header';
const JUNK_ROLES = '[role="navigation"], [role="banner"], [role="contentinfo"], [role="complementary"], [role="dialog"], [role="alert"], [role="search"], [hidden], [aria-hidden="true"]';
const JUNK_CLASS = /(?:^|[\s_-])(?:references|bibliography|footnotes|endnotes|nav|navbar|menu|breadcrumbs?|share|sharing|social|related|recirc|recommend(?:ed|ations)?|more-stories|read-more|newsletter|subscribe|subscription|signup|sign-up|promo|promotion|sponsor(?:ed)?|ads?|advert(?:isement)?s?|ad-slot|adslot|dfp|outbrain|taboola|cookie|consent|gdpr|banner|popup|modal|overlay|comments?|disqus|footer|sidebar|widget|toolbar|caption|credit|byline|author-bio|bio|tags|topics|paywall|meter|print-only|sr-only|visually-hidden|skip|masthead|header)(?:$|[\s_-])/i;
const KEEP_CLASS = /(?:^|[\s_-])(?:article-?body|articlebody|post-?content|entry-?content|story-?body|main-?content|article-?content|post-?body|rich-?text)(?:$|[\s_-])/i;

const BOILERPLATE = [
  /^advertisement$/i,
  /^(?:sign up|subscribe|register)\b.{0,120}(?:newsletter|inbox|email|free)/i,
  /^(?:read more|related|see also|more from|recommended|also read|watch|listen)\s*[:|-]/i,
  /^(?:share|follow us|click here|tap here)\b/i,
  /^(?:©|copyright\b|all rights reserved)/i,
  /^(?:this (?:article|story) (?:was|is|has been) (?:updated|corrected))/i,
  /^we use cookies/i,
  /^photo(?:graph)?\s*(?:by|:)/i,
  /^\(?(?:getty images|ap photo|reuters)\)?/i,
];

const STRONG_JUNK = /references|bibliography|footnotes|endnotes|comment|disqus|related|recirc|recommend|more-stories|newsletter|subscribe|signup|sign-up|cookie|consent|gdpr|share|social|outbrain|taboola|advert|promo|paywall/i;

function heavyText(el: Element): boolean {
  const ps = Array.from(el.querySelectorAll('p'));
  if (ps.length < 4) return false;
  return ps.reduce((n, p) => n + ws(p.textContent).length, 0) > 600;
}

function classKey(el: Element): string {
  return `${el.getAttribute('class') ?? ''} ${el.getAttribute('id') ?? ''}`;
}

/** Text of the stand-in a dropped figure leaves; extractBody numbers it. */
export const FIGURE_MARK = '\u0001figure\u0001';

function removeJunk(root: Element): void {
  // A figure that shows something (image, chart, table) leaves a stand-in
  // paragraph where it stood, so the card can say "<<Figure N Omitted>>"
  // (the team guide); its caption goes with it.
  for (const fig of Array.from(root.querySelectorAll('figure'))) {
    if (!fig.isConnected || fig.parentElement?.closest('figure')) continue;
    if (!fig.querySelector('img, picture, svg, canvas, table, object, embed, video')) continue;
    const stand = root.ownerDocument.createElement('p');
    stand.setAttribute('data-cm-figure', '');
    stand.textContent = FIGURE_MARK;
    fig.replaceWith(stand);
  }
  for (const el of Array.from(root.querySelectorAll(`${JUNK_TAGS}, ${JUNK_ROLES}`))) {
    // An <header> inside the article holds title/byline, never body text; a
    // <figure> wraps images and captions. Both go.
    el.remove();
  }
  for (const el of Array.from(root.querySelectorAll('*'))) {
    if (!el.isConnected) continue;
    const tag = el.tagName.toLowerCase();
    if (tag === 'html' || tag === 'body' || tag === 'main' || tag === 'article') continue;
    const key = classKey(el);
    if (!key.trim()) continue;
    if (KEEP_CLASS.test(key)) continue;
    if (!JUNK_CLASS.test(key)) continue;
    // A wrapper whose class merely mentions a weak junk word
    // ("content has-sidebar", "page-header-layout") but holds the article
    // itself stays. Comments, related links, newsletters and cookie boxes
    // go however much text they hold.
    if (!STRONG_JUNK.test(key) && (el.querySelector('article, [itemprop="articleBody"]') || heavyText(el))) continue;
    el.remove();
  }
  // Footnote reference markers: <sup> holding a number / symbol, or a link to a #note.
  for (const el of Array.from(root.querySelectorAll('sup'))) {
    const t = ws(el.textContent);
    if (/^\[?(?:\d{1,3}|[*†‡§a-z])\]?$/.test(t)) el.remove();
  }
}

/** Text of a block with <br> as a space and inline spacing preserved. */
function blockText(el: Element): string {
  const parts: string[] = [];
  const walk = (n: Node): void => {
    if (n.nodeType === 3) {
      parts.push(n.nodeValue ?? '');
      return;
    }
    if (n.nodeType !== 1) return;
    const e = n as Element;
    if (e.tagName === 'BR') {
      parts.push(' ');
      return;
    }
    for (const c of Array.from(e.childNodes)) walk(c);
  };
  walk(el);
  return parts.join('');
}

const PARA_SELECTOR = 'p, blockquote, li, pre, h2, h3, h4, div';

function directTextLength(el: Element): number {
  let n = 0;
  for (const c of Array.from(el.childNodes)) {
    if (c.nodeType === 3) n += ws(c.nodeValue).length;
    else if (c.nodeType === 1 && /^(?:A|EM|STRONG|B|I|SPAN|U|SMALL|SUB|SUP|ABBR|CITE|Q|MARK|TIME)$/.test((c as Element).tagName)) n += ws(c.textContent).length;
  }
  return n;
}

function pickContainer(body: Element): Element {
  const strong = body.querySelector('[itemprop="articleBody"], .article-body, .article__body, .articleBody, .story-body, .post-content, .entry-content, .article-content, .post-body');
  if (strong && strong.querySelectorAll('p').length >= 2) return strong;
  const scores = new Map<Element, number>();
  for (const p of Array.from(body.querySelectorAll('p'))) {
    const len = ws(p.textContent).length;
    if (len < 25) continue;
    const score = 1 + Math.min(len / 100, 3) + (ws(p.textContent).match(/,/g)?.length ?? 0) * 0.1;
    const parent = p.parentElement;
    if (parent) scores.set(parent, (scores.get(parent) ?? 0) + score);
    const grand = parent?.parentElement;
    if (grand) scores.set(grand, (scores.get(grand) ?? 0) + score / 2);
  }
  let best: Element = body;
  let bestScore = 0;
  for (const [el, s] of scores) {
    if (s > bestScore) {
      best = el;
      bestScore = s;
    }
  }
  // Climb while the parent scores nearly as well: the article's text is
  // split across sibling sections (abstract + body sections).
  while (best.parentElement && best !== body) {
    const up = scores.get(best.parentElement) ?? 0;
    if (up < bestScore * 0.66) break;
    best = best.parentElement;
  }
  // Prefer <article> when it holds the best candidate (keeps siblings the
  // scoring split across wrappers).
  const article = best.closest('article');
  if (article && article.querySelectorAll('p').length <= best.querySelectorAll('p').length * 3) return article;
  return best;
}

function isBoilerplate(text: string): boolean {
  if (BOILERPLATE.some((re) => re.test(text))) return true;
  // Very short lines with no sentence ending are labels / kickers.
  const words = text.split(/\s+/).length;
  if (words < 4 && !/[.!?"”]$/.test(text)) return true;
  // Bylines: "By Ann Smith, Senior Fellow at …" (no sentence of their own).
  if (/^by\s+\p{Lu}/iu.test(text) && (words <= 12 || (words <= 30 && !/[.!?]$/.test(text)))) return true;
  // Date lines: "Published March 4, 2025", "Updated 3/4/24 at 5:00 pm ET".
  if (words <= 10) {
    let rest = text;
    for (const d of [...findDates(text)].sort((a, b) => b.from - a.from)) rest = rest.slice(0, d.from) + rest.slice(d.to);
    if (rest !== text && !rest.replace(DATE_LINE_FILLER, ' ').trim()) return true;
  }
  return false;
}

const DATE_LINE_FILLER = /\b(?:published|updated|posted|last|modified|on|at|am|pm|a\.m\.|p\.m\.|et|est|edt|pt|gmt|utc|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b|\d{1,2}:\d{2}|[|•·,:–—-]/gi;

/** The article's paragraphs, junk removed, text cleaned. */
export function extractBody(doc: Document): string[] {
  const body = doc.body;
  if (!body) return [];
  removeJunk(body);
  const container = pickContainer(body);
  const blocks: Element[] = [];
  for (const el of Array.from(container.querySelectorAll(PARA_SELECTOR))) {
    const tag = el.tagName;
    if (tag === 'DIV') {
      // A div counts only when it holds text directly (sites that use
      // <div> as paragraphs), never as a wrapper of other blocks.
      if (el.querySelector('p, div, li, blockquote')) continue;
      if (directTextLength(el) < 40) continue;
    }
    if (tag === 'LI' && el.closest('ul, ol')?.closest('nav')) continue;
    // Nested blocks: keep the innermost (a <p> inside a <blockquote>).
    if ((tag === 'BLOCKQUOTE' || tag === 'LI') && el.querySelector('p')) continue;
    if (/^H[2-4]$/.test(tag)) continue; // subheads are not quotable prose
    blocks.push(el);
  }
  if (blocks.length === 0 && ws(container.textContent)) blocks.push(container);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const el of blocks) {
    if (el.hasAttribute('data-cm-figure')) {
      out.push(FIGURE_MARK);
      continue;
    }
    const text = cleanParagraph(blockText(el));
    if (!text || isBoilerplate(text)) continue;
    if (seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return numberFigures(out);
}

/** Figure stand-ins → "<<Figure N Omitted>>", numbered in order. A figure
 *  before the first paragraph or after the last (a lead image, a trailing
 *  graphic) is not in the text and leaves no note. */
export function numberFigures(paras: readonly string[]): string[] {
  const first = paras.findIndex((p) => p !== FIGURE_MARK);
  if (first < 0) return [];
  let last = paras.length - 1;
  while (paras[last] === FIGURE_MARK) last--;
  let n = 0;
  return paras.slice(first, last + 1).map((p) => (p === FIGURE_MARK ? `<<Figure ${++n} Omitted>>` : p));
}

/** Parse HTML and read both metadata and body. `pageUrl` is the final
 *  fetched URL ('' for a clipboard paste). */
export function extractArticle(html: string, pageUrl: string, now: Date = new Date()): ExtractedArticle {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const meta = extractMeta(doc, pageUrl, now);
  const paragraphs = extractBody(doc);
  return { meta, paragraphs };
}

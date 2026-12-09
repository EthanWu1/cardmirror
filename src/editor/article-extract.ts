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

import { findDates, readDateToken, titleCaseName, authorLastNames } from './cite-parse.js';import { outletFromUrl } from './cite-fix.js';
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

const NAME_NOISE = /\b(?:staff writer|staff reporter|contributing writer|opinion contributor|guest contributor|guest author|correspondent|reporter|columnist|contributor|editor|opinion writer|special to [^,]+|for [A-Z][\w ]+? News)\b/gi;

/** Page text is untrusted and can be huge: an author / byline / meta value
 *  longer than this is not a name and is skipped; bio text is cut to
 *  `MAX_BIO` before any sentence scan. */
const MAX_AUTHOR_VALUE = 300;
const MAX_BIO = 1500;
const capBio = (s: string): string => (s.length > MAX_BIO ? s.slice(0, MAX_BIO) : s);

/** Drop email addresses (and "mailto:" links) token by token. */
function stripEmails(s: string): string {
  return s
    .split(/\s+/)
    .filter((tok) => !tok.includes('@') || /^@\w+$/.test(tok))
    .join(' ');
}

/** Words that start (or make) a role, never a name: "Senior Fellow at X". */
const ROLE_WORD =
  /^(?:professor|prof\.?|fellow|senior|director|editor|reporter|writer|correspondent|columnist|contributor|analyst|associate|assistant|lecturer|researcher|research|chair|chairman|chairwoman|president|dean|staff|economist|scientist|counsel|attorney|lawyer|partner|founder|co-founder|cofounder|ceo|cto|executive|chief|head|manager|adviser|advisor|officer|deputy|visiting|adjunct|distinguished|former|emeritus|emerita|student|candidate|journalist|author|host|producer|commentator|strategist|consultant|coordinator|member|vice|principal|secretary|ambassador|instructor|teacher|historian|physician|engineer|postdoctoral|doctoral|phd|graduate|undergraduate|retired|board|nonresident|non-resident|lead|program|policy|legal|general|national|international|political|managing|contributing|opinion|guest|science|technology|security|defense|foreign|white|washington|bureau)$/i;

/** Orgs posing as authors: "Editorial Board", "Staff", "Reuters". */
const ORG_WORDS =
  /\b(?:staff|editorial|editors|board|team|desk|news|newsroom|wire|agency|media|magazine|journal|institute|university|foundation|council|association|society|committee|department|ministry|inc|llc|ltd|corp|bureau|network|admin|administrator|anonymous|contributors|associated press|press release|webmaster|website|newsletter)\b/i;
const ORG_EXACT = /^(?:reuters|ap|afp|upi|bloomberg news|cnn|bbc|npr|pbs|the conversation|guest|admin|staff|editor|editors|unknown)$/i;

/** A phrase that reads as a role / qualification rather than a name. */
export function isRolePhrase(s: string): boolean {
  const t = ws(s).replace(/^(?:is\s+)?(?:an?|the|our|its)\s+/i, '');
  if (!t) return false;
  if (/^\p{Ll}/u.test(t)) return true;
  const firstWord = t.split(/\s+/)[0]!.replace(/[,.;:]+$/, '');
  if (ROLE_WORD.test(firstWord)) return true;
  // "Ann's colleague", "Writer at X": a lone role word anywhere with "at" / "of".
  return /\s(?:at|of|for|with|in)\s/i.test(t) && t.split(/\s+/).some((w) => ROLE_WORD.test(w.replace(/[,.;:]+$/, '')) && !/^(?:general|national|international|political|white|washington|science|technology|security|defense|foreign|program|policy|legal|board|lead|bureau)$/i.test(w));
}

/** Whether `name` is an outlet, a desk or a generic label, not a person.
 *  `outlets` are the page's own names (site name, publisher, host). */
export function isOrgName(name: string, outlets: readonly string[] = []): boolean {
  const n = foldKey(name);
  if (!n) return true;
  if (ORG_EXACT.test(ws(name))) return true;
  if (ORG_WORDS.test(name)) return true;
  for (const o of outlets) {
    const k = foldKey(o);
    if (!k) continue;
    if (n === k || n === k.replace(/^the /, '') || `the ${n}` === k) return true;
    // "lantern.example" host vs "Lantern".
    const host = k.replace(/^www\./, '').split('.')[0] ?? '';
    if (host.length > 3 && n.replace(/\s+/g, '') === host) return true;
  }
  return false;
}

function foldKey(s: string): string {
  return ws(s)
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[’']/g, "'")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}' .-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Same person? Last names equal and first initials agree ("J. Smith" =
 *  "John Smith"; "Ann Smith" ≠ "Bo Smith"). */
export function sameAuthor(a: string, b: string): boolean {
  const ka = foldKey(a);
  const kb = foldKey(b);
  if (!ka || !kb) return false;
  if (ka === kb) return true;
  const la = foldKey(authorLastNames(a)[0] ?? ka.split(' ').pop() ?? '');
  const lb = foldKey(authorLastNames(b)[0] ?? kb.split(' ').pop() ?? '');
  if (!la || la !== lb) return false;
  const fa = ka.split(' ')[0]!;
  const fb = kb.split(' ')[0]!;
  if (fa === la || fb === lb) return true; // one is a bare surname
  return fa[0] === fb[0];
}

/** The first sentence of a bio; "U.S.", "Ph.D." and initials do not end it. */
export function firstSentence(s: string): string {
  const t = ws(s.length > MAX_BIO ? s.slice(0, MAX_BIO) : s);
  const re = /([.!?])\s+(?=["“(]?\p{Lu})/gu;
  let m: RegExpExecArray | null;
  while ((m = re.exec(t))) {
    // The token before the mark, found by scanning back (never the whole prefix).
    let k = m.index;
    while (k > 0 && !/\s/.test(t[k - 1]!) && m.index - k < 40) k--;
    const lastTok = t.slice(k, m.index);
    if (m[1] === '.' && /^(?:\p{Lu}|[\p{L}.]*\.\p{L}+|Dr|Mr|Mrs|Ms|Mx|Jr|Sr|St|No|Inc|Co|Corp|Ltd|Gov|Sen|Rep|Prof|Mt|Ft|vs|e\.g|i\.e|etc|Univ|Dept|Assoc|Gen|Col|Lt|Capt|Adm|Sgt)$/u.test(lastTok)) continue;
    return t.slice(0, m.index + 1);
  }
  return t;
}

/** "Ann Smith Senior Fellow" (a byline whose role was glued on) → name +
 *  role. Two name words at least stay the name. */
function splitGluedRole(s: string): { name: string; qual: string } {
  const words = ws(s).split(/\s+/);
  for (let i = 2; i < words.length; i++) {
    if (ROLE_WORD.test(words[i]!.replace(/[,.;:]+$/, '')) && /^\p{Lu}/u.test(words[i]!)) {
      // "Ann Senior Smith" is a name: the role must run to the end or
      // carry "at" / "of" / a second role word.
      const rest = words.slice(i).join(' ');
      if (words.length - i >= 2 || isRolePhrase(rest)) return { name: words.slice(0, i).join(' '), qual: rest };
    }
  }
  return { name: ws(s), qual: '' };
}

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
  return cleanAuthorEntry(raw).name;
}

/** A byline entry tidied into the name and any role glued onto it. */
export function cleanAuthorEntry(raw: string): ArticleAuthor {
  if (raw.length > MAX_AUTHOR_VALUE) return { name: '', qual: '' };
  // Emails, handles and "(email)" / "Follow" links travel with bylines.
  let s = ws(stripEmails(raw))
    .replace(/\((?:email|e-mail|twitter|x|bio|website)\)/gi, ' ')
    .replace(/\s+(?:follow|email|e-mail)(?:\s+(?:on\s+)?(?:twitter|x|@\S+))?\s*$/i, '')
    .replace(/(^|\s)@\w+/g, ' ');
  s = ws(s)
    .replace(/^(?:written\s+|reported\s+|posted\s+)?by[:\s]+/i, '')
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
  const { name, qual } = splitGluedRole(s);
  return { name: ws(name).replace(/[\s,;:–—-]+$/, ''), qual: cleanQual(qual) };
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
  return splitAuthorEntries(raw).map((a) => a.name);
}

const nameOk = (n: string): boolean => looksLikePersonName(n) || (n.length > 1 && n.length <= 60 && !isUrlish(n) && /^\p{Lu}/u.test(n) && /\s/.test(n));

/**
 * A byline / author string → each author in order, with the role written
 * after a name kept as that author's qualification:
 *   "By Ann Smith, Bo Jones and Cy Lee"            → three, no quals
 *   "Ann Smith, Senior Fellow at X, and Bo Jones"   → Ann (Senior Fellow at X), Bo
 *   "Ann Smith, Professor of Law, Fenwick University" → Ann (Professor of Law, Fenwick University)
 *   "Smith, John"                                    → John Smith
 */
export function splitAuthorEntries(raw: string): ArticleAuthor[] {
  if (raw.length > MAX_AUTHOR_VALUE) return [];
  const s = ws(raw).replace(/^(?:written\s+|reported\s+)?by[:\s]+/i, '');
  if (!s) return [];
  // "Smith, John" (one comma, no spaces before it) is one flipped name.
  if (/^[^,\s]+,\s*[^,]+$/.test(s) && !/\s(?:and|&)\s/i.test(s) && s.split(/\s+/).length <= 4 && !isRolePhrase(s.split(',')[1]!)) {
    const one = cleanAuthorEntry(s);
    return one.name ? [one] : [];
  }
  const out: ArticleAuthor[] = [];
  let lastWasQual = false;
  for (const piece0 of s.split(/\s*[;,]\s*/)) {
    const piece = piece0.replace(/^(?:and|&)\s+/i, '').trim();
    if (!piece) continue;
    const prev = out[out.length - 1];
    // A role after a name is that name's qualification; an organisation
    // right after a role continues it ("Professor of Law, Fenwick University").
    if (prev && (isRolePhrase(piece) || (lastWasQual && isOrgName(piece)))) {
      prev.qual = prev.qual ? `${prev.qual}, ${cleanQual(piece)}` : cleanQual(piece);
      lastWasQual = true;
      continue;
    }
    lastWasQual = false;
    // "Ann Smith and Bo Jones" inside one comma piece.
    for (const part of piece.split(/\s+(?:and|&)\s+|\s*&\s*/i)) {
      const e = cleanAuthorEntry(part);
      if (!e.name || !nameOk(e.name)) continue;
      out.push(e);
      if (e.qual) lastWasQual = true;
    }
  }
  return out;
}

/** Add authors not already listed (same person by `sameAuthor`); a listed
 *  author gains a missing qual, and a fuller first name ("J." → "John"). */
function addAuthors(into: ArticleAuthor[], names: readonly string[], qual = ''): void {
  addEntries(into, names.map((n) => ({ name: n, qual })));
}

function addEntries(into: ArticleAuthor[], entries: readonly ArticleAuthor[]): void {
  for (const raw of entries) {
    const e = cleanAuthorEntry(raw.name);
    const name = e.name;
    const qual = ws(raw.qual) || e.qual;
    if (!name || isUrlish(name)) continue;
    const existing = into.find((a) => sameAuthor(a.name, name));
    if (existing) {
      if (!existing.qual && qual) existing.qual = qual;
      const [ef, nf] = [existing.name.split(' ')[0]!, name.split(' ')[0]!];
      if (/^\p{L}\.?$/u.test(ef) && nf.length > 2 && !/\.$/.test(nf)) existing.name = name;
      continue;
    }
    into.push({ name, qual });
  }
}

const INSTITUTION = /\b(?:universit\w*|universidad|université|universität|institut\w*|college|school|academy|center|centre|laborator\w*|hospital|foundation|council|corporation|inc|llc|ltd|agency|ministry|department of (?:state|defense|energy|the \w+)|bank|fund|commission|organi[sz]ation|association|society|museum|library)\b/i;

/**
 * A registry affiliation ("Department of Economics, Fenwick University,
 * Ashby, MA 02138, USA") made succinct: everything after the institution
 * (city, state, postcode, country, email) goes. Nothing is added.
 */
export function shortenAffiliation(aff0: string): string {
  const aff = capBio(aff0);
  const parts = ws(aff).replace(/\.$/, '').split(/\s*[,;]\s*/).filter(Boolean);
  if (parts.length <= 1) return ws(aff).replace(/\.$/, '');
  let inst = -1;
  parts.forEach((p, i) => {
    if (INSTITUTION.test(p) && !/\d|@/.test(p)) inst = i;
  });
  const kept = inst >= 0 ? parts.slice(0, inst + 1) : parts.filter((p) => !/\d|@/.test(p)).slice(0, 2);
  return kept.filter((p) => !/@/.test(p)).join(', ');
}

/** Fill each author's missing qual from another list of the same people. */
export function fillQuals(into: ArticleAuthor[], from: readonly ArticleAuthor[]): void {
  for (const a of into) {
    if (ws(a.qual)) continue;
    const hit = from.find((b) => ws(b.qual) && sameAuthor(a.name, b.name));
    if (hit) a.qual = ws(hit.qual);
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

/** A JSON-LD Person's qualification: "jobTitle at affiliation" (or
 *  worksFor), else the role sentence of its description. Never invented:
 *  '' when the page gives none. */
function ldPersonQual(o: Json, name: string, deref: (v: unknown) => unknown): string {
  const job = str(o['jobTitle']);
  const orgs: string[] = [];
  for (const k of ['affiliation', 'worksFor', 'memberOf']) {
    const v = o[k];
    for (const x of Array.isArray(v) ? v : v ? [v] : []) {
      const n = str(deref(x));
      if (n && !orgs.includes(n)) orgs.push(n);
    }
  }
  const aff = orgs[0] ?? '';
  let qual = '';
  if (job && aff) qual = job.toLowerCase().includes(aff.toLowerCase()) || /\s(?:at|of|with)\s/i.test(job) ? job : `${job} at ${aff}`;
  else qual = job || aff;
  if (!qual) {
    const desc = capBio(str(o['description']));
    const lead = firstSentence(desc);
    if (desc) qual = qualFromBio(desc, name) || (/^\p{Lu}/u.test(lead) && lead.length <= 200 && isRolePhrase(lead) ? lead : '');
  }
  return cleanQual(qual);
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
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v ? [v] : []);
  // Every author: "author", then "creator" / "contributor" when author is absent.
  const rawAuthors = list(art['author']).length > 0 ? list(art['author']) : list(art['creator']);
  for (const a0 of rawAuthors.flatMap((x) => list(deref(x)))) {
    const a = deref(a0);
    if (typeof a === 'string') {
      addEntries(authors, splitAuthorEntries(a));
      continue;
    }
    if (!a || typeof a !== 'object') continue;
    const o = a as Json;
    // Organisation authors are publishers, not people.
    if (typesOf(o).some((t) => /Organization|Corporation|NGO|Organisation|WebSite|Brand/.test(t))) continue;
    const given = str(o['givenName']);
    const family = str(o['familyName']);
    const name = str(o['name']) || [given, family].filter(Boolean).join(' ');
    if (!name) continue;
    const qual = ldPersonQual(o, name, deref);
    const split = splitAuthorEntries(name);
    if (split.length > 1) addEntries(authors, split);
    else addEntries(authors, [{ name, qual: qual || split[0]?.qual || '' }]);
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

/** Byline candidates the browser extension read off the page and sent as
 *  `<meta name="cm:byline">` (it has no body to search). */
const EXT_BYLINE = 'cm:byline';
/** Author bio text the extension found ("X is a senior fellow at Y."). */
const EXT_BIO = 'cm:bio';

function bylineAuthors(doc: Document): ArticleAuthor[] {
  const sent = metaContent(doc, EXT_BYLINE);
  for (const text of sent) {
    const parsed = parseBylineText(text);
    if (parsed.entries.length > 0) return parsed.entries;
  }
  for (const sel of BYLINE_SELECTORS) {
    let els: Element[];
    try {
      els = Array.from(doc.querySelectorAll(sel));
    } catch {
      continue;
    }
    const found: ArticleAuthor[] = [];
    for (const el of els) {
      if (el.closest('footer, nav, .comments, #comments, [class*="related"], [class*="comment"]')) continue;
      const text = ws(el.textContent);
      if (!text || text.length > 200) continue;
      addEntries(found, parseBylineText(text).entries);
    }
    if (found.length > 0) return found;
  }
  // A bare text line "By Ann Smith and Bo Jones" anywhere near the top.
  for (const el of Array.from(doc.querySelectorAll('p, div, span, address')).slice(0, 400)) {
    if (el.children.length > 3) continue;
    const text = ws(el.textContent);
    if (!/^by\s+\p{Lu}/iu.test(text) || text.length > 200) continue;
    const parsed = parseBylineText(text);
    if (parsed.entries.length > 0) return parsed.entries;
  }
  return [];
}

/** "By Ann Smith, Professor of Law at Yale" → names + qual; "By A and B | May 3" → names.
 *  `entries` holds each author with the role written after their name. */
export function parseBylineText(text: string): { names: string[]; qual: string; entries: ArticleAuthor[] } {
  if (text.length > MAX_AUTHOR_VALUE) return { names: [], qual: '', entries: [] };
  let s = ws(text).replace(/^(?:written\s+|reported\s+)?by[:\s]+/i, '');
  s = s.replace(/\s*(?:[|•·]|\s[–—]\s).*$/, '');
  // Drop a trailing date ("…, March 3, 2024" / "… Updated 3/4/24").
  const d = findDates(s).find((h) => h.year !== null);
  if (d) s = s.slice(0, d.from).replace(/[\s,;–—-]*(?:published|updated|posted|on)?[\s,;–—-]*$/i, '');
  const entries = splitAuthorEntries(s).filter((e) => looksLikePersonName(e.name));
  const qual = entries.length === 1 ? entries[0]!.qual : '';
  return { names: entries.map((e) => e.name), qual, entries };
}

function cleanQual(s: string): string {
  const q = ws(s).replace(/^(?:is\s+)?(?:an?|the)\s+/i, '').replace(/[.;,\s]+$/, '');
  return q ? q.charAt(0).toUpperCase() + q.slice(1) : '';
}

/** A role, strictly: one of its first four words is a role word
 *  ("a nonresident senior fellow at", "an economics professor"). */
function readsAsRole(s: string): boolean {
  const words = ws(s).replace(/^(?:an?|the|our|its)\s+/i, '').split(/\s+/).slice(0, 4);
  return words.some((w) => ROLE_WORD.test(w.replace(/[,.;:]+$/, '')) && !/^(?:general|national|international|political|white|washington|science|technology|security|defense|foreign|program|policy|legal|board|lead|bureau|graduate)$/i.test(w.replace(/[,.;:]+$/, '')))
    || /^(?:an?\s+)?(?:member|author|co-?author|expert|specialist|scholar|alumn\w*|graduate)\b/i.test(ws(s).replace(/^(?:an?|the)\s+/i, ''));
}

const BIO_SELECTORS = [
  '[class*="author-bio"]', '[class*="authorBio"]', '[class*="about-author"]', '[class*="about-the-author"]',
  '[class*="author-info"]', '[class*="contributor-bio"]', '[class*="bio"]', '[class*="tagline"]', '[class*="contributor"]',
  '[itemprop="author"] [itemprop="description"]', '[itemprop="author"] [itemprop="jobTitle"]',
];

const escRe = (x: string): string => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * An author's qualification from bio text, as the page words it:
 *   "Ann Smith is a senior fellow at Brookings. She …" → "Senior fellow at Brookings"
 *   "Ann Smith, a professor of economics at Fenwick, said …" → "Professor of economics at Fenwick"
 * `fullName`: only the whole name counts (text from the article body,
 * where the last name alone could be anyone's).
 */
export function qualFromBio(bio: string, name: string, fullName = false): string {
  const text = ws(capBio(bio));
  if (!text || !ws(name) || name.length > MAX_AUTHOR_VALUE) return '';
  const last = authorLastNames(name)[0] ?? name;
  const who = fullName || last === name ? escRe(name) : `${escRe(name)}|${escRe(last)}`;
  const at = new RegExp(`(?:^|[^\\p{L}])(?:${who})\\s*(?:,[^,]{0,40},)?\\s+(?:is|serves as|works as|currently serves as)\\s+`, 'iu').exec(text);
  if (at) {
    const q = firstSentence(text.slice(at.index + at[0].length)).replace(/[.;]$/, '').split(/;\s/)[0]!;
    if (readsAsRole(q)) return cleanQual(q).slice(0, 240);
  }
  // Appositive: "Ann Smith, a professor of economics at Fenwick, …".
  const app = new RegExp(`(?:^|[^\\p{L}])(?:${who}),\\s+((?:an?|the)\\s+[^,;]{3,160}?)(?:,|;|\\.(?:\\s|$)|$)`, 'iu').exec(text);
  if (app && readsAsRole(app[1]!)) return cleanQual(app[1]!);
  return '';
}

/** Quals from bio boxes, the extension's bio text, and bio lines at the
 *  end of the article ("Ann Smith is a senior fellow at …"). */
function bioQuals(doc: Document, authors: ArticleAuthor[]): void {
  const need = (): boolean => authors.some((a) => !a.qual);
  const tryText = (text: string, fullName: boolean): void => {
    for (const a of authors) {
      if (a.qual) continue;
      const q = qualFromBio(text, a.name, fullName);
      if (q) a.qual = q;
    }
  };
  for (const text of metaContent(doc, EXT_BIO)) tryText(text, false);
  for (const sel of BIO_SELECTORS) {
    if (!need()) return;
    let els: Element[];
    try {
      els = Array.from(doc.querySelectorAll(sel));
    } catch {
      continue;
    }
    for (const el of els) {
      const text = ws(el.textContent);
      if (!text || text.length > 1500) continue;
      if (el.matches('[itemprop="jobTitle"]')) {
        if (authors.length === 1 && !authors[0]!.qual) authors[0]!.qual = cleanQual(text);
        continue;
      }
      tryText(text, false);
    }
  }
  if (!need() || !doc.body) return;
  // The article's last paragraphs: many sites end with an italic bio line.
  const paras = Array.from(doc.body.querySelectorAll('p, em, i')).filter((p) => !p.closest('nav, header, [class*="comment"], [class*="related"]'));
  for (const p of paras.slice(-15)) {
    const text = ws(p.textContent);
    if (text && text.length <= 800) tryText(text, true);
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

/**
 * Every author the page names, in its order. Each source gives a list:
 * citation_author (with citation_author_institution paired by position),
 * JSON-LD, Dublin Core, author / article:author / parsely meta, the
 * byline. The strongest list with anyone in it leads; a weaker list that
 * holds all of those people and more (JSON-LD naming three where the
 * meta tag names one) replaces it. Quals are then pooled across the lists
 * by person.
 */
function readAuthors(doc: Document, ld: LdArticle | null, outlets: readonly string[]): ArticleAuthor[] {
  const people = (entries: readonly ArticleAuthor[]): ArticleAuthor[] => {
    const out: ArticleAuthor[] = [];
    addEntries(out, entries.filter((e) => !isOrgName(cleanAuthorEntry(e.name).name, outlets)));
    return out;
  };
  const citation: ArticleAuthor[] = [];
  let lastCitation: ArticleAuthor | null = null;
  for (const m of Array.from(doc.querySelectorAll('meta'))) {
    const key = (m.getAttribute('name') ?? m.getAttribute('property') ?? '').toLowerCase();
    const raw = m.getAttribute('content') ?? '';
    if (raw.length > MAX_AUTHOR_VALUE) continue;
    const v = ws(raw);
    if (!v) continue;
    if (key === 'citation_author' || key === 'dc.contributor.author') {
      const before = citation.length;
      addEntries(citation, [{ name: v, qual: '' }]);
      lastCitation = citation.length > before ? citation[citation.length - 1]! : citation.find((a) => sameAuthor(a.name, cleanName(v))) ?? null;
    } else if (key === 'citation_authors') {
      addEntries(citation, v.split(/\s*;\s*/).map((name) => ({ name, qual: '' })));
      lastCitation = null;
    } else if ((key === 'citation_author_institution' || key === 'citation_author_affiliation') && lastCitation && !lastCitation.qual) {
      lastCitation.qual = v;
    }
  }
  const lists: ArticleAuthor[][] = [
    people(citation),
    people(ld?.authors ?? []),
    people(metaContent(doc, 'dc.creator', 'dcterms.creator').flatMap(splitAuthorEntries)),
    people(
      metaContent(doc, 'author', 'article:author', 'parsely-author', 'sailthru.author', 'byl', 'twitter:creator:name', 'twitter:data1')
        .filter((v) => !isUrlish(v))
        .flatMap(splitAuthorEntries)
        .filter((e) => looksLikePersonName(e.name)),
    ),
    people(bylineAuthors(doc)),
  ];
  let best = lists.find((l) => l.length > 0) ?? [];
  for (const l of lists) {
    if (l.length > best.length && best.every((a) => l.some((b) => sameAuthor(a.name, b.name)))) best = l;
  }
  const out = best.map((a) => ({ ...a }));
  for (const l of lists) {
    fillQuals(out, l);
    // A fuller name for the same person ("J. Smith" → "John Smith").
    addEntries(out, l.filter((b) => out.some((a) => sameAuthor(a.name, b.name))));
  }
  return out;
}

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

  // Authors: every source read, outlets posing as authors dropped.
  const outlets = [
    ...metaContent(doc, 'og:site_name', 'application-name', 'citation_publisher', 'dc.publisher', 'dcterms.publisher', 'citation_journal_title'),
    ld?.publication ?? '',
    hostOf(url || pageUrl),
    (url || pageUrl) ? outletFromUrl(url || pageUrl) ?? '' : '',
  ].filter(Boolean);
  const authors = readAuthors(doc, ld, outlets);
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

/**
 * Research panel: news and magazine articles for the query, shown in the
 * same list as the papers ("Papers & articles").
 *
 * Main sources: magazines' own public WordPress search
 * (/wp-json/wp/v2/posts?search=), like the think tanks in policy-sources.ts.
 * Each was checked: the API answers without a key, robots.txt does not
 * block it, the site's terms do not forbid automated access, and its links
 * go straight to the publisher's page.
 *
 *   Carbon Brief         www.carbonbrief.org    (climate; robots.txt asks 10 s between requests)
 *   Grist                grist.org              (climate, politics)
 *   Reason               reason.com             (politics, economics, law)
 *   EconoFact            econofact.org          (economics)
 *
 * Left out after checking: Bulletin of the Atomic Scientists, War on the
 * Rocks and Defense News (their terms forbid automated access); Lawfare,
 * CSIS and Just Security (behind a bot check); Foreign Policy, The
 * Diplomat, Breaking Defense and The National Interest (API refuses);
 * The Conversation and Vox (no such API); The Intercept (terms unclear);
 * The Hill and Stimson (terms could not be read); Inside Climate News
 * (its search answers, but its article pages refuse the app's fetch, so
 * Cut a card could not read them). Bing and Google News
 * feeds are limited to personal feed readers by their own notices.
 *
 * Quiet extra: GDELT DOC 2.0 (api.gdeltproject.org, artlist; free, no key;
 * one request per 5 seconds, often busy). It lists url, title, the date it
 * saw the article, domain, language and country; no author, no snippet.
 *
 * Every source is asked in parallel with an 8-second budget and its own
 * pace; a busy, slow or failed one is left out without a word. Network goes
 * through the injected `Fetcher` (the desktop's vetted main-process fetch,
 * card-resolve.ts); an answer is used only from the host it was asked of.
 * Nothing about the user is sent: the query words only.
 */

import type { ArticleDate } from '../article-extract.js';
import { parseLooseDate } from '../article-extract.js';
import type { Fetcher, FetchResult } from '../card-resolve.js';
import { Cancelled, dateFloor, httpUrl, normalizeTitle, plainTitle, type SearchFilters, type SearchHandle } from './research-api.js';

export const NEWS_HOST = 'api.gdeltproject.org';
export const NEWS_TIMEOUT_MS = 8000;
/** GDELT asks for at most one request every 5 seconds. */
export const NEWS_GAP_MS = 5000;
/** How long a source is left alone after it said it was busy (429 / 503). */
export const NEWS_REST_MS = 60_000;
/** Articles asked of GDELT per search (it allows up to 250). */
export const NEWS_ROWS = 30;
/** Articles asked of each magazine per search. */
export const MAGAZINE_ROWS = 10;
/** Articles kept after merging and ranking. */
export const NEWS_MAX = 40;

export type MagazineSource = 'carbonbrief' | 'grist' | 'reason' | 'econofact';
export type NewsSource = MagazineSource | 'gdelt';

export interface Magazine {
  base: string;
  name: string;
  /** Least time between two requests (robots.txt crawl-delay, else a polite pace). */
  gapMs: number;
  /** The site's terms of use (checked; nothing in them forbids this); '' when it has none. */
  terms: string;
}

export const MAGAZINES: Record<MagazineSource, Magazine> = {
  // No website terms page was found (only membership terms, which say nothing on this).
  carbonbrief: { base: 'https://www.carbonbrief.org', name: 'Carbon Brief', gapMs: 10_000, terms: '' },
  grist: { base: 'https://grist.org', name: 'Grist', gapMs: 3000, terms: 'https://grist.org/terms/' },
  reason: { base: 'https://reason.com', name: 'Reason', gapMs: 3000, terms: 'https://reason.com/terms-of-use/' },
  econofact: { base: 'https://econofact.org', name: 'EconoFact', gapMs: 3000, terms: 'https://www.tufts.edu/about/privacy' },
};
export const MAGAZINE_SOURCES = Object.keys(MAGAZINES) as MagazineSource[];
/** GDELT's answers count for a little less than a magazine's own search. */
const GDELT_WEIGHT = 0.85;

export interface NewsArticle {
  title: string;
  url: string;
  /** "The Guardian", or the bare domain when the outlet is not one we name. */
  outlet: string;
  domain: string;
  /** '' when unknown (GDELT gives none; Card from URL reads it from the page). */
  author: string;
  date: ArticleDate | null;
  /** When GDELT saw it (its publication date, near enough). */
  seen: Date | null;
  /** '' when unknown (GDELT gives none; a magazine gives its excerpt). */
  snippet: string;
  language: string;
  country: string;
  /** Other outlets that ran the same story (merged into this one). */
  alsoIn: string[];
  /** Where it came from, and how high its source ranked it (1 = first, toward 0 = last). */
  source: NewsSource;
  rel: number;
}

export interface RankedArticle {
  article: NewsArticle;
  score: number;
  /** Matches every query word in the title, near the top of its source's list, and recent. */
  strong: boolean;
  /** "Article · The Guardian" */
  label: string;
  /** "12 Oct 2026 · also in 2 other outlets" */
  why: string;
}

export type NewsOutcome =
  | { ok: true; articles: RankedArticle[] }
  /** skipped: not asked (the filters rule out news, or no usable words). */
  | { ok: false; reason: 'busy' | 'failed' | 'skipped' };

// ---------------------------------------------------------------- query

const STOP = new Set(
  'the and for with from that this what when where which who why how are was were does did not but its into about over than then them they their there these those has have had can will would should could may might also more most much many some such very just only even our out new'.split(' '),
);

/** The words and quoted phrases GDELT will take; GDELT refuses very short or very common keywords. */
export function newsTerms(q: string): string[] {
  const out: string[] = [];
  const rest = q.replace(/"([^"]+)"/g, (_m, p: string) => {
    const words = p.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'-]*/gu) ?? [];
    if (words.length >= 2) {
      out.push(`"${words.join(' ')}"`);
      return ' ';
    }
    // One quoted word: checked like any other word below.
    return ` ${words[0] ?? ''} `;
  });
  for (const w of rest.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'-]*/gu) ?? []) {
    const word = w.replace(/^['-]+|['-]+$/g, '');
    if (word.length < 3 || STOP.has(word) || out.includes(word)) continue;
    out.push(word);
  }
  return out.slice(0, 8);
}

/** The artlist request for `q`, English sources, GDELT's blend of relevance and recency; null when no word is usable. */
export function gdeltUrl(q: string): string | null {
  const terms = newsTerms(q);
  if (terms.length === 0) return null;
  const p = new URLSearchParams({
    query: `${terms.join(' ')} sourcelang:english`,
    mode: 'artlist',
    maxrecords: String(NEWS_ROWS),
    sort: 'hybridrel',
  });
  p.set('format', 'json');
  return `https://${NEWS_HOST}/api/v2/doc/doc?${p.toString()}`;
}

/** A magazine's own WordPress search, best match first; null when no word is usable.
 *  WordPress wants every word, so at most five are sent (phrases as plain words). */
export function magazineUrl(source: MagazineSource, q: string, f: SearchFilters, now: Date): string | null {
  const words = newsTerms(q)
    .flatMap((t) => (t.startsWith('"') ? t.slice(1, -1).split(' ') : [t]))
    .slice(0, 5);
  if (words.length === 0) return null;
  const p = new URLSearchParams({ search: words.join(' '), orderby: 'relevance', per_page: String(MAGAZINE_ROWS), _fields: 'date,link,title,excerpt' });
  const floor = dateFloor(f.date, now);
  if (floor) p.set('after', floor.toISOString().slice(0, 19));
  return `${MAGAZINES[source].base}/wp-json/wp/v2/posts?${p.toString()}`;
}

// ---------------------------------------------------------------- parse

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown, max = 400): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');

const OUTLETS: Record<string, string> = {
  'nytimes.com': 'The New York Times',
  'washingtonpost.com': 'The Washington Post',
  'wsj.com': 'The Wall Street Journal',
  'theguardian.com': 'The Guardian',
  'bbc.com': 'BBC',
  'bbc.co.uk': 'BBC',
  'reuters.com': 'Reuters',
  'apnews.com': 'AP News',
  'npr.org': 'NPR',
  'cnn.com': 'CNN',
  'foxnews.com': 'Fox News',
  'nbcnews.com': 'NBC News',
  'cbsnews.com': 'CBS News',
  'abcnews.go.com': 'ABC News',
  'cnbc.com': 'CNBC',
  'politico.com': 'Politico',
  'axios.com': 'Axios',
  'thehill.com': 'The Hill',
  'bloomberg.com': 'Bloomberg',
  'economist.com': 'The Economist',
  'ft.com': 'Financial Times',
  'theatlantic.com': 'The Atlantic',
  'newyorker.com': 'The New Yorker',
  'wired.com': 'Wired',
  'vox.com': 'Vox',
  'time.com': 'Time',
  'newsweek.com': 'Newsweek',
  'latimes.com': 'Los Angeles Times',
  'usatoday.com': 'USA Today',
  'aljazeera.com': 'Al Jazeera',
  'foreignaffairs.com': 'Foreign Affairs',
  'foreignpolicy.com': 'Foreign Policy',
  'nationalinterest.org': 'The National Interest',
  'scientificamerican.com': 'Scientific American',
  'thebulletin.org': 'Bulletin of the Atomic Scientists',
  'defensenews.com': 'Defense News',
  'brookings.edu': 'Brookings',
  'forbes.com': 'Forbes',
  'businessinsider.com': 'Business Insider',
  'theconversation.com': 'The Conversation',
  'independent.co.uk': 'The Independent',
  'telegraph.co.uk': 'The Telegraph',
  'thetimes.co.uk': 'The Times',
  'japantimes.co.jp': 'The Japan Times',
  'scmp.com': 'South China Morning Post',
  'theverge.com': 'The Verge',
  'arstechnica.com': 'Ars Technica',
  'slate.com': 'Slate',
  'salon.com': 'Salon',
  'motherjones.com': 'Mother Jones',
  'reason.com': 'Reason',
  'nationalreview.com': 'National Review',
  'thenation.com': 'The Nation',
  'newrepublic.com': 'The New Republic',
  'propublica.org': 'ProPublica',
  'csmonitor.com': 'The Christian Science Monitor',
  'theglobeandmail.com': 'The Globe and Mail',
  'abc.net.au': 'ABC (Australia)',
  'smh.com.au': 'The Sydney Morning Herald',
  'hindustantimes.com': 'Hindustan Times',
  'thehindu.com': 'The Hindu',
  'dw.com': 'DW',
  'france24.com': 'France 24',
  'euronews.com': 'Euronews',
};

/** Outlets that usually ask for a subscription (left out under "Free full text only"). */
const PAYWALLED = new Set([
  'nytimes.com',
  'washingtonpost.com',
  'wsj.com',
  'bloomberg.com',
  'economist.com',
  'ft.com',
  'theatlantic.com',
  'newyorker.com',
  'foreignaffairs.com',
  'foreignpolicy.com',
  'thetimes.co.uk',
  'telegraph.co.uk',
  'latimes.com',
  'barrons.com',
  'bostonglobe.com',
  'hbr.org',
  'businessinsider.com',
  'wired.com',
  'scmp.com',
  'theglobeandmail.com',
  'japantimes.co.jp',
]);

const bareDomain = (d: string): string => d.toLowerCase().replace(/^www\d?\./, '').replace(/^amp\./, '');

/** The domain's own entry, or that of the domain it sits under ("edition.cnn.com" → cnn.com). */
function lookupDomain<T>(table: Record<string, T> | Set<string>, domain: string): string | null {
  const parts = bareDomain(domain).split('.');
  for (let i = 0; i < parts.length - 1; i++) {
    const d = parts.slice(i).join('.');
    if (table instanceof Set ? table.has(d) : d in table) return d;
  }
  return null;
}

export function outletName(domain: string): string {
  const d = lookupDomain(OUTLETS, domain);
  return d ? OUTLETS[d]! : bareDomain(domain);
}

export const isPaywalledOutlet = (domain: string): boolean => lookupDomain(PAYWALLED, domain) !== null;

/** GDELT spaces out punctuation ("laws , rejecting") and appends the site's name ("… - Trak . in - Indian Business"). */
export function cleanNewsTitle(raw: string, domain: string): string {
  let t = raw
    .replace(/\s+([,.;:!?%)])/g, '$1')
    .replace(/([(])\s+/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  const label = (bareDomain(domain).split('.')[0] ?? '').replace(/[^a-z0-9]/g, '');
  const parts = t.split(/\s[-|–—]\s/);
  if (label.length >= 3 && parts.length > 1) {
    for (let k = 1; k < parts.length; k++) {
      const seg = parts[k]!.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (seg && (seg.includes(label) || label.includes(seg))) {
        t = parts.slice(0, k).join(' - ');
        break;
      }
    }
  }
  return t;
}

/** "20261020T211500Z" → Date (UTC), or null. */
export function parseSeenDate(s: string): Date | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(s);
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!));
  return Number.isNaN(d.getTime()) ? null : d;
}

/** GDELT's artlist answer; null when it is not one (GDELT's errors are plain-text notes). */
export function parseGdelt(text: string): NewsArticle[] | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObj(data)) return null;
  // A search with no match answers {} (no "articles" key).
  const list = Array.isArray(data['articles']) ? data['articles'] : [];
  const out: NewsArticle[] = [];
  for (const a of list.slice(0, 250)) {
    if (!isObj(a)) continue;
    const url = httpUrl(a['url']);
    if (!url) continue;
    let host = '';
    try {
      host = new URL(url).hostname;
    } catch {
      continue;
    }
    const domain = bareDomain(str(a['domain'], 200) || host);
    const title = cleanNewsTitle(str(a['title']), domain);
    if (title.length < 8) continue;
    const seen = parseSeenDate(str(a['seendate'], 20));
    out.push({
      title,
      url,
      outlet: outletName(domain),
      domain,
      author: '',
      date: seen ? { year: seen.getUTCFullYear(), month: seen.getUTCMonth() + 1, day: seen.getUTCDate() } : null,
      seen,
      snippet: '',
      language: str(a['language'], 40),
      country: str(a['sourcecountry'], 80),
      alsoIn: [],
      source: 'gdelt',
      rel: 0,
    });
  }
  return withRel(out);
}

/** Each article's place in its source's list, as 1 (first) down toward 0. */
function withRel(list: NewsArticle[]): NewsArticle[] {
  list.forEach((a, i) => (a.rel = 1 - i / Math.max(1, list.length)));
  return list;
}

/** "Dec 9, 2026" style text from WordPress's local "2026-12-09T10:22:00". */
function wpDate(s: string): { date: ArticleDate | null; seen: Date | null } {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/.exec(s);
  if (!m) return { date: parseLooseDate(s), seen: null };
  const seen = new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!));
  if (Number.isNaN(seen.getTime())) return { date: null, seen: null };
  return { date: { year: +m[1]!, month: +m[2]!, day: +m[3]! }, seen };
}

/** An excerpt with tags, as one short plain paragraph. */
function plainExcerpt(s: unknown, max = 320): string {
  if (typeof s !== 'string') return '';
  const t = plainTitle(s.slice(0, 20_000).replace(/<\/p>\s*<p[^>]*>/gi, ' '))
    .replace(/\s*\[(?:&hellip;|…|\.\.\.)\]\s*$/, '…')
    .replace(/\s*(?:Continue reading|Read more)\b.*$/i, '');
  return t.length > max ? `${t.slice(0, max).replace(/\s+\S*$/, '')}…` : t;
}

/** A magazine's WordPress answer; null when it is not one. Only the site's own pages are kept. */
export function parseMagazine(source: MagazineSource, text: string): NewsArticle[] | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(data)) return null;
  const site = MAGAZINES[source];
  const siteHost = bareDomain(new URL(site.base).hostname);
  const out: NewsArticle[] = [];
  for (const p of data.slice(0, 50)) {
    if (!isObj(p)) continue;
    const url = httpUrl(p['link']);
    if (!url) continue;
    let host = '';
    try {
      host = bareDomain(new URL(url).hostname);
    } catch {
      continue;
    }
    if (host !== siteHost) continue;
    const title = plainTitle(isObj(p['title']) ? p['title']['rendered'] : p['title']);
    if (title.length < 8) continue;
    const { date, seen } = wpDate(str(p['date'], 30));
    out.push({
      title,
      url,
      outlet: site.name,
      domain: siteHost,
      author: '',
      date,
      seen,
      snippet: plainExcerpt(isObj(p['excerpt']) ? p['excerpt']['rendered'] : ''),
      language: 'English',
      country: '',
      alsoIn: [],
      source,
      rel: 0,
    });
  }
  return withRel(out);
}

// ---------------------------------------------------------------- rank

/** The same page under small differences (scheme, www, amp, tracking, trailing slash). */
export function canonicalUrl(u: string): string {
  try {
    const x = new URL(u);
    const path = x.pathname.replace(/\/amp\/?$/i, '/').replace(/\/+$/, '');
    return `${bareDomain(x.hostname)}${path}`.toLowerCase();
  } catch {
    return u.toLowerCase();
  }
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dateText = (d: ArticleDate | null): string => (d ? [d.day, d.month ? MONTHS[d.month - 1] : null, d.year].filter((x) => x !== null).join(' ') : '');

/**
 * Merge copies of one story (same page, or the same headline at several
 * outlets; the first one given is kept, so magazines go before GDELT),
 * drop what the filters rule out, and rank: English first, then the place
 * its source gave it (relevance; GDELT's counts a little less), the query
 * words in the headline, and how recent it is.
 */
export function rankArticles(list: readonly NewsArticle[], q: string, f: SearchFilters, now: Date): RankedArticle[] {
  const floor = dateFloor(f.date, now);
  const terms = newsTerms(q).flatMap((t) => (t.startsWith('"') ? t.slice(1, -1).split(' ') : [t]));
  const byUrl = new Map<string, number>();
  const byTitle = new Map<string, number>();
  const kept: { a: NewsArticle }[] = [];
  list.forEach((a0) => {
    if (f.freeOnly && isPaywalledOutlet(a0.domain)) return;
    if (floor && a0.seen && a0.seen.getTime() < floor.getTime()) return;
    const u = canonicalUrl(a0.url);
    const t = normalizeTitle(a0.title);
    const at = byUrl.get(u) ?? byTitle.get(t);
    if (at !== undefined) {
      const first = kept[at]!.a;
      if (first.outlet !== a0.outlet && !first.alsoIn.includes(a0.outlet)) first.alsoIn.push(a0.outlet);
      return;
    }
    const a = { ...a0, alsoIn: [...a0.alsoIn] };
    byUrl.set(u, kept.length);
    if (t) byTitle.set(t, kept.length);
    kept.push({ a });
  });
  const ranked = kept.map(({ a }) => {
    const rel = a.rel * (a.source === 'gdelt' ? GDELT_WEIGHT : 1);
    const title = ` ${normalizeTitle(a.title)} `;
    const hits = terms.filter((t) => title.includes(` ${normalizeTitle(t)}`)).length;
    const match = terms.length ? hits / terms.length : 0;
    const days = a.seen ? Math.max(0, (now.getTime() - a.seen.getTime()) / 86_400_000) : 90;
    const recent = Math.exp(-days / 45);
    const score = 0.45 * rel + 0.35 * match + 0.2 * recent;
    const english = !a.language || /^english$/i.test(a.language);
    const strong = english && match >= 0.999 && a.rel >= 0.8 && days <= 30;
    const also = a.alsoIn.length ? `also in ${a.alsoIn.length === 1 ? a.alsoIn[0] : `${a.alsoIn.length} other outlets`}` : '';
    const why = [dateText(a.date), english ? '' : a.language, also].filter(Boolean).join(' · ');
    return { article: a, score, strong, english, label: `Article · ${a.outlet}`, why };
  });
  ranked.sort((x, y) => Number(y.english) - Number(x.english) || y.score - x.score);
  return ranked.slice(0, NEWS_MAX).map(({ english: _e, ...r }) => r);
}

// ---------------------------------------------------------------- mix with papers

export type MixedRow<P, A> = { kind: 'paper'; item: P } | { kind: 'article'; item: A };

/**
 * Papers and articles in one list. Articles take every third row (the
 * second row when the top article is strong), so news never takes more
 * than about a third of the page while there are papers; with fewer
 * papers than that, articles fill the rest.
 */
export function mixResults<P, A extends { strong: boolean }>(papers: readonly P[], articles: readonly A[], limit = 60): MixedRow<P, A>[] {
  const out: MixedRow<P, A>[] = [];
  let p = 0;
  let a = 0;
  const cap = Math.max(Math.floor(limit / 3), limit - papers.length);
  // Article rows: 3rd, 6th, 9th…; or 2nd, 5th, 8th… when the top article is strong.
  const offset = articles[0]?.strong ? 1 : 2;
  while (out.length < limit && (p < papers.length || (a < articles.length && a < cap))) {
    const i = out.length;
    const slot = i % 3 === offset;
    const takeArticle = a < articles.length && a < cap && (slot || p >= papers.length);
    if (takeArticle) out.push({ kind: 'article', item: articles[a++]! });
    else if (p < papers.length) out.push({ kind: 'paper', item: papers[p++]! });
    else break;
  }
  return out;
}

// ---------------------------------------------------------------- request

interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}
const realClock: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

/** One request every `gapMs` per window for one source, and a rest after a busy answer. */
export class NewsGate {
  private next = 0;
  private restUntil = 0;
  constructor(
    private readonly clock: Clock = realClock,
    private readonly gapMs = NEWS_GAP_MS,
  ) {}
  rest(ms = NEWS_REST_MS): void {
    this.restUntil = this.clock.now() + ms;
  }
  resting(): boolean {
    return this.clock.now() < this.restUntil;
  }
  async turn(cancelled: () => boolean): Promise<boolean> {
    for (;;) {
      if (cancelled()) return false;
      const t = this.clock.now();
      if (t >= this.next) {
        this.next = t + this.gapMs;
        return true;
      }
      await this.clock.sleep(this.next - t);
    }
  }
}

export const NEWS_SOURCES: readonly NewsSource[] = [...MAGAZINE_SOURCES, 'gdelt'];

const newGates = (): Record<NewsSource, NewsGate> =>
  Object.fromEntries(NEWS_SOURCES.map((s) => [s, new NewsGate(realClock, s === 'gdelt' ? NEWS_GAP_MS : MAGAZINES[s].gapMs)])) as Record<NewsSource, NewsGate>;
let sharedGates = newGates();
/** This window's answers by request address, newest last. */
const cache = new Map<string, NewsArticle[]>();
const CACHE_MAX = 60;

export function __resetNewsForTests(): void {
  cache.clear();
  sharedGates = newGates();
}

export interface NewsDeps {
  fetch: Fetcher;
  /** One gate for every source (tests); else each source has its own. */
  gate?: NewsGate;
  /** Which sources to ask (default: all). */
  sources?: readonly NewsSource[];
  now?: Date;
  timeoutMs?: number;
}

/** True when the filters leave room for news (a journal-type filter rules it out). */
export const newsFits = (f: SearchFilters): boolean => f.type === 'any';

const hostOf = (source: NewsSource): string => (source === 'gdelt' ? NEWS_HOST : new URL(MAGAZINES[source].base).hostname);

/** The request for `source`, or null when no word is usable. */
export function newsUrl(source: NewsSource, q: string, f: SearchFilters, now: Date): string | null {
  return source === 'gdelt' ? gdeltUrl(q) : magazineUrl(source, q, f, now);
}

type SourceAnswer = { status: 'ok'; list: NewsArticle[] } | { status: 'busy' | 'failed' | 'skipped' };

/** One source: its turn, then one request within the budget. Never throws. */
async function askSource(source: NewsSource, url: string, deps: NewsDeps, h: SearchHandle): Promise<SourceAnswer> {
  const cached = cache.get(url);
  if (cached) return { status: 'ok', list: cached };
  const gate = deps.gate ?? sharedGates[source];
  if (gate.resting()) return { status: 'busy' };
  if (!(await gate.turn(() => h.cancelled))) return { status: 'skipped' };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let r: FetchResult;
  try {
    r = await Promise.race([
      deps.fetch(url, 'api').catch((err: unknown): FetchResult => ({ ok: false, error: err instanceof Error ? err.message : String(err) })),
      new Promise<FetchResult>((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, error: 'timeout' }), deps.timeoutMs ?? NEWS_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  // An answer that came is kept (and a busy one heeded) even when the
  // search was dropped meanwhile: the same words then need no new request.
  if (!r.ok || typeof r.text !== 'string') {
    if (r.status === 429 || r.status === 503) {
      gate.rest();
      return { status: 'busy' };
    }
    return { status: 'failed' };
  }
  // Only the source's own answer (a redirect elsewhere is not trusted).
  if (!fromHost(r.finalUrl, hostOf(source))) return { status: 'failed' };
  const list = source === 'gdelt' ? parseGdelt(r.text) : parseMagazine(source, r.text);
  if (!list) return { status: 'failed' };
  cache.set(url, list);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value as string);
  return { status: 'ok', list };
}

/** Ask every news source for articles on `q`, in parallel. Never throws but for `Cancelled`. */
export async function searchNews(q: string, f: SearchFilters, deps: NewsDeps, h: SearchHandle): Promise<NewsOutcome> {
  const now = deps.now ?? new Date();
  if (!newsFits(f)) return { ok: false, reason: 'skipped' };
  const asks = (deps.sources ?? NEWS_SOURCES).flatMap((s) => {
    const url = newsUrl(s, q, f, now);
    return url ? [{ s, url }] : [];
  });
  if (asks.length === 0) return { ok: false, reason: 'skipped' };
  const answers = await Promise.all(asks.map(({ s, url }) => askSource(s, url, deps, h)));
  if (h.cancelled) throw new Cancelled();
  // Magazines first (in NEWS_SOURCES order), GDELT last: a copy of a story keeps the magazine's row.
  const lists = answers.flatMap((a) => (a.status === 'ok' ? [a.list] : []));
  if (lists.length === 0) return { ok: false, reason: answers.some((a) => a.status === 'busy') ? 'busy' : 'failed' };
  return { ok: true, articles: rankArticles(lists.flat(), q, f, now) };
}

function fromHost(finalUrl: string | undefined, host: string): boolean {
  if (!finalUrl) return true;
  try {
    return new URL(finalUrl).hostname === host;
  } catch {
    return false;
  }
}

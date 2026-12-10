/**
 * Research panel: news and magazine articles for the query, shown in the
 * same list as the papers ("Papers & articles").
 *
 *   GDELT DOC 2.0   api.gdeltproject.org/api/v2/doc/doc?mode=artlist
 *   (https://blog.gdeltproject.org/gdelt-doc-2-0-api-debuts/)
 *
 * Free, no key, no account. It covers roughly the last three months of
 * coverage and asks clients for at most one request every 5 seconds (it
 * answers 429 with a plain-text note otherwise), so requests here are
 * spaced 5 seconds apart, a 429 leaves it alone for a while, and an answer
 * is kept for the window's session. It lists articles (url, title, the
 * date GDELT saw it, domain, language, source country); it carries no
 * author and no snippet. Cut a card opens Card from URL on the article
 * itself, which reads the byline and text from the page.
 *
 * Network goes through the injected `Fetcher` (the desktop's vetted
 * main-process fetch, card-resolve.ts), with an 8-second budget. Nothing
 * about the user is sent: the query words only.
 */

import type { ArticleDate } from '../article-extract.js';
import type { Fetcher, FetchResult } from '../card-resolve.js';
import { Cancelled, dateFloor, httpUrl, normalizeTitle, type SearchFilters, type SearchHandle } from './research-api.js';

export const NEWS_HOST = 'api.gdeltproject.org';
export const NEWS_TIMEOUT_MS = 8000;
/** GDELT asks for at most one request every 5 seconds. */
export const NEWS_GAP_MS = 5000;
/** How long GDELT is left alone after it said it was busy (429 / 503). */
export const NEWS_REST_MS = 60_000;
/** Articles asked for per search (GDELT allows up to 250). */
export const NEWS_ROWS = 75;
/** Articles kept after merging and ranking. */
export const NEWS_MAX = 40;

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
  /** '' when unknown (GDELT gives none). */
  snippet: string;
  language: string;
  country: string;
  /** Other outlets that ran the same story (merged into this one). */
  alsoIn: string[];
}

export interface RankedArticle {
  article: NewsArticle;
  score: number;
  /** Matches every query word in the title, near the top of GDELT's list, and recent. */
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
    });
  }
  return out;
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
 * outlets), drop what the filters rule out, and rank: English first, then
 * GDELT's own order (relevance), the query words in the headline, and how
 * recent it is.
 */
export function rankArticles(list: readonly NewsArticle[], q: string, f: SearchFilters, now: Date): RankedArticle[] {
  const floor = dateFloor(f.date, now);
  const terms = newsTerms(q).flatMap((t) => (t.startsWith('"') ? t.slice(1, -1).split(' ') : [t]));
  const n = Math.max(1, list.length);
  const byUrl = new Map<string, number>();
  const byTitle = new Map<string, number>();
  const kept: { a: NewsArticle; i: number }[] = [];
  list.forEach((a0, i) => {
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
    kept.push({ a, i });
  });
  const ranked = kept.map(({ a, i }) => {
    const rel = 1 - i / n;
    const title = ` ${normalizeTitle(a.title)} `;
    const hits = terms.filter((t) => title.includes(` ${normalizeTitle(t)}`)).length;
    const match = terms.length ? hits / terms.length : 0;
    const days = a.seen ? Math.max(0, (now.getTime() - a.seen.getTime()) / 86_400_000) : 90;
    const recent = Math.exp(-days / 45);
    const score = 0.45 * rel + 0.35 * match + 0.2 * recent;
    const english = !a.language || /^english$/i.test(a.language);
    const strong = english && match >= 0.999 && i < 5 && days <= 30;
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

/** One request every NEWS_GAP_MS per window, and a rest after a busy answer. */
export class NewsGate {
  private next = 0;
  private restUntil = 0;
  constructor(private readonly clock: Clock = realClock) {}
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
        this.next = t + NEWS_GAP_MS;
        return true;
      }
      await this.clock.sleep(this.next - t);
    }
  }
}

let sharedGate = new NewsGate();
/** This window's answers by query words, newest last. */
const cache = new Map<string, NewsArticle[]>();
const CACHE_MAX = 20;

export function __resetNewsForTests(): void {
  cache.clear();
  sharedGate = new NewsGate();
}

export interface NewsDeps {
  fetch: Fetcher;
  gate?: NewsGate;
  now?: Date;
  timeoutMs?: number;
}

/** True when the filters leave room for news (a journal-type filter rules it out). */
export const newsFits = (f: SearchFilters): boolean => f.type === 'any';

/** Ask GDELT for articles on `q`. Never throws but for `Cancelled`. */
export async function searchNews(q: string, f: SearchFilters, deps: NewsDeps, h: SearchHandle): Promise<NewsOutcome> {
  const now = deps.now ?? new Date();
  const url = newsFits(f) ? gdeltUrl(q) : null;
  if (!url) return { ok: false, reason: 'skipped' };
  const cached = cache.get(url);
  if (cached) return { ok: true, articles: rankArticles(cached, q, f, now) };
  const gate = deps.gate ?? sharedGate;
  if (gate.resting()) return { ok: false, reason: 'busy' };
  if (!(await gate.turn(() => h.cancelled))) throw new Cancelled();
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
  let out: NewsOutcome;
  if (!r.ok || typeof r.text !== 'string') {
    if (r.status === 429 || r.status === 503) gate.rest();
    out = { ok: false, reason: r.status === 429 || r.status === 503 ? 'busy' : 'failed' };
  } else if (!fromNewsHost(r.finalUrl)) {
    // Only GDELT's own answer (a redirect elsewhere is not trusted).
    out = { ok: false, reason: 'failed' };
  } else {
    const list = parseGdelt(r.text);
    if (list) {
      cache.set(url, list);
      if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value as string);
    }
    out = list ? { ok: true, articles: rankArticles(list, q, f, now) } : { ok: false, reason: 'failed' };
  }
  if (h.cancelled) throw new Cancelled();
  return out;
}

function fromNewsHost(finalUrl: string | undefined): boolean {
  if (!finalUrl) return true;
  try {
    return new URL(finalUrl).hostname === NEWS_HOST;
  } catch {
    return false;
  }
}

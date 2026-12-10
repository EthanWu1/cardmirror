/**
 * "Find this book": where to get a copy of a book (or a work with no free
 * copy) legally, checked from the Research panel's Sources rows.
 *
 *   Open Library      openlibrary.org/search.json     (checked: one request)
 *     https://openlibrary.org/dev/docs/api/search
 *     https://openlibrary.org/developers/api  (asks for requests "on behalf
 *     of human users", an identifying User-Agent, and about 1 request a second)
 *   HCPL catalog      hcpl.bibliocommons.com/v2/search  (browser link only)
 *     BiblioCommons' terms forbid automated harvesting of its content, so
 *     holdings are not read; the button opens the catalog search.
 *   HCPL e-books      hcpl.overdrive.com/search         (browser link only)
 *     OverDrive's terms forbid scraping and allow plain hyperlinks.
 *   Interlibrary loan texas.agshareit.com (HCPL's SHAREit request page, link)
 *   Google Books      books.google.com / google.com     (preview link only)
 *
 * Only openlibrary.org is ever fetched, through the injected Fetcher (the
 * desktop's vetted main-process fetch in 'api' mode: no cookies, a generic
 * "CardMirror" User-Agent) and only after FETCH_HOSTS allows the URL. The
 * request carries the book's title and author (or its ISBN) and nothing
 * else. Every other source is a link the user opens and signs in to
 * themselves; no card number or PIN is handled here.
 */

import type { Fetcher, FetchResult } from '../card-resolve.js';

/** Each source's time budget. */
export const FIND_BOOK_BUDGET_MS = 8_000;

/** The only hosts this module fetches. */
export const FETCH_HOSTS: readonly string[] = ['openlibrary.org'];

/** The hosts its links open (in the user's browser). */
export const LINK_HOSTS: readonly string[] = [
  'openlibrary.org',
  'hcpl.bibliocommons.com',
  'hcpl.overdrive.com',
  'texas.agshareit.com',
  'books.google.com',
  'www.google.com',
];

/** HCPL's interlibrary loan request page (the "Make an ILL Request" button
 *  on hcpl.net/interlibrary-loan-ill-texshare/). */
export const HCPL_ILL_URL = 'https://texas.agshareit.com/home?cid=texas&lid=HTX01';

/** The fields asked of the Open Library search (keeps the answer small). */
export const OL_FIELDS = 'key,title,author_name,first_publish_year,ebook_access,lending_edition_s,isbn';

export interface BookQuery {
  title: string;
  /** The author's surname (or full name), '' when unknown. */
  author: string;
  /** A checked ISBN-10 or ISBN-13, '' when unknown. */
  isbn: string;
}

const ws = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** A checked ISBN (digits, X last for ISBN-10), or ''. */
export function cleanIsbn(raw: string): string {
  const s = raw.replace(/[\s-]/g, '').toUpperCase();
  if (/^\d{13}$/.test(s)) {
    let sum = 0;
    for (let i = 0; i < 13; i++) sum += Number(s[i]) * (i % 2 ? 3 : 1);
    return sum % 10 === 0 ? s : '';
  }
  if (/^\d{9}[\dX]$/.test(s)) {
    let sum = 0;
    for (let i = 0; i < 10; i++) sum += (s[i] === 'X' ? 10 : Number(s[i])) * (10 - i);
    return sum % 11 === 0 ? s : '';
  }
  return '';
}

/** An ISBN inside a book link (Google Books vid=ISBN…, /isbn/…), or ''. */
export function isbnFromUrl(url: string): string {
  const m = /(?:isbn[=/:]?|vid=ISBN)\s*([\dXx-]{10,17})/i.exec(url);
  return m ? cleanIsbn(m[1]!) : '';
}

/** A publisher name that is plainly a book publisher ("Example Press",
 *  "Penguin Books", "Routledge Publishing"); journals and outlets are not. */
export function isBookPublisher(publication: string): boolean {
  const p = publication.trim().replace(/[.,;]+$/, '');
  if (!p) return false;
  // "Monthly Review Press": a name ending in Press is a press.
  if (/\bpress$/i.test(p)) return true;
  if (/\b(?:journal|review|quarterly|magazine|times|post|news|bulletin|proceedings|letters)\b/i.test(p)) return false;
  return BOOK_PUBLISHER.test(p);
}

/** Book publishing words, and the big trade and academic houses that go by name alone. */
const BOOK_PUBLISHER = new RegExp(
  '\\b(?:press|books|publishing|publishers|verlag|editions|' +
    'random house|penguin|knopf|doubleday|vintage|crown|viking|scribner|norton|harper ?collins|harper|' +
    'simon (?:&|and) schuster|hachette|little,? brown|macmillan|palgrave|bloomsbury|routledge|polity|verso|' +
    'basic books|public ?affairs|st\\.? martin\'?s|farrar|houghton mifflin|wiley[- ]blackwell|blackwell)\\b',
  'i',
);

/** Book links: Google Books, Open Library, Internet Archive, stores. */
export function isBookUrl(url: string): boolean {
  return /^https?:\/\/(?:[a-z0-9-]+\.)*(?:books\.google\.[a-z.]+|openlibrary\.org|archive\.org\/details|amazon\.[a-z.]+|barnesandnoble\.com|goodreads\.com|worldcat\.org)/i.test(url) || !!isbnFromUrl(url);
}

/** The surname of a name ("Mearsheimer" from "John J. Mearsheimer"). */
function surname(name: string): string {
  const n = ws(name.split(',')[0]!.replace(/\bet al\.?/i, ''));
  const parts = n.split(' ').filter((p) => !/^(jr|sr|ii|iii|iv)\.?$/i.test(p));
  return parts[parts.length - 1] ?? '';
}

/** What is sent for a row: the title (subtitle dropped), the first author's
 *  surname and an ISBN when one is known. Null when there is no title. */
export function bookQueryOf(title: string, author: string, isbn = ''): BookQuery | null {
  let t = ws(title);
  const colon = t.indexOf(': ');
  if (colon >= 3) t = t.slice(0, colon);
  t = t.slice(0, 200).trim();
  if (!t) return null;
  return { title: t, author: surname(author).slice(0, 80), isbn: cleanIsbn(isbn) };
}

export function openLibrarySearchUrl(q: BookQuery): string {
  const p = new URLSearchParams();
  if (q.isbn) p.set('isbn', q.isbn);
  else {
    p.set('title', q.title);
    if (q.author) p.set('author', q.author);
  }
  p.set('fields', OL_FIELDS);
  p.set('limit', '5');
  return `https://openlibrary.org/search.json?${p.toString()}`;
}

// ---------------------------------------------------------------- Open Library answer

export type OlAccess = 'public' | 'borrowable' | 'printdisabled' | 'no_ebook';

export interface OlMatch {
  /** "/works/OL…W" */
  key: string;
  title: string;
  authors: string[];
  year: number;
  access: OlAccess;
  /** The edition to read or borrow ("OL…M"), '' when none. */
  edition: string;
  isbn: string;
}

const ACCESS_ORDER: Record<OlAccess, number> = { public: 0, borrowable: 1, printdisabled: 2, no_ebook: 3 };

const norm = (s: string): string =>
  s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/^(the|a|an)\s+/, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** The best match in a search.json answer: the same title (and author, when
 *  asked) with the most open e-book access. Null when none matches or the
 *  answer is not Open Library's. */
export function parseOpenLibrary(text: string, q: BookQuery): OlMatch | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  const docs = data && typeof data === 'object' ? (data as { docs?: unknown }).docs : null;
  if (!Array.isArray(docs)) return null;
  const want = norm(q.title);
  const who = norm(q.author);
  let best: OlMatch | null = null;
  for (const d of docs.slice(0, 20)) {
    if (!d || typeof d !== 'object') continue;
    const o = d as Record<string, unknown>;
    const key = str(o['key']);
    const title = ws(str(o['title']));
    if (!/^\/works\/OL\d+W$/.test(key) || !title) continue;
    const authors = strs(o['author_name']).map(ws);
    if (!q.isbn) {
      const have = norm(title);
      if (!want || !(have === want || have.startsWith(`${want} `) || want.startsWith(`${have} `))) continue;
      if (who && !authors.some((a) => ` ${norm(a)} `.includes(` ${who} `))) continue;
    }
    const raw = str(o['ebook_access']);
    const access: OlAccess = raw === 'public' || raw === 'borrowable' || raw === 'printdisabled' ? raw : 'no_ebook';
    const edition = str(o['lending_edition_s']);
    const m: OlMatch = {
      key,
      title,
      authors,
      year: typeof o['first_publish_year'] === 'number' ? o['first_publish_year'] : 0,
      access,
      edition: /^OL\d+M$/.test(edition) ? edition : '',
      isbn: strs(o['isbn']).map(cleanIsbn).find(Boolean) ?? '',
    };
    if (!best || ACCESS_ORDER[m.access] < ACCESS_ORDER[best.access]) best = m;
  }
  return best;
}

// ---------------------------------------------------------------- options

/** In rank order: read free, HCPL e-book, Open Library borrow, HCPL print, search links. */
export type OptionKind = 'read-free' | 'hcpl-ebook' | 'ol-borrow' | 'hcpl-print' | 'search';
export const KIND_RANK: Record<OptionKind, number> = { 'read-free': 0, 'hcpl-ebook': 1, 'ol-borrow': 2, 'hcpl-print': 3, search: 4 };

export interface BookOption {
  kind: OptionKind;
  label: string;
  url: string;
  /** The tooltip: what the link does. */
  hint: string;
}

/** Best first; equal kinds keep their order. */
export function rankOptions(opts: readonly BookOption[]): BookOption[] {
  return opts
    .map((o, i) => ({ o, i }))
    .sort((a, b) => KIND_RANK[a.o.kind] - KIND_RANK[b.o.kind] || a.i - b.i)
    .map((x) => x.o);
}

/** The Open Library action for a match ('' note when there is an action). */
export function openLibraryOption(m: OlMatch | null): { option: BookOption | null; note: string } {
  if (!m) return { option: null, note: 'Not on Open Library.' };
  const url = `https://openlibrary.org${m.edition ? `/books/${m.edition}` : m.key}`;
  if (m.access === 'public') return { option: { kind: 'read-free', label: 'Read free', url, hint: 'Public domain: read it online at Open Library' }, note: '' };
  if (m.access === 'borrowable') {
    return { option: { kind: 'ol-borrow', label: 'Borrow on Open Library', url, hint: 'Opens Open Library; sign in there to borrow it' }, note: '' };
  }
  if (m.access === 'printdisabled') return { option: null, note: 'Not on Open Library to borrow (print-disabled readers only).' };
  return { option: null, note: 'Not on Open Library (no e-book).' };
}

const words = (q: BookQuery): string => ws(`${q.title} ${q.author}`);

/** The links that are always offered (opened in the browser, never fetched). */
export function searchLinks(q: BookQuery, isbn = q.isbn): BookOption[] {
  const text = words(q);
  const catalog = new URLSearchParams({ query: text, searchType: 'smart' });
  const ebooks = new URLSearchParams({ query: text });
  const google = isbn ? `https://books.google.com/books?vid=ISBN${isbn}` : `https://www.google.com/search?${new URLSearchParams({ tbm: 'bks', q: text }).toString()}`;
  return [
    { kind: 'search', label: 'Search HCPL catalog', url: `https://hcpl.bibliocommons.com/v2/search?${catalog.toString()}`, hint: 'Print, e-book and audiobook copies at Harris County Public Library' },
    { kind: 'search', label: 'Search HCPL e-books (Libby)', url: `https://hcpl.overdrive.com/search?${ebooks.toString()}`, hint: 'HCPL’s OverDrive / Libby collection; sign in there to borrow' },
    { kind: 'search', label: 'Interlibrary loan (HCPL)', url: HCPL_ILL_URL, hint: 'HCPL’s interlibrary loan request page; sign in there with your card' },
    { kind: 'search', label: 'Google Books preview', url: google, hint: 'Preview pages, when the publisher allows them' },
  ];
}

// ---------------------------------------------------------------- the check

export type OlState = 'found' | 'none' | 'timeout' | 'error' | 'offline';

export interface FindBookResult {
  options: BookOption[];
  openLibrary: { state: OlState; note: string; ms: number };
}

/** Spaces requests to one service (Open Library asks for about one a second). */
export class RequestGate {
  private next = 0;
  constructor(
    private readonly gapMs = 1_000,
    private readonly now: () => number = () => Date.now(),
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  /** Wait for this request's slot (booked at once, in call order). */
  async turn(): Promise<void> {
    const t = this.now();
    const at = Math.max(t, this.next);
    this.next = at + this.gapMs;
    if (at > t) await this.sleep(at - t);
  }
}

/** One per window: the spacing holds across rows. */
const sharedGate = new RequestGate();

export interface FindBookDeps {
  fetch: Fetcher | null;
  budgetMs?: number;
  now?: () => number;
  /** Overrides the shared Open Library spacing (tests). */
  gate?: RequestGate;
}

/** True when `url` is https on one of `hosts` (exact name, default port). */
export function onHosts(url: string, hosts: readonly string[]): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return u.protocol === 'https:' && !u.port && !u.username && !u.password && hosts.includes(u.hostname.toLowerCase());
}

const TIMEOUT = Symbol('timeout');

function withBudget<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMEOUT> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => resolve(TIMEOUT), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

async function checkOpenLibrary(q: BookQuery, deps: FindBookDeps): Promise<{ state: OlState; note: string; option: BookOption | null; isbn: string; ms: number }> {
  const now = deps.now ?? (() => Date.now());
  const start = now();
  const ms = (): number => Math.max(0, Math.round(now() - start));
  if (!deps.fetch) return { state: 'offline', note: 'Open Library can only be checked in the desktop app.', option: null, isbn: '', ms: 0 };
  const url = openLibrarySearchUrl(q);
  if (!onHosts(url, FETCH_HOSTS)) return { state: 'error', note: 'Open Library could not be checked.', option: null, isbn: '', ms: 0 };
  const budget = deps.budgetMs ?? FIND_BOOK_BUDGET_MS;
  const fetcher = deps.fetch;
  const gate = deps.gate ?? sharedGate;
  let late = false;
  const ask = async (): Promise<FetchResult | null> => {
    await gate.turn();
    // Out of time while waiting for the slot: the request is not sent.
    return late ? null : fetcher(url, 'api');
  };
  let r: FetchResult | null | typeof TIMEOUT;
  try {
    r = await withBudget(ask(), budget);
  } catch {
    return { state: 'error', note: 'Open Library could not be reached.', option: null, isbn: '', ms: ms() };
  }
  if (r === TIMEOUT || r === null) {
    late = true;
    return { state: 'timeout', note: `Open Library didn’t answer within ${Math.round(budget / 1000)} seconds.`, option: null, isbn: '', ms: ms() };
  }
  // A redirect off Open Library is not read.
  if (r.ok && r.finalUrl && !onHosts(r.finalUrl, FETCH_HOSTS)) return { state: 'error', note: 'Open Library could not be checked.', option: null, isbn: '', ms: ms() };
  if (!r.ok || typeof r.text !== 'string') {
    return { state: 'error', note: r.status === 429 ? 'Open Library is busy; try again in a moment.' : 'Open Library could not be reached.', option: null, isbn: '', ms: ms() };
  }
  const m = parseOpenLibrary(r.text, q);
  const { option, note } = openLibraryOption(m);
  return { state: option ? 'found' : 'none', note, option, isbn: m?.isbn ?? '', ms: ms() };
}

/** Check every source at once (each within its budget) and rank what was found. */
export async function findBook(q: BookQuery, deps: FindBookDeps): Promise<FindBookResult> {
  const [ol] = await Promise.all([checkOpenLibrary(q, deps)]);
  const options = [...(ol.option ? [ol.option] : []), ...searchLinks(q, q.isbn || ol.isbn)];
  return { options: rankOptions(options), openLibrary: { state: ol.state, note: ol.note, ms: ol.ms } };
}

/**
 * Library search (Harris County Public Library through OCLC EZproxy):
 * the pure parts. No Electron imports, so tests drive every rule here.
 *
 *  - the database table (what each one is called, how its search URL is
 *    built, how sure we are of that URL);
 *  - EZproxy's host rewrite (link.gale.com -> link-gale-com.hcpl.idm.oclc.org);
 *  - which hosts the library session may talk to, and which are the
 *    sign-in pages (the only pages autofill may touch);
 *  - telling a results page from the sign-in page or a block / CAPTCHA page;
 *  - the pacer (at least PACE_MS between requests to one vendor, a newer
 *    search replaces a waiting older one);
 *  - the autofill decision and the script that fills the form.
 *
 * Vendor terms forbid automated bulk access, so the rules are strict: one
 * request per database per search the user typed, first results page only,
 * nothing fetched ahead, no paging, no retry loops, and a block page stops
 * that vendor for the rest of the session.
 */

/** The library's EZproxy host (HCPL, hosted by OCLC). */
export const PROXY_HOST = 'hcpl.idm.oclc.org';
/** Where EZproxy sends patrons to sign in (BiblioCommons). Seen on the
 *  public login redirect: /ezproxy/authenticate -> /user/login. */
export const PATRON_AUTH_HOST = 'hcpl.bibliocommons.com';
/** The EZproxy start URL; `url=` takes the vendor address. `auth=test`
 *  is kept on purpose: every database link on HCPL's own public A-Z page
 *  (hcpl.net/resource) carries it, so it is what HCPL's proxy expects. */
export const LOGIN_PREFIX = `https://${PROXY_HOST}/login?auth=test&url=`;
/** Gale's location id for HCPL (every Gale link on hcpl.net/resource uses it). */
export const GALE_LOCATION = 'txshrpub100186';
/** EBSCO customer id for HCPL (hcpl.net/resource links). */
export const EBSCO_CUSTID = 's9206921';
/** Where the sign-in window lands once signed in: a proxied Gale page, so
 *  arriving there proves the proxy session works. */
export const SIGN_IN_TARGET = `https://link.gale.com/apps/AONE?u=${GALE_LOCATION}`;

export const PACE_MS = 3000;
export const MAX_RESULTS = 20;
export const MAX_QUERY = 300;
export const AUTOFILL_INTERVAL_MS = 10 * 60 * 1000;
export const MAX_PAGE_BYTES = 4 * 1024 * 1024;

export type Vendor = 'gale' | 'proquest' | 'newsbank' | 'ebsco';
export type Confidence = 'medium' | 'low';

export interface LibraryDatabase {
  id: string;
  label: string;
  vendor: Vendor;
  /** On until the user turns it off. */
  defaultOn: boolean;
  /** How sure we are of the search URL (from public pages; none was seen live). */
  confidence: Confidence;
  /** The page needs JavaScript to list results (rendered in a hidden window). */
  needsJs: boolean;
  /** The vendor's own (unproxied) search URL for `q`. */
  searchUrl(q: string): string;
}

const enc = encodeURIComponent;

/** Gale: the basic-search URL go.gale.com answers (link.gale.com/apps/CODE
 *  lands on the same /ps/ app). Medium confidence: the pattern appears on
 *  library pages, not in Gale's own docs. */
function gale(code: string, label: string, defaultOn: boolean): LibraryDatabase {
  return {
    id: `gale-${code.toLowerCase()}`,
    label,
    vendor: 'gale',
    defaultOn,
    confidence: 'medium',
    needsJs: false,
    searchUrl: (q) =>
      `https://go.gale.com/ps/basicSearch.do?inputFieldNames%5B0%5D=OQE&inputFieldValues%5B0%5D=${enc(q)}` +
      `&nwf=y&searchType=BasicSearchForm&userGroupName=${GALE_LOCATION}&prodId=${code}&spellCheck=true`,
  };
}

/** ProQuest: no public doc gives a query-in-URL search; this is a guess
 *  (off by default) to be checked live. */
function proquest(db: string, label: string): LibraryDatabase {
  return {
    id: `proquest-${db.toLowerCase()}`,
    label,
    vendor: 'proquest',
    defaultOn: false,
    confidence: 'low',
    needsJs: false,
    searchUrl: (q) => `https://www.proquest.com/${db}/results?q=${enc(q)}`,
  };
}

/** NewsBank: the results URL shape its own pages use (p=product, t=source
 *  filter, fld/val pairs, newest first, 20 per page). */
function newsbank(id: string, label: string, t: string, defaultOn: boolean): LibraryDatabase {
  return {
    id,
    label,
    vendor: 'newsbank',
    defaultOn,
    confidence: 'medium',
    needsJs: false,
    searchUrl: (q) =>
      `https://infoweb.newsbank.com/apps/news/results?p=NewsBank&t=${enc(t)}&sort=YMD_date%3AD&maxresults=${MAX_RESULTS}` +
      `&f=advanced&val-base-0=${enc(q)}&fld-base-0=alltext`,
  };
}

/** EBSCOhost: the "direct" search link (login.aspx?direct=true&bquery=...). */
function ebsco(db: string, label: string, defaultOn: boolean): LibraryDatabase {
  return {
    id: `ebsco-${db}`,
    label,
    vendor: 'ebsco',
    defaultOn,
    confidence: 'medium',
    needsJs: false,
    searchUrl: (q) =>
      `https://search.ebscohost.com/login.aspx?direct=true&scope=site&type=1&site=ehost-live&db=${db}` +
      `&bquery=${enc(q)}&authtype=ip&custid=${EBSCO_CUSTID}`,
  };
}

/** Every database library search can query. WSJ (partner.wsj.com) is a
 *  redemption-code sign-up, not a searchable database, so it is not here. */
export const DATABASES: readonly LibraryDatabase[] = [
  gale('AONE', 'Gale Academic OneFile', true),
  gale('OVIC', 'Gale in Context: Opposing Viewpoints', true),
  gale('STND', 'Gale OneFile: News', true),
  gale('ITOF', 'Gale General OneFile', false),
  gale('GRNR', 'Gale in Context: Environmental Studies', false),
  gale('CSIC', 'Gale in Context: College', false),
  gale('BIC', 'Gale in Context: Biography', false),
  gale('HWRC', 'Gale Health and Wellness', false),
  newsbank('newsbank-houston', 'NewsBank: Houston Chronicle', 'favorite:HOUSTON!Houston Chronicle Collection', true),
  newsbank('newsbank-texas', 'NewsBank: Texas News Collection', 'state:TX!Texas Newspaper Collection', false),
  ebsco('tma', 'EBSCO: Time Magazine Archive', true),
  ebsco('lma', 'EBSCO: Life Magazine Archive', false),
  proquest('naturalscience', 'ProQuest SciTech: Natural Science'),
  proquest('technology1', 'ProQuest SciTech: Technology'),
  proquest('newsweek', 'ProQuest: Newsweek Archive'),
];

export const VENDOR_LABEL: Record<Vendor, string> = {
  gale: 'Gale',
  proquest: 'ProQuest',
  newsbank: 'NewsBank',
  ebsco: 'EBSCO',
};

export function databaseById(id: string): LibraryDatabase | undefined {
  return DATABASES.find((d) => d.id === id);
}

// ---------------------------------------------------------------- EZproxy hosts

/** EZproxy "proxy by hostname" with HttpsHyphens (on by default): hyphens
 *  already in the name double, then dots become hyphens. */
export function proxyHost(host: string, proxy = PROXY_HOST): string {
  return `${host.toLowerCase().replace(/-/g, '--').replace(/\./g, '-')}.${proxy}`;
}

/** The vendor host behind a proxied one, or null when `host` is not proxied. */
export function unproxyHost(host: string, proxy = PROXY_HOST): string | null {
  const h = host.toLowerCase();
  const suffix = `.${proxy}`;
  if (!h.endsWith(suffix)) return null;
  const inner = h.slice(0, -suffix.length);
  if (!inner || inner.includes('.')) return null;
  return inner.replace(/--/g, '\u0000').replace(/-/g, '.').replace(/\u0000/g, '-');
}

/** The address to request: the vendor URL through the EZproxy start link. */
export function proxiedStart(vendorUrl: string): string {
  return `${LOGIN_PREFIX}${vendorUrl}`;
}

function parse(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/** https on the proxy host or one of its rewritten vendor hosts. */
export function isProxiedUrl(url: string): boolean {
  const u = parse(url);
  if (!u || u.protocol !== 'https:' || u.username || u.password) return false;
  const h = u.hostname.toLowerCase();
  return h === PROXY_HOST || unproxyHost(h) !== null;
}

/** Hosts a background library request may be redirected through. */
export function isAllowedHop(url: string): boolean {
  const u = parse(url);
  if (!u || u.protocol !== 'https:' || u.username || u.password) return false;
  return isProxiedUrl(url) || u.hostname.toLowerCase() === PATRON_AUTH_HOST;
}

/** A sign-in page: EZproxy's /login (when it did not pass straight
 *  through) or the BiblioCommons patron login it redirects to. */
export function isLoginUrl(url: string): boolean {
  const u = parse(url);
  if (!u) return false;
  const h = u.hostname.toLowerCase();
  const p = u.pathname.toLowerCase();
  // (EZproxy's /menu is the signed-in database menu, not a sign-in page.)
  if (h === PROXY_HOST) return p === '/login' || p.startsWith('/login/');
  if (h === PATRON_AUTH_HOST) return p.startsWith('/user/login') || p.startsWith('/ezproxy/authenticate');
  return false;
}

/** The pages that hold a sign-in form (autofill targets): host -> path test.
 *  /ezproxy/authenticate only redirects, so it is not here. */
export const LOGIN_FORM_PATHS: Readonly<Record<string, string>> = {
  [PROXY_HOST]: '^/login(?:/|$)',
  [PATRON_AUTH_HOST]: '^/user/login(?:/|$)',
};

export function isLoginFormUrl(url: string): boolean {
  const u = parse(url);
  if (!u || u.protocol !== 'https:') return false;
  const re = LOGIN_FORM_PATHS[u.hostname.toLowerCase()];
  return !!re && new RegExp(re, 'i').test(u.pathname);
}

/** Hosts autofill may fill (exact match, pinned). */
export const AUTOFILL_HOSTS: readonly string[] = [PROXY_HOST, PATRON_AUTH_HOST];

// ---------------------------------------------------------------- page classes

export type PageClass = 'ok' | 'login' | 'blocked';

const LOGIN_MARKERS = /name=["']?user_pin["'\s>]|data-js=["']?login_form|<form[^>]*action=["'][^"']*\/login[^"']*["'][^>]*>[\s\S]{0,4000}type=["']?password/i;
/** Challenge widgets: markup, never in article text. */
const CHALLENGE_MARKUP = /class=["'][^"']*\b(?:g-recaptcha|h-captcha|cf-turnstile)\b|id=["']?(?:captcha|cf-challenge|challenge-form)\b|name=["']?captcha\b|\/cdn-cgi\/challenge-platform\/|captcha-container/i;
/** Block wording. Only read from the title / first heading (with 200), or
 *  from the whole page when it answered 403 / 503, and always with the
 *  user's own query taken out first: a search for "captcha laws" that
 *  echoes the words back is not a block. */
const BLOCK_WORDS = new RegExp(
  [
    'captcha',
    'are you a robot',
    'not a robot',
    'unusual (?:traffic|activity)',
    'automated (?:queries|requests|access|retrieval)',
    'systematic(?:ally)? download',
    'excessive (?:downloading|activity)',
    'too many requests',
    'access (?:has been |is )?(?:temporarily )?(?:denied|blocked|suspended)',
    '(?:account|session|access) has been (?:temporarily )?(?:blocked|suspended|locked)',
    'usage limit',
  ].join('|'),
  'i',
);
function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** `text` with the query (as a phrase, as entered and URL-encoded, and
 *  each word of 3+ letters) blanked out. */
export function withoutQuery(text: string, query: string): string {
  const q = query.trim();
  if (!q) return text;
  const parts = new Set<string>([q, encodeURIComponent(q), q.replace(/\s+/g, '+')]);
  for (const w of q.split(/\s+/)) if (w.length >= 3) parts.add(w);
  const re = new RegExp([...parts].sort((a, b) => b.length - a.length).map(escapeRe).join('|'), 'gi');
  return text.replace(re, ' ');
}

function pageText(html: string): string {
  return html
    .replace(/<(script|style|noscript)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z#0-9]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** What a response is. `finalUrl` is where redirects ended. */
export function classifyPage(status: number, finalUrl: string, html: string, query = ''): PageClass {
  if (status === 429) return 'blocked';
  if (isLoginUrl(finalUrl)) return 'login';
  const raw = html.slice(0, 400_000);
  if (LOGIN_MARKERS.test(raw) && unproxyHost(parse(finalUrl)?.hostname ?? '') === null) return 'login';
  const head = withoutQuery(raw, query);
  if (CHALLENGE_MARKUP.test(head)) return 'blocked';
  if (status === 403 || status === 503) return BLOCK_WORDS.test(pageText(head)) ? 'blocked' : 'ok';
  const title = /<title[^>]*>([\s\S]{0,500}?)<\/title>/i.exec(head)?.[1] ?? '';
  const h1 = /<h1[^>]*>([\s\S]{0,500}?)<\/h1>/i.exec(head)?.[1] ?? '';
  if (BLOCK_WORDS.test(pageText(`${title} ${h1}`))) return 'blocked';
  return 'ok';
}

// ---------------------------------------------------------------- query

/** The query as sent: trimmed, single-spaced, control characters out, capped. */
export function cleanQuery(q: unknown): string | null {
  if (typeof q !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const s = q.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return null;
  return s.slice(0, MAX_QUERY);
}

// ---------------------------------------------------------------- pacing

/**
 * At least `gapMs` between two requests to one vendor, across searches.
 * `acquire` waits for the vendor's slot; if a newer search asks for the
 * same vendor meanwhile, the older wait gives up (returns false) so typing
 * several searches quickly never queues a backlog of requests.
 */
export class Pacer {
  private lastSent = new Map<string, number>();
  private waiting = new Map<string, number>();

  constructor(
    private readonly gapMs: number = PACE_MS,
    private readonly now: () => number = () => Date.now(),
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  /** Wait for `vendor`'s next slot on behalf of search `generation`; true =
   *  send now (the slot is taken), false = a newer search took over. */
  async acquire(vendor: string, generation: number): Promise<boolean> {
    const cur = this.waiting.get(vendor);
    if (cur !== undefined && cur > generation) return false;
    this.waiting.set(vendor, generation);
    for (;;) {
      if (this.waiting.get(vendor) !== generation) return false;
      const last = this.lastSent.get(vendor);
      const wait = last === undefined ? 0 : last + this.gapMs - this.now();
      if (wait <= 0) break;
      await this.sleep(wait);
    }
    if (this.waiting.get(vendor) !== generation) return false;
    this.lastSent.set(vendor, this.now());
    return true;
  }

  /** When `vendor` was last sent a request (tests, status). */
  last(vendor: string): number | undefined {
    return this.lastSent.get(vendor);
  }
}

// ---------------------------------------------------------------- autofill

export interface AutofillContext {
  url: string;
  isMainFrame: boolean;
  /** When autofill last ran (any window), or null. */
  lastAttemptAt: number | null;
  now: number;
  hasCard: boolean;
}

/** Fill only: a saved card, https, an exact pinned host on a sign-in path,
 *  the top frame, and no attempt in the last AUTOFILL_INTERVAL_MS. */
export function shouldAutofill(c: AutofillContext): boolean {
  if (!c.hasCard || !c.isMainFrame) return false;
  if (c.lastAttemptAt !== null && c.now - c.lastAttemptAt < AUTOFILL_INTERVAL_MS) return false;
  const u = parse(c.url);
  if (!u || u.protocol !== 'https:' || u.username || u.password || u.port) return false;
  if (!AUTOFILL_HOSTS.includes(u.hostname.toLowerCase())) return false;
  return isLoginFormUrl(c.url);
}

/**
 * The script autofill runs in the page (an isolated world, top frame). It
 * re-checks the protocol, host and frame itself, finds the card and PIN
 * fields defensively (BiblioCommons names them "name" and "user_pin"; the
 * ids carry a random suffix, so names, data-js hooks and autocomplete
 * hints are tried before "the one text box next to the one password box"),
 * fills them, and submits. The form must post to this same https origin.
 * A page that draws its form late is given up to `waitMs`. Resolves to
 * "filled", or why it did not.
 */
export function autofillScript(
  card: string,
  pin: string,
  paths: Readonly<Record<string, string>> = LOGIN_FORM_PATHS,
  waitMs = 6000,
): string {
  return `(async () => {
  try {
    if (window.top !== window) return 'frame';
    if (location.protocol !== 'https:') return 'protocol';
    const paths = ${JSON.stringify(paths)};
    const hosts = Object.keys(paths);
    const here = location.hostname.toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(paths, here)) return 'host';
    if (location.port) return 'host';
    if (!new RegExp(paths[here], 'i').test(location.pathname)) return 'path';
    let pins = [];
    const until = Date.now() + ${Math.max(0, Math.floor(waitMs))};
    for (;;) {
      pins = Array.from(document.querySelectorAll('input[type="password"]'));
      if (pins.length > 0 || Date.now() >= until) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    if (pins.length !== 1) return 'no-form';
    const pinEl = pins[0];
    const form = pinEl.form;
    if (!form) return 'no-form';
    let action;
    try {
      action = new URL(form.getAttribute('action') || location.href, location.href);
    } catch (e) {
      return 'action';
    }
    if (action.origin !== location.origin || action.protocol !== 'https:' || !hosts.includes(action.hostname.toLowerCase())) return 'action';
    const pick = (sels) => {
      for (const s of sels) {
        const e = form.querySelector(s);
        if (e && e !== pinEl) return e;
      }
      return null;
    };
    let user = pick(['input[name="name"]', 'input[data-js="username_login"]', 'input[testid="field_username"]', 'input[autocomplete="username"]', 'input[name*="barcode" i]', 'input[name*="card" i]', 'input[name="user"]', 'input[name="username"]']);
    if (!user) {
      const texts = Array.from(form.querySelectorAll('input')).filter((e) => (e.type === 'text' || e.type === 'tel' || e.type === 'number' || e.type === 'email') && e !== pinEl);
      if (texts.length !== 1) return 'no-user-field';
      user = texts[0];
    }
    const set = (el, v) => {
      const proto = Object.getPrototypeOf(el);
      const desc = Object.getOwnPropertyDescriptor(proto, 'value') || Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
      if (desc && desc.set) desc.set.call(el, v); else el.value = v;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    set(user, ${JSON.stringify(card)});
    set(pinEl, ${JSON.stringify(pin)});
    if (typeof form.requestSubmit === 'function') form.requestSubmit(); else form.submit();
    return 'filled';
  } catch (e) {
    return 'error';
  }
})()`;
}

// ---------------------------------------------------------------- library window links

/** A user action this recent makes a navigation "user initiated". */
export const GESTURE_WINDOW_MS = 1000;
/** At most one link handed to the OS browser per this long. */
export const EXTERNAL_GAP_MS = 2000;

export interface OutboundContext {
  url: string;
  /** How the page tried to leave: a link / form navigation, window.open, or a server redirect. */
  via: 'navigate' | 'open' | 'redirect';
  /** The window is hidden (background search render or hidden sign-in). */
  hidden: boolean;
  /** Last mouse / key / tap input the window received, or null. */
  lastGestureAt: number | null;
  /** Last time a link went to the OS browser, or null. */
  lastExternalAt: number | null;
  now: number;
}

/**
 * Where a library-window navigation goes: 'stay' (a library host: load it
 * here), 'external' (hand an https link to the OS browser) or 'deny'. Only
 * the visible window, only on a real user gesture, never from a redirect,
 * and at most one every EXTERNAL_GAP_MS.
 */
export function decideOutbound(c: OutboundContext): 'stay' | 'external' | 'deny' {
  if (isAllowedHop(c.url)) return 'stay';
  if (c.hidden || c.via === 'redirect') return 'deny';
  const u = parse(c.url);
  if (!u || u.protocol !== 'https:' || u.username || u.password) return 'deny';
  if (c.lastGestureAt === null || c.now - c.lastGestureAt > GESTURE_WINDOW_MS || c.now < c.lastGestureAt) return 'deny';
  if (c.lastExternalAt !== null && c.now - c.lastExternalAt < EXTERNAL_GAP_MS) return 'deny';
  return 'external';
}

export const DOWNLOAD_NOTICE = 'Downloads from the library window are turned off for now; use the page’s own view or print instead.';

/** Every library-session download is cancelled; the user hears about it
 *  (one line) only when it came from the visible window. */
export function onLibraryDownload(e: { preventDefault(): void }, fromVisibleWindow: boolean, tell: (msg: string) => void): void {
  e.preventDefault();
  if (fromVisibleWindow) tell(DOWNLOAD_NOTICE);
}

/** Library windows to close: all of them once no document window is left
 *  (they must not keep the app from quitting). */
export function orphanedLibraryWindows<T>(all: readonly T[], isLibrary: (w: T) => boolean, isAuxiliary: (w: T) => boolean): T[] {
  const docs = all.filter((w) => !isLibrary(w) && !isAuxiliary(w));
  return docs.length === 0 ? all.filter(isLibrary) : [];
}

// ---------------------------------------------------------------- card input

/** A library card number / PIN as typed: printable, no spaces, 1..64 chars. */
export function validCardField(v: unknown): v is string {
  return typeof v === 'string' && /^[\x21-\x7e]{1,64}$/.test(v);
}

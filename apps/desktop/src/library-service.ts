/**
 * Library search: the main-process service behind the `library:*` IPC
 * channels. Electron-free: windows, the partition session and the card
 * file come in through `LibraryEnv`, so tests run it with fakes.
 *
 * What it guarantees (see library-core.ts for the reasons):
 *  - nothing runs unless the renderer passes a search the user typed, and
 *    the kill switch (`configure(false)`, also the start state) refuses all;
 *  - one request per enabled database per search, through the pacer, never
 *    retried after an answer; first results page only; no documents fetched;
 *  - a block / CAPTCHA page stops that vendor for the rest of the session;
 *  - the saved card never leaves this module except as the autofill script
 *    handed to a pinned sign-in page; replies to the renderer carry no card.
 */

import {
  DATABASES,
  LOGIN_PREFIX,
  Pacer,
  SIGN_IN_TARGET,
  VENDOR_LABEL,
  autofillScript,
  classifyPage,
  cleanQuery,
  databaseById,
  isLoginUrl,
  isProxiedUrl,
  proxiedStart,
  shouldAutofill,
  type Confidence,
  type LibraryDatabase,
  type Vendor,
} from './library-core.js';
import type { CardStore, SaveResult } from './library-creds.js';

export interface FetchedPage {
  status: number;
  finalUrl: string;
  html: string;
}

export interface LibraryEnv {
  /** One GET in the library session (redirects followed by hand, hops vetted). */
  fetchPage(url: string): Promise<FetchedPage>;
  /** The same, in a hidden window that is destroyed afterwards (JS-only pages). */
  renderPage(url: string): Promise<FetchedPage>;
  /** Any cookie for the proxy host in the library session. */
  hasProxyCookies(): Promise<boolean>;
  /** Sign out: clear the library partition's cookies, storage and HTTP auth
   *  cache, and destroy every library window (visible or hidden). */
  clearStorage(): Promise<void>;
  /** Show the library window, loading `url` (null: keep its page). */
  showWindow(url: string | null): void;
  /** Load `url` in the library window (null: its current page), wait, and
   *  return the page's address and HTML; null when there is none. */
  readWindowPage(url: string | null): Promise<{ url: string; html: string } | null>;
  /** Sign in with the library window hidden (autofill does the form);
   *  true once a proxied page loads. */
  signInHidden(startUrl: string): Promise<boolean>;
  /** Tell renderers the status changed (no payload). */
  notify(): void;
  creds: CardStore;
  now(): number;
  sleep(ms: number): Promise<void>;
}

/** An autofill script that has not answered by now is treated as finished. */
export const AUTOFILL_PENDING_MS = 15_000;

export type DbStatus = 'ok' | 'signed-out' | 'blocked' | 'stopped' | 'superseded' | 'error';

export interface DbResult {
  dbId: string;
  label: string;
  vendor: Vendor;
  status: DbStatus;
  /** The results page (status ok). */
  html?: string;
  finalUrl?: string;
  /** One line for the user (blocked / stopped / error). */
  message?: string;
}

export type SignedIn = 'yes' | 'no' | 'unknown';

export interface SearchReply {
  status: 'off' | 'bad-query' | 'signed-out' | 'done';
  signedIn: SignedIn;
  results: DbResult[];
}

export interface DatabaseInfo {
  id: string;
  label: string;
  vendor: Vendor;
  vendorLabel: string;
  defaultOn: boolean;
  confidence: Confidence;
}

export interface LibraryStatus {
  enabled: boolean;
  signedIn: SignedIn;
  cardSaved: boolean;
  encryptionAvailable: boolean;
  stoppedVendors: string[];
  databases: DatabaseInfo[];
}

export class LibraryService {
  private enabled = false;
  private signedIn: SignedIn = 'unknown';
  private generation = 0;
  private lastAutofillAt: number | null = null;
  private autofillPendingSince: number | null = null;
  private signingIn: Promise<boolean> | null = null;
  private readonly stopped = new Set<Vendor>();
  readonly pacer: Pacer;

  constructor(private readonly env: LibraryEnv) {
    this.pacer = new Pacer(undefined, () => env.now(), (ms) => env.sleep(ms));
  }

  // ------------------------------------------------------------ status

  configure(enabled: unknown): LibraryStatus {
    this.enabled = enabled === true;
    if (!this.enabled) this.generation++;
    return this.status();
  }

  /** The panel closed: any search still waiting for its slot sends nothing. */
  cancel(): void {
    this.generation++;
  }

  status(): LibraryStatus {
    return {
      enabled: this.enabled,
      signedIn: this.signedIn,
      cardSaved: this.env.creds.has(),
      encryptionAvailable: this.env.creds.encryptionAvailable(),
      stoppedVendors: [...this.stopped].map((v) => VENDOR_LABEL[v]),
      databases: DATABASES.map((d) => ({
        id: d.id,
        label: d.label,
        vendor: d.vendor,
        vendorLabel: VENDOR_LABEL[d.vendor],
        defaultOn: d.defaultOn,
        confidence: d.confidence,
      })),
    };
  }

  private setSignedIn(v: SignedIn): void {
    if (this.signedIn === v) return;
    this.signedIn = v;
    this.env.notify();
  }

  // ------------------------------------------------------------ windows

  signIn(): void {
    this.env.showWindow(proxiedStart(SIGN_IN_TARGET));
  }

  async signOut(): Promise<LibraryStatus> {
    this.generation++;
    await this.env.clearStorage();
    this.signedIn = 'no';
    this.env.notify();
    return this.status();
  }

  open(url: unknown): boolean {
    if (typeof url !== 'string' || !isProxiedUrl(url) || isLoginUrl(url)) return false;
    this.env.showWindow(url);
    return true;
  }

  /** The document for "Cut a card": `url` (a proxied result link) opened in
   *  the library window, or the window's current page when url is null. */
  async cut(url: unknown): Promise<{ ok: true; url: string; html: string } | { ok: false; error: string }> {
    if (url !== null && (typeof url !== 'string' || !isProxiedUrl(url) || isLoginUrl(url))) {
      return { ok: false, error: 'That link is not a library page.' };
    }
    const page = await this.env.readWindowPage(url);
    if (!page) return { ok: false, error: 'Open the article in the library window first.' };
    if (isLoginUrl(page.url)) {
      this.setSignedIn('no');
      return { ok: false, error: 'Sign in to HCPL in the library window, then try again.' };
    }
    if (!isProxiedUrl(page.url)) return { ok: false, error: 'The library window is not showing a library page.' };
    this.setSignedIn('yes');
    return { ok: true, url: page.url, html: page.html };
  }

  // ------------------------------------------------------------ autofill

  /**
   * A library window finished loading a frame. Returns the script to run
   * in that (top) frame when autofill applies, else null. Also keeps the
   * signed-in state current from what the window shows.
   */
  onPageLoaded(url: string, isMainFrame: boolean): string | null {
    if (isMainFrame) {
      if (isLoginUrl(url)) this.setSignedIn('no');
      else if (isProxiedUrl(url)) this.setSignedIn('yes');
    }
    // One script at a time; a script that never answered stops counting after AUTOFILL_PENDING_MS.
    if (this.autofillPendingSince !== null && this.env.now() - this.autofillPendingSince < AUTOFILL_PENDING_MS) return null;
    this.autofillPendingSince = null;
    const hasCard = this.env.creds.has();
    if (!shouldAutofill({ url, isMainFrame, lastAttemptAt: this.lastAutofillAt, now: this.env.now(), hasCard })) return null;
    const card = this.env.creds.load();
    if (!card) return null;
    this.autofillPendingSince = this.env.now();
    return autofillScript(card.card, card.pin);
  }

  /** What the autofill script answered. Only a submitted form counts as the
   *  attempt that starts the 10-minute wait. */
  autofillResult(result: unknown): void {
    this.autofillPendingSince = null;
    if (result === 'filled') this.lastAutofillAt = this.env.now();
  }

  /** May a background sign-in try autofill now? */
  private canAutoSignIn(): boolean {
    if (!this.env.creds.has()) return false;
    return this.lastAutofillAt === null || this.env.now() - this.lastAutofillAt >= 10 * 60 * 1000;
  }

  /** Sign in with the saved card, hidden; on failure show the window. One
   *  at a time: a second caller shares the first one's answer. */
  private autoSignIn(gen: number): Promise<boolean> {
    if (this.signingIn) return this.signingIn;
    if (!this.canAutoSignIn()) return Promise.resolve(false);
    const run = async (): Promise<boolean> => {
      let ok = false;
      try {
        // The landing page is a Gale page: it takes Gale's slot like a search.
        if (!(await this.pacer.acquire('gale', gen))) return false;
        ok = await this.env.signInHidden(proxiedStart(SIGN_IN_TARGET));
      } catch {
        ok = false;
      }
      if (ok) this.setSignedIn('yes');
      else this.env.showWindow(null);
      return ok;
    };
    this.signingIn = run().finally(() => {
      this.signingIn = null;
    });
    return this.signingIn;
  }

  // ------------------------------------------------------------ card

  saveCard(card: unknown, pin: unknown): SaveResult {
    const r = this.env.creds.save(card, pin);
    if (r.ok) this.env.notify();
    return r.ok ? { ok: true } : { ok: false, error: r.error };
  }

  forgetCard(): { ok: true } {
    this.env.creds.forget();
    this.env.notify();
    return { ok: true };
  }

  // ------------------------------------------------------------ search

  async search(query: unknown, dbIds: unknown): Promise<SearchReply> {
    if (!this.enabled) return { status: 'off', signedIn: this.signedIn, results: [] };
    const q = cleanQuery(query);
    if (!q) return { status: 'bad-query', signedIn: this.signedIn, results: [] };
    const ids = Array.isArray(dbIds) ? dbIds.filter((x): x is string => typeof x === 'string') : [];
    const dbs: LibraryDatabase[] = [];
    for (const id of new Set(ids)) {
      const d = databaseById(id);
      if (d) dbs.push(d);
    }
    if (dbs.length === 0) return { status: 'done', signedIn: this.signedIn, results: [] };
    const gen = ++this.generation;

    // No proxy cookie at all: certainly signed out; ask no vendor.
    if (!(await this.env.hasProxyCookies())) {
      this.setSignedIn('no');
      if (!(await this.autoSignIn(gen)) || gen !== this.generation || !this.enabled) {
        return { status: 'signed-out', signedIn: 'no', results: [] };
      }
    }

    let results = await this.runAll(dbs, q, gen);
    // Ended at the sign-in page: those requests never reached the vendor.
    // With a saved card, sign in once and ask those databases once more.
    const out = results.filter((r) => r.status === 'signed-out');
    if (out.length > 0 && gen === this.generation && this.enabled && (await this.autoSignIn(gen)) && gen === this.generation) {
      const again = await this.runAll(dbs.filter((d) => out.some((r) => r.dbId === d.id)), q, gen);
      results = results.map((r) => again.find((a) => a.dbId === r.dbId) ?? r);
    }
    if (results.every((r) => r.status === 'signed-out')) return { status: 'signed-out', signedIn: 'no', results };
    return { status: 'done', signedIn: this.signedIn, results };
  }

  /** Vendors in parallel; the databases of one vendor one after another. */
  private async runAll(dbs: readonly LibraryDatabase[], q: string, gen: number): Promise<DbResult[]> {
    const byVendor = new Map<Vendor, LibraryDatabase[]>();
    for (const d of dbs) byVendor.set(d.vendor, [...(byVendor.get(d.vendor) ?? []), d]);
    const lists = await Promise.all([...byVendor.entries()].map(([v, list]) => this.runVendor(v, list, q, gen)));
    const flat = lists.flat();
    return dbs.map((d) => flat.find((r) => r.dbId === d.id)!);
  }

  private async runVendor(vendor: Vendor, dbs: readonly LibraryDatabase[], q: string, gen: number): Promise<DbResult[]> {
    const out: DbResult[] = [];
    const base = (d: LibraryDatabase): Pick<DbResult, 'dbId' | 'label' | 'vendor'> => ({ dbId: d.id, label: d.label, vendor: d.vendor });
    let signedOut = false;
    for (const d of dbs) {
      if (this.stopped.has(vendor)) {
        out.push({ ...base(d), status: 'stopped', message: `${VENDOR_LABEL[vendor]} is paused for this session after a block page.` });
        continue;
      }
      if (signedOut) {
        out.push({ ...base(d), status: 'signed-out' });
        continue;
      }
      // Checked again after the wait: a newer search (any vendor), sign-out,
      // cancel or the kill switch during those seconds means no request.
      if (!this.enabled || gen !== this.generation || !(await this.pacer.acquire(vendor, gen)) || !this.enabled || gen !== this.generation) {
        out.push({ ...base(d), status: 'superseded' });
        continue;
      }
      const url = `${LOGIN_PREFIX}${d.searchUrl(q)}`;
      let page: FetchedPage;
      try {
        page = d.needsJs ? await this.env.renderPage(url) : await this.env.fetchPage(url);
      } catch (err) {
        out.push({ ...base(d), status: 'error', message: `${d.label} did not answer (${err instanceof Error ? err.message : 'error'}).` });
        continue;
      }
      const cls = classifyPage(page.status, page.finalUrl, page.html, q);
      if (cls === 'login') {
        signedOut = true;
        this.setSignedIn('no');
        out.push({ ...base(d), status: 'signed-out' });
      } else if (cls === 'blocked') {
        this.stopped.add(vendor);
        this.env.notify();
        out.push({
          ...base(d),
          status: 'blocked',
          message: `${VENDOR_LABEL[vendor]} showed a block or CAPTCHA page, so library search stopped asking ${VENDOR_LABEL[vendor]} for this session.`,
        });
      } else if (page.status >= 400) {
        out.push({ ...base(d), status: 'error', message: `${d.label} answered with an error (${page.status}).` });
      } else {
        this.setSignedIn('yes');
        out.push({ ...base(d), status: 'ok', html: page.html, finalUrl: page.finalUrl });
      }
    }
    return out;
  }

  /** The channel table main.ts registers (all invoke-style). */
  handlers(): Record<string, (...args: unknown[]) => unknown> {
    return {
      'library:status': () => this.status(),
      'library:configure': (enabled) => this.configure(enabled),
      'library:cancel': () => {
        this.cancel();
        return true;
      },
      'library:search': (q, ids) => this.search(q, ids),
      'library:sign-in': () => {
        this.signIn();
        return true;
      },
      'library:sign-out': () => this.signOut(),
      'library:open': (url) => this.open(url),
      'library:cut': (url) => this.cut(url ?? null),
      'library:card-save': (card, pin) => this.saveCard(card, pin),
      'library:card-forget': () => this.forgetCard(),
    };
  }
}

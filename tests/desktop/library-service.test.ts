// @vitest-environment node
/**
 * Library search, main side (library-core / library-creds / library-service):
 * EZproxy host rewrite, page classes, pacing, the block stop, autofill
 * host pinning and its script, safeStorage refusal, and that no reply to
 * the renderer ever carries the card. Everything is faked: no network, no
 * Electron, and the card values are invented.
 */
import { describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import {
  DATABASES,
  PACE_MS,
  PATRON_AUTH_HOST,
  PROXY_HOST,
  Pacer,
  autofillScript,
  classifyPage,
  cleanQuery,
  isAllowedHop,
  isLoginUrl,
  isProxiedUrl,
  proxyHost,
  shouldAutofill,
  unproxyHost,
} from '../../apps/desktop/src/library-core.js';
import { CardStore, type CardFile, type SafeStorageLike } from '../../apps/desktop/src/library-creds.js';
import { AUTOFILL_PENDING_MS, LibraryService, type FetchedPage, type LibraryEnv } from '../../apps/desktop/src/library-service.js';
import {
  DOWNLOAD_NOTICE,
  EXTERNAL_GAP_MS,
  GESTURE_WINDOW_MS,
  decideOutbound,
  onLibraryDownload,
  orphanedLibraryWindows,
} from '../../apps/desktop/src/library-core.js';

describe('library window: leaving, downloads, quitting', () => {
  const base = { url: 'https://www.example.org/article', via: 'navigate' as const, hidden: false, lastGestureAt: 10_000, lastExternalAt: null, now: 10_200 };

  it('library hosts stay in the window', () => {
    expect(decideOutbound({ ...base, url: `https://go-gale-com.${PROXY_HOST}/ps/i.do`, hidden: true, lastGestureAt: null, via: 'redirect' })).toBe('stay');
  });

  it('the visible window sends an https link out only right after a user gesture', () => {
    expect(decideOutbound(base)).toBe('external');
    expect(decideOutbound({ ...base, via: 'open' })).toBe('external');
    expect(decideOutbound({ ...base, lastGestureAt: null })).toBe('deny');
    expect(decideOutbound({ ...base, now: base.lastGestureAt + GESTURE_WINDOW_MS + 1 })).toBe('deny');
    expect(decideOutbound({ ...base, url: 'http://www.example.org/' })).toBe('deny');
    expect(decideOutbound({ ...base, url: 'file:///C:/x' })).toBe('deny');
  });

  it('hidden windows and redirects never open anything outside', () => {
    expect(decideOutbound({ ...base, hidden: true })).toBe('deny');
    expect(decideOutbound({ ...base, via: 'redirect' })).toBe('deny');
  });

  it('at most one link out every 2 s', () => {
    expect(decideOutbound({ ...base, lastExternalAt: base.now - EXTERNAL_GAP_MS + 1 })).toBe('deny');
    expect(decideOutbound({ ...base, lastExternalAt: base.now - EXTERNAL_GAP_MS })).toBe('external');
  });

  it('every download is cancelled; only the visible window tells the user', () => {
    const told: string[] = [];
    let prevented = 0;
    const e = { preventDefault: () => void prevented++ };
    onLibraryDownload(e, false, (m) => told.push(m));
    onLibraryDownload(e, true, (m) => told.push(m));
    expect(prevented).toBe(2);
    expect(told).toEqual([DOWNLOAD_NOTICE]);
  });

  it('library windows close once no document window is left', () => {
    const wins = ['doc', 'timer', 'lib', 'render'];
    const isLib = (w: string): boolean => w === 'lib' || w === 'render';
    const isAux = (w: string): boolean => w === 'timer';
    expect(orphanedLibraryWindows(wins, isLib, isAux)).toEqual([]);
    expect(orphanedLibraryWindows(['timer', 'lib', 'render'], isLib, isAux)).toEqual(['lib', 'render']);
  });
});

const FAKE_CARD = '29999000FAKE01';
const FAKE_PIN = 'zz9fakepin';

const LOGIN_URL = `https://${PATRON_AUTH_HOST}/user/login?destination=%2Fezproxy%2Fauthenticate`;
const LOGIN_HTML = `<!doctype html><html><body>
<form method="post" action="/user/login?destination=x" data-js="login_form" id="login_ab12">
  <input type="hidden" name="authenticity_token" value="tok">
  <label for="user_name_ab12">Library Card # or Username:</label>
  <input type="text" name="name" id="user_name_ab12" class="field_username text" data-js="username_login">
  <input type="password" name="user_pin" id="user_pin_ab12" data-js="user_pin">
  <input type="checkbox" name="remember_me" value="true">
  <input type="submit" name="commit" value="Log In">
</form></body></html>`;
const RESULTS_HTML = '<html><body><ol class="documentList"><li class="document-list-item"><h3><a class="documentLink" href="/ps/retrieve.do?id=1">A title</a></h3></li></ol></body></html>';
const CAPTCHA_HTML = '<html><body><h1>We noticed unusual activity</h1><div class="g-recaptcha" data-sitekey="x"></div></body></html>';

describe('EZproxy hosts', () => {
  it('rewrites and reverses hostnames (dots to hyphens, hyphens doubled)', () => {
    expect(proxyHost('link.gale.com')).toBe(`link-gale-com.${PROXY_HOST}`);
    expect(proxyHost('my-site.example.org')).toBe(`my--site-example-org.${PROXY_HOST}`);
    expect(unproxyHost(`go-gale-com.${PROXY_HOST}`)).toBe('go.gale.com');
    expect(unproxyHost(`my--site-example-org.${PROXY_HOST}`)).toBe('my-site.example.org');
    expect(unproxyHost('go.gale.com')).toBeNull();
    expect(unproxyHost(`a.b.${PROXY_HOST}`)).toBeNull();
  });

  it('allows only https proxy and sign-in hops', () => {
    expect(isProxiedUrl(`https://go-gale-com.${PROXY_HOST}/ps/i.do`)).toBe(true);
    expect(isProxiedUrl(`http://go-gale-com.${PROXY_HOST}/ps/i.do`)).toBe(false);
    expect(isProxiedUrl('https://go.gale.com/ps/i.do')).toBe(false);
    expect(isProxiedUrl(`https://evil.com/${PROXY_HOST}`)).toBe(false);
    expect(isProxiedUrl(`https://user:pw@${PROXY_HOST}/login`)).toBe(false);
    expect(isAllowedHop(LOGIN_URL)).toBe(true);
    expect(isAllowedHop(`https://${PATRON_AUTH_HOST}.evil.com/user/login`)).toBe(false);
  });

  it('builds every database URL from the vendor host with the query encoded', () => {
    for (const d of DATABASES) {
      const u = new URL(d.searchUrl('a&b="c" <d>'));
      expect(u.protocol).toBe('https:');
      expect(u.toString()).not.toContain('<d>');
      expect(u.toString()).toMatch(/a%26b%3D%22c%22%20%3Cd%3E/);
    }
  });

  it('cleans queries', () => {
    expect(cleanQuery('  carbon\u0000 tax \n')).toBe('carbon tax');
    expect(cleanQuery('   ')).toBeNull();
    expect(cleanQuery(42)).toBeNull();
    expect(cleanQuery('x'.repeat(1000))!.length).toBe(300);
  });
});

describe('page classes', () => {
  it('tells results, the sign-in page and block pages apart', () => {
    expect(classifyPage(200, `https://go-gale-com.${PROXY_HOST}/ps/basicSearch.do`, RESULTS_HTML)).toBe('ok');
    expect(classifyPage(200, LOGIN_URL, LOGIN_HTML)).toBe('login');
    expect(classifyPage(200, `https://${PROXY_HOST}/login?url=x`, '<form></form>')).toBe('login');
    expect(classifyPage(200, `https://go-gale-com.${PROXY_HOST}/ps/x`, CAPTCHA_HTML)).toBe('blocked');
    expect(classifyPage(429, `https://go-gale-com.${PROXY_HOST}/ps/x`, '')).toBe('blocked');
    expect(classifyPage(403, `https://search-ebscohost-com.${PROXY_HOST}/x`, '<p>Access has been denied due to systematic downloading</p>')).toBe('blocked');
    // Same words with 200 in the body (not title / heading): not a block.
    expect(classifyPage(200, `https://search-ebscohost-com.${PROXY_HOST}/x`, '<p>Access has been denied due to systematic downloading</p>')).toBe('ok');
    expect(classifyPage(200, `https://x-com.${PROXY_HOST}/r`, `<title>Unusual traffic detected</title><body>${'filler '.repeat(2000)}</body>`)).toBe('blocked');
  });

  it('the user\'s own query echoed back is not a block ("captcha laws", no results)', () => {
    const page = '<html><head><title>Search results: captcha laws</title></head><body><h1>No results for “captcha laws”</h1><form><input name="q" value="captcha laws"></form><p>Your search for captcha+laws matched nothing.</p></body></html>';
    expect(classifyPage(200, `https://go-gale-com.${PROXY_HOST}/ps/basicSearch.do`, page, 'captcha laws')).toBe('ok');
    // Without knowing the query, the title alone would look like a block.
    expect(classifyPage(200, `https://go-gale-com.${PROXY_HOST}/ps/basicSearch.do`, page)).toBe('blocked');
  });

  it('EZproxy /menu (signed-in database menu) is not the sign-in page', () => {
    expect(isLoginUrl(`https://${PROXY_HOST}/menu`)).toBe(false);
    expect(classifyPage(200, `https://${PROXY_HOST}/menu`, '<html><body><a href="/login?url=x">Gale</a></body></html>')).toBe('ok');
  });

  it('block wording inside real results is not a block', () => {
    const items = Array.from(
      { length: 20 },
      (_, i) => `<li class="document-list-item"><h3><a class="documentLink" href="/ps/retrieve.do?id=${i}">Excessive use of force and access denied to counsel, part ${i}</a></h3><p class="snippet">Police were accused of excessive use of force; the court found the usage limit on data too many requests. ${'Long invented snippet text. '.repeat(10)}</p></li>`,
    ).join('');
    const html = `<html><head><title>Search Results - Gale</title></head><body><h1>Results for “excessive force”</h1><ol class="documentList">${items}</ol></body></html>`;
    expect(classifyPage(200, `https://go-gale-com.${PROXY_HOST}/ps/basicSearch.do`, html)).toBe('ok');
  });
});

describe('Pacer', () => {
  it('keeps PACE_MS between requests to one vendor and drops a superseded wait', async () => {
    let t = 1000;
    const p = new Pacer(PACE_MS, () => t, async (ms) => {
      t += ms;
    });
    expect(await p.acquire('gale', 1)).toBe(true);
    const first = p.last('gale')!;
    expect(await p.acquire('gale', 1)).toBe(true);
    expect(p.last('gale')! - first).toBeGreaterThanOrEqual(PACE_MS);
    // Another vendor is not held back.
    const before = t;
    expect(await p.acquire('ebsco', 1)).toBe(true);
    expect(t).toBe(before);
  });

  it('a newer search takes over a waiting slot', async () => {
    let t = 0;
    const sleeps: Array<() => void> = [];
    const p = new Pacer(PACE_MS, () => t, (ms) => new Promise<void>((r) => sleeps.push(() => ((t += ms), r()))));
    expect(await p.acquire('gale', 1)).toBe(true);
    const older = p.acquire('gale', 2);
    const newer = p.acquire('gale', 3);
    while (sleeps.length) sleeps.shift()!();
    await new Promise((r) => setTimeout(r, 0));
    while (sleeps.length) sleeps.shift()!();
    expect(await older).toBe(false);
    expect(await newer).toBe(true);
    expect(await p.acquire('gale', 2)).toBe(false); // an old search never comes back
  });
});

// ---------------------------------------------------------------- creds

function memFile(): CardFile & { data: string | null } {
  const f = {
    data: null as string | null,
    read: () => f.data,
    write: (d: string) => {
      f.data = d;
    },
    remove: () => {
      f.data = null;
    },
  };
  return f;
}

const fakeSafe = (available = true): SafeStorageLike => ({
  isEncryptionAvailable: () => available,
  // A real key store, so the Linux weak-store guard passes on Linux CI too.
  getSelectedStorageBackend: () => 'gnome_libsecret',
  encryptString: (s) => Buffer.from(`enc:${Buffer.from(s).toString('hex')}`),
  decryptString: (b) => Buffer.from(b.toString().replace(/^enc:/, ''), 'hex').toString(),
});

describe('CardStore', () => {
  it('refuses to save when encryption is not available', () => {
    const file = memFile();
    const store = new CardStore(fakeSafe(false), file);
    const r = store.save(FAKE_CARD, FAKE_PIN);
    expect(r.ok).toBe(false);
    expect(file.data).toBeNull();
    expect(store.has()).toBe(false);
  });

  it('stores only encrypted values, loads them back, and forgets', () => {
    const file = memFile();
    const store = new CardStore(fakeSafe(), file);
    expect(store.save(FAKE_CARD, FAKE_PIN)).toEqual({ ok: true });
    expect(file.data).not.toContain(FAKE_CARD);
    expect(file.data).not.toContain(FAKE_PIN);
    expect(store.load()).toEqual({ card: FAKE_CARD, pin: FAKE_PIN });
    store.forget();
    expect(store.has()).toBe(false);
    expect(store.load()).toBeNull();
  });

  it('Linux without a real key store (basic_text / unknown / plain): refused with a clear message', () => {
    for (const backend of ['basic_text', 'unknown', 'plain']) {
      const file = memFile();
      const store = new CardStore({ ...fakeSafe(), getSelectedStorageBackend: () => backend }, file, 'linux');
      const r = store.save(FAKE_CARD, FAKE_PIN);
      expect(r.ok).toBe(false);
      expect(!r.ok && r.error).toMatch(/no password key store/);
      expect(file.data).toBeNull();
      expect(store.encryptionAvailable()).toBe(false);
    }
    const good = new CardStore({ ...fakeSafe(), getSelectedStorageBackend: () => 'gnome_libsecret' }, memFile(), 'linux');
    expect(good.save(FAKE_CARD, FAKE_PIN)).toEqual({ ok: true });
    // Elsewhere the backend question does not apply.
    const win = new CardStore({ ...fakeSafe(), getSelectedStorageBackend: () => 'basic_text' }, memFile(), 'win32');
    expect(win.save(FAKE_CARD, FAKE_PIN)).toEqual({ ok: true });
  });

  it('rejects malformed input', () => {
    const store = new CardStore(fakeSafe(), memFile());
    expect(store.save('has space', FAKE_PIN).ok).toBe(false);
    expect(store.save(FAKE_CARD, '').ok).toBe(false);
    expect(store.save({}, FAKE_PIN).ok).toBe(false);
  });
});

// ---------------------------------------------------------------- autofill

describe('autofill', () => {
  const base = { isMainFrame: true, lastAttemptAt: null, now: 1_000_000, hasCard: true };
  it('fills only the pinned https sign-in pages in the top frame', () => {
    expect(shouldAutofill({ ...base, url: LOGIN_URL })).toBe(true);
    expect(shouldAutofill({ ...base, url: `https://${PROXY_HOST}/login?url=x` })).toBe(true);
    expect(shouldAutofill({ ...base, url: LOGIN_URL.replace('https:', 'http:') })).toBe(false);
    expect(shouldAutofill({ ...base, url: 'https://hcpl.bibliocommons.com.evil.com/user/login' })).toBe(false);
    expect(shouldAutofill({ ...base, url: 'https://evil.bibliocommons.com/user/login' })).toBe(false);
    expect(shouldAutofill({ ...base, url: `https://${PATRON_AUTH_HOST}:8443/user/login` })).toBe(false);
    expect(shouldAutofill({ ...base, url: `https://${PATRON_AUTH_HOST}/v2/search?query=x` })).toBe(false);
    expect(shouldAutofill({ ...base, url: LOGIN_URL, isMainFrame: false })).toBe(false);
    expect(shouldAutofill({ ...base, url: LOGIN_URL, hasCard: false })).toBe(false);
  });

  it('tries at most once per 10 minutes', () => {
    expect(shouldAutofill({ ...base, url: LOGIN_URL, lastAttemptAt: base.now - 9 * 60_000 })).toBe(false);
    expect(shouldAutofill({ ...base, url: LOGIN_URL, lastAttemptAt: base.now - 10 * 60_000 })).toBe(true);
  });

  // The autofill script is our own generated code; jsdom's eval runs it the
  // way executeJavaScriptInIsolatedWorld does in the app.
  async function runScript(html: string, url: string, inFrame = false, waitMs = 0): Promise<{ result: unknown; dom: { window: Window }; submitted: number }> {
    const top = new JSDOM(inFrame ? '<iframe></iframe>' : html, { url, runScripts: 'outside-only' });
    let win = top.window as unknown as Window & { eval(code: string): unknown; HTMLFormElement: typeof HTMLFormElement };
    if (inFrame) {
      win = (top.window.document.querySelector('iframe') as HTMLIFrameElement).contentWindow as typeof win;
      win.document.open();
      win.document.write(html);
      win.document.close();
    }
    let submitted = 0;
    win.HTMLFormElement.prototype.requestSubmit = function () {
      submitted++;
    };
    const result = await (win.eval(autofillScript(FAKE_CARD, FAKE_PIN, undefined, waitMs)) as Promise<unknown>);
    return { result, dom: { window: win }, submitted };
  }

  it('the script fills the BiblioCommons fields and submits', async () => {
    const { result, dom, submitted } = await runScript(LOGIN_HTML, LOGIN_URL);
    expect(result).toBe('filled');
    expect((dom.window.document.querySelector('input[name="name"]') as HTMLInputElement).value).toBe(FAKE_CARD);
    expect((dom.window.document.querySelector('input[name="user_pin"]') as HTMLInputElement).value).toBe(FAKE_PIN);
    expect(submitted).toBe(1);
  });

  it('the script finds renamed fields by position', async () => {
    const html = '<form action="/user/login"><input type="text" name="patron_id_x"><input type="password" name="secret_y"></form>';
    const { result, dom } = await runScript(html, LOGIN_URL);
    expect(result).toBe('filled');
    expect((dom.window.document.querySelector('input[type="text"]') as HTMLInputElement).value).toBe(FAKE_CARD);
  });

  it('the script refuses a wrong host, http, or a frame', async () => {
    const wrong = await runScript(LOGIN_HTML, 'https://evil.example.com/user/login');
    expect(wrong.result).toBe('host');
    expect(wrong.submitted).toBe(0);
    expect((wrong.dom.window.document.querySelector('input[name="user_pin"]') as HTMLInputElement).value).toBe('');
    expect((await runScript(LOGIN_HTML, LOGIN_URL.replace('https:', 'http:'))).result).toBe('protocol');
    const framed = await runScript(LOGIN_HTML, LOGIN_URL, true);
    expect(framed.result).toBe('frame');
    expect((framed.dom.window.document.querySelector('input[name="name"]') as HTMLInputElement).value).toBe('');
  });

  it('the script refuses a pinned host off its sign-in path', async () => {
    for (const p of ['/v2/search?query=x', '/ezproxy/authenticate?url=x', '/user/loginx']) {
      const r = await runScript(LOGIN_HTML, `https://${PATRON_AUTH_HOST}${p}`);
      expect(r.result).toBe('path');
      expect(r.submitted).toBe(0);
    }
    expect((await runScript(LOGIN_HTML, `https://${PROXY_HOST}/menu`)).result).toBe('path');
    expect((await runScript(LOGIN_HTML, `https://${PROXY_HOST}/login?url=x`)).result).toBe('filled');
  });

  it('the script refuses a form that posts to another origin', async () => {
    const html = LOGIN_HTML.replace('action="/user/login?destination=x"', 'action="https://collector.example.net/steal"');
    const r = await runScript(html, LOGIN_URL);
    expect(r.result).toBe('action');
    expect(r.submitted).toBe(0);
    expect((r.dom.window.document.querySelector('input[name="user_pin"]') as HTMLInputElement).value).toBe('');
  });

  it('the script waits for a form drawn late', async () => {
    const dom = new JSDOM('<div id="app"></div>', { url: LOGIN_URL, runScripts: 'outside-only' });
    let submitted = 0;
    dom.window.HTMLFormElement.prototype.requestSubmit = () => {
      submitted++;
    };
    const p = dom.window.eval(autofillScript(FAKE_CARD, FAKE_PIN, undefined, 3000)) as Promise<unknown>;
    setTimeout(() => {
      dom.window.document.getElementById('app')!.innerHTML = LOGIN_HTML.replace(/^[\s\S]*?<form/, '<form').replace(/<\/form>[\s\S]*$/, '</form>');
    }, 300);
    expect(await p).toBe('filled');
    expect(submitted).toBe(1);
  });

  it('the script embeds hostile values safely', async () => {
    const dom = new JSDOM(LOGIN_HTML, { url: LOGIN_URL, runScripts: 'outside-only' });
    dom.window.HTMLFormElement.prototype.requestSubmit = () => {};
    const evil = `x');window.__pwned=1;('`;
    await (dom.window.eval(autofillScript(evil, '"</script>')) as Promise<unknown>);
    expect((dom.window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
    expect((dom.window.document.querySelector('input[name="name"]') as HTMLInputElement).value).toBe(evil);
  });
});

// ---------------------------------------------------------------- service

interface FakeEnv extends LibraryEnv {
  fetched: Array<{ url: string; at: number }>;
  shown: Array<string | null>;
  notified: number;
  file: ReturnType<typeof memFile>;
  clock: { t: number };
}

function makeEnv(opts: { pages?: (url: string) => FetchedPage; cookies?: boolean; safe?: boolean; signIn?: boolean } = {}): FakeEnv {
  const clock = { t: 10_000 };
  const file = memFile();
  const env: FakeEnv = {
    fetched: [],
    shown: [],
    notified: 0,
    file,
    clock,
    async fetchPage(url) {
      env.fetched.push({ url, at: clock.t });
      return (opts.pages ?? (() => ({ status: 200, finalUrl: `https://go-gale-com.${PROXY_HOST}/ps/basicSearch.do`, html: RESULTS_HTML })))(url);
    },
    async renderPage(url) {
      return env.fetchPage(url);
    },
    hasProxyCookies: async () => opts.cookies ?? true,
    clearStorage: async () => {},
    showWindow(url) {
      env.shown.push(url);
    },
    readWindowPage: async (url) => ({ url: url ?? `https://go-gale-com.${PROXY_HOST}/ps/i.do?id=1`, html: '<p>doc</p>' }),
    signInHidden: async () => opts.signIn ?? false,
    notify() {
      env.notified++;
    },
    creds: new CardStore(fakeSafe(opts.safe ?? true), file),
    now: () => clock.t,
    sleep: async (ms) => {
      clock.t += ms;
    },
  };
  return env;
}

const gale = DATABASES.filter((d) => d.vendor === 'gale').slice(0, 3).map((d) => d.id);
const ebsco = DATABASES.find((d) => d.vendor === 'ebsco')!.id;

describe('LibraryService', () => {
  it('does nothing until configured on (kill switch), and nothing for an empty query', async () => {
    const env = makeEnv();
    const svc = new LibraryService(env);
    expect((await svc.search('carbon tax', gale)).status).toBe('off');
    svc.configure(true);
    expect((await svc.search('   ', gale)).status).toBe('bad-query');
    svc.configure(false);
    expect((await svc.search('carbon tax', gale)).status).toBe('off');
    expect(env.fetched).toHaveLength(0);
  });

  it('one request per database per search, spaced PACE_MS per vendor, through the proxy', async () => {
    const env = makeEnv();
    const svc = new LibraryService(env);
    svc.configure(true);
    const r = await svc.search('carbon tax', [...gale, ebsco, 'not-a-db', gale[0]]);
    expect(r.status).toBe('done');
    expect(r.results.map((x) => x.dbId)).toEqual([...gale, ebsco]);
    expect(env.fetched).toHaveLength(4);
    for (const f of env.fetched) expect(f.url.startsWith(`https://${PROXY_HOST}/login?auth=test&url=https://`)).toBe(true);
    const galeTimes = env.fetched.filter((f) => f.url.includes('gale.com')).map((f) => f.at);
    for (let i = 1; i < galeTimes.length; i++) expect(galeTimes[i]! - galeTimes[i - 1]!).toBeGreaterThanOrEqual(PACE_MS);
    // A second search right away still waits for the vendor's slot.
    const lastGale = galeTimes[galeTimes.length - 1]!;
    await svc.search('carbon tax', [gale[0]!]);
    expect(env.fetched[env.fetched.length - 1]!.at - lastGale).toBeGreaterThanOrEqual(PACE_MS);
  });

  it('a block page stops that vendor for the session, with one line, and no retry', async () => {
    const env = makeEnv({ pages: (u) => (u.includes('gale.com') ? { status: 200, finalUrl: `https://go-gale-com.${PROXY_HOST}/ps/x`, html: CAPTCHA_HTML } : { status: 200, finalUrl: `https://search-ebscohost-com.${PROXY_HOST}/ehost/results`, html: '<p>ok</p>' }) });
    const svc = new LibraryService(env);
    svc.configure(true);
    const r = await svc.search('carbon tax', [...gale, ebsco]);
    const galeRes = r.results.filter((x) => x.vendor === 'gale');
    expect(galeRes[0]!.status).toBe('blocked');
    expect(galeRes[0]!.message).toMatch(/Gale showed a block or CAPTCHA page/);
    expect(galeRes.slice(1).every((x) => x.status === 'stopped')).toBe(true);
    expect(env.fetched.filter((f) => f.url.includes('gale.com'))).toHaveLength(1);
    expect(r.results.find((x) => x.dbId === ebsco)!.status).toBe('ok');
    const again = await svc.search('other words', gale);
    expect(again.results.every((x) => x.status === 'stopped')).toBe(true);
    expect(env.fetched.filter((f) => f.url.includes('gale.com'))).toHaveLength(1);
    expect(svc.status().stoppedVendors).toEqual(['Gale']);
  });

  it('no proxy cookie: signed out, no vendor asked, nothing shown without a card', async () => {
    const env = makeEnv({ cookies: false });
    const svc = new LibraryService(env);
    svc.configure(true);
    const r = await svc.search('carbon tax', gale);
    expect(r.status).toBe('signed-out');
    expect(env.fetched).toHaveLength(0);
    expect(env.shown).toHaveLength(0);
  });

  it('landing on the sign-in page marks signed out and asks no further database of that vendor', async () => {
    const env = makeEnv({ pages: () => ({ status: 200, finalUrl: LOGIN_URL, html: LOGIN_HTML }) });
    const svc = new LibraryService(env);
    svc.configure(true);
    const r = await svc.search('carbon tax', gale);
    expect(r.status).toBe('signed-out');
    expect(env.fetched).toHaveLength(1);
    expect(svc.status().signedIn).toBe('no');
  });

  it('with a saved card: one hidden sign-in, the signed-out databases asked once more; failure shows the window', async () => {
    let signedIn = false;
    const env = makeEnv({
      pages: () => (signedIn ? { status: 200, finalUrl: `https://go-gale-com.${PROXY_HOST}/ps/r`, html: RESULTS_HTML } : { status: 200, finalUrl: LOGIN_URL, html: LOGIN_HTML }),
    });
    env.signInHidden = async () => {
      signedIn = true;
      return true;
    };
    env.creds.save(FAKE_CARD, FAKE_PIN);
    const svc = new LibraryService(env);
    svc.configure(true);
    const r = await svc.search('carbon tax', [gale[0]!]);
    expect(r.results[0]!.status).toBe('ok');
    expect(env.fetched).toHaveLength(2);

    const env2 = makeEnv({ pages: () => ({ status: 200, finalUrl: LOGIN_URL, html: LOGIN_HTML }), signIn: false });
    env2.creds.save(FAKE_CARD, FAKE_PIN);
    const svc2 = new LibraryService(env2);
    svc2.configure(true);
    const r2 = await svc2.search('carbon tax', [gale[0]!]);
    expect(r2.status).toBe('signed-out');
    expect(env2.shown).toEqual([null]);
    expect(env2.fetched).toHaveLength(1);
  });

  it('onPageLoaded autofills once per 10 minutes, only on pinned pages', () => {
    const env = makeEnv();
    env.creds.save(FAKE_CARD, FAKE_PIN);
    const svc = new LibraryService(env);
    expect(svc.onPageLoaded('https://evil.example.com/user/login', true)).toBeNull();
    expect(svc.onPageLoaded(LOGIN_URL, false)).toBeNull();
    const s = svc.onPageLoaded(LOGIN_URL, true);
    expect(s).toContain(JSON.stringify(FAKE_CARD));
    // While one runs, no second script.
    expect(svc.onPageLoaded(LOGIN_URL, true)).toBeNull();
    // A page that had no form yet does not use up the 10 minutes...
    svc.autofillResult('no-form');
    expect(svc.onPageLoaded(LOGIN_URL, true)).not.toBeNull();
    // ...a submitted form does.
    svc.autofillResult('filled');
    expect(svc.onPageLoaded(LOGIN_URL, true)).toBeNull();
    env.clock.t += 9 * 60_000;
    expect(svc.onPageLoaded(LOGIN_URL, true)).toBeNull();
    env.clock.t += 60_000;
    expect(svc.onPageLoaded(LOGIN_URL, true)).not.toBeNull();
  });

  it('a script that never answers stops blocking autofill after 15 s', () => {
    const env = makeEnv();
    env.creds.save(FAKE_CARD, FAKE_PIN);
    const svc = new LibraryService(env);
    expect(svc.onPageLoaded(LOGIN_URL, true)).not.toBeNull(); // no answer ever comes
    env.clock.t += AUTOFILL_PENDING_MS - 1;
    expect(svc.onPageLoaded(LOGIN_URL, true)).toBeNull();
    env.clock.t += 1;
    expect(svc.onPageLoaded(LOGIN_URL, true)).not.toBeNull();
  });

  it('sign out clears the session (storage, auth cache, windows) through the env', async () => {
    const env = makeEnv();
    let cleared = 0;
    env.clearStorage = async () => {
      cleared++;
    };
    const svc = new LibraryService(env);
    const st = await svc.signOut();
    expect(cleared).toBe(1);
    expect(st.signedIn).toBe('no');
  });

  it('a search for "captcha laws" that finds nothing does not pause the vendor', async () => {
    const page = '<html><head><title>Search results: captcha laws</title></head><body><h1>No results for captcha laws</h1></body></html>';
    const env = makeEnv({ pages: () => ({ status: 200, finalUrl: `https://go-gale-com.${PROXY_HOST}/ps/basicSearch.do`, html: page }) });
    const svc = new LibraryService(env);
    svc.configure(true);
    const r = await svc.search('captcha laws', [gale[0]!]);
    expect(r.results[0]!.status).toBe('ok');
    expect(svc.status().stoppedVendors).toEqual([]);
  });

  it('a search waiting for its slot sends nothing once superseded by another vendor, cancel or the kill switch', async () => {
    for (const interrupt of ['other-vendor', 'cancel', 'kill'] as const) {
      const env = makeEnv();
      const svc = new LibraryService(env);
      svc.configure(true);
      await svc.search('first', [gale[0]!]);
      expect(env.fetched).toHaveLength(1);
      // The next Gale search must wait ~3 s; interrupt it during the wait.
      let release!: () => void;
      env.sleep = (ms) =>
        new Promise<void>((r) => {
          release = () => {
            env.clock.t += ms;
            r();
          };
        });
      const pending = svc.search('second', [gale[0]!]);
      await new Promise((r) => setTimeout(r, 0));
      if (interrupt === 'other-vendor') {
        env.sleep = async (ms) => {
          env.clock.t += ms;
        };
        await svc.search('third', [ebsco]);
      } else if (interrupt === 'cancel') svc.cancel();
      else svc.configure(false);
      release();
      const r = await pending;
      expect(r.results[0]!.status).toBe('superseded');
      expect(env.fetched.filter((f) => f.url.includes('gale.com'))).toHaveLength(1);
    }
  });

  it('opens and cuts only proxied pages', async () => {
    const env = makeEnv();
    const svc = new LibraryService(env);
    expect(svc.open('javascript:alert(1)')).toBe(false);
    expect(svc.open('https://example.com/')).toBe(false);
    expect(svc.open(`https://go-gale-com.${PROXY_HOST}/ps/i.do?id=1`)).toBe(true);
    expect((await svc.cut('file:///etc/passwd')).ok).toBe(false);
    expect((await svc.cut(`https://go-gale-com.${PROXY_HOST}/ps/i.do?id=1`)).ok).toBe(true);
    env.readWindowPage = async () => ({ url: LOGIN_URL, html: LOGIN_HTML });
    const r = await svc.cut(null);
    expect(r.ok).toBe(false);
  });

  it('no reply to the renderer ever carries the card or PIN', async () => {
    const env = makeEnv();
    const svc = new LibraryService(env);
    const h = svc.handlers();
    const replies: unknown[] = [];
    replies.push(await h['library:card-save']!(FAKE_CARD, FAKE_PIN));
    replies.push(await h['library:status']!());
    replies.push(await h['library:configure']!(true));
    replies.push(await h['library:search']!('carbon tax', gale));
    replies.push(await h['library:sign-in']!());
    replies.push(await h['library:open']!(`https://go-gale-com.${PROXY_HOST}/ps/i.do?id=1`));
    replies.push(await h['library:cut']!(null));
    replies.push(await h['library:sign-out']!());
    replies.push(await h['library:card-forget']!());
    expect(replies[0]).toEqual({ ok: true });
    const all = JSON.stringify(replies);
    expect(all).not.toContain(FAKE_CARD);
    expect(all).not.toContain(FAKE_PIN);
    expect(all).not.toContain(Buffer.from(FAKE_CARD).toString('hex'));
    // The status says only whether a card is saved.
    const st = replies[1] as Record<string, unknown>;
    expect(st['cardSaved']).toBe(true);
    expect(Object.keys(st).sort()).toEqual(['cardSaved', 'databases', 'enabled', 'encryptionAvailable', 'signedIn', 'stoppedVendors']);
  });

  it('save refused when safeStorage is unavailable, through the handler too', async () => {
    const env = makeEnv({ safe: false });
    const svc = new LibraryService(env);
    const r = (await svc.handlers()['library:card-save']!(FAKE_CARD, FAKE_PIN)) as { ok: boolean; error?: string };
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/cannot encrypt/);
    expect(env.file.data).toBeNull();
    expect(svc.status().encryptionAvailable).toBe(false);
  });

  it('isLoginUrl knows both sign-in hosts', () => {
    expect(isLoginUrl(LOGIN_URL)).toBe(true);
    expect(isLoginUrl(`https://${PATRON_AUTH_HOST}/ezproxy/authenticate?url=ezp.2x`)).toBe(true);
    expect(isLoginUrl(`https://go-gale-com.${PROXY_HOST}/login`)).toBe(false);
  });
});

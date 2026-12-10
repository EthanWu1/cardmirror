/**
 * The browser-extension bridge ("Cut to CardMirror").
 *
 * A tiny HTTP server the CardMirror browser extension talks to. It is OFF
 * until the user turns on Settings > Browser extension, and even then:
 *
 *   - it listens on 127.0.0.1 only (a preferred port, then a few fallbacks);
 *   - the Host header must name 127.0.0.1 / localhost on that port (no DNS
 *     rebinding), and the Origin must be a browser extension's
 *     (chrome-extension://…, which Edge uses too);
 *   - pairing: the app shows a code like "123-456-2" (six digits, then the
 *     listening port's place in the port list, so the extension pairs with
 *     this port only); the extension sends the six digits once and gets back
 *     a random 256-bit signing key. There is no bearer token;
 *   - the extension checks the app first: POST /hello with a nonce, answered
 *     with HMAC-SHA256(key, "nonce:port");
 *   - every other request is signed: X-CM-Ts, X-CM-Nonce and X-CM-Sig =
 *     HMAC-SHA256(key, method, path, port, ts, nonce, SHA-256 of the body),
 *     compared in constant time; ts within 60 s; each nonce accepted once
 *     (a bounded replay cache); and it must come from the origin that paired;
 *   - bodies are JSON only, capped at 2 MB, and checked against a strict
 *     schema (unknown fields are refused);
 *   - requests are rate limited; there is no CORS wildcard and no endpoint
 *     that reads anything from disk.
 *
 * Endpoints: POST /pair, POST /hello (challenge), POST /status, POST /cards,
 * POST /preview (the cite and body the app would build, nothing filed),
 * POST /duplicate-check. The key is returned once, by /pair, and is never
 * echoed or logged after that.
 *
 * This file has no Electron import, so it is tested directly
 * (tests/desktop/ext-bridge.test.ts); ext-bridge-ipc.ts wires it to the app.
 */

import * as http from 'node:http';
import { createHash, createHmac, randomBytes as nodeRandomBytes, randomInt, timingSafeEqual } from 'node:crypto';

/** The preferred port, then the fallbacks (the extension tries them in order). */
export const BRIDGE_PORTS: readonly number[] = [47821, 47822, 47823, 47824, 47825];
export const MAX_BODY_BYTES = 2 * 1024 * 1024;
export const CODE_TTL_MS = 10 * 60 * 1000;
export const MAX_CODE_ATTEMPTS = 5;
/** Requests per minute, all endpoints together; and /pair alone. */
export const RATE_LIMIT_PER_MIN = 120;
export const PAIR_RATE_LIMIT_PER_MIN = 10;

// ---------------------------------------------------------------- payloads

export type CardTarget = 'inbox' | 'document';

export interface PagePayload {
  url: string;
  canonicalUrl: string;
  title: string;
  /** Head meta tags as [name-or-property, content] pairs. */
  meta: Array<[string, string]>;
  /** Raw JSON-LD script texts. */
  jsonLd: string[];
  /** The page number the user typed (PDFs), or ''. */
  pageNumber: string;
  isPdf: boolean;
}

/** A cite the user edited in the extension: the text and the part that
 *  gets the cite mark. */
export interface CiteEdit {
  text: string;
  markFrom: number;
  markTo: number;
}

export interface CardSelection {
  /** The selection (after the clean-up the user saw and kept);
   *  paragraphs separated by newlines. */
  text: string;
  /** A few paragraphs before / after the selection (optional context). */
  before: string[];
  after: string[];
  /** The tag line the user typed. Optional. */
  tag?: string;
  /** The cite as the user edited it; absent: the app writes it. */
  cite?: CiteEdit;
}

export interface CardsPayload {
  target: CardTarget;
  page: PagePayload;
  cards: CardSelection[];
  /** A heading to put the cards under (current document). Optional. */
  heading?: string;
}

/** POST /preview: what the card will look like, before it is sent. */
export interface PreviewQuery {
  page: PagePayload;
  text: string;
}

export interface PreviewAnswer {
  cite: CiteEdit;
  /** The body as the app will file it, one paragraph each. */
  paragraphs: string[];
  /** The site's name. */
  site: string;
}

/** The page's byline and author-bio text ride in `meta` as ["cm:byline",
 *  text] and ["cm:bio", text] pairs (the app's reader takes them there);
 *  these caps apply to them. */
export const RAW_META_CAPS = { bylines: 20, bylineLen: 300, authorBio: 10, authorBioLen: 1500 } as const;
export const MAX_CITE_LEN = 5000;
export const MAX_TAG_LEN = 2000;
export const MAX_HEADING_LEN = 300;

export interface DuplicateQuery {
  url: string;
  doi: string;
}

export interface DuplicateAnswer {
  duplicate: boolean;
  where: 'inbox' | 'document' | '';
}

type Check<T> = { ok: true; value: T } | { ok: false; error: string };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Only `allowed` (all required) and `optional` fields; nothing else. */
function onlyKeys(o: Record<string, unknown>, allowed: readonly string[], where: string, optional: readonly string[] = []): string | null {
  for (const k of Object.keys(o)) if (!allowed.includes(k) && !optional.includes(k)) return `${where}: unknown field "${k.slice(0, 40)}"`;
  for (const k of allowed) if (!(k in o)) return `${where}: missing "${k}"`;
  return null;
}

function str(v: unknown, max: number, where: string, min = 0): string | { error: string } {
  if (typeof v !== 'string') return { error: `${where}: not a string` };
  if (v.length > max) return { error: `${where}: too long` };
  if (v.length < min) return { error: `${where}: empty` };
  return v;
}

/** An http(s) address (or '' when `allowEmpty`). */
export function isWebUrl(v: string): boolean {
  if (!/^https?:\/\//i.test(v)) return false;
  try {
    const u = new URL(v);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function strList(v: unknown, maxItems: number, maxLen: number, where: string): string[] | { error: string } {
  if (!Array.isArray(v)) return { error: `${where}: not a list` };
  if (v.length > maxItems) return { error: `${where}: too many items` };
  const out: string[] = [];
  for (const item of v) {
    const s = str(item, maxLen, where);
    if (typeof s !== 'string') return s;
    out.push(s);
  }
  return out;
}

const err = (e: string): { ok: false; error: string } => ({ ok: false, error: e });

/** A cite edit: text, and a mark inside it. */
function validateCite(v: unknown): Check<CiteEdit> {
  if (!isObj(v)) return err('card.cite: not an object');
  const k = onlyKeys(v, ['text', 'markFrom', 'markTo'], 'card.cite');
  if (k) return err(k);
  const text = str(v['text'], MAX_CITE_LEN, 'card.cite.text', 1);
  if (typeof text !== 'string') return err(text.error);
  const from = v['markFrom'];
  const to = v['markTo'];
  if (!Number.isInteger(from) || !Number.isInteger(to)) return err('card.cite: mark must be whole numbers');
  if ((from as number) < 0 || (to as number) < (from as number) || (to as number) > text.length) return err('card.cite: mark outside the text');
  return { ok: true, value: { text, markFrom: from as number, markTo: to as number } };
}

function validateCard(c: unknown): Check<CardSelection> {
  if (!isObj(c)) return err('cards: each item must be an object');
  const ck = onlyKeys(c, ['text', 'before', 'after'], 'card', ['tag', 'cite']);
  if (ck) return err(ck);
  const text = str(c['text'], 100_000, 'card.text', 1);
  if (typeof text !== 'string') return err(text.error);
  if (!text.trim()) return err('card.text: empty');
  const before = strList(c['before'], 5, 20_000, 'card.before');
  if (!Array.isArray(before)) return err(before.error);
  const after = strList(c['after'], 5, 20_000, 'card.after');
  if (!Array.isArray(after)) return err(after.error);
  const out: CardSelection = { text, before, after };
  if ('tag' in c) {
    const tag = str(c['tag'], MAX_TAG_LEN, 'card.tag');
    if (typeof tag !== 'string') return err(tag.error);
    if (tag.trim()) out.tag = tag;
  }
  if ('cite' in c) {
    const cite = validateCite(c['cite']);
    if (!cite.ok) return cite;
    out.cite = cite.value;
  }
  return { ok: true, value: out };
}

export function validateCardsPayload(raw: unknown): Check<CardsPayload> {
  if (!isObj(raw)) return err('body: not an object');
  const top = onlyKeys(raw, ['target', 'page', 'cards'], 'body', ['heading']);
  if (top) return err(top);
  if (raw['target'] !== 'inbox' && raw['target'] !== 'document') return err('target: must be "inbox" or "document"');
  const page = validatePage(raw['page']);
  if (!page.ok) return page;
  const cardsRaw = raw['cards'];
  if (!Array.isArray(cardsRaw) || cardsRaw.length < 1 || cardsRaw.length > 50) return err('cards: 1 to 50 selections');
  const cards: CardSelection[] = [];
  for (const c of cardsRaw) {
    const v = validateCard(c);
    if (!v.ok) return v;
    cards.push(v.value);
  }
  const out: CardsPayload = { target: raw['target'], page: page.value, cards };
  if ('heading' in raw) {
    const h = str(raw['heading'], MAX_HEADING_LEN, 'heading');
    if (typeof h !== 'string') return err(h.error);
    if (/[\r\n]/.test(h)) return err('heading: one line');
    if (h.trim()) out.heading = h.trim();
  }
  return { ok: true, value: out };
}

export function validatePreviewBody(raw: unknown): Check<PreviewQuery> {
  if (!isObj(raw)) return err('body: not an object');
  const k = onlyKeys(raw, ['page', 'text'], 'body');
  if (k) return err(k);
  const page = validatePage(raw['page']);
  if (!page.ok) return page;
  const text = str(raw['text'], 100_000, 'text', 1);
  if (typeof text !== 'string') return err(text.error);
  if (!text.trim()) return err('text: empty');
  return { ok: true, value: { page: page.value, text } };
}

/** The app's preview answer, checked before it leaves (caps, shape). */
export function validatePreviewAnswer(raw: unknown): Check<PreviewAnswer> {
  if (!isObj(raw)) return err('answer: not an object');
  const k = onlyKeys(raw, ['cite', 'paragraphs', 'site'], 'answer');
  if (k) return err(k);
  const cite = validateCite(raw['cite']);
  if (!cite.ok) return cite;
  const paragraphs = strList(raw['paragraphs'], 5000, 100_000, 'answer.paragraphs');
  if (!Array.isArray(paragraphs)) return err(paragraphs.error);
  const site = str(raw['site'], 200, 'answer.site');
  if (typeof site !== 'string') return err(site.error);
  return { ok: true, value: { cite: cite.value, paragraphs, site } };
}

function validatePage(p: unknown): Check<PagePayload> {
  if (!isObj(p)) return err('page: not an object');
  const pk = onlyKeys(p, ['url', 'canonicalUrl', 'title', 'meta', 'jsonLd', 'pageNumber', 'isPdf'], 'page');
  if (pk) return err(pk);
  const url = str(p['url'], 4096, 'page.url', 1);
  if (typeof url !== 'string') return err(url.error);
  if (!isWebUrl(url)) return err('page.url: not an http(s) address');
  const canonicalUrl = str(p['canonicalUrl'], 4096, 'page.canonicalUrl');
  if (typeof canonicalUrl !== 'string') return err(canonicalUrl.error);
  if (canonicalUrl && !isWebUrl(canonicalUrl)) return err('page.canonicalUrl: not an http(s) address');
  const title = str(p['title'], 1000, 'page.title');
  if (typeof title !== 'string') return err(title.error);
  const pageNumber = str(p['pageNumber'], 20, 'page.pageNumber');
  if (typeof pageNumber !== 'string') return err(pageNumber.error);
  if (!/^[\w .,–-]*$/.test(pageNumber)) return err('page.pageNumber: unexpected characters');
  if (typeof p['isPdf'] !== 'boolean') return err('page.isPdf: not a boolean');
  const metaRaw = p['meta'];
  if (!Array.isArray(metaRaw) || metaRaw.length > 400) return err('page.meta: not a list of at most 400 pairs');
  const meta: Array<[string, string]> = [];
  for (const pair of metaRaw) {
    if (!Array.isArray(pair) || pair.length !== 2) return err('page.meta: each item must be [name, content]');
    const n = str(pair[0], 200, 'page.meta name');
    const c = str(pair[1], 5000, 'page.meta content');
    if (typeof n !== 'string') return err(n.error);
    if (typeof c !== 'string') return err(c.error);
    meta.push([n, c]);
  }
  // Byline and bio text: their own, tighter caps.
  // Any case: the reader may match names case-insensitively.
  const bylines = meta.filter(([n]) => n.trim().toLowerCase() === 'cm:byline');
  const bios = meta.filter(([n]) => n.trim().toLowerCase() === 'cm:bio');
  if (bylines.length > RAW_META_CAPS.bylines) return err('page.meta: too many cm:byline');
  if (bylines.some(([, c]) => c.length > RAW_META_CAPS.bylineLen)) return err('page.meta: cm:byline too long');
  if (bios.length > RAW_META_CAPS.authorBio) return err('page.meta: too many cm:bio');
  if (bios.some(([, c]) => c.length > RAW_META_CAPS.authorBioLen)) return err('page.meta: cm:bio too long');
  const jsonLd = strList(p['jsonLd'], 10, 200_000, 'page.jsonLd');
  if (!Array.isArray(jsonLd)) return err(jsonLd.error);
  return { ok: true, value: { url, canonicalUrl, title, meta, jsonLd, pageNumber, isPdf: p['isPdf'] } };
}

export function validatePairBody(raw: unknown): Check<{ code: string }> {
  if (!isObj(raw)) return err('body: not an object');
  const k = onlyKeys(raw, ['code'], 'body');
  if (k) return err(k);
  const code = raw['code'];
  if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return err('code: six digits');
  return { ok: true, value: { code } };
}

export function validateHelloBody(raw: unknown): Check<{ nonce: string }> {
  if (!isObj(raw)) return err('body: not an object');
  const k = onlyKeys(raw, ['nonce'], 'body');
  if (k) return err(k);
  const nonce = raw['nonce'];
  if (typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{22,86}$/.test(nonce)) return err('nonce: 16 to 64 random bytes, base64url');
  return { ok: true, value: { nonce } };
}

/** HMAC-SHA256(proofKey, `<nonce>:<port>`), hex. */
export function helloProof(proofKeyB64: string, nonce: string, port: number): string {
  return createHmac('sha256', Buffer.from(proofKeyB64, 'base64url')).update(`${nonce}:${port}`, 'utf8').digest('hex');
}

/** "123-456-2": the code, then the port's index in the port list (0 when unknown). */
export function pairingCodeDisplay(code: string, portIndex: number): string {
  return `${code.slice(0, 3)}-${code.slice(3)}-${Math.max(0, portIndex)}`;
}

export function validateDuplicateBody(raw: unknown): Check<DuplicateQuery> {
  if (!isObj(raw)) return err('body: not an object');
  const k = onlyKeys(raw, ['url', 'doi'], 'body');
  if (k) return err(k);
  const url = str(raw['url'], 4096, 'url', 1);
  if (typeof url !== 'string') return err(url.error);
  if (!isWebUrl(url)) return err('url: not an http(s) address');
  const doi = str(raw['doi'], 300, 'doi');
  if (typeof doi !== 'string') return err(doi.error);
  return { ok: true, value: { url, doi } };
}

// ---------------------------------------------------------------- checks

/** A browser extension's origin: chrome-extension://<id> (Chrome and Edge),
 *  or extension://<id>. Anything else (a web page, no Origin) is refused. */
export function isExtensionOrigin(origin: string | undefined): boolean {
  return typeof origin === 'string' && /^(?:chrome-extension|extension):\/\/[a-z0-9]{1,64}$/.test(origin);
}

/** The Host header must name the loopback address on our own port. */
export function isLoopbackHost(host: string | undefined, port: number): boolean {
  if (typeof host !== 'string') return false;
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

export const sha256 = (s: string): Buffer => createHash('sha256').update(s, 'utf8').digest();

/** How far a signed request's timestamp may be from now. */
export const SIGNATURE_WINDOW_MS = 60_000;
export const MAX_SEEN_NONCES = 5000;

/** What a request signature covers: method, path, port, time, nonce and
 *  the body's SHA-256. */
export function signingString(method: string, path: string, port: number, ts: string, nonce: string, body: string): string {
  return [method.toUpperCase(), path, String(port), ts, nonce, sha256(body).toString('hex')].join('\n');
}

/** HMAC-SHA256(proofKey, signingString), hex. */
export function requestSignature(proofKeyB64: string, method: string, path: string, port: number, ts: string, nonce: string, body: string): string {
  return createHmac('sha256', Buffer.from(proofKeyB64, 'base64url')).update(signingString(method, path, port, ts, nonce, body), 'utf8').digest('hex');
}

/** Constant-time compare of two hex digests. */
export function hexEqual(a: string, b: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(a) || !/^[0-9a-f]{64}$/.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

/** A sliding one-minute window. */
export class RateLimiter {
  private hits: number[] = [];
  constructor(
    private readonly perMinute: number,
    private readonly now: () => number = Date.now,
  ) {}
  take(): boolean {
    const t = this.now();
    this.hits = this.hits.filter((h) => t - h < 60_000);
    if (this.hits.length >= this.perMinute) return false;
    this.hits.push(t);
    return true;
  }
}

/** Add `p` to the waiting queue, then drop the oldest until it is within
 *  both caps (count, and total JSON bytes). The newest payload always stays. */
export function queueWithCaps(queue: CardsPayload[], p: CardsPayload, maxCount: number, maxBytes: number): void {
  queue.push(p);
  const size = (x: CardsPayload): number => Buffer.byteLength(JSON.stringify(x), 'utf8');
  let total = queue.reduce((n, x) => n + size(x), 0);
  while (queue.length > 1 && (queue.length > maxCount || total > maxBytes)) total -= size(queue.shift()!);
}

// ---------------------------------------------------------------- the bridge

export interface StoredPairing {
  /** The pairing key (base64url, 32 bytes), given to the extension once at
   *  pairing. No bearer token exists: the extension signs every request
   *  with HMAC-SHA256(key, method, path, port, time, nonce, body hash), and
   *  the app answers a /hello challenge with HMAC-SHA256(key, nonce:port) so
   *  the extension can tell the paired app from any other local server
   *  before sending anything. */
  proofKey: string;
  /** The extension origin that paired. */
  origin: string;
  pairedAt: number;
}

export interface BridgeDeps {
  version: string;
  loadPairing(): StoredPairing | null;
  savePairing(p: StoredPairing | null): void;
  deliver(payload: CardsPayload): void;
  duplicateCheck(q: DuplicateQuery): Promise<DuplicateAnswer>;
  /** The card as the app would build it (cite in the user's style, the
   *  body's paragraphs); null when no window can answer. */
  preview?(q: PreviewQuery): Promise<PreviewAnswer | null>;
  /** Told whenever the pairing changes (so Settings can refresh). */
  onChange?(): void;
  now?: () => number;
  randomBytes?: (n: number) => Buffer;
  randomCode?: () => string;
}

export interface BridgeRequest {
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  /** The raw body ('' for none); null when it was over the cap. */
  body: string | null;
}

export interface BridgeResponse {
  status: number;
  body: Record<string, unknown>;
}

export interface BridgeStatus {
  running: boolean;
  port: number | null;
  paired: boolean;
  pairedAt: number | null;
  code: string | null;
  codeExpiresAt: number | null;
  /** The code as the user types it: six digits and the port's place in the
   *  port list ("123-456-2"), so the extension pairs only with this port. */
  codeDisplay: string | null;
}

const json = (status: number, body: Record<string, unknown>): BridgeResponse => ({ status, body });

export class ExtBridge {
  private server: http.Server | null = null;
  private port: number | null = null;
  private pairing: StoredPairing | null;
  private code: { code: string; expiresAt: number; attempts: number } | null = null;
  /** The listening port's place in the port list (the code's last digit). */
  private portIndex = 0;
  private libraryPrefix = '';
  /** Whether the user wants it listening (the last start or stop asked). */
  private wanted = false;
  /** Starts and stops, one after another. */
  private lifecycle: Promise<unknown> = Promise.resolve();
  /** Nonces of accepted signed requests, with when they were seen. */
  private readonly seen = new Map<string, number>();
  private readonly limiter: RateLimiter;
  private readonly pairLimiter: RateLimiter;
  private readonly now: () => number;

  constructor(private readonly deps: BridgeDeps) {
    this.now = deps.now ?? Date.now;
    this.limiter = new RateLimiter(RATE_LIMIT_PER_MIN, this.now);
    this.pairLimiter = new RateLimiter(PAIR_RATE_LIMIT_PER_MIN, this.now);
    this.pairing = deps.loadPairing();
  }

  status(): BridgeStatus {
    const code = this.code && this.code.expiresAt > this.now() ? this.code : null;
    return {
      running: !!this.server,
      port: this.port,
      paired: !!this.pairing,
      pairedAt: this.pairing?.pairedAt ?? null,
      code: code?.code ?? null,
      codeExpiresAt: code?.expiresAt ?? null,
      codeDisplay: code && this.port !== null ? pairingCodeDisplay(code.code, this.portIndex) : null,
    };
  }

  /** A fresh pairing code: six digits, valid 10 minutes, 5 tries. */
  newCode(): { code: string; expiresAt: number } {
    const code = this.deps.randomCode ? this.deps.randomCode() : String(randomInt(0, 1_000_000)).padStart(6, '0');
    this.code = { code, expiresAt: this.now() + CODE_TTL_MS, attempts: 0 };
    this.deps.onChange?.();
    return { code, expiresAt: this.code.expiresAt };
  }

  /** The Research panel's library sign-in link (setting researchLibraryPrefix),
   *  given to the paired extension by the signed /status. */
  setLibraryPrefix(prefix: string): void {
    const p = prefix.trim();
    this.libraryPrefix = p.length <= 500 && /^https?:\/\/[^\s<>"]+$/i.test(p) ? p : '';
  }

  /** Forget the paired extension (its key stops working at once). */
  revoke(): void {
    this.pairing = null;
    this.deps.savePairing(null);
    this.deps.onChange?.();
  }

  /** The request handler, free of sockets (the server below feeds it). */
  async handle(req: BridgeRequest): Promise<BridgeResponse> {
    const origin = req.headers['origin'];
    if (!isExtensionOrigin(origin)) return json(403, { error: 'origin' });
    if (this.port !== null && !isLoopbackHost(req.headers['host'], this.port)) return json(403, { error: 'host' });
    if (!this.limiter.take()) return json(429, { error: 'rate-limited' });
    if (req.body === null) return json(413, { error: 'too-large' });

    const route = `${req.method.toUpperCase()} ${req.path}`;
    const known = ['POST /pair', 'POST /hello', 'POST /status', 'POST /cards', 'POST /preview', 'POST /duplicate-check'];
    if (!known.includes(route)) return json(404, { error: 'not-found' });

    let parsed: unknown = undefined;
    if (req.method.toUpperCase() === 'POST') {
      const ct = (req.headers['content-type'] ?? '').toLowerCase();
      if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/.test(ct.trim())) return json(415, { error: 'json-only' });
      try {
        parsed = JSON.parse(req.body);
      } catch {
        return json(400, { error: 'bad-json' });
      }
    }

    if (route === 'POST /pair') return this.pair(parsed, origin!);
    if (route === 'POST /hello') return this.hello(parsed, origin!);

    // Everything else must be signed with the pairing key, from the origin that paired.
    const auth = this.checkSignature(req, origin!);
    if (auth !== 'ok') return json(401, { error: auth, app: 'CardMirror', paired: !!this.pairing });

    if (route === 'POST /status') return json(200, { app: 'CardMirror', version: this.deps.version, paired: true, libraryPrefix: this.libraryPrefix });
    if (route === 'POST /cards') {
      const v = validateCardsPayload(parsed);
      if (!v.ok) return json(400, { error: 'schema', detail: v.error });
      this.deps.deliver(v.value);
      return json(200, { ok: true, accepted: v.value.cards.length });
    }
    if (route === 'POST /preview') {
      const v = validatePreviewBody(parsed);
      if (!v.ok) return json(400, { error: 'schema', detail: v.error });
      let answer: unknown = null;
      try {
        answer = this.deps.preview ? await this.deps.preview(v.value) : null;
      } catch {
        answer = null;
      }
      if (answer === null) return json(503, { error: 'no-window' });
      const a = validatePreviewAnswer(answer);
      if (!a.ok) return json(500, { error: 'internal' });
      return json(200, { cite: a.value.cite, paragraphs: a.value.paragraphs, site: a.value.site });
    }
    const v = validateDuplicateBody(parsed);
    if (!v.ok) return json(400, { error: 'schema', detail: v.error });
    let answer: DuplicateAnswer = { duplicate: false, where: '' };
    try {
      answer = await this.deps.duplicateCheck(v.value);
    } catch {
      /* no answer: not a duplicate as far as we know */
    }
    return json(200, { duplicate: answer.duplicate, where: answer.where });
  }

  private pair(parsed: unknown, origin: string): BridgeResponse {
    if (!this.pairLimiter.take()) return json(429, { error: 'rate-limited' });
    const v = validatePairBody(parsed);
    if (!v.ok) return json(400, { error: 'schema', detail: v.error });
    const c = this.code;
    if (!c || c.expiresAt <= this.now()) return json(403, { error: 'no-code' });
    c.attempts++;
    const a = sha256(v.value.code);
    const b = sha256(c.code);
    if (!timingSafeEqual(a, b)) {
      if (c.attempts >= MAX_CODE_ATTEMPTS) this.code = null;
      this.deps.onChange?.();
      return json(403, { error: 'bad-code' });
    }
    // One use: the code is spent, the new key replaces any earlier pairing.
    this.code = null;
    const proofKey = (this.deps.randomBytes ?? nodeRandomBytes)(32).toString('base64url');
    this.pairing = { proofKey, origin, pairedAt: this.now() };
    this.seen.clear();
    this.deps.savePairing(this.pairing);
    this.deps.onChange?.();
    return json(200, { proofKey, app: 'CardMirror', version: this.deps.version });
  }

  /** ts within the window, a fresh nonce, and the HMAC over the request. */
  private checkSignature(req: BridgeRequest, origin: string): string {
    const p = this.pairing;
    if (!p || p.origin !== origin) return 'unpaired';
    const ts = req.headers['x-cm-ts'] ?? '';
    const nonce = req.headers['x-cm-nonce'] ?? '';
    const sig = (req.headers['x-cm-sig'] ?? '').toLowerCase();
    if (!/^\d{10,16}$/.test(ts) || !/^[A-Za-z0-9_-]{22,86}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(sig)) return 'unsigned';
    const now = this.now();
    if (Math.abs(now - Number(ts)) > SIGNATURE_WINDOW_MS) return 'stale';
    const want = requestSignature(p.proofKey, req.method, req.path, this.port ?? 0, ts, nonce, req.body ?? '');
    if (!hexEqual(want, sig)) return 'bad-signature';
    // Replay: each nonce once within the window (the cache is pruned and bounded).
    for (const [n, at] of this.seen) if (now - at > 2 * SIGNATURE_WINDOW_MS) this.seen.delete(n);
    if (this.seen.has(nonce)) return 'replayed';
    if (this.seen.size >= MAX_SEEN_NONCES) return 'busy';
    this.seen.set(nonce, now);
    return 'ok';
  }

  /** The challenge: no credentials in, a proof out. The proof is empty
   *  unless this app is paired with the calling extension origin. */
  private hello(parsed: unknown, origin: string): BridgeResponse {
    const v = validateHelloBody(parsed);
    if (!v.ok) return json(400, { error: 'schema', detail: v.error });
    const p = this.pairing;
    const proof = p && p.origin === origin && this.port !== null ? helloProof(p.proofKey, v.value.nonce, this.port) : '';
    return json(200, { app: 'CardMirror', proof });
  }

  /** Listen on the first free port of `ports`, on 127.0.0.1 only. Starts and
   *  stops run one at a time, so two windows turning it on bind one port,
   *  and on-then-off ends stopped. */
  start(ports: readonly number[] = BRIDGE_PORTS): Promise<number | null> {
    this.wanted = true;
    return this.serial(() => this.doStart(ports));
  }

  stop(): Promise<void> {
    this.wanted = false;
    return this.serial(() => this.doStop());
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.lifecycle.then(fn, fn);
    this.lifecycle = next.catch(() => undefined);
    return next;
  }

  private async doStart(ports: readonly number[]): Promise<number | null> {
    if (this.server) return this.port;
    if (!this.wanted) return null;
    for (const [i, p] of ports.entries()) {
      const server = http.createServer((req, res) => void this.serve(req, res));
      server.headersTimeout = 10_000;
      server.requestTimeout = 15_000;
      const ok = await new Promise<boolean>((resolve) => {
        server.once('error', () => resolve(false));
        server.listen(p, '127.0.0.1', () => resolve(true));
      });
      if (ok && !this.wanted) {
        // Turned off while we were binding.
        await new Promise<void>((resolve) => server.close(() => resolve()));
        return null;
      }
      if (ok) {
        this.server = server;
        const addr = server.address();
        this.port = typeof addr === 'object' && addr ? addr.port : p;
        this.portIndex = i;
        this.deps.onChange?.();
        return this.port;
      }
      server.close();
    }
    return null;
  }

  private async doStop(): Promise<void> {
    const s = this.server;
    this.server = null;
    this.port = null;
    this.code = null;
    if (s) await new Promise<void>((resolve) => s.close(() => resolve()));
    this.deps.onChange?.();
  }

  private serve(req: http.IncomingMessage, res: http.ServerResponse): void {
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const send = (r: BridgeResponse): void => {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      };
      // Never a wildcard: only the calling extension's own origin.
      if (isExtensionOrigin(origin)) {
        headers['Access-Control-Allow-Origin'] = origin!;
        headers['Vary'] = 'Origin';
      }
      res.writeHead(r.status, headers);
      res.end(JSON.stringify(r.body));
    };
    // A CORS preflight (should the browser send one): extension origins only.
    if (req.method === 'OPTIONS') {
      if (!isExtensionOrigin(origin) || (this.port !== null && !isLoopbackHost(req.headers.host, this.port))) {
        res.writeHead(403);
        res.end();
        return;
      }
      res.writeHead(204, {
        'Access-Control-Allow-Origin': origin!,
        'Access-Control-Allow-Methods': 'GET, POST',
        'Access-Control-Allow-Headers': 'Content-Type, X-CM-Ts, X-CM-Nonce, X-CM-Sig',
        'Access-Control-Allow-Private-Network': 'true',
        'Access-Control-Max-Age': '600',
        Vary: 'Origin',
      });
      res.end();
      return;
    }
    const declared = Number(req.headers['content-length'] ?? '0');
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      send(json(413, { error: 'too-large' }));
      req.destroy();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on('data', (c: Buffer) => {
      if (over) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        // Past the cap: answer and drop the connection instead of reading on.
        over = true;
        chunks.length = 0;
        send(json(413, { error: 'too-large' }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (over) return; // already answered 413
      const headers: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(req.headers)) headers[k] = Array.isArray(v) ? v[0] : v;
      const path = (req.url ?? '/').split('?')[0] ?? '/';
      this.handle({ method: req.method ?? 'GET', path, headers, body: over ? null : Buffer.concat(chunks).toString('utf8') })
        .then(send)
        .catch(() => send(json(500, { error: 'internal' })));
    });
    req.on('error', () => res.destroy());
  }
}

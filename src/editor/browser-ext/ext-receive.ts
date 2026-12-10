/**
 * The renderer side of the browser-extension bridge: turns the bridge on or
 * off with the setting, takes cards when the main process says some are
 * waiting, builds each one (ext-card.ts) and files it in the Research inbox
 * or puts it at the cursor, and answers duplicate checks.
 *
 * Optional: with "Save a Wayback Machine copy" on, the app (never the
 * extension) asks web.archive.org to save the page through the same checked
 * fetch Card from URL uses. The cite styles have no archive-link element, so
 * the copy's address is kept with the inbox card (shown there to copy), and
 * the cite is left as the style writes it.
 */

import type { EditorView } from 'prosemirror-view';
import { settings } from '../settings.js';
import { isLiteBuild } from '../lite.js';
import { showToast } from '../toast.js';
import { insertCardsNear, NOT_EDITABLE_MESSAGE, type InsertResult } from './insert-cards.js';
import { citeMetaForDoi, type Fetcher } from '../card-resolve.js';
import { getSpeechDocResolver } from '../speech-doc-registry.js';
import { buildExtCard, citeFor, metaFromPage, selectionParagraphs, withPage, type CardBuildOptions, type ExtCardsPayload, type ExtPage, type PageMeta } from './ext-card.js';
import { schema } from '../../schema/index.js';
import { newHeadingId } from '../../schema/ids.js';
import { researchInbox, type ResearchItem } from './research-inbox-store.js';
import { docSourceKeys, sourceKeys } from './source-key.js';

export interface ExtBridgeStatus {
  running: boolean;
  port: number | null;
  paired: boolean;
  pairedAt: number | null;
  code: string | null;
  codeExpiresAt: number | null;
  /** "123-456-2": the code plus the port's place in the port list. */
  codeDisplay: string | null;
  folder: string;
  folderExists: boolean;
}

export interface ExtBridgeApi {
  /** libraryPrefix: the Research panel's library sign-in link (setting
   *  researchLibraryPrefix), offered to the paired extension. */
  extBridgeConfigure(enabled: boolean, libraryPrefix?: string): Promise<ExtBridgeStatus>;
  extBridgeStatus(): Promise<ExtBridgeStatus>;
  extBridgeNewCode(): Promise<ExtBridgeStatus>;
  extBridgeRevoke(): Promise<ExtBridgeStatus>;
  extBridgeTake(): Promise<ExtCardsPayload[]>;
  extBridgeDupAnswer(id: number, answer: { duplicate: boolean; where: string }): Promise<void>;
  extBridgeRevealFolder(): Promise<{ ok: boolean; folder: string }>;
  onExtBridgeIncoming(h: () => void): () => void;
  onExtBridgeDupQuery(h: (q: { id: number; url: string; doi: string }) => void): () => void;
  onExtBridgeStatus(h: (st: ExtBridgeStatus) => void): () => void;
  /** The extension's preview (POST /preview); older shells lack these. */
  extBridgePreviewAnswer?(id: number, answer: PreviewResult | null): Promise<void>;
  onExtBridgePreviewQuery?(h: (q: { id: number; page: ExtPage; text: string }) => void): () => void;
  fetchArticle?: Fetcher;
}

/** The desktop bridge API, or null (web edition, Lite, an older shell). */
export function extBridgeApi(): ExtBridgeApi | null {
  if (isLiteBuild() || typeof window === 'undefined') return null;
  const api = (window as unknown as { electronAPI?: Partial<ExtBridgeApi> }).electronAPI;
  return api && typeof api.extBridgeConfigure === 'function' && typeof api.extBridgeTake === 'function' ? (api as ExtBridgeApi) : null;
}

export function citeOptions(now: Date): CardBuildOptions {
  return {
    shortFormat: settings.get('citeShortFormat'),
    dateFormat: settings.get('citeDateFormat'),
    now,
    style: settings.get('citeStyle'),
    format: settings.get('citeFormat'),
    titleLine: settings.get('cardFromUrlTitleLine'),
  };
}

const newId = (): string => `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

export interface ReceiveDeps {
  activeView(): EditorView | null;
  fetcher: Fetcher | null;
  now?: Date;
  /** Wayback save on/off (the setting by default). */
  wayback?: boolean;
  toast?: (msg: string) => void;
}

/**
 * File one payload: build the cite, then each selection becomes a card at
 * the cursor (target "document", when a document is open) or a Research
 * inbox item. Returns what was done, for the toast and for tests.
 */
/** The cite fields for a page: its own metadata, or the DOI registries'
 *  when the page names a DOI (as in Card from URL). */
export async function resolvePageMeta(pageIn: ExtPage, fetcher: Fetcher | null, now: Date): Promise<PageMeta> {
  const page = metaFromPage(pageIn, now);
  if (page.doi && fetcher) {
    try {
      const fromDoi = await citeMetaForDoi({ fetch: fetcher, now }, page.doi, page.meta);
      if (fromDoi) return { ...page, meta: pageIn.pageNumber.trim() ? { ...fromDoi, publication: withPage(fromDoi.publication, pageIn.pageNumber) } : fromDoi };
    } catch {
      /* keep the page's own fields */
    }
  }
  return page;
}

export interface PreviewResult {
  cite: { text: string; markFrom: number; markTo: number };
  paragraphs: string[];
  site: string;
}

/** What the extension's preview shows: the cite as the app will write it
 *  and the body's paragraphs. Nothing is filed. */
export async function buildPreview(q: { page: ExtPage; text: string }, fetcher: Fetcher | null, now: Date = new Date()): Promise<PreviewResult> {
  const page = await resolvePageMeta(q.page, fetcher, now);
  const cite = citeFor(page.meta, citeOptions(now));
  return { cite: { text: cite.text, markFrom: cite.markFrom, markTo: cite.markTo }, paragraphs: selectionParagraphs(q.text), site: page.site.slice(0, 200) };
}

export async function receivePayload(p: ExtCardsPayload, deps: ReceiveDeps): Promise<{ inserted: number; filed: number; site: string }> {
  const now = deps.now ?? new Date();
  const page = await resolvePageMeta(p.page, deps.fetcher, now);
  const meta = page.meta;
  const keys = sourceKeys([p.page.url, p.page.canonicalUrl, meta.url], page.doi);
  const view = deps.activeView();
  const opts = citeOptions(now);
  let inserted = 0;
  let notEditable: Exclude<InsertResult, 'ok'> | null = null;
  const sels = p.cards.map((sel) => ({ sel, paragraphs: selectionParagraphs(sel.text) })).filter((s) => s.paragraphs.length > 0);
  if (p.target === 'document' && view && !view.isDestroyed && sels.length > 0) {
    // All of the payload's cards go in as one piece, in the order they were cut.
    const cards = sels.map((s) => buildExtCard(meta, s.paragraphs, opts, { tag: s.sel.tag, cite: s.sel.cite }));
    const lead = p.heading ? schema.nodes['block']!.create({ id: newHeadingId() }, schema.text(p.heading)) : undefined;
    const r = insertCardsNear(view, cards, view.state.selection.head, lead);
    if (r === 'ok') inserted = cards.length;
    else notEditable = r; // they go to the inbox instead of being lost
  }
  const items: ResearchItem[] = [];
  for (const { sel, paragraphs } of inserted > 0 ? [] : sels) {
    items.push({
      id: newId(),
      receivedAt: now.getTime(),
      pageUrl: p.page.url,
      site: page.site,
      doi: page.doi,
      meta,
      paragraphs,
      before: sel.before.map((b) => b.replace(/\s+/g, ' ').trim()).filter(Boolean),
      after: sel.after.map((a) => a.replace(/\s+/g, ' ').trim()).filter(Boolean),
      widenBefore: 0,
      widenAfter: 0,
      keys,
      ...(sel.tag ? { tag: sel.tag } : {}),
      ...(sel.cite ? { cite: sel.cite } : {}),
      ...(p.heading ? { heading: p.heading } : {}),
    });
  }
  if (items.length) researchInbox().add(items);
  const total = inserted + items.length;
  if (total > 0) {
    const where = items.length && !inserted ? ' (Research inbox)' : '';
    const why = notEditable ? `. ${NOT_EDITABLE_MESSAGE[notEditable].replace(/^This/, 'The')}` : '';
    (deps.toast ?? showToast)((total === 1 ? `Card received from ${page.site}${where}` : `${total} cards received from ${page.site}${where}`) + why);
  }
  if (items.length && (deps.wayback ?? settings.get('researchWaybackSave')) && deps.fetcher) {
    void saveToWayback(deps.fetcher, p.page.url).then((archiveUrl) => {
      if (!archiveUrl) return;
      for (const it of items) if (researchInbox().get(it.id)) researchInbox().update(it.id, { archiveUrl });
    });
  }
  return { inserted, filed: items.length, site: page.site };
}

/** Ask the Wayback Machine to save `url`; the archived copy's address, or null. */
export async function saveToWayback(fetcher: Fetcher, url: string): Promise<string | null> {
  try {
    const r = await fetcher(`https://web.archive.org/save/${url}`, 'page');
    const final = r.finalUrl ?? '';
    return r.ok && /^https:\/\/web\.archive\.org\/web\/\d{8,14}\//.test(final) ? final : null;
  } catch {
    return null;
  }
}

/** Is a source with these keys already in an open document or the inbox? */
export function findDuplicate(keys: readonly string[], views: readonly EditorView[]): 'inbox' | 'document' | '' {
  if (keys.length === 0) return '';
  if (researchInbox().hasAny(keys)) return 'inbox';
  for (const v of views) {
    if (v.isDestroyed) continue;
    const have = docSourceKeys(v.state.doc);
    if (keys.some((k) => have.has(k))) return 'document';
  }
  return '';
}

function openViews(fallback: EditorView | null): EditorView[] {
  let views: EditorView[] = [];
  try {
    views = getSpeechDocResolver()
      .allViews()
      .map((v) => v.view);
  } catch {
    views = [];
  }
  if (fallback && !views.includes(fallback)) views.push(fallback);
  return views;
}

let installed = false;
let viewGetter: () => EditorView | null = () => null;

/** The document being worked in (the Research inbox inserts there). */
export function currentView(): EditorView | null {
  return viewGetter();
}

/** Install once per window. */
export function initExtBridgeReceiver(getActiveView: () => EditorView | null): void {
  viewGetter = getActiveView;
  const api = extBridgeApi();
  if (!api || installed) return;
  installed = true;
  researchInbox().onDropped = (n) =>
    showToast(`The Research inbox is full: the ${n === 1 ? 'oldest card was' : `${n} oldest cards were`} removed. Place or delete cards to make room.`);
  let last: string | null = null;
  const apply = (): void => {
    const on = settings.get('browserExtensionEnabled');
    const prefix = settings.get('researchLibraryPrefix');
    const key = `${on}|${prefix}`;
    if (key === last) return;
    last = key;
    void api.extBridgeConfigure(on, prefix).catch(() => {});
  };
  apply();
  settings.subscribe(apply);

  const fetcher: Fetcher | null = typeof api.fetchArticle === 'function' ? (url, mode) => api.fetchArticle!.call(api, url, mode) : null;
  let taking = false;
  const take = async (): Promise<void> => {
    if (taking) return;
    taking = true;
    try {
      const payloads = await api.extBridgeTake();
      for (const p of payloads) await receivePayload(p, { activeView: getActiveView, fetcher });
    } catch {
      /* a malformed payload never gets past main's schema check */
    } finally {
      taking = false;
    }
  };
  api.onExtBridgeIncoming(() => void take());
  // Cards that arrived while no window was listening.
  void take();
  // Main checked the query's shape (ext-bridge.ts validatePreviewBody).
  api.onExtBridgePreviewQuery?.((q) => {
    void buildPreview(q, fetcher)
      .catch(() => null)
      .then((a) => api.extBridgePreviewAnswer?.(q.id, a))
      .catch(() => {});
  });
  api.onExtBridgeDupQuery((q) => {
    const where = findDuplicate(sourceKeys([q.url], q.doi), openViews(getActiveView()));
    void api.extBridgeDupAnswer(q.id, { duplicate: where !== '', where }).catch(() => {});
  });
}

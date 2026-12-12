/**
 * Renderer client for the desktop card library service
 * (apps/desktop/src/card-library/). Same port brokering as the evidence
 * index client (evidence-search-client.ts): main forks the service and
 * hands this window a MessagePort. Hosts without the service (the web
 * edition, an older desktop shell) get null.
 */

import { getElectronHost } from './host/index.js';
import type {
  CardLibraryCardResult,
  CardLibraryDownloadRequest,
  CardLibraryPageParams,
  CardLibraryQueryParams,
  CardLibraryQueryResult,
  CardLibrarySourceCardsParams,
  CardLibrarySourcesParams,
  CardLibrarySourcesResult,
  CardLibraryStanceParams,
  CardLibraryStanceResult,
  CardLibraryStanceStatus,
  CardLibraryStatus,
} from './card-library-protocol.js';

export interface CardLibraryClient {
  status(): Promise<CardLibraryStatus>;
  query(params: CardLibraryQueryParams): Promise<CardLibraryQueryResult>;
  page(params: CardLibraryPageParams): Promise<CardLibraryQueryResult>;
  cancel(qid: number): void;
  /** The card as ProseMirror JSON, read again from its source file. */
  card(id: number, tag: string): Promise<CardLibraryCardResult>;
  download(req: CardLibraryDownloadRequest): Promise<{ started: boolean; note?: string }>;
  cancelDownload(id: number): Promise<void>;
  remove(id: number): Promise<void>;
  rebuild(): Promise<void>;
  pause(paused: boolean): Promise<void>;
  /** Fetch the shared library pack whose link is built into this copy. */
  downloadPack(): Promise<{ started: boolean; note?: string }>;
  cancelExport(): Promise<void>;
  /** Score the current result's top cards with the "for my argument"
   *  filter and return its first page reordered (state 'missing': the
   *  model is not downloaded yet). */
  stance(params: CardLibraryStanceParams): Promise<CardLibraryStanceResult>;
  stanceStatus(): Promise<CardLibraryStanceStatus>;
  /** The current result grouped by the article or book its cards were cut from. */
  sources(params: CardLibrarySourcesParams): Promise<CardLibrarySourcesResult>;
  /** One source's cards (from the last sources answer). */
  sourceCards(params: CardLibrarySourceCardsParams): Promise<CardLibraryQueryResult>;
  /** Start the one-time model download (progress in stanceStatus). */
  stanceDownload(): Promise<{ started: boolean }>;
  onChanged(handler: () => void): () => void;
  onStatus(handler: (status: CardLibraryStatus) => void): () => void;
}

const PORT_TIMEOUT_MS = 5000;
const REQUEST_TIMEOUT_MS = 30_000;
const LONG_TIMEOUT_MS = 10 * 60_000;
const PORT_MESSAGE = 'cardmirror:card-library-port';

let clientPromise: Promise<CardLibraryClient | null> | null = null;

/** Does this shell have a card library at all? */
export function cardLibraryAvailable(): boolean {
  const host = getElectronHost() as { requestCardLibraryPort?: () => boolean } | null;
  return !!host && typeof host.requestCardLibraryPort === 'function';
}

/** The window-wide client, or null when the host has no card library. */
export function getCardLibraryClient(): Promise<CardLibraryClient | null> {
  clientPromise ??= acquire().catch(() => {
    clientPromise = null;
    return null;
  });
  return clientPromise;
}

/** Test hook: replace the client (null re-acquires on next use). */
export function setCardLibraryClientForTests(client: CardLibraryClient | null): void {
  clientPromise = client ? Promise.resolve(client) : null;
}

/** Show the zip / folder / pack picker; null when this shell cannot. */
export async function addCardLibrarySources(kind: 'zip' | 'folder' | 'pack'): Promise<{ added: number; errors: string[] } | null> {
  const host = getElectronHost() as { cardLibraryAdd?: (k: 'zip' | 'folder' | 'pack') => Promise<{ added: number; errors: string[] } | null> } | null;
  if (!host || typeof host.cardLibraryAdd !== 'function') return null;
  return host.cardLibraryAdd(kind);
}

/** Does this copy carry a shared card library pack link? Asks main only
 *  (the card library service is not started). False on other shells. */
export async function hasBuiltInCardPack(): Promise<boolean> {
  const host = getElectronHost() as { cardLibraryBuiltInPack?: () => Promise<{ sizeBytes: number; cards: number } | null> } | null;
  if (!host || typeof host.cardLibraryBuiltInPack !== 'function') return false;
  try {
    return (await host.cardLibraryBuiltInPack()) !== null;
  } catch {
    return false;
  }
}

/** Show the save dialog and start a library pack export; null when this
 *  shell cannot. */
export async function exportCardLibraryPack(opts: { skipHidden?: boolean } = {}): Promise<{ started: boolean; note?: string } | null> {
  const host = getElectronHost() as { cardLibraryExport?: (opts: { skipHidden?: boolean }) => Promise<{ started: boolean; note?: string }> } | null;
  if (!host || typeof host.cardLibraryExport !== 'function') return null;
  return host.cardLibraryExport({ skipHidden: opts.skipHidden === true });
}

async function acquire(): Promise<CardLibraryClient | null> {
  const host = getElectronHost() as { requestCardLibraryPort?: () => boolean } | null;
  if (!host || typeof host.requestCardLibraryPort !== 'function') return null;
  const portPromise = new Promise<MessagePort>((resolve, reject) => {
    const timer = setTimeout(() => {
      window.removeEventListener('message', onMessage);
      reject(new Error('card-library port timeout'));
    }, PORT_TIMEOUT_MS);
    const onMessage = (e: MessageEvent): void => {
      if ((e.data as { type?: string } | null)?.type !== PORT_MESSAGE) return;
      const port = e.ports[0];
      if (!port) return;
      clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      resolve(port);
    };
    window.addEventListener('message', onMessage);
  });
  if (!host.requestCardLibraryPort()) return null;
  return wrapCardLibraryPort(await portPromise, () => {
    clientPromise = null;
  });
}

/** Wrap a port speaking the service protocol. Exported for tests. */
export function wrapCardLibraryPort(port: MessagePort, onDead: () => void = () => {}): CardLibraryClient {
  let nextId = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  const changed = new Set<() => void>();
  const statusHandlers = new Set<(s: CardLibraryStatus) => void>();

  const fail = (reason: string): void => {
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    pending.clear();
    onDead();
  };
  port.addEventListener('close', () => fail('card-library port closed'));
  port.onmessage = (e: MessageEvent): void => {
    const msg = e.data as
      | { id: number; ok: boolean; result?: unknown; error?: string }
      | { push: 'changed' }
      | { push: 'status'; status: CardLibraryStatus }
      | null;
    if (!msg) return;
    if ('push' in msg) {
      if (msg.push === 'changed') for (const h of changed) h();
      else if (msg.push === 'status') for (const h of statusHandlers) h(msg.status);
      return;
    }
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.ok) p.resolve(msg.result);
    else p.reject(new Error(msg.error ?? 'card-library error'));
  };

  function request<T>(op: string, args: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('The card library took too long to answer.'));
      }, timeoutMs);
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      try {
        port.postMessage({ id, op, args });
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        fail('card-library port dead');
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  return {
    status: () => request('status', {}),
    query: (params) => request('query', params),
    page: (params) => request('page', params),
    cancel: (qid) => {
      void request('cancel', { qid }).catch(() => {});
    },
    card: (id, tag) => request('card', { id, tag }, 2 * 60_000),
    download: (req) => request('download', req, LONG_TIMEOUT_MS),
    cancelDownload: (id) => request('cancelDownload', { id }, LONG_TIMEOUT_MS),
    remove: (id) => request('remove', { id }, LONG_TIMEOUT_MS),
    rebuild: () => request('rebuild', {}, LONG_TIMEOUT_MS),
    pause: (paused) => request('pause', { paused }, LONG_TIMEOUT_MS),
    downloadPack: () => request('downloadPack', {}, LONG_TIMEOUT_MS),
    cancelExport: () => request('cancelExport', {}),
    stance: (params) => request('stance', params, 2 * 60_000),
    stanceStatus: () => request('stanceStatus', {}),
    sources: (params) => request('sources', params, 60_000),
    sourceCards: (params) => request('sourceCards', params),
    stanceDownload: () => request('stanceDownload', {}),
    onChanged: (h) => {
      changed.add(h);
      return () => changed.delete(h);
    },
    onStatus: (h) => {
      statusHandlers.add(h);
      return () => statusHandlers.delete(h);
    },
  };
}

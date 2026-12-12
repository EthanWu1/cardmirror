/**
 * Renderer client for the desktop card library service
 * (apps/desktop/src/card-library/). Same port brokering as the file-index
 * client (file-search-client.ts): main forks the service and hands this
 * window a MessagePort. Hosts without the service (the web edition, Lite,
 * an older desktop shell) get null.
 */

import { getElectronHost } from './host/index.js';
import type {
  CardLibraryAddKind,
  CardLibraryAddResult,
  CardLibraryBuiltInPack,
  CardLibraryCardResult,
  CardLibraryDownloadRequest,
  CardLibraryDownloadResult,
  CardLibraryPageParams,
  CardLibraryQueryParams,
  CardLibraryQueryResult,
  CardLibraryStatus,
} from './card-library-protocol.js';

export interface CardLibraryClient {
  status(): Promise<CardLibraryStatus>;
  query(params: CardLibraryQueryParams): Promise<CardLibraryQueryResult>;
  page(params: CardLibraryPageParams): Promise<CardLibraryQueryResult>;
  /** The card as ProseMirror JSON, read again from its Word file. */
  card(id: number): Promise<CardLibraryCardResult>;
  remove(sourceId: number): Promise<void>;
  rebuild(): Promise<void>;
  pause(paused: boolean): Promise<void>;
  /** Show the picker and add the picks (null: this shell cannot). */
  add(kind: CardLibraryAddKind): Promise<CardLibraryAddResult | null>;
  /** Download a caselist's bulk zip (resolved with the user's openCaselist
   *  sign-in, card-library-download.ts) and read it into the library. */
  download(req: CardLibraryDownloadRequest): Promise<CardLibraryDownloadResult>;
  /** Stop a download (a source with no cards yet is removed). */
  cancelDownload(sourceId: number): Promise<void>;
  /** Save dialog, then write every card to one pack file in the
   *  background (progress in status().export). null: this shell cannot. */
  exportPack(): Promise<{ started: boolean; note?: string } | null>;
  cancelExport(): Promise<void>;
  /** Download the shared pack this build links to (status().builtInPack). */
  downloadPack(): Promise<{ started: boolean; note?: string }>;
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
  return getElectronHost()?.hasCardLibrary?.() ?? false;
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

async function acquire(): Promise<CardLibraryClient | null> {
  const host = getElectronHost();
  if (!host?.hasCardLibrary?.()) return null;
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
  return wrapCardLibraryPort(
    await portPromise,
    (kind) => host.cardLibraryAdd(kind),
    () => {
      clientPromise = null;
    },
    () => host.cardLibraryExport(),
  );
}

/** The shared library pack this build links to (size and cards only),
 *  without starting the library service; null when there is none. */
export async function builtInCardPack(): Promise<CardLibraryBuiltInPack | null> {
  const host = getElectronHost();
  if (!host?.hasCardLibrary?.()) return null;
  try {
    return await host.cardLibraryBuiltInPack();
  } catch {
    return null;
  }
}

/** Wrap a port speaking the service protocol. Exported for tests. */
export function wrapCardLibraryPort(
  port: MessagePort,
  add: (kind: CardLibraryAddKind) => Promise<CardLibraryAddResult | null> = async () => null,
  onDead: () => void = () => {},
  exportPack: () => Promise<{ started: boolean; note?: string } | null> = async () => null,
): CardLibraryClient {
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
    card: (id) => request('card', { id }, 2 * 60_000),
    remove: (id) => request('remove', { id }, LONG_TIMEOUT_MS),
    rebuild: () => request('rebuild', {}, LONG_TIMEOUT_MS),
    pause: (paused) => request('pause', { paused }, LONG_TIMEOUT_MS),
    add,
    download: (req) => request('download', req, LONG_TIMEOUT_MS),
    cancelDownload: (id) => request('cancelDownload', { id }, LONG_TIMEOUT_MS),
    exportPack,
    cancelExport: () => request('cancelExport', {}),
    downloadPack: () => request('downloadPack', {}, LONG_TIMEOUT_MS),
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

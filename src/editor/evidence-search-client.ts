/**
 * Renderer client for the desktop evidence index service
 * (apps/desktop/src/evidence-index/). Same port brokering as the file-index
 * client (file-search-client.ts):
 *
 *   renderer ──(host.requestEvidenceIndexPort)──▶ main
 *   main ──(WebContents.postMessage + port)──▶ preload
 *   preload ──(window.postMessage transfer)──▶ here
 *
 * The renderer never holds the evidence corpus: a query goes out, one page
 * of ranked rows comes back. Hosts without the service (the web edition, an
 * older desktop shell) get `null`, and Search Evidence falls back to the
 * in-renderer indexer.
 */

import { getElectronHost } from './host/index.js';
import type {
  EvidenceCorpusFile,
  EvidenceEmbedParams,
  EvidenceEmbedResult,
  EvidenceImportEntry,
  EvidenceIndexStatus,
  EvidenceFuseParams,
  EvidencePageParams,
  EvidenceQueryParams,
  EvidenceQueryResult,
  EvidenceSyncResult,
  SemanticConfig,
  SemanticStatus,
} from './evidence-index-protocol.js';
import type { EvidenceHeadingsParams, EvidenceHeadingsResult } from './evidence-headings-protocol.js';

export interface EvidenceIndexClient {
  /** Replace the service's view of the corpus listing. */
  sync(files: EvidenceCorpusFile[]): Promise<EvidenceSyncResult>;
  /** The app just wrote these files: index them first. */
  saved(paths: string[]): Promise<void>;
  /** Run a query. Resolves `cancelled` when a newer qid superseded it. */
  query(params: EvidenceQueryParams): Promise<EvidenceQueryResult>;
  page(params: EvidencePageParams): Promise<EvidenceQueryResult>;
  /** The Meaning-search refinement of a query that answered with
   *  `semanticPending` (absent on test fakes = no refinement). */
  fuse?(params: EvidenceFuseParams): Promise<EvidenceQueryResult>;
  /** Heading / tag / analytic rows only, on their own qid line (Flow's
   *  "From your files"). Absent on test fakes. */
  headings?(params: EvidenceHeadingsParams): Promise<EvidenceHeadingsResult>;
  /** Fire-and-forget: stop a query and drop its cached result. */
  cancel(qid: number): void;
  status(): Promise<EvidenceIndexStatus>;
  importBatch(entries: EvidenceImportEntry[]): Promise<{ accepted: number }>;
  importDone(): Promise<void>;
  /** Turn Meaning search on/off; null from a service without it. */
  semantic(cfg: SemanticConfig): Promise<SemanticStatus | null>;
  /** Vectors of short texts with the Meaning model; null when it is off,
   *  not ready, or the service predates it. Never rejects. Absent on test
   *  fakes. */
  embed?(params: EvidenceEmbedParams): Promise<EvidenceEmbedResult | null>;
  /** The index changed (files added, edited, removed). */
  onChanged(handler: () => void): () => void;
  onStatus(handler: (status: EvidenceIndexStatus) => void): () => void;
}

const PORT_TIMEOUT_MS = 5000;
const REQUEST_TIMEOUT_MS = 30_000;
const SYNC_TIMEOUT_MS = 2 * 60_000;
/** A whole library embedded while indexing competes for the model. */
const EMBED_TIMEOUT_MS = 5 * 60_000;
/** Flow's From your files gives up quietly after this. */
const HEADINGS_TIMEOUT_MS = 5000;
const PORT_MESSAGE = 'cardmirror:evidence-index-port';

let clientPromise: Promise<EvidenceIndexClient | null> | null = null;

/** Run for every newly connected client (a restarted service included),
 *  e.g. to re-send the Meaning search setting. */
const clientInits = new Set<(client: EvidenceIndexClient) => void>();
export function onEvidenceClientConnected(init: (client: EvidenceIndexClient) => void): () => void {
  clientInits.add(init);
  return () => clientInits.delete(init);
}

/** The client if this window already talks to the service (never
 *  connects one). */
export function existingEvidenceIndexClient(): Promise<EvidenceIndexClient | null> | null {
  return clientPromise;
}

/** The window-wide service client, or null when the host has none. A
 *  failed acquisition resets so the next caller retries. */
export function getEvidenceIndexClient(): Promise<EvidenceIndexClient | null> {
  clientPromise ??= acquire().catch(() => {
    clientPromise = null;
    return null;
  });
  return clientPromise;
}

/** Test hook: replace the client (null re-acquires on next use). */
export function setEvidenceIndexClientForTests(client: EvidenceIndexClient | null): void {
  clientPromise = client ? Promise.resolve(client) : null;
}

async function acquire(): Promise<EvidenceIndexClient | null> {
  const host = getElectronHost() as { requestEvidenceIndexPort?: () => boolean } | null;
  if (!host || typeof host.requestEvidenceIndexPort !== 'function') return null;
  const portPromise = new Promise<MessagePort>((resolve, reject) => {
    const timer = setTimeout(() => {
      window.removeEventListener('message', onMessage);
      reject(new Error('evidence-index port timeout'));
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
  if (!host.requestEvidenceIndexPort()) return null;
  const client = wrapEvidencePort(await portPromise, () => {
    clientPromise = null;
  });
  for (const init of clientInits) {
    try {
      init(client);
    } catch {
      /* one initializer failing must not cost the connection */
    }
  }
  return client;
}

/** Wrap a port speaking the service protocol. Exported for tests. */
export function wrapEvidencePort(port: MessagePort, onDead: () => void = () => {}): EvidenceIndexClient {
  let nextId = 1;
  const pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  const changed = new Set<() => void>();
  const statusHandlers = new Set<(s: EvidenceIndexStatus) => void>();

  const fail = (reason: string): void => {
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    pending.clear();
    onDead();
  };

  // Chromium fires `close` when the other end goes away (service exit):
  // fail fast instead of waiting out a request timeout.
  port.addEventListener('close', () => fail('evidence-index port closed'));

  port.onmessage = (e: MessageEvent): void => {
    const msg = e.data as
      | { id: number; ok: boolean; result?: unknown; error?: string }
      | { push: 'changed' }
      | { push: 'status'; status: EvidenceIndexStatus }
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
    else p.reject(new Error(msg.error ?? 'evidence-index error'));
  };

  /** `soft`: a timeout only rejects this request (an optional extra like
   *  Flow's headings lookup must never take the window's search down). */
  function request<T>(op: string, args: unknown, timeoutMs = REQUEST_TIMEOUT_MS, soft = false): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        if (!soft) fail('evidence-index request timeout');
        reject(new Error('evidence-index request timeout'));
      }, timeoutMs);
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      try {
        port.postMessage({ id, op, args });
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        fail('evidence-index port dead');
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  return {
    sync: (files) => request('sync', { files }, SYNC_TIMEOUT_MS),
    saved: (paths) => request('saved', { paths }),
    query: (params) => request('query', params),
    page: (params) => request('page', params),
    fuse: (params) => request('fuse', params),
    headings: (params) => request('headings', params, HEADINGS_TIMEOUT_MS, true),
    cancel: (qid) => {
      void request('cancel', { qid }).catch(() => {});
    },
    status: () => request('status', {}),
    importBatch: (entries) => request('importBatch', { entries }, SYNC_TIMEOUT_MS),
    importDone: () => request('importDone', {}, SYNC_TIMEOUT_MS),
    semantic: (cfg) => request<SemanticStatus | null>('semantic', cfg).catch(() => null),
    embed: (params) =>
      request<EvidenceEmbedResult | null>('embed', params, EMBED_TIMEOUT_MS, true)
        .then((r) => (r && Array.isArray(r.vectors) ? r : null))
        .catch(() => null),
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

/** Tell the service the app wrote `path` (fire-and-forget). Called from
 *  the save paths so an edited file is searchable at its new content
 *  first. Only when this window already talks to the service (the boot
 *  sync or Search Evidence connected it): a save never spawns it. */
export function noteEvidenceFileSaved(path: string): void {
  if (!clientPromise || !/\.(cmir|docx)$/i.test(path)) return;
  void clientPromise
    .then((client) => client?.saved([path]))
    .catch(() => {});
}

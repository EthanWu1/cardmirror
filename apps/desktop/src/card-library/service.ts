/**
 * Card library service — utilityProcess entry (bundled to
 * dist/card-library-service.cjs). A thin port shim over core.ts, the same
 * shape as the evidence index service: main forks it once and forwards one
 * MessagePort per renderer window. Protocol: src/editor/card-library-protocol.ts.
 *
 * Source paths (zip files and folders the user picked) arrive ONLY from
 * main, on the parent port, after main showed the file dialog: a renderer
 * can search, insert, download a caselist zip, remove, rebuild and pause,
 * but cannot point the service at a path.
 *
 * Env (utilityProcess has no `app`):
 *   CM_CARD_LIBRARY_DATA_DIR  userData
 *   CM_CARD_LIBRARY_WORKER    dist/card-library-worker.cjs (asar-unpacked);
 *                             absent or failing -> files are read on this
 *                             process's own thread (slower, never wrong).
 */

import * as os from 'node:os';
import * as fs from 'node:fs';
import { createCardLibraryCore, parseBuiltInPack } from './core.js';
import { createCardPool, type CardPool } from './pool.js';
import { cardJsonAt, exportCardsAt, extractLibraryCards, type ExportedCard, type ExtractedCard } from './extract.js';
import { BUILT_IN_CARD_PACK } from './card-pack-build.js';
import * as path from 'node:path';
import { createStanceScorer } from './stance/stance.js';
import type { FetchLike } from '../evidence-index/semantic/download.js';

interface PortLike {
  on(event: 'message', handler: (e: { data: unknown; ports: PortLike[] }) => void): void;
  on(event: 'close', handler: () => void): void;
  start?(): void;
  postMessage(message: unknown): void;
}

const dataDir = process.env['CM_CARD_LIBRARY_DATA_DIR'];
if (!dataDir) {
  console.error('[card-library] CM_CARD_LIBRARY_DATA_DIR missing — exiting');
  process.exit(1);
}

const workerPath = process.env['CM_CARD_LIBRARY_WORKER'];
// Leave a core for the UI and one for the evidence index.
const poolSize = Math.max(1, Math.min(os.cpus().length - 2, 3));
let pool: CardPool | null = workerPath && fs.existsSync(workerPath) ? createCardPool(workerPath, poolSize) : null;
let poolFailures = 0;

async function viaPool<T>(run: (p: CardPool) => Promise<T>, inProcess: () => Promise<T>): Promise<T> {
  if (!pool) return inProcess();
  try {
    return await run(pool);
  } catch (err) {
    // A worker that cannot even start (packaging): read here instead.
    if (err instanceof Error && /Cannot find module|ENOENT|EACCES/i.test(err.message)) {
      if (++poolFailures >= 3) {
        void pool.close();
        pool = null;
      }
      return inProcess();
    }
    throw err;
  }
}

process.on('unhandledRejection', (err) => {
  console.error('[card-library] unhandled rejection', err);
});

const ports = new Set<PortLike>();
const broadcast = (msg: unknown): void => {
  for (const port of ports) {
    try {
      port.postMessage(msg);
    } catch {
      /* port gone — pruned on 'close' */
    }
  }
};

// The "for my argument" filter's NLI worker (dist/semantic/stance-worker.cjs,
// asar-unpacked beside onnxruntime-web's wasm). Absent: the filter is off.
const stanceDir = process.env['CM_CARD_LIBRARY_STANCE_DIR'];
const stanceScorer =
  stanceDir && fs.existsSync(path.join(stanceDir, 'stance-worker.cjs'))
    ? createStanceScorer({
        dataDir,
        workerPath: path.join(stanceDir, 'stance-worker.cjs'),
        wasmDir: stanceDir,
        fetch: globalThis.fetch as unknown as FetchLike,
        threads: Math.max(1, Math.min(os.cpus().length - 1, 4)),
      })
    : null;

const core = createCardLibraryCore({
  dataDir,
  concurrency: poolSize,
  extract: (bytes) => viaPool<ExtractedCard[]>((p) => p.extract(bytes), () => extractLibraryCards(bytes)),
  cardJson: (bytes, idx, tag) => viaPool<unknown>((p) => p.card(bytes, idx, tag), () => cardJsonAt(bytes, idx, tag)),
  exportCards: (bytes, want) => viaPool<Array<ExportedCard | null>>((p) => p.exportCards(bytes, want), () => exportCardsAt(bytes, want)),
  builtInPack: parseBuiltInPack(BUILT_IN_CARD_PACK),
  ...(stanceScorer ? { stance: stanceScorer } : {}),
  onChanged: () => broadcast({ push: 'changed' }),
  onStatus: (status) => broadcast({ push: 'status', status }),
});

interface Request {
  id: number;
  op: string;
  args: unknown;
}

let sessionCounter = 0;

function wirePort(port: PortLike): void {
  const session = `s${++sessionCounter}`;
  ports.add(port);
  const handle = async (req: Request): Promise<unknown> => {
    const a = (req.args ?? {}) as Record<string, unknown>;
    switch (req.op) {
      case 'status':
        await core.ready;
        return core.status();
      case 'query':
        return core.query(session, a as never);
      case 'page':
        return core.page(session, a as never);
      case 'cancel':
        core.cancel(session, Number(a['qid']) || 0);
        return null;
      case 'card':
        return core.card(Number(a['id']), String(a['tag'] ?? ''));
      case 'stance':
        return core.stance(session, { qid: Number(a['qid']) || 0, limit: Number(a['limit']) || 0, against: a['against'] === true });
      case 'sources':
        return core.sources(session, { qid: Number(a['qid']) || 0, limit: Number(a['limit']) || 0 });
      case 'sourceCards':
        return core.sourceCards(session, { qid: Number(a['qid']) || 0, key: String(a['key'] ?? ''), limit: Number(a['limit']) || 0 });
      case 'stanceStatus':
        return core.stanceStatus();
      case 'stanceDownload':
        return core.stanceDownload();
      case 'download':
        return core.download({
          caselist: String(a['caselist'] ?? ''),
          name: String(a['name'] ?? ''),
          url: String(a['url'] ?? ''),
          ...(typeof a['token'] === 'string' && a['token'] ? { token: a['token'] } : {}),
        });
      case 'cancelDownload':
        return core.cancelDownload(Number(a['id']));
      case 'remove':
        return core.remove(Number(a['id']));
      case 'rebuild':
        return core.rebuild();
      case 'pause':
        return core.setPaused(a['paused'] === true);
      case 'downloadPack':
        return core.downloadPack();
      case 'cancelExport':
        core.cancelExport();
        return null;
      default:
        throw new Error(`unknown op ${req.op}`);
    }
  };
  port.on('message', (e) => {
    const req = e.data as Request | null;
    if (!req || typeof req.id !== 'number' || typeof req.op !== 'string') return;
    void handle(req)
      .then((result) => port.postMessage({ id: req.id, ok: true, result }))
      .catch((err) => port.postMessage({ id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) }));
  });
  port.on('close', () => {
    ports.delete(port);
    core.closeSession(session);
  });
  port.start?.();
}

const parentPort = (process as unknown as { parentPort: PortLike }).parentPort;
parentPort.on('message', (e) => {
  const msg = e.data as { type?: string; paths?: unknown; path?: unknown; reqId?: number; skipHidden?: unknown } | null;
  if (msg?.type === 'port' && e.ports[0]) wirePort(e.ports[0]);
  else if (msg?.type === 'exportPack' && typeof msg.path === 'string') {
    // The save path comes only from main's save dialog.
    void core
      .exportPack(msg.path, { skipHidden: msg.skipHidden === true })
      .then((r) => parentPort.postMessage({ type: 'exportPackResult', reqId: msg.reqId, ...r }))
      .catch((err) => parentPort.postMessage({ type: 'exportPackResult', reqId: msg.reqId, started: false, note: err instanceof Error ? err.message : String(err) }));
  }
  else if (msg?.type === 'addPaths' && Array.isArray(msg.paths)) {
    const paths = msg.paths.filter((p): p is string => typeof p === 'string');
    void core
      .addPaths(paths)
      .then((r) => parentPort.postMessage({ type: 'addPathsResult', reqId: msg.reqId, ...r }))
      .catch((err) =>
        parentPort.postMessage({ type: 'addPathsResult', reqId: msg.reqId, added: 0, errors: [err instanceof Error ? err.message : String(err)] }),
      );
  }
});

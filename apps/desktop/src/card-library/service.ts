/**
 * Card library service: utilityProcess entry (bundled to
 * dist/card-library-service.cjs). A thin port shim over core.ts, the same
 * shape as the file-index service: main forks it on first use and forwards
 * one MessagePort per renderer window. Protocol:
 * src/editor/card-library-protocol.ts.
 *
 * Paths (Word files, folders and zips the user picked) arrive ONLY from
 * main, on the parent port, after main showed the file dialog: a renderer
 * can search, insert, download an openCaselist bulk zip (download.ts checks
 * the link), remove, rebuild and pause, but cannot point the service at a
 * path.
 *
 * Env (utilityProcess has no `app`):
 *   CM_CARD_LIBRARY_DATA_DIR  userData
 */

import { createCardLibraryCore, parseBuiltInPack } from './core.js';
import { BUILT_IN_CARD_PACK } from './card-pack-build.js';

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

process.on('unhandledRejection', (err) => {
  console.error('[card-library] unhandled rejection', err);
});

const ports = new Set<PortLike>();
const broadcast = (msg: unknown): void => {
  for (const port of ports) {
    try {
      port.postMessage(msg);
    } catch {
      /* port gone; pruned on 'close' */
    }
  }
};

const core = createCardLibraryCore({
  dataDir,
  onChanged: () => broadcast({ push: 'changed' }),
  onStatus: (status) => broadcast({ push: 'status', status }),
  builtInPack: parseBuiltInPack(BUILT_IN_CARD_PACK),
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
        return core.query(session, { qid: Number(a['qid']) || 0, query: String(a['query'] ?? ''), limit: Number(a['limit']) || 0 });
      case 'page':
        return core.page(session, { qid: Number(a['qid']) || 0, offset: Number(a['offset']) || 0, limit: Number(a['limit']) || 0 });
      case 'card':
        return core.card(Number(a['id']));
      case 'download':
        // Only an openCaselist bulk-zip link passes the core's check; the
        // token (if any) stays in memory for that one download.
        return core.download({
          caselist: String(a['caselist'] ?? ''),
          name: String(a['name'] ?? ''),
          url: String(a['url'] ?? ''),
          ...(typeof a['token'] === 'string' && a['token'] ? { token: a['token'] } : {}),
        });
      case 'cancelDownload':
        return core.cancelDownload(Number(a['id']));
      case 'downloadPack':
        // Only the link built into this copy; a renderer cannot name one.
        return core.downloadPack();
      case 'cancelExport':
        core.cancelExport();
        return null;
      case 'remove':
        return core.remove(Number(a['id']));
      case 'rebuild':
        return core.rebuild();
      case 'pause':
        return core.setPaused(a['paused'] === true);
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
  const msg = e.data as { type?: string; paths?: unknown; reqId?: number } | null;
  if (msg?.type === 'port' && e.ports[0]) wirePort(e.ports[0]);
  else if (msg?.type === 'addPaths' && Array.isArray(msg.paths)) {
    const paths = msg.paths.filter((p): p is string => typeof p === 'string');
    void core
      .addPaths(paths)
      .then((r) => parentPort.postMessage({ type: 'addPathsResult', reqId: msg.reqId, ...r }))
      .catch((err) =>
        parentPort.postMessage({ type: 'addPathsResult', reqId: msg.reqId, added: 0, errors: [err instanceof Error ? err.message : String(err)] }),
      );
  } else if (msg?.type === 'exportPack' && typeof (msg as { path?: unknown }).path === 'string') {
    // The save path comes only from main's save dialog.
    void core
      .exportPack((msg as { path: string }).path)
      .then((r) => parentPort.postMessage({ type: 'exportPackResult', reqId: msg.reqId, ...r }))
      .catch((err) =>
        parentPort.postMessage({ type: 'exportPackResult', reqId: msg.reqId, started: false, note: err instanceof Error ? err.message : String(err) }),
      );
  }
});

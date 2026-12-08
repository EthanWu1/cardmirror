/**
 * Evidence index service — utilityProcess entry (bundled to
 * dist/evidence-index-service.cjs). A thin port shim over core.ts, same
 * shape as file-index-service.ts: main forks this once and forwards one
 * MessagePort per renderer window; each window then talks to the service
 * directly. Protocol: src/editor/evidence-index-protocol.ts.
 *
 * Env (utilityProcess has no `app`):
 *   CM_EVIDENCE_DATA_DIR  userData
 *   CM_EVIDENCE_WORKER    path to dist/evidence-parse-worker.cjs (asar-
 *                         unpacked in packaged builds). Absent or failing
 *                         -> files are parsed on this process's own thread
 *                         (slower answers while indexing, never wrong).
 *   CM_SEMANTIC_DIR       dist/semantic (asar-unpacked): Meaning search
 *                         workers + onnxruntime-web WASM. Absent -> Meaning
 *                         search reports 'unavailable'.
 *   CM_EVIDENCE_SEMANTIC  '0' (Lite) -> Meaning search unavailable.
 */

import * as os from 'node:os';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createEvidenceIndexCore, type ParseJob } from './core.js';
import { createParsePool, type ParsePool } from './parse-pool.js';
import { createSemanticEngine, defaultEmbedThreads } from './semantic/engine.js';
import { inlineSearcher, startEmbedWorker, startSearchWorker } from './semantic/workers.js';
import { extractEvidenceFromBytes } from '../../../../src/editor/evidence-parse.js';
import type { EvidenceSearchRow } from '../../../../src/editor/file-search.js';

interface PortLike {
  on(event: 'message', handler: (e: { data: unknown; ports: PortLike[] }) => void): void;
  on(event: 'close', handler: () => void): void;
  start?(): void;
  postMessage(message: unknown): void;
}

const dataDir = process.env['CM_EVIDENCE_DATA_DIR'];
if (!dataDir) {
  console.error('[evidence-index] CM_EVIDENCE_DATA_DIR missing — exiting');
  process.exit(1);
}

const workerPath = process.env['CM_EVIDENCE_WORKER'];
const poolSize = Math.max(1, Math.min(os.cpus().length - 1, 2));
let pool: ParsePool | null =
  workerPath && fs.existsSync(workerPath) ? createParsePool(workerPath, poolSize) : null;
let poolFailures = 0;

async function parseInProcess(job: ParseJob): Promise<EvidenceSearchRow[]> {
  return extractEvidenceFromBytes(job.bytes, job.format, job.entry, job.limits);
}

async function parse(job: ParseJob): Promise<EvidenceSearchRow[]> {
  if (!pool) return parseInProcess(job);
  try {
    return await pool.parse(job);
  } catch (err) {
    // Workers that cannot even START (a packaging problem) would otherwise
    // fail every file: after a few such failures, parse here. A worker
    // that died mid-file (out of memory on a pathological document) is
    // NOT retried here — that file would take this process down with it;
    // its job just fails and the file is indexed with no rows.
    if (err instanceof Error && /Cannot find module|ENOENT|EACCES/i.test(err.message)) {
      if (++poolFailures >= 3) {
        void pool.close();
        pool = null;
      }
      return parseInProcess(job);
    }
    throw err;
  }
}

// Last line of defence: a stray rejection (Meaning search included) is
// logged, never allowed to take keyword search down with the process.
process.on('unhandledRejection', (err) => {
  console.error('[evidence-index] unhandled rejection', err);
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

// Meaning search runtime: dist/semantic/ (asar-unpacked) holds the embed
// and search workers plus onnxruntime-web's .wasm / .mjs. Lite builds pass
// CM_EVIDENCE_SEMANTIC=0 (no model download, ever).
const semanticDir = process.env['CM_SEMANTIC_DIR'];
const semanticAvailable =
  process.env['CM_EVIDENCE_SEMANTIC'] !== '0' &&
  !!semanticDir &&
  fs.existsSync(path.join(semanticDir, 'embed-worker.cjs'));

const core = createEvidenceIndexCore({
  dataDir,
  parse,
  concurrency: poolSize,
  onChanged: () => broadcast({ push: 'changed' }),
  onStatus: (status) => broadcast({ push: 'status', status }),
  semantic: (ctx) =>
    createSemanticEngine({
      dataDir,
      ...ctx,
      available: semanticAvailable,
      fetch: (url, init) => fetch(url, init) as never,
      startEmbedder: (dir, spec, onDead) =>
        startEmbedWorker(path.join(semanticDir!, 'embed-worker.cjs'), {
          modelPath: path.join(dir, spec.model.name),
          vocabPath: path.join(dir, spec.vocab.name),
          wasmDir: semanticDir!,
          threads: defaultEmbedThreads(),
          dim: spec.dim,
          maxTokens: spec.maxTokens,
        }, onDead),
      startSearcher: () => {
        try {
          return startSearchWorker(path.join(semanticDir!, 'search-worker.cjs'));
        } catch {
          return inlineSearcher();
        }
      },
      yieldNow: () => new Promise((r) => setImmediate(r)),
    }),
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
      case 'sync':
        return core.sync((a['files'] as never) ?? []);
      case 'saved':
        return core.notifySaved((a['paths'] as string[]) ?? []);
      case 'query':
        return core.query(session, a as never);
      case 'fuse':
        return core.fuse(session, a as never);
      case 'page':
        return core.page(session, a as never);
      case 'cancel':
        core.cancel(session, Number(a['qid']) || 0);
        return null;
      case 'headings':
        return core.headings(session, a as never);
      case 'status':
        await core.ready;
        return core.status();
      case 'importBatch':
        return core.importEntries((a['entries'] as never) ?? []);
      case 'importDone':
        return core.importDone();
      case 'semantic':
        return core.configureSemantic({ enabled: a['enabled'] === true });
      case 'embed':
        return core.embed(a as never);
      default:
        throw new Error(`unknown op ${req.op}`);
    }
  };
  port.on('message', (e) => {
    const req = e.data as Request | null;
    if (!req || typeof req.id !== 'number' || typeof req.op !== 'string') return;
    void handle(req)
      .then((result) => port.postMessage({ id: req.id, ok: true, result }))
      .catch((err) =>
        port.postMessage({ id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) }),
      );
  });
  port.on('close', () => {
    ports.delete(port);
    core.closeSession(session);
  });
  port.start?.();
}

const parentPort = (process as unknown as { parentPort: PortLike }).parentPort;
parentPort.on('message', (e) => {
  const msg = e.data as { type?: string } | null;
  if (msg?.type === 'port' && e.ports[0]) wirePort(e.ports[0]);
});

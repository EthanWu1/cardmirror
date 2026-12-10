/**
 * Verba card library — utilityProcess entry (compiled by tsc to
 * dist/verba-library-service.js). A thin message shim over
 * verba-library-core.ts: the database stays open here, read-only, and a
 * slow cold query runs in this process, never in the browser process.
 *
 * Messages from main: { id, op: 'check' | 'search', path, query?, strict?, prefix? }
 * Replies:            { id, result } or { id, error }
 * Env: CM_HOME (the user's home folder, for Verba's usual place).
 */

import * as os from 'node:os';
import { VerbaHost } from './verba-library-core.js';

interface Req {
  id: number;
  op: 'check' | 'search';
  path: string | null;
  query?: string;
  strict?: boolean;
  prefix?: boolean;
}

interface PortLike {
  on(event: 'message', cb: (e: { data: unknown }) => void): void;
  postMessage(msg: unknown): void;
}

const host = new VerbaHost(process.env['CM_HOME'] || os.homedir());
const parentPort = (process as unknown as { parentPort: PortLike }).parentPort;

parentPort.on('message', (e) => {
  const req = e.data as Req;
  if (!req || typeof req.id !== 'number') return;
  try {
    const p = typeof req.path === 'string' ? req.path : null;
    if (req.op === 'check') {
      parentPort.postMessage({ id: req.id, result: host.check(p) });
    } else if (req.op === 'search') {
      const result = host.search(p, String(req.query ?? ''), { strict: req.strict !== false, prefix: req.prefix === true });
      parentPort.postMessage({ id: req.id, result });
    }
  } catch (err) {
    parentPort.postMessage({ id: req.id, error: err instanceof Error ? err.message : String(err) });
  }
});

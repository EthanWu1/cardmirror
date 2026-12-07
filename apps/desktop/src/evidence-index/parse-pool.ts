/**
 * worker_threads pool for the evidence index service: each worker runs the
 * DOM-free parsers (parse-worker.ts) on one file at a time, so a big .docx
 * never stalls query answering on the service's main thread.
 *
 * A worker that errors, exits or blows the per-file timeout is terminated
 * and replaced on the next job; its job rejects (the core then indexes that
 * file version with no rows).
 */

import { Worker } from 'node:worker_threads';
import type { EvidenceSearchRow } from '../../../../src/editor/file-search.js';
import type { ParseJob } from './core.js';

export const PARSE_TIMEOUT_MS = 60_000;

interface Slot {
  worker: Worker | null;
  busy: boolean;
}

interface Pending {
  job: ParseJob;
  resolve: (rows: EvidenceSearchRow[]) => void;
  reject: (err: Error) => void;
}

export interface ParsePool {
  parse(job: ParseJob): Promise<EvidenceSearchRow[]>;
  close(): Promise<void>;
}

export function createParsePool(
  workerPath: string,
  size: number,
  opts: { timeoutMs?: number; eval?: boolean } = {},
): ParsePool {
  const timeoutMs = opts.timeoutMs ?? PARSE_TIMEOUT_MS;
  const slots: Slot[] = Array.from({ length: Math.max(1, size) }, () => ({ worker: null, busy: false }));
  const waiting: Pending[] = [];
  let nextId = 1;
  let closed = false;

  // A heap cap per worker: a pathological document kills its worker (the
  // job fails), not the service.
  const spawn = (): Worker =>
    new Worker(workerPath, {
      ...(opts.eval ? { eval: true } : {}),
      resourceLimits: { maxOldGenerationSizeMb: 1536 },
    });

  function run(slot: Slot, item: Pending): void {
    slot.busy = true;
    let worker: Worker;
    try {
      worker = slot.worker ??= spawn();
    } catch (err) {
      slot.busy = false;
      item.reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    const id = nextId++;
    let settled = false;
    const done = (fn: () => void, kill: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.off('message', onMessage);
      worker.off('error', onError);
      worker.off('exit', onExit);
      if (kill) {
        void worker.terminate().catch(() => {});
        if (slot.worker === worker) slot.worker = null;
      }
      slot.busy = false;
      fn();
      next();
    };
    const onMessage = (m: { id: number; ok: boolean; rows?: EvidenceSearchRow[]; error?: string }): void => {
      if (!m || m.id !== id) return;
      if (m.ok) done(() => item.resolve(m.rows ?? []), false);
      else done(() => item.reject(new Error(m.error ?? 'parse failed')), false);
    };
    const onError = (err: Error): void => done(() => item.reject(err), true);
    const onExit = (): void => done(() => item.reject(new Error('parse worker exited')), true);
    const timer = setTimeout(() => done(() => item.reject(new Error('parse timeout')), true), timeoutMs);
    worker.on('message', onMessage);
    worker.on('error', onError);
    worker.on('exit', onExit);
    const { job } = item;
    // Copy into a transferable buffer of exactly the file's bytes.
    const bytes = new Uint8Array(job.bytes.byteLength);
    bytes.set(job.bytes);
    worker.postMessage(
      { id, bytes, format: job.format, entry: job.entry, limits: job.limits },
      [bytes.buffer],
    );
  }

  function next(): void {
    if (closed) return;
    for (const slot of slots) {
      if (!waiting.length) return;
      if (!slot.busy) run(slot, waiting.shift()!);
    }
  }

  return {
    parse(job) {
      if (closed) return Promise.reject(new Error('pool closed'));
      return new Promise((resolve, reject) => {
        waiting.push({ job, resolve, reject });
        next();
      });
    },
    async close() {
      closed = true;
      for (const w of waiting.splice(0)) w.reject(new Error('pool closed'));
      await Promise.all(slots.map((s) => s.worker?.terminate().catch(() => 0)));
    },
  };
}

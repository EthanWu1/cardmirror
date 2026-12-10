/**
 * worker_threads pool for the card library (same shape as the evidence
 * index's parse-pool.ts): each worker reads one Word file at a time, so a
 * big document never stalls the service's query thread. A worker that
 * errors, exits or runs past the timeout is terminated and replaced on the
 * next job; only that job fails.
 */

import { Worker } from 'node:worker_threads';
import type { ExportWant, ExportedCard, ExtractedCard } from './extract.js';

export const CARD_PARSE_TIMEOUT_MS = 90_000;

export interface CardWorkerJob {
  op: 'extract' | 'card' | 'export';
  bytes: Uint8Array;
  idx?: number;
  tag?: string;
  want?: ExportWant[];
}

export interface CardPool {
  extract(bytes: Uint8Array): Promise<ExtractedCard[]>;
  card(bytes: Uint8Array, idx: number, tag: string): Promise<unknown>;
  exportCards(bytes: Uint8Array, want: ExportWant[]): Promise<Array<ExportedCard | null>>;
  close(): Promise<void>;
}

interface Slot {
  worker: Worker | null;
  busy: boolean;
}

interface Pending {
  job: CardWorkerJob;
  resolve: (v: unknown) => void;
  reject: (err: Error) => void;
}

export function createCardPool(workerPath: string, size: number, opts: { timeoutMs?: number } = {}): CardPool {
  const timeoutMs = opts.timeoutMs ?? CARD_PARSE_TIMEOUT_MS;
  const slots: Slot[] = Array.from({ length: Math.max(1, size) }, () => ({ worker: null, busy: false }));
  const waiting: Pending[] = [];
  let nextId = 1;
  let closed = false;

  const spawn = (): Worker => new Worker(workerPath, { resourceLimits: { maxOldGenerationSizeMb: 1536 } });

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
    const onMessage = (m: { id: number; ok: boolean; result?: unknown; error?: string }): void => {
      if (!m || m.id !== id) return;
      if (m.ok) done(() => item.resolve(m.result), false);
      else done(() => item.reject(new Error(m.error ?? 'card worker failed')), false);
    };
    const onError = (err: Error): void => done(() => item.reject(err), true);
    const onExit = (): void => done(() => item.reject(new Error('card worker exited')), true);
    const timer = setTimeout(() => done(() => item.reject(new Error('card worker timeout')), true), timeoutMs);
    worker.on('message', onMessage);
    worker.on('error', onError);
    worker.on('exit', onExit);
    const bytes = new Uint8Array(item.job.bytes.byteLength);
    bytes.set(item.job.bytes);
    worker.postMessage({ id, op: item.job.op, bytes, idx: item.job.idx, tag: item.job.tag, want: item.job.want }, [bytes.buffer]);
  }

  function next(): void {
    if (closed) return;
    for (const slot of slots) {
      if (!waiting.length) return;
      if (!slot.busy) run(slot, waiting.shift()!);
    }
  }

  const submit = (job: CardWorkerJob): Promise<unknown> => {
    if (closed) return Promise.reject(new Error('pool closed'));
    return new Promise((resolve, reject) => {
      waiting.push({ job, resolve, reject });
      next();
    });
  };

  return {
    extract: (bytes) => submit({ op: 'extract', bytes }) as Promise<ExtractedCard[]>,
    card: (bytes, idx, tag) => submit({ op: 'card', bytes, idx, tag }),
    exportCards: (bytes, want) => submit({ op: 'export', bytes, want }) as Promise<Array<ExportedCard | null>>,
    async close() {
      closed = true;
      for (const w of waiting.splice(0)) w.reject(new Error('pool closed'));
      await Promise.all(slots.map((s) => s.worker?.terminate().catch(() => 0)));
    },
  };
}

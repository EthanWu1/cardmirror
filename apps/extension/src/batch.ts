/**
 * The batch list (popup "Batch: add to list"), kept in storage.session.
 *
 * Every change is a read-modify-write of one storage entry, so changes run
 * one after another through a promise chain: two quick cuts both land. The
 * list holds at most MAX_BATCH selections, the most the app takes in one
 * request; past that, adding says so instead of dropping anything later.
 */

import type { Collected, CollectedSelection } from './collect.js';

export const MAX_BATCH = 50;

export interface Batch {
  url: string;
  collected: Collected;
  selections: CollectedSelection[];
}

export interface StorageAreaLike {
  get(keys: string[]): Promise<Record<string, any>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string): Promise<void>;
}

export type AddResult = { added: true; count: number; restarted: boolean } | { added: false; count: number };

export class BatchList {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly area: StorageAreaLike) {}

  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private async read(): Promise<Batch | null> {
    const s = await this.area.get(['batch']);
    return (s['batch'] as Batch | undefined) ?? null;
  }

  get(): Promise<Batch | null> {
    return this.locked(() => this.read());
  }

  /** Add a selection; a cut from another page starts a new list. */
  add(c: Collected): Promise<AddResult> {
    return this.locked(async () => {
      const b = await this.read();
      const sel = c.selection!;
      if (b && b.url === c.page.url) {
        if (b.selections.length >= MAX_BATCH) return { added: false, count: b.selections.length };
        b.selections.push(sel);
        await this.area.set({ batch: b });
        return { added: true, count: b.selections.length, restarted: false };
      }
      await this.area.set({ batch: { url: c.page.url, collected: c, selections: [sel] } });
      return { added: true, count: 1, restarted: !!b };
    });
  }

  clear(): Promise<void> {
    return this.locked(() => this.area.remove('batch'));
  }

  /** Send the list with `send`; it is cleared only when that worked. */
  send(send: (b: Batch) => Promise<{ ok: boolean; message: string }>): Promise<{ ok: boolean; message: string }> {
    return this.locked(async () => {
      const b = await this.read();
      if (!b || b.selections.length === 0) return { ok: false, message: 'The list is empty.' };
      const r = await send(b);
      if (r.ok) await this.area.remove('batch');
      return r;
    });
  }
}

export function addMessage(r: AddResult): { ok: boolean; message: string } {
  if (!r.added) return { ok: false, message: `The list is full (${MAX_BATCH}). Send it, then start a new one.` };
  return { ok: true, message: `${r.restarted ? 'New page, new list. ' : ''}Added (${r.count} in the list).` };
}

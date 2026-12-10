/**
 * The batch queue (side panel, Batch on): finished cards waiting to be
 * sent together, kept in storage.session so they survive the panel
 * closing.
 *
 * Every change is a read-modify-write of one storage entry, so changes run
 * one after another through a promise chain: two quick adds both land. The
 * queue holds at most MAX_BATCH cards; past that, adding says so instead
 * of dropping anything. Cards from several pages may wait together; they
 * are sent page by page, in the order they were added.
 */

import type { CollectedPage } from './collect.js';
import type { OutCard, OutGroup, SendResult } from './bridge-client.js';

export const MAX_BATCH = 100;

export interface QueuedCard {
  id: string;
  page: CollectedPage;
  card: OutCard;
  /** The page's title, for the list. */
  label: string;
}

export interface StorageAreaLike {
  get(keys: string[]): Promise<Record<string, any>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string): Promise<void>;
}

export type AddResult = { added: true; count: number } | { added: false; count: number };

const KEY = 'queue';

/** Consecutive cards from the same page go in one group, in order. */
export function groupByPage(items: readonly QueuedCard[]): OutGroup[] {
  const out: OutGroup[] = [];
  for (const it of items) {
    const last = out[out.length - 1];
    if (last && last.page.url === it.page.url && last.page.pageNumber === it.page.pageNumber) last.cards.push(it.card);
    else out.push({ page: it.page, cards: [it.card] });
  }
  return out;
}

export class CardQueue {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly area: StorageAreaLike) {}

  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private async read(): Promise<QueuedCard[]> {
    const s = await this.area.get([KEY]);
    return Array.isArray(s[KEY]) ? (s[KEY] as QueuedCard[]) : [];
  }

  list(): Promise<QueuedCard[]> {
    return this.locked(() => this.read());
  }

  add(item: QueuedCard): Promise<AddResult> {
    return this.locked(async () => {
      const q = await this.read();
      if (q.length >= MAX_BATCH) return { added: false, count: q.length };
      q.push(item);
      await this.area.set({ [KEY]: q });
      return { added: true, count: q.length };
    });
  }

  remove(id: string): Promise<void> {
    return this.locked(async () => {
      const q = (await this.read()).filter((i) => i.id !== id);
      await this.area.set({ [KEY]: q });
    });
  }

  clear(): Promise<void> {
    return this.locked(() => this.area.remove(KEY));
  }

  /** Send with `send`; what was sent leaves the queue, the rest stays. */
  send(send: (groups: OutGroup[]) => Promise<SendResult>): Promise<SendResult> {
    return this.locked(async () => {
      const q = await this.read();
      if (q.length === 0) return { ok: false, message: 'The batch is empty.', sent: 0 };
      const r = await send(groupByPage(q));
      const rest = q.slice(r.sent);
      if (rest.length) await this.area.set({ [KEY]: rest });
      else await this.area.remove(KEY);
      return r;
    });
  }
}

export function addMessage(r: AddResult): { ok: boolean; message: string } {
  if (!r.added) return { ok: false, message: `The batch is full (${MAX_BATCH}). Send it, then start a new one.` };
  return { ok: true, message: `Added to the batch (${r.count}).` };
}

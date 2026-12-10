/** Cut to CardMirror extension: the batch queue keeps every quick add,
 *  says when it is full, and sends page by page, keeping what failed. */
import { describe, expect, it } from 'vitest';
import { addMessage, CardQueue, groupByPage, MAX_BATCH, type QueuedCard, type StorageAreaLike } from '../../apps/extension/src/batch';

/** storage.session with a delay on every call, so unlocked updates would interleave. */
function slowArea(): StorageAreaLike & { data: Record<string, unknown> } {
  const data: Record<string, unknown> = {};
  const later = <T>(v: () => T): Promise<T> => new Promise((r) => setTimeout(() => r(v()), Math.random() * 5));
  return {
    data,
    get: (keys) => later(() => Object.fromEntries(keys.filter((k) => k in data).map((k) => [k, structuredClone(data[k])]))),
    set: (o) => later(() => void Object.assign(data, structuredClone(o))),
    remove: (k) => later(() => void delete data[k]),
  };
}

let n = 0;
const item = (url: string, text: string): QueuedCard => ({
  id: `q${++n}`,
  page: { url, canonicalUrl: '', title: 'T', meta: [], jsonLd: [], pageNumber: '', isPdf: false, bylines: [], authorBio: [] },
  card: { text, before: [], after: [] },
  label: 'T',
});

describe('batch queue', () => {
  it('quick adds all land, in order', async () => {
    const q = new CardQueue(slowArea());
    await Promise.all(Array.from({ length: 10 }, (_, i) => q.add(item('https://a.example/', `s${i}`))));
    expect((await q.list()).map((s) => s.card.text)).toEqual(Array.from({ length: 10 }, (_, i) => `s${i}`));
  });

  it('stops at the cap with a message instead of dropping later', async () => {
    const q = new CardQueue(slowArea());
    for (let i = 0; i < MAX_BATCH; i++) await q.add(item('https://a.example/', `s${i}`));
    const r = await q.add(item('https://a.example/', 'one too many'));
    expect(r.added).toBe(false);
    expect(addMessage(r)).toEqual({ ok: false, message: `The batch is full (${MAX_BATCH}). Send it, then start a new one.` });
    expect(await q.list()).toHaveLength(MAX_BATCH);
  });

  it('groups consecutive cards by page, in order', () => {
    const g = groupByPage([item('https://a.example/', 'a1'), item('https://a.example/', 'a2'), item('https://b.example/', 'b1'), item('https://a.example/', 'a3')]);
    expect(g.map((x) => [x.page.url, x.cards.map((c) => c.text)])).toEqual([
      ['https://a.example/', ['a1', 'a2']],
      ['https://b.example/', ['b1']],
      ['https://a.example/', ['a3']],
    ]);
  });

  it('send removes what was sent and keeps the rest; remove and clear work', async () => {
    const q = new CardQueue(slowArea());
    const a = item('https://a.example/', 'a');
    await q.add(a);
    await q.add(item('https://b.example/', 'b'));
    await q.add(item('https://c.example/', 'c'));
    expect((await q.send(async () => ({ ok: false, message: 'no', sent: 1 }))).ok).toBe(false);
    expect((await q.list()).map((i) => i.card.text)).toEqual(['b', 'c']);
    await q.remove((await q.list())[0]!.id);
    expect((await q.list()).map((i) => i.card.text)).toEqual(['c']);
    expect((await q.send(async (groups) => ({ ok: true, message: 'yes', sent: groups.length }))).ok).toBe(true);
    expect(await q.list()).toEqual([]);
    expect((await q.send(async () => ({ ok: true, message: '', sent: 0 }))).message).toBe('The batch is empty.');
  });
});

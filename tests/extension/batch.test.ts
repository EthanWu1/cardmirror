/** Cut to CardMirror extension: the batch list keeps every quick cut and
 *  says when it is full. */
import { describe, expect, it } from 'vitest';
import { addMessage, BatchList, MAX_BATCH, type StorageAreaLike } from '../../apps/extension/src/batch';
import type { Collected } from '../../apps/extension/src/collect';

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

const cut = (url: string, text: string): Collected => ({
  page: { url, canonicalUrl: '', title: 'T', meta: [], jsonLd: [], pageNumber: '', isPdf: false },
  selection: { text, before: [], after: [] },
});

describe('batch list', () => {
  it('quick cuts all land, in order', async () => {
    const list = new BatchList(slowArea());
    await Promise.all(Array.from({ length: 10 }, (_, i) => list.add(cut('https://a.example/', `s${i}`))));
    const b = await list.get();
    expect(b?.selections.map((s) => s.text)).toEqual(Array.from({ length: 10 }, (_, i) => `s${i}`));
  });

  it('stops at the cap with a message instead of dropping later', async () => {
    const list = new BatchList(slowArea());
    for (let i = 0; i < MAX_BATCH; i++) await list.add(cut('https://a.example/', `s${i}`));
    const r = await list.add(cut('https://a.example/', 'one too many'));
    expect(r.added).toBe(false);
    expect(addMessage(r)).toEqual({ ok: false, message: `The list is full (${MAX_BATCH}). Send it, then start a new one.` });
    expect((await list.get())?.selections).toHaveLength(MAX_BATCH);
  });

  it('another page starts a new list; send clears only on success', async () => {
    const list = new BatchList(slowArea());
    await list.add(cut('https://a.example/', 'a'));
    expect(addMessage(await list.add(cut('https://b.example/', 'b'))).message).toBe('New page, new list. Added (1 in the list).');
    expect((await list.send(async () => ({ ok: false, message: 'no' }))).ok).toBe(false);
    expect((await list.get())?.selections).toHaveLength(1);
    expect((await list.send(async () => ({ ok: true, message: 'yes' }))).ok).toBe(true);
    expect(await list.get()).toBeNull();
  });
});

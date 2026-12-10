/**
 * Opt-in live check for Find this book: asks Open Library once per book
 * and prints what came back and how long it took. Skipped unless
 * CM_LIVE=1 (it needs the network and Open Library's goodwill).
 *
 *   CM_LIVE=1 npx vitest run tests/editor/find-book-live.test.ts
 *
 * Requests go out with the generic "CardMirror" User-Agent the desktop's
 * API fetch sends, one second apart, and nothing about the user.
 */
import { describe, expect, it } from 'vitest';
import { bookQueryOf, findBook } from '../../src/editor/research/find-book.js';
import type { FetchResult } from '../../src/editor/card-resolve.js';

const live = process.env['CM_LIVE'] === '1';

async function nodeFetch(url: string): Promise<FetchResult> {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'CardMirror', Accept: 'application/json' }, redirect: 'follow' });
    if (!r.ok) return { ok: false, status: r.status, error: `The site answered ${r.status}` };
    if (!/json/i.test(r.headers.get('content-type') ?? '')) return { ok: false, error: 'not JSON' };
    return { ok: true, kind: 'json', text: await r.text(), finalUrl: r.url };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

const BOOKS: Array<[string, string]> = [
  ['The Tragedy of Great Power Politics', 'John J. Mearsheimer'],
  ['The Precipice: Existential Risk and the Future of Humanity', 'Toby Ord'],
  ['The Doomsday Machine: Confessions of a Nuclear War Planner', 'Daniel Ellsberg'],
  ['Leviathan', 'Thomas Hobbes'],
];

describe.skipIf(!live)('find this book, live', () => {
  it('Open Library answers for well-known debate books', async () => {
    for (const [title, author] of BOOKS) {
      const q = bookQueryOf(title, author)!;
      const r = await findBook(q, { fetch: nodeFetch });
      console.log(`${q.title} | Open Library: ${r.openLibrary.state} ${r.openLibrary.note} (${r.openLibrary.ms} ms) | ${r.options.map((o) => o.label).join(' > ')}`);
      expect(['found', 'none']).toContain(r.openLibrary.state);
      await new Promise((res) => setTimeout(res, 1000));
    }
  }, 60_000);
});

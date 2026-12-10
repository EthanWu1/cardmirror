/**
 * Opt-in live check: read article pages the way Card from URL does, through
 * the desktop's vetted fetch. Calls the real sites.
 *
 *   npx tsx scripts/live-card-check.ts <article url> [more urls]
 */
import { JSDOM } from 'jsdom';
import * as articleFetch from '../apps/desktop/src/article-fetch.js';
import { resolveSource, type Fetcher } from '../src/editor/card-resolve.js';

(globalThis as unknown as { DOMParser: unknown }).DOMParser = new JSDOM('').window.DOMParser;
const mod = articleFetch as unknown as { fetchArticle?: typeof articleFetch.fetchArticle; default?: { fetchArticle: typeof articleFetch.fetchArticle } };
const fetchArticle = mod.fetchArticle ?? mod.default!.fetchArticle;
const fetcher: Fetcher = (url, mode) => fetchArticle(url, { mode: mode === 'api' ? 'api' : 'page' }) as ReturnType<Fetcher>;

async function main(): Promise<void> {
  for (const url of process.argv.slice(2)) {
    const t0 = Date.now();
    try {
      const r = await resolveSource({ kind: 'url', url }, { fetch: fetcher });
      const a = r?.article;
      console.log(`${url} -> ${a ? `${a.paragraphs.length} paragraphs, author: ${a.meta.authors.map((x) => x.name).join(', ') || '(none)'}` : 'nothing'} (${Date.now() - t0} ms)`);
    } catch (err) {
      console.log(`${url} -> failed: ${err instanceof Error ? err.message : String(err)} (${Date.now() - t0} ms)`);
    }
    await new Promise((res) => setTimeout(res, 4000));
  }
}

void main();

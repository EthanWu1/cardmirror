/**
 * Opt-in live check of Research's news articles. Calls the real services:
 * each news source through the desktop's vetted fetch
 * (apps/desktop/src/article-fetch.ts), parsed by news-api.ts, then the top
 * article's page read the way Card from URL reads it (card-resolve.ts).
 * Sends the query words only. Spaced to each source's pace.
 *
 *   npx tsx scripts/live-news-check.ts
 *   npx tsx scripts/live-news-check.ts "carbon tax" "minimum wage"
 */
import { JSDOM } from 'jsdom';
import * as articleFetch from '../apps/desktop/src/article-fetch.js';
import { MAGAZINES, NEWS_SOURCES, newsUrl, parseGdelt, parseMagazine, rankArticles, type NewsArticle } from '../src/editor/research/news-api.js';
import { DEFAULT_FILTERS } from '../src/editor/research/research-api.js';
import { resolveSource, type Fetcher } from '../src/editor/card-resolve.js';

// Card from URL parses pages with DOMParser (the renderer has one; Node does not).
(globalThis as unknown as { DOMParser: unknown }).DOMParser = new JSDOM('').window.DOMParser;

// apps/desktop is CommonJS: under tsx its exports may sit on `default`.
const mod = articleFetch as unknown as { fetchArticle?: typeof articleFetch.fetchArticle; default?: { fetchArticle: typeof articleFetch.fetchArticle } };
const fetchArticle = mod.fetchArticle ?? mod.default!.fetchArticle;
const fetcher: Fetcher = (url, mode) => fetchArticle(url, { mode: mode === 'api' ? 'api' : 'page' }) as ReturnType<Fetcher>;

const QUERIES = ['nuclear war extinction', 'carbon tax', 'minimum wage unemployment', 'artificial intelligence regulation', 'immigration economy'];
const BUDGET_MS = 8000;

async function main(): Promise<void> {
  const queries = process.argv.length > 2 ? process.argv.slice(2) : QUERIES;
  const tally: Record<string, { ok: number; asked: number; ms: number[] }> = {};
  const samples: NewsArticle[] = [];
  for (const q of queries) {
    const now = new Date();
    const lists = await Promise.all(
      NEWS_SOURCES.map(async (s) => {
        const url = newsUrl(s, q, DEFAULT_FILTERS, now);
        const t = (tally[s] ??= { ok: 0, asked: 0, ms: [] });
        if (!url) return [];
        t.asked++;
        const t0 = Date.now();
        const r = await Promise.race([fetcher(url, 'api'), new Promise<null>((res) => setTimeout(() => res(null), BUDGET_MS))]);
        const ms = Date.now() - t0;
        t.ms.push(ms);
        const list = r && r.ok && r.text ? (s === 'gdelt' ? parseGdelt(r.text) : parseMagazine(s, r.text)) : null;
        if (list) t.ok++;
        console.log(`  ${q} | ${s}: ${r === null ? 'over 8 s' : r.ok ? `${list?.length ?? 'unreadable'} articles` : `${r.status ?? ''} ${r.error}`} in ${ms} ms`);
        return list ?? [];
      }),
    );
    const ranked = rankArticles(lists.flat(), q, DEFAULT_FILTERS, now);
    console.log(`${q}: ${ranked.length} after merging; top: ${ranked[0] ? `${ranked[0].article.title} | ${ranked[0].article.outlet}` : '-'}`);
    if (ranked[0]) samples.push(ranked[0].article);
    // Each source's pace: the slowest is Carbon Brief (10 s).
    await new Promise((res) => setTimeout(res, 10_500));
  }
  console.log('\nPer source (answers within 8 s / asked, median ms):');
  for (const [s, t] of Object.entries(tally)) {
    const sorted = [...t.ms].sort((a, b) => a - b);
    console.log(`  ${s}: ${t.ok}/${t.asked}, median ${sorted[Math.floor(sorted.length / 2)] ?? '-'} ms${s in MAGAZINES ? '' : ' (extra)'}`);
  }
  console.log('\nCut a card on each query’s top article (Card from URL’s reader):');
  for (const a of samples) {
    try {
      const r = await resolveSource({ kind: 'url', url: a.url }, { fetch: fetcher });
      const art = r?.article;
      console.log(`  ${a.outlet} | ${a.url} -> ${art ? `${art.paragraphs.length} paragraphs, author: ${art.meta.authors.map((x) => x.name).join(', ') || '(none)'}, date: ${art.meta.date ? JSON.stringify(art.meta.date) : '(none)'}` : 'nothing'}`);
    } catch (err) {
      console.log(`  ${a.outlet} | ${a.url} -> failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

void main();

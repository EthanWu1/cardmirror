/**
 * Opt-in live check of Research's news articles: the real GDELT request
 * through the desktop's vetted fetch (apps/desktop/src/article-fetch.ts),
 * parsed and ranked by news-api.ts. Sends the query words only.
 *
 *   npx tsx scripts/live-news-check.ts "nuclear war causes extinction"
 */
import * as articleFetch from '../apps/desktop/src/article-fetch.js';
import { gdeltUrl, parseGdelt, rankArticles } from '../src/editor/research/news-api.js';
import { DEFAULT_FILTERS } from '../src/editor/research/research-api.js';

// apps/desktop is CommonJS: under tsx its exports may sit on `default`.
const mod = articleFetch as unknown as { fetchArticle?: typeof articleFetch.fetchArticle; default?: { fetchArticle: typeof articleFetch.fetchArticle } };
const fetchArticle = mod.fetchArticle ?? mod.default!.fetchArticle;

async function main(): Promise<void> {
  const q = process.argv[2] ?? 'nuclear war causes extinction';
  const url = gdeltUrl(q);
  if (!url) throw new Error('no usable words');
  for (let attempt = 1; attempt <= 6; attempt++) {
    const t0 = Date.now();
    const r = await fetchArticle(url, { mode: 'api' });
    const ms = Date.now() - t0;
    if (!r.ok) {
      console.log(`attempt ${attempt}: failed in ${ms} ms (${r.status ?? ''} ${r.error})`);
      await new Promise((res) => setTimeout(res, 12_000));
      continue;
    }
    const t1 = Date.now();
    const list = r.kind === 'json' ? parseGdelt(r.text) : null;
    const ranked = list ? rankArticles(list, q, DEFAULT_FILTERS, new Date()) : [];
    console.log(`attempt ${attempt}: fetch ${ms} ms, parse+rank ${Date.now() - t1} ms; ${list?.length ?? 'not JSON'} parsed, ${ranked.length} after merging`);
    for (const a of ranked.slice(0, 5)) console.log(`- ${a.article.title} | ${a.article.outlet} | ${a.why}${a.strong ? ' | strong' : ''}`);
    return;
  }
}

void main();

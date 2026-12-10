// @vitest-environment jsdom
/**
 * Opt-in live smoke test for the Research panel's policy sources: asks the
 * real endpoints once each and prints how many results each returned.
 * Skipped unless CM_LIVE=1 (it needs the network and the sites' goodwill).
 *
 *   CM_LIVE=1 npx vitest run tests/editor/research-policy-live.test.ts
 *
 * Requests go out with the same generic User-Agent the desktop app's API
 * fetch sends, and nothing about the user.
 */
import { describe, expect, it } from 'vitest';
import { RateLimiter, newHandle, searchAll, type SourceName } from '../../src/editor/research/research-api.js';
import { POLICY_SOURCES } from '../../src/editor/research/policy-sources.js';
import type { FetchResult } from '../../src/editor/card-resolve.js';

const live = process.env['CM_LIVE'] === '1';

/** Like the desktop's 'api' mode: JSON or XML only, a size cap, a generic User-Agent. */
async function nodeFetch(url: string): Promise<FetchResult> {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'CardMirror', Accept: 'application/json, application/xml;q=0.9' }, redirect: 'follow' });
    if (!r.ok) return { ok: false, status: r.status, error: `The site answered ${r.status}` };
    const type = r.headers.get('content-type') ?? '';
    const kind = /json/i.test(type) ? 'json' : /xml/i.test(type) ? 'xml' : null;
    if (!kind) return { ok: false, error: 'The lookup service sent something unexpected.' };
    const text = await r.text();
    if (text.length > 5 * 1024 * 1024) return { ok: false, error: 'The lookup answer is too large.' };
    return { ok: true, kind, text, finalUrl: r.url };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

describe.skipIf(!live)('policy sources, live', () => {
  it('each source answers a common debate query', async () => {
    const counts: Partial<Record<SourceName, number>> = {};
    const out = await searchAll('nuclear deterrence', { date: 'any', type: 'any', freeOnly: false }, { fetch: nodeFetch, limiter: new RateLimiter(), groups: { papers: false } }, newHandle());
    for (const s of POLICY_SOURCES) counts[s] = out.results.filter((r) => typeof r.work.ranks[s] === 'number').length;
    // Counts only: no titles or names in the log.
    console.log('CM_LIVE policy counts', JSON.stringify({ status: out.status, counts, total: out.results.length, notes: out.notes }));
    expect(out.results.length).toBeGreaterThan(0);
  }, 30_000);
});

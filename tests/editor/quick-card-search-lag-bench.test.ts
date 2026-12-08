// @vitest-environment jsdom
/**
 * Search Evidence renderer-side lag bench: main-thread time per keystroke
 * (the input handler) and per reply (turning a page of hits into rows),
 * with a fake index service that answers every query with a full page of
 * realistic hits (long card bodies). Opt-in:
 *
 *   CM_BENCH=1 node ../../node_modules/vitest/vitest.mjs run tests/editor/quick-card-search-lag-bench.test.ts
 *
 * jsdom is slower than Chromium at DOM work, so these are upper bounds;
 * the packaged app is the real confirmation.
 */

import { describe, it, expect, vi } from 'vitest';
import type { EvidenceIndexClient } from '../../src/editor/evidence-search-client.js';
import type {
  EvidenceHit,
  EvidenceIndexStatus,
  EvidenceQueryParams,
  EvidenceQueryResult,
} from '../../src/editor/evidence-index-protocol.js';

const hostState = vi.hoisted(() => ({
  files: [] as Array<{ path: string; relPath: string; mtimeMs: number; size: number }>,
}));
const svc = vi.hoisted(() => ({ client: null as EvidenceIndexClient | null }));

vi.mock('../../src/editor/host/index.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../src/editor/host/index.js')>();
  return {
    ...mod,
    getElectronHost: () => ({ readFileAtPath: async () => null, listFilesRecursive: async () => [] }),
  };
});
vi.mock('../../src/editor/file-search-client.js', async () => {
  const { makeFakeFileIndexClient } = await import('./_fake-file-index.js');
  return {
    getFileIndexClient: async () => makeFakeFileIndexClient(hostState),
    setFileIndexClientForTests: () => {},
  };
});
vi.mock('../../src/editor/evidence-search-client.js', () => ({
  getEvidenceIndexClient: async () => svc.client,
  noteEvidenceFileSaved: () => {},
}));

import { quickCardSearchUI } from '../../src/editor/quick-card-search-ui.js';
import { settings } from '../../src/editor/settings.js';
import { evidenceSnippet } from '../../src/editor/evidence-tier.js';

const STATUS: EvidenceIndexStatus = { files: 5000, rows: 800_000, pending: 0, corpusFiles: 5000, synced: true, importedIdb: true, segments: 40 };

const WORDS = 'the climate change warming causes extinction nuclear war escalation economy collapse hegemony decline trade deterrence fails'.split(' ');
function body(n: number, seed: number): string {
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(WORDS[(i * 7 + seed * 13) % WORDS.length]!);
  return out.join(' ');
}

/** What the service sends for one row today: a long card body, the text
 *  trimmed to 400 chars, the snippet from evidenceSnippet. */
function hit(query: string, i: number): EvidenceHit {
  const text = body(600, i); // a ~4,000-char card body
  return {
    kind: 'body',
    filePath: `/root/File ${i % 40}.docx`,
    fileName: `File ${i % 40}`,
    relPath: `File ${i % 40}.docx`,
    mtimeMs: 3,
    label: body(12, i),
    text: text.length > 400 ? `${text.slice(0, 399)}…` : text,
    snippet: evidenceSnippet(text, query),
    anchor: { quote: text.slice(0, 40), prefix: '', suffix: '', approxPos: i * 100 },
    from: i * 100,
    to: i * 100 + text.length,
    tier: 4,
  };
}

const settle = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
function pct(xs: number[], p: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
}
const r1 = (n: number): number => Math.round(n * 10) / 10;

describe.skipIf(!process.env['CM_BENCH'])('Search Evidence renderer lag bench', () => {
  it('main-thread time per keystroke and per reply', { timeout: 120_000 }, async () => {
    hostState.files = [{ path: '/root/Aff.cmir', relPath: 'Aff.cmir', mtimeMs: 3, size: 1 }];
    settings.set('fileSearchRoots', ['/root']);
    settings.set('fileSearchExclusions', []);
    const queries: Array<{ params: EvidenceQueryParams; resolve: (r: EvidenceQueryResult) => void; at: number }> = [];
    svc.client = {
      sync: async () => ({ queued: 0, removed: 0 }),
      saved: async () => {},
      semantic: async () => null,
      query: (params) => new Promise((resolve) => queries.push({ params, resolve, at: performance.now() })),
      page: async (p) => ({ qid: p.qid, cancelled: true, total: 0, offset: 0, hits: [], status: STATUS, tookMs: 0 }),
      cancel: () => {},
      status: async () => STATUS,
      importBatch: async () => ({ accepted: 0 }),
      importDone: async () => {},
      onChanged: () => () => {},
      onStatus: () => () => {},
    } as EvidenceIndexClient;

    quickCardSearchUI.open({ view: null, paneEl: null, runCommand: () => {}, openFilePath: () => {}, mode: 'evidence' });
    await settle(30);
    const input = document.querySelector<HTMLInputElement>('.pmd-qcs-input')!;
    const keyMs: number[] = [];
    const replyMs: number[] = [];
    const replyBytes: number[] = [];
    const keyToRows: number[] = [];
    const phrases = ['climate change', 'nuclear war escalation', 'hegemony decline'];
    for (let round = 0; round < 3; round++) {
      for (const phrase of phrases) {
        for (let i = 2; i <= phrase.length; i++) {
          const q = phrase.slice(0, i);
          const typedAt = performance.now();
          input.value = q;
          const a = performance.now();
          input.dispatchEvent(new Event('input', { bubbles: true }));
          keyMs.push(performance.now() - a);
          await settle(20); // one frame: the query goes out
          const pending = queries.splice(0);
          const last = pending[pending.length - 1];
          if (!last) continue;
          const total = 3000;
          const hits = Array.from({ length: last.params.limit }, (_x, k) => hit(q, k + i));
          const res: EvidenceQueryResult = { qid: last.params.qid, cancelled: false, total, offset: 0, hits, status: STATUS, tookMs: 5 };
          replyBytes.push(JSON.stringify(res).length);
          const b = performance.now();
          last.resolve(res);
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
          replyMs.push(performance.now() - b);
          keyToRows.push(performance.now() - typedAt);
          expect(document.querySelectorAll('.pmd-qcs-row').length).toBeGreaterThan(0);
        }
      }
    }
    const domNodes = document.querySelectorAll('.pmd-qcs-results *').length;
    const snippetChars = [...document.querySelectorAll('.pmd-qcs-row-snippet')].map((el) => (el.textContent ?? '').length);
    const report = {
      inputHandlerMs: { p50: r1(pct(keyMs, 50)), p95: r1(pct(keyMs, 95)), max: r1(Math.max(...keyMs)) },
      replyRenderMs: { p50: r1(pct(replyMs, 50)), p95: r1(pct(replyMs, 95)), max: r1(Math.max(...replyMs)) },
      keyToRowsMs_incl20msFrame: { p50: r1(pct(keyToRows, 50)), p95: r1(pct(keyToRows, 95)), max: r1(Math.max(...keyToRows)) },
      replyKB: { p50: r1(pct(replyBytes, 50) / 1000), max: r1(Math.max(...replyBytes) / 1000) },
      rowsRendered: document.querySelectorAll('.pmd-qcs-row').length,
      domNodesInList: domNodes,
      maxSnippetChars: Math.max(...snippetChars),
    };
    console.log('EVIDENCE RENDERER BENCH', JSON.stringify(report, null, 2));
    quickCardSearchUI.close();
  });
});

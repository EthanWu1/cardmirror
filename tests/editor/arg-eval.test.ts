/**
 * Blind eval of Flow argument recognition. Prints dev and holdout metrics
 * for the current matcher, and guards against regressions (thresholds below
 * were set from the reported numbers minus a small margin). The
 * fixture integrity is checked too. Tuners
 * must not tune against holdout cases.
 */
import { describe, expect, it } from 'vitest';
import { ARG_LIBRARY } from '../../src/editor/flow/arg-library/index';
import { ARG_SHOW_THRESHOLD, buildArgIndex, matchArguments } from '../../src/editor/flow/flow-arg-match';
import { ARG_EVAL_CASES } from './fixtures/arg-eval/cases';
import { evaluateArgCases, formatArgEvalReport } from './fixtures/arg-eval/metrics';

const byId = new Map(ARG_LIBRARY.map((p) => [p.id, p]));

describe('arg eval set', () => {
  it('has enough cases and only known ids', () => {
    expect(ARG_EVAL_CASES.length).toBeGreaterThanOrEqual(350);
    const unknown: string[] = [];
    for (const c of ARG_EVAL_CASES) {
      for (const id of [c.expect, ...(c.alsoOk ?? [])]) {
        if (id && !byId.has(id)) unknown.push(`${id} (in "${c.text}")`);
      }
    }
    expect(unknown).toEqual([]);
  });

  it('reports metrics for the current matcher', () => {
    const index = buildArgIndex(ARG_LIBRARY);
    const report = evaluateArgCases(
      ARG_EVAL_CASES,
      (c) =>
        matchArguments(
          index,
          { text: c.text, sheetName: c.sheetName, side: c.side, parents: c.parents },
          { minConfidence: 0 },
        ).map((m) => ({ id: m.pattern.id, confidence: m.confidence })),
      (id) => byId.get(id)?.family,
      ARG_SHOW_THRESHOLD,
    );
    console.log('\n' + formatArgEvalReport(report));
    // ARG_EVAL_VERBOSE=1 lists dev-split errors only (never holdout).
    if (process.env['ARG_EVAL_VERBOSE']) {
      for (const r of report.results) {
        if (r.c.holdout) continue;
        const wrongChip = r.shown && !r.correctShown;
        const missed = r.c.expect !== null && !r.correctShown;
        if (!wrongChip && !missed) continue;
        const got = r.top ? `${r.top.id} ${r.top.confidence.toFixed(2)}` : '-';
        console.log(`[${r.c.sheetName ?? ''}] "${r.c.text}" expect=${r.c.expect} got=${got}`);
      }
    }
    expect(report.all.cases).toBe(ARG_EVAL_CASES.length);
    // Regression guard (keyword layer, chip threshold). Measured 2026-12-08:
    // dev 95.7% precision / 96.1% recall / 2.5% false chips / 99.6% top-3;
    // holdout 95.0% / 93.5% / 5.4% / 97.6%. Margins about 2 points.
    expect(report.dev.precision).toBeGreaterThanOrEqual(0.935);
    expect(report.dev.falseChipRate).toBeLessThanOrEqual(0.045);
    expect(report.dev.recall).toBeGreaterThanOrEqual(0.94);
    expect(report.holdout.precision).toBeGreaterThanOrEqual(0.93);
    expect(report.holdout.falseChipRate).toBeLessThanOrEqual(0.0761);
    expect(report.holdout.recall).toBeGreaterThanOrEqual(0.91);
    expect(report.holdout.top3Recall).toBeGreaterThanOrEqual(0.95);
  });
});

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
import { REALISTIC_CASES } from './fixtures/arg-eval/realistic';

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

describe('realistic flow shorthand (not blind, see realistic.ts)', () => {
  const index = buildArgIndex(ARG_LIBRARY);
  const top = (text: string, sheetName: string, side: 'aff' | 'neg') =>
    matchArguments(index, { text, sheetName, side })[0]?.pattern.id ?? null;

  it('recognises the shorthand people type, with few false chips', () => {
    let positives = 0;
    let correct = 0;
    let falseChips = 0;
    const misses: string[] = [];
    for (const c of REALISTIC_CASES) {
      const got = top(c.text, c.sheet, c.side);
      const ok = new Set([c.expect, ...(c.alsoOk ?? [])]);
      if (c.expect) {
        positives += 1;
        if (got && ok.has(got)) correct += 1;
        else misses.push(`"${c.text}" want ${c.expect} got ${got}`);
      } else if (got) falseChips += 1;
    }
    // Measured 2026-12-08: 81 / 84 (96.4%), 3 false chips of 18 (card tag,
    // "adv" title, "ask in cx"). Before the alias pass: 68 / 84.
    expect(correct / positives, misses.join('\n')).toBeGreaterThanOrEqual(0.93);
    expect(falseChips).toBeLessThanOrEqual(3);
  });

  it('new shorthand and typos', () => {
    expect(top('cond bd', 'States CP', 'aff')).toBe('theory-condo-bad');
    expect(top('perm dbth', 'States CP', 'aff')).toBe('cp-perm-do-both');
    expect(top('elex - dems win now, plan unpopular', 'Elex', 'neg')).toBe('da-elections');
    expect(top('fed da', 'Fed', 'neg')).toBe('da-federalism');
    expect(top('set col k', 'Set Col', 'neg')).toBe('k-setcol');
    expect(top('T - subsets', 'T Subsets', 'neg')).toBe('t-shell');
    expect(top('T usfg', 'T USFG', 'neg')).toBe('t-shell');
    expect(top('aff = ableist', 'Ableism K', 'neg')).toBe('k-ableism');
    expect(top('nuke war doesnt cause extinction', 'Warming', 'neg')).toBe('case-nuclear-war');
    expect(top('prob > mag', 'Con C1', 'aff')).toBe('pf-probability');
  });
});

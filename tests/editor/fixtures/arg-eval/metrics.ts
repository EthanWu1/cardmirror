/**
 * Metrics for the blind argument-recognition eval set (cases.ts).
 * Matcher-agnostic: pass a function that returns ranked candidates for a
 * case. Reusable by anyone tuning the matcher.
 */
import type { ArgEvalCase } from './cases';

export interface RankedGuess {
  id: string;
  confidence: number;
}

/** Returns candidates best first, unfiltered (minConfidence 0). */
export type RankFn = (c: ArgEvalCase) => RankedGuess[];

export interface SplitMetrics {
  cases: number;
  positives: number;
  negatives: number;
  /** Chips shown (top-1 at or above the threshold). */
  shown: number;
  /** Shown chips that are correct (expect or alsoOk) / shown. */
  precision: number;
  /** Positives whose shown chip is correct / positives. */
  recall: number;
  /** Negatives that showed any chip / negatives. */
  falseChipRate: number;
  /** Positives with a correct id anywhere in the top 3 / positives. */
  top3Recall: number;
}

export interface EvalReport {
  dev: SplitMetrics;
  holdout: SplitMetrics;
  all: SplitMetrics;
  /** Recall on positives per family of the expected id (all splits). */
  familyRecall: Record<string, { positives: number; recall: number }>;
  /** Case-level results, for debugging dev-split misses. */
  results: CaseResult[];
}

export interface CaseResult {
  c: ArgEvalCase;
  top: RankedGuess | null;
  shown: boolean;
  correctShown: boolean;
  inTop3: boolean;
}

function okIds(c: ArgEvalCase): Set<string> {
  const s = new Set<string>(c.alsoOk ?? []);
  if (c.expect) s.add(c.expect);
  return s;
}

function scoreCase(c: ArgEvalCase, ranked: RankedGuess[], threshold: number): CaseResult {
  const ok = okIds(c);
  const top = ranked[0] ?? null;
  const shown = !!top && top.confidence >= threshold;
  const correctShown = shown && c.expect !== null && ok.has(top!.id);
  const inTop3 = c.expect !== null && ranked.slice(0, 3).some((g) => ok.has(g.id));
  return { c, top, shown, correctShown, inTop3 };
}

function ratio(n: number, d: number): number {
  return d === 0 ? 0 : n / d;
}

function summarize(rs: CaseResult[]): SplitMetrics {
  const pos = rs.filter((r) => r.c.expect !== null);
  const neg = rs.filter((r) => r.c.expect === null);
  const shown = rs.filter((r) => r.shown);
  return {
    cases: rs.length,
    positives: pos.length,
    negatives: neg.length,
    shown: shown.length,
    precision: ratio(shown.filter((r) => r.correctShown).length, shown.length),
    recall: ratio(pos.filter((r) => r.correctShown).length, pos.length),
    falseChipRate: ratio(neg.filter((r) => r.shown).length, neg.length),
    top3Recall: ratio(pos.filter((r) => r.inTop3).length, pos.length),
  };
}

export function evaluateArgCases(
  cases: readonly ArgEvalCase[],
  rank: RankFn,
  familyOf: (id: string) => string | undefined,
  threshold: number,
): EvalReport {
  const results = cases.map((c) => scoreCase(c, rank(c), threshold));
  const familyRecall: EvalReport['familyRecall'] = {};
  const tally = new Map<string, { n: number; hit: number }>();
  for (const r of results) {
    if (!r.c.expect) continue;
    const fam = familyOf(r.c.expect) ?? '?';
    const t = tally.get(fam) ?? { n: 0, hit: 0 };
    t.n++;
    if (r.correctShown) t.hit++;
    tally.set(fam, t);
  }
  for (const [fam, t] of [...tally].sort((a, b) => a[0].localeCompare(b[0]))) {
    familyRecall[fam] = { positives: t.n, recall: ratio(t.hit, t.n) };
  }
  return {
    dev: summarize(results.filter((r) => !r.c.holdout)),
    holdout: summarize(results.filter((r) => r.c.holdout)),
    all: summarize(results),
    familyRecall,
    results,
  };
}

const pct = (x: number): string => `${(x * 100).toFixed(1)}%`.padStart(6);

/** Compact text table for console output. */
export function formatArgEvalReport(r: EvalReport): string {
  const lines: string[] = [];
  lines.push('split    cases  pos  neg  shown  precision  recall  falseChip  top3');
  for (const [name, m] of [['dev', r.dev], ['holdout', r.holdout], ['all', r.all]] as const) {
    lines.push(
      `${name.padEnd(8)} ${String(m.cases).padStart(5)} ${String(m.positives).padStart(4)} ${String(m.negatives).padStart(4)} ${String(m.shown).padStart(6)}     ${pct(m.precision)}  ${pct(m.recall)}     ${pct(m.falseChipRate)}  ${pct(m.top3Recall)}`,
    );
  }
  lines.push('family recall (all splits): ' + Object.entries(r.familyRecall)
    .map(([f, v]) => `${f} ${pct(v.recall).trim()} (${v.positives})`)
    .join(', '));
  return lines.join('\n');
}

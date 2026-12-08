/**
 * Flow "From your files": query plan and ranking against a synthetic
 * corpus (tests/editor/_arg-files-fixture.ts, invented block names only).
 * The service is simulated the way it answers `headings`: heading / tag /
 * analytic rows whose own text holds every query token.
 */
import { describe, expect, it } from 'vitest';
import {
  fileSideOf,
  fileWords,
  parseHeading,
  planFileQuery,
  rankFileAnswers,
  stripCite,
  strongFileAnswers,
  fileAnswerCount,
  type FileAnswer,
  type FilePlan,
  type FileRow,
} from '../../src/editor/flow/flow-arg-files.js';
import { ARG_LIBRARY } from '../../src/editor/flow/arg-library/index.js';
import { FILE_CASES, FIXTURE_ROWS, type FileCase } from './_arg-files-fixture.js';

/** What the service's `headings` request returns for a plan. */
export function simulateService(plan: FilePlan, rows: readonly FileRow[], perQuery = 20): FileRow[] {
  const out: FileRow[] = [];
  const seen = new Set<FileRow>();
  for (const q of plan.queries) {
    const tokens = q.toLowerCase().split(/\s+/).filter(Boolean);
    let kept = 0;
    for (const row of rows) {
      if (kept >= perQuery) break;
      if (seen.has(row)) continue;
      const own = row.text.toLowerCase();
      if (!tokens.every((t) => own.includes(t))) continue;
      seen.add(row);
      out.push(row);
      kept++;
    }
  }
  return out;
}

function run(c: FileCase): FileAnswer[] {
  const plan = planFileQuery({ pattern: c.pattern, text: c.text, side: c.side, sheetName: c.sheet });
  if (!plan) return [];
  return rankFileAnswers(plan, simulateService(plan, FIXTURE_ROWS));
}

describe('words and headings', () => {
  it('normalises markers, abbreviations and plurals', () => {
    expect(fileWords('A/T Conditionality')).toEqual(['at', 'condo']);
    expect(fileWords('A2: CPs bad')).toEqual(['at', 'cp', 'bad']);
    expect(fileWords("Perm doesn't solve")).toEqual(['perm', 'doesnt', 'solve']);
    expect(fileWords('N/U - non-unique')).toEqual(['nu', 'nu']);
    expect(fileWords('Alternate causes')).toEqual(fileWords('Alt Causes'));
    // Object.prototype names are plain words, not aliases.
    expect(fileWords('constructor toString')).toEqual(['constructor', 'tostring']);
    expect(planFileQuery({ pattern: null, text: 'constructor valueOf hasOwnProperty', side: 'aff' })!.queries[0]).toBe(
      'hasownproperty constructor valueof',
    );
  });

  it('parses answer markers, speech labels and good/bad', () => {
    const at = parseHeading('2NC - AT: Condo Bad');
    expect(at.answer).toBe(true);
    expect([...at.speech]).toEqual(['neg']);
    expect(at.polarity).toBe('bad');
    expect(at.content).toEqual(['condo']);
    const shell = parseHeading('Condo Bad - 2AC');
    expect(shell.answer).toBe(false);
    expect([...shell.speech]).toEqual(['aff']);
    // "at" inside a sentence is a word, not a marker.
    expect(parseHeading('Look at the data').answer).toBe(false);
    expect(parseHeading('Answers to: Reasonability').answer).toBe(true);
    expect(parseHeading('vs. Politics').answer).toBe(true);
  });

  it('strips card cites', () => {
    expect(stripCite('Econ decline causes war – Royal 10')).toBe('Econ decline causes war');
    expect(stripCite('Warming causes extinction (Smith 19)')).toBe('Warming causes extinction');
    expect(stripCite("Heg solves war - Brooks et al '16")).toBe('Heg solves war');
    expect(stripCite('Perm do both')).toBe('Perm do both');
  });

  it('reads the side from the file name or folder', () => {
    expect(fileSideOf({ fileName: 'Aff Answers - Politics', relPath: 'x.docx' })).toBe('aff');
    expect(fileSideOf({ fileName: 'Politics', relPath: 'Neg/DAs/Politics.docx' })).toBe('neg');
    expect(fileSideOf({ fileName: 'Theory', relPath: 'Theory.docx' })).toBe(null);
  });
});

describe('query plan', () => {
  it('a recognised argument asks for its name and short forms, not the entry', () => {
    const condo = FILE_CASES[0]!;
    const plan = planFileQuery({ pattern: condo.pattern, text: condo.text, side: 'aff', sheetName: 'Condo' })!;
    expect(plan.subject.stock).toBe(true);
    expect(plan.subject.polarity).toBe('bad');
    expect(plan.queries).toContain('condo');
    expect(plan.queries).toContain('conditional');
    expect(plan.queries.some((q) => q.includes('skew'))).toBe(false);
  });

  it('an unrecognised entry uses its own words without the cite or stop-words', () => {
    const plan = planFileQuery({ pattern: null, text: 'Econ decline causes war – Royal 10', side: 'aff' })!;
    expect(plan.subject.stock).toBe(false);
    expect(plan.subject.phrases[0]).toEqual(['economy', 'decline', 'cause', 'war']);
    expect(plan.queries.join(' ')).not.toMatch(/royal|10/);
  });

  it('stays quiet on entries with too little to go on', () => {
    expect(planFileQuery({ pattern: null, text: 'no', side: 'aff' })).toBe(null);
    expect(planFileQuery({ pattern: null, text: 'ext 1', side: 'aff' })).toBe(null);
  });

  it('plans a query for every library argument', () => {
    const missing = ARG_LIBRARY.filter((p) => !planFileQuery({ pattern: p, text: p.examples[0] ?? p.name, side: 'aff' }));
    // A handful of one-letter names may have nothing searchable; nearly all do.
    expect(missing.length).toBeLessThan(ARG_LIBRARY.length * 0.1);
  });
});

describe('ranking on the synthetic corpus', () => {
  for (const c of FILE_CASES) {
    it(c.name, () => {
      const got = run(c).map((a) => a.text);
      for (const bad of c.excluded) expect(got, `excluded: ${bad}`).not.toContain(bad);
      if (c.relevant.length === 0) expect(got).toEqual([]);
      else expect(c.relevant, `top hit ${got[0]}`).toContain(got[0]);
      expect(got.length).toBeLessThanOrEqual(5);
    });
  }

  it('answer-style headings come before blocks, blocks before single cards', () => {
    const got = run(FILE_CASES[0]!);
    expect(got[0]!.text).toBe('AT: Condo Bad');
    expect(got[0]!.reason).toBe('answer-heading');
    expect(got[1]!.text).toBe('Condo Good - 2NC');
    const firstCard = got.findIndex((a) => !a.block);
    const lastBlock = got.map((a) => a.block).lastIndexOf(true);
    expect(firstCard === -1 || firstCard > lastBlock).toBe(true);
  });

  it('a card is not listed again under its block', () => {
    const got = run(FILE_CASES[1]!).map((a) => a.text);
    expect(got).toContain('AT: Perm Do Both');
    expect(got).not.toContain('The perm links to the net benefit - it still triggers the spending link');
  });

  it('the same block in two files is listed once', () => {
    const c = FILE_CASES[0]!;
    const plan = planFileQuery({ pattern: c.pattern, text: c.text, side: c.side, sheetName: c.sheet })!;
    const copy = FIXTURE_ROWS.filter((r) => r.text === 'AT: Condo Bad').map((r) => ({ ...r, filePath: '/fake/other.docx', fileName: 'Old Theory' }));
    const got = rankFileAnswers(plan, simulateService(plan, [...FIXTURE_ROWS, ...copy])).map((a) => a.text);
    expect(got.filter((t) => t === 'AT: Condo Bad')).toHaveLength(1);
  });

  it('only sure answers earn a chip of their own', () => {
    const econ = run(FILE_CASES.find((c) => c.text.startsWith('Econ'))!);
    expect(strongFileAnswers(econ).map((a) => a.text)).toEqual(['AT: Econ Decline Causes War']);
    expect(fileAnswerCount(strongFileAnswers(econ))).toBe('1 block');
  });

  it('precision@3 on the fixture', () => {
    let shown = 0;
    let right = 0;
    let found = 0;
    let wanted = 0;
    let quietOk = 0;
    let quiet = 0;
    let relevantAll = 0;
    let foundAll = 0;
    for (const c of FILE_CASES) {
      const top = run(c).slice(0, 3).map((a) => a.text);
      shown += top.length;
      right += top.filter((t) => c.relevant.includes(t)).length;
      wanted += Math.min(3, c.relevant.length);
      found += top.filter((t) => c.relevant.includes(t)).length;
      const all = run(c).map((a) => a.text);
      relevantAll += c.relevant.length;
      foundAll += c.relevant.filter((t) => all.includes(t)).length;
      if (c.relevant.length === 0) {
        quiet++;
        if (top.length === 0) quietOk++;
      }
    }
    const precision = right / Math.max(1, shown);
    const recall = found / Math.max(1, wanted);
    // Reported by the run (see the report); the bar is high on purpose.
    console.log(`From your files: precision@3 ${precision.toFixed(2)} (${right}/${shown}), recall@3 ${recall.toFixed(2)} (${found}/${wanted}), all relevant shown ${foundAll}/${relevantAll}, quiet on ${quietOk}/${quiet} no-answer entries`);
    expect(precision).toBeGreaterThanOrEqual(0.9);
    expect(recall).toBeGreaterThanOrEqual(0.7);
    expect(quietOk).toBe(quiet);
  });
});

import { describe, expect, it } from 'vitest';
import { ARG_LIBRARY } from '../../src/editor/flow/arg-library/index.js';
import type { ArgPattern } from '../../src/editor/flow/arg-library/types.js';
import { ARG_ALIASES } from '../../src/editor/flow/arg-library/aliases.js';
import {
  ARG_GHOST_THRESHOLD,
  ARG_SHOW_THRESHOLD,
  argTokens,
  buildArgIndex,
  hasCite,
  matchArguments,
  sheetFamilyCounts,
  sheetKinds,
  stripCite,
  type ArgMatchContext,
} from '../../src/editor/flow/flow-arg-match.js';

// Fixed fixture so these tests do not move when the library content grows.
const FIXTURE: ArgPattern[] = [
  {
    id: 't-reasonability',
    name: 'Reasonability',
    family: 'topicality',
    side: 'aff',
    summary: 'Good enough is good enough.',
    sheetHints: ['t', 'topicality'],
    triggers: ['reasonability', 'reasonable', 'good enough', 'good is good enough', 'race to the bottom'],
    examples: ['reasonability - competing interps is a race to the bottom', 'we are reasonably topical, good is good enough'],
    answers: [{ text: 'Reasonability is arbitrary.', short: 'arbitrary' }],
    relatedIds: ['t-limits'],
  },
  {
    id: 't-limits',
    name: 'Limits',
    family: 'topicality',
    side: 'neg',
    summary: 'Their interp explodes the topic.',
    sheetHints: ['t', 'topicality'],
    triggers: ['limits', 'explodes the topic', 'unlimited topic'],
    examples: ['limits - their interp explodes the topic, infinite affs', 'limits key to neg prep and clash'],
    answers: [{ text: 'Few affs.', short: 'few affs' }],
  },
  {
    id: 'condo-bad',
    name: 'Conditionality bad',
    family: 'theory',
    side: 'aff',
    summary: 'Condo is unfair.',
    sheetHints: ['condo', 'theory'],
    triggers: ['condo bad', 'conditionality', 'condo', 'multiple worlds'],
    examples: ['condo bad - kills 2ac strategy, time skew', 'conditionality is a voter - infinite neg flex'],
    answers: [{ text: 'Neg flex.', short: 'neg flex' }],
  },
  {
    id: 'perm-do-both',
    name: 'Perm: do both',
    family: 'counterplan',
    side: 'aff',
    summary: 'Do both.',
    sheetHints: ['cp', 'counterplan'],
    triggers: ['perm do both', 'perm', 'do both'],
    examples: ['perm do both - shields the net benefit'],
    answers: [{ text: 'Links to the net benefit.', short: 'links to NB' }],
  },
  {
    id: 'perm-do-cp',
    name: 'Perm: do the CP',
    family: 'counterplan',
    side: 'aff',
    summary: 'Do the CP.',
    sheetHints: ['cp', 'counterplan'],
    triggers: ['perm do the cp', 'perm do cp', 'perm'],
    examples: ['perm do the cp - cp is a form of the plan'],
    answers: [{ text: 'Severs.', short: 'severs' }],
  },
  {
    id: 'da-politics',
    name: 'Politics DA',
    family: 'disad',
    side: 'neg',
    summary: 'Plan drains capital.',
    sheetHints: ['politics', 'ptx', 'da'],
    triggers: ['politics da', 'ptx', 'political capital', 'pc'],
    examples: ['ptx - bill passes now, plan drains pc', 'political capital finite, plan trades off with the agenda'],
    answers: [{ text: 'Winners win.', short: 'winners win' }],
  },
  {
    id: 'case-alt-causes',
    name: 'Alternate causes',
    family: 'case',
    side: 'neg',
    summary: 'Other causes.',
    sheetHints: ['case', 'adv', 'advantage'],
    triggers: ['alt causes', 'alternate causality', 'other causes'],
    examples: ['alt causes - trade wars and debt also cause econ decline'],
    answers: [{ text: 'Not offense.', short: 'not offense' }],
  },
  {
    id: 'k-cap',
    name: 'Capitalism K',
    family: 'kritik',
    side: 'neg',
    summary: 'Cap bad.',
    sheetHints: ['cap', 'k', 'kritik'],
    triggers: ['cap k', 'capitalism', 'neoliberalism'],
    examples: ['cap k - aff reforms entrench capitalism', 'capitalism causes structural violence'],
    answers: [{ text: 'Perm.', short: 'perm' }],
  },
];

const index = buildArgIndex(FIXTURE);

function top(ctx: ArgMatchContext): string | null {
  return matchArguments(index, ctx)[0]?.pattern.id ?? null;
}

describe('argTokens', () => {
  it('normalises case, punctuation, plurals and abbreviations', () => {
    expect(argTokens('Counterplans: C.P. & DAs')).toEqual(['cp', 'cp', 'da']);
    expect(argTokens('Non-unique; Topicality — Limits')).toEqual(['nuq', 't', 'limit']);
    expect(argTokens("Politics DA – can't pass")).toEqual(['ptx', 'da', 'cant', 'pass']);
  });
});

describe('matchArguments: positives', () => {
  it('finds reasonability answered on a T sheet', () => {
    expect(top({ text: 'Reasonability - CI is a race to the bottom', sheetName: 'T - Substantial', side: 'aff' })).toBe(
      't-reasonability',
    );
  });

  it('finds limits on a T sheet from the neg', () => {
    expect(top({ text: 'Limits - their interp explodes the topic', sheetName: 'T-Subs', side: 'neg' })).toBe('t-limits');
    expect(top({ text: 'limits', sheetName: 'Topicality', side: 'neg' })).toBe('t-limits');
  });

  it('finds condo bad, politics, alt causes, cap K and perm do both', () => {
    expect(top({ text: 'Condo bad - time skew, kills 2AC', sheetName: 'Condo', side: 'aff' })).toBe('condo-bad');
    expect(top({ text: 'PTX - bill passes now, plan drains PC', sheetName: 'Politics DA', side: 'neg' })).toBe('da-politics');
    expect(top({ text: 'alt causes - trade wars', sheetName: 'Econ Adv', side: 'neg' })).toBe('case-alt-causes');
    expect(top({ text: 'Capitalism causes structural violence', sheetName: 'Cap K', side: 'neg' })).toBe('k-cap');
    expect(top({ text: 'Perm do both', sheetName: 'States CP', side: 'aff' })).toBe('perm-do-both');
    expect(top({ text: 'perm: do the counterplan', sheetName: 'Consult CP', side: 'aff' })).toBe('perm-do-cp');
  });

  it('works without any context when the wording is specific', () => {
    expect(top({ text: 'reasonability - good is good enough' })).toBe('t-reasonability');
  });

  it('a phrase hit is strong enough for ghost text', () => {
    const [m] = matchArguments(index, { text: 'Limits - explodes the topic', sheetName: 'T', side: 'neg' });
    expect(m!.confidence).toBeGreaterThanOrEqual(ARG_GHOST_THRESHOLD);
  });
});

describe('matchArguments: negatives (common words must not trigger)', () => {
  it("'limits' in a case argument is not T limits", () => {
    expect(top({ text: 'Econ decline limits growth', sheetName: 'Econ Adv', side: 'aff' })).toBeNull();
    expect(top({ text: 'Trade limits solvency', sheetName: 'Econ Adv', side: 'neg' })).toBeNull();
    expect(top({ text: 'Regulation limits innovation', sheetName: 'AFF 1', side: 'aff' })).toBeNull();
  });

  it("a bare 'perm' says nothing (which perm?)", () => {
    expect(top({ text: 'perm', sheetName: 'States CP', side: 'aff' })).toBeNull();
    expect(top({ text: 'Perm', side: 'aff' })).toBeNull();
  });

  it('ordinary flow text does not match', () => {
    for (const text of [
      'Warming causes extinction',
      'No impact - adaptation',
      'Plan solves econ',
      'Extend the 1AC Smith evidence',
      'They dropped the turn',
      'reasonable people disagree on the econ',
      'capital investment rises',
    ]) {
      expect(top({ text, sheetName: 'Econ Adv', side: 'aff' }), text).toBeNull();
    }
  });

  it('empty and punctuation-only text returns nothing', () => {
    expect(matchArguments(index, { text: '' })).toEqual([]);
    expect(matchArguments(index, { text: ' - / ' })).toEqual([]);
  });
});

describe('matchArguments: context', () => {
  it('the sheet name lifts a borderline match over the threshold', () => {
    const plain = matchArguments(index, { text: 'limits', side: 'neg' }, { minConfidence: 0 })[0]!;
    const onT = matchArguments(index, { text: 'limits', sheetName: 'T - Subs', side: 'neg' }, { minConfidence: 0 })[0]!;
    expect(onT.confidence).toBeGreaterThan(plain.confidence);
    expect(plain.confidence).toBeLessThan(ARG_SHOW_THRESHOLD);
    expect(onT.confidence).toBeGreaterThanOrEqual(ARG_SHOW_THRESHOLD);
  });

  it('the wrong side lowers confidence', () => {
    const ctx = { text: 'Reasonability - good is good enough', sheetName: 'T' };
    const aff = matchArguments(index, { ...ctx, side: 'aff' }, { minConfidence: 0 })[0]!;
    const neg = matchArguments(index, { ...ctx, side: 'neg' }, { minConfidence: 0 })[0]!;
    expect(aff.confidence).toBeGreaterThan(neg.confidence);
  });

  it('a sheet about another kind of argument lowers confidence', () => {
    const t = matchArguments(index, { text: 'limits key to clash', sheetName: 'T', side: 'neg' }, { minConfidence: 0 })[0]!;
    const adv = matchArguments(index, { text: 'limits key to clash', sheetName: 'Econ Adv', side: 'neg' }, { minConfidence: 0 });
    const advLimits = adv.find((m) => m.pattern.id === 't-limits');
    expect(advLimits ? advLimits.confidence : 0).toBeLessThan(t.confidence);
  });

  it('the parent chain helps: reasonable under a limits standard', () => {
    const ctx = { text: 'we are reasonable', side: 'aff' as const };
    const alone = matchArguments(index, ctx, { minConfidence: 0 })[0]!;
    const under = matchArguments(index, { ...ctx, parents: ['Limits - explodes the topic'] }, { minConfidence: 0 })[0]!;
    expect(under.pattern.id).toBe('t-reasonability');
    expect(under.confidence).toBeGreaterThan(alone.confidence);
  });

  it('sheetFamilyCounts reads what the sheet is about', () => {
    const counts = sheetFamilyCounts(index, ['Interp - subs means 50%', 'Limits - explodes the topic', 'reasonability bad']);
    expect(counts.get('topicality')).toBe(2);
  });
});

describe('the real library', () => {
  const real = buildArgIndex(ARG_LIBRARY);

  it('has unique ids and complete entries', () => {
    const ids = new Set<string>();
    for (const p of ARG_LIBRARY) {
      expect(ids.has(p.id), p.id).toBe(false);
      ids.add(p.id);
      expect(p.answers.length, p.id).toBeGreaterThan(0);
      expect(p.triggers.length, p.id).toBeGreaterThan(0);
    }
  });

  it('every pattern recognises its own first example on a hinted sheet', () => {
    let found = 0;
    for (const p of ARG_LIBRARY) {
      const side = p.side === 'either' ? undefined : p.side;
      const got = matchArguments(real, { text: p.examples[0] ?? '', sheetName: p.sheetHints[0] ?? '', side }, { limit: 5 });
      if (got.some((m) => m.pattern.id === p.id)) found += 1;
    }
    // Recall on its own examples; precision is tested above.
    expect(found / ARG_LIBRARY.length).toBeGreaterThanOrEqual(0.8);
  });

  it('matches one entry well under a millisecond', () => {
    const texts = ['Reasonability - CI race to bottom', 'Econ decline limits growth', 'perm do both', 'Warming causes extinction'];
    const n = 2000;
    const t0 = performance.now();
    for (let i = 0; i < n; i += 1) matchArguments(real, { text: texts[i % texts.length]!, sheetName: 'T - Subs', side: 'aff' });
    const per = (performance.now() - t0) / n;
    expect(per).toBeLessThan(0.5);
  });
});

describe('shorthand layer (real library + aliases)', () => {
  const real = buildArgIndex(ARG_LIBRARY);
  const best = (text: string, sheetName?: string, side?: 'aff' | 'neg', parents?: string[]): string | null =>
    matchArguments(real, { text, sheetName, side, parents })[0]?.pattern.id ?? null;

  it('normalises cites, arrows, slashes and key-to', () => {
    expect(stripCite('Econ decline causes war – Royal 10')).toBe('Econ decline causes war');
    expect(stripCite('bill passes now - Politico 3/4')).toBe('bill passes now');
    expect(stripCite('Royal 10')).toBe('Royal 10');
    expect(hasCite('PC is finite (Kriner 19)')).toBe(true);
    expect(argTokens('condo -> strat skew')).toEqual(['condo', 'strat', 'skew']);
    expect(argTokens('N/L, L/T')).toEqual(['no', 'link', 'link', 'turn']);
    expect(argTokens('limits k2 prep')).toEqual(['limit', 'key', 'to', 'prep']);
    expect(argTokens('T-Subs')).toEqual(['t', 'sub']);
  });

  it('reads the kind of sheet', () => {
    expect([...sheetKinds('T - Subsets')]).toEqual(['topicality']);
    expect(sheetKinds('Framework').has('framework')).toBe(true);
    expect([...sheetKinds('Econ DA')]).toEqual(['disad']);
    expect([...sheetKinds('Adv 1 - Econ')]).toEqual(['case']);
    expect(sheetKinds('States CP').has('counterplan')).toBe(true);
  });

  it('TVA follows the sheet: framework vs topicality', () => {
    expect(best('TVA', 'Framework', 'neg')).toBe('fw-tva');
    expect(best('TVA solves', 'FW', 'neg')).toBe('fw-tva');
    expect(best('TVA', 'T - Subs', 'neg')).toBe('t-tva');
  });

  it('recognises terse flow shorthand', () => {
    expect(best('condo bad', 'Condo', 'aff')).toBe('theory-condo-bad');
    expect(best('reas > CI', 'T - Subs', 'aff')).toBe('t-reasonability');
    expect(best('pdcp', 'States CP', 'aff')).toBe('cp-perm-do-the-cp');
    expect(best('N/U', 'Politics DA', 'aff')).toBe('da-non-unique');
    expect(best('L/T - plan boosts growth', 'Econ DA', 'aff')).toBe('da-link-turn');
    expect(best('w/m', 'T - Subs', 'aff')).toBe('t-we-meet');
    expect(best('fw: util', 'Cap K', 'aff')).toBe('fw-util-good');
    expect(best('condtionality bad', 'Condo', 'aff')).toBe('theory-condo-bad');
  });

  it('a CP is not the theory argument about that kind of CP', () => {
    expect(best('consult NATO', 'Consult CP', 'neg')).not.toBe('theory-consult-cp-bad');
    expect(best('consult CPs bad - steal the aff', 'Consult CP', 'aff')).toBe('theory-consult-cp-bad');
  });

  it('card tags and round notes do not get chips', () => {
    expect(best('PC is finite – Kriner 19', 'Politics DA', 'neg')).toBeNull();
    expect(best('2AC only read 2 args on this', 'Condo', 'neg')).toBeNull();
    expect(best('Rising seas displace millions – Kim 21', 'Adv 2 - Warming', 'aff')).toBeNull();
    expect(best('the 2NR conceded the perm', 'States CP', 'aff')).toBeNull();
  });

  it('every alias id is in the library', () => {
    const ids = new Set(ARG_LIBRARY.map((p) => p.id));
    expect(Object.keys(ARG_ALIASES).filter((id) => !ids.has(id))).toEqual([]);
  });
});

describe('long and odd input stays fast', () => {
  const real = buildArgIndex(ARG_LIBRARY);

  it('stripCite is linear on long whitespace runs', () => {
    const t0 = performance.now();
    expect(stripCite(`limits${' '.repeat(32_000)}x`)).toBe(`limits${' '.repeat(32_000)}x`);
    expect(stripCite(`no link${' '.repeat(32_000)}`)).toBe(`no link${' '.repeat(32_000)}`);
    expect(stripCite(`no link – Smith 19${' '.repeat(5000)}`)).toBe('no link');
    expect(performance.now() - t0).toBeLessThan(100);
  });

  it('matching a long pasted text with many unknown words stays well under a frame', () => {
    const words = Array.from({ length: 3000 }, (_x, i) => `zqxword${i}abc`).join(' ');
    const t0 = performance.now();
    matchArguments(real, { text: `condo bad ${words}`, sheetName: 'Condo', side: 'aff' });
    matchArguments(real, { text: Array.from({ length: 40 }, (_x, i) => `qqunknown${i}`).join(' ') });
    expect(performance.now() - t0).toBeLessThan(300);
  });
});

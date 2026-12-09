/**
 * Realistic flow shorthand, typed the way debaters actually flow in round:
 * abbreviations, typos, no punctuation, card tags with cites, cross-ex
 * notes. Each line sits on the sheet it would be on, in the speech that
 * would make it (side = who gives that speech).
 *
 * Unlike cases.ts this set is NOT blind: it was written to find gaps in
 * recognition (2026-12-08) and the aliases were then extended for it.
 * Judge the matcher on cases.ts holdout; use this to catch regressions on
 * the shorthand people really type.
 *
 * Fake, original wording only.
 */

export interface RealisticCase {
  text: string;
  /** The sheet title as a debater would name it. */
  sheet: string;
  /** Who gives the speech the line is in. */
  side: 'aff' | 'neg';
  /** Library id a chip should show, or null (not a stock argument). */
  expect: string | null;
  alsoOk?: string[];
}

type Row = [text: string, expect: string | null, alsoOk?: string[]];

const out: RealisticCase[] = [];
function on(sheet: string, side: 'aff' | 'neg', rows: Row[]): void {
  for (const [text, expect, alsoOk] of rows) {
    const c: RealisticCase = { text, sheet, side, expect };
    if (alsoOk?.length) c.alsoOk = alsoOk;
    out.push(c);
  }
}

const T_SHELL = ['t-shell', 't-limits', 't-ground'];

// ── policy: the 1NC off-case (neg) ──────────────────────────────────────
on('T Subsets', 'neg', [
  ['T-sub', 't-shell', [...T_SHELL, 't-substantial']],
  ['T - subsets', 't-shell', T_SHELL],
  ['interp - subsets means all parts of the whole', null],
  ['vio - aff only does 1 subset', 't-shell', T_SHELL],
  ['lims - explodes, 100s of affs', 't-limits'],
  ['grnd - no core DA links', 't-ground'],
  ['T is a voter - fairness + edu', 't-voter'],
]);
on('T USFG', 'neg', [['T usfg', 't-shell', ['t-shell', 'fw-fairness', 'fw-clash']]]);
on('Cap K', 'neg', [
  ['cap k', 'k-cap'],
  ['cap kritik', 'k-cap'],
  ['link - aff reforms cap, makes it sustainable', 'k-cap'],
]);
on('Set Col', 'neg', [
  ['set col k', 'k-setcol'],
  ['setcol - aff is a settler move to innocence', 'k-setcol'],
]);
on('Security K', 'neg', [['sec k - threat construction', 'k-security']]);
on('Ableism K', 'neg', [['aff = ableist', 'k-ableism']]);
on('Biopower', 'neg', [['biopower k', 'k-biopolitics']]);
on('States CP', 'neg', [
  ['states cp', 'cp-states'],
  ['50 states cp - uniform fiat', 'cp-states'],
  ['counterplan - the 50 states should', 'cp-states'],
]);
on('Consult', 'neg', [
  ['consult cp', 'cp-consult'],
  ['consult nato', 'cp-consult'],
]);
on('PIC', 'neg', [['PIC out of nukes', 'cp-pic']]);
on('Adv CP', 'neg', [['adv cp - solves heg adv', 'cp-advantage-cp']]);
on('XO CP', 'neg', [['xo cp', 'cp-executive-order']]);
on('Ptx', 'neg', [
  ['ptx', 'da-politics'],
  ['ptx da - debt ceiling, PC key', 'da-politics'],
]);
on('Elex', 'neg', [['elex - dems win now, plan unpopular', 'da-elections']]);
on('Spending', 'neg', [
  ['spending da', 'da-spending'],
  ['spnding - plan costs 200B', 'da-spending'],
]);
on('Fed', 'neg', [['fed da', 'da-federalism']]);
on('Spec', 'neg', [
  ['spec', 'theory-spec', ['theory-aspec']],
  ['aspec - no agent specified', 'theory-aspec', ['theory-spec']],
]);

// ── policy: the 2AC on those sheets (aff) ───────────────────────────────
on('States CP', 'aff', [
  ['condo bad', 'theory-condo-bad'],
  ['condo - 3 worlds, strat skew', 'theory-condo-bad'],
  ['cond bd', 'theory-condo-bad'],
  ['perm dbth', 'cp-perm-do-both'],
  ['perm do bth', 'cp-perm-do-both'],
  ['pdcp', 'cp-perm-do-the-cp'],
  ['perm do cp', 'cp-perm-do-the-cp'],
  ['50 state fiat bad', 'theory-50-state-fiat-bad'],
]);
on('Consult', 'aff', [['consult bad', 'theory-consult-cp-bad']]);
on('PIC', 'aff', [['pics bad', 'theory-pics-bad']]);
on('Ptx', 'aff', [
  ['N/U - bill already dead', 'da-non-unique', ['da-bill-fails-anyway']],
  ['no link - plan is bipart', 'da-no-link'],
  ['L/T - plan popular', 'da-link-turn'],
  ['winners win', 'da-winners-win'],
  ['pc not real', 'da-pc-not-key'],
  ['thumpers - immigration', 'da-thumpers'],
  ['case o/w', 'da-case-outweighs'],
]);
on('Cap K', 'aff', [
  ['perm do both', 'k-perm-do-both'],
  ['perm - all other instances', 'k-perm-all-other-instances'],
  ['alt fails', 'k-alt-fails'],
  ['no link', 'k-no-link'],
  ['cap good - innovation, poverty down', 'k-cap-good'],
  ['fw - weigh the aff', 'fw-weigh-the-aff'],
]);
on('T Subsets', 'aff', [
  ['we meet', 't-we-meet'],
  ['c/i - subsets = any part', 't-counter-interp'],
  ['reas', 't-reasonability'],
  ['resonability - good is good enough', 't-reasonability'],
  ['aff flex', 't-aff-flex'],
  ['overlimits', 't-overlimiting'],
  ['lit checks', 't-lit-checks'],
]);

// ── policy: case (1AC aff, 1NC neg) ─────────────────────────────────────
on('Heg Adv', 'aff', [['heg good', 'case-heg-good']]);
on('Heg Adv', 'neg', [
  ['heg unsustainable - multipolarity inev', 'case-heg-transition', ['case-heg-bad']],
  ['alt causes', 'case-alt-causes'],
  ['sq solves', 'case-sq-solves'],
  ['circumvention - DOD ignores', 'case-circumvention'],
]);
on('Warming', 'neg', [
  ['warming not anthro', 'case-warming-not-anthro'],
  ['too late - tipping pts passed', 'case-warming-too-late'],
  ['nuke war doesnt cause extinction', 'case-nuclear-war'],
]);

// ── LD ──────────────────────────────────────────────────────────────────
on('AC FW', 'neg', [
  ['util fails - cant calc consequences', 'ld-util', ['fw-util-bad']],
  ['kant - universalizability', 'ld-kant'],
  ['skep - no moral truth', 'ld-skep'],
  ['permissibility negates', 'ld-permissibility'],
  ['truth testing', 'ld-truth-testing'],
]);
on('NC', 'aff', [
  ['1AR theory', 'ld-1ar-theory'],
  ['rvis', 'ld-rvi', ['theory-rvi']],
  ['nibs bad', 'ld-nibs'],
  ['hobbes - state of nature', 'ld-hobbes'],
]);

// ── PF ──────────────────────────────────────────────────────────────────
on('Con C1', 'aff', [
  ['link in - econ', 'pf-link-in'],
  ['we o/w on magnitude', 'pf-magnitude', ['pf-outweighs']],
  ['prob > mag', 'pf-probability', ['case-probability-vs-magnitude']],
  ['turn - aff raises poverty', 'pf-turn'],
  ['delink', 'pf-delink'],
  ['paraphrasing bad', 'pf-paraphrase-theory', ['pf-paraphrasing']],
]);

// ── not stock arguments: no chip wanted ─────────────────────────────────
on('AFF 1', 'aff', [
  ['Econ decline causes war – Royal 10', null],
  ['Solar power satellites adv', null],
  ['plan: USFG should fund SPS', null],
  ['China wants to win the space race - Stone 22', null],
  ['grid collapse -> blackouts', null],
]);
on('AFF 1', 'neg', [
  ['ext Smith 19', null],
  ['cx: plan takes 5 yrs', null],
  ['they conceded adv 2', null],
  ['ag decline - drought', null],
  ['AI cant replace teachers - Lee 21', null],
  ['solar is cheaper than coal', null],
  ['see above', null],
]);
on('NEG 1', 'neg', [
  ['1NC: T, cap, states, ptx', null],
  ['Russia aggression in the baltics', null],
]);
on('NEG 1', 'aff', [
  ['dropped', null],
  ['extend', null],
  ['ask in cx', null],
]);

export const REALISTIC_CASES: readonly RealisticCase[] = out;

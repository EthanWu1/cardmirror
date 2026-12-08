/**
 * Paraphrased flow entries: stock arguments written in plain words, with
 * few or none of the library's keywords, plus look-alike entries that are
 * not stock arguments. Written for tuning the meaning layer (the blind
 * set in arg-eval/ is mostly keyword-friendly shorthand). Original
 * wording; [text, sheet, side, expected id or null].
 */
export type ParaphraseCase = [string, string, 'aff' | 'neg', string | null];

export const ARG_PARAPHRASE_CASES: ParaphraseCase[] = [
  ['their reading lets in way too many affirmatives to prepare for', 'T - Subsets', 'neg', 't-limits'],
  ['we are close enough to the topic, that should be good enough', 'T - Subsets', 'aff', 't-reasonability'],
  ['our plan actually fits their own definition', 'T - Subsets', 'aff', 't-we-meet'],
  ['they could have read a plan that is on topic and gotten the same offense', 'Framework', 'neg', 'fw-tva'],
  ['the neg can drop the counterplan whenever it wants, which is unfair to us', 'Condo', 'aff', 'theory-condo-bad'],
  ['having several advocacies lets the neg test the aff from every angle', 'Condo', 'neg', 'theory-condo-good'],
  ['the counterplan cannot get the signal that only federal action sends', 'States CP', 'aff', 'cp-solvency-deficit'],
  ['the states acting would still cost the president capital', 'States CP', 'aff', 'cp-links-to-nb'],
  ['just do the plan and the counterplan together', 'Consult CP', 'aff', 'cp-perm-do-both'],
  ['the bill is already going to fail for other reasons', 'Politics DA', 'aff', 'da-non-unique'],
  ['plan is popular so it builds momentum for the president', 'Politics DA', 'aff', 'da-winners-win'],
  ['other fights in congress already drain the same capital', 'Politics DA', 'aff', 'da-thumpers'],
  ['the plan would actually make the economy grow faster', 'Econ DA', 'aff', 'da-link-turn'],
  ['an economic slowdown does not lead to fighting between nations', 'Econ DA', 'aff', 'da-no-impact'],
  ['lots of other things also cause emissions to rise', 'Adv 2 - Warming', 'neg', 'case-alt-causes'],
  ['the government will just find ways around the new rule', 'Adv 1 - Econ', 'neg', 'case-circumvention'],
  ['humans will adjust to a warmer planet', 'Adv 2 - Warming', 'neg', 'case-warming-adaptation'],
  ['the alternative never explains how anything actually changes', 'Cap K', 'aff', 'k-alt-fails'],
  ['we can do the plan while also rejecting capitalism everywhere else', 'Cap K', 'aff', 'k-perm-all-other-instances'],
  ['the plan does not rely on markets at all, so their critique misses us', 'Cap K', 'aff', 'k-no-link'],
  ['the aff makes china into an enemy, which causes the war it fears', 'Security K', 'neg', 'k-security'],
  ['dangers in the world are real and not just invented', 'Security K', 'aff', 'k-threats-real'],
  ['debate needs predictable rules so both teams can compete equally', 'Framework', 'neg', 'fw-fairness'],
  ['judge should just compare consequences of the two options', 'Cap K', 'aff', 'fw-util-good'],
  ['the 2AC brought up a brand new argument the block never got to answer', 'Condo', 'neg', null],
  ['they say exports fall without the plan', 'Adv 1 - Econ', 'neg', null],
  ['tariffs went up 25% last spring', 'Adv 1 - Econ', 'aff', null],
  ['senate leadership schedules a vote next week', 'Politics DA', 'neg', null],
  ['the president visited ohio to talk about jobs', 'Politics DA', 'neg', null],
  ['china responds by building more ships', 'Adv 1 - Heg', 'neg', null],
  ['solar panel prices dropped over the decade', 'Adv 2 - Warming', 'aff', null],
  ['states already regulate water quality', 'States CP', 'neg', null],
  ['ask them which agency enforces it', 'Case', 'neg', null],
  ['their author works for a think tank funded by industry', 'Econ DA', 'aff', null],
  ['the plan sends ten billion dollars to farmers', 'Case', 'aff', null],
  ['nato allies met in brussels', 'Consult CP', 'neg', null],
];

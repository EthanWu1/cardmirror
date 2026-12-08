/** STUB: sample entries for development; the content branch replaces this file. */
import type { ArgPattern } from './types.js';

export const TOPICALITY_ARGS: ArgPattern[] = [
  {
    id: 't-reasonability',
    name: 'Reasonability',
    family: 'topicality',
    side: 'aff',
    summary: 'The aff only needs a good-enough interpretation, not the best one.',
    sheetHints: ['t', 'topicality'],
    triggers: ['reasonability', 'reasonable', 'good enough', 'good is good enough', 'race to the bottom'],
    examples: [
      'reasonability - competing interps is a race to the bottom',
      'we are reasonably topical, good is good enough',
      'reasonability o/w, judge intervention',
    ],
    answers: [
      { text: 'Reasonability is arbitrary: good enough has no bright line, so it invites judge intervention.', short: 'arbitrary, intervention' },
      { text: 'Competing interps is the only predictable standard: weigh the two models of debate.', short: 'CI more predictable' },
      { text: 'Race to the bottom is good: it is a race to the best interpretation for clash.', short: 'race to top' },
      { text: 'Any risk our interp is better means you vote neg; reasonability concedes the standards debate.', short: 'any risk of offense' },
    ],
  },
  {
    id: 't-limits',
    name: 'Limits',
    family: 'topicality',
    side: 'neg',
    summary: 'The aff interpretation explodes the topic and makes neg research impossible.',
    sheetHints: ['t', 'topicality'],
    triggers: ['limits', 'explodes the topic', 'explodes limits', 'unlimited topic', 'over-limits', 'huge topic'],
    examples: [
      'limits - their interp explodes the topic, infinite affs',
      'limits key to neg prep and clash',
      'unlimited topic overstretches neg research',
    ],
    answers: [
      { text: 'Our interp adds only a few affs, all predictable from topic literature; limits are not exploded.', short: 'few affs, predictable' },
      { text: 'Over-limiting is worse: their interp kills aff ground and leaves stale debates.', short: 'overlimits, aff ground' },
      { text: 'Neg generics like the politics DA and process cps check any research burden.', short: 'generics check' },
      { text: 'Limits are only an internal link to fairness; prove actual abuse, not potential.', short: 'no in-round abuse' },
    ],
  },
];

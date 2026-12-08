/** STUB: sample entries for development; the content branch replaces this file. */
import type { ArgPattern } from './types.js';

export const CASE_ARGS: ArgPattern[] = [
  {
    id: 'case-alt-causes',
    name: 'Alternate causes',
    family: 'case',
    side: 'neg',
    summary: 'Other causes of the harm mean the plan cannot solve it.',
    sheetHints: ['case', 'adv', 'advantage', 'solvency'],
    triggers: ['alt causes', 'alternate causes', 'alternate causality', 'alt cause', 'other causes'],
    examples: ['alt causes - trade wars and debt also cause econ decline', 'alternate causality, plan solves only one factor', 'multiple alt causes to warming'],
    answers: [
      { text: 'Alt causes are not offense: the plan still solves our internal link, which is enough to vote aff.', short: 'not offense, still solve' },
      { text: 'We solve the biggest cause; the others are slow and do not trigger the impact alone.', short: 'we solve the main cause' },
      { text: 'Solving one cause creates momentum that spills over to the rest.', short: 'spillover' },
    ],
  },
];

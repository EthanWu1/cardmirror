/** STUB: sample entries for development; the content branch replaces this file. */
import type { ArgPattern } from './types.js';

export const FRAMEWORK_ARGS: ArgPattern[] = [
  {
    id: 'fw-weigh-aff',
    name: 'Weigh the aff',
    family: 'framework',
    side: 'aff',
    summary: 'The aff should get to weigh the consequences of the plan against the kritik.',
    sheetHints: ['fw', 'framework', 'k'],
    triggers: ['weigh the aff', 'weigh the plan', 'plan focus', 'fiat good', 'consequences of the plan'],
    examples: [
      'fw - weigh the aff vs the alt',
      'plan focus key to fairness, we get to weigh the 1ac',
      'consequences of the plan matter, fiat good',
    ],
    answers: [
      { text: 'Their framework moots the link debate: representations shape policy, so the 1AC is not separable.', short: 'reps shape policy' },
      { text: 'Weighing only the plan excludes our critique by fiat; that is the real fairness loss.', short: 'excludes K, unfair' },
      { text: 'Even if you weigh the aff, the links are disads to the plan and turn case.', short: 'links = disads to plan' },
    ],
  },
];

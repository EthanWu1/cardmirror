/** STUB: sample entries for development; the content branch replaces this file. */
import type { ArgPattern } from './types.js';

export const THEORY_ARGS: ArgPattern[] = [
  {
    id: 'condo-bad',
    name: 'Conditionality bad',
    family: 'theory',
    side: 'aff',
    summary: 'Running conditional advocacies is unfair and should be rejected.',
    sheetHints: ['condo', 'conditionality', 'theory'],
    triggers: ['condo bad', 'conditionality bad', 'condo', 'conditionality', 'multiple worlds', 'contradictory advocacies'],
    examples: [
      'condo bad - kills 2ac strategy, time skew',
      'conditionality is a voter - infinite neg flex',
      'multiple conditional worlds bad, reject the team',
      'condo - 2 cps and a k is too many',
    ],
    answers: [
      { text: 'Condo is key to neg flex: the aff picks the ground, testing several options is the only check.', short: 'neg flex outweighs' },
      { text: 'Real-world policymakers weigh several options at once; condo mirrors decision making.', short: 'logical policymaking' },
      { text: 'Time skew is inevitable and the 2AC can straight turn or perm, which solves their offense.', short: 'skew inev, perm checks' },
      { text: 'Reject the argument, not the team: kicking the cp resolves any abuse.', short: 'reject arg not team' },
    ],
  },
];

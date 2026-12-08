/** STUB: sample entries for development; the content branch replaces this file. */
import type { ArgPattern } from './types.js';

export const COUNTERPLAN_ARGS: ArgPattern[] = [
  {
    id: 'perm-do-both',
    name: 'Perm: do both',
    family: 'counterplan',
    side: 'aff',
    summary: 'The aff can do the plan and the counterplan together, so the counterplan is not a reason to reject the plan.',
    sheetHints: ['cp', 'counterplan'],
    triggers: ['perm do both', 'permutation do both', 'perm', 'permutation', 'do both'],
    examples: ['perm do both - shields the net benefit', 'permutation: do the plan and all noncompetitive parts', 'perm do both solves best'],
    answers: [
      { text: 'Perm links to the net benefit: doing the plan still triggers the DA, so only the cp alone avoids it.', short: 'links to net benefit' },
      { text: 'Perm is severance if it drops any part of the plan; severance is a voter.', short: 'severance' },
      { text: 'Mutually exclusive: the cp and plan cannot both happen, so the perm is impossible.', short: 'mutually exclusive' },
    ],
  },
  {
    id: 'perm-do-cp',
    name: 'Perm: do the CP',
    family: 'counterplan',
    side: 'aff',
    summary: 'The counterplan is a way of doing the plan, so the aff can just do the counterplan.',
    sheetHints: ['cp', 'counterplan'],
    triggers: ['perm do the cp', 'perm do cp', 'perm do the counterplan', 'perm', 'permutation'],
    examples: ['perm do the cp - cp is a form of the plan', 'perm do cp, it is topical', 'permutation do the counterplan'],
    answers: [
      { text: 'Perm do the cp is intrinsic or severance: the plan text says something the cp does not.', short: 'severs plan text' },
      { text: 'Should means immediate and certain; the cp is neither, so it competes.', short: 'cp competes on should' },
      { text: 'Text and function competition: the perm is not the plan, so it is not a test of the plan.', short: 'not a test of plan' },
    ],
  },
];

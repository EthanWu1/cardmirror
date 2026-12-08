/** STUB: sample entries for development; the content branch replaces this file. */
import type { ArgPattern } from './types.js';

export const KRITIK_ARGS: ArgPattern[] = [
  {
    id: 'k-cap',
    name: 'Capitalism K',
    family: 'kritik',
    side: 'neg',
    summary: 'The aff props up capitalism, which causes structural violence; reject it for a socialist alternative.',
    sheetHints: ['cap', 'capitalism', 'k', 'kritik'],
    triggers: ['cap k', 'capitalism', 'neoliberalism', 'commodification', 'capital accumulation'],
    examples: [
      'cap k - aff reforms entrench capitalism',
      'capitalism causes structural violence and extinction',
      'alt - reject the aff, historical materialist analysis',
    ],
    answers: [
      { text: 'Perm do both: reform within capitalism is compatible with the alt and mitigates harm now.', short: 'perm do both' },
      { text: 'Cap is sustainable and lifts billions out of poverty; transition wars are worse.', short: 'cap good, transition wars' },
      { text: 'Alt fails: rejecting the aff does nothing to overthrow global capital.', short: 'alt fails' },
      { text: 'No link: the plan is a targeted policy, not an endorsement of the market.', short: 'no link' },
    ],
  },
];

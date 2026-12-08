/** STUB: sample entries for development; the content branch replaces this file. */
import type { ArgPattern } from './types.js';

export const DISAD_ARGS: ArgPattern[] = [
  {
    id: 'da-politics',
    name: 'Politics DA',
    family: 'disad',
    side: 'neg',
    summary: 'Passing the plan costs political capital needed for another bill.',
    sheetHints: ['politics', 'ptx', 'da', 'agenda'],
    triggers: ['politics da', 'ptx', 'political capital', 'pc', 'agenda politics', 'bill passes now'],
    examples: [
      'ptx - bill passes now, plan drains pc',
      'political capital finite, plan trades off with the agenda',
      'politics da - plan unpopular in congress',
    ],
    answers: [
      { text: 'Winners win: passing the plan builds political capital for the next fight.', short: 'winners win' },
      { text: 'Fiat solves the link: the plan passes without a vote, so no capital is spent.', short: 'fiat solves link' },
      { text: 'Not unique: the bill is already dead because of gridlock this week.', short: 'non-uq, bill dead' },
      { text: 'Political capital is not real: presidents do not trade off votes across issues.', short: 'pc not real' },
    ],
  },
];

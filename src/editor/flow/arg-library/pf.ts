/** STUB: sample entries for development; the content branch replaces this file. */
import type { ArgPattern } from './types.js';

export const PF_ARGS: ArgPattern[] = [
  {
    id: 'pf-non-unique',
    name: 'Non-unique',
    family: 'pf',
    side: 'either',
    summary: 'The harm or link already happens in the status quo, so the contention adds nothing.',
    sheetHints: ['pro', 'con', 'contention'],
    triggers: ['non-unique', 'non unique', 'nonunique', 'nuq', 'already happening', 'happens in the squo'],
    examples: ['non-unique - sanctions already in place', 'nuq, trade decline happening now', 'already happening in the squo'],
    answers: [
      { text: 'Uniqueness overwhelms only if the trend is complete; ours shows it is reversible now.', short: 'trend reversible' },
      { text: 'Even if non-unique, our link adds to the harm: magnitude still matters.', short: 'link adds magnitude' },
      { text: 'Their evidence is older than ours; recent data shows a shift.', short: 'our ev newer' },
    ],
  },
];

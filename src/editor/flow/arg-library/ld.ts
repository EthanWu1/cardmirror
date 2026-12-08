/** STUB: sample entries for development; the content branch replaces this file. */
import type { ArgPattern } from './types.js';

export const LD_ARGS: ArgPattern[] = [
  {
    id: 'ld-skep',
    name: 'Skepticism',
    family: 'ld',
    side: 'neg',
    summary: 'Moral claims cannot be known, so the resolution cannot be affirmed.',
    sheetHints: ['skep', 'nc', 'trigger'],
    triggers: ['skep', 'skepticism', 'moral skepticism', 'no moral truth', 'is ought gap'],
    examples: ['skep - no moral facts, negate', 'is/ought gap means no obligations', 'moral skepticism triggers presumption'],
    answers: [
      { text: 'Skep is self-refuting: claiming we ought to negate is itself a moral claim.', short: 'self-refuting' },
      { text: 'Skep affirms just as well: no obligation not to act means permissibility, which affirms.', short: 'permissibility affirms' },
      { text: 'Default to the framework debate: skep is a reason to prefer a value, not to drop ethics.', short: 'prefer fw, not skep' },
    ],
  },
];

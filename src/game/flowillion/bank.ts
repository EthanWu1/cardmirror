/**
 * The Debatillion question bank: the four hand-written event files (kept
 * the same size), then the big bank from data/flowillion-bank-xl. All
 * prompts and answers are original to CardMirror.
 *
 * Adding or removing prompts re-lays the daily schedule (daily.ts).
 */

import { CONGRESS_PROMPTS } from './bank-congress.js';
import { LD_PROMPTS } from './bank-ld.js';
import { PF_PROMPTS } from './bank-pf.js';
import { POLICY_PROMPTS } from './bank-policy.js';
import { loadXlPrompts } from './bank-xl.js';
import type { Prompt } from './types.js';

const CORE: readonly Prompt[] = [...POLICY_PROMPTS, ...LD_PROMPTS, ...PF_PROMPTS, ...CONGRESS_PROMPTS];

/** The four event files, then the big bank (bank-xl.ts) after them. */
export const BANK: readonly Prompt[] = [...CORE, ...loadXlPrompts(CORE)];

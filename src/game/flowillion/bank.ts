/**
 * The Flowillion question bank: every prompt, from four event files of
 * equal size. All prompts and answers are original to CardMirror.
 *
 * Adding or removing prompts re-lays the daily schedule (daily.ts), so
 * grow the bank in whole blocks of 7 per event (28 prompts) to keep the
 * events balanced.
 */

import { CONGRESS_PROMPTS } from './bank-congress.js';
import { LD_PROMPTS } from './bank-ld.js';
import { PF_PROMPTS } from './bank-pf.js';
import { POLICY_PROMPTS } from './bank-policy.js';
import type { Prompt } from './types.js';

export const BANK: readonly Prompt[] = [...POLICY_PROMPTS, ...LD_PROMPTS, ...PF_PROMPTS, ...CONGRESS_PROMPTS];

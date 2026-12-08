/**
 * The whole argument library, one list. Each family lives in its own file
 * so the content can be written and reviewed separately.
 */
import type { ArgPattern } from './types.js';
import { THEORY_ARGS } from './theory.js';
import { TOPICALITY_ARGS } from './topicality.js';
import { FRAMEWORK_ARGS } from './framework.js';
import { KRITIK_ARGS } from './kritik.js';
import { COUNTERPLAN_ARGS } from './counterplan.js';
import { DISAD_ARGS } from './disad.js';
import { CASE_ARGS } from './case.js';
import { LD_ARGS } from './ld.js';
import { PF_ARGS } from './pf.js';

export type { ArgAnswer, ArgFamily, ArgPattern, ArgSide } from './types.js';

export const ARG_LIBRARY: readonly ArgPattern[] = [
  ...THEORY_ARGS,
  ...TOPICALITY_ARGS,
  ...FRAMEWORK_ARGS,
  ...KRITIK_ARGS,
  ...COUNTERPLAN_ARGS,
  ...DISAD_ARGS,
  ...CASE_ARGS,
  ...LD_ARGS,
  ...PF_ARGS,
];

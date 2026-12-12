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
import { RARITIES, type Answer, type Prompt, type Rarity } from './types.js';

const CORE: readonly Prompt[] = [...POLICY_PROMPTS, ...LD_PROMPTS, ...PF_PROMPTS, ...CONGRESS_PROMPTS];

const ORDER: Record<Rarity, number> = { common: 0, uncommon: 1, rare: 2, deep: 3, vault: 4 };

/**
 * Every prompt should use every tier. Where a prompt skips one (often
 * Rare or Deep Cut), its answers other than the Vault Find are re-tiered
 * in their current order, most-said first: about the top 15% Stock, the
 * next 20% Backfile, the next 30% Rare and the rest Deep Cut, with at
 * least one answer in each.
 */
export function withAllTiers(p: Prompt): Prompt {
  const have = new Set(p.answers.map((a) => a.rarity));
  if (RARITIES.every((r) => have.has(r))) return p;
  const rest = p.answers.filter((a) => a.rarity !== 'vault');
  if (rest.length < 4) return p;
  const ranked = rest.map((a, i) => ({ a, i })).sort((x, y) => ORDER[x.a.rarity] - ORDER[y.a.rarity] || x.i - y.i);
  const n = ranked.length;
  const c = Math.max(1, Math.round(n * 0.15));
  const u = Math.max(c + 1, Math.round(n * 0.35));
  const r = Math.min(n - 1, Math.max(u + 1, Math.round(n * 0.65)));
  const tierOf = new Map<Answer, Rarity>();
  ranked.forEach(({ a }, k) => tierOf.set(a, k < c ? 'common' : k < u ? 'uncommon' : k < r ? 'rare' : 'deep'));
  return { ...p, answers: p.answers.map((a) => (a.rarity === 'vault' ? a : { ...a, rarity: tierOf.get(a)! })) };
}

/**
 * Noillitabed (Debatillion backwards): the same prompt with its tiers
 * turned around. The answers are ranked from most common to rarest (by
 * tier, then list order, most-said first) and each takes the tier of the
 * answer in the mirror position, so the single most common answer is the
 * One in a Debatillion, the next most common are Deep Cuts, and the rarest
 * answers are Stock. Tier sizes, names and points do not change.
 */
export function withReversedTiers(p: Prompt): Prompt {
  const ranked = p.answers.map((a, i) => ({ a, i })).sort((x, y) => ORDER[x.a.rarity] - ORDER[y.a.rarity] || x.i - y.i);
  const tiers = ranked.map((r) => r.a.rarity);
  const next = new Map<Answer, Rarity>();
  ranked.forEach(({ a }, k) => next.set(a, tiers[tiers.length - 1 - k]!));
  return { ...p, answers: p.answers.map((a) => ({ ...a, rarity: next.get(a)! })) };
}

/** The four event files, then the big bank (bank-xl.ts) after them. */
export const BANK: readonly Prompt[] = [...CORE, ...loadXlPrompts(CORE)].map(withAllTiers);

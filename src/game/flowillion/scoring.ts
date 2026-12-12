/**
 * Scoring and the share text.
 *
 * Rarity comes from a RarityProvider. Today that is the bank's own
 * hand-assigned rarity (bankRarity). A later shared crowd count can
 * replace it without touching the game: fetch the day's counts first,
 * then answer rarityOf from them (falling back to the bank for answers
 * nobody has given yet).
 */

import { matchAnswer } from './match.js';
import { MISS_SQUARE, RARITIES, RARITY_INFO, REVERSED_POINTS, TOP_RARITY, type Answer, type Prompt, type PromptResult, type Rarity } from './types.js';

export interface RarityProvider {
  rarityOf(prompt: Prompt, answer: Answer): Rarity;
}

/** The bank's hand-assigned rarity. */
export const bankRarity: RarityProvider = {
  rarityOf: (_prompt, answer) => answer.rarity,
};

export function pointsFor(rarity: Rarity | null, reversed = false): number {
  if (!rarity) return 0;
  return reversed ? REVERSED_POINTS[rarity] : RARITY_INFO[rarity].points;
}

/** Score one answer. Blank, wrong and timed-out answers score 0. */
export function scoreAnswer(
  prompt: Prompt,
  guess: string,
  opts: { provider?: RarityProvider; timedOut?: boolean; reversed?: boolean } = {},
): PromptResult {
  const provider = opts.provider ?? bankRarity;
  const trimmed = guess.trim();
  const hit = trimmed ? matchAnswer(prompt, trimmed) : null;
  const rarity = hit ? provider.rarityOf(prompt, hit.answer) : null;
  return {
    promptId: prompt.id,
    guess: trimmed,
    answer: hit ? hit.answer.text : null,
    rarity,
    points: pointsFor(rarity, opts.reversed),
    ...(opts.timedOut ? { timedOut: true } : {}),
  };
}

export function totalPoints(results: readonly PromptResult[]): number {
  return results.reduce((sum, r) => sum + r.points, 0);
}

export function maxPoints(promptCount: number): number {
  return promptCount * RARITY_INFO[TOP_RARITY].points;
}

/** A prompt's answers grouped rarest first, for the results screen. */
export function answersByRarity(prompt: Prompt): { rarity: Rarity; answers: Answer[] }[] {
  return [...RARITIES]
    .reverse()
    .map((rarity) => ({ rarity, answers: prompt.answers.filter((a) => a.rarity === rarity) }))
    .filter((g) => g.answers.length > 0);
}

export const GAME_NAME = 'Debatillion';

/**
 * The spoiler-free share text: the game name, the day number, the score,
 * one square per prompt (its rarity, or a miss) and the streak. No
 * prompt or answer text, so it is safe to post before others play.
 */
export function shareText(day: number, results: readonly PromptResult[], streak: number, eventLabel?: string): string {
  const grid = results.map((r) => (r.rarity ? RARITY_INFO[r.rarity].square : MISS_SQUARE)).join('');
  const name = eventLabel ? `${GAME_NAME} ${eventLabel}` : GAME_NAME;
  const lines = [`${name} #${day}  ${totalPoints(results)}/${maxPoints(results.length)}`, grid];
  if (streak > 1) lines.push(`Streak: ${streak} days`);
  return lines.join('\n');
}

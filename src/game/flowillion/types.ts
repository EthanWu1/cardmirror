/**
 * Flowillion: a daily debate trivia game. Each day has 7 open prompts
 * ("Name a kritik"); an accepted answer scores more the fewer debaters
 * would think of it. These are the shared data shapes.
 */

/** The four events a prompt is filed under. */
export type DebateEvent = 'policy' | 'ld' | 'pf' | 'congress';

export const EVENTS: readonly DebateEvent[] = ['policy', 'ld', 'pf', 'congress'];

export const EVENT_LABELS: Record<DebateEvent, string> = {
  policy: 'Policy',
  ld: 'LD',
  pf: 'PF',
  congress: 'Congress',
};

/**
 * How few debaters would think of an answer, from most to fewest.
 * Shown under flow names (see RARITY_INFO), not these ids.
 */
export type Rarity = 'common' | 'uncommon' | 'rare' | 'deep' | 'vault';

export const RARITIES: readonly Rarity[] = ['common', 'uncommon', 'rare', 'deep', 'vault'];

/** The best tier: one answer per prompt, worth the most. */
export const TOP_RARITY: Rarity = 'vault';

export interface RarityInfo {
  /** The name a player sees. */
  name: string;
  /** One line for the how-to. */
  blurb: string;
  points: number;
  /** One square of the share grid. */
  square: string;
}

/**
 * The rarity levels as a player sees them, named after how far into the
 * evidence archive you would dig to find the answer: the Stock answer is
 * on everyone's flow; a Backfile is in last year's tubs; a Rare one most
 * of the room misses; a Deep Cut is the card nobody else had; and each
 * prompt has one Vault Find, the best answer of all.
 */
export const RARITY_INFO: Record<Rarity, RarityInfo> = {
  // Squares follow the game's colour ramp: grey, green, blue, purple, gold.
  common: { name: 'Stock', blurb: 'On everyone’s flow.', points: 10, square: '⬜' },
  uncommon: { name: 'Backfile', blurb: 'In last season’s tubs.', points: 30, square: '\u{1F7E9}' },
  rare: { name: 'Rare', blurb: 'Most of the room misses it.', points: 60, square: '\u{1F7E6}' },
  deep: { name: 'Deep Cut', blurb: 'Nobody else had it in their tub.', points: 85, square: '\u{1F7EA}' },
  vault: { name: 'One in a Debatillion', blurb: 'The one best answer to the prompt.', points: 100, square: '\u{1F7E8}' },
};

/** Noillitabed (Debatillion backwards): practice with the points turned
 *  upside down, so the answer everyone says scores the most. */
export const REVERSED_POINTS: Record<Rarity, number> = { common: 100, uncommon: 85, rare: 60, deep: 30, vault: 10 };

/** The share-grid square for a wrong, blank or timed-out answer. */
export const MISS_SQUARE = '⬛';

export interface Answer {
  /** Display text, also matched. */
  text: string;
  /** Other spellings, abbreviations and names that count. */
  aliases: readonly string[];
  rarity: Rarity;
}

export interface Prompt {
  /** Stable id, e.g. "pol-kritik". Saved in play history. */
  id: string;
  event: DebateEvent;
  /** A short subject tag ("kritik", "nato"): the daily schedule keeps
   *  prompts that share a theme several days apart. */
  theme: string;
  text: string;
  answers: readonly Answer[];
}

/** What a player's answer to one prompt came to. */
export interface PromptResult {
  promptId: string;
  /** What they typed, trimmed ('' for blank or timed out). */
  guess: string;
  /** The matched answer's text, or null for a miss. */
  answer: string | null;
  rarity: Rarity | null;
  points: number;
  timedOut?: boolean;
}

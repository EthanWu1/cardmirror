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
export type Rarity = 'common' | 'uncommon' | 'rare' | 'deep';

export const RARITIES: readonly Rarity[] = ['common', 'uncommon', 'rare', 'deep'];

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
 * The rarity levels as a player sees them. Named after how an answer
 * lands on a flow: everyone has the Stock answer; a Turn takes some
 * thought; a Blip is the quick line most of the room misses; a Deep Cut
 * is the card nobody else had in their tub.
 */
export const RARITY_INFO: Record<Rarity, RarityInfo> = {
  common: { name: 'Stock', blurb: 'On everyone’s flow.', points: 10, square: '\u{1F7E6}' },
  uncommon: { name: 'Turn', blurb: 'Takes a second thought.', points: 25, square: '\u{1F7E9}' },
  rare: { name: 'Blip', blurb: 'Most of the room misses it.', points: 50, square: '\u{1F7E8}' },
  deep: { name: 'Deep Cut', blurb: 'Nobody else had it in their tub.', points: 100, square: '\u{1F7EA}' },
};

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

/**
 * Small helpers that keep the question bank files short:
 *
 *   p('pol-kritik', 'policy', 'kritik', 'Name a kritik', [
 *     a('Capitalism', 'c', 'cap', 'cap k'),
 *     a('Spanos', 'v'),
 *   ])
 *
 * Rarity codes: c = common (Stock), u = uncommon (Backfile), r = rare
 * (Rare), d = deep (Deep Cut), v = vault (Vault Find, one per prompt).
 */

import type { Answer, DebateEvent, Prompt, Rarity } from './types.js';

export type RarityCode = 'c' | 'u' | 'r' | 'd' | 'v';

const CODES: Record<RarityCode, Rarity> = { c: 'common', u: 'uncommon', r: 'rare', d: 'deep', v: 'vault' };

export function a(text: string, rarity: RarityCode, ...aliases: string[]): Answer {
  return { text, aliases, rarity: CODES[rarity] };
}

export function p(id: string, event: DebateEvent, theme: string, text: string, answers: Answer[]): Prompt {
  return { id, event, theme, text, answers };
}

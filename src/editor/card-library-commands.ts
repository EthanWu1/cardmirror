/**
 * Card library: ribbon command id, label, palette aliases and default key.
 * Merged into the ribbon registry (ribbon-commands.ts), so the command is
 * listed in the command palette and can be bound to a key.
 */

export type CardLibraryCommandId = 'cardLibrary';

interface CardLibraryCommandSpec {
  label: string;
  aliases: readonly string[];
  key: string;
}

export const CARD_LIBRARY_COMMANDS: Record<CardLibraryCommandId, CardLibraryCommandSpec> = {
  cardLibrary: {
    label: 'Card Library',
    aliases: ['search my cards', 'my cards', 'backfiles', 'evidence library', 'find a card', 'insert card from file', 'search word files'],
    // Unbound by default: users pick a chord.
    key: '',
  },
};

export const CARD_LIBRARY_COMMAND_IDS = Object.keys(CARD_LIBRARY_COMMANDS) as CardLibraryCommandId[];

export function isCardLibraryCommandId(id: string): id is CardLibraryCommandId {
  return Object.prototype.hasOwnProperty.call(CARD_LIBRARY_COMMANDS, id);
}

const pick = <T>(f: (s: CardLibraryCommandSpec) => T): Record<CardLibraryCommandId, T> =>
  Object.fromEntries(CARD_LIBRARY_COMMAND_IDS.map((id) => [id, f(CARD_LIBRARY_COMMANDS[id])])) as Record<CardLibraryCommandId, T>;

export const CARD_LIBRARY_LABELS = pick((s) => s.label);
export const CARD_LIBRARY_ALIASES = pick((s) => s.aliases);
export const CARD_LIBRARY_DEFAULT_KEYS = pick((s) => s.key);

/**
 * Card from URL / text: ribbon command ids, labels, palette aliases and
 * default keys. Merged into the ribbon registry (ribbon-commands.ts), so
 * the commands are listed in the command palette and can be rebound.
 */

export type CardFromUrlCommandId = 'cardFromUrl' | 'readAndCut';

interface CardFromUrlCommandSpec {
  label: string;
  aliases: readonly string[];
  key: string;
}

export const CARD_FROM_URL_COMMANDS: Record<CardFromUrlCommandId, CardFromUrlCommandSpec> = {
  cardFromUrl: {
    label: 'Card from URL / Text',
    aliases: ['card from url', 'cut card', 'url', 'article', 'cite', 'new card', 'web page', 'paste article', 'card from text', 'doi', 'pdf'],
    // W for web. Free in every default keymap (default-keys-unique test).
    key: 'Mod-Alt-w',
  },
  // Read and cut: the article in a reader panel beside the document.
  readAndCut: {
    label: 'Read and Cut',
    aliases: ['reader', 'read article', 'side panel', 'open in reader', 'cut from article', 'read source'],
    // Shift on Card from URL's key. Free in every default keymap (default-keys-unique test).
    key: 'Mod-Alt-Shift-w',
  },
};

export const CARD_FROM_URL_COMMAND_IDS = Object.keys(CARD_FROM_URL_COMMANDS) as CardFromUrlCommandId[];

export function isCardFromUrlCommandId(id: string): id is CardFromUrlCommandId {
  return Object.prototype.hasOwnProperty.call(CARD_FROM_URL_COMMANDS, id);
}

const pick = <T>(f: (s: CardFromUrlCommandSpec) => T): Record<CardFromUrlCommandId, T> =>
  Object.fromEntries(CARD_FROM_URL_COMMAND_IDS.map((id) => [id, f(CARD_FROM_URL_COMMANDS[id])])) as Record<CardFromUrlCommandId, T>;

export const CARD_FROM_URL_LABELS = pick((s) => s.label);
export const CARD_FROM_URL_ALIASES = pick((s) => s.aliases);
export const CARD_FROM_URL_DEFAULT_KEYS = pick((s) => s.key);

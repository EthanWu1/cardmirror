/**
 * Flowillion: ribbon command id, label, palette aliases and default key.
 * Merged into the ribbon registry like Research (research-commands.ts),
 * so it is listed in the command palette and rebindable.
 */

export type FlowillionCommandId = 'flowillion';

interface FlowillionCommandSpec {
  label: string;
  aliases: readonly string[];
  key: string;
}

export const FLOWILLION_COMMANDS: Record<FlowillionCommandId, FlowillionCommandSpec> = {
  flowillion: {
    label: 'Debatillion (Daily Debate Trivia)',
    aliases: ['game', 'trivia', 'flowillion', 'krillion', 'daily game', 'quiz', 'play', 'debate trivia', 'daily puzzle'],
    // G for game. Free in every default keymap (default-keys-unique test).
    key: 'Mod-Alt-g',
  },
};

export const FLOWILLION_COMMAND_IDS = Object.keys(FLOWILLION_COMMANDS) as FlowillionCommandId[];

export function isFlowillionCommandId(id: string): id is FlowillionCommandId {
  return Object.prototype.hasOwnProperty.call(FLOWILLION_COMMANDS, id);
}

const pick = <T>(f: (s: FlowillionCommandSpec) => T): Record<FlowillionCommandId, T> =>
  Object.fromEntries(FLOWILLION_COMMAND_IDS.map((id) => [id, f(FLOWILLION_COMMANDS[id])])) as Record<FlowillionCommandId, T>;

export const FLOWILLION_LABELS = pick((s) => s.label);
export const FLOWILLION_ALIASES = pick((s) => s.aliases);
export const FLOWILLION_DEFAULT_KEYS = pick((s) => s.key);

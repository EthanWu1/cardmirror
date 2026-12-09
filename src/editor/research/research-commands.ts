/**
 * Research panel: ribbon command id, label, palette aliases and default
 * key. Merged into the ribbon registry like Card from URL
 * (card-from-url-commands.ts), so it is listed in the command palette and
 * rebindable.
 */

export type ResearchCommandId = 'research';

interface ResearchCommandSpec {
  label: string;
  aliases: readonly string[];
  key: string;
}

export const RESEARCH_COMMANDS: Record<ResearchCommandId, ResearchCommandSpec> = {
  research: {
    label: 'Research',
    aliases: ['find papers', 'search papers', 'scholarly search', 'journal articles', 'open access', 'library', 'citations', 'studies'],
    // J for journals. Free in every default keymap (default-keys-unique test).
    key: 'Mod-Alt-j',
  },
};

export const RESEARCH_COMMAND_IDS = Object.keys(RESEARCH_COMMANDS) as ResearchCommandId[];

export function isResearchCommandId(id: string): id is ResearchCommandId {
  return Object.prototype.hasOwnProperty.call(RESEARCH_COMMANDS, id);
}

const pick = <T>(f: (s: ResearchCommandSpec) => T): Record<ResearchCommandId, T> =>
  Object.fromEntries(RESEARCH_COMMAND_IDS.map((id) => [id, f(RESEARCH_COMMANDS[id])])) as Record<ResearchCommandId, T>;

export const RESEARCH_LABELS = pick((s) => s.label);
export const RESEARCH_ALIASES = pick((s) => s.aliases);
export const RESEARCH_DEFAULT_KEYS = pick((s) => s.key);

/**
 * Smart Cite Help ribbon commands: ids, labels, search aliases and default
 * keys. Merged into the ribbon registry like the round-navigation
 * commands, so they're rebindable in Settings → Keyboard shortcuts, listed
 * in the command palette and the shortcuts reference, and grouped with
 * the other cite tools under Editing utilities.
 */

export type CiteHelpCommandId = 'checkCites' | 'fixCiteAtCursor' | 'fixAllCites';

interface CiteHelpCommandSpec {
  label: string;
  aliases: readonly string[];
  key: string;
}

export const CITE_HELP_COMMANDS: Record<CiteHelpCommandId, CiteHelpCommandSpec> = {
  checkCites: {
    label: 'Check Cites',
    aliases: ['cite checker', 'lint cites', 'missing cite', 'missing author', 'missing date', 'missing url', 'bad cites', 'cite errors', 'smart cite help'],
    key: '',
  },
  fixCiteAtCursor: {
    label: 'Fix Cite at Cursor',
    aliases: ['fix cite', 'repair cite', 'clean cite', 'normalize cite', 'short cite', 'access date', 'format cite', 'smart cite help'],
    // Next to F8 (cite style) and Alt-F8 (Copy Previous Cite).
    key: 'Mod-Alt-F8',
  },
  fixAllCites: {
    label: 'Fix All Cites',
    aliases: ['fix cites', 'repair all cites', 'clean all cites', 'normalize cites', 'smart cite help'],
    key: '',
  },
};

export const CITE_HELP_COMMAND_IDS = Object.keys(CITE_HELP_COMMANDS) as CiteHelpCommandId[];

export function isCiteHelpCommandId(id: string): id is CiteHelpCommandId {
  return Object.prototype.hasOwnProperty.call(CITE_HELP_COMMANDS, id);
}

const pick = <T>(f: (s: CiteHelpCommandSpec) => T): Record<CiteHelpCommandId, T> =>
  Object.fromEntries(CITE_HELP_COMMAND_IDS.map((id) => [id, f(CITE_HELP_COMMANDS[id])])) as Record<CiteHelpCommandId, T>;

export const CITE_HELP_LABELS = pick((s) => s.label);
export const CITE_HELP_ALIASES = pick((s) => s.aliases);
export const CITE_HELP_DEFAULT_KEYS = pick((s) => s.key);

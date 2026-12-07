/**
 * Round-navigation ribbon commands: ids, labels, search aliases, default
 * keys and the action each one runs (round-nav.ts does the work). Merged
 * into the ribbon registry the same way the Move / Snap Window commands
 * are (window-placement-commands.ts), so they're rebindable in Settings →
 * Keyboard shortcuts, listed in the shortcuts reference and the command
 * palette, and grouped under Navigate.
 *
 * Back / Forward default to Alt+Left / Alt+Right like a browser — except
 * on macOS, where Option+Left/Right is word movement, so they take
 * Cmd+[ / Cmd+] (Safari, Xcode).
 */

export type RoundNavAction = 'back' | 'forward' | 'goToCard' | 'togglePin' | 'toggleSpeechDoc';

export type RoundNavCommandId =
  | 'navigateBack'
  | 'navigateForward'
  | 'goToCard'
  | 'togglePinCard'
  | 'toggleSpeechDocFocus';

interface RoundNavCommandSpec {
  label: string;
  aliases: readonly string[];
  action: RoundNavAction;
}

/** Declaration order is the order the shortcuts reference and the
 *  keybindings editor list them. */
export const ROUND_NAV_COMMANDS: Record<RoundNavCommandId, RoundNavCommandSpec> = {
  navigateBack: {
    label: 'Go Back',
    aliases: ['back', 'previous location', 'jump back', 'navigation history', 'last place', 'return'],
    action: 'back',
  },
  navigateForward: {
    label: 'Go Forward',
    aliases: ['forward', 'next location', 'jump forward', 'navigation history', 'redo jump'],
    action: 'forward',
  },
  goToCard: {
    label: 'Go to Card…',
    aliases: ['go to', 'goto', 'jump to card', 'find card', 'find tag', 'go to heading', 'card search', 'jump to heading'],
    action: 'goToCard',
  },
  togglePinCard: {
    label: 'Pin / Unpin Current Card',
    aliases: ['pin', 'unpin', 'bookmark', 'pinned cards', 'favorite card', 'mark card'],
    action: 'togglePin',
  },
  toggleSpeechDocFocus: {
    label: 'Switch Between Speech Doc and Current Doc',
    aliases: ['speech doc', 'go to speech', 'toggle speech', 'jump to speech doc', 'back from speech'],
    action: 'toggleSpeechDoc',
  },
};

export const ROUND_NAV_COMMAND_IDS = Object.keys(ROUND_NAV_COMMANDS) as RoundNavCommandId[];

export function isRoundNavCommandId(id: string): id is RoundNavCommandId {
  return Object.prototype.hasOwnProperty.call(ROUND_NAV_COMMANDS, id);
}

function isMacPlatform(): boolean {
  return typeof navigator !== 'undefined' && /mac/i.test(navigator.platform ?? '');
}

/** Default keys, resolved for this platform at load. */
export function roundNavDefaultKeys(mac = isMacPlatform()): Record<RoundNavCommandId, string> {
  return {
    navigateBack: mac ? 'Mod-[' : 'Alt-ArrowLeft',
    navigateForward: mac ? 'Mod-]' : 'Alt-ArrowRight',
    goToCard: 'Mod-g',
    togglePinCard: '',
    toggleSpeechDocFocus: '',
  };
}

export const ROUND_NAV_DEFAULT_KEYS = roundNavDefaultKeys();

export const ROUND_NAV_LABELS = Object.fromEntries(
  ROUND_NAV_COMMAND_IDS.map((id) => [id, ROUND_NAV_COMMANDS[id].label]),
) as Record<RoundNavCommandId, string>;

export const ROUND_NAV_ALIASES = Object.fromEntries(
  ROUND_NAV_COMMAND_IDS.map((id) => [id, ROUND_NAV_COMMANDS[id].aliases]),
) as Record<RoundNavCommandId, readonly string[]>;

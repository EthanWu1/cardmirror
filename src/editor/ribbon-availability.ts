/**
 * Ribbon-command availability.
 *
 * Some commands only make sense in certain contexts and should be hidden
 * from the command-discovery surfaces (the search-palette command bar, the
 * keybindings editor, and the printed shortcuts reference) when they don't
 * apply:
 *
 *   - The legacy Excel / Verbatim Flow bridge commands work only on the
 *     Windows desktop (the COM bridge is Windows-only); off Windows they'd
 *     toast "Windows-only". The native Flow commands (Create Flow etc.)
 *     are cross-platform and stay listed everywhere.
 *   - Evidence search reads the File-search folders through the desktop
 *     indexer; the web edition can only say it needs the desktop app.
 *   - Voice control is desktop-only.
 *   - The opt-in card-cutter commands (all three: cut, context, guidance)
 *     stay invisible until the experiment is enabled.
 *
 * This gates *visibility* only. The keymap still binds every command — the
 * commands themselves self-guard (Flow toasts, the cutter command falls
 * through when off), so a stale user override never does harm. Conflict
 * detection in the keybindings editor likewise scans the full id set, not
 * this filtered one, so a hidden command's binding still blocks reuse.
 */

import { RIBBON_COMMAND_IDS, type AnyCommandId, type RibbonCommandId } from './ribbon-commands.js';
import { pluginCommandIds } from './plugin-registry.js';
import { isWindowPlaceCommandId } from './window-placement-commands.js';
import { settings } from './settings.js';
import { collabEnabled } from './collab/collab-gate.js';
import { isLiteBuild } from './lite.js';
import { getElectronHost, isWindowsHost } from './host/index.js';

const FLOW_COMMANDS = new Set<RibbonCommandId>([
  // Not the four Send to Flow commands: they send to the native Flow
  // first and only fall back to Excel on Windows (flow-send.ts).
  'pullFromFlow',
  // Not 'createFlow': that is the cross-platform native Flow now.
  'createLegacyExcelFlow',
  'startFlowHost',
]);

/** Whether a command should be offered in the discovery surfaces now. */
const COLLAB_COMMANDS = new Set<RibbonCommandId>([
  'collabStartSession',
  'collabJoinSession',
  'collabCopyShareCode',
  'collabCopyInviteLink',
  'collabInviteStarred',
  'collabEndSession',
  'collabToggleChat',
]);

/** The card-cutter experiment's commands — every one of them, not just the
 *  launcher: the context / guidance commands were listed (and rebindable)
 *  while the experiment was off, a no-op with a visible name. Keep this in
 *  step with the 'Card cutter' ribbon group (a test pins it). */
const CUTTER_COMMANDS = new Set<RibbonCommandId>([
  'openCardCutter',
  'addCutterContext',
  'openCutterGuidance',
]);

/** Commands that exist to talk to an AI provider — absent in Lite.
 *  (repairParagraphIntegrity is LOCAL doc repair and stays.) */
const AI_COMMANDS = new Set<RibbonCommandId>([
  'aiAskAboutSelection',
  'aiCreateCite',
  'reformatAllCites',
  'translate',
  'repairText',
  'repairFormatting',
]);

export function isRibbonCommandAvailable(id: RibbonCommandId): boolean {
  if (isLiteBuild() && AI_COMMANDS.has(id)) return false;
  // openCaselist is an online service; Lite never goes online.
  if (id === 'prepOut' || id === 'importFromCaselist') return !isLiteBuild();
  if (FLOW_COMMANDS.has(id)) return isWindowsHost();
  if (id === 'toggleVoice' || id === 'calibrateVoice') return getElectronHost() !== null;
  if (id === 'openEvidenceSearch') return getElectronHost() !== null;
  // The dev console is Chromium DevTools via the Electron host; on the
  // web the browser's own DevTools exist and we can't open them anyway.
  if (id === 'openDevConsole') return getElectronHost() !== null;
  // Reads the clipboard — Electron host IPC OR the browser's async Clipboard
  // API (Chromium). The command self-guards and falls through where no read is
  // available (e.g. Firefox/Safari), so hide it only where neither exists.
  if (id === 'pasteCondensed') {
    return (
      getElectronHost() !== null ||
      (typeof navigator !== 'undefined' && !!navigator.clipboard?.readText)
    );
  }
  if (CUTTER_COMMANDS.has(id)) return settings.get('cardCutterEnabled') === true;
  // Browsers can't minimize their own window — desktop only.
  if (id === 'minimizeWindow') return getElectronHost() !== null;
  // Switching between windows is a desktop thing; in the three-pane
  // workspace (web too) the command drives the slot doc switcher instead.
  if (id === 'switchWindow') {
    return getElectronHost() !== null || settings.get('multiDocWorkspace') === true;
  }
  // Placing windows (or slots by screen share) is a desktop thing.
  if (id === 'arrangeWindows') return getElectronHost() !== null;
  // Move / Snap Window place this OS window — desktop only, every mode.
  if (isWindowPlaceCommandId(id)) return getElectronHost() !== null;
  if (id === 'openJournalsFolder') return getElectronHost() !== null;
  // Creating/refreshing a live zone reads other files from disk — desktop only.
  // Detach works on an already-cached zone, so it stays available everywhere.
  if (
    id === 'insertLiveZone' ||
    id === 'refreshLiveZone' ||
    id === 'refreshAllLiveZones' ||
    id === 'checkLiveZoneSources'
  ) {
    return getElectronHost() !== null;
  }
  // Intra-doc live windows work entirely within the open doc (no disk), so
  // they're available everywhere (not desktop-gated).
  if (COLLAB_COMMANDS.has(id)) return collabEnabled();
  return true;
}

/** The currently-available command ids, in registry order. Plugin
 *  commands (registered = enabled) append after the static set. */
export function availableRibbonCommandIds(): AnyCommandId[] {
  return [...RIBBON_COMMAND_IDS.filter(isRibbonCommandAvailable), ...pluginCommandIds()];
}

export type FlowRouteChoiceId = 'slot1' | 'slot2' | 'slot3' | 'separate';
export type FlowRouteSlotId = Exclude<FlowRouteChoiceId, 'separate'>;

export type FlowRouteChoice =
  | { id: FlowRouteSlotId; label: string }
  | { id: 'separate'; label: 'Open Separate' };

export function flowRouteChoices(): FlowRouteChoice[] {
  return [
    { id: 'slot1', label: '1' },
    { id: 'slot2', label: '2' },
    { id: 'slot3', label: '3' },
    { id: 'separate', label: 'Open Separate' },
  ];
}

export function flowRouteSlotId(choiceId: FlowRouteChoiceId): FlowRouteSlotId | null {
  return choiceId === 'separate' ? null : choiceId;
}

export function canOpenFlowSeparate(host: {
  kind: 'browser' | 'electron' | 'tauri';
  canSpawnWindow: boolean;
}): boolean {
  return host.kind === 'electron' && host.canSpawnWindow;
}

export function flowSaveCleanCommit(opts: { savedGen: number; currentGen: number }): {
  clean: boolean;
  dirty: boolean;
} {
  const clean = opts.savedGen === opts.currentGen;
  return { clean, dirty: !clean };
}

export function isMultiPaneFlowRouteFile(name: string | null | undefined): boolean {
  if (!name) return false;
  const lower = name.toLowerCase();
  // Plain .json too: Flowline exports are often just `name.json`; the
  // content decides whether it is really a Flow (parseAnyFlowFile).
  return lower.endsWith('.cmflow') || lower.endsWith('.json');
}

export function canAdoptFlowSaveAsHandle(opts: {
  owner: 'none' | 'self' | 'other';
  openInAnotherWindow: boolean;
}): boolean {
  return !opts.openInAnotherWindow && opts.owner !== 'other';
}

/** Three-pane: does a new / opened Flow go to its own window instead of
 *  the slot picker? Only where a Flow window can be opened (desktop). */
export function flowsOpenInOwnWindow(
  host: { kind: 'browser' | 'electron' | 'tauri'; canSpawnWindow: boolean },
  enabled: boolean,
): boolean {
  return enabled && canOpenFlowSeparate(host);
}

/** URL query flag that marks a window spawned to hold one Flow. Such a
 *  window boots single-pane even while the three-pane workspace is on. */
export const FLOW_WINDOW_QUERY = 'flowWindow';

export function isFlowWindowSearch(search: string | null | undefined): boolean {
  if (!search) return false;
  try {
    return new URLSearchParams(search).get(FLOW_WINDOW_QUERY) === '1';
  } catch {
    return false;
  }
}

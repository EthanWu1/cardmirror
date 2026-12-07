/**
 * Facade over the Flow store + view. Callers (single-pane index.ts and the
 * three-pane shell) only see this interface.
 *
 * Dirty tracking is by version: `getVersion()` names the content state
 * (undo back to a saved version is clean again). `getRound()` builds the
 * full round (v1 grid + argument model) and is meant for save / export,
 * not for every change.
 *
 * Every workspace registers itself as a Send to Flow target
 * (flow-send.ts) while it is open; focusing it makes it the target.
 */
import { normalizeRound, type FlowFormat, type FlowRound, type FlowSide } from './flow-model.js';
import { FlowStore } from './flow-store.js';
import { FlowView, type FlowDensity } from './flow-view.js';
import { localFlowTarget, registerFlowTarget } from './flow-send.js';
import type { FlowSeed, PositionSheet } from './flow-outline.js';

export interface FlowWorkspace {
  readonly element: HTMLElement;
  /** Open and in the page (not destroyed, not parked off screen). */
  isConnected(): boolean;
  getRound(): FlowRound;
  setRound(round: FlowRound): void;
  /** Content version; compare with the version captured at save. */
  getVersion(): number;
  /** Count of every change (edits, undo, zoom). */
  getGeneration(): number;
  addFlow(side: FlowSide): void;
  /** A new sheet with this title (e.g. a speech-doc heading). */
  addNamedFlow(title: string, side: FlowSide): void;
  /** Side of the sheet on screen. */
  activeSide(): FlowSide;
  /** Land sent text (Send to Flow). */
  receiveEntries(texts: readonly string[]): { written: number; mode: 'answers' | 'column' };
  /** Add seeds to the selected speech of the sheet on screen. */
  fillActiveColumn(seeds: readonly FlowSeed[]): number;
  /** One sheet per position. */
  importPositions(sheets: readonly PositionSheet[], defaultSide: FlowSide): { sheets: number; added: number };
  find(query: string): void;
  setZoom(zoom: number): void;
  getZoom(): number;
  /** Name on the active sheet's tab. */
  activeSheetLabel(): string;
  sheetCount(): number;
  renameActiveSheet(title: string): boolean;
  /** Turn the active sheet's tab into a name box (inline rename). */
  startRenameActiveSheet(): void;
  /** Copy the active sheet next to it and show the copy. */
  duplicateActiveSheet(): void;
  /** Debate format of the round (for speech lengths). */
  format(): FlowFormat;
  /** The speech column the cursor is in, and which side gives it. */
  activeSpeech(): { label: string; col: number; side: FlowSide } | null;
  deleteActiveSheet(): Promise<void>;
  density(): FlowDensity;
  toggleDensity(): FlowDensity;
  focus(): void;
  destroy(): void;
}

export interface FlowChange {
  version: number;
  generation: number;
  zoomPercent: number;
}

export interface FlowWorkspaceOptions {
  mount: HTMLElement;
  round: FlowRound;
  /** Called after changes: at once for the first change, then at most
   *  every CHANGE_THROTTLE_MS while typing continues. */
  onChange: (change: FlowChange) => void;
  onRequestSave?: () => void;
  onRequestClose?: () => void;
  onConfirmDeleteFlow?: (title: string) => boolean | Promise<boolean>;
}

/** Moving to a speech column in any Flow (the timer follows it). */
export type FlowSpeechListener = (focus: { format: FlowFormat; label: string }) => void;
let speechListener: FlowSpeechListener | null = null;

export function setFlowSpeechListener(listener: FlowSpeechListener | null): void {
  speechListener = listener;
}

const CHANGE_THROTTLE_MS = 120;

export function defaultFlowName(format: FlowFormat): string {
  return `${format}.cmflow`;
}

export function createFlowWorkspace(opts: FlowWorkspaceOptions): FlowWorkspace {
  const store = new FlowStore(normalizeRound(opts.round));
  const root = document.createElement('div');
  root.className = 'cm-flow-workspace';
  const view = new FlowView({
    store,
    ...(opts.onRequestSave ? { onRequestSave: opts.onRequestSave } : {}),
    ...(opts.onConfirmDeleteFlow ? { onConfirmDeleteSheet: opts.onConfirmDeleteFlow } : {}),
    onActiveSpeech: (focus) => speechListener?.({ format: store.format, label: focus.label }),
  });
  root.appendChild(view.element);
  opts.mount.replaceChildren(root);

  let destroyed = false;
  let lastNotified = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending = false;

  const notify = (): void => {
    pending = false;
    lastNotified = Date.now();
    if (destroyed) return;
    opts.onChange({ version: store.version, generation: store.generation, zoomPercent: store.zoomPercent });
  };

  const unsubscribe = store.subscribe(() => {
    if (destroyed) return;
    const since = Date.now() - lastNotified;
    if (since >= CHANGE_THROTTLE_MS && !timer) {
      notify();
      return;
    }
    pending = true;
    if (!timer) {
      timer = setTimeout(() => {
        timer = null;
        if (pending) notify();
      }, Math.max(0, CHANGE_THROTTLE_MS - since));
    }
  });

  // Assigned right after the workspace object exists (it is the target).
  let registration: { touch(): void; dispose(): void } = { touch() {}, dispose() {} };
  const onFocusIn = (): void => registration.touch();
  root.addEventListener('focusin', onFocusIn);

  const workspace: FlowWorkspace = {
    element: root,
    isConnected() {
      return !destroyed && root.isConnected;
    },
    getRound() {
      return store.toRound();
    },
    setRound(round: FlowRound) {
      if (destroyed) return;
      store.replaceRound(normalizeRound(round));
    },
    getVersion() {
      return store.version;
    },
    getGeneration() {
      return store.generation;
    },
    addFlow(side: FlowSide) {
      if (destroyed) return;
      view.addSheetFromCommand(side);
    },
    addNamedFlow(title: string, side: FlowSide) {
      if (destroyed) return;
      view.addNamedSheet(title, side);
    },
    activeSide() {
      return view.activeSide;
    },
    receiveEntries(texts: readonly string[]) {
      if (destroyed) return { written: 0, mode: 'column' as const };
      return view.receiveEntries(texts);
    },
    fillActiveColumn(seeds: readonly FlowSeed[]) {
      if (destroyed) return 0;
      return view.fillActiveColumn(seeds);
    },
    importPositions(sheets: readonly PositionSheet[], defaultSide: FlowSide) {
      if (destroyed) return { sheets: 0, added: 0 };
      return view.importPositions(sheets, defaultSide);
    },
    find(query: string) {
      if (destroyed) return;
      view.find(query);
      view.focus();
    },
    setZoom(zoom: number) {
      if (destroyed) return;
      store.setZoom(zoom);
    },
    getZoom() {
      return store.zoomPercent;
    },
    activeSheetLabel() {
      return view.activeSheetLabel();
    },
    sheetCount() {
      return view.sheetCount;
    },
    renameActiveSheet(title: string) {
      if (destroyed) return false;
      return view.renameActiveSheet(title);
    },
    startRenameActiveSheet() {
      if (destroyed) return;
      view.startRenameSheet();
    },
    duplicateActiveSheet() {
      if (destroyed) return;
      view.duplicateSheet();
    },
    format() {
      return store.format;
    },
    activeSpeech() {
      if (destroyed) return null;
      return view.activeSpeech();
    },
    deleteActiveSheet() {
      if (destroyed) return Promise.resolve();
      return view.deleteActiveSheet();
    },
    density() {
      return view.currentDensity;
    },
    toggleDensity() {
      if (destroyed) return view.currentDensity;
      return view.toggleDensity();
    },
    focus() {
      if (destroyed) return;
      view.focus();
    },
    destroy() {
      if (destroyed) return;
      // Deliver a change still waiting on the throttle so dirty state is
      // current for whoever tears us down.
      if (timer) {
        clearTimeout(timer);
        timer = null;
        if (pending) notify();
      }
      destroyed = true;
      registration.dispose();
      root.removeEventListener('focusin', onFocusIn);
      unsubscribe();
      view.destroy();
      root.remove();
      root.replaceChildren();
    },
  };
  registration = registerFlowTarget(workspace);
  // A new Flow is the one the next send goes to.
  registration.touch();
  return workspace;
}

/** The Flow in this window that was focused last (on screen first). */
export function lastFocusedFlowWorkspace(): FlowWorkspace | null {
  return localFlowTarget<FlowWorkspace>();
}

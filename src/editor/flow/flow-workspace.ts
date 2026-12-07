/**
 * Facade over the Flow store + view. Callers (single-pane index.ts and the
 * three-pane shell) only see this interface.
 *
 * Dirty tracking is by version: `getVersion()` names the content state
 * (undo back to a saved version is clean again). `getRound()` builds the
 * full round (v1 grid + argument model) and is meant for save / export,
 * not for every change.
 */
import { normalizeRound, type FlowFormat, type FlowRound, type FlowSide } from './flow-model.js';
import { FlowStore } from './flow-store.js';
import { FlowView } from './flow-view.js';

export interface FlowWorkspace {
  readonly element: HTMLElement;
  getRound(): FlowRound;
  setRound(round: FlowRound): void;
  /** Content version; compare with the version captured at save. */
  getVersion(): number;
  /** Count of every change (edits, undo, zoom). */
  getGeneration(): number;
  addFlow(side: FlowSide): void;
  find(query: string): void;
  setZoom(zoom: number): void;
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

  return {
    element: root,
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
    find(query: string) {
      if (destroyed) return;
      view.find(query);
      view.focus();
    },
    setZoom(zoom: number) {
      if (destroyed) return;
      store.setZoom(zoom);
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
      unsubscribe();
      view.destroy();
      root.remove();
      root.replaceChildren();
    },
  };
}

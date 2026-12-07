/**
 * Send to Flow, native first.
 *
 * Every open native Flow registers here (flow-workspace.ts). A send from a
 * document goes to:
 *   1. the Flow in this window that was focused last (three-pane), else
 *   2. a Flow open in another window (main routes it to the window whose
 *      Flow was focused last), else
 *   3. the legacy Excel / Verbatim Flow bridge (Windows), else a hint.
 * Entries land per flow-integrate.ts landEntries: answers to the selected
 * entry, or new entries in the selected speech.
 */
import type { EditorView } from 'prosemirror-view';
import { getElectronHost, isWindowsHost } from '../host/index.js';
import { runSendToFlow, selectionCells, type SendOptions } from '../flow-port.js';
import { showToast } from '../toast.js';

export interface FlowSendTarget {
  /** Land `texts` on the target's active sheet. */
  receiveEntries(texts: readonly string[]): { written: number; mode: 'answers' | 'column' };
  /** Whether the Flow is on screen (in the document). */
  isConnected(): boolean;
}

interface Registration {
  target: FlowSendTarget;
  lastFocus: number;
  order: number;
}

const registry = new Map<FlowSendTarget, Registration>();
let orderCounter = 0;
let reportedPresence: boolean | null = null;
let lastReportAt = 0;
const REPORT_EVERY_MS = 1000;

function reportPresence(force = false): void {
  const electron = getElectronHost();
  if (!electron?.flowNativeRegister) return;
  const has = registry.size > 0;
  const now = Date.now();
  if (!force && has === reportedPresence && now - lastReportAt < REPORT_EVERY_MS) return;
  reportedPresence = has;
  lastReportAt = now;
  void electron.flowNativeRegister(has).catch(() => undefined);
}

/** Register an open Flow. `touch()` marks it focused; `dispose()` on close. */
export function registerFlowTarget(target: FlowSendTarget): { touch(): void; dispose(): void } {
  const reg: Registration = { target, lastFocus: 0, order: ++orderCounter };
  registry.set(target, reg);
  reportPresence(true);
  return {
    touch() {
      if (!registry.has(target)) return;
      reg.lastFocus = Date.now();
      reg.order = ++orderCounter;
      // Always: main ranks windows by their latest focus report.
      reportPresence(true);
    },
    dispose() {
      if (!registry.delete(target)) return;
      reportPresence(true);
    },
  };
}

/** The Flow in this window a send lands in: the last focused one on
 *  screen, else the last focused one at all. */
export function localFlowTarget<T extends FlowSendTarget = FlowSendTarget>(): T | null {
  let best: Registration | null = null;
  let bestHidden: Registration | null = null;
  for (const reg of registry.values()) {
    if (reg.target.isConnected()) {
      if (!best || reg.order > best.order) best = reg;
    } else if (!bestHidden || reg.order > bestHidden.order) {
      bestHidden = reg;
    }
  }
  return ((best ?? bestHidden)?.target as T | undefined) ?? null;
}

function sentMessage(n: number, mode: 'answers' | 'column', where = ''): string {
  const what = `${n} ${n === 1 ? 'entry' : 'entries'}`;
  return mode === 'answers' ? `Sent ${what} to Flow as answers${where}.` : `Sent ${what} to Flow${where}.`;
}

/** Land cells in this window's Flow. False when there is none. */
export function deliverToLocalFlow(cells: readonly string[]): boolean {
  const target = localFlowTarget();
  if (!target) return false;
  const result = target.receiveEntries(cells);
  if (result.written > 0) showToast(sentMessage(result.written, result.mode));
  else showToast('Flow: nothing landed. Select a cell on the sheet first.');
  return true;
}

/** The send commands (Send to Flow, Send Headings to Flow...). */
export async function runSendToFlowAnywhere(view: EditorView, opts: SendOptions): Promise<void> {
  const cells = selectionCells(view, opts);
  if (cells.length === 0) {
    showToast('Nothing to send — select some text first.');
    return;
  }
  if (deliverToLocalFlow(cells)) {
    view.focus();
    return;
  }
  const electron = getElectronHost();
  if (electron?.flowNativeSend) {
    try {
      const res = await electron.flowNativeSend({ cells: [...cells] });
      if (res.delivered) {
        showToast(`Sent ${cells.length} ${cells.length === 1 ? 'entry' : 'entries'} to the Flow in another window.`);
        view.focus();
        return;
      }
    } catch (err) {
      console.warn('Native Flow send failed:', err);
    }
  }
  if (isWindowsHost() && electron?.flowSend) {
    await runSendToFlow(view, opts);
    return;
  }
  showToast('Open a Flow first (Create Flow or Open Flow), then send.');
}

let incomingInstalled = false;

/** Receive sends from other windows (desktop). Call once at boot. */
export function installIncomingFlowEntriesHandler(): void {
  if (incomingInstalled) return;
  const electron = getElectronHost();
  if (!electron?.onIncomingFlowEntries) return;
  incomingInstalled = true;
  // Main may remember a Flow from before a reload: tell it what is open now.
  reportPresence(true);
  electron.onIncomingFlowEntries(({ cells }) => {
    const list = Array.isArray(cells) ? cells.map((c) => String(c ?? '')) : [];
    if (!deliverToLocalFlow(list)) showToast('A send to Flow arrived, but this window has no Flow open.');
  });
}

/** Test hook. */
export function resetFlowSendRegistry(): void {
  registry.clear();
  reportedPresence = null;
  lastReportAt = 0;
}

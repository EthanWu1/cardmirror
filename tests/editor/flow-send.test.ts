// @vitest-environment jsdom
/**
 * Send to Flow, native first: open Flows register themselves; a send lands
 * in the one focused last (on screen first), as answers to the selected
 * entry or as new entries in the selected speech.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRound } from '../../src/editor/flow/flow-model.js';
import { createFlowWorkspace, lastFocusedFlowWorkspace, type FlowWorkspace } from '../../src/editor/flow/flow-workspace.js';
import { deliverToLocalFlow, localFlowTarget } from '../../src/editor/flow/flow-send.js';
import type { FlowCell } from '../../src/editor/flow/flow-types.js';

const open: { ws: FlowWorkspace; mount: HTMLElement }[] = [];

function openFlow(rows: string[][] = []): { ws: FlowWorkspace; mount: HTMLElement } {
  const mount = document.createElement('div');
  document.body.appendChild(mount);
  const round = createRound({ format: 'ld' });
  const sheet = round.flows[0]!;
  if (rows.length) {
    sheet.rows = rows.map((row, r) => sheet.columns.map((_, c): FlowCell => ({ id: `c${r}-${c}`, text: row[c] ?? '' })));
  }
  const ws = createFlowWorkspace({ mount, round, onChange: vi.fn() });
  open.push({ ws, mount });
  return { ws, mount };
}

afterEach(() => {
  for (const { ws, mount } of open.splice(0)) {
    ws.destroy();
    mount.remove();
  }
});

const grid = (ws: FlowWorkspace) => ws.getRound().flows[0]!.rows;
const key = (mount: HTMLElement, k: string) =>
  mount
    .querySelector<HTMLElement>('.cm-flow-sink')!
    .dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));

describe('native Send to Flow', () => {
  it('targets the Flow focused last, preferring one on screen', () => {
    const a = openFlow();
    const b = openFlow();
    expect(lastFocusedFlowWorkspace()).toBe(b.ws);
    a.mount.querySelector<HTMLElement>('.cm-flow-sink')!.focus();
    expect(localFlowTarget()).toBe(a.ws);
    a.mount.remove();
    expect(localFlowTarget()).toBe(b.ws);
    b.ws.destroy();
    expect(localFlowTarget()).toBe(a.ws);
  });

  it('has no target when no Flow is open', () => {
    expect(localFlowTarget()).toBeNull();
    expect(deliverToLocalFlow(['x'])).toBe(false);
  });

  it('lands new entries in the selected speech and continues the list on the next send', () => {
    const { ws } = openFlow();
    expect(ws.receiveEntries(['Plan text', 'Adv 1'])).toEqual({ written: 2, mode: 'column' });
    expect(ws.receiveEntries(['Adv 2'])).toEqual({ written: 1, mode: 'column' });
    expect(grid(ws).slice(0, 3).map((r) => r[0]!.text)).toEqual(['Plan text', 'Adv 1', 'Adv 2']);
  });

  it('answers the selected entry', () => {
    const { ws, mount } = openFlow([['Framework'], ['Contention']]);
    key(mount, 'ArrowDown');
    expect(deliverToLocalFlow(['No link', 'Turn'])).toBe(true);
    const rows = grid(ws);
    expect(rows[1]![1]!.text).toBe('No link');
    expect(rows[2]![1]!.text).toBe('Turn');
    expect(rows[0]![1]!.text).toBe('');
  });
});

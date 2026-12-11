// @vitest-environment jsdom
/**
 * The Flowillion dialog with a fake bank and in-memory storage: the
 * how-to on first open, answering, the timer, the results screen, the
 * one-play lock and the share copy.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../src/editor/toast.js', () => ({ showToast: vi.fn() }));

import { a, p } from '../../src/game/flowillion/bank-dsl.js';
import { openFlowillion, _resetFlowillionForTests } from '../../src/game/flowillion/flowillion-ui.js';
import { FlowStore, type KeyValue } from '../../src/game/flowillion/store.js';
import { EVENTS, type Prompt } from '../../src/game/flowillion/types.js';
import { DEFAULT_RIBBON_KEYS, RIBBON_COMMAND_IDS } from '../../src/editor/ribbon-commands.js';

const bank: Prompt[] = EVENTS.flatMap((e) =>
  Array.from({ length: 7 }, (_, i) =>
    p(`${e}-${i}`, e, `${e}-t${i}`, `Fake ${e} prompt ${i}`, [a('Alpha answer', 'c'), a('Omega answer', 'v')]),
  ),
);

function memory(): KeyValue {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) };
}

const NOW = (): Date => new Date(2026, 11, 10, 12);
const q = <T extends Element>(sel: string): T | null => document.querySelector<T>(sel);
const buttonNamed = (label: string): HTMLButtonElement | undefined =>
  [...document.querySelectorAll<HTMLButtonElement>('.pmd-flow-dialog button')].find((b) => b.textContent === label);

function answer(text: string): void {
  const input = q<HTMLInputElement>('.pmd-flow-input')!;
  input.value = text;
  q<HTMLFormElement>('.pmd-flow-form')!.dispatchEvent(new Event('submit', { cancelable: true }));
}

afterEach(() => {
  document.body.replaceChildren();
  _resetFlowillionForTests();
  vi.useRealTimers();
});

describe('Flowillion dialog', () => {
  it('is a registered command with its own default key', () => {
    expect(RIBBON_COMMAND_IDS).toContain('flowillion');
    expect(DEFAULT_RIBBON_KEYS.flowillion).toBe('Mod-Alt-g');
  });

  it('shows the how-to first, then plays seven prompts to a results screen, then locks the day', async () => {
    const kv = memory();
    const copied: string[] = [];
    const copy = async (t: string): Promise<boolean> => {
      copied.push(t);
      return true;
    };
    openFlowillion({ bank, store: new FlowStore(kv), now: NOW, copy });
    expect(q('.pmd-flow-howto')).not.toBeNull();
    expect(q('.pmd-flow-legend')!.textContent).toContain('Vault Find');
    buttonNamed('Start')!.click();

    expect(q('.pmd-flow-prompt')).not.toBeNull();
    answer('omega answr');
    expect(q('.pmd-flow-verdict')!.textContent).toContain('Omega answer');
    expect(q('.pmd-flow-verdict')!.textContent).toContain('Vault Find');
    for (let i = 1; i < 7; i++) {
      buttonNamed('Next prompt')!.click();
      answer(i % 2 ? 'alpha answer' : 'wrong');
    }
    buttonNamed('See results')!.click();
    expect(q('.pmd-flow-score-num')!.textContent).toBe(String(100 + 3 * 10));
    expect(document.querySelectorAll('.pmd-flow-item')).toHaveLength(7);
    expect(document.querySelectorAll('.pmd-flow-cell-vault')).toHaveLength(1);

    buttonNamed('Copy result')!.click();
    await Promise.resolve();
    expect(copied[0]).toMatch(/^Flowillion #10 {2}130\/700\n/);

    // Reopening the same day shows the results, not a new game.
    buttonNamed('Close')!.click();
    openFlowillion({ bank, store: new FlowStore(kv), now: NOW, copy });
    expect(q('.pmd-flow-howto')).toBeNull();
    expect(q('.pmd-flow-input')).toBeNull();
    expect(q('.pmd-flow-score-num')!.textContent).toBe('130');
  });

  it('times out a prompt as a miss and counts closing mid-prompt as a pass', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW());
    const kv = memory();
    const store = new FlowStore(kv);
    store.markHowToSeen();
    openFlowillion({ bank, store, now: NOW, timeLimitMs: 2000 });
    vi.advanceTimersByTime(2100);
    expect(q('.pmd-flow-verdict')!.textContent).toContain('Time ran out');
    buttonNamed('Next prompt')!.click();
    buttonNamed('Close')!.click();
    const saved = new FlowStore(kv).day(10)!;
    expect(saved.results).toHaveLength(2);
    expect(saved.results.every((r) => r.points === 0)).toBe(true);
    expect(saved.results[0]!.timedOut).toBe(true);
  });

  it('counts a prompt left on screen by a reload as a miss on reopen', () => {
    const kv = memory();
    const store = new FlowStore(kv);
    store.markHowToSeen();
    openFlowillion({ bank, store, now: NOW });
    const first = q('.pmd-flow-prompt')!.textContent;
    // A reload: the dialog vanishes without close() running.
    document.body.replaceChildren();
    _resetFlowillionForTests();
    openFlowillion({ bank, store: new FlowStore(kv), now: NOW });
    expect(q('.pmd-flow-prompt')!.textContent).not.toBe(first);
    expect(q('.pmd-flow-count')!.textContent).toBe('Prompt 2 of 7');
    expect(new FlowStore(kv).day(10)!.results[0]).toMatchObject({ points: 0, timedOut: true });
  });

  it('plays practice rounds without saving them', () => {
    const kv = memory();
    const store = new FlowStore(kv);
    store.markHowToSeen();
    for (let i = 0; i < 7; i++) store.record(10, i, { promptId: `x${i}`, guess: '', answer: null, rarity: null, points: 0 }, 7);
    const before = kv.getItem('cardmirror.flowillion.v1');
    openFlowillion({ bank, store, now: NOW, random: () => 0.5 });
    buttonNamed('Practice round')!.click();
    expect(q('.pmd-flow-day')!.textContent).toBe('Practice round');
    answer('alpha answer');
    expect(kv.getItem('cardmirror.flowillion.v1')).toBe(before);
  });
});

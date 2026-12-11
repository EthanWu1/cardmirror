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

  it('opens on the title screen, shows the how-to before the first game, then plays seven prompts to a results screen, then locks the day', async () => {
    const kv = memory();
    const copied: string[] = [];
    const copy = async (t: string): Promise<boolean> => {
      copied.push(t);
      return true;
    };
    openFlowillion({ bank, store: new FlowStore(kv), now: NOW, copy });
    expect(q('.pmd-flow-titlecard')).not.toBeNull();
    expect(q('.pmd-flow-wordmark-text')!.textContent).toBe('Flowillion');
    buttonNamed('Play today')!.click();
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

  it('ends a Vault Find reveal with the inverted card, the tier name and "+100" still showing, and the score landed', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW());
    const store = new FlowStore(memory());
    store.markHowToSeen();
    openFlowillion({ bank, store, now: NOW, timeLimitMs: 60_000 });
    buttonNamed('Play today')!.click();
    answer('omega answer');
    expect(q('.pmd-flow-card-vault')!.textContent).toBe('Omega answer');
    expect(document.querySelectorAll('.pmd-flow-spark')).toHaveLength(8);
    vi.advanceTimersByTime(2000);
    expect(q('.pmd-flow-stamp-vault')!.textContent).toBe('Vault Find');
    expect(q('.pmd-flow-gain')!.textContent).toBe('+100');
    expect(q('.pmd-flow-hud-score')!.textContent).toBe('100');
    expect(q('.pmd-flow-fly')).toBeNull();
    expect(q('.pmd-flow-secs')!.textContent).toBe('');
    // A Stock answer gets no sparks.
    buttonNamed('Next prompt')!.click();
    answer('alpha answer');
    expect(q('.pmd-flow-card-common')).not.toBeNull();
    expect(q('.pmd-flow-spark')).toBeNull();
  });

  it('times out a prompt as a miss and counts closing mid-prompt as a pass', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW());
    const kv = memory();
    const store = new FlowStore(kv);
    store.markHowToSeen();
    openFlowillion({ bank, store, now: NOW, timeLimitMs: 2000 });
    buttonNamed('Play today')!.click();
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
    buttonNamed('Play today')!.click();
    const first = q('.pmd-flow-prompt')!.textContent;
    // A reload: the dialog vanishes without close() running.
    document.body.replaceChildren();
    _resetFlowillionForTests();
    openFlowillion({ bank, store: new FlowStore(kv), now: NOW });
    expect(q('.pmd-flow-status')!.textContent).toContain('6 of 7 prompts left');
    buttonNamed('Play today')!.click();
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

  it('starts practice and the how-to from the title screen without touching today', () => {
    const kv = memory();
    const store = new FlowStore(kv);
    store.markHowToSeen();
    openFlowillion({ bank, store, now: NOW, random: () => 0.5 });
    buttonNamed('How to play')!.click();
    expect(q('.pmd-flow-howto')).not.toBeNull();
    buttonNamed('Back')!.click();
    expect(q('.pmd-flow-titlecard')).not.toBeNull();
    buttonNamed('Practice')!.click();
    expect(q('.pmd-flow-day')!.textContent).toBe('Practice round');
    answer('alpha answer');
    expect(q('.pmd-flow-verdict')!.textContent).toContain('Stock');
    expect(new FlowStore(kv).day(10)).toBeNull();
    for (let i = 1; i < 7; i++) {
      buttonNamed('Next prompt')!.click();
      answer('alpha answer');
    }
    buttonNamed('See results')!.click();
    expect(q('.pmd-flow-score-sub')!.textContent).toBe('Practice: not saved');
    buttonNamed('Back to title')!.click();
    expect(q('.pmd-flow-titlecard')).not.toBeNull();
    // The results reveal does not linger into the next game.
    buttonNamed('Play today')!.click();
    expect(q('.pmd-flow-strip-reveal')).toBeNull();
    expect(new FlowStore(kv).day(10)!.results).toEqual([]);
  });

  it('closes on Escape mid-prompt and counts that prompt as a pass', () => {
    const kv = memory();
    const store = new FlowStore(kv);
    store.markHowToSeen();
    openFlowillion({ bank, store, now: NOW });
    buttonNamed('Play today')!.click();
    q<HTMLInputElement>('.pmd-flow-input')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(q('.pmd-flow-screen')).toBeNull();
    expect(new FlowStore(kv).day(10)!.results[0]).toMatchObject({ points: 0 });
  });

  it('shakes the card on a miss after the next-prompt flip, and the flip does not linger', () => {
    const store = new FlowStore(memory());
    store.markHowToSeen();
    openFlowillion({ bank, store, now: NOW });
    buttonNamed('Play today')!.click();
    answer('alpha answer');
    buttonNamed('Next prompt')!.click();
    const card = q('.pmd-flow-panel')!;
    expect(card.classList.contains('pmd-flow-flip')).toBe(true);
    answer('wrong');
    expect(card.classList.contains('pmd-flow-flip')).toBe(false);
    expect(card.classList.contains('pmd-flow-shake')).toBe(true);
  });

  it('keeps the timer bar in whole blocks', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW());
    const store = new FlowStore(memory());
    store.markHowToSeen();
    openFlowillion({ bank, store, now: NOW, timeLimitMs: 20_000 });
    buttonNamed('Play today')!.click();
    const lit = (): number => document.querySelectorAll('.pmd-flow-tblock:not(.pmd-flow-tblock-off)').length;
    expect(lit()).toBe(20);
    vi.advanceTimersByTime(5_100);
    expect(lit()).toBe(15);
  });
});

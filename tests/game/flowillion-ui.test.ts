// @vitest-environment jsdom
/**
 * The Debatillion screen with a fake bank and in-memory storage: the
 * title, the preview countdown, rejected answers and retries, the
 * landing card, the results dive log, the one-play lock and the share copy.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../src/editor/toast.js', () => ({ showToast: vi.fn() }));

import { a, p } from '../../src/game/flowillion/bank-dsl.js';
import { openFlowillion, _resetFlowillionForTests, type FlowillionDeps } from '../../src/game/flowillion/flowillion-ui.js';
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
  [...document.querySelectorAll<HTMLButtonElement>('.dbt-screen button')].find((b) => b.textContent === label && !b.closest('[hidden]'));
const phase = (): string | undefined => q<HTMLElement>('.dbt-screen')?.dataset.phase;

function open(deps: FlowillionDeps): void {
  openFlowillion({ now: NOW, previewMs: 0, instant: true, eventMode: 'all', ...deps });
}

function answer(text: string): void {
  const input = q<HTMLInputElement>('.dbt-input')!;
  input.value = text;
  q<HTMLFormElement>('.dbt-form')!.dispatchEvent(new Event('submit', { cancelable: true }));
}

afterEach(() => {
  document.body.replaceChildren();
  _resetFlowillionForTests();
  vi.useRealTimers();
});

describe('Debatillion screen', () => {
  it('is a registered command with its own default key', () => {
    expect(RIBBON_COMMAND_IDS).toContain('flowillion');
    expect(DEFAULT_RIBBON_KEYS.flowillion).toBe('Mod-Alt-g');
  });

  it('opens on the title, plays seven prompts to the results, then locks the day', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW());
    const kv = memory();
    const copied: string[] = [];
    const copy = async (t: string): Promise<boolean> => {
      copied.push(t);
      return true;
    };
    open({ bank, store: new FlowStore(kv), copy, timeLimitMs: 2000 });
    expect(phase()).toBe('intro');
    expect(q('.dbt-hero-word')!.textContent).toBe('DEBATILLION');
    expect(q('.dbt-legend')!.textContent).toContain('ONE IN A DEBATILLION');
    buttonNamed('▼ ENTER THE STACKS ▼')!.click();

    expect(phase()).toBe('answering');
    expect(q('.dbt-prompt')!.textContent).toMatch(/^Fake /);
    answer('omega answr');
    // A typo is shown corrected first; submitting again confirms.
    expect(phase()).toBe('answering');
    expect(q('.dbt-dym-answer')!.textContent).toBe('“Omega answer”');
    expect(q<HTMLInputElement>('.dbt-input')!.value).toBe('Omega answer');
    q<HTMLFormElement>('.dbt-form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    expect(phase()).toBe('landed');
    expect(q('.dbt-landing')!.textContent).toContain('Omega answer');
    expect(q('.dbt-land-tier')!.textContent).toBe('ONE IN A DEBATILLION');
    expect(q('.dbt-hud-score')!.textContent).toBe('100');
    expect(q('.dbt-depth')!.textContent).toBe('1,000m');
    for (let i = 1; i < 7; i++) {
      buttonNamed('DESCEND ▼')!.click();
      if (i % 2) answer('alpha answer');
      else vi.advanceTimersByTime(2100);
    }
    buttonNamed('SURFACE ▲')!.click();
    expect(phase()).toBe('done');
    expect(q('.dbt-score-num')!.textContent).toBe(String(100 + 3 * 10));
    expect(document.querySelectorAll('.dbt-review-toggle')).toHaveLength(7);
    expect(document.querySelectorAll('.dbt-cell-vault')).toHaveLength(1);

    buttonNamed('Copy result')!.click();
    await Promise.resolve();
    expect(copied[0]).toMatch(/^Debatillion #10 {2}130\/700\n/);

    // Reopening the same day shows the results, not a new game.
    buttonNamed('×')!.click();
    open({ bank, store: new FlowStore(kv), copy });
    expect(phase()).toBe('done');
    expect(q('.dbt-score-num')!.textContent).toBe('130');
  });

  it('rejects an answer that is not on the list and lets the player try again', () => {
    const store = new FlowStore(memory());
    open({ bank, store });
    buttonNamed('▼ ENTER THE STACKS ▼')!.click();
    answer('wrong');
    expect(phase()).toBe('answering');
    expect(q('.dbt-answer-status')!.textContent).toContain('isn’t on the list');
    expect(q<HTMLInputElement>('.dbt-input')!.value).toBe('');
    answer('alpha answer');
    expect(phase()).toBe('landed');
    expect(q('.dbt-land-tier')!.textContent).toBe('STOCK');
  });

  it('lets a player report a rejected answer that should count', () => {
    localStorage.removeItem('cardmirror.debatillion.reports');
    open({ bank, store: new FlowStore(memory()) });
    buttonNamed('▼ ENTER THE STACKS ▼')!.click();
    answer('zzzz');
    q<HTMLButtonElement>('.dbt-flag')!.click();
    expect(q('.dbt-flag-done')).not.toBeNull();
    const saved = JSON.parse(localStorage.getItem('cardmirror.debatillion.reports')!);
    expect(saved).toHaveLength(1);
    expect(saved[0].guess).toBe('zzzz');
  });

  it('counts down before the clock starts, then times out to a miss', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW());
    const kv = memory();
    open({ bank, store: new FlowStore(kv), previewMs: 3000, timeLimitMs: 2000 });
    buttonNamed('▼ ENTER THE STACKS ▼')!.click();
    expect(phase()).toBe('preview');
    expect(q('.dbt-preview-label')!.textContent).toContain('the clock starts in 3');
    vi.advanceTimersByTime(3100);
    expect(phase()).toBe('answering');
    vi.advanceTimersByTime(2100);
    expect(phase()).toBe('landed');
    expect(q('.dbt-land-tier')!.textContent).toBe('NOTHING LANDED');
    expect(new FlowStore(kv).day(10)!.results[0]).toMatchObject({ points: 0, timedOut: true });
  });

  it('scores what is typed when the clock runs out', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW());
    open({ bank, store: new FlowStore(memory()), timeLimitMs: 2000 });
    buttonNamed('▼ ENTER THE STACKS ▼')!.click();
    q<HTMLInputElement>('.dbt-input')!.value = 'alpha answer';
    vi.advanceTimersByTime(2100);
    expect(q('.dbt-land-tier')!.textContent).toBe('STOCK');
  });

  it('counts a prompt left on screen by a reload as a miss on reopen', () => {
    const kv = memory();
    open({ bank, store: new FlowStore(kv) });
    buttonNamed('▼ ENTER THE STACKS ▼')!.click();
    const first = q('.dbt-prompt')!.textContent;
    document.body.replaceChildren();
    _resetFlowillionForTests();
    open({ bank, store: new FlowStore(kv) });
    expect(q('.dbt-status')!.textContent).toContain('6 of 7 prompts left');
    buttonNamed('▼ BACK TO THE STACKS ▼')!.click();
    expect(q('.dbt-prompt')!.textContent).not.toBe(first);
    expect(q('.dbt-count')!.textContent).toMatch(/^PROMPT 2 OF 7/);
    expect(new FlowStore(kv).day(10)!.results[0]).toMatchObject({ points: 0, timedOut: true });
  });

  it('plays practice dives without saving them', () => {
    const kv = memory();
    const store = new FlowStore(kv);
    open({ bank, store, random: () => 0.5 });
    const before = kv.getItem('cardmirror.flowillion.v1');
    buttonNamed('PRACTICE ∞')!.click();
    expect(q('.dbt-day')!.textContent).toBe('PRACTICE');
    answer('alpha answer');
    for (let i = 1; i < 7; i++) {
      buttonNamed('DESCEND ▼')!.click();
      answer('alpha answer');
    }
    buttonNamed('SURFACE ▲')!.click();
    expect(q('.dbt-result-header')!.textContent).toContain('not saved');
    expect(new FlowStore(kv).day(10)).toBeNull();
    // markHowToSeen is the only write.
    expect(JSON.parse(kv.getItem('cardmirror.flowillion.v1')!).days).toEqual(JSON.parse(before ?? '{"days":{}}').days);
    buttonNamed('BACK TO THE READING ROOM ▲')!.click();
    expect(phase()).toBe('intro');
  });

  it('ignores Escape, and closing with × mid-prompt counts that prompt as a miss', () => {
    const kv = memory();
    open({ bank, store: new FlowStore(kv) });
    buttonNamed('▼ ENTER THE STACKS ▼')!.click();
    q<HTMLInputElement>('.dbt-input')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(phase()).toBe('answering');
    buttonNamed('×')!.click();
    expect(q('.dbt-screen')).toBeNull();
    expect(new FlowStore(kv).day(10)!.results[0]).toMatchObject({ points: 0 });
  });

  it('plays one event on its own daily game, saved apart from the mixed one', () => {
    const kv = memory();
    const storeFor = (m: string): FlowStore => new FlowStore(kv, m === 'all' ? 'cardmirror.flowillion.v1' : `cardmirror.flowillion.v1.${m}`);
    open({ bank, storeFor });
    [...document.querySelectorAll<HTMLButtonElement>('.dbt-event-btn')].find((b) => b.textContent === 'LD')!.click();
    expect(q('.dbt-day')!.textContent).toBe('LD DIVE #10');
    buttonNamed('▼ ENTER THE STACKS ▼')!.click();
    expect(q('.dbt-count')!.textContent).toContain('· LD');
    answer('alpha answer');
    expect(new FlowStore(kv, 'cardmirror.flowillion.v1.ld').day(10)!.results).toHaveLength(1);
    expect(new FlowStore(kv).day(10)).toBeNull();
  });

  it('scores Noillitabed practice with the points backwards, and only practice', () => {
    localStorage.removeItem('cardmirror.debatillion.noillitabed');
    const kv = memory();
    open({ bank, store: new FlowStore(kv), random: () => 0.5 });
    const sw = q<HTMLButtonElement>('.dbt-switch')!;
    expect(sw.getAttribute('aria-checked')).toBe('false');
    sw.click();
    expect(sw.getAttribute('aria-checked')).toBe('true');
    buttonNamed('PRACTICE ∞')!.click();
    expect(q('.dbt-hint')!.textContent).toContain('common answers sink deeper');
    // The most common answer is now the One in a Debatillion.
    answer('alpha answer');
    expect(q('.dbt-land-tier')!.textContent).toBe('ONE IN A DEBATILLION');
    expect(q('.dbt-hud-score')!.textContent).toBe('100');
    buttonNamed('×')!.click();
    // The daily game is not affected.
    open({ bank, store: new FlowStore(memory()) });
    buttonNamed('▼ ENTER THE STACKS ▼')!.click();
    answer('alpha answer');
    expect(q('.dbt-hud-score')!.textContent).toBe('10');
    localStorage.removeItem('cardmirror.debatillion.noillitabed');
  });

  it('opens every accepted answer under a results row', () => {
    const store = new FlowStore(memory());
    open({ bank, store });
    buttonNamed('▼ ENTER THE STACKS ▼')!.click();
    for (let i = 0; i < 7; i++) {
      if (i) buttonNamed('DESCEND ▼')!.click();
      answer('alpha answer');
    }
    buttonNamed('SURFACE ▲')!.click();
    const toggle = q<HTMLButtonElement>('.dbt-review-toggle')!;
    toggle.click();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const list = q('.dbt-review-list')!.textContent!;
    expect(list).toContain('Omega answer');
    expect(list).toContain('YOU');
  });
});

// @vitest-environment jsdom
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRound } from '../../src/editor/flow/flow-model.js';
import { createFlowWorkspace, type FlowWorkspace } from '../../src/editor/flow/flow-workspace.js';
import type { FlowCell } from '../../src/editor/flow/flow-types.js';
import type { ArgPattern } from '../../src/editor/flow/arg-library/types.js';
import {
  answerCompletion,
  answerInsertText,
  configureArgHints,
  isArgHintKey,
  toggleArgHints,
  setArgHintsPersist,
  setArgMeaningSource,
  useArgLibrary,
  HINT_DELAY_MS,
  LEFT_DELAY_MS,
  PAUSE_MS,
} from '../../src/editor/flow/flow-arg-hints.js';

const LIMITS: ArgPattern = {
  id: 't-limits',
  name: 'Limits',
  family: 'topicality',
  side: 'neg',
  summary: 'Their interp explodes the topic.',
  sheetHints: ['t', 'topicality'],
  triggers: ['limits', 'explodes the topic', 'unlimited topic'],
  examples: ['limits - their interp explodes the topic, infinite affs'],
  answers: [
    { text: 'Our interp adds only a few predictable affs.', short: 'few affs, predictable' },
    { text: 'Over-limiting kills aff ground.', short: 'overlimits' },
    { text: 'Generics check the research burden.', short: 'generics check' },
  ],
};

let ws: FlowWorkspace | null = null;
let mount: HTMLElement;

function open(rows: string[][], title = 'T - Subs'): FlowWorkspace {
  mount = document.createElement('div');
  document.body.appendChild(mount);
  const round = createRound({ format: 'policy' });
  const sheet = round.flows[1]!; // a Neg sheet: 1NC, 2AC, Block...
  sheet.title = title;
  sheet.rows = rows.map((row, r) => sheet.columns.map((_, c): FlowCell => ({ id: `c${r}-${c}`, text: row[c] ?? '' })));
  round.flows = [sheet];
  ws = createFlowWorkspace({ mount, round, onChange: vi.fn() });
  return ws;
}

const sink = () => mount.querySelector<HTMLElement>('.cm-flow-sink')!;
const editor = () => mount.querySelector<HTMLTextAreaElement>('.cm-flow-editor');
const chip = () => mount.querySelector<HTMLElement>('.cm-flow-arghint');
const pop = () => document.querySelector<HTMLElement>('.cm-flow-argpop');
const list = () => pop()!.querySelector<HTMLElement>('[role="listbox"]')!;

function key(target: HTMLElement, k: string, mods: KeyboardEventInit = {}): void {
  target.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...mods }));
}

function rest(): void {
  vi.advanceTimersByTime(HINT_DELAY_MS + 20);
}

function cells(): string[] {
  const rows = ws!.getRound().flows[0]!.rows;
  const out: string[] = [];
  rows.forEach((row, r) => row.forEach((cell, c) => cell.text && out.push(`${r},${c}:${cell.text}`)));
  return out;
}

beforeAll(() => useArgLibrary([LIMITS]));
afterAll(() => useArgLibrary(null));

beforeEach(() => {
  vi.useFakeTimers();
  configureArgHints({ enabled: true, fullText: false });
});

afterEach(() => {
  ws?.destroy();
  ws = null;
  mount?.remove();
  document.querySelectorAll('.cm-flow-argpop').forEach((n) => n.remove());
  vi.useRealTimers();
  setArgHintsPersist(null);
});

describe('pure helpers', () => {
  it('Ctrl+Space and Ctrl+/ open the list; nothing else does', () => {
    expect(isArgHintKey({ key: ' ', ctrlKey: true })).toBe(true);
    expect(isArgHintKey({ key: '/', ctrlKey: true })).toBe(true);
    expect(isArgHintKey({ key: ' ' })).toBe(false);
    expect(isArgHintKey({ key: ' ', ctrlKey: true, shiftKey: true })).toBe(false);
    expect(isArgHintKey({ key: '?', shiftKey: true })).toBe(false);
  });

  it('answerCompletion completes from short then full text, skipping used answers', () => {
    expect(answerCompletion('fe', LIMITS.answers)).toBe('w affs, predictable');
    expect(answerCompletion('Our in', LIMITS.answers)).toBe('terp adds only a few predictable affs.');
    expect(answerCompletion('fe', LIMITS.answers, ['few affs, predictable'])).toBe(null);
    expect(answerCompletion('f', LIMITS.answers)).toBe(null);
  });

  it('answerInsertText picks short or full', () => {
    expect(answerInsertText(LIMITS.answers[0]!, false)).toBe('few affs, predictable');
    expect(answerInsertText(LIMITS.answers[0]!, true)).toBe('Our interp adds only a few predictable affs.');
  });
});

describe('Flow argument hints', () => {
  it('shows a chip on a recognised argument once the cursor rests, not at once', () => {
    open([['Limits - their interp explodes the topic'], ['Warming causes extinction']]);
    const c = chip();
    expect(c === null || c.hidden).toBe(true);
    rest();
    expect(chip()!.hidden).toBe(false);
    expect(chip()!.textContent).toBe('Limits3 answers');
    expect(chip()!.title).toContain('explodes the topic');
    // The aff answers in the 2AC: the chip takes the aff colour.
    expect(chip()!.dataset.side).toBe('aff');
  });

  it('hides on an ordinary entry and while editing', () => {
    open([['Limits - their interp explodes the topic'], ['Warming causes extinction']]);
    sink().focus();
    rest();
    key(sink(), 'ArrowDown');
    rest();
    expect(chip()!.hidden).toBe(true);
    key(sink(), 'ArrowUp');
    rest();
    expect(chip()!.hidden).toBe(false);
    key(sink(), 'F2');
    expect(editor()).not.toBeNull();
    expect(chip()!.hidden).toBe(true);
  });

  it('Ctrl+Space opens the list; arrows choose; Enter adds as an answer and closes', () => {
    open([['Limits - their interp explodes the topic']]);
    sink().focus();
    rest();
    expect(chip()!.classList.contains('is-slot')).toBe(true);
    key(sink(), ' ', { ctrlKey: true });
    expect(pop()).not.toBeNull();
    expect(document.activeElement).toBe(list());
    const items = pop()!.querySelectorAll('[role="option"]');
    expect(items).toHaveLength(3);
    expect(items[0]!.textContent).toContain('few affs, predictable');
    expect(items[0]!.textContent).toContain('Our interp adds only a few predictable affs.');
    key(list(), 'ArrowDown');
    key(list(), 'Enter');
    expect(pop()).toBeNull();
    expect(cells()).toEqual(['0,0:Limits - their interp explodes the topic', '0,1:overlimits']);
    expect(document.activeElement).toBe(sink());
    // Answered now: the chip leaves the (filled) answer slot and hangs under the cell.
    expect(chip()!.classList.contains('is-slot')).toBe(false);
    // The cursor stays on the argument: Ctrl+Space again works at once.
    key(sink(), ' ', { ctrlKey: true });
    expect(pop()).not.toBeNull();
  });

  it('Space and number keys add several and stay open; Esc closes', () => {
    open([['Limits - their interp explodes the topic']]);
    sink().focus();
    rest();
    key(sink(), ' ', { ctrlKey: true });
    key(list(), ' ');
    key(list(), '3');
    expect(pop()).not.toBeNull();
    expect(pop()!.querySelectorAll('.is-added')).toHaveLength(2);
    key(list(), 'Escape');
    expect(pop()).toBeNull();
    expect(cells()).toEqual([
      '0,0:Limits - their interp explodes the topic',
      '0,1:few affs, predictable',
      '1,1:generics check',
    ]);
  });

  it('turning suggestions off with the list open closes it and gives the keyboard back to the sheet', () => {
    open([['Limits - their interp explodes the topic']]);
    sink().focus();
    rest();
    key(sink(), ' ', { ctrlKey: true });
    expect(document.activeElement).toBe(list());
    configureArgHints({ enabled: false });
    expect(pop()).toBeNull();
    expect(document.activeElement).toBe(sink());
  });

  it('holding Space adds one answer, not one per repeat', () => {
    open([['Limits - their interp explodes the topic']]);
    sink().focus();
    rest();
    key(sink(), ' ', { ctrlKey: true });
    key(list(), ' ');
    key(list(), ' ', { repeat: true });
    key(list(), ' ', { repeat: true });
    expect(cells()).toHaveLength(2);
  });

  it('clicking the chip opens the list; full-text setting inserts the full answer', () => {
    configureArgHints({ fullText: true });
    open([['Limits - their interp explodes the topic']]);
    rest();
    chip()!.click();
    expect(pop()).not.toBeNull();
    key(list(), 'Enter');
    expect(cells()[1]).toBe('0,1:Our interp adds only a few predictable affs.');
  });

  it('turned off: no chip, Ctrl+Space does nothing; the menu toggle saves', () => {
    const saved = vi.fn();
    setArgHintsPersist(saved);
    open([['Limits - their interp explodes the topic']]);
    sink().focus();
    rest();
    expect(chip()!.hidden).toBe(false);
    toggleArgHints('enabled');
    expect(saved).toHaveBeenCalledWith({ enabled: false, fullText: false });
    expect(chip()!.hidden).toBe(true);
    key(sink(), ' ', { ctrlKey: true });
    rest();
    expect(pop()).toBeNull();
    expect(chip()!.hidden).toBe(true);
  });

  it('while typing an answer, offers the matched answer as ghost text', () => {
    open([['Limits - explodes the topic']]);
    sink().focus();
    key(sink(), 'Tab');
    const area = editor()!;
    area.value = 'gen';
    area.setSelectionRange(3, 3);
    area.dispatchEvent(new Event('input', { bubbles: true }));
    expect(mount.querySelector('.cm-flow-ghost-rest')?.textContent).toBe('erics check');
    key(area, 'ArrowRight');
    expect(editor()!.value).toBe('generics check');
  });

  it('does not offer answers in the last speech (nowhere to answer)', () => {
    open([['', '', '', '', '', 'Limits - their interp explodes the topic']]);
    sink().focus();
    key(sink(), 'End');
    rest();
    const c = chip();
    expect(c === null || c.hidden).toBe(true);
  });
});

describe('recognition by meaning (async)', () => {
  afterEach(() => setArgMeaningSource(null));

  it('asks for meaning only after the rest, once per entry, and a failing source leaves the keyword chip', async () => {
    const embed = vi.fn(async (params: { texts: string[]; prio?: 0 | 1 }) => {
      if (params.prio === 1) throw new Error('model down');
      return { model: 'm', dim: 2, vectors: params.texts.map(() => Float32Array.of(1, 0)) };
    });
    setArgMeaningSource(() => ({ embed }));
    open([['Limits - their interp explodes the topic'], ['Warming causes extinction']]);
    expect(embed).not.toHaveBeenCalled();
    rest();
    expect(chip()!.hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(10);
    const entryCalls = embed.mock.calls.filter(([p]) => p.prio === 1);
    expect(entryCalls.map(([p]) => p.texts)).toEqual([['Limits - their interp explodes the topic']]);
    // The keyword chip stands.
    expect(chip()!.hidden).toBe(false);
    expect(chip()!.textContent).toBe('Limits3 answers');
  });

  it('a meaning answer for an entry no longer selected is dropped', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const embed = vi.fn(async (params: { texts: string[]; prio?: 0 | 1 }) => {
      if (params.prio === 1) await gate;
      return { model: 'm', dim: 2, vectors: params.texts.map(() => Float32Array.of(1, 0)) };
    });
    setArgMeaningSource(() => ({ embed }));
    open([['Limits - their interp explodes the topic'], ['Warming causes extinction']]);
    rest();
    await vi.advanceTimersByTimeAsync(10);
    // Move to the second entry (no argument there), then the answer lands.
    sink().focus();
    key(sink(), 'ArrowDown');
    rest();
    release();
    await vi.advanceTimersByTimeAsync(10);
    const c = chip();
    expect(c === null || c.hidden).toBe(true);
  });
});

describe('while flowing (editing)', () => {
  const ARG = 'Limits - their interp explodes the topic';

  /** Type `text` into the open editor, one input event per character
   *  (each keystroke), as a debater types. */
  function typeText(text: string, gapMs = 60): void {
    const area = editor()!;
    for (const ch of text) {
      area.value += ch;
      area.setSelectionRange(area.value.length, area.value.length);
      area.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ch }));
      vi.advanceTimersByTime(gapMs);
    }
  }

  /** Start editing an empty sheet and type a line. */
  function startTyping(text: string): void {
    open([['']]);
    sink().focus();
    key(sink(), 'F2');
    typeText(text);
  }

  const shown = () => {
    const c = chip();
    return Boolean(c && !c.hidden);
  };

  it('shows the finished line\'s chip after Enter, in its answer slot, without taking the keyboard', () => {
    startTyping(ARG);
    key(editor()!, 'Enter');
    expect(shown()).toBe(false);
    vi.advanceTimersByTime(LEFT_DELAY_MS + 20);
    expect(shown()).toBe(true);
    expect(chip()!.classList.contains('is-follow')).toBe(true);
    expect(chip()!.classList.contains('is-slot')).toBe(true);
    // The new line is empty: Tab is the way in.
    expect(chip()!.textContent).toBe('LimitsTab for answers');
    expect(document.activeElement).toBe(editor());
    // Typing the next line keeps it (calm) and the key hint goes.
    typeText('Warm');
    expect(shown()).toBe(true);
    expect(chip()!.textContent).toBe('Limits3 answers');
    expect(document.activeElement).toBe(editor());
  });

  it('appears after a pause in typing, never between keystrokes', () => {
    startTyping(ARG);
    // Keystrokes 60ms apart: no chip however long the line.
    expect(shown()).toBe(false);
    typeText(' and more', 200);
    expect(shown()).toBe(false);
    // typeText already waited 200ms after the last key.
    vi.advanceTimersByTime(PAUSE_MS - 300);
    expect(shown()).toBe(false);
    vi.advanceTimersByTime(200);
    expect(shown()).toBe(true);
    expect(document.activeElement).toBe(editor());
  });

  it('an ordinary line shows nothing, and a chip goes when the text stops reading as the argument', () => {
    startTyping('Warming causes extinction');
    vi.advanceTimersByTime(PAUSE_MS + 20);
    expect(shown()).toBe(false);
    const area = editor()!;
    area.value = ARG;
    area.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'c' }));
    vi.advanceTimersByTime(PAUSE_MS + 20);
    expect(shown()).toBe(true);
    area.value = 'Warming';
    area.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
    vi.advanceTimersByTime(PAUSE_MS + 20);
    expect(shown()).toBe(false);
  });

  it('Tab on the empty next line opens the answers; Enter adds one in the next speech', () => {
    startTyping(ARG);
    key(editor()!, 'Enter');
    vi.advanceTimersByTime(LEFT_DELAY_MS + 20);
    key(editor()!, 'Tab');
    expect(pop()).not.toBeNull();
    expect(pop()!.querySelector('.cm-flow-argpop-title')!.textContent).toBe('Limits');
    expect(document.activeElement).toBe(list());
    key(list(), 'Enter');
    expect(pop()).toBeNull();
    // The empty line was dropped; the answer sits next to the argument.
    expect(cells()).toEqual([`0,0:${ARG}`, '0,1:few affs, predictable']);
    expect(document.activeElement).toBe(sink());
  });

  it('Tab on a line with text keeps its usual meaning (answer it)', () => {
    startTyping(ARG);
    key(editor()!, 'Enter');
    vi.advanceTimersByTime(LEFT_DELAY_MS + 20);
    typeText('Warming');
    key(editor()!, 'Tab');
    expect(pop()).toBeNull();
    expect(editor()).not.toBeNull();
  });

  it('Ctrl+Space while typing opens the answers for the chip\'s line, keeping the typed text', () => {
    startTyping(ARG);
    key(editor()!, 'Enter');
    vi.advanceTimersByTime(LEFT_DELAY_MS + 20);
    typeText('Warming');
    key(editor()!, ' ', { ctrlKey: true });
    expect(pop()).not.toBeNull();
    key(list(), 'Escape');
    expect(cells()).toEqual([`0,0:${ARG}`, '1,0:Warming']);
  });

  it('Esc hides it and keeps editing; it stays hidden for that text; a second Esc stops editing', () => {
    startTyping(ARG);
    key(editor()!, 'Enter');
    vi.advanceTimersByTime(LEFT_DELAY_MS + 20);
    expect(shown()).toBe(true);
    key(editor()!, 'Escape');
    expect(shown()).toBe(false);
    expect(editor()).not.toBeNull();
    // Coming back up and leaving again does not bring it back.
    key(editor()!, 'ArrowUp');
    key(editor()!, 'ArrowDown');
    vi.advanceTimersByTime(LEFT_DELAY_MS + PAUSE_MS);
    expect(shown()).toBe(false);
    key(editor()!, 'Escape');
    expect(editor()).toBeNull();
  });

  it('clicking the chip while typing opens the list', () => {
    startTyping(ARG);
    key(editor()!, 'Enter');
    vi.advanceTimersByTime(LEFT_DELAY_MS + 20);
    chip()!.click();
    expect(pop()).not.toBeNull();
  });

  it('turned off: nothing while flowing either', () => {
    configureArgHints({ enabled: false });
    startTyping(ARG);
    key(editor()!, 'Enter');
    vi.advanceTimersByTime(LEFT_DELAY_MS + PAUSE_MS);
    expect(shown()).toBe(false);
    key(editor()!, 'Tab');
    expect(pop()).toBeNull();
  });

  it('erasing the paused line takes its chip away, so Tab keeps its usual meaning', () => {
    open([[''], ['Warming causes extinction']]);
    sink().focus();
    key(sink(), 'F2');
    typeText(ARG);
    vi.advanceTimersByTime(PAUSE_MS + 20);
    expect(shown()).toBe(true);
    const area = editor()!;
    area.value = '';
    area.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
    expect(shown()).toBe(false);
    key(area, 'Tab');
    expect(pop()).toBeNull();
    // No answer was made to the line below.
    expect(cells().some((c) => c.endsWith(',1:') || /^\d+,1:/.test(c))).toBe(false);
  });
});

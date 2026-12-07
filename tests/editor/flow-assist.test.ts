// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_FLOW_SHORTHAND,
  buildVocabulary,
  configureFlowAssist,
  expandShorthandAt,
  parseShorthand,
  suggestCompletion,
} from '../../src/editor/flow/flow-assist.js';
import { createRound } from '../../src/editor/flow/flow-model.js';
import { createFlowWorkspace, type FlowWorkspace } from '../../src/editor/flow/flow-workspace.js';
import type { FlowCell } from '../../src/editor/flow/flow-types.js';

describe('shorthand', () => {
  const dict = parseShorthand(DEFAULT_FLOW_SHORTHAND);

  it('parses pairs separated by semicolons or lines', () => {
    const map = parseShorthand('b/c = because;\n w/ =with ; bad pair; two words = x');
    expect([...map]).toEqual([
      ['b/c', 'because'],
      ['w/', 'with'],
    ]);
    expect(dict.get('uq')).toBe('uniqueness');
  });

  it('expands the token before a space or punctuation, matching case', () => {
    expect(expandShorthandAt('no uq ', 6, dict)).toEqual({ value: 'no uniqueness ', caret: 14 });
    expect(expandShorthandAt('B/c it', 4, dict)).toEqual({ value: 'Because it', caret: 8 });
    expect(expandShorthandAt('SQ.', 3, dict)).toEqual({ value: 'STATUS QUO.', caret: 11 });
    expect(expandShorthandAt('(ev)', 4, dict)).toEqual({ value: '(evidence)', caret: 10 });
  });

  it('leaves other words alone', () => {
    expect(expandShorthandAt('uqx ', 4, dict)).toBeNull();
    expect(expandShorthandAt('uq', 2, dict)).toBeNull();
    expect(expandShorthandAt('every ', 6, dict)).toBeNull();
  });
});

describe('completion', () => {
  const vocab = buildVocabulary(['Hegemony good', 'hegemony solves war', 'Heg is key', 'Hello']);

  it('completes the word being typed from the most frequent match', () => {
    expect(suggestCompletion('no heg', vocab, [])).toBe('emony');
    expect(suggestCompletion('Hel', vocab, [])).toBe('lo');
    expect(suggestCompletion('h', vocab, [])).toBeNull();
    expect(suggestCompletion('xyz', vocab, [])).toBeNull();
  });

  it('offers a heading the whole entry starts', () => {
    expect(suggestCompletion('Pol', vocab, ['Politics DA', 'Politics links'])).toBe('itics DA');
    expect(suggestCompletion('po', vocab, ['Politics DA'])).toBeNull();
  });
});

describe('typing help in the Flow view', () => {
  let ws: FlowWorkspace | null = null;
  let mount: HTMLElement;

  afterEach(() => {
    ws?.destroy();
    ws = null;
    mount?.remove();
    configureFlowAssist({
      shorthandEnabled: true,
      autocomplete: true,
      shorthand: parseShorthand(DEFAULT_FLOW_SHORTHAND),
      headingPhrases: () => [],
    });
  });

  function open(rows: string[][]) {
    mount = document.createElement('div');
    document.body.appendChild(mount);
    const round = createRound({ format: 'ld' });
    const sheet = round.flows[0]!;
    sheet.rows = rows.map((row, r) => sheet.columns.map((_, c): FlowCell => ({ id: `c${r}-${c}`, text: row[c] ?? '' })));
    ws = createFlowWorkspace({ mount, round, onChange: vi.fn() });
  }
  const sink = () => mount.querySelector<HTMLElement>('.cm-flow-sink')!;
  const editor = () => mount.querySelector<HTMLTextAreaElement>('.cm-flow-editor')!;
  const key = (target: HTMLElement, k: string) =>
    target.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  function typeChar(ch: string): void {
    const area = editor();
    area.value += ch;
    area.setSelectionRange(area.value.length, area.value.length);
    area.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ch }));
  }

  it('expands shorthand as you type and Backspace takes it back', () => {
    open([['Framework']]);
    key(sink(), 'ArrowDown');
    key(sink(), 'F2');
    for (const ch of 'no uq ') typeChar(ch);
    expect(editor().value).toBe('no uniqueness ');
    key(editor(), 'Backspace');
    expect(editor().value).toBe('no uq ');
    key(editor(), 'Escape');
    expect(ws!.getRound().flows[0]!.rows[1]![0]!.text).toBe('no uq ');
  });

  it('shows a ghost completion and Right Arrow takes it', () => {
    configureFlowAssist({ headingPhrases: () => ['Politics DA'] });
    open([['Hegemony good']]);
    key(sink(), 'ArrowDown');
    key(sink(), 'F2');
    for (const ch of 'no he') typeChar(ch);
    expect(mount.querySelector('.cm-flow-ghost-rest')?.textContent).toBe('gemony');
    key(editor(), 'ArrowRight');
    expect(editor().value).toBe('no hegemony');
    expect(mount.querySelector('.cm-flow-ghost')).toBeNull();
  });

  it('can be turned off', () => {
    configureFlowAssist({ shorthandEnabled: false, autocomplete: false });
    open([['Hegemony good']]);
    key(sink(), 'ArrowDown');
    key(sink(), 'F2');
    for (const ch of 'uq he') typeChar(ch);
    expect(editor().value).toBe('uq he');
    expect(mount.querySelector('.cm-flow-ghost')).toBeNull();
  });
});

import { describe, it, expect } from 'vitest';
import { argHintsConfig, answerInsertText } from '../../src/editor/flow/flow-arg-hints.js';
import { settings } from '../../src/editor/settings.js';

describe('suggested answers go in as full analytics by default', () => {
  it('module default inserts the full text', () => {
    expect(argHintsConfig().fullText).toBe(true);
    const answer = { text: 'The perm still links to the net benefit, so the CP alone is better.', short: 'Perm links to NB' };
    expect(answerInsertText(answer, argHintsConfig().fullText)).toBe(answer.text);
  });

  it('the short form is an opt-in setting, off by default', () => {
    expect(settings.get('flowArgHintsShortForm')).toBe(false);
  });
});

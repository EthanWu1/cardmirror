// @vitest-environment jsdom
/**
 * Card previews paint highlight and underline across the spaces between
 * marked words (one <mark>, no gaps), and join runs with the same marks.
 * Invented text.
 */
import { describe, expect, it } from 'vitest';
import { cardPreview, continuousRuns } from '../../src/editor/research/card-preview.js';

describe('card preview marks', () => {
  it('the space between two highlighted words is highlighted too', () => {
    const p = cardPreview('==nuclear== ==war== ends ==harvests==')!;
    const marks = [...p.querySelectorAll('mark')].map((m) => m.textContent);
    expect(marks).toEqual(['nuclear war', 'harvests']);
  });

  it('underline runs on across spaces; a space between different marks takes what both share', () => {
    const p = cardPreview('<u>tariffs</u> <u>raise</u> <u>==prices==</u> for all')!;
    const us = [...p.querySelectorAll('u')].map((u) => u.textContent);
    // "tariffs raise " is one underline; "prices" is underlined and highlighted.
    expect(us.join('|')).toBe('tariffs raise |prices');
    expect(p.textContent).toBe('tariffs raise prices for all ');
  });

  it('joins neighbouring runs with the same marks and leaves plain spaces plain', () => {
    const runs = continuousRuns([
      { text: 'a', highlight: true },
      { text: ' ' },
      { text: 'b', highlight: true },
      { text: ' ' },
      { text: 'c' },
    ]);
    expect(runs.map((r) => [r.text, !!r.highlight])).toEqual([
      ['a b', true],
      [' c', false],
    ]);
  });
});

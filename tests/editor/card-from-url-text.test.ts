/** Card from URL: plain-text cleanup rules (article-text.ts). */
import { describe, expect, it } from 'vitest';
import {
  cleanParagraph,
  cleanPastedText,
  fixQuotes,
  joinWrapped,
  stripFootnoteMarkers,
} from '../../src/editor/article-text.js';

describe('article text cleanup', () => {
  it('repairs quote mojibake and keeps the source quote style', () => {
    expect(fixQuotes('itâ€™s â€œfineâ€\u009d')).toBe('it’s “fine”');
    expect(fixQuotes('he said "no" and \'yes\'')).toBe('he said "no" and \'yes\'');
    expect(fixQuotes('``quoted\'\' text')).toBe('“quoted” text');
  });

  it('collapses whitespace and invisible characters', () => {
    expect(cleanParagraph('  a  b\t\nc​ d , e  ')).toBe('a b c d, e');
  });

  it('strips plain footnote markers only', () => {
    expect(stripFootnoteMarkers('growth slowed.12 The next')).toBe('growth slowed. The next');
    expect(stripFootnoteMarkers('as shown [3] and [4–6].')).toBe('as shown and.');
    expect(stripFootnoteMarkers('rose 3.5 percent in 2019. Then')).toBe('rose 3.5 percent in 2019. Then');
    expect(stripFootnoteMarkers('the year 1945 ended')).toBe('the year 1945 ended');
    expect(stripFootnoteMarkers('“a quote.”4 Next')).toBe('“a quote.” Next');
  });

  it('de-hyphenates words split across lines but keeps compound prefixes', () => {
    expect(joinWrapped('the eco-', 'nomy grew')).toBe('the economy grew');
    expect(joinWrapped('their self-', 'interest')).toBe('their self-interest');
    expect(joinWrapped('the Euro-', 'Atlantic')).toBe('the Euro- Atlantic');
    expect(joinWrapped('one line', 'next line')).toBe('one line next line');
  });

  it('treats long lines as one paragraph each (text copied from a web page)', () => {
    const a = 'A'.repeat(10) + ' first paragraph that is long enough to count as a soft-wrapped line of text from a web page, more than one hundred and forty characters for sure.';
    const b = 'Second paragraph, also long, also copied from a browser window where each paragraph arrives as one line of text with no hard wrapping at all.';
    expect(cleanPastedText(`${a}\n${b}`)).toEqual([a, b]);
  });

  it('splits a header line above hard-wrapped body text', () => {
    const text = [
      'Why Tariffs Fail',
      'By Ann Smith',
      'Tariffs raise prices for consumers and invite retaliation from',
      'trading partners, which hurts exporters in turn and leaves the',
      'economy worse off than before the tariffs were imposed at all.',
    ].join('\n');
    expect(cleanPastedText(text)).toEqual([
      'Why Tariffs Fail',
      'By Ann Smith',
      'Tariffs raise prices for consumers and invite retaliation from trading partners, which hurts exporters in turn and leaves the economy worse off than before the tariffs were imposed at all.',
    ]);
  });

  it('returns nothing for blank input', () => {
    expect(cleanPastedText(' \n\n \r\n')).toEqual([]);
  });
});

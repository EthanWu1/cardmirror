// @vitest-environment jsdom
// The Cards tab's formatted preview of a library card (verbaPreview).
import { describe, expect, it } from 'vitest';
import { cardPreview as verbaPreview } from '../../src/editor/research/card-preview.js';

describe('verbaPreview', () => {
  it('keeps highlight, underline and bold as the card will look', () => {
    const p = verbaPreview('Plain start ==<u>read this</u>== then <u>underlined</u> and **bold** end.')!;
    expect(p.querySelector('mark > u')?.textContent).toBe('read this');
    expect([...p.querySelectorAll('u')].map((u) => u.textContent)).toContain('underlined');
    expect(p.querySelector('strong')?.textContent).toBe('bold');
    expect(p.textContent).toContain('Plain start');
  });

  it('keeps card text as text, never markup', () => {
    const p = verbaPreview('<img src=x onerror=alert(1)> ==<u>x</u>== <script>bad()</script>')!;
    expect(p.querySelector('img')).toBeNull();
    expect(p.querySelector('script')).toBeNull();
    expect(p.textContent).toContain('<img src=x onerror=alert(1)>');
  });

  it('stops after 70 words with an ellipsis', () => {
    const p = verbaPreview(Array.from({ length: 200 }, (_, i) => `w${i}`).join(' '))!;
    const words = p.textContent!.replace('…', '').trim().split(/\s+/);
    expect(words).toHaveLength(70);
    expect(p.textContent!.endsWith('…')).toBe(true);
  });

  it('is null for an empty body', () => {
    expect(verbaPreview('')).toBeNull();
    expect(verbaPreview('   ')).toBeNull();
  });
});

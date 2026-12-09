import { describe, expect, it } from 'vitest';
import { isNoiseLine } from '../../src/editor/caselist/scout-cards.js';
import { cleanHeading } from '../../src/editor/caselist/scout-structure.js';

describe('Scout text cleanup on hostile input', () => {
  it('isNoiseLine stays fast on a long run of trim characters', () => {
    const evil = ' '.repeat(50_000) + 'x';
    const t0 = performance.now();
    expect(isNoiseLine(evil)).toBe(false);
    expect(isNoiseLine('-'.repeat(50_000) + 'x')).toBe(false);
    expect(performance.now() - t0).toBeLessThan(200);
  });

  it('still drops short noise lines', () => {
    expect(isNoiseLine('Marked')).toBe(true);
    expect(isNoiseLine('  card ends here.  ')).toBe(true);
  });

  it('cleanHeading stays fast on a long run of dashes and spaces', () => {
    const evil = 'Link' + ' -'.repeat(30_000) + ' z';
    const t0 = performance.now();
    cleanHeading(evil);
    expect(performance.now() - t0).toBeLessThan(500);
  });

  it('still strips a speech label from a short heading', () => {
    expect(cleanHeading('2NC - Link')).toBe('Link');
  });
});

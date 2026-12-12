import { describe, expect, it } from 'vitest';
import { LINE_END, NATIONALS, stationFor } from '../../src/game/flowillion/train.js';

describe('the night train', () => {
  it('passes a station every 100 points, Nationals at 600, the end of the line at 700', () => {
    expect(stationFor(0)).toBe('HOME');
    expect(stationFor(99)).toBe('HOME');
    expect(stationFor(100)).toBe('LOCALS');
    expect(stationFor(350)).toBe('REGIONALS');
    expect(stationFor(599)).toBe('TOC');
    expect(stationFor(600)).toBe('NATIONALS');
    expect(stationFor(700)).toBe('NATIONALS');
    expect(NATIONALS).toBe(6000);
    expect(LINE_END).toBe(7000);
  });
});

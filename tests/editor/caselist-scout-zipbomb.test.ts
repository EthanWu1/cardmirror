import { describe, expect, it } from 'vitest';
import { zipSync } from 'fflate';
import { assertSafeDocxSize, MAX_DOCX_UNZIPPED_BYTES } from '../../src/editor/caselist/scout-cards.js';

describe('assertSafeDocxSize', () => {
  it('lets a normal small document through', () => {
    const zip = zipSync({ 'word/document.xml': new TextEncoder().encode('<w:document/>') });
    expect(() => assertSafeDocxSize(zip)).not.toThrow();
  });

  it('rejects a file that would unzip past the limit, without inflating it', () => {
    // Zeros compress to almost nothing: a tiny zip that claims a huge size.
    const big = new Uint8Array(64 * 1024 * 1024);
    const parts: Record<string, Uint8Array> = {};
    for (let i = 0; i < 4; i++) parts[`word/media/p${i}.bin`] = big;
    const zip = zipSync(parts, { level: 9 });
    expect(zip.byteLength).toBeLessThan(2 * 1024 * 1024);
    expect(4 * big.byteLength).toBeGreaterThan(MAX_DOCX_UNZIPPED_BYTES);
    expect(() => assertSafeDocxSize(zip)).toThrow(/too large/);
  });

  it('rejects a file with too many entries', () => {
    const parts: Record<string, Uint8Array> = {};
    const one = new Uint8Array([1]);
    for (let i = 0; i < 5001; i++) parts[`f${i}`] = one;
    expect(() => assertSafeDocxSize(zipSync(parts))).toThrow(/too large/);
  });
});

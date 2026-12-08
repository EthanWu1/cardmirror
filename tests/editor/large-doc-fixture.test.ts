/**
 * The 1000-page fixture used for large-document performance work: it is
 * schema-valid and has the expected shape, and the whole-document walks
 * that run after edits (outline, read-aloud word count) finish on it well
 * inside a generous budget. The budget only catches a pathological
 * regression (e.g. a walk turning quadratic); browser timings for pane
 * switching and typing live in .playwright-mcp/perf-panes-full.js.
 */
import { describe, it, expect } from 'vitest';
import { largeDebateDoc } from './_large-doc-fixture.js';
import { collectHeadings } from '../../src/editor/headings.js';
import { countReadAloudDoc } from '../../src/editor/word-count.js';

describe('large debate-doc fixture', () => {
  const doc = largeDebateDoc();

  it('is schema-valid with ~1000 cards', () => {
    expect(() => doc.check()).not.toThrow();
    let cards = 0;
    doc.forEach((n) => { if (n.type.name === 'card') cards++; });
    expect(cards).toBe(1000);
    expect(doc.textContent.split(/\s+/).length).toBeGreaterThan(400_000);
  });

  it('outline and word count walks stay fast', () => {
    const t0 = performance.now();
    const heads = collectHeadings(doc);
    const t1 = performance.now();
    const wc = countReadAloudDoc(doc);
    const t2 = performance.now();
    expect(heads.length).toBeGreaterThanOrEqual(1224);
    expect(wc).toBeTruthy();
    expect(t1 - t0).toBeLessThan(1500);
    expect(t2 - t1).toBeLessThan(1500);
  });
});

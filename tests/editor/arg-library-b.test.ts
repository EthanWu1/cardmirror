import { describe, expect, it } from 'vitest';
import type { ArgPattern } from '../../src/editor/flow/arg-library/types.js';
import { COUNTERPLAN_ARGS } from '../../src/editor/flow/arg-library/counterplan.js';
import { DISAD_ARGS } from '../../src/editor/flow/arg-library/disad.js';
import { CASE_ARGS } from '../../src/editor/flow/arg-library/case.js';
import { LD_ARGS } from '../../src/editor/flow/arg-library/ld.js';
import { PF_ARGS } from '../../src/editor/flow/arg-library/pf.js';
import { fillerIn } from './arg-library-rules.js';

const FAMILIES: Array<[string, ArgPattern[], string, string]> = [
  ['counterplan', COUNTERPLAN_ARGS, 'cp-', 'counterplan'],
  ['disad', DISAD_ARGS, 'da-', 'disad'],
  ['case', CASE_ARGS, 'case-', 'case'],
  ['ld', LD_ARGS, 'ld-', 'ld'],
  ['pf', PF_ARGS, 'pf-', 'pf'],
];

/** Ids owned by the other library writer; links to them are allowed. */
const OTHER_PREFIXES = ['theory-', 't-', 'fw-', 'k-'];

const ALL = FAMILIES.flatMap(([, list]) => list);
const IDS = new Set(ALL.map((p) => p.id));

function wordCount(s: string): number {
  return s.trim().split(/\s+/).filter(Boolean).length;
}

describe('arg library (cp, da, case, ld, pf)', () => {
  it('has a healthy number of arguments', () => {
    expect(ALL.length).toBeGreaterThanOrEqual(120);
  });

  it('ids are unique', () => {
    expect(IDS.size).toBe(ALL.length);
  });

  for (const [name, list, prefix, family] of FAMILIES) {
    describe(name, () => {
      it('is not empty', () => {
        expect(list.length).toBeGreaterThan(10);
      });

      for (const p of list) {
        it(`${p.id} is well formed`, () => {
          expect(p.id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
          expect(p.id.startsWith(prefix)).toBe(true);
          expect(p.family).toBe(family);
          expect(['aff', 'neg', 'either']).toContain(p.side);
          expect(p.name.trim().length).toBeGreaterThan(0);
          expect(p.summary.trim().length).toBeGreaterThan(10);

          expect(p.sheetHints.length).toBeGreaterThan(0);
          for (const h of p.sheetHints) expect(h).toBe(h.toLowerCase());

          expect(p.triggers.length).toBeGreaterThanOrEqual(2);
          for (const t of p.triggers) {
            expect(t).toBe(t.toLowerCase());
            expect(t.trim()).toBe(t);
            expect(t.length).toBeGreaterThan(0);
          }
          expect(new Set(p.triggers).size).toBe(p.triggers.length);

          expect(p.examples.length).toBeGreaterThanOrEqual(3);
          expect(p.examples.length).toBeLessThanOrEqual(6);

          expect(p.answers.length).toBeGreaterThanOrEqual(3);
          expect(p.answers.length).toBeLessThanOrEqual(5);
          const texts = new Set<string>();
          const shorts = new Set<string>();
          for (const a of p.answers) {
            const n = wordCount(a.text);
            expect(n, `${p.id}: "${a.text}" has ${n} words`).toBeGreaterThanOrEqual(10);
            expect(n, `${p.id}: "${a.text}" has ${n} words`).toBeLessThanOrEqual(30);
            expect(a.short, `${p.id}: missing short`).toBeTruthy();
            expect(a.short!.length, `${p.id}: short "${a.short}"`).toBeLessThan(40);
            expect(fillerIn(a.text, a.short), `${p.id}: "${a.text}"`).toBe(null);
            texts.add(a.text.toLowerCase());
            shorts.add(a.short!.toLowerCase());
          }
          expect(texts.size, `${p.id} repeats an answer`).toBe(p.answers.length);
          expect(shorts.size, `${p.id} repeats a short`).toBe(p.answers.length);

          for (const r of p.relatedIds ?? []) {
            const ok = IDS.has(r) || OTHER_PREFIXES.some((x) => r.startsWith(x));
            expect(ok, `${p.id}: relatedId ${r} does not resolve`).toBe(true);
            expect(r).not.toBe(p.id);
          }
        });
      }
    });
  }
});

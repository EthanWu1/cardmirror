import { describe, expect, it } from 'vitest';
import type { ArgFamily, ArgPattern } from '../../src/editor/flow/arg-library/types.js';
import { THEORY_ARGS } from '../../src/editor/flow/arg-library/theory.js';
import { TOPICALITY_ARGS } from '../../src/editor/flow/arg-library/topicality.js';
import { FRAMEWORK_ARGS } from '../../src/editor/flow/arg-library/framework.js';
import { KRITIK_ARGS } from '../../src/editor/flow/arg-library/kritik.js';
import { fillerIn } from './arg-library-rules.js';

const FAMILIES: Array<[string, ArgFamily, string, ArgPattern[]]> = [
  ['theory', 'theory', 'theory-', THEORY_ARGS],
  ['topicality', 'topicality', 't-', TOPICALITY_ARGS],
  ['framework', 'framework', 'fw-', FRAMEWORK_ARGS],
  ['kritik', 'kritik', 'k-', KRITIK_ARGS],
];

const ALL = FAMILIES.flatMap(([, , , list]) => list);
/** Prefixes owned by the other library writer; links to them are allowed. */
const OTHER_PREFIXES = ['cp-', 'da-', 'case-', 'ld-', 'pf-'];

const words = (s: string): number => s.trim().split(/\s+/).length;
const KEBAB = /^[a-z0-9]+(-[a-z0-9]+)*$/;

describe('arg library A (theory, topicality, framework, kritik)', () => {
  it('has a substantial library', () => {
    expect(ALL.length).toBeGreaterThanOrEqual(120);
    for (const [, , , list] of FAMILIES) expect(list.length).toBeGreaterThanOrEqual(20);
  });

  it('ids are unique kebab-case and prefixed by family', () => {
    const seen = new Set<string>();
    for (const [, family, prefix, list] of FAMILIES) {
      for (const arg of list) {
        expect(arg.id, arg.id).toMatch(KEBAB);
        expect(arg.id.startsWith(prefix), arg.id).toBe(true);
        expect(arg.family, arg.id).toBe(family);
        expect(seen.has(arg.id), `duplicate ${arg.id}`).toBe(false);
        seen.add(arg.id);
      }
    }
  });

  it('every entry has the required fields filled in', () => {
    for (const arg of ALL) {
      expect(arg.name.trim().length, arg.id).toBeGreaterThan(0);
      expect(['aff', 'neg', 'either']).toContain(arg.side);
      expect(arg.summary.trim().length, arg.id).toBeGreaterThan(10);
      expect(arg.sheetHints.length, arg.id).toBeGreaterThan(0);
      expect(arg.triggers.length, arg.id).toBeGreaterThan(0);
    }
  });

  it('triggers and sheet hints are lowercase, trimmed and unique per entry', () => {
    for (const arg of ALL) {
      for (const list of [arg.triggers, arg.sheetHints]) {
        expect(new Set(list).size, `${arg.id} repeats a trigger/hint`).toBe(list.length);
        for (const t of list) {
          expect(t, `${arg.id}: "${t}"`).toBe(t.toLowerCase());
          expect(t, `${arg.id}: "${t}"`).toBe(t.trim());
          expect(t.length, arg.id).toBeGreaterThan(0);
        }
      }
    }
  });

  it('has 3 to 6 examples', () => {
    for (const arg of ALL) {
      expect(arg.examples.length, arg.id).toBeGreaterThanOrEqual(3);
      expect(arg.examples.length, arg.id).toBeLessThanOrEqual(6);
      for (const ex of arg.examples) expect(ex.trim().length, arg.id).toBeGreaterThan(0);
    }
  });

  it('has 3 to 5 distinct answers of 10 to 30 words, each with a short under 40 chars', () => {
    for (const arg of ALL) {
      expect(arg.answers.length, arg.id).toBeGreaterThanOrEqual(3);
      expect(arg.answers.length, arg.id).toBeLessThanOrEqual(5);
      const texts = new Set<string>();
      const shorts = new Set<string>();
      for (const ans of arg.answers) {
        const n = words(ans.text);
        expect(n, `${arg.id}: "${ans.text}" has ${n} words`).toBeGreaterThanOrEqual(10);
        expect(n, `${arg.id}: "${ans.text}" has ${n} words`).toBeLessThanOrEqual(30);
        expect(ans.short, `${arg.id}: missing short`).toBeTruthy();
        const short = ans.short ?? '';
        expect(short.length, `${arg.id}: short "${short}"`).toBeLessThan(40);
        texts.add(ans.text.toLowerCase());
        shorts.add(short.toLowerCase());
      }
      expect(texts.size, `${arg.id} repeats an answer`).toBe(arg.answers.length);
      expect(shorts.size, `${arg.id} repeats a short`).toBe(arg.answers.length);
    }
  });

  it('answers avoid generic filler that fits any argument', () => {
    for (const arg of ALL) {
      for (const ans of arg.answers) {
        expect(fillerIn(ans.text, ans.short), `${arg.id}: "${ans.text}"`).toBe(null);
      }
    }
  });

  it('relatedIds resolve inside these files or point at the other writer', () => {
    const ids = new Set(ALL.map((a) => a.id));
    for (const arg of ALL) {
      for (const rel of arg.relatedIds ?? []) {
        expect(rel, arg.id).not.toBe(arg.id);
        const ok = ids.has(rel) || OTHER_PREFIXES.some((p) => rel.startsWith(p));
        expect(ok, `${arg.id} links unknown id ${rel}`).toBe(true);
      }
    }
  });
});

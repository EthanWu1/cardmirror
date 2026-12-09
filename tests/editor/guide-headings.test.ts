/**
 * Team formatting guide, headings and analytics the app writes: "AT",
 * never "A2"; no abbreviated headers beyond the standard type labels; no
 * "1]" / "[1]" numbering in argument-suggestion inserts.
 */
import { describe, expect, it } from 'vitest';
import { ARG_LIBRARY } from '../../src/editor/flow/arg-library/index.js';
import { answerInsertText } from '../../src/editor/flow/flow-arg-hints.js';
import { atName, displayArg, orderSections, sectionOfHeading, type BlockKind } from '../../src/editor/caselist/scout-sections.js';
import { authorYear } from '../../src/editor/caselist/scout-cards.js';
import { looksLikeCite } from '../../src/editor/caselist/prep-out.js';

const A2 = /\bA2\b|\bA\/T\b/;
const BRACKET_NUMBER = /^\s*(?:\[\d+\]|\d+\])/;

describe('argument-suggestion inserts', () => {
  it('no "A2" and no bracket numbering in any insert, short or full', () => {
    let n = 0;
    for (const p of ARG_LIBRARY) {
      expect(p.name, p.id).not.toMatch(A2);
      for (const a of p.answers) {
        for (const full of [true, false]) {
          const text = answerInsertText(a, full);
          n++;
          expect(text, p.id).not.toMatch(A2);
          expect(text, p.id).not.toMatch(BRACKET_NUMBER);
        }
      }
    }
    expect(n).toBeGreaterThan(100);
  });
});

describe('Scout headings', () => {
  const kinds: BlockKind[] = ['DA', 'CP', 'K', 'T', 'Theory', 'Case', 'aff', 'answers', 'Other'];
  const teamHeadings = ['A2 Link Turns', 'A/T Perm', 'AT Non-Unique', 'A2: Condo', 'Answers to Alt Fails', '2AC A2 Impact D', 'A2 Hegemony Bad'];

  it('team headings written "A2" or "A/T" come out as "AT: …"', () => {
    for (const kind of kinds) {
      for (const h of teamHeadings) {
        const ref = sectionOfHeading(h, kind);
        if (!ref) continue;
        expect(ref.name, `${kind} ${h}`).not.toMatch(A2);
      }
    }
    expect(sectionOfHeading('A2 Link Turns', 'DA')?.name).toMatch(/^AT: /);
  });

  it('section labels never read "A2"', () => {
    for (const kind of kinds) {
      const sections = teamHeadings
        .map((h, i) => ({ ref: sectionOfHeading(h, kind), first: i }))
        .filter((s): s is { ref: NonNullable<typeof s.ref>; first: number } => !!s.ref);
      for (const s of orderSections(sections, kind)) expect(s.label).not.toMatch(A2);
    }
  });

  it('headers are written out, keeping only the standard type labels short', () => {
    expect(displayArg('heg')).toBe('Hegemony');
    expect(displayArg('econ decline')).toBe('Economy Decline');
    expect(displayArg('condo bad')).toBe('Conditionality Bad');
    expect(displayArg('capitalism kritik')).toBe('Capitalism K');
    expect(displayArg('states counterplan')).toBe('States CP');
    expect(displayArg('politics disadvantage')).toBe('Politics DA');
    expect(displayArg('topicality')).toBe('T');
    expect(atName('perm do both')).toBe('Perm');
  });
});

describe('Scout reads standard cites in cite entries', () => {
  it('a standard line reads as a cite and keys on the last name', () => {
    expect(looksLikeCite('Lena Carter ’25. Professor of Security Studies. “The End of Primacy.” Policy Review. March 4, 2025.')).toBe(true);
    expect(looksLikeCite('Lena Carter ’3-4. Professor. “Title.” Policy Review. March 4, 2026.')).toBe(true);
    expect(looksLikeCite('Trade War 2025 Escalates Quickly')).toBe(false);
    expect(authorYear('Lena Carter ’25. Professor of Security Studies.')).toBe('carter25');
    expect(authorYear('Carter 25 (Lena Carter, Professor)')).toBe('carter25');
  });
});

// @vitest-environment jsdom

/**
 * Flat ribbon buttons (`flatRibbon`). Pinned:
 *  - off by default; at the load/import boundary a missing or false
 *    value stays off (same `!!` rule as the other ribbon toggles)
 *  - the row lives in Appearance → Theme & chrome as a toggle
 *  - the stylesheet gates every flat rule on `:where(.pmd-flat-ribbon)`,
 *    so with the setting off nothing changes, and with it on each rule
 *    keeps the specificity of the rule it replaces (pressed, active and
 *    style-preview states still win)
 *  - the separator override is scoped to the side `.ribbon-section`s,
 *    never to `#ribbon` itself or the center section, so the ribbon's
 *    bottom edge and the doc-name chip keep their borders
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { settings, SETTINGS_DEFAULTS, SETTING_METADATA } from '../../src/editor/settings.js';

const css = readFileSync(resolve(process.cwd(), 'src/editor/style.css'), 'utf8');

function importValue(v: unknown): boolean {
  settings.replaceAll({ ...settings.exportObject(), flatRibbon: v });
  return settings.get('flatRibbon');
}

/** Selectors of every rule whose selector mentions `needle`. */
function selectorsMentioning(needle: string): string[] {
  const out: string[] = [];
  const re = /([^{}]+)\{[^{}]*\}/gu;
  let m: RegExpExecArray | null;
  while ((m = re.exec(css))) {
    const sel = m[1]!.replace(/\/\*[\s\S]*?\*\//gu, '').trim();
    if (sel.includes(needle)) out.push(sel);
  }
  return out;
}

describe('flatRibbon setting', () => {
  it('is off by default; a missing or false value stays off, a truthy one turns it on', () => {
    expect(SETTINGS_DEFAULTS.flatRibbon).toBe(false);
    expect(importValue(true)).toBe(true);
    expect(importValue('yes')).toBe(true);
    expect(importValue(undefined)).toBe(false);
    expect(importValue(false)).toBe(false);
  });

  it('is a toggle in Appearance → Theme & chrome', () => {
    const meta = SETTING_METADATA.find((m) => m.key === 'flatRibbon');
    expect(meta).toBeDefined();
    expect(meta!.kind).toBe('toggle');
    expect(meta!.category).toBe('appearance');
    expect(meta!.section).toBe('Theme & chrome');
  });
});

describe('flat ribbon CSS', () => {
  const sels = selectorsMentioning('pmd-flat-ribbon');

  it('has rules, and every one is gated on :where(.pmd-flat-ribbon)', () => {
    expect(sels.length).toBeGreaterThanOrEqual(3);
    for (const sel of sels) {
      for (const part of sel.split(',')) {
        expect(part.trim().startsWith(':where(.pmd-flat-ribbon) #ribbon')).toBe(true);
      }
    }
  });

  it('flattens buttons and the color split-buttons', () => {
    expect(sels).toContain(':where(.pmd-flat-ribbon) #ribbon button');
    expect(sels).toContain(':where(.pmd-flat-ribbon) #ribbon .ribbon-color-control');
  });

  it('fades separators inside the ribbon sections only', () => {
    const m = css.match(
      /:where\(\.pmd-flat-ribbon\) #ribbon \.ribbon-section:not\(\.ribbon-center\) \{[^}]*--pmd-c-border-soft:/u,
    );
    expect(m).not.toBeNull();
    // No other flat rule redefines the token (it would reach the
    // ribbon's bottom edge or the doc-name chip).
    expect(css.match(/--pmd-c-border-soft: color-mix/gu)?.length).toBe(1);
    expect(sels).not.toContain(':where(.pmd-flat-ribbon) #ribbon');
  });

  it('comes after the base #ribbon button rule, so the equal-specificity override wins', () => {
    const base = css.search(/^#ribbon button \{/mu);
    const flat = css.indexOf(':where(.pmd-flat-ribbon) #ribbon button {');
    expect(base).toBeGreaterThan(-1);
    expect(flat).toBeGreaterThan(base);
  });
});

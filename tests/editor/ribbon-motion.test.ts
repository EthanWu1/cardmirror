// @vitest-environment jsdom
/**
 * Ribbon motion (ribbon-motion.ts): the active-style indicator that glides
 * between the style buttons, and the short press response for F-key runs.
 * The indicator must read layout only when its target changes, move by
 * transform only, and jump instead of gliding under reduced motion.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  RIBBON_PRESS_TARGETS,
  createRibbonGlider,
  glideTransform,
  isMotionReduced,
  pickGlideTarget,
  pulseRibbonButton,
  pulseRibbonForCommand,
} from '../../src/editor/ribbon-motion.js';

interface Geo { x: number; y: number; w: number; h: number }

/** jsdom has no layout: give a button fixed offset* values and count how
 *  often any of them is read. */
function stubGeometry(btn: HTMLElement, geo: Geo, reads: { n: number }): void {
  const def = (name: string, v: () => number): void => {
    Object.defineProperty(btn, name, { configurable: true, get: () => { reads.n++; return v(); } });
  };
  def('offsetLeft', () => geo.x);
  def('offsetTop', () => geo.y);
  def('offsetWidth', () => geo.w);
  def('offsetHeight', () => geo.h);
}

function makePanel(): { panel: HTMLElement; btns: HTMLButtonElement[]; geos: Geo[]; reads: { n: number } } {
  const panel = document.createElement('div');
  panel.id = 'formatting-panel';
  const reads = { n: 0 };
  const geos: Geo[] = [
    { x: 8, y: 0, w: 60, h: 23 },
    { x: 8, y: 25, w: 60, h: 23 },
    { x: 71, y: 0, w: 90, h: 23 },
  ];
  const btns = geos.map((g, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'formatting-panel-btn';
    b.textContent = `S${i}`;
    b.setAttribute('aria-pressed', 'false');
    stubGeometry(b, g, reads);
    panel.append(b);
    return b;
  });
  document.body.append(panel);
  return { panel, btns, geos, reads };
}

const press = (btns: HTMLButtonElement[], i: number | null): void => {
  btns.forEach((b, j) => b.setAttribute('aria-pressed', i === j ? 'true' : 'false'));
};

beforeEach(() => {
  document.body.innerHTML = '';
  document.documentElement.removeAttribute('data-motion');
});

describe('glideTransform', () => {
  it('translates to the box and scales from the base size', () => {
    expect(glideTransform({ x: 8, y: 25, w: 60, h: 23 }, { w: 60, h: 23 })).toBe(
      'translate(8px, 25px) scale(1, 1)',
    );
    expect(glideTransform({ x: 71, y: 0, w: 90, h: 23 }, { w: 60, h: 23 })).toBe(
      'translate(71px, 0px) scale(1.5, 1)',
    );
  });

  it('never divides by zero', () => {
    expect(glideTransform({ x: 1, y: 2, w: 10, h: 10 }, { w: 0, h: 0 })).toBe(
      'translate(1px, 2px) scale(1, 1)',
    );
  });
});

describe('pickGlideTarget', () => {
  it('returns the first pressed direct-child button, else null', () => {
    const { panel, btns } = makePanel();
    expect(pickGlideTarget(panel)).toBeNull();
    btns[1]!.setAttribute('aria-pressed', 'true');
    btns[2]!.setAttribute('aria-pressed', 'true');
    expect(pickGlideTarget(panel)).toBe(btns[1]);
  });
});

describe('createRibbonGlider', () => {
  it('adds one hidden indicator behind the buttons and marks the panel', () => {
    const { panel } = makePanel();
    const g = createRibbonGlider(panel);
    expect(panel.classList.contains('pmd-ribbon-glide-host')).toBe(true);
    expect(panel.firstElementChild).toBe(g.element);
    expect(g.element.getAttribute('aria-hidden')).toBe('true');
    expect(g.element.classList.contains('is-shown')).toBe(false);
    // The indicator is not a button, so it never becomes a glide target.
    expect(pickGlideTarget(panel)).toBeNull();
  });

  it('appears on the pressed button without gliding (nothing moves on load)', () => {
    const { panel, btns } = makePanel();
    const g = createRibbonGlider(panel);
    press(btns, 0);
    g.update();
    expect(g.element.classList.contains('is-shown')).toBe(true);
    expect(g.element.classList.contains('is-gliding')).toBe(false);
    expect(g.element.style.transform).toBe('translate(8px, 0px) scale(1, 1)');
    expect(g.element.style.width).toBe('60px');
    expect(btns[0]!.classList.contains('is-glide-target')).toBe(true);
  });

  it('glides when the style changes, and moves the target class', () => {
    const { panel, btns } = makePanel();
    const g = createRibbonGlider(panel);
    press(btns, 0);
    g.update();
    press(btns, 2);
    g.update();
    expect(g.element.classList.contains('is-gliding')).toBe(true);
    expect(g.element.style.transform).toBe('translate(71px, 0px) scale(1.5, 1)');
    expect(btns[0]!.classList.contains('is-glide-target')).toBe(false);
    expect(btns[2]!.classList.contains('is-glide-target')).toBe(true);
  });

  it('reads no layout while the style at the cursor stays the same', () => {
    const { panel, btns, reads } = makePanel();
    const g = createRibbonGlider(panel);
    press(btns, 1);
    g.update();
    const after = reads.n;
    expect(after).toBeGreaterThan(0);
    for (let i = 0; i < 50; i++) g.update(); // typing in the same paragraph
    expect(reads.n).toBe(after);
  });

  it('fades out when no style is pressed, then jumps (not glides) back in', () => {
    const { panel, btns } = makePanel();
    const g = createRibbonGlider(panel);
    press(btns, 0);
    g.update();
    press(btns, null);
    g.update();
    expect(g.element.classList.contains('is-shown')).toBe(false);
    expect(btns[0]!.classList.contains('is-glide-target')).toBe(false);
    press(btns, 1);
    g.update();
    expect(g.element.classList.contains('is-shown')).toBe(true);
    expect(g.element.classList.contains('is-gliding')).toBe(false);
    expect(g.element.style.transform).toBe('translate(8px, 25px) scale(1, 1)');
  });

  it('jumps instead of gliding under reduced motion', () => {
    const { panel, btns } = makePanel();
    const g = createRibbonGlider(panel);
    document.documentElement.setAttribute('data-motion', 'reduce');
    press(btns, 0);
    g.update();
    press(btns, 1);
    g.update();
    expect(g.element.classList.contains('is-gliding')).toBe(false);
    expect(g.element.style.transform).toBe('translate(8px, 25px) scale(1, 1)');
  });

  it('a hidden panel (zero size) is measured again once it shows', () => {
    const { panel, btns, geos } = makePanel();
    const g = createRibbonGlider(panel);
    const saved = geos.map((x) => ({ ...x }));
    for (const x of geos) { x.w = 0; x.h = 0; }
    press(btns, 0);
    g.update();
    expect(g.element.classList.contains('is-shown')).toBe(false);
    geos.forEach((x, i) => Object.assign(x, saved[i]));
    g.update(); // same target, but still dirty: measures now
    expect(g.element.classList.contains('is-shown')).toBe(true);
    expect(g.element.style.transform).toBe('translate(8px, 0px) scale(1, 1)');
  });

  it('invalidate re-bases on the new size and places without gliding', () => {
    const { panel, btns, geos } = makePanel();
    const g = createRibbonGlider(panel);
    press(btns, 0);
    g.update();
    geos[0]!.w = 80; // labels changed (shortcut mode) or chrome scale
    g.invalidate();
    expect(g.element.style.width).toBe('80px');
    expect(g.element.classList.contains('is-gliding')).toBe(false);
    expect(g.element.style.transform).toBe('translate(8px, 0px) scale(1, 1)');
  });

  it('destroy removes the indicator and the classes', () => {
    const { panel, btns } = makePanel();
    const g = createRibbonGlider(panel);
    press(btns, 0);
    g.update();
    g.destroy();
    expect(panel.querySelector('.pmd-ribbon-glider')).toBeNull();
    expect(panel.classList.contains('pmd-ribbon-glide-host')).toBe(false);
    expect(btns[0]!.classList.contains('is-glide-target')).toBe(false);
  });
});

describe('press response', () => {
  it('maps the F-key style commands and highlight to their buttons', () => {
    expect(RIBBON_PRESS_TARGETS['setPocket']).toBe('style-pocket-btn');
    expect(RIBBON_PRESS_TARGETS['setTag']).toBe('style-tag-btn');
    expect(RIBBON_PRESS_TARGETS['applyCite']).toBe('cite-btn');
    expect(RIBBON_PRESS_TARGETS['applyEmphasis']).toBe('emphasis-btn');
    expect(RIBBON_PRESS_TARGETS['clearToNormal']).toBe('normal-btn');
    expect(RIBBON_PRESS_TARGETS['applyHighlight']).toBe('highlight-btn');
  });

  it('dips the button by transform only', () => {
    const btn = document.createElement('button');
    btn.id = 'style-tag-btn';
    document.body.append(btn);
    const animate = vi.fn();
    (btn as unknown as { animate: typeof animate }).animate = animate;
    expect(pulseRibbonForCommand('setTag')).toBe(true);
    expect(animate).toHaveBeenCalledTimes(1);
    const [frames, opts] = animate.mock.calls[0]! as [Keyframe[], KeyframeAnimationOptions];
    for (const f of frames) expect(Object.keys(f).filter((k) => k !== 'offset')).toEqual(['transform']);
    expect(opts.duration).toBeLessThanOrEqual(220);
  });

  it('does nothing for unmapped commands, hidden buttons or reduced motion', () => {
    const btn = document.createElement('button');
    btn.id = 'cite-btn';
    const animate = vi.fn();
    (btn as unknown as { animate: typeof animate }).animate = animate;
    const wrap = document.createElement('div');
    wrap.append(btn);
    document.body.append(wrap);
    expect(pulseRibbonForCommand('save')).toBe(false);
    wrap.hidden = true;
    expect(pulseRibbonButton(btn)).toBe(false);
    wrap.hidden = false;
    document.documentElement.setAttribute('data-motion', 'reduce');
    expect(pulseRibbonForCommand('applyCite')).toBe(false);
    expect(animate).not.toHaveBeenCalled();
  });

  it('the app setting overrides the OS for reduced motion', () => {
    document.documentElement.setAttribute('data-motion', 'normal');
    expect(isMotionReduced()).toBe(false);
    document.documentElement.setAttribute('data-motion', 'reduce');
    expect(isMotionReduced()).toBe(true);
  });
});

describe('wiring and CSS', () => {
  const root = resolve(__dirname, '../..');
  const indexSrc = readFileSync(resolve(root, 'src/editor/index.ts'), 'utf8');
  const css = readFileSync(resolve(root, 'src/editor/style.css'), 'utf8');

  it('keyboard command runs give the press response', () => {
    expect(indexSrc).toMatch(/if \(ran\) pulseRibbonForCommand\(id\);/);
  });

  it('the style panels get gliders, updated after the pressed states', () => {
    expect(indexSrc).toMatch(/\[formattingPanelEl, citePanelEl\][\s\S]{0,120}createRibbonGlider/);
    expect(indexSrc).toMatch(/for \(const glider of ribbonStyleGliders\) glider\.update\(\);/);
    // aria-pressed is written only when it changes.
    expect(indexSrc).toMatch(/if \(btn\.getAttribute\('aria-pressed'\) !== next\) btn\.setAttribute\('aria-pressed', next\);/);
  });

  it('the indicator animates transform and opacity only', () => {
    const block = css.match(/#ribbon \.pmd-ribbon-glider\.is-gliding \{([^}]*)\}/);
    expect(block).not.toBeNull();
    const props = block![1]!
      .replace(/^\s*transition:/, '')
      .split(',')
      .map((p) => p.trim().split(/\s+/)[0]);
    expect(props.every((p) => p === 'transform' || p === 'opacity')).toBe(true);
  });

  it('ribbon menus unfold from their button', () => {
    for (const sel of ['.pmd-doc-menu {', '.pmd-color-picker {', '.pmd-font-size-picker {']) {
      const at = css.indexOf(`\n${sel}`);
      expect(at).toBeGreaterThan(-1);
      const body = css.slice(at, css.indexOf('}', at));
      expect(body).toContain('animation: ribbon-menu-unfold');
      expect(body).toContain('transform-origin');
    }
  });
});

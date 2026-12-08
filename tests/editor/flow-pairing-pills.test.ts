// @vitest-environment jsdom
/**
 * The pairing Send / Receive pills stay out of a Flow: hidden in a Flow
 * window, a single-pane Flow, and a three-pane workspace whose focused
 * pane is a Flow; shown for documents. The rule is CSS (style.css,
 * between the flow-hides-pairing-pills markers), applied here in jsdom.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const css = readFileSync(resolve(__dirname, '../../src/editor/style.css'), 'utf8');
const start = css.indexOf('/* flow-hides-pairing-pills');
const end = css.indexOf('/* end flow-hides-pairing-pills */');
const rule = css.slice(start, end);

function pane(classes: string): HTMLElement {
  const el = document.createElement('div');
  el.className = `pmd-pane ${classes}`;
  document.body.appendChild(el);
  return el;
}

const shown = (cls: string): boolean =>
  getComputedStyle(document.querySelector<HTMLElement>(`.pmd-pill-tray > .${cls}`)!).display !== 'none';

beforeEach(() => {
  document.body.className = '';
  document.body.innerHTML = '';
  const style = document.createElement('style');
  style.textContent = rule;
  document.head.replaceChildren(style);
  const tray = document.createElement('div');
  tray.className = 'pmd-pill-tray';
  for (const cls of ['pmd-dropzone-root', 'pmd-pill pmd-send-pill', 'pmd-pill pmd-receive-pill']) {
    const el = document.createElement('div');
    el.className = cls;
    tray.appendChild(el);
  }
  document.body.appendChild(tray);
});

afterEach(() => {
  document.head.replaceChildren();
});

describe('pairing pills in a Flow', () => {
  it('the rule is in style.css', () => {
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
  });

  it('show for a document', () => {
    expect(shown('pmd-send-pill')).toBe(true);
    expect(shown('pmd-receive-pill')).toBe(true);
  });

  it('hide in a Flow window and a single-pane Flow, keeping the dropzone', () => {
    document.body.classList.add('pmd-flow-window', 'pmd-flow-active');
    expect(shown('pmd-send-pill')).toBe(false);
    expect(shown('pmd-receive-pill')).toBe(false);
    expect(shown('pmd-dropzone-root')).toBe(true);
    document.body.className = 'pmd-flow-active';
    expect(shown('pmd-send-pill')).toBe(false);
    expect(shown('pmd-receive-pill')).toBe(false);
  });

  it('three-pane: hide while the focused pane is a Flow, show while it is a document', () => {
    document.body.classList.add('pmd-multi-doc');
    const flow = pane('pmd-pane-flow');
    const doc = pane('pmd-pane-focused');
    expect(shown('pmd-send-pill')).toBe(true);
    expect(shown('pmd-receive-pill')).toBe(true);
    // The shell stamps body.pmd-flow-pane-focused on focus changes
    // (syncFlowPaneFocusClass in multi-pane-shell.ts).
    doc.classList.remove('pmd-pane-focused');
    flow.classList.add('pmd-pane-focused');
    document.body.classList.add('pmd-flow-pane-focused');
    expect(shown('pmd-send-pill')).toBe(false);
    expect(shown('pmd-receive-pill')).toBe(false);
    // A stale pmd-flow-active (an earlier single-pane Flow) does not hide
    // them for a focused document in three-pane.
    document.body.classList.add('pmd-flow-active');
    flow.classList.remove('pmd-pane-focused');
    doc.classList.add('pmd-pane-focused');
    document.body.classList.remove('pmd-flow-pane-focused');
    expect(shown('pmd-send-pill')).toBe(true);
  });

  it('the receive pill in the home dock is untouched', () => {
    document.body.classList.add('pmd-flow-active');
    const dock = document.createElement('div');
    dock.className = 'pmd-home-pill-dock';
    const pill = document.querySelector<HTMLElement>('.pmd-receive-pill')!;
    dock.appendChild(pill);
    document.body.appendChild(dock);
    expect(getComputedStyle(pill).display).not.toBe('none');
  });
});

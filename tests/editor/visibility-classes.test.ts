// @vitest-environment jsdom
/**
 * body.pmd-comments-open / body.pmd-timer-open mirror the `hidden`
 * attribute of the comments column and timer panel. They replace
 * `body:has(#x:not([hidden]))` rules, which made Chromium re-style the
 * whole document on every `hidden` write anywhere (a full-editor style
 * recalc per keystroke on large docs).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect, beforeEach } from 'vitest';
import { installBodyVisibilityClasses, mirrorHiddenToBodyClass, paneVisibilityChanged } from '../../src/editor/visibility-classes.js';

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('mirrorHiddenToBodyClass', () => {
  beforeEach(() => {
    document.body.className = '';
    document.body.innerHTML = '<aside id="comments-column" hidden></aside><section id="timer-panel"></section>';
  });

  it('sets the class from the initial state', () => {
    const col = document.getElementById('comments-column')!;
    const stop = mirrorHiddenToBodyClass(col, 'x-open');
    expect(document.body.classList.contains('x-open')).toBe(false);
    stop();
    const timer = document.getElementById('timer-panel')!;
    const stop2 = mirrorHiddenToBodyClass(timer, 'y-open');
    expect(document.body.classList.contains('y-open')).toBe(true);
    stop2();
  });

  it('follows hidden toggles', async () => {
    const col = document.getElementById('comments-column')!;
    const stop = mirrorHiddenToBodyClass(col, 'x-open');
    col.hidden = false;
    await flush();
    expect(document.body.classList.contains('x-open')).toBe(true);
    col.hidden = true;
    await flush();
    expect(document.body.classList.contains('x-open')).toBe(false);
    stop();
    col.hidden = false;
    await flush();
    expect(document.body.classList.contains('x-open')).toBe(false);
  });

  it('installBodyVisibilityClasses wires both elements once', async () => {
    installBodyVisibilityClasses();
    installBodyVisibilityClasses();
    expect(document.body.classList.contains('pmd-comments-open')).toBe(false);
    expect(document.body.classList.contains('pmd-timer-open')).toBe(true);
    document.getElementById('comments-column')!.hidden = false;
    document.getElementById('timer-panel')!.hidden = true;
    await flush();
    expect(document.body.classList.contains('pmd-comments-open')).toBe(true);
    expect(document.body.classList.contains('pmd-timer-open')).toBe(false);
  });
});

describe('stylesheet', () => {
  it('has no body-level :has() rule keyed on [hidden]', () => {
    const css = readFileSync(resolve(__dirname, '../../src/editor/style.css'), 'utf8');
    // `body:has(... [hidden] ...)` / `html:has(... [hidden] ...)` invalidate the
    // whole document's style on every hidden write. Use a body class instead.
    const bad = css.split('\n').filter((l) => /^\s*(?::root[^{]*\s)?(?:html|body)[^{,]*:has\([^{]*\[hidden\]/.test(l));
    expect(bad).toEqual([]);
  });

  it('stops the inherited hover scrollbar-color at the scrollers\' children', () => {
    const css = readFileSync(resolve(__dirname, '../../src/editor/style.css'), 'utf8');
    // `.pmd-pane-body:hover { scrollbar-color }` alone re-styles every element
    // of the document when the mouse crosses a pane edge (it is inherited).
    const m = /:where\(([^)]*(?:\([^)]*\))?[^)]*)\) > \*\s*\{\s*scrollbar-color:/.exec(css);
    expect(m).not.toBeNull();
    for (const sel of ['#app', '.pmd-pane-body', '.pmd-nav-list', '.pmd-multi-nav-body']) expect(m![1]).toContain(sel);
  });

  it('has no html:has() / :root:has() rule', () => {
    const css = readFileSync(resolve(__dirname, '../../src/editor/style.css'), 'utf8');
    // Matching `html:has(x)` walks every element in the document, and it is
    // re-run on unrelated style changes; with large docs open that is ~10 ms
    // per keystroke. Put a class on <html> instead.
    const bad = css.split('\n').filter((l) => /^\s*(?:html|:root)[^{,\s]*:has\(/.test(l));
    expect(bad).toEqual([]);
  });
});

describe('paneVisibilityChanged', () => {
  async function batch(setup: string, act: (row: HTMLElement) => void): Promise<boolean> {
    document.body.innerHTML = setup;
    const row = document.querySelector<HTMLElement>('.row')!;
    let result: boolean | null = null;
    const mo = new MutationObserver((list) => { result = paneVisibilityChanged(list); });
    mo.observe(row, { attributes: true, attributeFilter: ['hidden'], attributeOldValue: true, subtree: true });
    act(row);
    await flush();
    mo.disconnect();
    return result ?? false;
  }
  const PANE = '<div class="row"><div class="pmd-pane" hidden><button class="chip"></button></div></div>';

  it('ignores chips inside a pane', async () => {
    expect(await batch(PANE, (r) => { r.querySelector<HTMLElement>('.chip')!.hidden = true; })).toBe(false);
  });
  it('ignores a pane rewritten to the same state', async () => {
    expect(await batch(PANE, (r) => { r.querySelector('.pmd-pane')!.setAttribute('hidden', ''); })).toBe(false);
  });
  it('fires when a pane shows', async () => {
    expect(await batch(PANE, (r) => { r.querySelector<HTMLElement>('.pmd-pane')!.hidden = false; })).toBe(true);
  });
  it('ignores a show and hide that cancel out in one batch', async () => {
    expect(await batch(PANE, (r) => { const p = r.querySelector<HTMLElement>('.pmd-pane')!; p.hidden = false; p.hidden = true; })).toBe(false);
  });
});
